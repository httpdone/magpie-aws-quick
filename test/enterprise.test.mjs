import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AwsQuickAuthPlugin } from '../index.mjs'
import { createSessionStore, createDirectBackend, startOAuthLogin, keyForSession, accountIdentity } from '../lib/oauth.mjs'
import { enterpriseAuthorization, gatewayHost } from '../lib/enterprise.mjs'

const region = 'ap-southeast-1'
const tenantUrl = `https://example.prod.${region}.enterprise.quick.aws.com`
const cell = `example.2.prod.${region}.enterprise.quick.aws.com`
const auth = `https://auth-example.${region}.enterprise.quick.aws.com`
const discovery = {
  tenantUrl, region, clientId: 'public-client', namespace: 'default',
  authEndpoint: auth + '/authorize', tokenEndpoint: auth + '/token',
}
const surface = url => new URL(url).searchParams.get('qwSurface').split(':')
const redirect = async (base, nonce) => fetch(base + '/callback?' + new URLSearchParams({ nonce, ...discovery }), { redirect: 'manual' })

test('SSO signs in through Quick, isolates the tenant and persists rotated gateway credentials', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'quick-sso-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const trace = []
  const requests = []
  const fetchImpl = async (url, init) => {
    requests.push({ url, ...init })
    if (url === auth + '/.well-known/oauth-authorization-server') {
      return Response.json({ scopes_supported: ['quick:chat'] })
    }
    if (url === auth + '/token') {
      const grant = new URLSearchParams(init.body)
      return Response.json(grant.has('code')
        ? { access_token: 'opaque', refresh_token: 'first', expires_in: 60 }
        : { access_token: 'new', refresh_token: 'rotated', expires_in: 3600 })
    }
    if (url === tenantUrl + '/v1/discovery') return Response.json({ cellHost: cell })
    if (url === tenantUrl + '/identityservice/users/currentUser') return Response.json({
      AccountName: 'example', AwsAccountId: '123456789012',
      User: { Arn: 'arn:aws:quicksight:ap-southeast-1:123456789012:user/default/alice', Email: 'a@example.org', UserName: 'alice', groupNames: ['private-group'] },
    })
    throw Error('unexpected request')
  }
  const plugin = await AwsQuickAuthPlugin(null, { fetchImpl, sessionDir: dir, log: msg => trace.push(msg), oauthPort: '0' })
  const controller = new AbortController()
  t.after(() => controller.abort())
  const flow = await plugin.auth.methods[3].authorize(undefined, { signal: controller.signal })
  assert.equal(flow.method, 'auto')
  assert.equal(new URL(flow.url).origin + new URL(flow.url).pathname, 'https://quicksight.aws.amazon.com/sn/start/app-integrations/quickwork-enterprise-login')
  const [, nonce, port] = surface(flow.url)
  const base = 'http://127.0.0.1:' + port
  assert.equal((await redirect(base, 'stale')).status, 400)
  assert.equal(requests.length, 0)
  const r = await redirect(base, nonce)
  assert.equal(r.status, 302)
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer')
  const url = new URL(r.headers.get('location'))
  const q = url.searchParams
  assert.equal(url.origin + url.pathname, discovery.authEndpoint)
  assert.equal(q.get('client_id'), discovery.clientId)
  assert.equal(q.get('redirect_uri'), 'http://localhost:' + port)
  assert.equal(q.get('scope'), 'quick:chat')
  assert.equal(q.get('resource'), tenantUrl)
  assert.equal(q.get('code_challenge_method'), 'S256')
  assert.notEqual(q.get('state'), nonce)
  assert.equal((await redirect(base, nonce)).status, 400)
  assert.equal((await fetch(base + '/?state=wrong&code=ignored')).status, 400)
  assert.equal((await fetch(base + '/?code=test-code&state=' + q.get('state'))).status, 200)
  const result = await flow.callback()
  assert.equal(result.type, 'success')
  assert.equal(result.metadata.mode, 'oauth')
  assert.equal(result.accountId, result.key)
  assert.equal(result.metadata.account, 'a@example.org · example')
  assert.equal(requests.length, 4)
  const token = requests[1]
  assert.equal(token.url, discovery.tokenEndpoint)
  assert.equal(token.headers['Content-Type'], 'application/x-www-form-urlencoded')
  const form = new URLSearchParams(token.body)
  assert.equal(form.get('code'), 'test-code')
  assert.equal(form.get('redirect_uri'), q.get('redirect_uri'))
  assert.equal(form.get('grant_type'), 'authorization_code')
  assert.equal(createHash('sha256').update(form.get('code_verifier')).digest('base64url'), q.get('code_challenge'))
  assert.equal(requests[2].headers.Authorization, 'Bearer opaque')
  assert.equal(requests[3].headers.Authorization, 'Bearer opaque')
  const store = createSessionStore({ dir })
  if (process.platform !== 'win32') assert.equal(statSync(store.file).mode & 0o777, 0o600)
  const load = () => store.get(result.key)
  const sess = load()
  assert.equal(sess.jwt, 'opaque')
  assert.equal(sess.provider, 'gateway')
  assert.equal(sess.ws_host, cell)
  assert.equal(sess.region, region)
  assert.equal(sess.email, 'a@example.org')
  assert.match(sess.actor_arn, /user\/default\/alice$/)
  assert.doesNotMatch(JSON.stringify(sess), /private-group/)
  assert.equal(keyForSession(sess), result.key)
  assert.equal(keyForSession({ ...sess, email: 'changed@example.org' }), result.key)
  assert.notEqual(keyForSession({ ...sess, actor_arn: sess.actor_arn + '-other' }), result.key)
  const other = { ...sess, tenant_url: tenantUrl.replace('example', 'other') }
  assert.notEqual(accountIdentity(other, keyForSession(other)).accountId, result.accountId)
  const direct = createDirectBackend({ load, persist: s => store.set(result.key, s), fetchImpl })
  const session = await direct.session()
  assert.equal(session.id_token, 'new')
  assert.equal(session.provider, 'gateway')
  assert.equal(requests[4].url, discovery.tokenEndpoint)
  assert.deepEqual(Object.fromEntries(new URLSearchParams(requests[4].body)), {
    client_id: discovery.clientId, grant_type: 'refresh_token', refresh_token: 'first', resource: tenantUrl,
  })
  assert.equal(load().tokens.refresh_token, 'rotated')
  assert.equal(load().device_id, sess.device_id)
  // Magpie polls usage after sign-in. A social-only endpoint's 403 would
  // mark a valid enterprise login as expired.
  const beforeUsage = requests.length
  const usage = await plugin.auth.usage(async () => ({ ...result, type: 'api' }))
  assert.deepEqual(usage.windows, [])
  assert.equal(requests.length, beforeUsage)
  assert.ok(requests.every(call => call.redirect === 'error'))
  for (const privateValue of [nonce, q.get('state'), 'test-code', 'opaque', 'rotated']) {
    assert.ok(!trace.join('').includes(privateValue))
  }
})

test('SSO rejects untrusted discovery endpoints before network access and ignores foreign cells', async () => {
  let calls = 0
  const fetchImpl = async () => { calls++; return Response.json({ cellHost: 'attacker.invalid' }) }
  for (const update of [
    { authEndpoint: 'https://auth.example.org/authorize' },
    { tenantUrl: tenantUrl + '@attacker.invalid' },
    { tokenEndpoint: discovery.tokenEndpoint.replace('https:', 'http:') },
    { tokenEndpoint: auth + '.attacker.invalid/token' },
    { clientId: '' },
  ]) {
    await assert.rejects(enterpriseAuthorization(new URLSearchParams({ ...discovery, ...update }), { fetchImpl }), /Quick enterprise/)
  }
  assert.equal(calls, 0)
  assert.equal(await gatewayHost(tenantUrl, 'fixture', fetchImpl), new URL(tenantUrl).host)
})

test('SSO token failure never reflects secrets into the result page or logs', async t => {
  const trace = []
  const fetchImpl = async () => Response.json({ error: 'invalid_grant', error_description: 'private data' }, { status: 400 })
  const flow = await startOAuthLogin({ enterprise: true, port: 0, fetchImpl, log: msg => trace.push(msg) })
  t.after(flow.cancel)
  const [, nonce, port] = surface(flow.url)
  const base = 'http://127.0.0.1:' + port
  const r = await redirect(base, nonce)
  const state = new URL(r.headers.get('location')).searchParams.get('state')
  const result = await fetch(base + '/?state=' + state + '&code=private-code')
  assert.equal(result.status, 401)
  await assert.rejects(flow.done, /token request failed/)
  assert.doesNotMatch(await result.text() + trace.join(''), /private|invalid_grant/)
})

test('SSO reports port conflicts and releases the listener after cancellation', async t => {
  const first = await startOAuthLogin({ enterprise: true, port: 0 })
  t.after(first.cancel)
  const port = Number(surface(first.url)[2])
  await assert.rejects(startOAuthLogin({ enterprise: true, port }), /已被占用/)
  first.cancel()
  await assert.rejects(first.done, { kind: 'abort' })
  const next = await startOAuthLogin({ enterprise: true, port })
  next.cancel()
  await assert.rejects(next.done, { kind: 'abort' })
})

test('SSO rejects an expired session with no refresh grant', async () => {
  const direct = createDirectBackend({ load: () => ({ provider: 'gateway', jwt: 'expired', usable_until: 1 }) })
  await assert.rejects(direct.session(), { status: 401, kind: 'auth' })
})

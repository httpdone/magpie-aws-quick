// Quick Desktop connector (commercial partition, Quick-managed OAuth).
// The first callback is browser input. Validate all destinations before
// fetching metadata, redirecting the browser or sending a bearer token.
import { randomUUID } from 'node:crypto'

export const ENTERPRISE_LOGIN = 'https://quicksight.aws.amazon.com/sn/start/app-integrations/quickwork-enterprise-login'

export function isGatewayHost(host) {
  return typeof host === 'string' && /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+enterprise\.quick\.aws\.com$/.test(host)
}

function endpoint(value, name) {
  const u = URL.parse(value)
  if (!u || u.protocol !== 'https:' || u.port || u.username || u.password || u.hash || !isGatewayHost(u.hostname)) {
    throw new Error(`Invalid Quick enterprise ${name}. This sign-in requires a Quick Desktop connector with Quick web sign-in.`)
  }
  return u
}

export async function enterpriseAuthorization(q, { redirectUri, state, challenge, fetchImpl, signal }) {
  const tenant = endpoint(q.get('tenantUrl') || q.get('tenant_url'), 'tenant URL')
  const auth = endpoint(q.get('authEndpoint') || q.get('auth_endpoint'), 'authorization endpoint')
  const token = endpoint(q.get('tokenEndpoint') || q.get('token_endpoint'), 'token endpoint')
  const clientId = q.get('clientId') || q.get('client_id')
  if (!clientId) throw new Error('Quick enterprise discovery did not provide a client ID')
  const resource = q.get('resource') || tenant.origin
  const client = {
    client_id: clientId,
    token_endpoint: token.href,
    resource,
  }
  // Quick can advertise service-specific scopes in its authorization
  // server metadata. No dynamic IAM Identity Center registration is needed.
  let scope = 'openid profile email offline_access'
  try {
    const meta = await fetchImpl(`${auth.origin}/.well-known/oauth-authorization-server`, {
      redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    })
    const scopes = meta.ok && (await meta.json()).scopes_supported
    if (Array.isArray(scopes) && scopes.length && !scopes.includes('openid')) scope = scopes.join(' ')
  } catch { /* optional metadata */ }
  signal.throwIfAborted()
  for (const [k, v] of Object.entries({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri,
    state, code_challenge: challenge, code_challenge_method: 'S256', scope, resource,
  })) auth.searchParams.set(k, v)
  return {
    url: auth.href, client, tenant_url: tenant.origin,
    discovery: {
      region: q.get('region') || '', account: q.get('account') || '',
      namespace: q.get('namespace') || '',
    },
  }
}

// Enterprise OAuth uses a form-encoded public-client grant for both
// authorization_code and refresh_token. Never log the response body.
export async function enterpriseGrant(client, grant, fetchImpl, signal) {
  const url = endpoint(client.token_endpoint, 'token endpoint')
  const body = new URLSearchParams({ client_id: client.client_id, resource: client.resource, ...grant })
  const res = await fetchImpl(url.href, {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: body.toString(),
  }).catch(() => { throw new Error('Quick enterprise token request failed') })
  const tok = await res.json().catch(() => null)
  if (!res.ok || typeof tok?.access_token !== 'string' || !tok.access_token.trim()) {
    const err = new Error(`Quick enterprise token request failed (HTTP ${res.status}). Sign in again.`)
    err.status = res.ok || tok?.error === 'invalid_grant' ? 401 : res.status
    throw err
  }
  return {
    access_token: tok.access_token, id_token: tok.id_token || '',
    refresh_token: tok.refresh_token || grant.refresh_token || '',
    expires_in: Number(tok.expires_in) || 0,
  }
}

async function gatewayGet(tenant, path, access, fetchImpl, signal) {
  const timeout = AbortSignal.timeout(10000)
  try {
    const res = await fetchImpl(tenant.origin + path, {
      method: 'GET', redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { Accept: 'application/json', Authorization: `Bearer ${access}`, 'x-amzn-qs-internal-trace-id': randomUUID() },
    })
    if (res.ok) return await res.json()
  } catch { /* optional lookup */ }
  signal?.throwIfAborted()
  return null
}

// The gateway can issue an opaque access token without an ID token. Use the
// authenticated user's ARN to keep re-logins on the same Magpie account.
// Retain only the fields used for identity, never the full directory record.
export async function enterpriseProfile(tenantUrl, access, fetchImpl, signal) {
  const tenant = endpoint(tenantUrl, 'tenant URL')
  const data = await gatewayGet(tenant, '/identityservice/users/currentUser', access, fetchImpl, signal)
  if (!data?.User) return null
  const user = data.User
  return {
    userArn: user.Arn || user.InternalArn, userName: user.UserName,
    email: user.Email, displayName: user.displayName,
    awsAccountId: data.AwsAccountId, accountName: data.AccountName,
  }
}

// The tenant host also routes chat when its optional cell discovery is
// unavailable. A cell is always in the same Quick enterprise DNS zone.
export async function gatewayHost(tenantUrl, access, fetchImpl, signal) {
  const tenant = endpoint(tenantUrl, 'tenant URL')
  const data = await gatewayGet(tenant, '/v1/discovery', access, fetchImpl, signal)
  return isGatewayHost(data?.cellHost) ? data.cellHost : tenant.host
}

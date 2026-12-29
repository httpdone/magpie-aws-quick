import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AwsQuickAuthPlugin } from '../index.mjs'
import { effortFor } from '../lib/translate.mjs'

const efforts = { none: 'off', low: 'low', medium: 'medium', high: 'high', max: 'max' }

test('every agent mode declares the supported reasoning variants', async () => {
  const { provider } = await AwsQuickAuthPlugin(null, {})
  const models = await provider.models({}, { auth: { type: 'api', key: 'test' } })
  for (const mode of ['fast', 'balanced', 'smart', 'advanced']) {
    assert.deepEqual(Object.keys(models[mode].variants), Object.keys(efforts), mode)
  }
})

test('each reasoning variant maps to its Quick thinking_effort', () => {
  for (const [variant, expected] of Object.entries(efforts)) {
    assert.equal(effortFor(variant, {}), expected, variant)
  }
})

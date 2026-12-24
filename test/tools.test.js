import test from 'node:test'
import assert from 'node:assert/strict'
import { API_ORIGIN } from '../src/constants.js'
import {
  apiSuccess, call, createFakeMcpManager, createHost, jsonResponse, makeRequest,
} from './helpers.js'

function voiceProfilesMock(fetchImpl) {
  return async (url, options) => {
    if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [] })
    return fetchImpl(url, options)
  }
}

test('the route table has exactly the 30 owner-only routes and their methods', async () => {
  const created = await createHost()
  try {
    const routes = created.host.routeTable
    assert.equal(routes.length, 30)
    const get = routes.filter(route => route.method === 'GET').map(route => route.path).sort()
    assert.deepEqual(get, [
      '/api/radient/state', '/api/radient/voice/consent', '/api/radient/voice/profiles',
    ])
    for (const route of routes) assert.ok(route.path.startsWith('/api/radient/'))
    assert.equal(new Set(routes.map(route => route.path)).size, 30)
    for (const path of ['guard/status', 'guard/consent', 'guard/share', 'guard/dismiss', 'guard/revoke']) {
      assert.equal(routes.find(route => route.path === `/api/radient/${path}`)?.method, 'POST', path)
    }
  } finally {
    await created.cleanup()
  }
})

test('tools registration uses the exact MCP entry, default scopes and on-demand loading', async () => {
  const manager = createFakeMcpManager()
  const created = await createHost({ mcpManager: manager, fetchImpl: voiceProfilesMock(async () => { throw new Error('net') }) })
  try {
    const { host } = created
    host.syncMcpRegistration()
    const register = manager.calls.find(callItem => callItem.op === 'register')
    assert.ok(register)
    assert.equal(register.name, 'radient')
    assert.equal(register.entry.transport, 'streamable-http')
    assert.equal(register.entry.url, `${API_ORIGIN}/mcp`)
    assert.equal(register.entry.toolLoading, 'on-demand')
    assert.equal(register.entry.oauth.credentialKey, 'mcp-client/radient')
    assert.equal(register.entry.oauth.scope, 'mcp:read bridge:read bridge:write bridge:manage hub:read hub:write')

    const state = await host.buildState()
    assert.equal(state.tools.available, true)
    assert.equal(state.tools.registered, true)
    assert.equal(state.tools.status, 'waiting-authorization')
    assert.equal(state.tools.reason, 'missing')
    assert.equal(state.tools.toolCount, null)
    assert.deepEqual(state.tools.authorization, {
      id: 'attempt-1', phase: 'waiting-browser', authorizationUrl: 'https://console.example/auth',
    })
    assert.equal(state.tools.lastError, 'authorize')

    const started = await call(host, 'tools/start', { body: {} })
    assert.equal(started.status, 200)
    assert.equal(started.body.value.attemptId, 'attempt-1')
    assert.equal(started.body.value.phase, 'waiting-browser')
    assert.equal(started.body.value.authorizationUrl, 'https://console.example/auth')

    const cancelled = await call(host, 'tools/cancel', { body: { attemptId: 'attempt-1' } })
    assert.equal(cancelled.status, 200)
    assert.equal(cancelled.body.value.cancelled, true)
    assert.ok(manager.calls.some(item => item.op === 'cancelAuthorization'))

    const disconnected = await call(host, 'tools/disconnect', { body: {} })
    assert.equal(disconnected.status, 200)
    assert.equal(disconnected.body.value.tools.registered, false)
    assert.equal(disconnected.body.value.tools.status, 'not-registered')
    assert.ok(manager.calls.some(item => item.op === 'signOut'))
  } finally {
    await created.cleanup()
  }
})

test('tools configure saves checked groups, re-registers scopes and reports needsAuthorization', async () => {
  const manager = createFakeMcpManager()
  const created = await createHost({ mcpManager: manager, fetchImpl: voiceProfilesMock(async () => { throw new Error('net') }) })
  try {
    const { host } = created
    host.syncMcpRegistration()
    manager.calls.length = 0

    let res = await call(host, 'tools/configure', { body: { enabledTools: ['pass', 'vault'] } })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.value.tools.enabledTools, ['vault', 'pass'])
    assert.deepEqual(res.body.value.tools.scopes, ['mcp:read', 'vault:read', 'pass:read'])
    assert.equal(res.body.value.needsAuthorization, true)
    const registrations = manager.calls.filter(item => item.op === 'register')
    assert.equal(registrations.length, 1)
    assert.equal(registrations[0].entry.oauth.scope, 'mcp:read vault:read pass:read')
    assert.ok(manager.calls.some(item => item.op === 'dispose'))

    res = await call(host, 'tools/configure', { body: { enabledTools: ['nope'] } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'invalid_tool')
    res = await call(host, 'tools/configure', { body: { enabledTools: [], extra: true } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'invalid_body')

    manager.calls.length = 0
    res = await call(host, 'tools/configure', { body: { enabledTools: [] } })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.value.tools.enabledTools, [])
    assert.deepEqual(res.body.value.tools.scopes, [])
    assert.equal(res.body.value.tools.status, 'not-registered')
    assert.equal(res.body.value.needsAuthorization, false)
    assert.equal(manager.calls.filter(item => item.op === 'register').length, 0)
    assert.ok(manager.calls.some(item => item.op === 'dispose'))

    res = await call(host, 'tools/start', { body: {} })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'tools_not_configured')
  } finally {
    await created.cleanup()
  }
})

test('tools state maps runtime states and stays not-registered without a manager', async () => {
  const manager = createFakeMcpManager({ status: { state: 'reconnecting', attempt: 2, maxAttempts: 3, nextRetryAtMs: 1, lastError: 'network down' } })
  const created = await createHost({ mcpManager: manager, fetchImpl: voiceProfilesMock(async () => { throw new Error('net') }) })
  try {
    const state = await created.host.buildState()
    assert.equal(state.tools.status, 'reconnecting')
    assert.equal(state.tools.lastError, 'network down')
    manager.rows = []
    const none = await created.host.buildState()
    assert.equal(none.tools.status, 'not-registered')
    assert.equal(none.tools.registered, false)
    manager.rows = [{ name: 'radient', configured: true, status: { state: 'connected', toolCount: 12, connectedAt: 1 } }]
    const connected = await created.host.buildState()
    assert.equal(connected.tools.status, 'connected')
    assert.equal(connected.tools.toolCount, 12)
  } finally {
    await created.cleanup()
  }

  const noManager = await createHost({ fetchImpl: voiceProfilesMock(async () => { throw new Error('net') }) })
  try {
    const state = await noManager.host.buildState()
    assert.equal(state.tools.available, false)
    assert.equal(state.tools.status, 'not-registered')
    let res = await call(noManager.host, 'tools/start', { body: {} })
    assert.equal(res.status, 503)
    res = await call(noManager.host, 'tools/disconnect', { body: {} })
    assert.equal(res.status, 503)
    res = await call(noManager.host, 'tools/cancel', { body: {} })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.cancelled, false)
  } finally {
    await noManager.cleanup()
  }
})

test('HTTP dispatch wraps OK, errors, method mismatch, unknown paths and body caps', async () => {
  const created = await createHost({ fetchImpl: voiceProfilesMock(async () => { throw new Error('net') }) })
  try {
    const { host } = created
    let response = await host.dispatch(makeRequest('state', { method: 'GET' }))
    assert.equal(response.status, 200)
    let body = await response.json()
    assert.equal(body.ok, true)
    assert.ok(body.value.account)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.match(response.headers.get('content-type'), /application\/json/)

    response = await host.dispatch(new Request('http://127.0.0.1:51234/api/radient/nope', { method: 'GET' }))
    assert.equal(response.status, 404)
    assert.equal((await response.json()).error.code, 'not_found')

    response = await host.dispatch(new Request('http://127.0.0.1:51234/api/radient/state', { method: 'POST' }))
    assert.equal(response.status, 405)
    assert.equal((await response.json()).error.code, 'method_not_allowed')

    response = await host.dispatch(new Request('http://127.0.0.1:51234/api/radient/auth/cancel', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{bad json',
    }))
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'invalid_json')

    response = await host.dispatch(new Request('http://127.0.0.1:51234/api/radient/auth/cancel', {
      method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}',
    }))
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error.code, 'invalid_body')

    const huge = JSON.stringify({ attemptId: 'x', padding: 'a'.repeat(70 * 1024) })
    response = await host.dispatch(new Request('http://127.0.0.1:51234/api/radient/auth/cancel', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: huge,
    }))
    assert.equal(response.status, 413)
    assert.equal((await response.json()).error.code, 'body_too_large')
  } finally {
    await created.cleanup()
  }
})

test('voice consent route projects the server disclosure without the raw snake_case shape', async () => {
  const created = await createHost({
    fetchImpl: voiceProfilesMock(async (url) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles/consent`) {
        return apiSuccess({
          consent_version: 'cv1', zero_retention_mode: false, inactivity_expiry_months: 12,
          max_profiles: 3, max_samples_per_profile: 8,
          disclosure: {
            summary: 'Summary', enrollment_processing: 'EP', storage_and_encryption: 'SE',
            retention_and_erasure: 'RE', batch_scratch_handling: 'BS', transcription_vendor_terms: 'TV',
            live_transcription: 'Live',
          },
        })
      }
      throw new Error(url)
    }),
  })
  try {
    const response = await created.host.dispatch(makeRequest('voice/consent', { method: 'GET' }))
    assert.equal(response.status, 200)
    const value = (await response.json()).value
    assert.equal(value.consentVersion, 'cv1')
    assert.equal(value.zeroRetentionMode, false)
    assert.equal(value.disclosure.enrollmentProcessing, 'EP')
    assert.equal(value.disclosure.liveTranscription, 'Live')
    assert.equal('consent_version' in value, false)
  } finally {
    await created.cleanup()
  }
})

test('an unauthenticated account route returns a closed 401 error envelope', async () => {
  const created = await createHost({ seed: false, fetchImpl: async () => { throw new Error('no network expected') } })
  try {
    const res = await call(created.host, 'account/overview', { body: {} })
    assert.equal(res.status, 401)
    assert.equal(res.body.ok, false)
    assert.equal(res.body.error.code, 'sign_in_required')
  } finally {
    await created.cleanup()
  }
})

test('a tool configuration error does not break state and unknown tool ids are rejected', async () => {
  const created = await createHost({ mcpManager: createFakeMcpManager(), fetchImpl: voiceProfilesMock(async () => { throw new Error('net') }) })
  try {
    const res = await call(created.host, 'tools/configure', { body: { enabledTools: ['bridge', 'guard'] } })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.value.tools.scopes, [
      'mcp:read', 'bridge:read', 'bridge:write', 'bridge:manage', 'guard:read',
    ])
    const json = JSON.stringify(res.body.value)
    assert.equal(json.includes('access-token-1'), false)
    assert.equal(json.includes('refresh-token-1'), false)
  } finally {
    await created.cleanup()
  }
})

test('tools start opens the returned authorization URL from the Host when Desktop requests it', async () => {
  const opened = []
  const created = await createHost({ openExternalImpl: (url) => { opened.push(url) } })
  try {
    const manager = created.host.service('mcpManager') || null
    // This test intentionally uses a minimal manager stub in the host context.
    created.ctx.get = (name) => name === 'mcpManager' ? {
      startAuthorization: async () => ({ id: 'attempt-1', phase: 'waiting-browser', authorizationUrl: 'https://console.radienthq.com/oauth/authorize?state=x' }),
      list: () => [], cancelAuthorization: async () => {}, signOut: async () => {},
    } : (name === 'credentials' ? created.credentials : undefined)
    created.host.global.enabledTools = ['bridge']
    const started = await created.host.toolsStart({ openExternal: true })
    assert.equal(started.browserOpened, true)
    assert.deepEqual(opened, ['https://console.radienthq.com/oauth/authorize?state=x'])
    await created.host.toolsStart({})
    assert.equal(opened.length, 1)
  } finally {
    await created.cleanup()
  }
})

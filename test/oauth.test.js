import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import {
  base64url, buildAuthorizeUrl, callbackRedirectUri, createPkcePair, createState,
  isLoopbackOrigin, matchesCallbackRequest, stateMatches, validateCallback,
} from '../src/pkce.js'
import { API_ORIGIN, TOKEN_URL, CLIENT_ID } from '../src/constants.js'
import { NOW, apiSuccess, createFakeWebServer, createHost, fakeResponse, jsonResponse } from './helpers.js'

test('PKCE verifier/challenge pair is S256 and URL-safe', () => {
  const { verifier, challenge, method } = createPkcePair()
  assert.equal(method, 'S256')
  assert.ok(verifier.length >= 43 && verifier.length <= 128)
  assert.match(verifier, /^[A-Za-z0-9_-]+$/)
  assert.equal(challenge, base64url(createHash('sha256').update(verifier).digest()))
  assert.equal(createState().length, 43)
  assert.notEqual(createPkcePair().verifier, verifier)
})

test('authorize URL carries the exact contract parameters', () => {
  const redirectUri = callbackRedirectUri('http://127.0.0.1:51234')
  assert.equal(redirectUri, 'http://127.0.0.1:51234/callback')
  const url = new URL(buildAuthorizeUrl({ redirectUri, state: 'st', challenge: 'ch' }))
  assert.equal(url.origin + url.pathname, 'https://console.radienthq.com/oauth/authorize')
  assert.equal(url.searchParams.get('response_type'), 'code')
  assert.equal(url.searchParams.get('client_id'), CLIENT_ID)
  assert.equal(url.searchParams.get('redirect_uri'), redirectUri)
  assert.equal(url.searchParams.get('state'), 'st')
  assert.equal(url.searchParams.get('code_challenge'), 'ch')
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256')
  assert.equal(url.searchParams.get('scope'), 'openid profile email offline_access')
})

test('loopback origin validation refuses remote hosts and credentials', () => {
  assert.equal(isLoopbackOrigin('http://127.0.0.1:60307'), true)
  assert.equal(isLoopbackOrigin('http://localhost:60307'), true)
  assert.equal(isLoopbackOrigin('http://[::1]:60307'), true)
  assert.equal(isLoopbackOrigin('http://127.0.0.2:1'), true)
  assert.equal(isLoopbackOrigin('https://evil.example.com'), false)
  assert.equal(isLoopbackOrigin('http://127.0.0.1.evil.com'), false)
  assert.equal(isLoopbackOrigin('http://user@127.0.0.1:1'), false)
  assert.equal(isLoopbackOrigin('not a url'), false)
})

test('state compare and callback validation are strict and one-way', () => {
  assert.equal(stateMatches('abc', 'abc'), true)
  assert.equal(stateMatches('abc', 'abd'), false)
  assert.equal(stateMatches('abc', ''), false)
  assert.equal(stateMatches('abc', 'abcd'), false)

  const attempt = { state: 'good', expiresAt: NOW + 1000 }
  const parsed = new URL('http://x/callback?state=good&code=c1')
  assert.deepEqual(validateCallback({ attempt, parsed, now: NOW }), { ok: true, code: 'c1' })
  assert.equal(validateCallback({ attempt, parsed: new URL('http://x/callback?state=bad&code=c1'), now: NOW }).reason, 'state')
  assert.equal(validateCallback({ attempt, parsed, now: NOW + 2000 }).reason, 'expired')
  assert.equal(validateCallback({ attempt, parsed: new URL('http://x/callback?state=good'), now: NOW }).reason, 'missing_code')
  assert.equal(validateCallback({ attempt, parsed: new URL('http://x/callback?state=good&error=access_denied'), now: NOW }).reason, 'denied')
  assert.equal(validateCallback({ attempt, parsed: new URL('http://x/callback?state=good&state=bad&code=c'), now: NOW }).reason, 'state')
})

test('callback request matching is exact authority + /callback', () => {
  const base = { origin: 'http://127.0.0.1:51234', method: 'GET', hostHeader: '127.0.0.1:51234' }
  assert.ok(matchesCallbackRequest({ ...base, url: '/callback?code=a&state=b' }))
  assert.equal(matchesCallbackRequest({ ...base, method: 'POST', url: '/callback?code=a' }), null)
  assert.equal(matchesCallbackRequest({ ...base, url: '/callback/other' }), null)
  assert.equal(matchesCallbackRequest({ ...base, url: '/api/radient/state' }), null)
  assert.equal(matchesCallbackRequest({ ...base, hostHeader: 'evil.example.com', url: 'http://evil.example.com/callback?state=a' }), null)
})

test('auth start returns URL and a live temporary listener; wrong state is rejected and cleans up', async () => {
  const created = await createHost({ seed: false, webServer: createFakeWebServer() })
  try {
    const started = await created.host.authStart({})
    assert.ok(started.authorizeUrl.startsWith('https://console.radienthq.com/oauth/authorize?'))
    assert.equal(started.attemptId, created.host.authAttempt.id)
    assert.ok(started.expiresAt > NOW)
    assert.equal(created.requestListeners.size, 1)
    const attempt = created.host.authAttempt
    assert.equal(new URL(started.authorizeUrl).searchParams.get('state'), attempt.state)

    const wrong = fakeResponse()
    const listener = [...created.requestListeners][0]
    let nextCalled = false
    await listener(
      { method: 'GET', url: `/callback?state=wrong&code=c`, headers: { host: '127.0.0.1:51234' } },
      wrong,
      async () => { nextCalled = true },
    )
    assert.equal(wrong.statusCode, 400)
    assert.equal(nextCalled, false)
    assert.equal(created.host.authAttempt, null, 'wrong state must consume the single-use attempt')
    assert.equal(created.requestListeners.size, 0)

    const second = await created.host.authStart({})
    assert.equal(created.requestListeners.size, 1)
    const cancelled = created.host.authCancel({ attemptId: second.attemptId })
    assert.deepEqual(cancelled, { cancelled: true })
    assert.equal(created.host.authAttempt, null)
    assert.equal(created.requestListeners.size, 0)
    assert.deepEqual(created.host.authCancel({}), { cancelled: false })
    assert.equal(second.attemptId === started.attemptId, false)
  } finally {
    await created.cleanup()
  }
})

test('auth callback exchanges the code, verifies /v1/me, stores the grant once and cleans up', async () => {
  let tokenCalls = 0
  let meCalls = 0
  const created = await createHost({
    seed: false,
    webServer: createFakeWebServer(),
    fetchImpl: async (url, options) => {
      if (url === TOKEN_URL) {
        tokenCalls += 1
        const body = JSON.parse(options.body)
        assert.equal(body.grant_type, 'authorization_code')
        assert.equal(body.client_id, CLIENT_ID)
        assert.equal(body.code, 'auth-code')
        assert.equal(body.redirect_uri, 'http://127.0.0.1:51234/callback')
        assert.ok(body.code_verifier.length >= 43)
        return jsonResponse({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600, scope: 'openid profile email offline_access' })
      }
      if (url === `${API_ORIGIN}/v1/me`) {
        meCalls += 1
        return apiSuccess({
          account: { id: 'acc_1', name: 'Ada Lovelace', email: 'ada@example.com', tenant_id: 'ten_home' },
          memberships: [{
            tenant_id: 'ten_home', tenant_name: 'Home', role: 'owner', status: 'active', is_home: true,
            plan: { status: 'none', seats: null },
          }],
          identity: { email: 'ada@example.com' },
        })
      }
      throw new Error(`unexpected fetch ${url}`)
    },
  })
  try {
    const started = await created.host.authStart({})
    const attempt = created.host.authAttempt
    assert.equal(attempt.state, new URL(started.authorizeUrl).searchParams.get('state'))
    const listener = [...created.requestListeners][0]
    const res = fakeResponse()
    await listener(
      { method: 'GET', url: `/callback?code=auth-code&state=${attempt.state}`, headers: { host: '127.0.0.1:51234' } },
      res,
      async () => { throw new Error('callback must not call next') },
    )
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['content-type'], 'text/html; charset=utf-8')
    assert.equal(res.headers['cache-control'], 'no-store')
    assert.match(res.headers['content-security-policy'], /default-src 'none'/)
    assert.match(res.body, /signed in/i)
    assert.equal(tokenCalls, 1)
    assert.equal(meCalls, 1)
    assert.equal(created.host.authAttempt, null)
    assert.equal(created.requestListeners.size, 0)
    assert.equal(created.host.signedIn, true)
    assert.ok(created.host.pollTimer)
    assert.ok(created.host.initialSyncTimer)
    const stored = created.credentials.records.get('dsh-radient/account')
    assert.equal(stored.kind, 'grant')
    assert.equal(stored.payload.format, 'radient-dsh-account-v1')
    assert.equal(stored.payload.accessToken, 'at-1')
    assert.equal(stored.payload.refreshToken, 'rt-1')
    assert.equal(stored.payload.clientId, CLIENT_ID)
    assert.equal(stored.payload.accessTokenExpiresAt, NOW + 3600 * 1000)
    assert.equal(stored.payload.issuer, API_ORIGIN)
    assert.equal(created.host.global.selectedTenantId, 'ten_home')
    assert.equal(created.host.accountProfile.email, 'ada@example.com')
    assert.equal(JSON.stringify(await created.host.buildState()).includes('at-1'), false)

    // Replaying the consumed state no longer reaches our listener; no second exchange.
    assert.equal(created.host.authAttempt, null)
    assert.equal(created.requestListeners.size, 0)
    assert.equal(tokenCalls, 1)
  } finally {
    await created.cleanup()
  }
})

test('expired attempt is rejected and cleaned up', async () => {
  const created = await createHost({ seed: false, webServer: createFakeWebServer() })
  try {
    const started = await created.host.authStart({})
    created.host.authAttempt.expiresAt = NOW - 1
    const listener = [...created.requestListeners][0]
    const res = fakeResponse()
    await listener(
      { method: 'GET', url: `/callback?code=c&state=${created.host.authAttempt.state}`, headers: { host: '127.0.0.1:51234' } },
      res,
      async () => {},
    )
    assert.equal(res.statusCode, 400)
    assert.match(res.body, /expired/i)
    assert.equal(created.host.authAttempt, null)
    assert.equal(created.requestListeners.size, 0)
    assert.equal(started.attemptId.length > 0, true)
  } finally {
    await created.cleanup()
  }
})

test('account auth start can open the authorize URL from the Host for DSH Desktop', async () => {
  const opened = []
  const created = await createHost({ webServer: createFakeWebServer(), openExternalImpl: (url) => { opened.push(url) } })
  try {
    const started = await created.host.authStart({ openExternal: true })
    assert.equal(started.browserOpened, true)
    assert.equal(opened.length, 1)
    assert.equal(opened[0], started.authorizeUrl)
    assert.match(opened[0], /^https:\/\/console\.radienthq\.com\/oauth\/authorize\?/)
    await created.host.authStart({})
    assert.equal(opened.length, 1, 'web clients opt in and use their own click-time browser opening')
    await assert.rejects(created.host.authStart({ openExternal: 'yes' }), /openExternal/)
  } finally {
    await created.cleanup()
  }
})

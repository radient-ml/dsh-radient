import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildOverview, mapCapacity, mapMe, mapPlan, mapTrialEligibility, mapUsage,
} from '../src/account.js'
import { API_ORIGIN, TOKEN_URL } from '../src/constants.js'
import { NOW, apiSuccess, call, createHost, jsonResponse, seedAccount } from './helpers.js'

test('mapMe projects camelCase memberships with plan fields and no extra data', () => {
  const me = mapMe({
    identity: { email: 'identity@example.com' },
    account: { id: 'acc_1', name: 'Ada', email: 'ada@example.com', tenant_id: 'ten_home', role: 'owner' },
    memberships: [{
      tenant_id: 'ten_home', tenant_name: 'Home', role: 'owner', status: 'active', is_home: true,
      plan: { status: 'active', seats: 3, trial_end: '2027-01-01T00:00:00Z', entitlement_source: 'paid' },
    }],
    verification: { email_verified: true },
  })
  assert.deepEqual(me.account, { accountId: 'acc_1', name: 'Ada', email: 'ada@example.com', tenantId: 'ten_home' })
  assert.deepEqual(me.memberships[0], {
    tenantId: 'ten_home', tenantName: 'Home', role: 'owner', status: 'active', isHome: true,
    plan: { status: 'active', seats: 3, trialEnd: '2027-01-01T00:00:00Z', entitlementSource: 'paid' },
  })
})

test('capacity and usage project server-computed numbers', () => {
  const credits = mapCapacity({
    total_balance: 12.5,
    total_held_credits: 2,
    sources: [{ tenant_id: 'ten_a', tenant_name: 'A', kind: 'own', role: 'owner', available: true, credits: { balance: 10.5 }, held_credits: 2 }],
  }, NOW)
  assert.equal(credits.total, 12.5)
  assert.equal(credits.totalHeld, 2)
  assert.equal(credits.asOf, new Date(NOW).toISOString())
  assert.deepEqual(credits.sources[0], {
    tenantId: 'ten_a', tenantName: 'A', kind: 'own', role: 'owner', available: true, credits: 10.5, heldCredits: 2,
  })

  const usage = mapUsage({
    window: { start: '2026-11-01T00:00:00Z', end: '2026-12-01T00:00:00Z' },
    total: { total_cost: 1.25, total_requests: 4, total_tokens: 900 },
    sources: [{ tenant_id: 'ten_a', tenant_name: 'A', kind: 'team', role: 'member', consumable: true, total_cost: 1.25, total_requests: 4, total_tokens: 900 }],
  }, { start: 'fallback-start', end: 'fallback-end' })
  assert.equal(usage.start, '2026-11-01T00:00:00Z')
  assert.equal(usage.end, '2026-12-01T00:00:00Z')
  assert.equal(usage.totalCost, 1.25)
  assert.equal(usage.totalRequests, 4)
  assert.equal(usage.totalTokens, 900)
  assert.equal(usage.sources[0].consumable, true)

  const fallback = mapUsage({ total: {}, sources: [] }, { start: 's', end: 'e' })
  assert.equal(fallback.start, 's')
  assert.equal(fallback.end, 'e')
  assert.equal(fallback.totalCost, 0)
})

test('plan and trial eligibility projections keep only contract fields', () => {
  const plan = mapPlan({
    plan: 'team', status: 'active', seats: 4, cancel_at_period_end: false,
    current_period_end: '2027-02-01T00:00:00Z', source: 'stripe', entitlement_source: 'paid',
    trial: { state: 'active', trial_start: '2026-12-01T00:00:00Z', trial_end: '2027-01-01T00:00:00Z', days_left: 10, ended_at: null },
  })
  assert.equal(plan.plan, 'team')
  assert.equal(plan.seats, 4)
  assert.equal(plan.cancelAtPeriodEnd, false)
  assert.equal(plan.entitlementSource, 'paid')
  assert.deepEqual(plan.trial, { state: 'active', trialStart: '2026-12-01T00:00:00Z', trialEnd: '2027-01-01T00:00:00Z', daysLeft: 10 })
  assert.equal(mapPlan(null), null)

  const trial = mapTrialEligibility({
    eligible: true, reason: null, tenant_id: 'ten_home', tenant_name: 'Home', trial_days: 30,
    would_end_at: '2027-01-22T00:00:00Z', terms_version: 'v2', terms_url: 'https://console.example/terms',
    subscribe_url: 'https://console.example/team', trial: null, seat_price: { amount_cents: 995 },
  })
  assert.deepEqual(trial, {
    eligible: true, reason: null, tenantId: 'ten_home', tenantName: 'Home', trialDays: 30,
    wouldEndAt: '2027-01-22T00:00:00Z', termsVersion: 'v2', termsUrl: 'https://console.example/terms',
    subscribeUrl: 'https://console.example/team', trial: null,
  })
  assert.equal(mapTrialEligibility({ eligible: 'yes' }), null)
})

test('buildOverview accepts a mapped /v1/me and tolerates partial blocks', () => {
  const me = mapMe({
    account: { id: 'acc_1', name: 'Ada', email: 'ada@example.com' },
    memberships: [{ tenant_id: 'ten_home', tenant_name: 'Home', role: 'owner', status: 'active', is_home: true, plan: { status: 'none', seats: null } }],
  })
  const overview = buildOverview({
    me,
    capacity: null,
    usage: null,
    trial: null,
    plan: null,
    selectedTenantId: 'ten_home',
    now: NOW,
    startIso: '2026-11-23T00:00:00.000Z',
    endIso: '2026-12-23T00:00:00.000Z',
    partialErrors: { capacity: 'Could not load credits.', usage: 'Could not load usage.', trial: 'Trial eligibility is temporarily unavailable.' },
  })
  assert.equal(overview.account.accountId, 'acc_1')
  assert.equal(overview.memberships[0].tenantId, 'ten_home')
  assert.equal(overview.selectedTenantId, 'ten_home')
  assert.equal(overview.credits.total, null)
  assert.deepEqual(overview.credits.sources, [])
  assert.equal(overview.usage.totalCost, 0)
  assert.equal(overview.trial, null)
  assert.equal(overview.plan, null)
  assert.match(overview.links.team, /tenant=ten_home$/)
  assert.deepEqual(overview.partialErrors, {
    capacity: 'Could not load credits.', usage: 'Could not load usage.', trial: 'Trial eligibility is temporarily unavailable.',
  })
})

function meBody(overrides = {}) {
  return {
    account: { id: 'acc_1', name: 'Ada', email: 'ada@example.com', tenant_id: 'ten_home' },
    memberships: [{
      tenant_id: 'ten_home', tenant_name: 'Home', role: 'owner', status: 'active', is_home: true,
      plan: { status: 'none', seats: null },
    }],
    ...overrides,
  }
}

function overviewFetch(url, options = {}) {
  if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [] })
  if (url === `${API_ORIGIN}/v1/me`) return apiSuccess(meBody())
  if (url === `${API_ORIGIN}/v1/me/billing-sources/capacity`) {
    return apiSuccess({ total_balance: 3, total_held_credits: 0, sources: [] })
  }
  if (url.startsWith(`${API_ORIGIN}/v1/me/billing-sources/usage?`)) {
    return apiSuccess({ window: { start: 'a', end: 'b' }, total: { total_cost: 0, total_requests: 0, total_tokens: 0 }, sources: [] })
  }
  if (url === `${API_ORIGIN}/v1/team-trial/eligibility`) {
    return apiSuccess({ eligible: false, reason: 'already_subscribed', tenant_id: 'ten_home', tenant_name: 'Home', trial_days: 30, would_end_at: '2027-01-22T00:00:00Z', terms_version: 'v1', terms_url: 'https://c/t', subscribe_url: 'https://c/s', trial: null })
  }
  if (url === `${API_ORIGIN}/v1/tenants/ten_home/plan`) {
    return apiSuccess({ plan: null, status: 'none', seats: null, cancel_at_period_end: null, current_period_end: null, source: null })
  }
  throw new Error(`unexpected fetch ${options.method ?? 'GET'} ${url}`)
}

test('account overview route composes the five reads and keeps working when one block fails', async () => {
  const created = await createHost({
    fetchImpl: async (url, options) => {
      if (url === `${API_ORIGIN}/v1/team-trial/eligibility`) return jsonResponse({ error: 'down' }, 503)
      return overviewFetch(url, options)
    },
  })
  try {
    const { status, body } = await call(created.host, 'account/overview', { body: {} })
    assert.equal(status, 200)
    assert.equal(body.ok, true)
    assert.equal(body.value.account.email, 'ada@example.com')
    assert.equal(body.value.credits.total, 3)
    assert.equal(body.value.trial, null)
    assert.equal(body.value.partialErrors.trial, 'Trial eligibility is temporarily unavailable.')
    assert.equal(body.value.selectedTenantId, 'ten_home')
    assert.equal(body.value.plan.status, 'none')
  } finally {
    await created.cleanup()
  }
})

test('account/select rejects a tenant that is not a membership', async () => {
  const created = await createHost({ fetchImpl: async (url) => {
    if (url === `${API_ORIGIN}/v1/me`) return apiSuccess(meBody())
    throw new Error(url)
  } })
  try {
    const selected = await call(created.host, 'account/select', { body: { tenantId: 'ten_home' } })
    assert.equal(selected.status, 200)
    assert.equal(selected.body.value.selectedTenantId, 'ten_home')
    const rejected = await call(created.host, 'account/select', { body: { tenantId: 'ten_other' } })
    assert.equal(rejected.status, 400)
    assert.equal(rejected.body.error.code, 'not_a_member')
  } finally {
    await created.cleanup()
  }
})

test('trial start guard refuses without explicit confirmation, ineligible accounts and changed terms', async () => {
  let eligibility = { eligible: true, tenant_id: 'ten_home', terms_version: 'v1' }
  const posts = []
  const created = await createHost({
    fetchImpl: async (url, options = {}) => {
      if (url === `${API_ORIGIN}/v1/team-trial/eligibility`) return apiSuccess(eligibility)
      if (url === `${API_ORIGIN}/v1/tenants/ten_home/team-trial` && options.method === 'POST') {
        posts.push(JSON.parse(options.body))
        return apiSuccess({ trial: { state: 'active' } })
      }
      if (url === `${API_ORIGIN}/v1/me`) return apiSuccess(meBody())
      return overviewFetch(url, options)
    },
  })
  try {
    let res = await call(created.host, 'trial/start', { body: { tenantId: 'ten_home', termsVersion: 'v1', confirm: false } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'confirmation_required')
    assert.equal(posts.length, 0)

    eligibility = { eligible: false, reason: 'not_owner', tenant_id: 'ten_home', terms_version: 'v1' }
    res = await call(created.host, 'trial/start', { body: { tenantId: 'ten_home', termsVersion: 'v1', confirm: true } })
    assert.equal(res.status, 403)
    assert.equal(res.body.error.code, 'trial_not_eligible')
    assert.equal(posts.length, 0)

    eligibility = { eligible: true, tenant_id: 'ten_home', terms_version: 'v2' }
    res = await call(created.host, 'trial/start', { body: { tenantId: 'ten_home', termsVersion: 'v1', confirm: true } })
    assert.equal(res.status, 409)
    assert.equal(res.body.error.code, 'terms_changed')
    assert.equal(posts.length, 0)

    eligibility = { eligible: true, tenant_id: 'ten_home', terms_version: 'v1' }
    res = await call(created.host, 'trial/start', { body: { tenantId: 'ten_home', termsVersion: 'v1', confirm: true } })
    assert.equal(res.status, 200)
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0], { terms_version: 'v1', terms_accepted: true })
    assert.equal(res.body.value.selectedTenantId, 'ten_home')
  } finally {
    await created.cleanup()
  }
})

test('token refresh is a single flight and preserves the rotated refresh token', async () => {
  const calls = []
  let release
  const gate = new Promise(resolve => { release = resolve })
  const created = await createHost({
    account: { accessTokenExpiresAt: NOW - 1000 },
    fetchImpl: async (url, options) => {
      if (url !== TOKEN_URL) return apiSuccess({ profiles: [] })
      calls.push({ url, body: JSON.parse(options.body) })
      await gate
      return jsonResponse({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600, token_type: 'Bearer' })
    },
  })
  try {
    const p1 = created.host.refreshAccessToken(true)
    const p2 = created.host.refreshAccessToken(true)
    const p3 = created.host.refreshAccessToken(true)
    release()
    const results = await Promise.all([p1, p2, p3])
    assert.equal(calls.length, 1)
    assert.equal(calls[0].body.grant_type, 'refresh_token')
    assert.equal(calls[0].body.client_id, 'dsh-radient')
    assert.equal(calls[0].body.refresh_token, 'refresh-token-1')
    for (const result of results) {
      assert.equal(result.accessToken, 'at-2')
      assert.equal(result.refreshToken, 'rt-2')
      assert.equal(result.accessTokenExpiresAt, NOW + 3600000)
    }
    const stored = created.credentials.records.get('dsh-radient/account')
    assert.equal(stored.payload.refreshToken, 'rt-2')

    // A later refresh rotates using the new refresh token.
    const next = await created.host.refreshAccessToken(true)
    assert.equal(calls.length, 2)
    assert.equal(calls[1].body.refresh_token, 'rt-2')
    assert.equal(next.accessToken, 'at-2')
  } finally {
    await created.cleanup()
  }
})

test('proactive refresh uses the 60s skew and invalid_grant deletes the record', async () => {
  let tokenCalls = 0
  const created = await createHost({
    account: { accessTokenExpiresAt: NOW + 30 * 1000 },
    fetchImpl: async (url) => {
      if (url !== TOKEN_URL) return apiSuccess({ profiles: [] })
      tokenCalls += 1
      return jsonResponse({ access_token: 'at-3', refresh_token: 'rt-3', expires_in: 3600 })
    },
  })
  try {
    assert.equal(await created.host.getAccessToken(), 'at-3')
    assert.equal(tokenCalls, 1)
    assert.equal(created.credentials.records.get('dsh-radient/account').payload.refreshToken, 'rt-3')
  } finally {
    await created.cleanup()
  }

  const invalid = await createHost({
    account: { accessTokenExpiresAt: NOW - 1 },
    fetchImpl: async () => jsonResponse({ error: 'invalid_grant' }, 400),
  })
  try {
    await assert.rejects(invalid.host.getAccessToken(), (error) => error.code === 'sign_in_required')
    assert.equal(invalid.credentials.records.has('dsh-radient/account'), false)
    assert.equal(invalid.host.signedIn, false)
    const state = await invalid.host.buildState()
    assert.equal(state.account.signedIn, false)
  } finally {
    await invalid.cleanup()
  }
})

test('a GET 401 refreshes once and retries; a POST is never automatically retried', async () => {
  let meCalls = 0
  let tokenCalls = 0
  const created = await createHost({
    account: { accessTokenExpiresAt: NOW + 3600 * 1000 },
    fetchImpl: async (url) => {
      if (url === TOKEN_URL) {
        tokenCalls += 1
        return jsonResponse({ access_token: 'at-4', refresh_token: 'rt-4', expires_in: 3600 })
      }
      if (url === `${API_ORIGIN}/v1/me`) {
        meCalls += 1
        return meCalls === 1 ? jsonResponse({ error: 'unauthorized' }, 401) : apiSuccess(meBody())
      }
      throw new Error(url)
    },
  })
  try {
    const me = await created.host.apiGet('/v1/me')
    assert.equal(me.account.email, 'ada@example.com')
    assert.equal(meCalls, 2)
    assert.equal(tokenCalls, 1)
  } finally {
    await created.cleanup()
  }

  let postCalls = 0
  let tokenCalls2 = 0
  const post = await createHost({
    account: { accessTokenExpiresAt: NOW + 3600 * 1000 },
    fetchImpl: async (url) => {
      if (url === TOKEN_URL) { tokenCalls2 += 1; return jsonResponse({ access_token: 'a', refresh_token: 'b', expires_in: 3600 }) }
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [] })
      postCalls += 1
      return jsonResponse({ error: 'unauthorized' }, 401)
    },
  })
  try {
    await assert.rejects(post.host.apiJson('POST', '/v1/team-trial/eligibility', { x: 1 }), error => error.code === 'sign_in_required')
    assert.equal(postCalls, 1)
    assert.equal(tokenCalls2, 0)
  } finally {
    await post.cleanup()
  }
})

test('auth signout revokes, deletes the record and reports whether tools remain connected', async () => {
  const created = await createHost({ mcpManager: (await import('./helpers.js')).createFakeMcpManager() })
  try {
    const res = await call(created.host, 'auth/signout', { body: { disconnectTools: true } })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.toolsStillConnected, false)
    assert.equal(created.credentials.records.has('dsh-radient/account'), false)
  } finally {
    await created.cleanup()
  }
})

test('auth signout stops the Hub background sync timers', async () => {
  const created = await createHost()
  try {
    created.host.startBackgroundSync()
    assert.ok(created.host.pollTimer)
    assert.ok(created.host.initialSyncTimer)
    const res = await call(created.host, 'auth/signout', { body: {} })
    assert.equal(res.status, 200)
    assert.equal(created.host.pollTimer, null)
    assert.equal(created.host.initialSyncTimer, null)
  } finally {
    await created.cleanup()
  }
})

test('an invalidated refresh stops the Hub background sync timers', async () => {
  const created = await createHost()
  try {
    created.host.startBackgroundSync()
    await created.host.handleAuthInvalidated()
    assert.equal(created.host.pollTimer, null)
    assert.equal(created.host.initialSyncTimer, null)
  } finally {
    await created.cleanup()
  }
})

test('state is token-free and reflects cached signed-in account only after /me', async () => {
  const created = await createHost({ fetchImpl: overviewFetch })
  try {
    let state = await created.host.buildState()
    assert.equal(state.account.signedIn, true)
    assert.equal(state.account.email, null)
    await call(created.host, 'account/overview', { body: {} })
    state = await created.host.buildState()
    assert.equal(state.account.email, 'ada@example.com')
    assert.equal(state.selectedTenantId, 'ten_home')
    assert.equal(JSON.stringify(state).includes('access-token-1'), false)
    assert.equal(JSON.stringify(state).includes('refresh-token-1'), false)
  } finally {
    await created.cleanup()
  }
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { API_ORIGIN, GUARD_TRACE_DOMAIN } from '../src/constants.js'
import { NOW, apiSuccess, call, createHost } from './helpers.js'
import { verifyGuardEnvelope } from '../src/guard.js'

const PROMPT_SCOPES = ['decisions', 'task_time', 'trace_detail', 'admin_share']
const DIGEST = `sha256:${'a'.repeat(64)}`

function json(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

function guardServer(options = {}) {
  const server = {
    tenant: 'tenant_a',
    org: 'Org A',
    state: options.state ?? 'consent_required',
    namespaceEpoch: 3,
    collectionRev: 4,
    revocationGen: 2,
    scopes: [...PROMPT_SCOPES],
    digest: DIGEST,
    addedScopes: [],
    reason: 'new_org',
    status404: false,
    traceMode: 'ok',
    traceStopCode: null,
    revoke404: false,
    bindingLive: false,
    bindingScopes: null,
    memberships: [{ tenant_id: 'tenant_a', tenant_name: 'Org A', role: 'owner', status: 'active', is_home: true }],
    guardCalls: [],
    consentEnvelopes: [],
    traceBatches: [],
    bindingCalls: 0,
    statusCalls: 0,
    revokeCalls: 0,
    devicePublicKey: null,
    deviceId: null,
    deviceName: null,
  }
  server.fetch = async (url, fetchOptions = {}) => {
    const pathname = new URL(url).pathname
    const headers = fetchOptions.headers || {}
    if (pathname.startsWith('/v1/guard/')) {
      server.guardCalls.push({ url, method: fetchOptions.method, headers })
      if (headers.origin !== undefined || headers.cookie !== undefined) {
        throw new Error('Guard request must not carry Origin or Cookie')
      }
      assert.equal(headers.authorization, 'Bearer access-token-1')
    }
    if (pathname === '/v1/tools/voice-profiles') return apiSuccess({ profiles: [] })
    if (pathname === '/v1/me' && fetchOptions.method === 'GET') {
      return apiSuccess({
        account: { id: 'acct-1', name: 'Ada', email: 'ada@example.com', tenant_id: 'tenant_a' },
        memberships: server.memberships,
      })
    }
    if (pathname === '/v1/guard/status' && fetchOptions.method === 'GET') {
      server.statusCalls += 1
      const query = new URL(url).searchParams
      assert.equal(query.get('tenant'), server.tenant)
      assert.ok(query.get('install_id'))
      if (server.status404) return json(404, { code: 'guard_not_available', error: 'Guard is not available.' })
      if (server.state === 'consent_required') {
        return apiSuccess({
          status: 'consent_required', namespace_epoch: server.namespaceEpoch,
          prompt: {
            tenant: server.tenant, org_display_name: server.org, collection_rev: server.collectionRev,
            revocation_gen: server.revocationGen, scopes: [...server.scopes], added_scopes: [...server.addedScopes],
            rendered_terms_digest: server.digest, reason: server.reason,
          },
        })
      }
      return apiSuccess({ status: server.state, namespace_epoch: server.namespaceEpoch })
    }
    if (pathname === '/v1/guard/binding' && fetchOptions.method === 'GET') {
      server.bindingCalls += 1
      if (server.state !== 'sharing' && !server.bindingLive) return json(403, { code: 'guard_consent_not_live', error: 'not live' })
      const query = new URL(url).searchParams
      return apiSuccess({
        tenant: query.get('tenant'), install_id: query.get('install_id'),
        collection_rev: server.collectionRev, revocation_gen: server.revocationGen,
        scopes: [...(server.bindingScopes || server.scopes)],
      })
    }
    if (pathname === '/v1/guard/consents' && fetchOptions.method === 'POST') {
      const envelope = JSON.parse(fetchOptions.body)
      server.consentEnvelopes.push(envelope)
      const payload = envelope.payload
      const publicKey = payload.enroll ? payload.enroll.public_key : server.devicePublicKey
      assert.equal(verifyGuardEnvelope(envelope, publicKey, 'radient-guard-consent-v1\0'), true)
      assert.equal(payload.tenant, server.tenant)
      assert.equal(payload.collection_rev, server.collectionRev)
      assert.equal(payload.revocation_gen, server.revocationGen)
      assert.deepEqual(payload.scopes, server.scopes)
      assert.equal(payload.terms_digest, server.digest)
      assert.equal(payload.namespace_epoch, server.namespaceEpoch)
      assert.match(payload.install_id, /^[0-9a-f]{32}$/)
      assert.match(payload.nonce, /^[0-9a-f]{32}$/)
      assert.equal(payload.ts, Math.floor(NOW / 1000))
      if (payload.enroll) {
        assert.equal(payload.enroll.device_name, 'DeepSeek Harness (Desktop)')
        assert.equal(Buffer.from(payload.enroll.public_key, 'base64url').length, 32)
        server.devicePublicKey = payload.enroll.public_key
        server.deviceId = 'device-1'
        server.deviceName = payload.enroll.device_name
      }
      assert.equal(payload.enroll ? true : server.devicePublicKey !== null, true)
      server.state = 'sharing'
      return json(200, {
        msg: 'ok',
        result: {
          consent_id: 'consent-1', device_id: server.deviceId, tenant: server.tenant,
          collection_rev: payload.collection_rev, scopes: payload.scopes, kind: 'started',
          enrolled: Boolean(payload.enroll), namespace_epoch: server.namespaceEpoch,
        },
      })
    }
    if (pathname === '/v1/guard/consents/revoke' && fetchOptions.method === 'POST') {
      server.revokeCalls += 1
      assert.deepEqual(JSON.parse(fetchOptions.body), { tenant: server.tenant })
      if (server.revoke404) return json(404, { code: 'guard_not_available', error: 'Guard is not available.' })
      server.state = 'consent_required'
      server.revocationGen += 1
      return apiSuccess({ tenant_id: server.tenant, revocation_gen: server.revocationGen, revoked_consents: 1 })
    }
    if (pathname === '/v1/guard/traces' && fetchOptions.method === 'POST') {
      if (server.traceStopCode) return json(403, { code: server.traceStopCode, error: 'refused' })
      if (server.traceMode === 'revoked') {
        server.state = 'consent_required'
        return json(409, { code: 'guard_revocation_stale', error: 'revocation changed' })
      }
      if (server.traceMode === 'fail') return json(503, { code: 'service_unavailable', error: 'try later' })
      const envelope = JSON.parse(fetchOptions.body)
      assert.equal(verifyGuardEnvelope(envelope, server.devicePublicKey, GUARD_TRACE_DOMAIN), true)
      const payload = envelope.payload
      assert.equal(payload.schema, 'guard_trace_v2')
      assert.equal(payload.tenant, server.tenant)
      assert.match(payload.batch_id, /^[0-9a-f]{32}$/)
      assert.match(payload.nonce, /^[0-9a-f]{32}$/)
      assert.equal(payload.collection_rev, server.collectionRev)
      assert.equal(payload.revocation_gen, server.revocationGen)
      assert.equal(payload.namespace_epoch, server.namespaceEpoch)
      assert.ok(payload.traces.length >= 1 && payload.traces.length <= 16)
      server.traceBatches.push({ envelope, payload })
      return apiSuccess({ batch_id: payload.batch_id, replayed: false, accepted: payload.traces.length, duplicate: 0, rejected: [] })
    }
    throw new Error(`unexpected fetch ${fetchOptions.method || 'GET'} ${url}`)
  }
  return server
}

function session(id = 'session-secret-id', opts = {}) {
  return { id, header: { agentPreset: opts.agentPreset ?? 'coder' }, isOwnSeq: opts.isOwnSeq }
}

function traceEvents({ usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 5, reasoningTokens: 7 } } = {}) {
  return [
    { type: 'turn/start', time: 1000, data: { turn: 1 }, seq: 2 },
    { type: 'request/context', time: 1001, data: { provider: 'openai', model: 'gpt-5' }, seq: 3 },
    { type: 'request/header', time: 1002, data: { header: { config: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' } }, reason: 'initial' }, seq: 4 },
    { type: 'step/start', time: 1010, data: { turn: 1, step: 1 }, seq: 5 },
    { type: 'assistant/message', time: 1110, data: { turn: 1, step: 1, usage, message: { role: 'assistant', content: 'SECRET RESPONSE', source: { kind: 'model', provider: 'openai', model: 'gpt-5' } } }, seq: 6 },
    { type: 'tool/call', time: 1150, data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: 'SECRET ARGUMENTS' }, seq: 7 },
    { type: 'tool/result', time: 1200, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call-1', content: 'SECRET TOOL RESULT' } }, seq: 8 },
    { type: 'turn/end', time: 1250, data: { turn: 1, reason: { kind: 'completed' } }, seq: 9 },
  ]
}

function feed(host, events, sess = session()) {
  for (const event of events) host.onSessionEvent(sess, event)
}

async function consentAndShare(host, server) {
  const prompt = (await call(host, 'guard/status', { body: {} })).body.value.prompt
  const consent = await call(host, 'guard/consent', {
    body: { accept: true, tenantId: prompt.tenant, renderedTermsDigest: prompt.renderedTermsDigest },
  })
  assert.equal(consent.status, 200)
  const shared = await call(host, 'guard/share', { body: { enabled: true } })
  assert.equal(shared.status, 200)
  assert.equal(shared.body.value.shareSessions, true)
  return consent.body.value
}

async function queueFailedTrace(host, server) {
  server.traceMode = 'fail'
  feed(host, traceEvents())
  await host.guardFlushQueue()
  assert.equal(host.guardPending.length, 1)
}

test('a widened prompt keeps the old trace binding live and capture continues until the member answers', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    await consentAndShare(created.host, server)
    await queueFailedTrace(created.host, server)

    server.state = 'consent_required'
    server.reason = 'widened'
    server.addedScopes = ['review_cycles']
    server.scopes = [...PROMPT_SCOPES, 'review_cycles']
    server.bindingLive = true
    server.bindingScopes = [...PROMPT_SCOPES]
    const promptRes = await call(created.host, 'guard/status', { body: {} })
    assert.equal(promptRes.status, 200)
    assert.equal(promptRes.body.value.status, 'consent_required')
    assert.deepEqual(promptRes.body.value.prompt.addedScopes, ['review_cycles'])
    assert.equal(promptRes.body.value.shareSessions, true)
    assert.equal(promptRes.body.value.traceAllowed, true, 'old trace_detail consent stays live during the widened prompt')
    assert.deepEqual(promptRes.body.value.scopes, PROMPT_SCOPES)
    assert.equal(promptRes.body.value.pending, 1, 'the pending trace is not cleared during the widened prompt')
    assert.equal(created.host.guardCaptureEnabled(), true)
    await created.host.guardFlushQueue()
    assert.equal(created.host.guardPending.length, 1)

    feed(created.host, traceEvents(), session('widened-session'))
    assert.equal(created.host.guardPending.length, 2, 'new turns still capture while the widened prompt is pending')
    server.traceMode = 'ok'
    await created.host.guardFlushQueue()
    assert.equal(server.traceBatches.length, 1)
    assert.equal(server.traceBatches[0].payload.traces.length, 2)

    const digest = promptRes.body.value.prompt.renderedTermsDigest
    let decision = await call(created.host, 'guard/dismiss', {
      body: { tenantId: 'tenant_a', renderedTermsDigest: digest, decision: 'decline' },
    })
    assert.equal(decision.status, 200)
    assert.equal(decision.body.value.promptDeclined, true)
    assert.equal(decision.body.value.shareSessions, true, 'Keep current does not turn off the old sharing switch')
    assert.equal(created.host.guardCaptureEnabled(), true)
    const noRepeat = await call(created.host, 'guard/status', { body: {} })
    assert.equal(noRepeat.body.value.promptDeclined, true)
    assert.equal(created.host.guardCaptureEnabled(), true)

    decision = await call(created.host, 'guard/dismiss', {
      body: { tenantId: 'tenant_a', renderedTermsDigest: digest, decision: 'review' },
    })
    assert.equal(decision.body.value.promptDeclined, false)
    const accepted = await call(created.host, 'guard/consent', {
      body: { accept: true, tenantId: 'tenant_a', renderedTermsDigest: digest },
    })
    assert.equal(accepted.status, 200)
    assert.equal(server.consentEnvelopes.length, 2)
    assert.deepEqual(server.consentEnvelopes[1].payload.scopes, ['decisions', 'task_time', 'trace_detail', 'admin_share', 'review_cycles'])
    assert.equal(accepted.body.value.status, 'sharing')
    assert.equal(created.host.guardCaptureEnabled(), true)
  } finally {
    await created.cleanup()
  }
})

test('a local prompt decision is remembered per digest; review and a changed offer clear it', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    const first = await call(created.host, 'guard/status', { body: {} })
    const prompt = first.body.value.prompt
    let decision = await call(created.host, 'guard/dismiss', {
      body: { tenantId: 'tenant_a', renderedTermsDigest: prompt.renderedTermsDigest, decision: 'decline' },
    })
    assert.equal(decision.status, 200)
    assert.equal(decision.body.value.promptDeclined, true)
    assert.equal(decision.body.value.shareSessions, false, "Don't share leaves sharing off")
    assert.equal((await call(created.host, 'guard/status', { body: {} })).body.value.promptDeclined, true)
    assert.equal((await call(created.host, 'guard/status', { body: {} })).body.value.promptDeclined, true,
      'repeated status checks do not re-show the same declined prompt')

    decision = await call(created.host, 'guard/dismiss', {
      body: { tenantId: 'tenant_a', renderedTermsDigest: prompt.renderedTermsDigest, decision: 'review' },
    })
    assert.equal(decision.body.value.promptDeclined, false)
    assert.equal((await call(created.host, 'guard/status', { body: {} })).body.value.promptDeclined, false)

    decision = await call(created.host, 'guard/dismiss', {
      body: { tenantId: 'tenant_a', renderedTermsDigest: prompt.renderedTermsDigest, decision: 'later' },
    })
    assert.equal(decision.body.value.promptDeclined, true)
    assert.equal((await call(created.host, 'guard/status', { body: {} })).body.value.promptDeclined, true)

    server.digest = `sha256:${'b'.repeat(64)}`
    const changed = await call(created.host, 'guard/status', { body: {} })
    assert.equal(changed.body.value.prompt.renderedTermsDigest, server.digest)
    assert.equal(changed.body.value.promptDeclined, false, 'a genuinely changed offer can prompt again')
    assert.equal(created.host.guardPending.length, 0)

    const wrong = await call(created.host, 'guard/dismiss', {
      body: { tenantId: 'tenant_a', renderedTermsDigest: prompt.renderedTermsDigest, decision: 'later' },
    })
    assert.equal(wrong.status, 409)
    assert.equal(wrong.body.error.code, 'consent_changed')
  } finally {
    await created.cleanup()
  }
})

test('declining an initial offer after consent loss turns the persisted sharing switch off', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    await consentAndShare(created.host, server)
    server.state = 'consent_required'
    server.reason = 'new_org'
    const status = await call(created.host, 'guard/status', { body: {} })
    assert.equal(status.body.value.traceAllowed, false)
    assert.equal(status.body.value.shareSessions, true, 'the previously chosen switch is still stored until the member answers')
    const decision = await call(created.host, 'guard/dismiss', {
      body: { tenantId: 'tenant_a', renderedTermsDigest: server.digest, decision: 'decline' },
    })
    assert.equal(decision.body.value.promptDeclined, true)
    assert.equal(decision.body.value.shareSessions, false)
    assert.equal(created.host.guardCaptureEnabled(), false)
  } finally {
    await created.cleanup()
  }
})

test('guard/status returns the consent prompt, persists the install id first and needs no Origin/Cookie', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    const res = await call(created.host, 'guard/status', { body: {} })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.status, 'consent_required')
    assert.equal(res.body.value.checked, true)
    assert.deepEqual(res.body.value.prompt, {
      tenant: 'tenant_a', orgDisplayName: 'Org A', collectionRev: 4, revocationGen: 2,
      scopes: PROMPT_SCOPES, addedScopes: [], renderedTermsDigest: DIGEST, reason: 'new_org',
    })
    assert.equal(res.body.value.shareSessions, false)
    assert.equal(res.body.value.traceAllowed, false)
    assert.match(created.host.global.guard.installId, /^[0-9a-f]{32}$/)
    assert.equal(created.host.store.getGlobal().guard.installId, created.host.global.guard.installId)
    assert.equal(server.statusCalls, 1)
    assert.equal(server.bindingCalls, 1, 'status checks the binding to learn whether old consent is live')
    assert.equal(server.guardCalls.every(callItem => callItem.headers.origin === undefined && callItem.headers.cookie === undefined), true)

    const state = await created.host.buildState()
    assert.equal(state.guard.status, 'consent_required')
    assert.equal(server.statusCalls, 1, 'buildState must not fetch Guard status')
    const serialized = JSON.stringify(state)
    assert.equal(serialized.includes('privateKey'), false)
    assert.equal(serialized.includes(created.host.global.guard.installId), false)
    assert.equal(created.credentials.records.has('dsh-radient/guard-install'), false, 'no key before consent')
  } finally {
    await created.cleanup()
  }
})

test('guard/consent re-fetches the prompt, signs the full offer, enrols once and persists the device record', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    const first = await call(created.host, 'guard/status', { body: {} })
    const prompt = first.body.value.prompt
    const before = server.statusCalls
    const res = await call(created.host, 'guard/consent', {
      body: { accept: true, tenantId: 'tenant_a', renderedTermsDigest: prompt.renderedTermsDigest },
    })
    assert.equal(res.status, 200)
    assert.equal(server.statusCalls, before + 1, 'consent re-fetches status')
    assert.equal(server.consentEnvelopes.length, 1)
    const envelope = server.consentEnvelopes[0]
    assert.equal(envelope.alg, 'Ed25519')
    assert.equal(envelope.key_id, created.host.guardCredential.keyId ?? envelope.key_id)
    assert.equal(Buffer.from(envelope.signature, 'base64url').length, 64)
    assert.deepEqual(Object.keys(envelope.payload).sort(), [
      'collection_rev', 'enroll', 'install_id', 'namespace_epoch', 'nonce', 'revocation_gen', 'scopes', 'tenant',
      'terms_digest', 'ts',
    ])
    assert.equal(envelope.payload.enroll.device_name, 'DeepSeek Harness (Desktop)')
    assert.equal(Buffer.from(envelope.payload.enroll.public_key, 'base64url').length, 32)
    assert.equal(res.body.value.status, 'sharing')
    assert.equal(res.body.value.prompt, null)
    assert.equal(res.body.value.shareSessions, false)
    assert.equal(res.body.value.shareReady, undefined)
    assert.equal(res.body.value.traceAllowed, true)
    assert.equal(server.state, 'sharing')

    const record = created.credentials.records.get('dsh-radient/guard-install')
    assert.equal(record.kind, 'grant')
    assert.equal(record.payload.format, 'radient-dsh-guard-install-v1')
    assert.equal(record.payload.installId, created.host.global.guard.installId)
    assert.equal(record.payload.deviceId, 'device-1')
    assert.equal(record.payload.enrolledAt, NOW)
    assert.match(record.payload.publicKey, /^[A-Za-z0-9_-]{43}$/)
    assert.match(record.payload.privateKeyPem, /BEGIN PRIVATE KEY/)
    assert.equal(record.payload.privateKeyPem.includes('SECRET'), false)
    const stateJson = JSON.stringify(await created.host.buildState())
    assert.equal(stateJson.includes('BEGIN PRIVATE KEY'), false)
    assert.equal(stateJson.includes(record.payload.publicKey), false)

    // A second accept (e.g. double click) is refused rather than creating another grant.
    const second = await call(created.host, 'guard/consent', {
      body: { accept: true, tenantId: 'tenant_a', renderedTermsDigest: prompt.renderedTermsDigest },
    })
    assert.equal(second.status, 409)
    assert.equal(second.body.error.code, 'consent_not_required')
    assert.equal(server.consentEnvelopes.length, 1)
  } finally {
    await created.cleanup()
  }
})

test('guard/consent rejects a changed digest and requires an explicit accept boolean', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    const before = await call(created.host, 'guard/status', { body: {} })
    let res = await call(created.host, 'guard/consent', {
      body: { accept: false, tenantId: 'tenant_a', renderedTermsDigest: before.body.value.prompt.renderedTermsDigest },
    })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'confirmation_required')
    res = await call(created.host, 'guard/consent', {
      body: { accept: true, tenantId: 'tenant_a', renderedTermsDigest: `sha256:${'f'.repeat(64)}` },
    })
    assert.equal(res.status, 409)
    assert.equal(res.body.error.code, 'consent_changed')
    assert.equal(server.consentEnvelopes.length, 0)
  } finally {
    await created.cleanup()
  }
})

test('sharing gate: no capture before consent, no capture before the separate share setting, and no retroactive turn', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    feed(created.host, traceEvents())
    assert.equal(created.host.guardPending.length, 0)

    let res = await call(created.host, 'guard/share', { body: { enabled: true } })
    assert.equal(res.status, 409)
    assert.equal(res.body.error.code, 'guard_consent_required')

    await call(created.host, 'guard/status', { body: {} })
    const prompt = created.host.guardView.prompt
    await call(created.host, 'guard/consent', {
      body: { accept: true, tenantId: 'tenant_a', renderedTermsDigest: prompt.renderedTermsDigest },
    })
    assert.equal(created.host.guardView.status, 'sharing')
    feed(created.host, traceEvents())
    assert.equal(created.host.guardPending.length, 0, 'consent alone must not capture')

    const startedEarly = traceEvents()
    feed(created.host, startedEarly.slice(0, 4))
    res = await call(created.host, 'guard/share', { body: { enabled: true } })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.shareSessions, true)
    assert.equal(created.host.guardPending.length, 0, 'a turn is queued only when it completes')
    feed(created.host, startedEarly.slice(4))
    assert.equal(created.host.guardPending.length, 0, 'a turn started before the setting stays uncaptured')
    feed(created.host, traceEvents())
    assert.equal(created.host.guardPending.length, 1, 'turn/end queues the trace')
    await created.host.guardFlushQueue()
    assert.equal(server.traceBatches.length, 1)
    assert.equal(server.traceBatches[0].payload.traces.length, 1)
    assert.equal(created.host.guardPending.length, 0)
  } finally {
    await created.cleanup()
  }
})

test('turn/end queues a signed guard_trace_v2 batch and a 200 clears the sent trace', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    await consentAndShare(created.host, server)
    feed(created.host, traceEvents())
    await created.host.guardFlushQueue()
    await created.host.guardPendingChain
    assert.equal(server.traceBatches.length, 1)
    const { envelope, payload } = server.traceBatches[0]
    assert.equal(envelope.alg, 'Ed25519')
    assert.equal(payload.tenant, 'tenant_a')
    assert.equal(payload.install_id, created.host.global.guard.installId)
    assert.equal(payload.namespace_epoch, 3)
    assert.equal(payload.batch_id.length, 32)
    assert.equal(payload.traces.length, 1)
    const trace = payload.traces[0]
    assert.equal(trace.workflow_class, 'coder')
    assert.equal(trace.day, new Date(1000).toISOString().slice(0, 10))
    assert.equal(trace.harness, 'deepseek-harness')
    assert.equal(trace.surface, 'desktop')
    assert.equal(trace.client_version, '0.3.0-rc.5')
    assert.equal(trace.provider, 'openai')
    assert.equal(trace.model_id, 'gpt-5')
    assert.equal(trace.effort, 'high')
    assert.equal(trace.input_tokens, 135)
    assert.equal(trace.turn_count, 1)
    assert.equal(trace.tool_call_count, 1)
    assert.deepEqual(trace.spans.map(span => span.kind), ['model_call', 'tool_work:shell'])
    assert.equal(JSON.stringify(payload).includes('SECRET'), false)
    assert.equal(JSON.stringify(payload).includes('session-secret-id'), false)
    assert.equal(created.host.guardPending.length, 0)
    assert.equal((await created.host.buildState()).guard.pending, 0)
    assert.equal(created.host.store.getGlobal().guard.pending.length, 0)
    const guardCalls = server.guardCalls.filter(callItem => new URL(callItem.url).pathname === '/v1/guard/traces')
    assert.equal(guardCalls.length, 1)
    assert.equal(guardCalls[0].headers.origin, undefined)
    assert.equal(guardCalls[0].headers.cookie, undefined)
  } finally {
    await created.cleanup()
  }
})

test('a revocation-stale trace response stops capture, clears the queue and does not re-consent', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    await consentAndShare(created.host, server)
    server.traceMode = 'revoked'
    const statusBefore = server.statusCalls
    feed(created.host, traceEvents())
    await created.host.guardFlushQueue()
    const guard = (await created.host.buildState()).guard
    assert.equal(guard.status, 'stopped')
    assert.equal(guard.shareSessions, false)
    assert.equal(guard.stopReason, 'guard_revocation_stale')
    assert.equal(guard.pending, 0)
    assert.equal(guard.prompt, null)
    assert.equal(created.host.guardPending.length, 0)
    assert.equal(created.host.global.guard.consent, null)
    assert.equal(server.statusCalls, statusBefore, 'stale response must not auto-refresh or re-offer')
    assert.equal(server.consentEnvelopes.length, 1)
  } finally {
    await created.cleanup()
  }
})

test('guard/revoke calls the account consent revoke and clears queue/settings; a 404 status marks Guard unavailable', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    await consentAndShare(created.host, server)
    feed(created.host, traceEvents())
    await created.host.guardFlushQueue()
    assert.equal(server.traceBatches.length, 1)

    const revoked = await call(created.host, 'guard/revoke', { body: { confirm: true } })
    assert.equal(revoked.status, 200)
    assert.equal(server.revokeCalls, 1)
    assert.equal(revoked.body.value.status, 'stopped')
    assert.equal(revoked.body.value.shareSessions, false)
    assert.equal(revoked.body.value.pending, 0)
    assert.equal(created.host.global.guard.consent, null)
    assert.equal(created.host.guardPending.length, 0)
    assert.equal(server.statusCalls, 2, 'status is replaced by the local stopped state after revoke')

    server.status404 = true
    const missing = await call(created.host, 'guard/status', { body: {} })
    assert.equal(missing.status, 200)
    assert.equal(missing.body.value.status, 'unavailable')
    assert.equal(missing.body.value.prompt, null)
    const after = await created.host.buildState()
    assert.equal(after.guard.status, 'unavailable')
  } finally {
    await created.cleanup()
  }
})

test('disabling share clears pending traces and prevents future capture', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    await consentAndShare(created.host, server)
    server.traceMode = 'fail'
    feed(created.host, traceEvents())
    await created.host.guardFlushQueue()
    assert.equal(created.host.guardPending.length, 1)
    assert.equal(created.host.guardFlushFailures, 1)
    assert.ok(created.host.guardFlushTimer, 'a failed batch schedules an in-process retry timer')
    const disabled = await call(created.host, 'guard/share', { body: { enabled: false } })
    assert.equal(disabled.status, 200)
    assert.equal(disabled.body.value.shareSessions, false)
    assert.equal(disabled.body.value.pending, 0)
    assert.equal(created.host.guardPending.length, 0)
    feed(created.host, traceEvents())
    assert.equal(created.host.guardPending.length, 0)
  } finally {
    await created.cleanup()
  }
})

test('a persisted queue and capture resume after host restart without opening Guard', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  let restarted
  try {
    await consentAndShare(created.host, server)
    server.traceMode = 'fail'
    feed(created.host, traceEvents())
    await created.host.guardFlushQueue()
    assert.equal(created.host.guardPending.length, 1)
    assert.equal(created.credentials.records.get('dsh-radient/guard-install').kind, 'grant')
    await created.host.guardPendingChain
    await created.host.dispose()

    server.traceMode = 'ok'
    const statusBefore = server.statusCalls
    restarted = await createHost({ dshHome: created.dshHome, credentials: created.credentials, fetchImpl: server.fetch, seed: false })
    assert.equal(server.statusCalls, statusBefore + 1, 'init refreshes Guard when persisted sharing is on')
    assert.equal(restarted.host.guardCredential.publicKey, created.host.guardCredential.publicKey)
    assert.equal(restarted.host.guardView.status, 'sharing')
    assert.equal(restarted.host.guardView.consentLive, true)
    assert.equal(restarted.host.guardCaptureEnabled(), true, 'capture is armed without opening the Guard tab')

    await restarted.host.guardFlushQueue()
    await restarted.host.guardPendingChain
    assert.equal(server.traceBatches.length, 1, 'the restarted host flushes the persisted queue')
    assert.equal(restarted.host.guardPending.length, 0)

    feed(restarted.host, traceEvents())
    assert.equal(restarted.host.guardPending.length, 1, 'new turns are captured after restart')
    await restarted.host.guardFlushQueue()
    assert.equal(server.traceBatches.length, 2)
    assert.equal(server.traceBatches[0].payload.install_id, created.host.global.guard.installId)
    assert.equal(server.traceBatches[0].payload.tenant, 'tenant_a')
  } finally {
    if (restarted) await restarted.cleanup()
    await created.cleanup().catch(() => {})
  }
})

test('selected-tenant changes reset all Guard session state through accountSelect', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    await consentAndShare(created.host, server)
    await queueFailedTrace(created.host, server)
    server.memberships = [
      { tenant_id: 'tenant_a', tenant_name: 'Org A', role: 'owner', status: 'active', is_home: true },
      { tenant_id: 'tenant_b', tenant_name: 'Org B', role: 'member', status: 'active', is_home: false },
    ]
    const res = await call(created.host, 'account/select', { body: { tenantId: 'tenant_b' } })
    assert.equal(res.status, 200)
    assert.equal(created.host.global.selectedTenantId, 'tenant_b')
    assert.equal(created.host.guardView, null)
    assert.equal(created.host.global.guard.shareSessions, false)
    assert.equal(created.host.global.guard.consent, null)
    assert.equal(created.host.global.guard.pending.length, 0)
    assert.equal(created.host.guardPending.length, 0)
    assert.equal(created.host.guardFlushTimer, null)
    assert.equal(created.host.guardCaptureEnabled(), false)
  } finally {
    await created.cleanup()
  }
})

test('ensureDefaultTenant moving the selected tenant also resets Guard session state', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    await consentAndShare(created.host, server)
    const chosen = await created.host.ensureDefaultTenant([{ tenantId: 'tenant_b', tenantName: 'Org B', isHome: true }])
    assert.equal(chosen, 'tenant_b')
    assert.equal(created.host.global.selectedTenantId, 'tenant_b')
    assert.equal(created.host.guardView, null)
    assert.equal(created.host.global.guard.shareSessions, false)
    assert.equal(created.host.global.guard.consent, null)
    assert.equal(created.host.guardCaptureEnabled(), false)

    // Even if a caller changed the selected tenant outside a Guard path,
    // capture stays pinned to the tenant whose binding was actually checked.
    created.host.global.selectedTenantId = 'tenant_c'
    assert.equal(created.host.guardCaptureEnabled(), false)
  } finally {
    await created.cleanup()
  }
})

test('namespace_epoch never moves backwards; a higher epoch resets old trace state', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    await consentAndShare(created.host, server)
    await queueFailedTrace(created.host, server)
    const bindingCallsBefore = server.bindingCalls

    server.namespaceEpoch = 2
    const lower = await call(created.host, 'guard/status', { body: {} })
    assert.equal(lower.status, 200)
    assert.equal(created.host.global.guard.namespaceEpoch, 3, 'the lower rolling-pod epoch is discarded')
    assert.equal(created.host.guardView.namespaceEpoch, 3)
    assert.equal(created.host.guardPending.length, 1, 'the lower-epoch answer does not clear the queue')
    assert.equal(server.bindingCalls, bindingCallsBefore, 'the stale answer is rejected before binding')

    server.namespaceEpoch = 4
    server.traceMode = 'fail'
    const higher = await call(created.host, 'guard/status', { body: {} })
    assert.equal(higher.status, 200)
    assert.equal(created.host.global.guard.namespaceEpoch, 4)
    assert.equal(created.host.guardView.namespaceEpoch, 4)
    assert.equal(created.host.guardView.status, 'sharing')
    assert.equal(created.host.guardPending.length, 0, 'the namespace reset discards old-epoch pending traces')
    assert.equal(created.host.global.guard.shareSessions, true, 'the saved switch is not reset by an epoch bump')
    assert.equal(created.host.guardCaptureEnabled(), true)

    server.traceMode = 'ok'
    feed(created.host, traceEvents(), session('epoch-4-session'))
    await created.host.guardFlushQueue()
    assert.equal(server.traceBatches.length, 1)
    assert.equal(server.traceBatches[0].payload.namespace_epoch, 4)
  } finally {
    await created.cleanup()
  }
})

test('terminal Guard refusal codes stop the queue instead of retrying forever', async () => {
  const codes = ['guard_org_not_on', 'guard_not_entitled', 'guard_membership_inactive', 'not_a_member', 'guard_invalid_request', 'guard_replay']
  for (const code of codes) {
    const server = guardServer()
    const created = await createHost({ fetchImpl: server.fetch })
    try {
      await consentAndShare(created.host, server)
      server.traceStopCode = code
      feed(created.host, traceEvents())
      await created.host.guardFlushQueue()
      const guard = (await created.host.buildState()).guard
      assert.equal(guard.status, 'stopped', code)
      assert.equal(guard.stopReason, code)
      assert.equal(guard.shareSessions, false, code)
      assert.equal(guard.pending, 0, code)
      assert.equal(created.host.guardPending.length, 0, code)
      assert.equal(created.host.guardFlushTimer, null, code)
      assert.equal(created.host.guardCaptureEnabled(), false, code)
    } finally {
      await created.cleanup()
    }
  }
})

test('queue clearing is serialized behind an in-flight pending write', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    await consentAndShare(created.host, server)
    await queueFailedTrace(created.host, server)
    assert.equal(created.host.guardPending.length, 1)
    const racingPersist = created.host.persistGuardPending()
    await created.host.guardStopForServer('guard_revocation_stale')
    await racingPersist
    await created.host.guardPendingChain
    assert.equal(created.host.guardPending.length, 0)
    assert.equal(created.host.store.getGlobal().guard.pending.length, 0, 'the old snapshot cannot restore a cleared queue')
    assert.equal(created.host.global.guard.shareSessions, false)
    assert.equal(created.host.global.guard.consent, null)
  } finally {
    await created.cleanup()
  }
})

test('guard/revoke requires explicit confirm:true and a 404 still clears local Guard state', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    await consentAndShare(created.host, server)
    await queueFailedTrace(created.host, server)
    let res = await call(created.host, 'guard/revoke', { body: {} })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'invalid_body')
    res = await call(created.host, 'guard/revoke', { body: { confirm: false } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'confirmation_required')
    assert.equal(server.revokeCalls, 0)
    assert.equal(created.host.guardCaptureEnabled(), true)

    server.revoke404 = true
    res = await call(created.host, 'guard/revoke', { body: { confirm: true } })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.status, 'unavailable')
    assert.equal(res.body.value.shareSessions, false)
    assert.equal(res.body.value.pending, 0)
    assert.equal(created.host.global.guard.consent, null)
    assert.equal(created.host.guardPending.length, 0)
    assert.equal(created.host.guardCaptureEnabled(), false)
  } finally {
    await created.cleanup()
  }
})

test('host validation rejects malformed Guard bodies and unknown keys', async () => {
  const server = guardServer()
  const created = await createHost({ fetchImpl: server.fetch })
  try {
    let res = await call(created.host, 'guard/status', { body: { extra: true } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'invalid_body')
    res = await call(created.host, 'guard/share', { body: { enabled: 'yes' } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'invalid_body')
    res = await call(created.host, 'guard/consent', { body: { accept: true, tenantId: 'tenant_a' } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'invalid_body')
    res = await call(created.host, 'guard/revoke', { body: { confirm: 'yes' } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'invalid_body')
  } finally {
    await created.cleanup()
  }
})

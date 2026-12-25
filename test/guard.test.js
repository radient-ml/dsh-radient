import test from 'node:test'
import assert from 'node:assert/strict'
import {
  GUARD_CONSENT_DOMAIN, GUARD_LIMITS, GUARD_TRACE_DOMAIN, GUARD_TRACE_SCHEMA,
} from '../src/constants.js'
import {
  GUARD_STOP_CODES, buildGuardConsentPayload, buildGuardTraceEnvelope, canonicalGuardJson, detectDshRuntimeVersion,
  detectGuardSurface,
  generateGuardInstallKey, guardPublicKeyToKeyId, guardToolWorkKind, guardTraceBytes, guardTraceId,
  guardWorkflowClass, isValidGuardTrace, normalizeDshClientVersion, normalizeGuardStatus, projectGuardEvent,
  reduceGuardTrace, signGuardEnvelope, verifyGuardEnvelope,
} from '../src/guard.js'

const usage = (overrides = {}) => ({
  inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 5, reasoningTokens: 7, ...overrides,
})

const PROMPT = {
  tenant: 'tenant_a', orgDisplayName: 'Org A', collectionRev: 4, revocationGen: 2,
  scopes: ['decisions', 'task_time', 'trace_detail', 'admin_share'],
  addedScopes: [], renderedTermsDigest: `sha256:${'a'.repeat(64)}`, reason: 'new_org',
}

function turnEvents({ reason = 'completed', provider = 'openai', model = 'gpt-5', effort = 'high', withTool = true } = {}) {
  const events = [
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'request/context', time: 1001, data: { provider, model } },
    { type: 'request/header', time: 1002, data: { header: { config: { provider, model, reasoningEffort: effort } }, reason: 'initial' } },
    { type: 'step/start', time: 1010, data: { turn: 1, step: 1 } },
    {
      type: 'assistant/message', time: 1110,
      data: {
        turn: 1, step: 1, usage: usage(),
        message: {
          role: 'assistant', content: [{ type: 'text', text: 'SECRET MODEL OUTPUT' }],
          source: { kind: 'model', provider, model },
        },
      },
    },
  ]
  if (withTool) {
    events.push(
      { type: 'tool/call', time: 1150, data: { turn: 1, step: 1, callId: 'call-1', name: 'bash', arguments: 'SECRET ARGUMENTS' } },
      {
        type: 'tool/result', time: 1200,
        data: {
          turn: 1, step: 1,
          message: { role: 'tool', toolCallId: 'call-1', content: [{ type: 'text', text: 'SECRET TOOL RESULT' }] },
        },
      },
    )
  }
  events.push({ type: 'turn/end', time: 1250, data: { turn: 1, reason: { kind: reason } } })
  return events
}

test('canonical Guard JSON sorts keys, omits null/undefined, keeps booleans and rejects floats/non-ASCII', () => {
  assert.equal(
    canonicalGuardJson({ z: 1, a: { y: 'x', b: false }, omit: null, gone: undefined }),
    '{"a":{"b":false,"y":"x"},"z":1}',
  )
  assert.equal(canonicalGuardJson({ list: [1, 'two', false] }), '{"list":[1,"two",false]}')
  assert.throws(() => canonicalGuardJson({ n: 1.5 }), /integers only/)
  assert.throws(() => canonicalGuardJson({ s: 'café' }), /printable ASCII/)
  assert.throws(() => canonicalGuardJson({ list: [1, null] }), /cannot contain null/)
})

test('install key round-trips: raw 32-byte public key, key id and Ed25519 domain signature', () => {
  const key = generateGuardInstallKey()
  assert.equal(Buffer.from(key.publicKey, 'base64url').length, 32)
  assert.equal(key.publicKey.includes('='), false)
  assert.equal(key.publicKey.length, 43)
  assert.equal(key.keyId, guardPublicKeyToKeyId(key.publicKey))
  assert.match(key.keyId, /^[0-9a-f]{32}$/)

  const payload = { tenant: 'tenant_a', collection_rev: 4, ts: 1700000000, scopes: ['trace_detail'] }
  const envelope = signGuardEnvelope(GUARD_CONSENT_DOMAIN, payload, key.privateKeyPem, key.keyId)
  assert.equal(envelope.alg, 'Ed25519')
  assert.equal(envelope.key_id, key.keyId)
  assert.equal(Buffer.from(envelope.signature, 'base64url').length, 64)
  assert.equal(verifyGuardEnvelope(envelope, key.publicKey, GUARD_CONSENT_DOMAIN), true)
  assert.equal(verifyGuardEnvelope(envelope, key.publicKey, GUARD_TRACE_DOMAIN), false)
  const tampered = { ...envelope, payload: { ...payload, ts: 1700000001 } }
  assert.equal(verifyGuardEnvelope(tampered, key.publicKey, GUARD_CONSENT_DOMAIN), false)
})

test('consent payload carries the full scope list, digest, install id, nonce, ts, epoch and first-grant enrol block', () => {
  const key = generateGuardInstallKey()
  const payload = buildGuardConsentPayload({
    prompt: PROMPT, installId: 'a'.repeat(32), namespaceEpoch: 9,
    nonce: 'b'.repeat(32), ts: 1700000000,
    enroll: { publicKey: key.publicKey, deviceName: 'DeepSeek Harness (Desktop)' },
  })
  assert.deepEqual(payload, {
    tenant: 'tenant_a', collection_rev: 4, revocation_gen: 2,
    scopes: PROMPT.scopes, terms_digest: PROMPT.renderedTermsDigest,
    install_id: 'a'.repeat(32), nonce: 'b'.repeat(32), ts: 1700000000,
    namespace_epoch: 9,
    enroll: { public_key: key.publicKey, device_name: 'DeepSeek Harness (Desktop)' },
  })
  assert.deepEqual(payload.scopes, PROMPT.scopes)
  const noEnroll = buildGuardConsentPayload({
    prompt: { ...PROMPT, addedScopes: ['decisions'] }, installId: 'a'.repeat(32), nonce: 'b'.repeat(32), ts: 1,
  })
  assert.equal(Object.hasOwn(noEnroll, 'enroll'), false)
  assert.equal(Object.hasOwn(noEnroll, 'namespace_epoch'), false)
  assert.deepEqual(noEnroll.scopes, PROMPT.scopes)
})

test('reduceGuardTrace maps one completed turn to a numeric-only trace with step/tool spans and tokens', () => {
  const events = turnEvents()
  const trace = reduceGuardTrace(events, {
    sessionId: 'session-secret-id', agentPreset: 'coder', clientVersion: '0.3.0-rc.5', surface: 'desktop',
  })
  assert.ok(trace)
  assert.match(trace.trace_id, /^[0-9a-f]{32}$/)
  assert.equal(trace.trace_id, guardTraceId('session-secret-id', 1))
  assert.equal(trace.day, '1970-01-01')
  assert.equal(trace.workflow_class, 'coder')
  assert.equal(trace.outcome, 'done')
  assert.equal(trace.spans.length, 2)
  assert.deepEqual(trace.spans.map(span => span.kind), ['model_call', 'tool_work:shell'])
  assert.equal(trace.spans[0].offset_ms, 10)
  assert.equal(trace.spans[0].duration_ms, 100)
  assert.equal(trace.spans[1].offset_ms, 150)
  assert.equal(trace.spans[1].duration_ms, 50)
  assert.equal('parent_span_id' in trace.spans[0], false)
  assert.match(trace.spans[0].span_id, /^[0-9a-f]{32}$/)
  assert.equal(trace.input_tokens, 135)
  assert.equal(trace.output_tokens, 20)
  assert.equal(trace.cache_read_tokens, 30)
  assert.equal(trace.cache_write_tokens, 5)
  assert.equal(trace.reasoning_tokens, 7)
  assert.equal(trace.turn_count, 1)
  assert.equal(trace.tool_call_count, 1)
  assert.equal(trace.provider, 'openai')
  assert.equal(trace.model_id, 'gpt-5')
  assert.equal(trace.effort, 'high')
  assert.equal(trace.harness, 'deepseek-harness')
  assert.equal(trace.surface, 'desktop')
  assert.equal(trace.client_version, '0.3.0-rc.5')
  assert.equal(isValidGuardTrace(trace), true)
  const serialized = JSON.stringify(trace)
  assert.equal(serialized.includes('SECRET'), false)
  assert.equal(serialized.includes('session-secret-id'), false)
})

test('prompt token normalization adds caches for OpenAI-style and keeps exclusive Anthropic input', () => {
  const openai = reduceGuardTrace(turnEvents({ provider: 'openai' }), { sessionId: 's1' })
  assert.equal(openai.input_tokens, 135)
  const anthropic = reduceGuardTrace(turnEvents({ provider: 'anthropic' }), { sessionId: 's1' })
  assert.equal(anthropic.input_tokens, 100)
  assert.equal(anthropic.cache_read_tokens, 30)
  assert.equal(anthropic.output_tokens, 20)
  assert.equal(anthropic.reasoning_tokens, 7)

  const mixed = [
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'request/context', time: 1001, data: { provider: 'openai', model: 'gpt-5' } },
    { type: 'request/header', time: 1002, data: { header: { config: { reasoningEffort: 'high' } }, reason: 'initial' } },
    { type: 'step/start', time: 1010, data: { turn: 1, step: 1 } },
    { type: 'assistant/message', time: 1110, data: { turn: 1, step: 1, usage: usage() } },
    { type: 'step/start', time: 1200, data: { turn: 1, step: 2 } },
    { type: 'request/context', time: 1210, data: { provider: 'anthropic', model: 'claude-x' } },
    { type: 'request/header', time: 1220, data: { header: { config: { reasoningEffort: 'low' } }, reason: 'initial' } },
    {
      type: 'assistant/message', time: 1310,
      data: { turn: 1, step: 2, usage: usage({ inputTokens: 200, outputTokens: 50, cacheReadTokens: 40, cacheWriteTokens: 10, reasoningTokens: 15 }) },
    },
    { type: 'turn/end', time: 1400, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const result = reduceGuardTrace(mixed, { sessionId: 's1' })
  assert.equal(result.input_tokens, 135 + 200)
  assert.equal(result.output_tokens, 70)
  assert.equal(result.cache_read_tokens, 70)
  assert.equal(result.cache_write_tokens, 15)
  assert.equal(result.reasoning_tokens, 22)
  assert.equal(result.turn_count, 2)
  assert.equal(Object.hasOwn(result, 'provider'), false)
  assert.equal(Object.hasOwn(result, 'model_id'), false)
  assert.equal(Object.hasOwn(result, 'effort'), false)
  assert.equal(result.spans.length, 2)
})

test('outcome mapping is closed; forked seeds and in-progress turns are skipped', () => {
  const cases = {
    completed: 'done', aborted: 'cancelled', blocked: 'blocked', error: 'dropped', 'max-tokens': 'dropped', interrupted: 'dropped',
  }
  for (const [kind, expected] of Object.entries(cases)) {
    const trace = reduceGuardTrace(turnEvents({ reason: kind }), { sessionId: 's' })
    assert.equal(trace.outcome, expected, kind)
  }
  assert.equal(reduceGuardTrace(turnEvents({ reason: 'forked' }), { sessionId: 's' }), null)
  assert.equal(reduceGuardTrace(turnEvents({ reason: 'something-new' }), { sessionId: 's' }), null)
  const inProgress = turnEvents().slice(0, -1)
  assert.equal(reduceGuardTrace(inProgress, { sessionId: 's' }), null)
  assert.equal(reduceGuardTrace([], { sessionId: 's' }), null)
})

test('zero-duration and unmatched spans are omitted; an empty span list skips the trace', () => {
  const events = [
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'step/start', time: 1100, data: { turn: 1, step: 1 } },
    { type: 'assistant/message', time: 1100, data: { turn: 1, step: 1 } },
    { type: 'tool/call', time: 1200, data: { turn: 1, step: 1, callId: 'c1', name: 'read' } },
    { type: 'tool/result', time: 1200, data: { turn: 1, step: 1, message: { toolCallId: 'c1' } } },
    { type: 'tool/call', time: 1300, data: { turn: 1, step: 1, callId: 'c2', name: 'read' } },
    { type: 'turn/end', time: 1400, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  assert.equal(reduceGuardTrace(events, { sessionId: 's' }), null)
})

function nonOverlappingToolEvents(count) {
  const events = [{ type: 'turn/start', time: 1000, data: { turn: 1 } }]
  for (let i = 0; i < count; i += 1) {
    events.push({ type: 'tool/call', time: 1100 + i * 10, data: { turn: 1, step: 1, callId: `c${i}`, name: 'read' } })
    events.push({ type: 'tool/result', time: 1104 + i * 10, data: { turn: 1, step: 1, message: { toolCallId: `c${i}` } } })
  }
  events.push({ type: 'turn/end', time: 1100 + count * 10 + 100, data: { turn: 1, reason: { kind: 'completed' } } })
  return events
}

function heavyTurnEvents({ steps = 350 } = {}) {
  const start = 1_700_000_000_000
  const events = [
    { type: 'turn/start', time: start, data: { turn: 1 } },
    { type: 'request/context', time: start + 1, data: { provider: 'openai', model: 'gpt-5' } },
    { type: 'request/header', time: start + 2, data: { header: { config: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' } }, reason: 'initial' } },
  ]
  for (let i = 0; i < steps; i += 1) {
    const t = start + i * 2000
    const step = i + 1
    const toolEvent = (type, time, callId, name) => (type === 'tool/call'
      ? { type, time, data: { turn: 1, step, callId, name, arguments: 'SECRET ARGUMENTS' } }
      : { type, time, data: { turn: 1, step, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text: 'SECRET TOOL RESULT' }] } } })
    events.push(
      { type: 'step/start', time: t, data: { turn: 1, step } },
      {
        type: 'assistant/message', time: t + 900,
        data: {
          turn: 1, step, usage: usage(),
          message: { role: 'assistant', content: [{ type: 'text', text: 'SECRET MODEL OUTPUT' }], source: { kind: 'model', provider: 'openai', model: 'gpt-5' } },
        },
      },
      toolEvent('tool/call', t + 950, `s${i}-a`, 'bash'),
      toolEvent('tool/call', t + 1000, `s${i}-b`, 'shell'),
      toolEvent('tool/result', t + 1450, `s${i}-a`),
      toolEvent('tool/result', t + 1400, `s${i}-b`),
      toolEvent('tool/call', t + 1500, `r${i}-a`, 'read'),
      toolEvent('tool/call', t + 1600, `r${i}-b`, 'grep'),
      toolEvent('tool/result', t + 1700, `r${i}-a`),
      toolEvent('tool/result', t + 1800, `r${i}-b`),
    )
  }
  // Unmatched calls still count in tool_call_count but produce no span candidates.
  for (let u = 0; u < 3; u += 1) {
    events.push({ type: 'tool/call', time: start + steps * 2000 + u * 10, data: { turn: 1, step: steps, callId: `open-${u}`, name: 'bash' } })
  }
  events.push({ type: 'turn/end', time: start + steps * 2000 + 500, data: { turn: 1, reason: { kind: 'completed' } } })
  return events
}

test('256 spans still fit untouched; 257+ non-overlapping spans coalesce to <=256 valid spans', () => {
  const atLimit = reduceGuardTrace(nonOverlappingToolEvents(256), { sessionId: 's' })
  assert.ok(atLimit)
  assert.equal(atLimit.spans.length, 256)
  assert.equal(atLimit.tool_call_count, 256)
  assert.equal(isValidGuardTrace(atLimit), true)
  assert.ok(guardTraceBytes(atLimit) <= GUARD_LIMITS.maxTraceBytes)
  assert.equal(atLimit.spans[0].offset_ms, 100)
  assert.equal(atLimit.spans[0].duration_ms, 4)
  assert.equal(atLimit.spans[255].offset_ms, 2650)
  assert.equal(atLimit.spans[255].duration_ms, 4)

  for (const count of [257, 579, 1481]) {
    const trace = reduceGuardTrace(nonOverlappingToolEvents(count), { sessionId: 's' })
    assert.ok(trace, `${count} non-overlapping spans must not be dropped`)
    assert.ok(trace.spans.length > 0 && trace.spans.length <= GUARD_LIMITS.maxSpans, `span count ${trace.spans.length}`)
    assert.equal(trace.tool_call_count, count)
    assert.equal(new Set(trace.spans.map(span => span.span_id)).size, trace.spans.length)
    assert.equal(isValidGuardTrace(trace), true)
    assert.ok(guardTraceBytes(trace) <= GUARD_LIMITS.maxTraceBytes)
  }
})

test('heavy parallel-tool turn coalesces within budget and preserves tokens, counts and outcome', () => {
  const events = heavyTurnEvents({ steps: 350 })
  const meta = { sessionId: 'session-heavy-secret', agentPreset: 'coder', surface: 'desktop' }
  const trace = reduceGuardTrace(events, meta)
  assert.ok(trace)
  assert.equal(trace.spans.length, GUARD_LIMITS.maxSpans)
  assert.equal(trace.outcome, 'done')
  assert.equal(trace.input_tokens, 350 * 135)
  assert.equal(trace.output_tokens, 350 * 20)
  assert.equal(trace.cache_read_tokens, 350 * 30)
  assert.equal(trace.cache_write_tokens, 350 * 5)
  assert.equal(trace.reasoning_tokens, 350 * 7)
  assert.equal(trace.turn_count, 350)
  assert.equal(trace.tool_call_count, 350 * 4 + 3)
  assert.equal(isValidGuardTrace(trace), true)
  assert.ok(guardTraceBytes(trace) <= GUARD_LIMITS.maxTraceBytes)

  const kinds = new Set(trace.spans.map(span => span.kind))
  assert.deepEqual([...kinds].sort(), ['model_call', 'tool_work:file_read', 'tool_work:shell'])
  assert.equal(new Set(trace.spans.map(span => span.span_id)).size, trace.spans.length)
  for (let i = 0; i < trace.spans.length; i += 1) {
    assert.equal(trace.spans[i].span_id, (i + 1).toString(16).padStart(32, '0'))
  }
  const serialized = JSON.stringify(trace)
  assert.equal(serialized.includes('SECRET'), false)
  assert.equal(serialized.includes('session-heavy-secret'), false)

  // Real capture path runs projectGuardEvent before reduceGuardTrace: same trace.
  const projected = events.map(projectGuardEvent).filter(Boolean)
  assert.deepEqual(reduceGuardTrace(projected, meta), trace)
})

test('overlapping and touching same-kind spans union-merge within budget; disjoint spans stay separate', () => {
  // 10 chained overlapping bash calls: [100, 150), [110, 160), ... [190, 240).
  const events = [{ type: 'turn/start', time: 10000, data: { turn: 1 } }]
  for (let i = 0; i < 10; i += 1) {
    events.push({ type: 'tool/call', time: 10100 + i * 10, data: { turn: 1, step: 1, callId: `c${i}`, name: 'bash' } })
    events.push({ type: 'tool/result', time: 10150 + i * 10, data: { turn: 1, step: 1, message: { toolCallId: `c${i}` } } })
  }
  events.push({ type: 'turn/end', time: 11000, data: { turn: 1, reason: { kind: 'completed' } } })
  const trace = reduceGuardTrace(events, { sessionId: 's' })
  assert.ok(trace)
  assert.equal(trace.tool_call_count, 10)
  assert.deepEqual(trace.spans, [{
    span_id: `${'0'.repeat(31)}1`,
    kind: 'tool_work:shell',
    offset_ms: 100,
    duration_ms: 140,
  }])
  assert.equal(isValidGuardTrace(trace), true)

  // Touching [100, 150) and [150, 200) merge; disjoint [300, 330) stays its own span.
  const touching = [
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'tool/call', time: 1100, data: { turn: 1, step: 1, callId: 'a', name: 'bash' } },
    { type: 'tool/call', time: 1150, data: { turn: 1, step: 1, callId: 'b', name: 'bash' } },
    { type: 'tool/result', time: 1150, data: { turn: 1, step: 1, message: { toolCallId: 'a' } } },
    { type: 'tool/result', time: 1200, data: { turn: 1, step: 1, message: { toolCallId: 'b' } } },
    { type: 'tool/call', time: 1300, data: { turn: 1, step: 1, callId: 'c', name: 'bash' } },
    { type: 'tool/result', time: 1330, data: { turn: 1, step: 1, message: { toolCallId: 'c' } } },
    { type: 'turn/end', time: 1400, data: { turn: 1, reason: { kind: 'completed' } } },
  ]
  const merged = reduceGuardTrace(touching, { sessionId: 's' })
  assert.deepEqual(merged.spans.map(span => [span.offset_ms, span.duration_ms]), [[100, 100], [300, 30]])
})

test('coalescing is deterministic, represents every kind, and zero-valid-span turns still return null', () => {
  const heavy = heavyTurnEvents({ steps: 400 })
  const first = reduceGuardTrace(heavy, { sessionId: 'det' })
  const second = reduceGuardTrace(heavy, { sessionId: 'det' })
  assert.deepEqual(first, second)
  assert.equal(JSON.stringify(first), JSON.stringify(second))

  // Skewed merged counts (600 shell, 2 web, 1 model) exercise capped apportionment.
  const skewedBody = nonOverlappingToolEvents(600).slice(0, -1).map(event => (
    event.type === 'tool/call' ? { ...event, data: { ...event.data, name: 'bash' } } : event
  ))
  skewedBody.push(
    { type: 'tool/call', time: 50_000, data: { turn: 1, step: 1, callId: 'w1', name: 'web_search' } },
    { type: 'tool/result', time: 50_050, data: { turn: 1, step: 1, message: { toolCallId: 'w1' } } },
    { type: 'tool/call', time: 50_100, data: { turn: 1, step: 1, callId: 'w2', name: 'web_fetch' } },
    { type: 'tool/result', time: 50_150, data: { turn: 1, step: 1, message: { toolCallId: 'w2' } } },
    { type: 'step/start', time: 60_000, data: { turn: 1, step: 9 } },
    { type: 'assistant/message', time: 60_500, data: { turn: 1, step: 9, usage: usage() } },
  )
  skewedBody.sort((a, b) => a.time - b.time)
  const skewed = [...skewedBody, { type: 'turn/end', time: 70_000, data: { turn: 1, reason: { kind: 'completed' } } }]
  const skewedTrace = reduceGuardTrace(skewed, { sessionId: 'skew' })
  assert.ok(skewedTrace)
  assert.equal(skewedTrace.spans.length, GUARD_LIMITS.maxSpans)
  assert.equal(isValidGuardTrace(skewedTrace), true)
  const kindCounts = new Map()
  for (const span of skewedTrace.spans) kindCounts.set(span.kind, (kindCounts.get(span.kind) || 0) + 1)
  assert.deepEqual([...kindCounts.keys()].sort(), ['model_call', 'tool_work:shell', 'tool_work:web'])
  assert.ok(kindCounts.get('tool_work:web') >= 1 && kindCounts.get('tool_work:web') <= 2)
  assert.deepEqual(reduceGuardTrace(skewed, { sessionId: 'skew' }), skewedTrace)

  // Immediate pre-model error turn (zero spans) and only-invalid-interval turns return null.
  assert.equal(reduceGuardTrace([
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    { type: 'turn/end', time: 1005, data: { turn: 1, reason: { kind: 'error' } } },
  ], { sessionId: 's' }), null)
  assert.equal(reduceGuardTrace([
    { type: 'turn/start', time: 1000, data: { turn: 1 } },
    // Offset before turnStart (<0) and a span ending after the 24h window are invalid.
    { type: 'tool/call', time: 500, data: { turn: 1, step: 1, callId: 'neg', name: 'bash' } },
    { type: 'tool/result', time: 1200, data: { turn: 1, step: 1, message: { toolCallId: 'neg' } } },
    { type: 'tool/call', time: 1000, data: { turn: 1, step: 1, callId: 'long', name: 'bash' } },
    { type: 'tool/result', time: 1000 + 24 * 60 * 60 * 1000 + 1, data: { turn: 1, step: 1, message: { toolCallId: 'long' } } },
    { type: 'turn/end', time: 1000 + 24 * 60 * 60 * 1000 + 10, data: { turn: 1, reason: { kind: 'completed' } } },
  ], { sessionId: 's' }), null)
})

test('workflow class uses only an agent preset/role token allowlist and unknown values fall back to general', () => {
  assert.equal(guardWorkflowClass({ agentPreset: 'coder' }), 'coder')
  assert.equal(guardWorkflowClass({ agentPreset: 'code-reviewer' }), 'reviewer')
  assert.equal(guardWorkflowClass({ agentPreset: 'software-engineer' }), 'coder')
  assert.equal(guardWorkflowClass({ agentPreset: 'architect' }), 'architect')
  assert.equal(guardWorkflowClass({ agentPreset: 'manager' }), 'manager')
  assert.equal(guardWorkflowClass({ agentPreset: 'designer' }), 'designer')
  assert.equal(guardWorkflowClass({ agentPreset: 'scout' }), 'scout')
  assert.equal(guardWorkflowClass({ role: 'Reviewer' }), 'reviewer')
  assert.equal(guardWorkflowClass({ agentPreset: 'default' }), 'general')
  assert.equal(guardWorkflowClass({}), 'general')
  assert.equal(guardToolWorkKind('bash'), 'tool_work:shell')
  assert.equal(guardToolWorkKind('terminal_send'), 'tool_work:shell')
  assert.equal(guardToolWorkKind('read'), 'tool_work:file_read')
  assert.equal(guardToolWorkKind('apply_patch'), 'tool_work:file_write')
  assert.equal(guardToolWorkKind('web_search'), 'tool_work:web')
  assert.equal(guardToolWorkKind('browser_use'), 'tool_work:browser')
  assert.equal(guardToolWorkKind('some_tool'), 'tool_work:other')
})

test('projectGuardEvent drops message text, prompt content, arguments and tool results', () => {
  const events = turnEvents()
  for (const event of events) {
    const projected = projectGuardEvent(event)
    if (!projected) continue
    assert.equal(JSON.stringify(projected).includes('SECRET'), false, event.type)
  }
  assert.deepEqual(projectGuardEvent(events[0]), { type: 'turn/start', time: 1000, data: { turn: 1 } })
  assert.deepEqual(projectGuardEvent(events[2]), {
    type: 'request/header', time: 1002,
    data: { config: { provider: 'openai', model: 'gpt-5', reasoningEffort: 'high' } },
  })
  assert.deepEqual(projectGuardEvent(events[4]).data.source, { provider: 'openai', model: 'gpt-5' })
  assert.equal(projectGuardEvent({ type: 'user/message', time: 1, data: { content: 'SECRET prompt' } }), null)
})

test('per-assistant source metadata keeps provider/model after context-less turns', () => {
  const events = turnEvents().filter(event => event.type !== 'request/context' && event.type !== 'request/header')
  const trace = reduceGuardTrace(events, { sessionId: 's1' })
  assert.equal(trace.provider, 'openai')
  assert.equal(trace.model_id, 'gpt-5')
  const noSource = turnEvents().filter(event => event.type !== 'request/context' && event.type !== 'request/header')
  delete noSource.find(event => event.type === 'assistant/message').data.message.source
  assert.equal(Object.hasOwn(reduceGuardTrace(noSource, { sessionId: 's1' }), 'provider'), false)
})

test('status and binding normalization keeps only closed Guard fields', () => {
  const status = normalizeGuardStatus({
    status: 'consent_required', namespace_epoch: 3,
    prompt: {
      tenant: 'tenant_a', org_display_name: 'Org', collection_rev: 2, revocation_gen: 1,
      scopes: ['trace_detail'], added_scopes: ['trace_detail'],
      rendered_terms_digest: `sha256:${'e'.repeat(64)}`, reason: 'new_org',
    },
  }, 'tenant_a')
  assert.equal(status.namespaceEpoch, 3)
  assert.deepEqual(status.prompt, {
    tenant: 'tenant_a', orgDisplayName: 'Org', collectionRev: 2, revocationGen: 1,
    scopes: ['trace_detail'], addedScopes: ['trace_detail'],
    renderedTermsDigest: `sha256:${'e'.repeat(64)}`, reason: 'new_org',
  })
  assert.equal(normalizeGuardStatus({ status: 'sharing', namespace_epoch: 3 }, 'tenant_a').prompt, null)
  assert.equal(normalizeGuardStatus({ status: 'wat', namespace_epoch: 3 }, 'tenant_a'), null)
  assert.equal(normalizeGuardStatus({ status: 'sharing', namespace_epoch: 3 }, 'tenant_a').namespaceEpoch, 3)
})

test('trace envelope uses guard_trace_v2 domain, batch id/nonce and verifies with the install key', () => {
  const key = generateGuardInstallKey()
  const trace = reduceGuardTrace(turnEvents(), { sessionId: 's' })
  const envelope = buildGuardTraceEnvelope({
    traces: [trace], tenantId: 'tenant_a', installId: 'a'.repeat(32),
    collectionRev: 4, revocationGen: 2, namespaceEpoch: 3, nonce: 'c'.repeat(32), ts: 1700000000,
    batchId: 'd'.repeat(32), privateKeyPem: key.privateKeyPem, keyId: key.keyId,
  })
  assert.equal(envelope.payload.schema, GUARD_TRACE_SCHEMA)
  assert.equal(envelope.payload.batch_id, 'd'.repeat(32))
  assert.equal(envelope.payload.nonce, 'c'.repeat(32))
  assert.equal(envelope.payload.traces[0].trace_id, trace.trace_id)
  assert.equal(verifyGuardEnvelope(envelope, key.publicKey, GUARD_TRACE_DOMAIN), true)
  assert.equal(verifyGuardEnvelope(envelope, key.publicKey, GUARD_CONSENT_DOMAIN), false)
})

test('runtime version helpers require strict semver <=32 and ignore the plugin version', () => {
  assert.equal(normalizeDshClientVersion('0.3.0-rc.5'), '0.3.0-rc.5')
  assert.equal(normalizeDshClientVersion('v0.3.0'), '0.3.0')
  assert.equal(normalizeDshClientVersion('1.2.3-beta.3'), '1.2.3-beta.3')
  assert.equal(normalizeDshClientVersion('0.3.0+build'), null)
  assert.equal(normalizeDshClientVersion('not-a-version'), null)
  assert.equal(detectDshRuntimeVersion({ DSH_VERSION: '0.3.0-rc.5' }), '0.3.0-rc.5')
  assert.equal(detectDshRuntimeVersion({ DSH_PROFILE: 'desktop' }), null)
  assert.equal(detectDshRuntimeVersion({ DSH_CLIENT_VERSION: '0.3.0-rc.5' }), '0.3.0-rc.5')
  assert.equal(detectGuardSurface({}, { profileName: 'desktop' }), 'desktop')
  assert.equal(detectGuardSurface({}, { electron: true }), 'desktop')
  assert.equal(detectGuardSurface({ DSH_PROFILE: 'cli' }, { electron: true }), 'cli')
  for (const code of ['guard_org_not_on', 'guard_not_entitled', 'guard_membership_inactive', 'not_a_member', 'guard_invalid_request', 'guard_replay']) {
    assert.equal(GUARD_STOP_CODES.has(code), true, code)
  }
})

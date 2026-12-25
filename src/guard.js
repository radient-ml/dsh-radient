/**
 * Radient Guard turn telemetry: pure wire helpers and the trace reducer.
 *
 * The install key is created ONLY by the explicit consent handler in host.js.
 * This module never persists anything and never logs. All trace data is numeric
 * or from a closed vocabulary: no prompts, responses, file paths, tool
 * arguments, or raw session ids leave this reducer.
 */
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import {
  GUARD_DEVICE_NAME, GUARD_LIMITS, GUARD_TRACE_DOMAIN, GUARD_TRACE_SCHEMA,
} from './constants.js'

const WORKFLOW_CLASSES = new Set(['coder', 'reviewer', 'architect', 'manager', 'designer', 'scout', 'general', 'other'])
const OUTCOMES = new Set(['done', 'cancelled', 'dropped', 'blocked'])
const EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const SURFACES = new Set(['tui', 'desktop', 'cli', 'mobile', 'mcp', 'other'])
const PROMPT_REASONS = new Set(['new_org', 'widened', 'reactivated', 'plan_gap', 'new_device', 'rejoined'])
const STATUSES = new Set(['consent_required', 'sharing', 'org_off', 'entitlement_lapsed', 'membership_ended'])

// "Never add a field" is the v2 wire rule. This is the exact optional metadata
// set this implementation can emit; everything else is omitted.
const TOOL_WORK_KINDS = [
  'tool_work:shell', 'tool_work:file_read', 'tool_work:file_write', 'tool_work:browser', 'tool_work:web', 'tool_work:other',
]

const SHELL_TOOLS = new Set(['bash', 'sh', 'shell', 'exec', 'command', 'run_command', 'pwsh', 'powershell', 'cmd'])
const READ_TOOLS = new Set(['read', 'read_image', 'view', 'view_file', 'cat', 'grep', 'glob', 'file_read', 'list_dir', 'search_files'])
const WRITE_TOOLS = new Set(['write', 'write_file', 'edit', 'edit_file', 'apply_patch', 'patch', 'str_replace_editor', 'create_file', 'delete_file', 'move_file'])
const WEB_TOOLS = new Set(['web', 'web_search', 'websearch', 'web_fetch', 'webfetch'])
const BROWSER_TOOLS = new Set(['browser', 'browser_use', 'browser_action', 'browser_navigate', 'computer_use'])

const ROLE_TOKENS = new Map([
  ['coder', 'coder'], ['code', 'coder'], ['coding', 'coder'], ['engineer', 'coder'], ['developer', 'coder'], ['implementer', 'coder'],
  ['reviewer', 'reviewer'], ['review', 'reviewer'], ['qa', 'reviewer'],
  ['architect', 'architect'], ['architecture', 'architect'], ['planner', 'architect'], ['plan', 'architect'],
  ['manager', 'manager'], ['lead', 'manager'], ['orchestrator', 'manager'], ['coordinator', 'manager'],
  ['designer', 'designer'], ['design', 'designer'], ['ux', 'designer'], ['ui', 'designer'],
  ['scout', 'scout'], ['researcher', 'scout'], ['research', 'scout'], ['explorer', 'scout'], ['investigator', 'scout'],
])
const ROLE_PRIORITY = ['reviewer', 'architect', 'manager', 'designer', 'scout', 'coder']

function isPlainObject(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function canonicalValue(value, depth) {
  if (depth > 24) throw new Error('guard canonical JSON is too deep')
  if (value === null || value === undefined) return undefined
  if (typeof value === 'string') {
    if (!/^[\x20-\x7e]*$/.test(value)) throw new Error('guard canonical JSON allows printable ASCII strings only')
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) throw new Error('guard canonical JSON allows safe integers only')
    return value
  }
  if (typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    const out = []
    for (const item of value) {
      if (item === null || item === undefined) throw new Error('guard canonical JSON arrays cannot contain null')
      out.push(canonicalValue(item, depth + 1))
    }
    return out
  }
  if (isPlainObject(value)) {
    const out = {}
    for (const key of Object.keys(value).sort()) {
      if (!/^[\x20-\x7e]*$/.test(key)) throw new Error('guard canonical JSON allows ASCII keys only')
      const item = value[key]
      if (item === null || item === undefined) continue
      out[key] = canonicalValue(item, depth + 1)
    }
    return out
  }
  throw new Error('guard canonical JSON value is not a string, integer, boolean, array or plain object')
}

/** Sorted-key, whitespace-free, ASCII-only canonical JSON (omit null/undefined object values). */
export function canonicalGuardJson(value) {
  const out = canonicalValue(value, 0)
  if (out === undefined) throw new Error('guard canonical JSON needs a value')
  return JSON.stringify(out)
}

function rawPublicFromPrivate(privateKeyPem) {
  const privateKey = createPrivateKey(privateKeyPem)
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('guard install key must be Ed25519')
  const der = createPublicKey(privateKey).export({ format: 'der', type: 'spki' })
  return der.subarray(der.length - 32)
}

export function guardPublicKeyToKeyId(publicKey) {
  const raw = Buffer.isBuffer(publicKey) ? publicKey : Buffer.from(String(publicKey || ''), 'base64url')
  if (raw.length !== 32) throw new Error('guard public key must be 32 bytes')
  return createHash('sha256').update(raw).digest('hex').slice(0, 32)
}

export function generateGuardInstallKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const der = publicKey.export({ format: 'der', type: 'spki' })
  const raw = der.subarray(der.length - 32)
  return {
    privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    publicKey: raw.toString('base64url'),
    keyId: guardPublicKeyToKeyId(raw),
  }
}

/** Sign domain + canonical payload exactly as the Guard consent/trace wire expects. */
export function signGuardEnvelope(domain, payload, privateKeyPem, keyId) {
  const message = Buffer.concat([Buffer.from(domain, 'utf8'), Buffer.from(canonicalGuardJson(payload), 'utf8')])
  const signature = sign(null, message, createPrivateKey(privateKeyPem))
  return { payload, alg: 'Ed25519', key_id: keyId, signature: signature.toString('base64url') }
}

export function verifyGuardEnvelope(envelope, publicKey, domain) {
  try {
    const raw = Buffer.from(String(publicKey || ''), 'base64url')
    if (raw.length !== 32) return false
    // Ed25519 SubjectPublicKeyInfo: 12-byte ASN.1 prefix + the raw 32 bytes.
    const prefix = Buffer.from('302a300506032b6570032100', 'hex')
    const key = createPublicKey({
      key: Buffer.concat([prefix, raw]),
      format: 'der',
      type: 'spki',
    })
    const message = Buffer.concat([Buffer.from(domain, 'utf8'), Buffer.from(canonicalGuardJson(envelope.payload), 'utf8')])
    const sig = Buffer.from(envelope.signature, 'base64url')
    return verify(null, message, key, sig)
  } catch {
    return false
  }
}

export function guardPublicKeyMatchesPrivate(publicKey, privateKeyPem) {
  try {
    return rawPublicFromPrivate(privateKeyPem).toString('base64url') === publicKey
  } catch {
    return false
  }
}

export function canonicalGuardEnvelopeBytes(envelope) {
  return Buffer.byteLength(JSON.stringify(envelope), 'utf8')
}

/**
 * First grant enrolment block. `device_name` is included only for the
 * desktop profile this bundle targets; a CLI profile contributes its own name.
 */
export function guardDeviceName(surface = 'desktop') {
  return surface === 'desktop' ? GUARD_DEVICE_NAME : `DeepSeek Harness (${surface === 'cli' ? 'CLI' : 'Other'})`
}

export function buildGuardConsentPayload({ prompt, installId, namespaceEpoch, nonce, ts, enroll = null }) {
  if (!prompt || typeof prompt !== 'object') throw new Error('guard prompt missing')
  const payload = {
    tenant: prompt.tenant,
    collection_rev: prompt.collectionRev,
    revocation_gen: prompt.revocationGen,
    scopes: [...prompt.scopes],
    terms_digest: prompt.renderedTermsDigest,
    install_id: installId,
    nonce,
    ts,
  }
  if (Number.isSafeInteger(namespaceEpoch) && namespaceEpoch >= 1) payload.namespace_epoch = namespaceEpoch
  if (enroll) {
    payload.enroll = {
      public_key: enroll.publicKey,
      device_name: enroll.deviceName || GUARD_DEVICE_NAME,
    }
  }
  return payload
}

export function buildGuardTraceEnvelope({
  traces, tenantId, installId, collectionRev, revocationGen, namespaceEpoch,
  nonce, ts, batchId, privateKeyPem, keyId,
}) {
  const payload = {
    schema: GUARD_TRACE_SCHEMA,
    tenant: tenantId,
    install_id: installId,
    batch_id: batchId,
    collection_rev: collectionRev,
    revocation_gen: revocationGen,
    nonce,
    ts,
    traces,
  }
  if (Number.isSafeInteger(namespaceEpoch) && namespaceEpoch >= 1) payload.namespace_epoch = namespaceEpoch
  return signGuardEnvelope(GUARD_TRACE_DOMAIN, payload, privateKeyPem, keyId)
}

export function guardTraceId(sessionId, turn) {
  return createHash('sha256')
    .update(`radient-guard-trace-v2\x00${String(sessionId)}\x00${String(turn)}`)
    .digest('hex').slice(0, 32)
}

export function guardToolWorkKind(name) {
  const value = typeof name === 'string' ? name.trim().toLowerCase() : ''
  if (!value) return 'tool_work:other'
  if (SHELL_TOOLS.has(value) || value.startsWith('terminal_')) return 'tool_work:shell'
  if (READ_TOOLS.has(value) || value === 'str_replace_editor') return 'tool_work:file_read'
  if (WRITE_TOOLS.has(value) && value !== 'str_replace_editor') return 'tool_work:file_write'
  if (BROWSER_TOOLS.has(value) || value.startsWith('browser_')) return 'tool_work:browser'
  if (WEB_TOOLS.has(value)) return 'tool_work:web'
  return 'tool_work:other'
}

/** Use an allowlist of known role/preset tokens; never classify prompts or content. */
export function guardWorkflowClass(meta = {}) {
  for (const value of [meta.role, meta.agentPreset, meta.preset]) {
    if (typeof value !== 'string') continue
    const tokens = value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter(Boolean)
    for (const role of ROLE_PRIORITY) {
      for (const token of tokens) {
        if (ROLE_TOKENS.get(token) === role) return role
      }
    }
  }
  return 'general'
}

function tokenNumber(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function validGuardProvider(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,31}$/.test(value)
}

function validGuardModelId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,95}$/.test(value)) return false
  if (value.split('/').length > 2 || value.endsWith('/') || value.includes('//')) return false
  return true
}

function isExclusivePromptProvider(provider) {
  const p = String(provider || '').toLowerCase().trim()
  return p === 'anthropic' || p === 'claude' || p === 'bedrock' || p === 'aws-bedrock' || p === 'amazon-bedrock'
    || p.startsWith('anthropic-') || p.startsWith('anthropic_') || p.startsWith('bedrock-') || p.startsWith('bedrock_')
    || p.startsWith('aws-bedrock') || p.startsWith('amazon-bedrock') || p.startsWith('claude-') || p.startsWith('claude_')
}

const OUTCOME_BY_REASON = new Map([
  ['completed', 'done'], ['aborted', 'cancelled'], ['blocked', 'blocked'],
  ['error', 'dropped'], ['max-tokens', 'dropped'], ['interrupted', 'dropped'],
])

/**
 * Keep only the fields the trace reducer needs. In particular, message text,
 * prompts, tool arguments and tool results never enter in-memory capture.
 */
export function projectGuardEvent(event) {
  if (!event || typeof event !== 'object' || !event.data || typeof event.data !== 'object') return null
  const type = event.type
  const time = event.time
  const data = event.data
  const picked = (Object.prototype.hasOwnProperty.call(data, 'turn') ? { turn: data.turn } : {})
  if (type === 'turn/start') return { type, time, data: { turn: data.turn } }
  if (type === 'turn/end') {
    const kind = data.reason && typeof data.reason === 'object' && typeof data.reason.kind === 'string'
      ? data.reason.kind : null
    return { type, time, data: { turn: data.turn, reason: { kind } } }
  }
  if (type === 'step/start' || type === 'tool/call') {
    picked.step = data.step
    if (type === 'tool/call') {
      picked.callId = typeof data.callId === 'string' ? data.callId : null
      picked.name = typeof data.name === 'string' ? data.name : null
    }
    return { type, time, data: picked }
  }
  if (type === 'assistant/message') {
    picked.step = data.step
    if (data.usage && typeof data.usage === 'object') {
      picked.usage = {}
      for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'reasoningTokens']) {
        if (Number.isFinite(data.usage[key])) picked.usage[key] = data.usage[key]
      }
    }
    const source = data.message && typeof data.message === 'object' && data.message.source
      && typeof data.message.source === 'object' ? data.message.source : null
    if (source) {
      picked.source = {
        provider: typeof source.provider === 'string' ? source.provider : null,
        model: typeof source.model === 'string' ? source.model : null,
      }
    }
    return { type, time, data: picked }
  }
  if (type === 'tool/result') {
    picked.step = data.step
    const callId = data.message && typeof data.message === 'object' && typeof data.message.toolCallId === 'string'
      ? data.message.toolCallId : null
    picked.message = { toolCallId: callId }
    return { type, time, data: picked }
  }
  if (type === 'request/context') {
    return { type, time, data: { provider: data.provider, model: data.model } }
  }
  if (type === 'request/header') {
    const header = data.header && typeof data.header === 'object' ? data.header : null
    const config = header && header.config && typeof header.config === 'object' ? header.config
      : (data.config && typeof data.config === 'object' ? data.config : {})
    return { type, time, data: { config: { provider: config.provider, model: config.model, reasoningEffort: config.reasoningEffort } } }
  }
  return null
}

function isValidSpanInterval(offset, duration) {
  return Number.isFinite(offset) && offset >= 0
    && Number.isFinite(duration) && duration > 0
    && offset + duration <= 24 * 60 * 60 * 1000
}

/** Union overlapping or touching [offset, offset + duration) intervals of one kind, in time order. */
function unionKindIntervals(spans) {
  const sorted = [...spans].sort((a, b) => a.offset - b.offset || a.duration - b.duration)
  const merged = []
  for (const span of sorted) {
    const prev = merged[merged.length - 1]
    const end = span.offset + span.duration
    if (prev && span.offset <= prev.offset + prev.duration) {
      const prevEnd = prev.offset + prev.duration
      if (end > prevEnd) prev.duration = end - prev.offset
    } else {
      merged.push({ offset: span.offset, duration: span.duration, kind: span.kind })
    }
  }
  return merged
}

/**
 * Largest-remainder budget split across present kinds with per-kind capacity caps.
 * There are at most 7 span kinds, far below maxSpans, so every present kind keeps
 * at least one span and the budgets sum to at most maxSpans.
 */
function apportionSpanBudget(countsByKind, maxSpans) {
  const kinds = [...countsByKind.keys()].sort()
  const budgets = new Map(kinds.map(kind => [kind, 1]))
  let remaining = Math.max(0, maxSpans - kinds.length)
  let active = kinds.filter(kind => countsByKind.get(kind) > 1)
  while (remaining > 0 && active.length > 0) {
    let roomTotal = 0
    for (const kind of active) roomTotal += countsByKind.get(kind) - budgets.get(kind)
    let granted = 0
    const remainders = []
    for (const kind of active) {
      const room = countsByKind.get(kind) - budgets.get(kind)
      const exact = (remaining * room) / roomTotal
      const floor = Math.floor(exact)
      const grant = Math.min(room, floor)
      budgets.set(kind, budgets.get(kind) + grant)
      granted += grant
      remainders.push({ kind, frac: exact - floor, left: room - grant })
    }
    remaining -= granted
    remainders.sort((a, b) => b.frac - a.frac || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
    for (const item of remainders) {
      if (remaining === 0) break
      if (item.left > 0) {
        budgets.set(item.kind, budgets.get(item.kind) + 1)
        remaining -= 1
      }
    }
    active = active.filter(kind => budgets.get(kind) < countsByKind.get(kind))
  }
  return budgets
}

/** Merge chronological intervals into `budget` contiguous chunks [first.offset, last.end). */
function chunkKindIntervals(intervals, budget) {
  if (intervals.length <= budget) return intervals
  const chunks = []
  for (let i = 0; i < budget; i += 1) {
    const first = intervals[Math.floor((i * intervals.length) / budget)]
    const last = intervals[Math.floor(((i + 1) * intervals.length) / budget) - 1]
    chunks.push({
      offset: first.offset,
      duration: last.offset + last.duration - first.offset,
      kind: first.kind,
    })
  }
  return chunks
}

/**
 * Reduce one completed turn to a guard_trace_v2 record, or null when the turn
 * must be skipped (in-progress/fork seed, no valid spans, or still over the byte cap).
 * Turns over the server's 256-span cap are coalesced, never dropped for span count.
 *
 * @param events Session events including the turn's turn/start .. turn/end
 * @param meta {sessionId, agentPreset?, role?, clientVersion?, surface?}
 */
export function reduceGuardTrace(events, meta = {}) {
  if (!Array.isArray(events) || !meta || typeof meta.sessionId !== 'string' || !meta.sessionId) return null
  let startIndex = -1
  let turn = null
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]
    if (event && event.type === 'turn/start' && event.data && Number.isSafeInteger(event.data.turn)) {
      startIndex = i
      turn = event.data.turn
      break
    }
  }
  if (startIndex < 0) return null
  let endIndex = -1
  for (let i = startIndex + 1; i < events.length; i += 1) {
    const event = events[i]
    if (event && event.type === 'turn/end' && event.data && event.data.turn === turn) {
      endIndex = i
      break
    }
  }
  if (endIndex < 0) return null
  const startEvent = events[startIndex]
  const endEvent = events[endIndex]
  const reason = endEvent.data && endEvent.data.reason && typeof endEvent.data.reason === 'object'
    ? endEvent.data.reason.kind : null
  if (!reason || reason === 'forked') return null
  const outcome = OUTCOME_BY_REASON.get(reason)
  if (!outcome) return null
  const turnStart = startEvent.time
  if (!Number.isFinite(turnStart)) return null

  const stepStarts = new Map()
  const assistantByStep = new Map()
  const assistantRecords = []
  const toolCalls = []
  const resultsByCall = new Map()
  let currentProvider = null
  let currentModel = null
  let currentEffort = null

  for (let i = startIndex; i <= endIndex; i += 1) {
    const event = events[i]
    if (!event || !event.data) continue
    if (event.data.turn !== undefined && event.data.turn !== turn) continue
    const data = event.data
    if (event.type === 'request/context') {
      if (typeof data.provider === 'string' && data.provider) currentProvider = data.provider
      if (typeof data.model === 'string' && data.model) currentModel = data.model
    } else if (event.type === 'request/header') {
      const header = data.header && typeof data.header === 'object' ? data.header : null
      const config = header && header.config && typeof header.config === 'object' ? header.config
        : (data.config && typeof data.config === 'object' ? data.config : null)
      if (config) {
        if (typeof config.provider === 'string' && config.provider) currentProvider = config.provider
        if (typeof config.model === 'string' && config.model) currentModel = config.model
        if (typeof config.reasoningEffort === 'string') currentEffort = config.reasoningEffort
      }
    } else if (event.type === 'step/start') {
      if (!stepStarts.has(data.step)) stepStarts.set(data.step, event.time)
    } else if (event.type === 'assistant/message') {
      const source = data.source && typeof data.source === 'object' ? data.source
        : (data.message && typeof data.message === 'object' && data.message.source
          && typeof data.message.source === 'object' ? data.message.source : null)
      const record = {
        step: data.step, time: event.time, usage: data.usage || null,
        provider: source && typeof source.provider === 'string' && source.provider ? source.provider : currentProvider,
        model: source && typeof source.model === 'string' && source.model ? source.model : currentModel,
        effort: currentEffort,
      }
      assistantByStep.set(data.step, record)
      assistantRecords.push(record)
    } else if (event.type === 'tool/call') {
      if (typeof data.callId === 'string' && typeof data.name === 'string') {
        toolCalls.push({ callId: data.callId, name: data.name, time: event.time })
      }
    } else if (event.type === 'tool/result') {
      const id = typeof data.callId === 'string' ? data.callId
        : (data.message && typeof data.message.toolCallId === 'string' ? data.message.toolCallId : null)
      if (typeof id === 'string') {
        if (!resultsByCall.has(id)) resultsByCall.set(id, [])
        resultsByCall.get(id).push(event)
      }
    }
  }

  // Validate intervals before counting toward any cap. The server caps traces at
  // TraceDetailMaxSpans (256); dropping heavier turns used to bias Guard latency
  // and token metrics downward. Coalescing keeps the turn outcome, duration
  // envelope, tokens and per-kind busy time while fitting the 256-span budget.
  // Token and tool_call_count math below still reads full records, not spans.
  const validByKind = new Map()
  const addCandidate = (offset, duration, kind) => {
    if (!isValidSpanInterval(offset, duration)) return
    if (!validByKind.has(kind)) validByKind.set(kind, [])
    validByKind.get(kind).push({ offset, duration, kind })
  }
  for (const [step, stepTime] of stepStarts) {
    const assistant = assistantByStep.get(step)
    if (!assistant) continue
    addCandidate(stepTime - turnStart, assistant.time - stepTime, 'model_call')
  }
  for (const call of toolCalls) {
    const results = resultsByCall.get(call.callId) || []
    const result = results.find(event => Number.isFinite(event.time) && event.time >= call.time)
    if (!result) continue
    addCandidate(call.time - turnStart, result.time - call.time, guardToolWorkKind(call.name))
  }

  const mergedByKind = new Map()
  let mergedTotal = 0
  for (const [kind, list] of validByKind) {
    const merged = unionKindIntervals(list)
    mergedByKind.set(kind, merged)
    mergedTotal += merged.length
  }
  const coalesced = []
  if (mergedTotal <= GUARD_LIMITS.maxSpans) {
    for (const merged of mergedByKind.values()) coalesced.push(...merged)
  } else {
    const counts = new Map([...mergedByKind].map(([kind, merged]) => [kind, merged.length]))
    const budgets = apportionSpanBudget(counts, GUARD_LIMITS.maxSpans)
    for (const [kind, merged] of mergedByKind) {
      coalesced.push(...chunkKindIntervals(merged, budgets.get(kind)))
    }
  }

  // Sort before assigning span_id so identical input yields byte-identical traces.
  coalesced.sort((a, b) => a.offset - b.offset || a.duration - b.duration || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
  const publicSpans = coalesced.map((span, i) => ({
    span_id: (i + 1).toString(16).padStart(32, '0'),
    kind: span.kind,
    offset_ms: span.offset,
    duration_ms: span.duration,
  }))
  if (publicSpans.length === 0) return null

  let inputTokens = 0
  let outputTokens = 0
  let cacheReadTokens = 0
  let cacheWriteTokens = 0
  let reasoningTokens = 0
  let turnCount = 0
  for (const record of assistantRecords) {
    if (!record.usage || typeof record.usage !== 'object') continue
    turnCount += 1
    const input = tokenNumber(record.usage.inputTokens)
    const cacheRead = tokenNumber(record.usage.cacheReadTokens)
    const cacheWrite = tokenNumber(record.usage.cacheWriteTokens)
    inputTokens += isExclusivePromptProvider(record.provider) ? input : input + cacheRead + cacheWrite
    outputTokens += tokenNumber(record.usage.outputTokens)
    cacheReadTokens += cacheRead
    cacheWriteTokens += cacheWrite
    reasoningTokens += tokenNumber(record.usage.reasoningTokens)
  }

  const distinct = (list) => [...new Set(list.filter(value => typeof value === 'string' && value))]
  const providers = distinct(assistantRecords.map(record => typeof record.provider === 'string' ? record.provider.trim().toLowerCase() : null))
  const models = distinct(assistantRecords.map(record => typeof record.model === 'string' ? record.model.trim() : null))
  const efforts = distinct(assistantRecords.map(record => record.effort && record.effort.toLowerCase()))
    .filter(value => EFFORTS.has(value))
  const trace = {
    trace_id: guardTraceId(meta.sessionId, turn),
    day: new Date(turnStart).toISOString().slice(0, 10),
    workflow_class: guardWorkflowClass(meta),
    outcome,
    spans: publicSpans,
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
    reasoning_tokens: reasoningTokens,
    turn_count: turnCount,
    tool_call_count: toolCalls.length,
    harness: 'deepseek-harness',
    surface: SURFACES.has(meta.surface) ? meta.surface : 'other',
  }
  if (providers.length === 1 && validGuardProvider(providers[0])) trace.provider = providers[0]
  if (models.length === 1 && validGuardModelId(models[0])) trace.model_id = models[0]
  if (efforts.length === 1) trace.effort = efforts[0]
  if (typeof meta.clientVersion === 'string' && normalizeDshClientVersion(meta.clientVersion)) {
    trace.client_version = normalizeDshClientVersion(meta.clientVersion)
  }
  if (!isValidGuardTrace(trace)) return null
  if (guardTraceBytes(trace) > GUARD_LIMITS.maxTraceBytes) return null
  return trace
}

export function guardTraceBytes(trace) {
  return Buffer.byteLength(JSON.stringify(trace), 'utf8')
}

export function isValidGuardTrace(trace) {
  if (!isPlainObject(trace)) return false
  if (!/^[0-9a-f]{32}$/.test(String(trace.trace_id))) return false
  if (typeof trace.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(trace.day)) return false
  if (!WORKFLOW_CLASSES.has(trace.workflow_class) || !OUTCOMES.has(trace.outcome)) return false
  if (!Array.isArray(trace.spans) || trace.spans.length === 0 || trace.spans.length > GUARD_LIMITS.maxSpans) return false
  const seen = new Set()
  for (const span of trace.spans) {
    if (!isPlainObject(span) || !/^[0-9a-f]{32}$/.test(String(span.span_id)) || seen.has(span.span_id)) return false
    seen.add(span.span_id)
    if (!['model_call', ...TOOL_WORK_KINDS].includes(span.kind)) return false
    if (!Number.isSafeInteger(span.offset_ms) || span.offset_ms < 0) return false
    if (!Number.isSafeInteger(span.duration_ms) || span.duration_ms <= 0) return false
    if (span.offset_ms + span.duration_ms > 24 * 60 * 60 * 1000) return false
    if (span.parent_span_id !== undefined) return false
  }
  for (const key of ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens']) {
    if (!Number.isSafeInteger(trace[key]) || trace[key] < 0 || trace[key] > 1_000_000_000) return false
  }
  for (const key of ['turn_count', 'tool_call_count']) {
    if (!Number.isSafeInteger(trace[key]) || trace[key] < 0 || trace[key] > 1_000_000) return false
  }
  if (trace.harness !== 'deepseek-harness') return false
  if (!SURFACES.has(trace.surface)) return false
  if (trace.provider !== undefined && !validGuardProvider(trace.provider)) return false
  if (trace.model_id !== undefined && !validGuardModelId(trace.model_id)) return false
  if (trace.effort !== undefined && !EFFORTS.has(trace.effort)) return false
  if (trace.client_version !== undefined && !normalizeDshClientVersion(trace.client_version)) return false
  return true
}

export function normalizeDshClientVersion(value) {
  if (typeof value !== 'string') return null
  const s = value.trim().replace(/^v/i, '')
  if (s.length > 32) return null
  if (!/^[0-9]+\.[0-9]+\.[0-9]+(?:-(?:alpha|beta|rc)\.[0-9]+)?$/.test(s)) return null
  return s
}

/** The DSH runtime version (not the plugin's). Read-only, best-effort. */
export function detectDshRuntimeVersion(env = process.env) {
  const candidates = [env.DSH_CLIENT_VERSION, env.DSH_VERSION, env.DSH_RUNTIME_VERSION]
  const files = []
  if (env.DSH_INSTALL_DIR) files.push(path.join(env.DSH_INSTALL_DIR, 'package.json'))
  if (env.DSH_PROFILE_DIR) {
    files.push(path.join(env.DSH_PROFILE_DIR, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'))
  }
  for (const file of files) {
    try {
      const manifest = JSON.parse(readFileSync(file, 'utf8'))
      if (manifest && typeof manifest.version === 'string') candidates.push(manifest.version)
    } catch { /* optional source */ }
  }
  for (const candidate of candidates) {
    const normalized = normalizeDshClientVersion(candidate)
    if (normalized) return normalized
  }
  return null
}

export function detectGuardSurface(env = process.env, runtime = {}) {
  const profiles = [env.DSH_PROFILE, runtime.profileName]
  for (const candidate of profiles) {
    const profile = typeof candidate === 'string' ? candidate.toLowerCase() : ''
    if (['tui', 'desktop', 'cli', 'mobile'].includes(profile)) return profile
  }
  // DSH Desktop launches its host inside Electron without exporting
  // DSH_PROFILE. The launcher's profile context and Electron runtime are both
  // local facts, not the model's choices, so use them only as surface hints.
  if (runtime.electron === true) return 'desktop'
  if (typeof runtime.execPath === 'string' && /deepseek harness/i.test(runtime.execPath)) return 'desktop'
  return 'other'
}

/** Validate and project GET /v1/guard/status. Returns null on an unexpected wire shape. */
export function normalizeGuardStatus(raw, tenantId) {
  if (!isPlainObject(raw) || !STATUSES.has(raw.status)) return null
  const out = {
    status: raw.status,
    tenantId,
    namespaceEpoch: Number.isSafeInteger(raw.namespace_epoch) && raw.namespace_epoch >= 1 ? raw.namespace_epoch : null,
    prompt: null,
  }
  if (raw.status !== 'consent_required') return out
  const p = raw.prompt
  if (!isPlainObject(p)) return null
  if (typeof p.tenant !== 'string' || p.tenant !== tenantId) return null
  if (typeof p.org_display_name !== 'string') return null
  if (!Number.isSafeInteger(p.collection_rev) || p.collection_rev < 1) return null
  if (!Number.isSafeInteger(p.revocation_gen) || p.revocation_gen < 0) return null
  if (!Array.isArray(p.scopes) || p.scopes.length === 0 || !p.scopes.every(s => typeof s === 'string' && s)) return null
  const added = Array.isArray(p.added_scopes) ? p.added_scopes.filter(s => typeof s === 'string' && s) : []
  if (!added.every(s => p.scopes.includes(s))) return null
  if (typeof p.rendered_terms_digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(p.rendered_terms_digest)) return null
  if (typeof p.reason !== 'string' || !p.reason) return null
  out.prompt = {
    tenant: p.tenant,
    orgDisplayName: p.org_display_name,
    collectionRev: p.collection_rev,
    revocationGen: p.revocation_gen,
    scopes: [...p.scopes],
    addedScopes: [...added],
    renderedTermsDigest: p.rendered_terms_digest,
    reason: PROMPT_REASONS.has(p.reason) ? p.reason : 'unknown',
  }
  return out
}

/** Validate the current consent binding (GET /v1/guard/binding). */
export function normalizeGuardBinding(raw) {
  if (!isPlainObject(raw)) return null
  if (typeof raw.tenant !== 'string' || !raw.tenant) return null
  if (!Number.isSafeInteger(raw.collection_rev) || raw.collection_rev < 1) return null
  if (!Number.isSafeInteger(raw.revocation_gen) || raw.revocation_gen < 0) return null
  if (!Array.isArray(raw.scopes) || !raw.scopes.every(s => typeof s === 'string' && s)) return null
  return {
    tenantId: raw.tenant,
    collectionRev: raw.collection_rev,
    revocationGen: raw.revocation_gen,
    scopes: [...raw.scopes],
  }
}

export const GUARD_STOP_CODES = new Set([
  'guard_revocation_stale', 'guard_consent_not_live', 'guard_binding_stale', 'guard_scope_not_consented',
  'guard_device_revoked', 'guard_device_unknown',
  // Terminal refusals that mean the organization/member/machine cannot write
  // Guard data under the recorded consent. Retrying the same signed batch can
  // never succeed; stop and clear instead.
  'guard_org_not_on', 'guard_not_entitled', 'guard_membership_inactive', 'not_a_member',
  'guard_invalid_request', 'guard_replay',
])

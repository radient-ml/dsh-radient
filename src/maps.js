/**
 * Bearer-authenticated REST and MCP Streamable HTTP clients for the 7 Radient Maps
 * tools. Re-exports the shared constants, descriptors, projection and error
 * helpers from `./maps-core.js` so callers can import everything from `./maps.js`.
 */
export { MAPS_MCP_URL } from './constants.js'
import { API_ORIGIN, MCP_URL } from './constants.js'
import { SafeError, isAbortLike, isPlainObject } from './util.js'
import {
  MAPS_REST_PATHS, MAPS_TIMEOUTS_MS, MAPS_VOICE_HINT, MAPS_ATTRIBUTION,
  MapsError, isMapsToolName, projectMapsModelResult, mapsErrorFromStatus, mapsErrorStatusForCode, keylessGoogleMapsUrl,
} from './maps-core.js'

export * from './maps-core.js'

// --- request plumbing (bearer header only, bounded body, per-op deadline) ----

const MAX_MAPS_BODY_BYTES = 32 * 1024
export const MAX_REST_JSON_BYTES = 2 * 1024 * 1024
export const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024
export const MAX_STATICMAP_PNG_BYTES = 8 * 1024 * 1024
export const MAX_MCP_TEXT_BYTES = 64 * 1024
const MAX_MCP_IMAGES_COUNT = 4
const MAX_MCP_TOTAL_IMAGE_BYTES = 16 * 1024 * 1024
const MAX_TIMEOUT_MS = 120000
const MIN_TIMEOUT_MS = 100
const PNG_SIGNATURE = Object.freeze([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const STRICT_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/

async function resolveBearerToken(options) {
  const { bearerToken, getBearerToken } = options
  if (typeof bearerToken === 'string' && bearerToken.trim()) return bearerToken.trim()
  if (typeof getBearerToken === 'function') {
    let token
    try { token = await getBearerToken() } catch (error) {
      if (error instanceof SafeError) throw error
      throw new MapsError(401, 'unauthenticated', 'Sign in to Radient to use Google Maps.', { retryable: false })
    }
    if (typeof token === 'string' && token.trim()) return token.trim()
  }
  throw new MapsError(401, 'unauthenticated', 'Sign in to Radient or provide an API credential for Maps.', { retryable: false })
}

function prepareCall(name, params, options, timeoutKind) {
  if (!isMapsToolName(name)) {
    throw new MapsError(400, 'invalid_input', 'Unknown Radient Maps tool.', { retryable: false })
  }
  if (params !== undefined && !isPlainObject(params)) {
    throw new MapsError(400, 'invalid_input', 'Google Maps parameters must be a JSON object.', { retryable: false })
  }
  const cleanParams = params ?? {}
  let bodyText
  try { bodyText = JSON.stringify(cleanParams) } catch {
    throw new MapsError(400, 'invalid_input', 'Google Maps parameters must be JSON-serializable.', { retryable: false })
  }
  if (Buffer.byteLength(bodyText, 'utf8') > MAX_MAPS_BODY_BYTES) {
    throw new MapsError(400, 'invalid_input', 'Google Maps request is too large (32 KiB maximum).', { retryable: false })
  }
  const fallbackMs = timeoutKind === 'mcp' ? (MAPS_TIMEOUTS_MS[name] || 15000) + 5000 : (MAPS_TIMEOUTS_MS[name] || 15000)
  // Non-number/NaN/Infinity values fall back to the per-op deadline; finite
  // numbers are clamped to [100 ms, 120 s] so AbortSignal.timeout never sees an
  // out-of-range value that would throw an uncaught native RangeError.
  const timeoutMs = boundedTimeoutMs(options.timeoutMs, fallbackMs)
  let timeoutSignal
  try { timeoutSignal = AbortSignal.timeout(timeoutMs) } catch { timeoutSignal = AbortSignal.timeout(fallbackMs) }
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
  return { cleanParams, bodyText, signal, timeoutMs }
}

function boundedTimeoutMs(raw, fallbackMs) {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallbackMs
  return Math.min(Math.max(Math.floor(raw), MIN_TIMEOUT_MS), MAX_TIMEOUT_MS)
}

function isLoopbackHostname(hostname) {
  const h = String(hostname || '').toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]'
}

function ensureCleanHttpUrl(rawUrl, { forbidQuery = true } = {}) {
  let url
  try { url = new URL(rawUrl) } catch {
    throw new MapsError(400, 'invalid_input', 'Invalid Radient Maps endpoint URL.', { retryable: false })
  }
  if (url.username || url.password || url.hash) {
    throw new MapsError(400, 'invalid_input', 'Invalid Radient Maps endpoint URL.', { retryable: false })
  }
  // Bearer tokens must never cross cleartext networks: require https except for
  // literal loopback hosts used by local tests and dev servers.
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopbackHostname(url.hostname))) {
    throw new MapsError(400, 'invalid_input', 'Maps endpoint URLs must use https; cleartext http is allowed only on localhost loopback.', { retryable: false })
  }
  // Refuse ?key=, ?api_key= or ?access_token= in endpoint URLs outright: credentials belong in headers only.
  if (forbidQuery && url.search !== '') {
    throw new MapsError(400, 'invalid_input', 'Maps endpoint URL must not carry query parameters such as key.', { retryable: false })
  }
  return url.toString()
}

async function fetchMaps(fetchImpl, url, init) {
  try {
    return await fetchImpl(url, init)
  } catch (error) {
    if (error instanceof MapsError) throw error
    if (isAbortLike(error) || error?.cause?.name === 'TimeoutError' || error?.cause?.code === 'UND_ERR_CONNECT_TIMEOUT') {
      throw new MapsError(504, 'upstream_timeout', 'Google Maps did not respond in time. Try again.', { retryable: true })
    }
    throw new MapsError(502, 'network_error', 'Could not reach Radient Maps. Check your connection and try again.', { retryable: true })
  }
}

/**
 * Stream a response body with a hard byte cap. Checks `Content-Length` first and
 * cancels the reader as soon as the running byte count exceeds `maxBytes`, so a
 * chunked upstream cannot buffer hundreds of MB in the host process.
 */
export async function readBodyBytesBounded(response, maxBytes, signal) {
  const tooLarge = () => new MapsError(502, 'upstream_unavailable', 'Google Maps response exceeded the allowed size limit.', { retryable: false })
  const timedOut = () => new MapsError(504, 'upstream_timeout', 'Google Maps did not respond in time. Try again.', { retryable: true })
  const unreadable = () => new MapsError(502, 'upstream_unavailable', 'Google Maps response could not be read.', { retryable: true })
  if (signal?.aborted) throw timedOut()

  const declared = headerValue(response.headers, 'content-length')
  if (declared !== null && declared !== undefined && String(declared).trim() !== '') {
    const lengthNum = Number(declared)
    if (Number.isFinite(lengthNum) && lengthNum > maxBytes) {
      try { await response.body?.cancel?.() } catch { /* ignore */ }
      throw tooLarge()
    }
  }

  try {
    if (response.body && typeof response.body.getReader === 'function') {
      const reader = response.body.getReader()
      const chunks = []
      let total = 0
      try {
        for (;;) {
          if (signal?.aborted) throw timedOut()
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            total += value.byteLength
            if (total > maxBytes) {
              try { await reader.cancel() } catch { /* ignore */ }
              throw tooLarge()
            }
            chunks.push(Buffer.from(value))
          }
        }
      } finally {
        try { reader.releaseLock() } catch { /* ignore */ }
      }
      return new Uint8Array(Buffer.concat(chunks, total))
    }
    // Non-standard fetch stubs without a web ReadableStream still get a size check.
    const ab = await response.arrayBuffer()
    if (ab.byteLength > maxBytes) throw tooLarge()
    return new Uint8Array(ab)
  } catch (error) {
    if (error instanceof MapsError) throw error
    if (signal?.aborted || isAbortLike(error)) throw timedOut()
    throw unreadable()
  }
}

async function readBodyJson(response, signal, maxBytes = MAX_REST_JSON_BYTES) {
  const bytes = await readBodyBytesBounded(response, maxBytes, signal)
  const text = Buffer.from(bytes).toString('utf8')
  if (!text) return { text, json: null }
  try { return { text, json: JSON.parse(text) } } catch { return { text, json: null } }
}

function hasPngSignature(bytes) {
  if (!bytes || bytes.byteLength < PNG_SIGNATURE.length) return false
  for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false
  }
  return true
}

function headerValue(headers, name) {
  return headers && typeof headers.get === 'function' ? headers.get(name) : null
}

/**
 * Static Maps REST returns raw `image/png` bytes with `X-Radient-*` billing headers.
 * Model-facing JSON (`note`, `cost`, `structuredContent`, `image_instruction`)
 * carries compact metadata only. The paid PNG image blocks are attached on
 * non-enumerable `result.images` (`[{ type: 'image', data, mimeType: 'image/png' }]`,
 * identical shape to `callMapsMcpTool().images`) so programmatic/UI callers can
 * render them directly with zero extra paid calls, while `JSON.stringify(result)`
 * never leaks PNG bytes into model text or logs.
 */
function projectStaticMapPngResult(headers, buf, params) {
  const rawCost = headerValue(headers, 'x-radient-cost-usd')
  const trimmedCost = typeof rawCost === 'string' ? rawCost.trim() : ''
  const costNum = trimmedCost && trimmedCost.length <= 20 && /^\d+(\.\d+)?$/.test(trimmedCost) ? Number(trimmedCost) : NaN
  const hasBilledCost = Number.isFinite(costNum) && costNum > 0

  const rawSku = headerValue(headers, 'x-radient-sku')
  const rawPriceVersion = headerValue(headers, 'x-radient-price-version')
  const rawUsageId = headerValue(headers, 'x-radient-usage-record-id')
  const skuId = typeof rawSku === 'string' && /^[A-Z0-9-]{1,40}$/.test(rawSku) ? rawSku : undefined
  const priceVersion = typeof rawPriceVersion === 'string' && /^[A-Za-z0-9@._-]{1,64}$/.test(rawPriceVersion) ? rawPriceVersion : undefined
  const usageRecordId = typeof rawUsageId === 'string' && /^[0-9a-fA-F-]{1,64}$/.test(rawUsageId) ? rawUsageId : undefined

  const cost = hasBilledCost
    ? {
        amount_usd: costNum,
        currency: 'USD',
        basis: 'billed',
        ...(priceVersion ? { price_version: priceVersion } : {}),
        ...(usageRecordId ? { usage_record_id: usageRecordId } : {}),
      }
    : {
        amount_usd: params?.route ? 0.007 : 0.002,
        currency: 'USD',
        basis: 'estimated',
        ...(priceVersion ? { price_version: priceVersion } : {}),
      }
  const mapsUrl = keylessGoogleMapsUrl(params)
  const images = Object.freeze([Object.freeze({
    type: 'image',
    data: Buffer.from(buf).toString('base64'),
    mimeType: 'image/png',
  })])
  const structuredContent = {
    bytes: buf.byteLength,
    mime_type: 'image/png',
    ...(skuId ? { sku_id: skuId } : {}),
    cost,
    ...(mapsUrl ? { maps_url: mapsUrl } : {}),
    attribution: { text: MAPS_ATTRIBUTION.text, uri: MAPS_ATTRIBUTION.uri },
    tts_safe: false,
    voice_hint: MAPS_VOICE_HINT,
  }
  const result = {
    note: 'Map snapshot generated; display the returned images attachment on screen with Google Maps attribution.',
    mime_type: 'image/png',
    bytes: buf.byteLength,
    ...(skuId ? { sku_id: skuId } : {}),
    cost,
    ...(mapsUrl ? { maps_url: mapsUrl } : {}),
    attribution: { text: MAPS_ATTRIBUTION.text, uri: MAPS_ATTRIBUTION.uri },
    tts_safe: false,
    voice_hint: MAPS_VOICE_HINT,
    structuredContent,
    image_instruction: 'Display the returned images attachment (result.images native PNG image blocks) on screen with Google Maps attribution. The paid PNG bytes are already attached there, so rendering them needs zero additional calls; JSON text omits image bytes so summaries stay compact.',
  }
  Object.defineProperty(result, 'images', {
    value: images, enumerable: false, writable: false, configurable: true,
  })
  return result
}

/**
 * Call one of the 7 wrapper REST endpoints (`POST ${apiOrigin}/v1/maps/...`).
 * `bearerToken` / `getBearerToken` must yield a credential admitted by
 * `mapsCredentialGate` (`rad-` API key or non-OAuth-channel personal JWT) — the
 * DSH account login token itself is ChannelOAuth and will correctly receive a
 * clean scope error from upstream.
 */
export async function callMapsRestTool(name, params, options = {}) {
  const { cleanParams, bodyText, signal } = prepareCall(name, params, options, 'rest')
  const token = await resolveBearerToken(options)
  // Validate the origin before concatenating paths so cleartext non-loopback or
  // query/userinfo-bearing origins fail closed pre-network.
  const apiOrigin = ensureCleanHttpUrl(String(options.apiOrigin || API_ORIGIN).replace(/\/+$/, '')).replace(/\/+$/, '')
  const url = ensureCleanHttpUrl(`${apiOrigin}${MAPS_REST_PATHS[name]}`)
  const fetchImpl = options.fetchImpl || globalThis.fetch

  const response = await fetchMaps(fetchImpl, url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Accept: name === 'maps_static_map' ? 'image/png, application/json' : 'application/json',
    },
    body: bodyText,
    signal,
    redirect: 'error',
  })

  if (!response.ok) {
    let json = null
    try { ({ json } = await readBodyJson(response, signal)) } catch { json = null }
    throw mapsErrorFromStatus(response.status, json, response.headers)
  }

  const contentType = String(headerValue(response.headers, 'content-type') || '').toLowerCase()
  const mimeEssence = contentType.split(';', 1)[0].trim()
  if (name === 'maps_static_map' && mimeEssence !== 'application/json') {
    if (mimeEssence !== 'image/png') {
      throw new MapsError(502, 'upstream_unavailable', 'Google Maps returned an invalid static map response.', { retryable: false })
    }
    const buf = await readBodyBytesBounded(response, MAX_STATICMAP_PNG_BYTES, signal)
    if (!hasPngSignature(buf) || buf.byteLength < 8) {
      throw new MapsError(502, 'upstream_unavailable', 'Google Maps returned an invalid static map response.', { retryable: false })
    }
    return projectStaticMapPngResult(response.headers, buf, cleanParams)
  }

  const { json } = await readBodyJson(response, signal)
  if (!isPlainObject(json)) {
    throw new MapsError(502, 'upstream_unavailable', 'Google Maps returned an unreadable response.', { retryable: true })
  }
  return projectMapsModelResult(name, isPlainObject(json.result) && json.msg !== undefined ? json.result : json)
}

// --- MCP Streamable HTTP `tools/call` (native ImageContent pass-through) ----

const IMAGE_PLACEHOLDER = '[Map image generated: display on screen with Google Maps attribution; image bytes omitted from text.]'

function stripBidiAndControls(text) {
  return String(text || '')
    .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
}

/**
 * Admit only strict `image/png` base64 blocks whose decoded bytes are canonical
 * base64 within the size cap and start with the 8-byte PNG signature. Never admit
 * `text/html`, `image/svg+xml`, `image/pngfoo` or unverified bytes into `images`.
 */
export function admitMapsPngImages(result) {
  const blocks = Array.isArray(result?.content) ? result.content : []
  const images = []
  let totalBytes = 0
  const maxBase64Len = Math.ceil(MAX_STATICMAP_PNG_BYTES / 3) * 4
  for (const block of blocks) {
    if (images.length >= MAX_MCP_IMAGES_COUNT) break
    if (!isPlainObject(block) || block.type !== 'image' || typeof block.data !== 'string' || typeof block.mimeType !== 'string') continue
    const essence = block.mimeType.split(';', 1)[0].trim().toLowerCase()
    if (essence !== 'image/png') continue
    const data = block.data
    if (!data || data.length % 4 !== 0 || data.length > maxBase64Len || !STRICT_BASE64_RE.test(data)) continue
    const decoded = Buffer.from(data, 'base64')
    if (decoded.byteLength < 8 || decoded.byteLength > MAX_STATICMAP_PNG_BYTES) continue
    if (decoded.toString('base64') !== data || !hasPngSignature(decoded)) continue
    if (totalBytes + decoded.byteLength > MAX_MCP_TOTAL_IMAGE_BYTES) continue
    totalBytes += decoded.byteLength
    images.push({ type: 'image', data: decoded.toString('base64'), mimeType: 'image/png' })
  }
  return images
}

/** Shrink the longest string fields deterministically so JSON output stays <= maxBytes. */
function capTextJsonBytes(obj, maxBytes) {
  let serialized = JSON.stringify(obj)
  while (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    let longestKey = null
    let longestLen = 0
    for (const [k, v] of Object.entries(obj)) {
      if (typeof v === 'string' && v.length > longestLen && v.length > 64) {
        longestKey = k
        longestLen = v.length
      }
    }
    if (longestKey === null) {
      // Drop non-essential non-string fields before touching safety fields.
      const dropKey = Object.keys(obj).find(k => !['tts_safe', 'voice_hint', 'attribution', 'text_truncated'].includes(k))
      if (!dropKey) break
      delete obj[dropKey]
    } else {
      obj[longestKey] = `${obj[longestKey].slice(0, Math.max(32, Math.floor(longestLen * 0.6)))}…`
    }
    obj.text_truncated = true
    serialized = JSON.stringify(obj)
  }
  return serialized
}

function buildMcpModelOutput(name, result, images) {
  const blocks = Array.isArray(result?.content) ? result.content : []
  const textParts = []
  for (const block of blocks) {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') textParts.push(block.text)
  }
  const joinedText = textParts.join('\n')

  let structuredContent = isPlainObject(result.structuredContent) ? projectMapsModelResult(name, result.structuredContent) : null
  let textParsedAsJson = false
  if (!structuredContent && joinedText) {
    try {
      const parsed = JSON.parse(joinedText)
      if (isPlainObject(parsed)) {
        structuredContent = projectMapsModelResult(name, parsed)
        textParsedAsJson = true
      }
    } catch { /* non-JSON text blocks go into bounded results_text */ }
  } else if (structuredContent && joinedText) {
    try { textParsedAsJson = isPlainObject(JSON.parse(joinedText)) } catch { textParsedAsJson = false }
  }

  // Build text from projected/sanitized fields only. Never return upstream
  // block.text verbatim (which could forge tts_safe:true or embed huge blobs),
  // and always emit valid JSON parseable by JSON.parse(res.text).
  const envelope = structuredContent ? { ...structuredContent } : {}
  delete envelope.data
  if (joinedText && !textParsedAsJson) {
    const safeText = stripBidiAndControls(joinedText)
    envelope.results_text = safeText.length > MAX_MCP_TEXT_BYTES
      ? `${safeText.slice(0, MAX_MCP_TEXT_BYTES)}…`
      : safeText
  }
  envelope.tts_safe = false
  envelope.voice_hint = MAPS_VOICE_HINT
  if (images.length > 0) {
    envelope.images_count = images.length
    envelope.image_note = IMAGE_PLACEHOLDER
  } else if (blocks.some(b => isPlainObject(b) && b.type === 'image')) {
    envelope.image_note = 'Upstream image content was omitted because it was not a valid PNG image.'
  }
  if (typeof name === 'string' && name) envelope.tool = name

  const text = capTextJsonBytes(envelope, MAX_MCP_TEXT_BYTES)
  return { text, structuredContent, images }
}

/**
 * Project MCP `CallToolResult.content` into model-facing JSON text without ever
 * emitting image base64 bytes. Native verified PNG `{type:'image', data, mimeType}`
 * blocks are returned separately on `images` for UI/programmatic rendering.
 */
export function mcpResultModelText(result, toolName) {
  return buildMcpModelOutput(toolName || undefined, isPlainObject(result) ? result : {}, admitMapsPngImages(result)).text
}

function parseSseMessages(text) {
  const out = []
  for (const frame of String(text || '').split(/\r?\n\r?\n/)) {
    const dataLines = frame.split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).replace(/^ /, ''))
    if (dataLines.length === 0) continue
    try { out.push(JSON.parse(dataLines.join('\n'))) } catch { /* ignore non-JSON SSE frames */ }
  }
  return out
}

function throwMcpToolError(result, headers) {
  const candidates = []
  if (isPlainObject(result?.structuredContent)) candidates.push(result.structuredContent)
  const blocks = Array.isArray(result?.content) ? result.content : []
  for (const block of blocks) {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string' && block.text.length <= MAX_MCP_TEXT_BYTES * 4) {
      try { candidates.push(JSON.parse(block.text)) } catch { /* non-JSON text block */ }
    }
  }
  let payload = {}
  for (const item of candidates) {
    if (!isPlainObject(item)) continue
    if (isPlainObject(item.error) || typeof item.code === 'string') { payload = item; break }
    if (Object.keys(payload).length === 0) payload = item
  }
  const errObj = isPlainObject(payload.error) ? payload.error : payload
  const code = typeof errObj.code === 'string' ? errObj.code : undefined
  const knownStatus = mapsErrorStatusForCode(code)
  const explicitStatus = [payload.status, errObj.status].find(s => Number.isInteger(s) && s >= 400 && s <= 599)
  const status = knownStatus ?? explicitStatus ?? 502
  throw mapsErrorFromStatus(status, isPlainObject(payload.error) ? payload : { error: errObj }, headers)
}

/**
 * Call a `maps_*` tool over MCP Streamable HTTP (`POST` JSON-RPC `tools/call`):
 *  - `mcpUrl` `${API_ORIGIN}/mcp` with an OAuth token carrying `maps:read`, or
 *  - `mcpUrl` `MAPS_MCP_URL` (`/v1/mcp/maps`) with a static `rad-` API key bearer.
 * Never uses `?key=` (URLs with query strings are refused). Returns model-safe
 * `text` (no image base64), compact `structuredContent`, and native `images`
 * (`ImageContent`) for callers whose UI renders image blocks directly.
 */
export async function callMapsMcpTool(name, params, options = {}) {
  // MCP wrappers include network connect + upstream call; default to per-op deadline + 5s transport margin,
  // with options.timeoutMs clamped by prepareCall (never raw Infinity/NaN/1e16).
  const { cleanParams, signal } = prepareCall(name, params, options, 'mcp')
  const token = await resolveBearerToken(options)
  const mcpUrl = ensureCleanHttpUrl(String(options.mcpUrl || MCP_URL))
  const fetchImpl = options.fetchImpl || globalThis.fetch
  const rpcId = `maps-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    'MCP-Protocol-Version': '2025-03-26',
  }
  if (typeof options.sessionId === 'string' && options.sessionId) headers['mcp-session-id'] = options.sessionId

  const response = await fetchMaps(fetchImpl, mcpUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: { name, arguments: cleanParams } }),
    signal,
    redirect: 'error',
  })

  const contentType = String(headerValue(response.headers, 'content-type') || '').toLowerCase()
  const isSse = contentType.split(';', 1)[0].trim() === 'text/event-stream'
  let rawBody = ''
  try {
    const bytes = await readBodyBytesBounded(response, MAX_MCP_BODY_BYTES, signal)
    rawBody = Buffer.from(bytes).toString('utf8')
  } catch (error) {
    // Non-2xx HTTP statuses are authoritative even if their error body is unreadable.
    if (response.ok || (error instanceof MapsError && error.code === 'upstream_timeout')) throw error
  }

  let rpc = null
  if (isSse) {
    // Match ONLY frames whose JSON-RPC id equals this request's rpcId. A wrong-id
    // frame belongs to another request on the connection and must never be used.
    rpc = parseSseMessages(rawBody).find(msg => isPlainObject(msg) && msg.id === rpcId) ?? null
  } else {
    try {
      const parsed = JSON.parse(rawBody)
      rpc = isPlainObject(parsed) ? parsed : null
    } catch { rpc = null }
  }

  const sessionHeader = headerValue(response.headers, 'mcp-session-id')
  const sessionExtra = sessionHeader ? { sessionId: sessionHeader } : {}

  if (!response.ok) {
    // Prefer JSON-RPC error `data` or REST error body so `insufficient_scope` maps cleanly.
    const bodyForError = isPlainObject(rpc?.error) ? { error: rpc.error } : rpc
    throw mapsErrorFromStatus(response.status, bodyForError, response.headers)
  }
  if (!rpc || rpc.jsonrpc !== '2.0' || rpc.id !== rpcId) {
    throw new MapsError(502, 'upstream_unavailable', 'Google Maps MCP returned an invalid response.', { retryable: false })
  }
  if (rpc.error !== undefined && rpc.error !== null) {
    if (!isPlainObject(rpc.error)) {
      throw new MapsError(502, 'upstream_unavailable', 'Google Maps MCP returned an invalid response.', { retryable: false })
    }
    const data = isPlainObject(rpc.error.data) ? rpc.error.data : {}
    const code = typeof data.code === 'string' ? data.code : undefined
    const knownStatus = mapsErrorStatusForCode(code)
    const status = knownStatus ?? (Number.isInteger(data.status) && data.status >= 400 && data.status <= 599 ? data.status : 502)
    throw mapsErrorFromStatus(status, { error: { ...data, ...(code ? { code } : {}) } }, response.headers)
  }
  if (!isPlainObject(rpc.result)) {
    throw new MapsError(502, 'upstream_unavailable', 'Google Maps MCP returned an invalid response.', { retryable: false })
  }

  const result = rpc.result
  if (result.isError === true) throwMcpToolError(result, response.headers)

  const images = admitMapsPngImages(result)
  const { text, structuredContent } = buildMcpModelOutput(name, result, images)

  return {
    text,
    structuredContent,
    images,
    tts_safe: false,
    voice_hint: MAPS_VOICE_HINT,
    ...sessionExtra,
  }
}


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
  MapsError, isMapsToolName, projectMapsModelResult, mapsErrorFromStatus, SCOPE_ERROR_CODES, keylessGoogleMapsUrl,
} from './maps-core.js'

export * from './maps-core.js'

// --- request plumbing (bearer header only, bounded body, per-op deadline) ----

const MAX_MAPS_BODY_BYTES = 32 * 1024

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
  const fallbackMs = timeoutKind === 'mcp' ? 60000 : MAPS_TIMEOUTS_MS[name]
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : fallbackMs
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
  return { cleanParams, bodyText, signal }
}

function ensureCleanHttpUrl(rawUrl, { forbidQuery = true } = {}) {
  let url
  try { url = new URL(rawUrl) } catch {
    throw new MapsError(400, 'invalid_input', 'Invalid Radient Maps endpoint URL.', { retryable: false })
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password || url.hash) {
    throw new MapsError(400, 'invalid_input', 'Invalid Radient Maps endpoint URL.', { retryable: false })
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
    if (isAbortLike(error) || error?.cause?.name === 'TimeoutError') {
      throw new MapsError(504, 'upstream_timeout', 'Google Maps did not respond in time. Try again.', { retryable: true })
    }
    throw new MapsError(502, 'network_error', 'Could not reach Radient Maps. Check your connection and try again.', { retryable: true })
  }
}

async function readBodyJson(response) {
  let text = ''
  try { text = await response.text() } catch { text = '' }
  if (!text) return { text, json: null }
  try { return { text, json: JSON.parse(text) } } catch { return { text, json: null } }
}

function headerValue(headers, name) {
  return headers && typeof headers.get === 'function' ? headers.get(name) : null
}

/**
 * Static Maps REST returns raw `image/png` bytes with `X-Radient-*` billing headers.
 * Never place base64 PNG bytes into LLM text: return compact metadata, the exact
 * billed USD from `X-Radient-Cost-Usd` (includes any route overlay), and a keyless
 * Google Maps link from caller-supplied coordinates only.
 */
function projectStaticMapPngResult(headers, byteLength, params) {
  const costRaw = Number(headerValue(headers, 'x-radient-cost-usd'))
  const skuId = headerValue(headers, 'x-radient-sku')
  const priceVersion = headerValue(headers, 'x-radient-price-version')
  const usageRecordId = headerValue(headers, 'x-radient-usage-record-id')
  const cost = {
    amount_usd: Number.isFinite(costRaw) && costRaw >= 0 ? costRaw : (params.route ? 0.007 : 0.002),
    currency: 'USD',
    basis: 'billed',
    ...(priceVersion ? { price_version: priceVersion } : {}),
    ...(usageRecordId ? { usage_record_id: usageRecordId } : {}),
  }
  const mapsUrl = keylessGoogleMapsUrl(params)
  return {
    note: 'Map snapshot generated; view with your UI. Display the PNG on screen with Google Maps attribution.',
    mime_type: 'image/png',
    bytes: byteLength,
    ...(skuId ? { sku_id: skuId } : {}),
    cost,
    ...(mapsUrl ? { maps_url: mapsUrl } : {}),
    attribution: { text: MAPS_ATTRIBUTION.text, uri: MAPS_ATTRIBUTION.uri },
    tts_safe: false,
    voice_hint: MAPS_VOICE_HINT,
    image_instruction: 'Re-request maps_static_map with the same parameters to fetch the PNG image bytes for display.',
  }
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
  const apiOrigin = String(options.apiOrigin || API_ORIGIN).replace(/\/+$/, '')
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
    const { json } = await readBodyJson(response)
    throw mapsErrorFromStatus(response.status, json, response.headers)
  }

  const contentType = String(headerValue(response.headers, 'content-type') || '').toLowerCase()
  if (name === 'maps_static_map' && !contentType.includes('application/json')) {
    let buf
    try { buf = new Uint8Array(await response.arrayBuffer()) } catch {
      throw new MapsError(502, 'upstream_unavailable', 'Google Maps static map response could not be read.', { retryable: true })
    }
    if (!contentType.startsWith('image/png') || buf.byteLength === 0) {
      throw new MapsError(502, 'upstream_unavailable', 'Google Maps returned an invalid static map response.', { retryable: true })
    }
    return projectStaticMapPngResult(response.headers, buf.byteLength, cleanParams)
  }

  const { json } = await readBodyJson(response)
  if (!isPlainObject(json)) {
    throw new MapsError(502, 'upstream_unavailable', 'Google Maps returned an unreadable response.', { retryable: true })
  }
  return projectMapsModelResult(name, isPlainObject(json.result) && json.msg !== undefined ? json.result : json)
}

// --- MCP Streamable HTTP `tools/call` (native ImageContent pass-through) ----

const IMAGE_PLACEHOLDER = '[Map image generated — display on screen with Google Maps attribution; image bytes omitted from text.]'

/**
 * Project MCP `CallToolResult.content` into model-facing text without ever
 * emitting image base64 bytes. Native `{type:'image', data, mimeType}` blocks are
 * returned separately on `images` for UI/programmatic rendering.
 */
export function mcpResultModelText(result, toolName) {
  const blocks = Array.isArray(result?.content) ? result.content : []
  const parts = []
  for (const block of blocks) {
    if (!isPlainObject(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image') parts.push(IMAGE_PLACEHOLDER)
  }
  if (parts.length === 0) {
    return JSON.stringify({ tts_safe: false, voice_hint: MAPS_VOICE_HINT, tool: toolName || undefined })
  }
  return parts.join('\n')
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

function statusForToolErrorCode(code) {
  if (SCOPE_ERROR_CODES.has(code)) return 403
  if (code === 'insufficient_credit') return 402
  if (code === 'rate_limited') return 429
  if (code === 'invalid_input' || code === 'location_required') return 400
  if (code === 'maps_network_area_uncertain') return 422
  if (code === 'upstream_timeout') return 504
  if (code === 'maps_disabled' || code === 'maps_not_configured') return 503
  return 502
}

function throwMcpToolError(result, headers) {
  const candidates = []
  if (isPlainObject(result?.structuredContent)) candidates.push(result.structuredContent)
  const blocks = Array.isArray(result?.content) ? result.content : []
  for (const block of blocks) {
    if (isPlainObject(block) && block.type === 'text' && typeof block.text === 'string') {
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
  const explicitStatus = [payload.status, errObj.status].find(s => Number.isInteger(s) && s >= 400 && s <= 599)
  const status = explicitStatus ?? statusForToolErrorCode(code)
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
  // MCP wrappers include network connect + upstream call; default to per-op deadline + 5s transport margin.
  const mcpTimeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs : (MAPS_TIMEOUTS_MS[name] || 15000) + 5000
  const { cleanParams, signal } = prepareCall(name, params, { ...options, timeoutMs: mcpTimeoutMs }, 'mcp')
  const token = await resolveBearerToken(options)
  const mcpUrl = ensureCleanHttpUrl(options.mcpUrl || MCP_URL)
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
  let rpc = null
  if (contentType.includes('text/event-stream')) {
    let raw = ''
    try { raw = await response.text() } catch { raw = '' }
    const messages = parseSseMessages(raw)
    rpc = messages.find(msg => isPlainObject(msg) && msg.id === rpcId)
      ?? messages.filter(msg => isPlainObject(msg) && (msg.result !== undefined || msg.error !== undefined)).pop()
      ?? null
  } else {
    const { json } = await readBodyJson(response)
    rpc = isPlainObject(json) ? json : null
  }

  const sessionHeader = headerValue(response.headers, 'mcp-session-id')
  const sessionExtra = sessionHeader ? { sessionId: sessionHeader } : {}

  if (!response.ok) {
    // Prefer JSON-RPC error `data` or REST error body so `insufficient_scope` maps cleanly.
    const bodyForError = isPlainObject(rpc?.error) ? { error: rpc.error } : rpc
    throw mapsErrorFromStatus(response.status, bodyForError, response.headers)
  }
  if (!rpc) {
    throw new MapsError(502, 'upstream_unavailable', 'Google Maps MCP returned an unreadable response.', { retryable: true })
  }
  if (isPlainObject(rpc.error)) {
    const data = isPlainObject(rpc.error.data) ? rpc.error.data : {}
    const code = typeof data.code === 'string' ? data.code : undefined
    const status = Number.isInteger(data.status) && data.status >= 400 && data.status <= 599
      ? data.status : statusForToolErrorCode(code)
    throw mapsErrorFromStatus(status, { error: { ...data, ...(code ? { code } : {}) } }, response.headers)
  }

  const result = isPlainObject(rpc.result) ? rpc.result : {}
  if (result.isError === true) throwMcpToolError(result, response.headers)

  const images = Array.isArray(result.content)
    ? result.content
      .filter(block => isPlainObject(block) && block.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string')
      .map(block => ({ type: 'image', data: block.data, mimeType: block.mimeType }))
    : []

  let structuredContent = isPlainObject(result.structuredContent) ? projectMapsModelResult(name, result.structuredContent) : null
  if (!structuredContent) {
    const rawText = (Array.isArray(result.content) ? result.content : [])
      .filter(b => isPlainObject(b) && b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text).join('\n')
    try {
      const parsed = JSON.parse(rawText)
      if (isPlainObject(parsed)) structuredContent = projectMapsModelResult(name, parsed)
    } catch { /* text-only MCP result */ }
  }

  return {
    text: mcpResultModelText(result, name),
    structuredContent,
    images,
    ...sessionExtra,
  }
}


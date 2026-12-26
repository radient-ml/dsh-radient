/**
 * Radient Maps (Google Maps Platform) helpers for the opt-in `maps` tool group.
 *
 * Why this module is separate from account OAuth:
 *  - DSH holds two distinct OAuth grants. The account login token (`dsh-radient`,
 *    `openid profile email offline_access`) is a ChannelOAuth login JWT which
 *    agent-server `mapsCredentialGate` refuses on `/v1/maps/*` (403
 *    `maps_oauth_scope_required`); Hosted MCP tokens (`token_use = radient_mcp`)
 *    are refused on `/v1/maps/*` by `token_use` and accepted on `/mcp` only when
 *    their grant carries `maps:read`.
 *  - Primary agent-loop exposure is therefore the existing Hosted MCP `/mcp`
 *    registration in `host.js` with `maps:read` in `oauth.scope`: agent-server
 *    lists/calls exactly the 7 `maps_*` tools iff the grant has `maps:read` and
 *    re-consent is required when `maps` is toggled on.
 *  - The thin handlers here serve explicit bearer-token callers (`rad-` API keys
 *    or personal non-OAuth login tokens on REST; OAuth `maps:read` tokens on `/mcp`
 *    or `rad-` keys on `/v1/mcp/maps`). Tokens always travel in the `Authorization`
 *    header — never in URL query strings (`?key=` / `?api_key=` are refused).
 */
import { API_ORIGIN, MCP_URL } from './constants.js'
import { SafeError, isAbortLike, isPlainObject } from './util.js'
import { MAPS_PARAMETER_SCHEMAS } from './maps-schemas.js'

export const MAPS_GROUP_ID = 'maps'
export const MAPS_SCOPE = 'maps:read'
export const MAPS_PERMISSION_REQUIRED_MESSAGE = 'Enable Radient Maps permission in Radient sign-in'
export const MAPS_VOICE_HINT = 'Show visually with Google Maps attribution. Do not read place details or travel times aloud.'
export const MAPS_ATTRIBUTION = Object.freeze({ text: 'Google Maps', uri: 'https://maps.google.com/' })

/** Canonical P3/P5 walking-route beta warning (exact bytes — copy verbatim). */
export const WALK_BETA_WARNING = 'Walking routes are in beta and might sometimes be missing clear sidewalks or pedestrian paths.'

export const MAPS_TOOL_NAMES = Object.freeze([
  'maps_nearby',
  'maps_search',
  'maps_place_details',
  'maps_route_eta',
  'maps_route_matrix',
  'maps_geocode',
  'maps_static_map',
])

const MAPS_TOOL_NAME_SET = new Set(MAPS_TOOL_NAMES)

/** Exact-name membership only — never a broad `map*` prefix match. */
export function isMapsToolName(name) {
  return typeof name === 'string' && MAPS_TOOL_NAME_SET.has(name)
}

export const MAPS_REST_PATHS = Object.freeze({
  maps_nearby: '/v1/maps/places/nearby',
  maps_search: '/v1/maps/places/search',
  maps_place_details: '/v1/maps/places/details',
  maps_route_eta: '/v1/maps/routes/eta',
  maps_route_matrix: '/v1/maps/routes/matrix',
  maps_geocode: '/v1/maps/geocode',
  maps_static_map: '/v1/maps/staticmap',
})

/** Per-operation client deadlines: 15s places/geocode, 25s route/matrix, 30s staticmap. */
export const MAPS_TIMEOUTS_MS = Object.freeze({
  maps_nearby: 15000,
  maps_search: 15000,
  maps_place_details: 15000,
  maps_route_eta: 25000,
  maps_route_matrix: 25000,
  maps_geocode: 15000,
  maps_static_map: 30000,
})

const TTS_DESCRIPTION_RULE = 'tts_safe: false. Never read output aloud via TTS/speech tools; display on screen with Google Maps attribution.'

const DESCRIPTIONS = Object.freeze({
  maps_nearby: `Find places around coordinates (\`near\` {lat,lng} required; resolve names first with maps_geocode). Cost: $0.032/request basic (default) or $0.035 rich; optional include_travel_times adds Matrix cost up to limit×$0.005 ($0.010 DRIVE traffic), limit capped at 5. Options: radius_m (50..50000), limit (1..10), rank (POPULARITY or DISTANCE), included_types/excluded_types. No open_now filter. Preserve Google result order; never silently re-rank. ${TTS_DESCRIPTION_RULE}`,
  maps_search: `Search places by natural-language text_query (1..256 chars) with Google filters: near/radius_m circle bias or location_restriction, included_type, open_now, min_rating, price_levels, limit (1..10), rank (RELEVANCE or DISTANCE). Cost: $0.032/request basic (default, including open_now/rating/price filters) or $0.035 rich. Show results on screen with keyless links, attribution, and Google's exact returned rank order — never silently re-rank. ${TTS_DESCRIPTION_RULE}`,
  maps_place_details: `Fetch fresh details for one known place_id (never call speculatively for every ID). Cost per call: $0.005 detail='address' (address only, no place name), $0.017 'pro' (default, with name), or $0.020 'rich' (adds rating, review_count, price_level, open_now, phone, website). Optional language and region. Follow moved_place_id when returned. Display on screen with Google Maps attribution and keyless links. ${TTS_DESCRIPTION_RULE}`,
  maps_route_eta: `Compute route distance, duration and keyless directions link from origin to destination (each waypoint: lat+lng, place_id, or address). Cost per mode: $0.005 traffic=false or $0.010 DRIVE traffic=true; modes subset of DRIVE, WALK, BICYCLE, TRANSIT (max 4, default DRIVE). No TRANSIT with intermediate_waypoints. Show WALK warnings verbatim and Google Maps attribution on screen; preserve Google routes. ${TTS_DESCRIPTION_RULE}`,
  maps_route_matrix: `Compute a travel time/distance matrix between origins and destinations (each waypoint: lat+lng, place_id, or address). Hard cap origins×destinations <= 25 elements. Cost per element: $0.005 traffic=false (default) or $0.010 traffic=true on DRIVE. travel_mode DRIVE (default), WALK, BICYCLE or TRANSIT (traffic=true rejected on non-DRIVE). Index cells by (o,d); only ROUTE_EXISTS has m/s. Display on screen with Google Maps attribution. ${TTS_DESCRIPTION_RULE}`,
  maps_geocode: `Geocode an address/landmark (kind='address', requires address 3..256 chars) or reverse-geocode coordinates (kind='location', requires lat+lng). Cost: $0.005 per request (Geocoding Essentials). Prefer over maps_search to resolve a specific address to place_id/coordinates. Optional limit (1..5; reverse max 3), types (reverse filter, max 5, e.g. locality), language, region. Display on screen with Google Maps attribution; preserve Google order. ${TTS_DESCRIPTION_RULE}`,
  maps_static_map: `Render a Google Static Maps PNG snapshot (roadmap, scale=2). Cost: $0.002 per image, plus $0.005 Routes Essentials when route overlay (origin, destination, travel_mode) is requested. size: compact (720x360), card (960x520 default), wide (1280x600). Up to 8 markers or center+zoom (1..20). Never crop Google logo/copyright or use on a non-Google map. ${TTS_DESCRIPTION_RULE}`,
})

/** Tool descriptors with explicit `tts_safe: false` metadata for registries and prompts. */
export const MAPS_TOOL_DESCRIPTORS = Object.freeze(MAPS_TOOL_NAMES.map(name => Object.freeze({
  name,
  description: DESCRIPTIONS[name],
  parameters: MAPS_PARAMETER_SCHEMAS[name],
  tts_safe: false,
  voice_hint: MAPS_VOICE_HINT,
})))

export function mapsToolDescriptors() {
  return MAPS_TOOL_DESCRIPTORS.map(item => ({ ...item }))
}

// --- model-safe links, attribution and base64-free projection ----------------

const SECRET_QUERY_PARAMS = new Set(['key', 'api_key', 'apikey', 'access_token', 'token', 'auth', 'client_secret'])
const OMIT_BODY_KEYS = new Set(['base64', 'image_base64', 'png_base64', 'data_base64', 'imageBase64'])
const GOOGLE_LINK_KEYS = new Set(['maps_uri', 'maps_directions_url', 'google_maps_uri', 'maps_url'])
const WEB_LINK_KEYS = new Set(['website', 'uri', 'href'])

function isGoogleHost(hostname) {
  const host = String(hostname || '').toLowerCase()
  return host === 'google.com' || host.endsWith('.google.com') || host === 'maps.app.goo.gl'
}

/**
 * Allow only https: links (Google-owned hosts for Maps links) and strip any
 * credential query params (`key=`, `api_key=`, tokens). Returns undefined when
 * unsafe so callers omit the field rather than emit a dangerous link.
 */
export function sanitizeMapsLink(value, { googleOnly = true } = {}) {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096) return undefined
  let url
  try { url = new URL(value.trim()) } catch { return undefined }
  if (url.protocol !== 'https:' || url.username || url.password) return undefined
  if (googleOnly && !isGoogleHost(url.hostname)) return undefined
  for (const key of Array.from(url.searchParams.keys())) {
    if (SECRET_QUERY_PARAMS.has(key.toLowerCase())) url.searchParams.delete(key)
  }
  return url.toString()
}

/** Keyless live Google Maps link built only from explicit caller coordinates (never an API-key URL). */
export function keylessGoogleMapsUrl(params) {
  const p = isPlainObject(params) ? params : {}
  let point = null
  if (isPlainObject(p.center) && typeof p.center.lat === 'number' && typeof p.center.lng === 'number') {
    point = p.center
  } else if (Array.isArray(p.markers)) {
    point = p.markers.find(m => isPlainObject(m) && typeof m.lat === 'number' && typeof m.lng === 'number') ?? null
  }
  if (!point || point.lat < -90 || point.lat > 90 || point.lng < -180 || point.lng > 180) return undefined
  const zoom = Number.isInteger(p.zoom) && p.zoom >= 1 && p.zoom <= 20 ? p.zoom : 15
  return sanitizeMapsLink(`https://www.google.com/maps/@${point.lat},${point.lng},${zoom}z`)
}

/** Tolerant attribution projection: wrapper `{text, uri}` or string, always carrying exact `Google Maps`. */
export function normalizeMapsAttribution(value) {
  if (typeof value === 'string' && value.trim()) {
    return { text: value.trim() === 'Google Maps' ? 'Google Maps' : value.trim().slice(0, 80), uri: MAPS_ATTRIBUTION.uri }
  }
  if (isPlainObject(value)) {
    const rawText = typeof value.text === 'string' ? value.text : value.required_text
    const text = typeof rawText === 'string' && rawText.trim() ? rawText.trim() : 'Google Maps'
    const uri = sanitizeMapsLink(value.uri) ?? MAPS_ATTRIBUTION.uri
    return { text, uri }
  }
  return { text: MAPS_ATTRIBUTION.text, uri: MAPS_ATTRIBUTION.uri }
}

function cleanValue(value, key, depth) {
  if (depth > 8) return undefined
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    if (GOOGLE_LINK_KEYS.has(key)) return sanitizeMapsLink(value, { googleOnly: true })
    if (WEB_LINK_KEYS.has(key)) return sanitizeMapsLink(value, { googleOnly: false })
    return value
  }
  if (Array.isArray(value)) {
    const out = []
    for (const item of value) {
      const cleaned = cleanValue(item, '', depth + 1)
      if (cleaned !== undefined) out.push(cleaned)
    }
    return out
  }
  if (!isPlainObject(value)) return undefined
  const out = {}
  const isImageBlock = value.type === 'image'
  for (const [k, v] of Object.entries(value)) {
    if (OMIT_BODY_KEYS.has(k) || (isImageBlock && k === 'data')) continue
    const cleaned = cleanValue(v, k, depth + 1)
    if (cleaned !== undefined) out[k] = cleaned
  }
  return out
}

/**
 * Project a non-staticmap Maps payload for LLM model text: strips base64/image
 * bytes, forces `tts_safe: false` + `voice_hint`, normalizes `attribution` and
 * `data_providers`, and preserves wrapper `warnings` verbatim (synthesizing the
 * exact canonical WALK string only if a returned WALK route lacked warnings).
 */
export function projectMapsModelResult(name, payload) {
  const root = isPlainObject(payload) ? payload : {}
  const out = cleanValue(root, '', 0) ?? {}
  out.tts_safe = false
  out.voice_hint = MAPS_VOICE_HINT
  out.attribution = normalizeMapsAttribution(root.attribution)
  if (!Array.isArray(out.data_providers) || out.data_providers.length === 0) delete out.data_providers
  else {
    out.data_providers = out.data_providers
      .filter(item => isPlainObject(item) && typeof item.name === 'string' && item.name.trim())
      .map(item => ({ name: item.name.trim(), ...(sanitizeMapsLink(item.uri, { googleOnly: false }) ? { uri: sanitizeMapsLink(item.uri, { googleOnly: false }) } : {}) }))
    if (out.data_providers.length === 0) delete out.data_providers
  }
  const warnings = Array.isArray(root.warnings) ? root.warnings.filter(w => typeof w === 'string' && w.trim()) : []
  const hasWalkRoute = name === 'maps_route_eta' && Array.isArray(root.routes) && root.routes.some(r => isPlainObject(r) && r.mode === 'WALK')
  if (hasWalkRoute && warnings.length === 0) warnings.push(WALK_BETA_WARNING)
  if (warnings.length) out.warnings = warnings
  else delete out.warnings
  return out
}

/** Error carrying Maps billing/retry semantics; extends SafeError so host dispatch preserves status/code. */
export class MapsError extends SafeError {
  constructor(status, code, message, { retryable = false, retryAfterS, reauthorize = false, scope } = {}) {
    super(status, code, message)
    this.name = 'MapsError'
    this.retryable = retryable === true
    if (Number.isFinite(retryAfterS) && retryAfterS > 0) this.retryAfterS = Math.ceil(retryAfterS)
    this.reauthorize = reauthorize === true
    if (typeof scope === 'string' && scope) this.scope = scope
  }

  toErrorObject() {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.retryAfterS ? { retry_after_s: this.retryAfterS } : {}),
      ...(this.reauthorize ? { reauthorize: true, scope: this.scope || MAPS_SCOPE } : {}),
    }
  }

  toJSON() {
    return { status: this.status, error: this.toErrorObject() }
  }
}

export const SCOPE_ERROR_CODES = new Set(['insufficient_scope', 'maps_oauth_scope_required'])
const SAFE_CODE_RE = /^[a-z][a-z0-9_]{1,63}$/

function retryAfterSeconds(errObj, headers) {
  const candidates = [
    errObj && errObj.retry_after_s,
    typeof errObj?.retry_after_ms === 'number' ? errObj.retry_after_ms / 1000 : undefined,
    headers && typeof headers.get === 'function' ? Number(headers.get('retry-after')) : undefined,
  ]
  for (const value of candidates) {
    const num = Number(value)
    if (Number.isFinite(num) && num > 0) return Math.ceil(num)
  }
  return undefined
}

/**
 * Closed error mapping from wrapper REST / MCP HTTP error envelopes.
 * Preserves upstream HTTP status and explicit `retryable` flag (plus
 * `Retry-After` / `retry_after_s` / `retry_after_ms`), never echoes raw upstream
 * messages (which could carry URLs or coordinates), and maps scope refusals to
 * the actionable Radient sign-in permission message with re-consent metadata.
 */
export function mapsErrorFromStatus(status, body, headers) {
  const errObj = isPlainObject(body?.error) ? body.error : (isPlainObject(body) ? body : {})
  const nestedData = isPlainObject(errObj.data) ? errObj.data : {}
  const rawCode = typeof errObj.code === 'string' && SAFE_CODE_RE.test(errObj.code)
    ? errObj.code
    : (typeof nestedData.code === 'string' && SAFE_CODE_RE.test(nestedData.code) ? nestedData.code : null)
  const wwwAuth = headers && typeof headers.get === 'function' ? String(headers.get('www-authenticate') || '') : ''
  if ((status === 401 || status === 403) && (SCOPE_ERROR_CODES.has(rawCode) || /\binsufficient_scope\b/.test(wwwAuth))) {
    return new MapsError(403, 'insufficient_scope', MAPS_PERMISSION_REQUIRED_MESSAGE, {
      retryable: false, reauthorize: true, scope: MAPS_SCOPE,
    })
  }
  if (rawCode === 'insufficient_scope' || rawCode === 'maps_oauth_scope_required') {
    return new MapsError(403, 'insufficient_scope', MAPS_PERMISSION_REQUIRED_MESSAGE, {
      retryable: false, reauthorize: true, scope: MAPS_SCOPE,
    })
  }
  const explicitRetry = typeof errObj.retryable === 'boolean' ? errObj.retryable
    : (typeof nestedData.retryable === 'boolean' ? nestedData.retryable : undefined)
  const retryAfterS = retryAfterSeconds(errObj, headers)
  const code = rawCode ?? nestedData.code

  if (status === 401) {
    return new MapsError(401, code || 'unauthenticated', 'Sign in to Radient or use a valid API credential for Maps.', { retryable: false })
  }
  if (status === 402 || code === 'insufficient_credit') {
    return new MapsError(402, code || 'insufficient_credit', 'Not enough funded Radient credit for Google Maps. Top up your Radient balance and retry.', {
      retryable: explicitRetry ?? false,
    })
  }
  if (status === 403) {
    if (code === 'funded_credits_required') {
      return new MapsError(403, 'funded_credits_required', 'Google Maps requires a Radient billing account funded by a credit purchase.', { retryable: false })
    }
    if (code === 'maps_suspended' || code === 'maps_access_suspended') {
      return new MapsError(403, code, 'Google Maps access is suspended for this Radient account.', { retryable: false })
    }
    return new MapsError(403, code || 'forbidden', 'Radient did not allow this Google Maps request.', { retryable: explicitRetry ?? false })
  }
  if (status === 429 || code === 'rate_limited') {
    return new MapsError(429, 'rate_limited', 'Google Maps rate limit reached. Wait before retrying.', {
      retryable: explicitRetry ?? true, retryAfterS,
    })
  }
  if (status === 400 || status === 413 || status === 422 || code === 'invalid_input' || code === 'location_required') {
    const mappedStatus = status === 413 ? 413 : (status === 422 || code === 'maps_network_area_uncertain' ? 422 : 400)
    const message = mappedStatus === 422
      ? 'Approximate network location is too uncertain for Maps. Provide explicit coordinates or a place name.'
      : 'Invalid Google Maps request. Check required parameters and options and try again.'
    return new MapsError(mappedStatus, code || 'invalid_input', message, { retryable: explicitRetry ?? false })
  }
  if (status === 408 || status === 504 || code === 'upstream_timeout') {
    return new MapsError(status === 408 || status === 504 ? status : 504, 'upstream_timeout', 'Google Maps did not respond in time. Try again.', {
      retryable: explicitRetry ?? true, retryAfterS,
    })
  }
  if (status === 503 && (code === 'maps_disabled' || code === 'maps_not_configured')) {
    return new MapsError(503, code, 'Radient Maps is not enabled or configured on this server.', { retryable: explicitRetry ?? false })
  }
  if (status >= 500 || status === 502 || status === 503) {
    return new MapsError(status, code || 'upstream_unavailable', 'Google Maps is temporarily unavailable. Try again later.', {
      retryable: explicitRetry ?? true, retryAfterS,
    })
  }
  return new MapsError(status >= 400 ? status : 400, code || 'maps_request_failed', 'Google Maps could not complete this request.', {
    retryable: explicitRetry ?? false,
  })
}

/** MCP CallToolResult error envelope (HTTP 200 at protocol layer, `isError: true` inside). */
export function mapsToolErrorResult(error) {
  const mapped = error instanceof MapsError ? error : new MapsError(502, 'upstream_unavailable', 'Google Maps is temporarily unavailable.', { retryable: true })
  const err = mapped.toErrorObject()
  const structured = { status: mapped.status, error: err, tts_safe: false, voice_hint: MAPS_VOICE_HINT }
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(err) }],
    structuredContent: structured,
  }
}

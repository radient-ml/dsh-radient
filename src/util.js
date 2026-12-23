/** Small, dependency-free helpers shared by the host modules. */

export class SafeError extends Error {
  constructor(status, code, message) {
    super(message)
    this.name = 'SafeError'
    this.status = status
    this.code = code
  }
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

export function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    },
  })
}

export function okResponse(value) {
  return jsonResponse(200, { ok: true, value })
}

export function errorResponse(status, code, message) {
  return jsonResponse(status, { ok: false, error: { code, message } })
}

/** Message text from a SafeError (or a safe generic message for anything unexpected). */
export function safeErrorBody(error) {
  if (error instanceof SafeError) return { status: error.status, code: error.code, message: error.message }
  return { status: 500, code: 'internal_error', message: "Radient couldn't complete that request. Try again." }
}

export function toSafeError(error) {
  if (error instanceof SafeError) return error
  return new SafeError(500, 'internal_error', "Radient couldn't complete that request. Try again.")
}

/**
 * Read a JSON request body with a hard byte cap. The Connection shared `/api`
 * handler already caps at 300 MiB; our routes are far narrower. We stream-count
 * so an oversized body is cancelled without being parsed.
 */
export async function readJsonBody(request, { maxBytes = 64 * 1024, allowEmpty = true } = {}) {
  const declared = Number(request.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new SafeError(413, 'body_too_large', 'The request is too large.')
  }
  let raw = ''
  if (request.body) {
    const reader = request.body.getReader()
    const chunks = []
    let total = 0
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > maxBytes) {
          try { await reader.cancel() } catch { /* ignore */ }
          throw new SafeError(413, 'body_too_large', 'The request is too large.')
        }
        chunks.push(value)
      }
    } finally {
      try { reader.releaseLock() } catch { /* ignore */ }
    }
    raw = Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8')
  }
  if (raw.trim() === '') {
    if (!allowEmpty) throw new SafeError(400, 'invalid_body', 'A JSON body is required.')
    return {}
  }
  const type = (request.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase()
  if (type !== 'application/json') {
    throw new SafeError(400, 'invalid_body', 'The request body must be JSON.')
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new SafeError(400, 'invalid_json', 'The request body is not valid JSON.')
  }
  if (!isPlainObject(parsed)) throw new SafeError(400, 'invalid_body', 'The JSON body must be an object.')
  return parsed
}

export function assertKeys(body, allowed) {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new SafeError(400, 'invalid_body', 'The request contains an unknown field.')
  }
}

export function requireString(value, field, { min = 1, max = 200 } = {}) {
  if (typeof value !== 'string') throw new SafeError(400, 'invalid_body', `${field} must be a string.`)
  if (value.length < min || value.length > max) throw new SafeError(400, 'invalid_body', `${field} has an invalid length.`)
  return value
}

export function requireBoolean(value, field) {
  if (typeof value !== 'boolean') throw new SafeError(400, 'invalid_body', `${field} must be true or false.`)
  return value
}

export function safeToken(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value)
}

export function toSafeText(value, max = 200) {
  if (typeof value !== 'string') return null
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned ? cleaned.slice(0, max) : null
}

/** Constant-time string compare (hashing both sides also hides length differences). */
export async function constantTimeEqual(a, b) {
  const { createHash, timingSafeEqual } = await import('node:crypto')
  const ha = createHash('sha256').update(String(a)).digest()
  const hb = createHash('sha256').update(String(b)).digest()
  return timingSafeEqual(ha, hb)
}

export function isAbortLike(error) {
  return error?.name === 'AbortError' || error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR'
}

/**
 * Strictly decode a client-supplied base64 string. Node's Buffer.from is too
 * permissive (it silently ignores junk), so we re-encode and compare.
 */
export function decodeBase64Strict(text, { maxBytes, code = 'invalid_body', message = 'The audio clip is not valid base64.' } = {}) {
  if (typeof text !== 'string' || text.length === 0) throw new SafeError(400, code, message)
  if (text.length > Math.ceil(maxBytes * 4 / 3) + 8) {
    throw new SafeError(413, 'clip_too_large', 'That recording was too large to upload.')
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(text)) throw new SafeError(400, code, message)
  let padded = text
  if (padded.length % 4 === 2) padded += '=='
  else if (padded.length % 4 === 3) padded += '='
  if (padded.length % 4 !== 0) throw new SafeError(400, code, message)
  const bytes = Buffer.from(padded, 'base64')
  if (bytes.toString('base64') !== padded) throw new SafeError(400, code, message)
  if (bytes.byteLength === 0) throw new SafeError(400, code, message)
  if (bytes.byteLength > maxBytes) throw new SafeError(413, 'clip_too_large', 'That recording was too large to upload.')
  return bytes
}

export function nowIso(now) {
  return new Date(now).toISOString()
}

export function asNumber(value, fallback = null) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

export function asString(value, fallback = null) {
  return typeof value === 'string' ? value : fallback
}

/** API successful bodies are `{msg, result}`; detail reads may also be direct shapes in tests. */
export function unwrapApiResult(body) {
  if (body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'result')) return body.result
  return body
}

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

/** Small helper to classify an aborted fetch without assuming a DOMException shape. */
export function abortReason(signal, timeoutSignal) {
  if (signal?.aborted) return 'caller'
  if (timeoutSignal?.aborted) return 'timeout'
  return 'unknown'
}

const SAFE_API_CODE = /^[a-z][a-z0-9_]{1,63}$/

/** Closed error vocabulary derived from an upstream error body's optional `code`. */
export function apiErrorFromResponse(status, body) {
  const code = body && typeof body === 'object' && typeof body.code === 'string' && SAFE_API_CODE.test(body.code)
    ? body.code : null
  if (status === 401) return new SafeError(401, 'sign_in_required', 'Sign in to Radient again to continue.')
  if (status === 402) return new SafeError(402, 'quota_exceeded', 'This Radient account is out of credits.')
  if (status === 403) {
    if (code === 'personal_auth_required') {
      return new SafeError(403, 'personal_auth_required', 'Voice Lock needs a personal Radient sign-in.')
    }
    return new SafeError(403, code ?? 'forbidden', 'Radient did not allow this action.')
  }
  if (status === 404) return new SafeError(404, code ?? 'not_found', 'The requested Radient resource was not found.')
  if (status === 409) return new SafeError(409, code ?? 'conflict', 'Radient reported a conflict. Refresh and try again.')
  if (status === 413) return new SafeError(413, code ?? 'payload_too_large', 'That request was too large.')
  if (status === 429) return new SafeError(429, 'rate_limited', 'Radient is rate limiting requests. Wait a moment and try again.')
  if (status === 408 || status === 504) return new SafeError(504, 'timeout', 'Radient did not respond in time.')
  if (status >= 500) return new SafeError(502, 'service_unavailable', 'Radient is temporarily unavailable. Try again.')
  if (code) return new SafeError(400, code, 'Radient refused the request.')
  return new SafeError(400, 'invalid_request', 'Radient refused the request.')
}

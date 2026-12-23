/** OAuth PKCE / state / authorize-URL helpers (pure, no network, no DSH imports). */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { ACCOUNT_SCOPE, AUTHORIZE_URL, CALLBACK_PATH, CLIENT_ID } from './constants.js'

export function base64url(buffer) {
  return Buffer.from(buffer).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

/** RFC 7636 S256 pair. The verifier is 64 random bytes -> 86 base64url chars (43..128 allowed). */
export function createPkcePair() {
  const verifier = base64url(randomBytes(64))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge, method: 'S256' }
}

/** 256 bits of state, URL-safe. */
export function createState() {
  return base64url(randomBytes(32))
}

export function createAttemptId() {
  return base64url(randomBytes(18))
}

export function buildAuthorizeUrl({
  authorizeUrl = AUTHORIZE_URL,
  clientId = CLIENT_ID,
  redirectUri,
  state,
  challenge,
  scope = ACCOUNT_SCOPE,
}) {
  const url = new URL(authorizeUrl)
  url.searchParams.set('response_type', 'code')
  url.searchParams.set('client_id', clientId)
  url.searchParams.set('redirect_uri', redirectUri)
  url.searchParams.set('state', state)
  url.searchParams.set('code_challenge', challenge)
  url.searchParams.set('code_challenge_method', 'S256')
  url.searchParams.set('scope', scope)
  return url.toString()
}

/** Native PKCE clients may only redirect to loopback; refuse to start anywhere else. */
export function isLoopbackOrigin(origin) {
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username || url.password) return false
  const host = url.hostname.toLowerCase()
  if (host === 'localhost' || host === '::1' || host === '[::1]') return true
  // The IPv4 loopback range 127.0.0.0/8.
  return /^127(?:\.\d{1,3}){3}$/.test(host)
}

export function callbackRedirectUri(origin) {
  return new URL(CALLBACK_PATH, `${origin.replace(/\/+$/, '')}/`).toString()
}

/** Constant-time state compare that also hides length differences. */
export function stateMatches(received, expected) {
  if (typeof received !== 'string' || typeof expected !== 'string' || expected.length === 0) return false
  const a = createHash('sha256').update(received).digest()
  const b = createHash('sha256').update(expected).digest()
  return timingSafeEqual(a, b)
}

/**
 * Decide whether an incoming request belongs to this attempt's redirect URI.
 * Returns the parsed URL when the exact origin and pathname match, else null.
 */
export function matchesCallbackRequest({ origin, method, url, hostHeader }) {
  if (method !== 'GET') return null
  let received
  try {
    const base = hostHeader ? `${new URL(origin).protocol}//${hostHeader}` : origin
    received = new URL(url ?? '/', base)
  } catch {
    return null
  }
  if (received.origin !== new URL(origin).origin) return null
  if (received.pathname !== CALLBACK_PATH) return null
  if (received.searchParams.getAll('state').length > 1) return null
  if (received.searchParams.getAll('code').length > 1) return null
  if (received.searchParams.getAll('error').length > 1) return null
  return received
}

/**
 * Validate the callback query against the pending attempt. Pure: the caller is
 * responsible for consuming (deleting) the attempt after a true result.
 * Returns {ok:true, code} or {ok:false, reason:'state'|'expired'|'denied'|'missing_code'}.
 */
export function validateCallback({ attempt, parsed, now }) {
  if (!attempt || !parsed) return { ok: false, reason: 'state' }
  if (now > attempt.expiresAt) return { ok: false, reason: 'expired' }
  if (parsed.searchParams.getAll('state').length !== 1) return { ok: false, reason: 'state' }
  if (parsed.searchParams.getAll('code').length > 1 || parsed.searchParams.getAll('error').length > 1) {
    return { ok: false, reason: 'state' }
  }
  const state = parsed.searchParams.get('state') ?? ''
  if (!stateMatches(state, attempt.state)) return { ok: false, reason: 'state' }
  const errors = parsed.searchParams.getAll('error')
  if (errors.length > 0) return { ok: false, reason: 'denied' }
  const code = parsed.searchParams.get('code')
  if (typeof code !== 'string' || code.length === 0) return { ok: false, reason: 'missing_code' }
  return { ok: true, code }
}

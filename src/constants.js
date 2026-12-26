/**
 * Fixed Radient constants.
 *
 * The API origin is deliberately NOT configurable through plugin config/settings: an
 * attacker who could point it elsewhere would receive the account access and refresh tokens.
 * The only override is a developer/test process environment variable, read at module load
 * (the README documents this as a test-only flag; it is not shown in the settings UI).
 */

function envOrigin(name, fallback) {
  const raw = (process.env[name] ?? '').trim()
  if (!raw) return fallback.replace(/\/+$/, '')
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('bad protocol')
    return raw.replace(/\/+$/, '')
  } catch {
    return fallback.replace(/\/+$/, '')
  }
}

/** Fixed production API root (test override: RADIENT_DSH_API_ORIGIN). */
export const API_ORIGIN = envOrigin('RADIENT_DSH_API_ORIGIN', 'https://api.radienthq.com')
/** Fixed production console root (test override: RADIENT_DSH_CONSOLE_ORIGIN). */
export const CONSOLE_ORIGIN = envOrigin('RADIENT_DSH_CONSOLE_ORIGIN', 'https://console.radienthq.com')

function envUrl(name, fallback) {
  const raw = (process.env[name] ?? '').trim()
  if (!raw) return fallback
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('bad protocol')
    return raw
  } catch {
    return fallback
  }
}

export const AUTHORIZE_URL = envUrl('RADIENT_DSH_AUTHORIZE_URL', `${CONSOLE_ORIGIN}/oauth/authorize`)
export const TOKEN_URL = envUrl('RADIENT_DSH_TOKEN_URL', `${API_ORIGIN}/v1/auth/oauth/token`)
export const REVOKE_URL = envUrl('RADIENT_DSH_REVOKE_URL', `${API_ORIGIN}/v1/auth/revoke`)
export const MCP_URL = `${API_ORIGIN}/mcp`
/** Maps-only MCP endpoint for static API-key (`rad-`) or non-OAuth bearer clients (never `?key=`). */
export const MAPS_MCP_URL = `${API_ORIGIN}/v1/mcp/maps`

/**
 * Account-login OAuth client. The manager's implementation contract fixes this to the
 * first-party native client `dsh-radient` ("Radient for DeepSeek Harness"); the earlier
 * architecture draft's `dsh` id was superseded. It is a constant, never user-configurable;
 * RADIENT_DSH_CLIENT_ID exists only so a local test profile can use another seeded client
 * until the backend seed ships.
 */
export const CLIENT_ID = (process.env.RADIENT_DSH_CLIENT_ID ?? '').trim() || 'dsh-radient'
export const CLIENT_NAME = 'Radient for DeepSeek Harness'
export const CALLBACK_PATH = '/callback'
export const ACCOUNT_SCOPE = 'openid profile email offline_access'

export const ACCOUNT_CREDENTIAL_KEY = 'dsh-radient/account'
export const ACCOUNT_FORMAT = 'radient-dsh-account-v1'
export const MCP_SERVER_NAME = 'radient'
export const MCP_CREDENTIAL_KEY = 'mcp-client/radient'
// Dedicated first-party OAuth client for Hosted MCP, distinct from the account
// login client. It is a Radient-registered client, so the consent screen can
// show the checked "Trusted by Radient" publisher state (not a DCR client).
export const MCP_CLIENT_ID = 'dsh-radient-mcp'
export const MCP_TOOL_LOADING = 'on-demand'

export const VOICE_PROVIDER_ID = 'radient-voice-lock'
export const VOICE_PROVIDER_NAME = 'Radient speech-to-text'
export const VOICE_MODEL = 'scribe_v3'
/** The DSH speech service requires every provider to accept the `auto` hint. */
export const VOICE_LANGUAGES = [
  'auto', 'en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'sv', 'da', 'no', 'fi', 'pl', 'cs', 'ro', 'hu',
  'el', 'tr', 'ru', 'uk', 'ar', 'he', 'hi', 'id', 'ms', 'vi', 'th', 'ja', 'ko', 'zh',
]

/**
 * Tool group -> whitelisted MCP scopes. Deterministic order is part of the contract:
 * base first, then this table's order, each group's scopes in listed order, deduplicated.
 * Never requested in v1: bridge:delete, bridge:crossing, integrations:*, guard:write,
 * tunnels:read, notifications:manage, guard:mcp (vault:write does not exist).
 * `maps:read` (in the opt-in `maps` group) is never in DEFAULT_ENABLED_TOOLS: enabling
 * it spends funded credits per Google Maps call and requires explicit OAuth re-consent.
 */
export const TOOL_GROUPS = [
  { id: 'bridge', scopes: ['bridge:read', 'bridge:write', 'bridge:manage'] },
  { id: 'vault', scopes: ['vault:read'] },
  { id: 'guard', scopes: ['guard:read'] },
  { id: 'hub', scopes: ['hub:read', 'hub:write'] },
  { id: 'pass', scopes: ['pass:read'] },
  { id: 'maps', scopes: ['maps:read'] },
]
export const TOOL_IDS = TOOL_GROUPS.map(group => group.id)
export const DEFAULT_ENABLED_TOOLS = ['bridge', 'hub']

export const HUB_LIMITS = {
  maxFiles: 200,
  maxFileBytes: 1024 * 1024,
  maxTotalBytes: 5 * 1024 * 1024,
  maxPathLength: 300,
}
export const VOICE_LIMITS = {
  maxClips: 2,
  maxClipBytes: 10 * 1024 * 1024,
  maxLabelLength: 64,
}
export const BODY_LIMITS = {
  json: 64 * 1024,
  // Two maximum-size clips are ~26.7 MiB as base64; leave room for the JSON
  // envelope (label, consent version, sensitivity) so the body cap never
  // rejects an otherwise valid two-clip enrolment before clip validation.
  voiceJson: 32 * 1024 * 1024,
}

export const GUARD_CREDENTIAL_KEY = 'dsh-radient/guard-install'
export const GUARD_CREDENTIAL_FORMAT = 'radient-dsh-guard-install-v1'
export const GUARD_CONSENT_DOMAIN = 'radient-guard-consent-v1\u0000'
export const GUARD_TRACE_DOMAIN = 'radient-guard-trace-v2\u0000'
export const GUARD_TRACE_SCHEMA = 'guard_trace_v2'
export const GUARD_DEVICE_NAME = 'DeepSeek Harness (Desktop)'
export const GUARD_LIMITS = {
  maxSpans: 256,
  maxTraceBytes: 64 * 1024,
  maxBatchTraces: 16,
  maxBatchBytes: 256 * 1024,
  maxPending: 256,
}

export const AUTH_ATTEMPT_TTL_MS = 10 * 60 * 1000
export const REFRESH_SKEW_MS = 60 * 1000
export const READ_TIMEOUT_MS = 15 * 1000
export const WRITE_TIMEOUT_MS = 30 * 1000
export const REVOKE_TIMEOUT_MS = 5 * 1000

export const CONFIG_DEFAULTS = { hubPollMinutes: 30, speechTimeoutMs: 120000 }
export const CONFIG_LIMITS = {
  hubPollMinutes: { min: 5, max: 1440 },
  speechTimeoutMs: { min: 10000, max: 600000 },
}

export const STATE_VERSION = 1
export const HUB_LINK_STATES = ['in-sync', 'update-available', 'local-modified', 'conflict', 'error']
export const HUB_SKILL_RANK = 700

export const CONSOLE_PATHS = {
  billing: '/dashboard/billing',
  team: '/dashboard/team',
  mcp: '/dashboard/mcp',
  vault: '/dashboard/vaults',
  guard: '/dashboard/guard',
  bridge: '/dashboard/team-bridge',
  usage: '/dashboard/usage',
}

export function normalizeConfig(raw) {
  const input = raw && typeof raw === 'object' ? raw : {}
  const out = { ...CONFIG_DEFAULTS }
  for (const [key, limits] of Object.entries(CONFIG_LIMITS)) {
    const value = Number(input[key])
    if (Number.isFinite(value)) out[key] = Math.min(limits.max, Math.max(limits.min, Math.round(value)))
  }
  return out
}

/** Deterministic, deduplicated scope list for the selected tool groups. */
export function scopesForTools(tools) {
  const selected = new Set(Array.isArray(tools) ? tools : [])
  const scopes = []
  if (TOOL_IDS.some(id => selected.has(id))) {
    scopes.push('mcp:read')
    for (const group of TOOL_GROUPS) {
      if (!selected.has(group.id)) continue
      for (const scope of group.scopes) if (!scopes.includes(scope)) scopes.push(scope)
    }
  }
  return scopes
}

export function normalizeEnabledTools(tools) {
  if (!Array.isArray(tools)) return [...DEFAULT_ENABLED_TOOLS]
  const seen = new Set()
  for (const id of tools) {
    if (typeof id === 'string' && TOOL_IDS.includes(id)) seen.add(id)
  }
  return TOOL_IDS.filter(id => seen.has(id))
}

export function consoleLinks(consoleOrigin, tenantId) {
  const base = consoleOrigin.replace(/\/+$/, '')
  const team = `${base}${CONSOLE_PATHS.team}`
  return {
    billing: `${base}${CONSOLE_PATHS.billing}`,
    team: tenantId ? `${team}?tenant=${encodeURIComponent(tenantId)}` : team,
    mcp: `${base}${CONSOLE_PATHS.mcp}`,
    vault: `${base}${CONSOLE_PATHS.vault}`,
    guard: `${base}${CONSOLE_PATHS.guard}`,
    bridge: `${base}${CONSOLE_PATHS.bridge}`,
    usage: `${base}${CONSOLE_PATHS.usage}`,
    console: base,
  }
}

export function trialStartLink(consoleOrigin, tenantId) {
  return `${consoleOrigin.replace(/\/+$/, '')}${CONSOLE_PATHS.team}?tenant=${encodeURIComponent(tenantId)}&action=start_trial`
}

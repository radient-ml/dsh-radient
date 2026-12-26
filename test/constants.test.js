import test from 'node:test'
import assert from 'node:assert/strict'
import {
  BODY_LIMITS, DEFAULT_ENABLED_TOOLS, TOOL_IDS, VOICE_LIMITS, normalizeConfig, normalizeEnabledTools, scopesForTools,
  consoleLinks, trialStartLink,
} from '../src/constants.js'
import { safeErrorBody, toSafeError } from '../src/util.js'

test('scope mapping is the deterministic whitelist order', () => {
  assert.deepEqual(scopesForTools([]), [])
  assert.deepEqual(scopesForTools(['hub']), ['mcp:read', 'hub:read', 'hub:write'])
  assert.deepEqual(scopesForTools(['hub', 'bridge']), [
    'mcp:read', 'bridge:read', 'bridge:write', 'bridge:manage', 'hub:read', 'hub:write',
  ])
  assert.deepEqual(scopesForTools(['pass', 'guard', 'vault', 'bridge', 'hub']), [
    'mcp:read', 'bridge:read', 'bridge:write', 'bridge:manage', 'vault:read', 'guard:read',
    'hub:read', 'hub:write', 'pass:read',
  ])
  assert.deepEqual(scopesForTools(['maps']), ['mcp:read', 'maps:read'])
  assert.deepEqual(scopesForTools(['maps', 'pass']), ['mcp:read', 'pass:read', 'maps:read'])
})

test('never requests deferred scopes', () => {
  const all = scopesForTools(TOOL_IDS)
  for (const forbidden of [
    'bridge:delete', 'bridge:crossing', 'guard:write', 'tunnels:read', 'notifications:manage',
    'guard:mcp', 'vault:write',
  ]) {
    assert.equal(all.includes(forbidden), false, forbidden)
  }
  assert.equal(all.some(scope => scope.startsWith('integrations:')), false)
})

test('enabled tool defaults and normalization', () => {
  assert.deepEqual(DEFAULT_ENABLED_TOOLS, ['bridge', 'hub'])
  assert.deepEqual(normalizeEnabledTools(['pass', 'bridge', 'nope', 'bridge']), ['bridge', 'pass'])
  assert.deepEqual(normalizeEnabledTools([]), [])
  assert.deepEqual(normalizeEnabledTools(null), ['bridge', 'hub'])
})

test('config clamps to contract ranges', () => {
  assert.deepEqual(normalizeConfig({}), { hubPollMinutes: 30, speechTimeoutMs: 120000 })
  assert.deepEqual(normalizeConfig({ hubPollMinutes: 1, speechTimeoutMs: 5 }), { hubPollMinutes: 5, speechTimeoutMs: 10000 })
  assert.deepEqual(normalizeConfig({ hubPollMinutes: 99999, speechTimeoutMs: 99999999 }), { hubPollMinutes: 1440, speechTimeoutMs: 600000 })
  assert.deepEqual(normalizeConfig({ hubPollMinutes: '45', speechTimeoutMs: 'abc' }), { hubPollMinutes: 45, speechTimeoutMs: 120000 })
})

test('console links are absolute and tenant-scoped', () => {
  const links = consoleLinks('https://console.radienthq.com/', 'ten_1')
  assert.equal(links.billing, 'https://console.radienthq.com/dashboard/billing')
  assert.equal(links.team, 'https://console.radienthq.com/dashboard/team?tenant=ten_1')
  assert.equal(links.mcp, 'https://console.radienthq.com/dashboard/mcp')
  assert.equal(links.vault, 'https://console.radienthq.com/dashboard/vaults')
  assert.equal(links.guard, 'https://console.radienthq.com/dashboard/guard')
  assert.equal(links.bridge, 'https://console.radienthq.com/dashboard/team-bridge')
  assert.equal(links.usage, 'https://console.radienthq.com/dashboard/usage')
  assert.equal(links.console, 'https://console.radienthq.com')
  assert.equal(trialStartLink('https://console.radienthq.com', 'ten 1'),
    'https://console.radienthq.com/dashboard/team?tenant=ten%201&action=start_trial')
})

test('voice JSON body cap fits two maximum-size base64 clips plus JSON overhead', () => {
  // base64 of the per-clip maximum: 4 * ceil(n / 3). Two of these must fit
  // inside the voice JSON cap, with room for the envelope fields.
  const encodedClipLength = Math.ceil(VOICE_LIMITS.maxClipBytes / 3) * 4
  const twoClips = encodedClipLength * 2
  const envelopeOverhead = 4096
  assert.ok(twoClips + envelopeOverhead <= BODY_LIMITS.voiceJson,
    `${twoClips} + ${envelopeOverhead} must fit in ${BODY_LIMITS.voiceJson}`)
  assert.ok(twoClips > 25 * 1024 * 1024, 'the old 25 MiB cap could not fit two allowed clips')
})

test('voice profile label cap is 64 and the host fallback message names the request', () => {
  assert.equal(VOICE_LIMITS.maxLabelLength, 64)
  assert.equal(safeErrorBody(toSafeError(new Error('unexpected'))).message,
    "Radient couldn't complete that request. Try again.")
  assert.equal(toSafeError(new Error('unexpected')).message,
    "Radient couldn't complete that request. Try again.")
})

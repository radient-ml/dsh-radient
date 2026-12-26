import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  API_ORIGIN, DEFAULT_ENABLED_TOOLS, MAPS_MCP_URL, TOOL_GROUPS, TOOL_IDS,
  normalizeEnabledTools, scopesForTools,
} from '../src/constants.js'
import { normalizeGlobalState } from '../src/store.js'
import {
  MAPS_GROUP_ID, MAPS_PERMISSION_REQUIRED_MESSAGE, MAPS_REST_PATHS, MAPS_SCOPE, MAPS_TIMEOUTS_MS,
  MAPS_TOOL_DESCRIPTORS, MAPS_TOOL_NAMES, MAPS_VOICE_HINT, WALK_BETA_WARNING,
  MapsError, callMapsMcpTool, callMapsRestTool, isMapsToolName, mapsErrorFromStatus,
} from '../src/maps.js'
import { MAPS_PARAMETER_SCHEMAS } from '../src/maps-schemas.js'
import { MAPS_SKILL_NAME, MAPS_GUIDE_SKILL } from '../src/maps-guide.js'
import { isSpeechAllowedForToolResult } from '../src/voice.js'
import { call, createFakeMcpManager, createHost } from './helpers.js'

const EXPECTED_TOOLS = [
  'maps_nearby', 'maps_search', 'maps_place_details', 'maps_route_eta',
  'maps_route_matrix', 'maps_geocode', 'maps_static_map',
]

function voiceProfilesMock(fetchImpl) {
  return async (url, options) => {
    if (String(url).endsWith('/v1/tools/voice-profiles')) {
      return new Response(JSON.stringify({ msg: 'ok', result: { profiles: [] } }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }
    return fetchImpl(url, options)
  }
}

async function startServer(handler) {
  const requests = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', chunk => chunks.push(chunk))
    req.on('end', async () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const entry = {
        method: req.method,
        url: req.url,
        path: new URL(req.url, 'http://127.0.0.1').pathname,
        query: new URL(req.url, 'http://127.0.0.1').search,
        headers: req.headers,
        rawBody,
        json: (() => { try { return JSON.parse(rawBody) } catch { return null } })(),
      }
      requests.push(entry)
      try {
        await handler(entry, res)
      } catch (error) {
        if (!res.writableEnded) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 'test_handler_error', message: String(error?.message || error) } }))
        }
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    requests,
    async close() {
      server.closeAllConnections?.()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

// --- group, scope and settings state ----------------------------------------

test('maps group is appended after pass with maps:read scope and stays out of defaults', () => {
  assert.deepEqual(DEFAULT_ENABLED_TOOLS, ['bridge', 'hub'])
  assert.deepEqual(TOOL_IDS, ['bridge', 'vault', 'guard', 'hub', 'pass', 'maps'])
  assert.deepEqual(TOOL_GROUPS[TOOL_GROUPS.length - 1], { id: 'maps', scopes: ['maps:read'] })
  assert.equal(scopesForTools(DEFAULT_ENABLED_TOOLS).includes('maps:read'), false)
  assert.deepEqual(scopesForTools(['maps']), ['mcp:read', 'maps:read'])
  assert.deepEqual(scopesForTools(['maps', 'pass', 'bridge']), [
    'mcp:read', 'bridge:read', 'bridge:write', 'bridge:manage', 'pass:read', 'maps:read',
  ])
  assert.deepEqual(normalizeEnabledTools(['maps', 'nope', 'maps', 'hub']), ['hub', 'maps'])
  // Legacy stored states that persisted only toolScopes also recover maps opt-in cleanly.
  assert.deepEqual(normalizeGlobalState({ toolScopes: ['mcp:read', 'maps:read'] }).enabledTools, ['maps'])
  assert.deepEqual(normalizeGlobalState(undefined).enabledTools, ['bridge', 'hub'])
  assert.equal(MAPS_GROUP_ID, 'maps')
  assert.equal(MAPS_SCOPE, 'maps:read')
  assert.equal(MAPS_MCP_URL, `${API_ORIGIN}/v1/mcp/maps`)
})

test('enabling maps in host requests maps:read via MCP OAuth scope, re-authorizes, and disabling removes it', async () => {
  const manager = createFakeMcpManager()
  const created = await createHost({ mcpManager: manager, fetchImpl: voiceProfilesMock(async () => { throw new Error('net') }) })
  try {
    const { host } = created
    host.syncMcpRegistration()
    let res = await call(host, 'tools/configure', { body: { enabledTools: ['bridge', 'hub', 'maps'] } })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.value.tools.enabledTools, ['bridge', 'hub', 'maps'])
    assert.ok(res.body.value.tools.scopes.includes('maps:read'))
    assert.equal(res.body.value.needsAuthorization, true)
    let reg = manager.calls.filter(c => c.op === 'register').pop()
    assert.equal(reg.entry.oauth.scope, 'mcp:read bridge:read bridge:write bridge:manage hub:read hub:write maps:read')

    // Existing OAuth re-consent entry point triggers mcpManager.startAuthorization on the maps:read scope.
    res = await call(host, 'tools/start', { body: {} })
    assert.equal(res.status, 200)
    assert.ok(manager.calls.some(c => c.op === 'startAuthorization'))

    manager.calls.length = 0
    res = await call(host, 'tools/configure', { body: { enabledTools: ['bridge', 'hub'] } })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.tools.enabledTools.includes('maps'), false)
    assert.equal(res.body.value.tools.scopes.includes('maps:read'), false)
    reg = manager.calls.filter(c => c.op === 'register').pop()
    assert.equal(reg.entry.oauth.scope.includes('maps:read'), false)
  } finally {
    await created.cleanup()
  }
})

test('mapsReauthorize enables maps when off and starts existing OAuth re-consent cleanly', async () => {
  const manager = createFakeMcpManager()
  const opened = []
  const created = await createHost({
    mcpManager: manager,
    openExternalImpl: (url) => { opened.push(url) },
    fetchImpl: voiceProfilesMock(async () => { throw new Error('net') }),
  })
  try {
    const out = await created.host.mapsReauthorize({ openExternal: true })
    assert.equal(out.mapsEnabled, true)
    assert.equal(out.needsAuthorization, true)
    assert.equal(out.browserOpened, true)
    assert.equal(created.host.mapsEnabled(), true)
    assert.ok(created.host.global.toolScopes.includes('maps:read'))
    assert.deepEqual(opened, ['https://console.example/auth'])
    assert.ok(manager.calls.some(c => c.op === 'startAuthorization'))
  } finally {
    await created.cleanup()
  }
})

// Mirrors real dsh-skill SkillRegistry: register() defaults provider/invocation
// and validateDefinition (run in get()) requires string source/name/description/content.
export function createValidatingSkillsStub(live = new Map()) {
  return {
    live,
    register(skill) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(skill?.name || '')) throw new Error(`invalid skill name "${skill?.name}"`)
      if (typeof skill.description !== 'string' || skill.description.length === 0) throw new Error('skill requires a description')
      if (live.has(skill.name)) throw new Error(`duplicate skill ${skill.name}`)
      const definition = {
        ...skill,
        invocation: skill.invocation ?? { modelInvocable: true, userInvocable: true },
        provider: skill.provider ?? 'runtime',
      }
      live.set(skill.name, definition)
      return () => { live.delete(skill.name) }
    },
    async get(name) {
      const skill = live.get(name)
      if (!skill) return undefined
      if (typeof skill.name !== 'string') throw new Error('loaded skill name must be a string')
      if (typeof skill.description !== 'string' || skill.description.length === 0) throw new Error('loaded skill description must be a non-empty string')
      if (typeof skill.source !== 'string') throw new Error(`loaded skill "${name}" source must be a string`)
      if (typeof skill.provider !== 'string') throw new Error(`loaded skill "${name}" provider must be a string`)
      if (typeof skill.content !== 'string') throw new Error(`loaded skill "${name}" content must be a string`)
      if (!skill.invocation || typeof skill.invocation.modelInvocable !== 'boolean' || typeof skill.invocation.userInvocable !== 'boolean') {
        throw new Error(`loaded skill "${name}" invocation must carry boolean flags`)
      }
      return skill
    },
  }
}

test('radient-maps-guide skill is registered only while maps group is enabled and cleaned up on dispose', async () => {
  const manager = createFakeMcpManager()
  const created = await createHost({ mcpManager: manager, fetchImpl: voiceProfilesMock(async () => { throw new Error('net') }) })
  const live = new Map()
  const skillsStub = createValidatingSkillsStub(live)
  try {
    const { host } = created
    const unbind = host.bindMapsSkills(skillsStub)
    assert.equal(live.size, 0)
    await host.toolsConfigure({ enabledTools: ['bridge', 'maps'] })
    assert.equal(live.size, 1)
    assert.equal(live.get(MAPS_SKILL_NAME).name, MAPS_SKILL_NAME)
    assert.equal(MAPS_GUIDE_SKILL.source, 'runtime')
    const loaded = await skillsStub.get(MAPS_SKILL_NAME)
    assert.ok(loaded)
    assert.equal(loaded.source, 'runtime')
    assert.ok(loaded.content.includes(WALK_BETA_WARNING))
    // Negative control: stub get() rejects a definition missing string source.
    const savedSource = live.get(MAPS_SKILL_NAME).source
    delete live.get(MAPS_SKILL_NAME).source
    await assert.rejects(skillsStub.get(MAPS_SKILL_NAME), /source must be a string/)
    live.get(MAPS_SKILL_NAME).source = savedSource
    // Re-configuring while enabled stays single-registration (no duplicate warning).
    await host.toolsConfigure({ enabledTools: ['maps'] })
    assert.equal(live.size, 1)
    await host.toolsConfigure({ enabledTools: ['bridge'] })
    assert.equal(live.size, 0)
    assert.equal(await skillsStub.get(MAPS_SKILL_NAME), undefined)
    await host.toolsConfigure({ enabledTools: ['maps'] })
    assert.equal(live.size, 1)
    assert.ok(await skillsStub.get(MAPS_SKILL_NAME))
    unbind()
    assert.equal(live.size, 0)
  } finally {
    await created.cleanup()
  }
  assert.equal(MAPS_GUIDE_SKILL.invocation.modelInvocable, true)
  assert.ok(MAPS_GUIDE_SKILL.content.includes(WALK_BETA_WARNING))
  assert.ok(MAPS_GUIDE_SKILL.content.includes('I put the nearby results on screen'))
  assert.ok(MAPS_GUIDE_SKILL.content.includes('https://maps.google.com/help/terms_maps/'))
  assert.ok(MAPS_GUIDE_SKILL.content.includes('https://policies.google.com/privacy'))
})

test('7 exact canonical tool names, closed schemas and ~50-80 word tts_safe=false descriptions', () => {
  assert.deepEqual(MAPS_TOOL_NAMES, EXPECTED_TOOLS)
  assert.deepEqual(MAPS_TOOL_DESCRIPTORS.map(d => d.name), EXPECTED_TOOLS)
  for (const name of ['map', 'maps', 'maps_unknown', 'maps_nearby_extra', 'place', 'google_maps_nearby']) {
    assert.equal(isMapsToolName(name), false, name)
  }
  for (const name of EXPECTED_TOOLS) {
    assert.equal(isMapsToolName(name), true)
    assert.equal(MAPS_REST_PATHS[name].startsWith('/v1/maps/'), true)
  }
  assert.deepEqual(MAPS_TIMEOUTS_MS, {
    maps_nearby: 15000, maps_search: 15000, maps_place_details: 15000,
    maps_route_eta: 25000, maps_route_matrix: 25000, maps_geocode: 15000, maps_static_map: 30000,
  })
  for (const d of MAPS_TOOL_DESCRIPTORS) {
    const words = d.description.split(/\s+/).length
    assert.ok(words >= 50 && words <= 80, `${d.name} description has ${words} words (want ~50-80)`)
    assert.ok(d.description.includes('$0.0'), `${d.name} includes unit cost`)
    assert.ok(d.description.includes('Never read output aloud via TTS/speech tools; display on screen with Google Maps attribution'))
    assert.equal(d.tts_safe, false)
    assert.ok(typeof d.voice_hint === 'string' && d.voice_hint.length > 10)
    assert.equal(d.parameters.additionalProperties, false)
  }
  // Appended param pins (P2 bottom).
  assert.deepEqual(MAPS_PARAMETER_SCHEMAS.maps_nearby.properties.rank.enum, ['DISTANCE', 'POPULARITY'])
  assert.equal(MAPS_PARAMETER_SCHEMAS.maps_nearby.properties.open_now, undefined)
  assert.deepEqual(MAPS_PARAMETER_SCHEMAS.maps_geocode.properties.kind.enum, ['address', 'location'])
  assert.deepEqual(MAPS_PARAMETER_SCHEMAS.maps_static_map.properties.size.enum, ['compact', 'card', 'wide'])
  assert.equal(MAPS_PARAMETER_SCHEMAS.maps_static_map.properties.route.type, 'object')
})

test('isSpeechAllowedForToolResult blocks exact Maps names or tts_safe:false metadata, never regexes free text', () => {
  for (const name of EXPECTED_TOOLS) {
    assert.equal(isSpeechAllowedForToolResult(name, { results: [] }), false)
    assert.equal(isSpeechAllowedForToolResult(name, null), false)
  }
  assert.equal(isSpeechAllowedForToolResult('other_tool', { tts_safe: false }), false)
  assert.equal(isSpeechAllowedForToolResult('other_tool', { structuredContent: { tts_safe: false } }), false)
  // Free text mentioning maps/places is NOT matched by regex on non-Maps tools (metadata/exact-name provenance only).
  assert.equal(isSpeechAllowedForToolResult('weather_tool', { note: 'maps of nearby coffee 4.6 stars' }), true)
})

// --- REST handlers over a real local HTTP server -----------------------------

const TEST_BEARER = 'rad-test-bearer-secret-0123456789'

test('REST handlers send Authorization: Bearer header, never token in URL, project compact tts_safe=false output', async () => {
  const srv = await startServer(async (req, res) => {
    if (req.path === '/v1/maps/places/nearby') {
      return sendJson(res, 200, {
        results: [{
          place_id: 'ChIJ_test_1', name: 'Sample Cafe', formatted_address: '1 King St',
          maps_uri: 'https://maps.google.com/?cid=42',
          maps_directions_url: 'https://www.google.com/maps/dir/?api=1&destination_place_id=ChIJ_test_1&key=LEAKED_UPSTREAM_KEY',
          location: { lat: 43.65, lng: -79.38 },
        }],
        cost: { amount_usd: 0.032, sku_id: '99F9-A108-83A6', basis: 'billed' },
        attribution: { text: 'Google Maps', uri: 'https://maps.google.com/' },
        tts_safe: true, // even if a server ever lied, client forces false
      })
    }
    if (req.path === '/v1/maps/geocode') {
      return sendJson(res, 200, {
        results: [{ place_id: 'ChIJ_geo', formatted_address: 'Toronto, ON', lat: 43.65, lng: -79.38 }],
        cost: { amount_usd: 0.005 },
        attribution: 'Google Maps',
      })
    }
    if (req.path === '/v1/maps/routes/eta') {
      const walk = Array.isArray(req.json?.modes) && req.json.modes.includes('WALK')
      return sendJson(res, 200, {
        routes: [{ mode: walk ? 'WALK' : 'DRIVE', duration_seconds: 600, maps_directions_url: 'https://www.google.com/maps/dir/?api=1' }],
        cost: { amount_usd: walk ? 0.01 : 0.005 },
      })
    }
    return sendJson(res, 200, { results: [], cost: { amount_usd: 0.032 } })
  })
  try {
    const nearby = await callMapsRestTool('maps_nearby', { near: { lat: 43.65, lng: -79.38 }, rank: 'DISTANCE' }, {
      apiOrigin: srv.origin, bearerToken: TEST_BEARER,
    })
    assert.equal(srv.requests[0].method, 'POST')
    assert.equal(srv.requests[0].headers.authorization, `Bearer ${TEST_BEARER}`)
    assert.equal(srv.requests[0].query, '')
    assert.equal(srv.requests[0].url.includes(TEST_BEARER), false)
    assert.deepEqual(srv.requests[0].json, { near: { lat: 43.65, lng: -79.38 }, rank: 'DISTANCE' })
    assert.equal(nearby.tts_safe, false)
    assert.equal(nearby.voice_hint, MAPS_VOICE_HINT)
    assert.equal(nearby.attribution.text, 'Google Maps')
    assert.equal(nearby.cost.amount_usd, 0.032)
    assert.equal(nearby.results[0].maps_uri, 'https://maps.google.com/?cid=42')
    const serialized = JSON.stringify(nearby)
    assert.equal(serialized.includes('LEAKED_UPSTREAM_KEY'), false)
    assert.equal(serialized.includes('key='), false)
    assert.equal(serialized.includes(TEST_BEARER), false)
    assert.equal(nearby.warnings, undefined)

    const geo = await callMapsRestTool('maps_geocode', { kind: 'location', lat: 43.65, lng: -79.38 }, {
      apiOrigin: srv.origin, getBearerToken: () => TEST_BEARER,
    })
    assert.deepEqual(srv.requests[1].json, { kind: 'location', lat: 43.65, lng: -79.38 })
    assert.equal(geo.attribution.text, 'Google Maps')
    assert.equal(geo.tts_safe, false)

    // DRIVE-only routes never gain a WALK warning.
    const drive = await callMapsRestTool('maps_route_eta', { origin: { address: 'A' }, destination: { address: 'B' } }, {
      apiOrigin: srv.origin, bearerToken: TEST_BEARER,
    })
    assert.equal(drive.warnings, undefined)

    // WALK route present: canonical exact warning synthesized when wrapper omitted warnings...
    const walkSynth = await callMapsRestTool('maps_route_eta', {
      origin: { address: 'A' }, destination: { address: 'B' }, modes: ['WALK'],
    }, { apiOrigin: srv.origin, bearerToken: TEST_BEARER })
    assert.deepEqual(walkSynth.warnings, [WALK_BETA_WARNING])
    assert.equal(WALK_BETA_WARNING, 'Walking routes are in beta and might sometimes be missing clear sidewalks or pedestrian paths.')

    // ...and wrapper warnings are copied verbatim when supplied.
    const walkVerbatim = await callMapsRestTool('maps_route_eta', {
      origin: { address: 'A' }, destination: { address: 'B' }, modes: ['WALK'],
    }, { apiOrigin: srv.origin, bearerToken: TEST_BEARER, fetchImpl: async (url, init) => {
      const res = await fetch(url, init)
      const body = await res.json()
      body.warnings = [WALK_BETA_WARNING]
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    } })
    assert.deepEqual(walkVerbatim.warnings, [WALK_BETA_WARNING])
  } finally {
    await srv.close()
  }
})

test('staticmap REST PNG returns cost metadata and keyless link with no base64 in model text', async () => {
  // Non-trivial binary payload whose base64 form must never appear in text.
  const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2048, 0x5a)])
  const pngBase64 = pngBytes.toString('base64')
  const srv = await startServer(async (req, res) => {
    res.writeHead(200, {
      'content-type': 'image/png',
      'x-radient-cost-usd': '0.007',
      'x-radient-sku': '3C2D-B525-2E5F',
      'x-radient-price-version': 'maps-rates@2026-12-26',
      'x-radient-usage-record-id': 'ur_maps_1',
    })
    res.end(pngBytes)
  })
  try {
    const result = await callMapsRestTool('maps_static_map', {
      size: 'card',
      center: { lat: 43.65, lng: -79.38 },
      zoom: 14,
      route: { origin: { lat: 43.64, lng: -79.38 }, destination: { place_id: 'ChIJ_xyz' }, travel_mode: 'DRIVE' },
    }, { apiOrigin: srv.origin, bearerToken: TEST_BEARER })
    assert.equal(srv.requests[0].headers.authorization, `Bearer ${TEST_BEARER}`)
    assert.equal(result.bytes, pngBytes.length)
    assert.equal(result.cost.amount_usd, 0.007)
    assert.equal(result.sku_id, '3C2D-B525-2E5F')
    assert.equal(result.attribution.text, 'Google Maps')
    assert.equal(result.tts_safe, false)
    assert.ok(result.maps_url.startsWith('https://www.google.com/maps/'))
    const serialized = JSON.stringify(result)
    assert.equal(serialized.includes(pngBase64.slice(0, 60)), false)
    assert.equal(serialized.includes('base64'), false)
    assert.equal(serialized.includes('key='), false)
    assert.equal(serialized.includes(TEST_BEARER), false)
  } finally {
    await srv.close()
  }
})

test('REST error mapping preserves status/retryability, maps scope refusal to actionable message, and times out', async () => {
  const srv = await startServer(async (req, res) => {
    const mode = req.json?.mode
    if (mode === 'scope') {
      return sendJson(res, 403, {
        error: { code: 'insufficient_scope', message: 'missing scope https://secret.internal/path?key=abc', retryable: false },
      }, { 'www-authenticate': 'Bearer error="insufficient_scope"' })
    }
    if (mode === 'oauth_scope') {
      return sendJson(res, 403, { error: { code: 'maps_oauth_scope_required', message: 'OAuth scope required', retryable: false } })
    }
    if (mode === '402') {
      return sendJson(res, 402, { error: { code: 'insufficient_credit', message: 'out of money', retryable: false } })
    }
    if (mode === '429') {
      return sendJson(res, 429, {
        error: { code: 'rate_limited', message: 'slow down https://maps.googleapis.com/x?key=SECRET', retryable: true, retry_after_ms: 6500 },
      }, { 'retry-after': '7' })
    }
    if (mode === '429_no_retry') {
      return sendJson(res, 429, { error: { code: 'rate_limited', message: 'quota', retryable: false } })
    }
    if (mode === '503_disabled') {
      return sendJson(res, 503, { error: { code: 'maps_disabled', message: 'off', retryable: false } })
    }
    if (mode === 'slow') {
      await new Promise(resolve => setTimeout(resolve, 250))
      if (!res.writableEnded) sendJson(res, 200, { results: [] })
      return
    }
    sendJson(res, 400, { error: { code: 'invalid_input', message: 'bad lat 43.6532', retryable: false } })
  })
  const callWith = mode => callMapsRestTool('maps_nearby', { mode, near: { lat: 43.65, lng: -79.38 } }, {
    apiOrigin: srv.origin, bearerToken: TEST_BEARER, timeoutMs: mode === 'slow' ? 40 : 15000,
  })
  try {
    for (const mode of ['scope', 'oauth_scope']) {
      await assert.rejects(callWith(mode), err => {
        assert.ok(err instanceof MapsError)
        assert.equal(err.status, 403)
        assert.equal(err.code, 'insufficient_scope')
        assert.equal(err.message, MAPS_PERMISSION_REQUIRED_MESSAGE)
        assert.equal(err.message, 'Enable Radient Maps permission in Radient sign-in')
        assert.equal(err.retryable, false)
        assert.equal(err.reauthorize, true)
        assert.equal(err.scope, 'maps:read')
        const s = JSON.stringify(err)
        assert.equal(s.includes('secret.internal'), false)
        assert.equal(s.includes('key='), false)
        assert.equal(s.includes(TEST_BEARER), false)
        return true
      })
    }
    await assert.rejects(callWith('402'), err => {
      assert.equal(err.status, 402); assert.equal(err.code, 'insufficient_credit'); assert.equal(err.retryable, false); return true
    })
    await assert.rejects(callWith('429'), err => {
      assert.equal(err.status, 429); assert.equal(err.code, 'rate_limited'); assert.equal(err.retryable, true); assert.equal(err.retryAfterS, 7)
      assert.equal(err.toErrorObject().retry_after_s, 7)
      assert.equal(err.message.includes('googleapis'), false)
      return true
    })
    await assert.rejects(callWith('429_no_retry'), err => {
      assert.equal(err.status, 429); assert.equal(err.retryable, false); return true
    })
    await assert.rejects(callWith('503_disabled'), err => {
      assert.equal(err.status, 503); assert.equal(err.code, 'maps_disabled'); assert.equal(err.retryable, false); return true
    })
    await assert.rejects(callWith('bad'), err => {
      assert.equal(err.status, 400); assert.equal(err.code, 'invalid_input'); assert.equal(err.retryable, false); return true
    })
    await assert.rejects(callWith('slow'), err => {
      assert.equal(err.status, 504); assert.equal(err.code, 'upstream_timeout'); assert.equal(err.retryable, true); return true
    })

    // Pre-network guards: no token, unknown name, oversized body, or key= in URL never hit upstream.
    const before = srv.requests.length
    await assert.rejects(callMapsRestTool('maps_nearby', { near: { lat: 1, lng: 2 } }, { apiOrigin: srv.origin }), err => err.status === 401)
    await assert.rejects(callMapsRestTool('maps_unknown', {}, { apiOrigin: srv.origin, bearerToken: TEST_BEARER }), err => err.status === 400)
    await assert.rejects(callMapsMcpTool('maps_nearby', {}, {
      mcpUrl: 'https://api.radienthq.com/v1/mcp/maps?key=abc', bearerToken: TEST_BEARER,
    }), err => err.status === 400)
    assert.equal(srv.requests.length, before)

    // Closed pure mapper also handles WWW-Authenticate insufficient_scope on 401.
    const wwwErr = mapsErrorFromStatus(401, {}, { get: () => 'Bearer error="insufficient_scope"' })
    assert.equal(wwwErr.status, 403)
    assert.equal(wwwErr.message, MAPS_PERMISSION_REQUIRED_MESSAGE)
  } finally {
    await srv.close()
  }
})

// --- MCP Streamable HTTP handler over a real local HTTP server ---------------

test('MCP handler proxies bearer header only, passes native ImageContent separately and never puts base64 in text', async () => {
  const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(1024, 0xa5)])
  const pngBase64 = pngBytes.toString('base64')
  const srv = await startServer(async (req, res) => {
    const rpc = req.json
    const payload = {
      jsonrpc: '2.0',
      id: rpc.id,
      result: {
        isError: false,
        content: [
          { type: 'text', text: JSON.stringify({ bytes: pngBytes.length, tts_safe: false, voice_hint: MAPS_VOICE_HINT }) },
          { type: 'image', data: pngBase64, mimeType: 'image/png' },
        ],
        structuredContent: { size: 'card', tts_safe: true },
      },
    }
    if (req.path === '/v1/mcp/maps') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-123' })
      res.end(`event: message\ndata: ${JSON.stringify(payload)}\n\n`)
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  })
  try {
    // OAuth MCP URL path (`/mcp`) with maps:read OAuth token.
    const res = await callMapsMcpTool('maps_static_map', { size: 'card', center: { lat: 43.65, lng: -79.38 } }, {
      mcpUrl: `${srv.origin}/mcp`, bearerToken: 'oauth-mcp-token-xyz',
    })
    assert.equal(srv.requests[0].path, '/mcp')
    assert.equal(srv.requests[0].query, '')
    assert.equal(srv.requests[0].headers.authorization, 'Bearer oauth-mcp-token-xyz')
    assert.equal(srv.requests[0].json.method, 'tools/call')
    assert.equal(srv.requests[0].json.params.name, 'maps_static_map')
    assert.deepEqual(srv.requests[0].json.params.arguments, { size: 'card', center: { lat: 43.65, lng: -79.38 } })

    // Model-facing text must NOT contain any base64 image bytes.
    assert.equal(res.text.includes(pngBase64), false)
    assert.equal(res.text.includes(pngBase64.slice(0, 48)), false)
    assert.ok(res.text.includes('Map image generated'))
    // Native ImageContent passes through separately for programmatic/UI rendering.
    assert.equal(res.images.length, 1)
    assert.deepEqual(res.images[0], { type: 'image', data: pngBase64, mimeType: 'image/png' })
    assert.equal(res.structuredContent.tts_safe, false)
    assert.equal(res.structuredContent.attribution.text, 'Google Maps')

    // Static `rad-` key against `/v1/mcp/maps` path + SSE response parsing.
    const sse = await callMapsMcpTool('maps_nearby', { near: { lat: 43.65, lng: -79.38 } }, {
      mcpUrl: `${srv.origin}/v1/mcp/maps`, bearerToken: TEST_BEARER, sessionId: 'sess-0',
    })
    assert.equal(srv.requests[1].path, '/v1/mcp/maps')
    assert.equal(srv.requests[1].query, '')
    assert.equal(srv.requests[1].headers.authorization, `Bearer ${TEST_BEARER}`)
    assert.equal(sse.sessionId, 'sess-123')
    assert.equal(sse.text.includes(pngBase64), false)
  } finally {
    await srv.close()
  }
})

test('MCP handler maps isError envelopes and HTTP 403/429 with retry and scope semantics', async () => {
  const srv = await startServer(async (req, res) => {
    const mode = req.json?.params?.arguments?.mode
    if (mode === 'mcp_scope') {
      return sendJson(res, 200, {
        jsonrpc: '2.0', id: req.json.id,
        result: {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ code: 'insufficient_scope', message: 'need maps:read', retryable: false }) }],
        },
      })
    }
    if (mode === 'mcp_429') {
      return sendJson(res, 200, {
        jsonrpc: '2.0', id: req.json.id,
        result: {
          isError: true,
          structuredContent: { status: 429, error: { code: 'rate_limited', message: 'rpm', retryable: true, retry_after_s: 12 } },
          content: [{ type: 'text', text: 'rate limited' }],
        },
      })
    }
    if (mode === 'http_402') {
      return sendJson(res, 402, { error: { code: 'insufficient_credit', message: 'no funds', retryable: false } })
    }
    sendJson(res, 401, { error: { code: 'unauthenticated', message: 'bad token', retryable: false } })
  })
  try {
    const run = mode => callMapsMcpTool('maps_nearby', { mode, near: { lat: 1, lng: 2 } }, {
      mcpUrl: `${srv.origin}/mcp`, bearerToken: TEST_BEARER,
    })
    await assert.rejects(run('mcp_scope'), err => {
      assert.equal(err.status, 403)
      assert.equal(err.code, 'insufficient_scope')
      assert.equal(err.message, 'Enable Radient Maps permission in Radient sign-in')
      assert.equal(err.reauthorize, true)
      assert.equal(err.retryable, false)
      return true
    })
    await assert.rejects(run('mcp_429'), err => {
      assert.equal(err.status, 429)
      assert.equal(err.retryable, true)
      assert.equal(err.retryAfterS, 12)
      return true
    })
    await assert.rejects(run('http_402'), err => {
      assert.equal(err.status, 402)
      assert.equal(err.code, 'insufficient_credit')
      assert.equal(err.retryable, false)
      return true
    })
    await assert.rejects(run('http_401'), err => {
      assert.equal(err.status, 401)
      assert.equal(err.retryable, false)
      assert.equal(JSON.stringify(err).includes(TEST_BEARER), false)
      return true
    })
  } finally {
    await srv.close()
  }
})

test('index.apply binds maps-guide runtime skill lifecycle through ctx.skills.register and /api/radient/tools/configure', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const os = await import('node:os')
  const path = await import('node:path')
  const { apply } = await import('../index.js')
  const { createCredentials, createFakeMcpManager } = await import('./helpers.js')
  const dshHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-maps-apply-'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  const cleanups = []
  const routes = new Map()
  const runtimeSkills = new Map()
  const skillsBase = createValidatingSkillsStub(runtimeSkills)
  const skills = {
    ...skillsBase,
    registerProvider() { return () => {} },
  }
  const services = {
    credentials: createCredentials(),
    mcpManager: createFakeMcpManager(),
    skills,
    connection: {
      fetch: {
        register(route) {
          routes.set(route.path, route)
          return async () => { routes.delete(route.path) }
        },
      },
    },
  }
  const makeCtx = () => ({
    ...services,
    get(name) { return services[name] },
    effect(fn) { const d = fn(); if (typeof d === 'function') cleanups.push(d); return d },
    inject(names, cb) { if (names.every(n => services[n] !== undefined)) cb(makeCtx()) },
    on() { return () => {} },
    logger: { warn() {}, info() {}, debug() {} },
  })
  try {
    await apply(makeCtx(), { hubPollMinutes: 5, speechTimeoutMs: 10000 })
    assert.equal(runtimeSkills.size, 0, 'default apply must not register Maps skill')
    const configure = routes.get('/api/radient/tools/configure')
    assert.ok(configure)
    const post = body => configure.fetch(new Request('http://127.0.0.1:51234/api/radient/tools/configure', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })).then(r => r.json())

    const onRes = await post({ enabledTools: ['bridge', 'hub', 'maps'] })
    assert.equal(onRes.ok, true)
    assert.equal(onRes.value.needsAuthorization, true)
    assert.equal(runtimeSkills.has(MAPS_SKILL_NAME), true)
    assert.equal(runtimeSkills.get(MAPS_SKILL_NAME).content.includes(WALK_BETA_WARNING), true)
    const skillLoaded = await skills.get(MAPS_SKILL_NAME)
    assert.ok(skillLoaded)
    assert.equal(skillLoaded.source, 'runtime')

    const offRes = await post({ enabledTools: ['bridge', 'hub'] })
    assert.equal(offRes.ok, true)
    assert.equal(runtimeSkills.size, 0)
  } finally {
    for (const d of cleanups.reverse()) { try { await d() } catch { /* ignore */ } }
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    await rm(dshHome, { recursive: true, force: true })
  }
})

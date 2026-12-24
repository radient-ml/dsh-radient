import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { apply } from '../index.js'
import { createCredentials, createFakeMcpManager, createFakeSpeech } from './helpers.js'

test('index.apply wires routes, MCP, speech and skills providers through injected contexts', async () => {
  const dshHome = await mkdtemp(path.join(os.tmpdir(), 'dsh-radient-wiring-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dshHome
  const cleanups = []
  const routes = new Map()
  const registeredRoutes = []
  const credentials = createCredentials()
  const mcpManager = createFakeMcpManager()
  const speech = {
    ...createFakeSpeech(),
    providers: [],
    register(provider) {
      this.providers.push(provider)
      return async () => { this.providers = this.providers.filter(item => item !== provider) }
    },
  }
  const skills = {
    providers: [],
    registerProvider(create) {
      const control = { signal: new AbortController().signal, invalidate() {} }
      const provider = create(control)
      this.providers.push(provider)
      return () => { this.providers = this.providers.filter(item => item !== provider) }
    },
  }
  const connection = {
    fetch: {
      register(route) {
        registeredRoutes.push(route)
        routes.set(route.path, route)
        return async () => { routes.delete(route.path) }
      },
    },
  }
  const services = { credentials, mcpManager, speechToText: speech, skills, connection }
  const makeCtx = () => ({
    ...services,
    get(name) { return services[name] },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    inject(_names, callback) { callback(makeCtx()) },
    on() { return () => {} },
    logger: { warn() {}, info() {}, debug() {} },
  })

  try {
    await apply(makeCtx(), { hubPollMinutes: 5, speechTimeoutMs: 10000 })
    assert.equal(registeredRoutes.length, 25)
    for (const route of registeredRoutes) {
      assert.equal(route.requestBody, 'buffered')
      assert.equal(route.methods.length, 1)
      assert.equal(typeof route.fetch, 'function')
      assert.ok(route.path.startsWith('/api/radient/'))
    }
    const stateRoute = registeredRoutes.find(route => route.path === '/api/radient/state')
    const response = await stateRoute.fetch(new Request('http://127.0.0.1:51234/api/radient/state', { method: 'GET' }))
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    assert.equal(body.value.tools.enabledTools.includes('bridge'), true)
    assert.equal(body.value.tools.enabledTools.includes('hub'), true)

    assert.ok(mcpManager.calls.some(item => item.op === 'register' && item.name === 'radient'))
    const mcpRegister = mcpManager.calls.find(item => item.op === 'register' && item.name === 'radient')
    assert.equal(mcpRegister.entry.oauth.clientId, 'dsh-radient-mcp')
    assert.equal(speech.providers.length, 1)
    assert.equal(speech.providers[0].info.id, 'radient-voice-lock')
    assert.equal(speech.providers[0].info.location, 'cloud')
    assert.ok(speech.providers[0].info.languages.includes('auto'))
    assert.equal(skills.providers.length, 1)
    assert.equal(skills.providers[0].name, 'radient-hub')
    assert.deepEqual(await skills.providers[0].list(), [])
  } finally {
    for (const dispose of cleanups.reverse()) {
      try { await dispose() } catch { /* ignore teardown in the test harness */ }
    }
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    await rm(dshHome, { recursive: true, force: true })
  }
})

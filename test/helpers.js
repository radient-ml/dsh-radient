import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { RadientHost } from '../src/host.js'

export const NOW = 1700000000000

export function accountPayload(overrides = {}) {
  return {
    format: 'radient-dsh-account-v1',
    clientId: 'dsh-radient',
    accessToken: 'access-token-1',
    refreshToken: 'refresh-token-1',
    accessTokenExpiresAt: NOW + 60 * 60 * 1000,
    scope: 'openid profile email offline_access',
    issuer: 'https://api.radienthq.com',
    ...overrides,
  }
}

export function seedAccount(credentials, overrides = {}, now = NOW) {
  credentials.records.set('dsh-radient/account', {
    kind: 'grant',
    payload: accountPayload({ accessTokenExpiresAt: now + 60 * 60 * 1000, ...overrides }),
  })
}

/** In-memory credential seam with serialized read-modify-write, like the real one. */
export function createCredentials() {
  const records = new Map()
  let chain = Promise.resolve()
  return {
    records,
    async readRecord(key) { return records.get(key) },
    modifyRecord(key, mutate) {
      const run = chain.then(async () => {
        const current = records.get(key)
        const next = await mutate(current)
        if (next !== undefined) records.set(key, next)
        return next === undefined ? current : next
      })
      chain = run.then(() => {}, () => {})
      return run
    },
    async deleteRecord(key) { records.delete(key) },
    async describeRecord(key) {
      const record = records.get(key)
      return { configured: Boolean(record), kind: record?.kind, writable: true }
    },
    async listRecords() { return [...records.keys()].map(key => ({ key })) },
  }
}

export function createFakeWebServer(origin = 'http://127.0.0.1:51234') {
  return { getOrigin: () => origin }
}

export function createFakeSpeech(selection = { mode: 'auto', providerId: 'deepseek', language: 'en' }) {
  const state = { selection: { ...selection }, configured: [] }
  return {
    state,
    snapshot() { return { selection: { ...state.selection }, providers: [] } },
    async configure(patch) {
      state.configured.push({ ...patch })
      if (patch.providerId !== undefined) {
        state.selection = {
          mode: patch.providerId === 'auto' ? 'auto' : 'explicit',
          providerId: patch.providerId === 'auto' ? state.selection.providerId : patch.providerId,
          language: patch.language ?? state.selection.language,
        }
      } else if (patch.language !== undefined) {
        state.selection.language = patch.language
      }
    },
  }
}

export function createFakeMcpManager({ status = { state: 'waiting-authorization', reason: 'missing', lastError: 'authorize' } } = {}) {
  const calls = []
  let row = { name: 'radient', configured: true, status }
  return {
    calls,
    rows: [row],
    list() { return this.rows },
    register(name, entry) {
      calls.push({ op: 'register', name, entry })
      this.rows = [{
        name, configured: true, status,
        authorization: { id: 'attempt-1', phase: 'waiting-browser', authorizationUrl: 'https://console.example/auth' },
      }]
      return () => { calls.push({ op: 'dispose' }); this.rows = [] }
    },
    async startAuthorization(name) {
      calls.push({ op: 'startAuthorization', name })
      return { id: 'attempt-1', phase: 'waiting-browser', authorizationUrl: 'https://console.example/auth' }
    },
    async cancelAuthorization(name, id) { calls.push({ op: 'cancelAuthorization', name, id }) },
    async signOut(name) { calls.push({ op: 'signOut', name }); this.rows = [] },
  }
}

/**
 * Create a Host over a temporary DSH home and a tiny service-backed context.
 * No timers are started; tests drive the host directly.
 */
export async function createHost(options = {}) {
  const dshHome = options.dshHome ?? await mkdtemp(path.join(os.tmpdir(), 'dsh-radient-test-'))
  const credentials = options.credentials ?? createCredentials()
  if (options.seed !== false) seedAccount(credentials, options.account ?? {}, options.now ?? NOW)
  const services = {
    credentials,
    ...(options.webServer ? { webServer: options.webServer } : {}),
    ...(options.speechToText ? { speechToText: options.speechToText } : {}),
    ...(options.mcpManager ? { mcpManager: options.mcpManager } : {}),
    ...(options.skills ? { skills: options.skills } : {}),
  }
  const requestListeners = new Set()
  const ctx = {
    get(name) { return services[name] },
    on(event, handler) {
      if (event !== 'webserver/request') return () => {}
      requestListeners.add(handler)
      return () => { requestListeners.delete(handler) }
    },
    logger: { warn() {}, info() {}, debug() {} },
  }
  const now = options.now ?? NOW
  const fetchImpl = options.fetchImpl ?? (async () => { throw new Error('unexpected network request in test') })
  const host = new RadientHost({
    ctx,
    config: options.config ?? { hubPollMinutes: 5, speechTimeoutMs: 10000 },
    dshHome,
    fetchImpl,
    now: () => now,
    openExternalImpl: options.openExternalImpl,
    dshVersion: options.dshVersion ?? '0.3.0-rc.5',
    surface: options.surface ?? 'desktop',
  })
  await host.init()
  return {
    host,
    ctx,
    credentials,
    dshHome,
    requestListeners,
    now,
    async cleanup() {
      await host.dispose()
      await rm(dshHome, { recursive: true, force: true })
    },
  }
}

export function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

export function apiSuccess(result) {
  return jsonResponse({ msg: 'ok', result })
}

export function makeRequest(path, { method = 'POST', body } = {}) {
  return new Request(`http://127.0.0.1:51234/api/radient/${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
}

/** Call a route through the real dispatcher and unwrap the JSON envelope. */
export async function call(host, path, options = {}) {
  const response = await host.dispatch(makeRequest(path, options))
  return { status: response.status, body: await response.json() }
}

export function fakeResponse() {
  return {
    headersSent: false,
    writableEnded: false,
    statusCode: null,
    headers: null,
    body: '',
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = headers
      this.headersSent = true
      return this
    },
    end(body) { this.body = String(body ?? ''); this.writableEnded = true; return this },
  }
}

/**
 * The Radient host: account OAuth, owner-only `/api/radient/*` routes,
 * Radient MCP tools, Voice Lock, and the Agent Hub skills library.
 *
 * Security invariants this file enforces:
 *  - tokens exist only in the DSH credentials record / memory, never in state,
 *    errors, logs, or files; `mcp-client/radient` is never read here;
 *  - account callbacks are a temporary `webserver/request` listener for one
 *    active attempt and match one exact loopback origin + `/callback`;
 *  - every upstream call is bounded with AbortSignal and its response body is
 *    treated as untrusted (only named safe fields are projected);
 *  - Hub file paths and caps are validated before anything is written, with
 *    staging + atomic rename and local-edit-safe baseline hashing.
 */
import { mkdir, lstat, open as openFileHandle, readdir, readFile, rename, rm, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import {
  ACCOUNT_CREDENTIAL_KEY, ACCOUNT_FORMAT, ACCOUNT_SCOPE, API_ORIGIN, AUTH_ATTEMPT_TTL_MS,
  BODY_LIMITS, CLIENT_ID, GUARD_CONSENT_DOMAIN, GUARD_CREDENTIAL_FORMAT, GUARD_CREDENTIAL_KEY, GUARD_LIMITS,
  MCP_CLIENT_ID, MCP_CREDENTIAL_KEY,
  MCP_SERVER_NAME, MCP_TOOL_LOADING, MCP_URL, READ_TIMEOUT_MS, REFRESH_SKEW_MS, REVOKE_TIMEOUT_MS,
  REVOKE_URL, TOKEN_URL, TOOL_IDS, VOICE_LIMITS, VOICE_MODEL, VOICE_PROVIDER_ID, WRITE_TIMEOUT_MS,
  normalizeEnabledTools, normalizeConfig, scopesForTools,
} from './constants.js'
import {
  MAPS_DSH_PUBLIC_TOOL_NAMES, MAPS_GROUP_ID, MapsError,
  callMapsMcpTool, callMapsRestTool, isMapsToolName, mapsToolDescriptors,
} from './maps.js'
import { MAPS_GUIDE_SKILL } from './maps-guide.js'
import { buildOverview, mapMe } from './account.js'
import {
  buildAuthorizeUrl, callbackRedirectUri, createAttemptId, createPkcePair, createState,
  isLoopbackOrigin, matchesCallbackRequest, validateCallback,
} from './pkce.js'
import {
  createHubSkillProvider, deriveInstalledName, hubSkillDir, hubPathProblem, isKebabName, mapHubDetail,
  mapHubRow, sha256Hex, treeHashFromBaseline, validateSkillFiles,
} from './hub.js'
import {
  createVoiceProvider, evaluateVoiceLockResponse, mapVoiceConsent, mapVoiceProfile, mapVoiceTest,
  speechError, wavAudioSeconds,
} from './voice.js'
import { openStore, normalizeGlobalState } from './store.js'
import {
  buildGuardConsentPayload, buildGuardTraceEnvelope, canonicalGuardEnvelopeBytes, detectDshRuntimeVersion,
  detectGuardSurface, generateGuardInstallKey, guardDeviceName, guardPublicKeyMatchesPrivate,
  guardPublicKeyToKeyId, GUARD_STOP_CODES, isValidGuardTrace, normalizeGuardBinding, normalizeGuardStatus,
  projectGuardEvent, reduceGuardTrace, signGuardEnvelope,
} from './guard.js'
import {
  SafeError, apiErrorFromResponse, assertKeys, decodeBase64Strict,
  errorResponse, isAbortLike, isPlainObject, jsonResponse, okResponse, readJsonBody, requireBoolean,
  requireString, safeErrorBody, toSafeError, toSafeText, unwrapApiResult,
} from './util.js'

const SIGN_IN_MESSAGE = 'Sign in to Radient to continue.'
const ROUTE_PREFIX = '/api/radient/'
const MAPS_PUBLIC_TOOL_SET = new Set(MAPS_DSH_PUBLIC_TOOL_NAMES)

export function parseAccountPayload(record) {
  if (!record || record.kind !== 'grant' || !record.payload || typeof record.payload !== 'object') return null
  const p = record.payload
  if (p.format !== ACCOUNT_FORMAT) return null
  if (typeof p.accessToken !== 'string' || !p.accessToken) return null
  if (typeof p.refreshToken !== 'string' || !p.refreshToken) return null
  if (typeof p.accessTokenExpiresAt !== 'number' || !Number.isFinite(p.accessTokenExpiresAt)) return null
  if (typeof p.clientId !== 'string' || typeof p.scope !== 'string' || typeof p.issuer !== 'string') return null
  return p
}

const AUTH_PAGES = {
  success: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Radient sign-in</title></head>'
    + '<body><main><h1>You are signed in to Radient</h1><p>You can return to DeepSeek Harness and close this window.</p></main></body></html>',
  cancelled: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Radient sign-in</title></head>'
    + '<body><main><h1>Radient sign-in was cancelled</h1><p>You can close this window and try again from DeepSeek Harness.</p></main></body></html>',
  failed: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Radient sign-in</title></head>'
    + '<body><main><h1>Radient sign-in did not complete</h1><p>Close this window and start again from DeepSeek Harness.</p></main></body></html>',
  expired: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Radient sign-in</title></head>'
    + '<body><main><h1>This Radient sign-in expired</h1><p>Close this window and start again from DeepSeek Harness.</p></main></body></html>',
}

function htmlPageResponse(response, status, page) {
  if (response.headersSent || response.writableEnded) return
  const body = AUTH_PAGES[page] ?? AUTH_PAGES.failed
  response.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-length': String(Buffer.byteLength(body)),
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  })
  response.end(body)
}

export class RadientHost {
  constructor({ ctx, config, dshHome, fetchImpl, now, logger, openExternalImpl, dshVersion, surface } = {}) {
    this.ctx = ctx
    this.config = normalizeConfig(config)
    this.dshHome = dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    this.hubSkillsRoot = path.join(this.dshHome, 'data', 'dsh-radient', 'hub', 'skills')
    this.fetchImpl = fetchImpl || globalThis.fetch
    this.now = now || (() => Date.now())
    this.openExternalImpl = typeof openExternalImpl === 'function' ? openExternalImpl : null
    this.logger = logger || (() => { try { return ctx?.logger } catch { return undefined } })()
    this.global = normalizeGlobalState(undefined)
    this.store = null
    this.signedIn = false
    this.accountProfile = null
    this.membershipsCache = []
    this.voiceProfiles = null
    this.voiceRefreshPromise = null
    this.voiceListeners = new Set()
    this.authAttempt = null
    this.refreshPromise = null
    this.mcpRegistration = null
    this.mcpLastError = null
    this.hubControl = null
    this.skillsService = null
    this.mapsSkillDispose = null
    this.mapsSkillActive = false
    this.mapsToolGuardDispose = null
    this.mapsGuardBlockedWhileDisabled = false
    this.pendingScopeSnapshot = null
    this.syncing = false
    this.syncChain = Promise.resolve()
    this.pollTimer = null
    this.initialSyncTimer = null
    this.disposed = false
    this.voiceRefreshStarted = false
    this.dshVersion = dshVersion === undefined ? detectDshRuntimeVersion() : (dshVersion || null)
    const profileContext = this.service('profileContext')
    this.guardSurface = surface || detectGuardSurface(process.env, {
      profileName: profileContext && typeof profileContext.name === 'string' ? profileContext.name : undefined,
      electron: Boolean(process.versions && process.versions.electron),
      execPath: process.execPath,
    })
    this.guardResumePromise = null
    this.guardView = null
    this.guardCredential = null
    this.guardPending = []
    this.guardPendingChain = Promise.resolve()
    this.guardFlushPromise = null
    this.guardFlushTimer = null
    this.guardFlushFailures = 0
    this.guardConsentBusy = false
    this.guardTurns = new Map()
    this.routeTable = this.buildRoutes()
  }

  // --------------------------------------------------------------------- services

  service(name) {
    try {
      if (this.ctx && typeof this.ctx.get === 'function') {
        const value = this.ctx.get(name)
        if (value !== undefined) return value
      }
    } catch { /* absent service */ }
    try { return this.ctx?.[name] } catch { return undefined }
  }

  credentials() {
    const creds = this.service('credentials')
    return creds && typeof creds === 'object' ? creds : undefined
  }

  // --------------------------------------------------------------------- lifecycle

  async init() {
    const storageDomain = this.service('storageDomain')
    this.store = await openStore({ storageDomain, dshHome: this.dshHome, logger: this.logger })
    this.global = normalizeGlobalState(this.store.getGlobal())
    this.guardPending = [...this.global.guard.pending]
    await this.refreshSignedIn()
    this.guardCredential = await this.readGuardCredential()
    if (this.signedIn) {
      this.refreshVoiceProfiles().catch(() => {})
      await this.guardResumeAfterSignIn()
    }
  }

  startBackgroundSync() {
    if (this.initialSyncTimer || this.pollTimer || this.disposed) return
    const initial = setTimeout(() => { this.backgroundSync() }, 1500)
    initial.unref?.()
    this.initialSyncTimer = initial
    this.pollTimer = setInterval(() => { this.backgroundSync() }, this.config.hubPollMinutes * 60 * 1000)
    this.pollTimer.unref?.()
  }

  stopBackgroundSync() {
    if (this.initialSyncTimer) clearTimeout(this.initialSyncTimer)
    if (this.pollTimer) clearInterval(this.pollTimer)
    this.initialSyncTimer = null
    this.pollTimer = null
  }

  backgroundSync() {
    if (this.disposed || this.syncing) return
    void this.hubSync({}).catch(() => {})
  }

  async dispose() {
    if (this.disposed) return
    this.disposed = true
    this.stopBackgroundSync()
    this.guardFlushTimerClear()
    this.guardTurns.clear()
    if (this.authAttempt) this.cleanupAuthAttempt(this.authAttempt)
    this.disposeMcpRegistration()
    this.disposeMapsSkill()
    this.disposeMapsToolGuard()
    try { await this.restoreVoiceSelectionIfOurs() } catch { /* best effort */ }
    try {
      if (this.global.voice.enabled) {
        await this.writeGlobal(global => ({
          ...global,
          voice: { ...global.voice, enabled: false, voiceLockEnabled: false, previousSelection: null },
        }))
      }
    } catch { /* store may already be closing */ }
    this.voiceListeners.clear()
    try { await this.store?.close?.() } catch { /* ignore */ }
  }

  // --------------------------------------------------------------------- storage helpers

  async writeGlobal(mutator) {
    const previousTenantId = this.global.selectedTenantId
    const next = await this.store.updateGlobal(current => mutator(normalizeGlobalState(current)))
    this.global = normalizeGlobalState(next)
    // The selected organization is part of the Guard consent identity. Reset
    // any in-memory live binding, pending queue and decline whenever a write
    // (accountSelect, ensureDefaultTenant or sign-out) moves it.
    if (previousTenantId !== this.global.selectedTenantId) await this.guardResetForAccount()
    return this.global
  }

  listHubLinks() {
    return this.store ? this.store.listLinks() : []
  }

  projectLink(link) {
    return {
      id: link.id,
      kind: link.kind,
      visibility: link.visibility,
      tenantId: link.tenantId ?? null,
      hubId: link.hubId,
      installedName: link.installedName,
      title: link.title,
      subscribe: link.subscribe === true,
      autoPush: link.autoPush === true,
      state: link.state,
      revision: link.revision,
      lastCheckedAt: link.lastCheckedAt ?? null,
      lastError: link.lastError ?? null,
    }
  }

  invalidateSkills() {
    try { this.hubControl?.invalidate?.() } catch { /* ignore */ }
  }

  // --------------------------------------------------------------------- account credential + refresh

  async readAccountRecord() {
    const creds = this.credentials()
    if (!creds || typeof creds.readRecord !== 'function') return null
    try {
      const record = await creds.readRecord(ACCOUNT_CREDENTIAL_KEY)
      return parseAccountPayload(record)
    } catch {
      return null
    }
  }

  async refreshSignedIn() {
    const payload = await this.readAccountRecord()
    this.signedIn = Boolean(payload)
    return payload
  }

  async getAccessToken() {
    let payload = await this.readAccountRecord()
    if (!payload) {
      this.signedIn = false
      throw new SafeError(401, 'sign_in_required', SIGN_IN_MESSAGE)
    }
    this.signedIn = true
    if (payload.accessTokenExpiresAt <= this.now() + REFRESH_SKEW_MS) {
      payload = await this.refreshAccessToken(false)
    }
    return payload.accessToken
  }

  async refreshAccessToken(force = false) {
    if (this.refreshPromise) return this.refreshPromise
    let promise
    promise = this._refreshAccessToken(force).finally(() => {
      if (this.refreshPromise === promise) this.refreshPromise = null
    })
    this.refreshPromise = promise
    return promise
  }

  async _refreshAccessToken(force) {
    const creds = this.credentials()
    if (!creds || typeof creds.modifyRecord !== 'function') {
      throw new SafeError(401, 'sign_in_required', SIGN_IN_MESSAGE)
    }
    let outcome = { kind: 'missing' }
    try {
      await creds.modifyRecord(ACCOUNT_CREDENTIAL_KEY, async (current) => {
        const payload = parseAccountPayload(current)
        if (!payload) { outcome = { kind: 'missing' }; return undefined }
        if (!force && payload.accessTokenExpiresAt > this.now() + REFRESH_SKEW_MS) {
          outcome = { kind: 'ok', payload }
          return undefined
        }
        let response
        try {
          response = await this.fetchImpl(TOKEN_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify({ grant_type: 'refresh_token', client_id: CLIENT_ID, refresh_token: payload.refreshToken }),
            signal: AbortSignal.timeout(READ_TIMEOUT_MS),
            redirect: 'error',
          })
        } catch {
          outcome = { kind: 'network' }
          return undefined
        }
        if (response.status === 400 || response.status === 401) {
          outcome = { kind: 'invalid' }
          return undefined
        }
        if (!response.ok) { outcome = { kind: 'http' }; return undefined }
        let body
        try { body = await response.json() } catch { outcome = { kind: 'malformed' }; return undefined }
        if (!body || typeof body.access_token !== 'string' || !body.access_token) {
          outcome = { kind: 'malformed' }
          return undefined
        }
        const expiresIn = Number(body.expires_in)
        const next = {
          ...payload,
          accessToken: body.access_token,
          refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : payload.refreshToken,
          accessTokenExpiresAt: this.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
          scope: typeof body.scope === 'string' && body.scope ? body.scope : payload.scope,
        }
        outcome = { kind: 'ok', payload: next }
        return { kind: 'grant', payload: next }
      })
    } catch {
      outcome = { kind: 'storage' }
    }
    if (outcome.kind === 'ok') {
      this.signedIn = true
      return outcome.payload
    }
    if (outcome.kind === 'invalid' || outcome.kind === 'missing') {
      await this.handleAuthInvalidated()
      throw new SafeError(401, 'sign_in_required', SIGN_IN_MESSAGE)
    }
    throw new SafeError(502, 'service_unavailable', 'Radient sign-in could not be refreshed. Try again.')
  }

  /** A refresh was rejected (invalid_grant/401): drop the record and local session state. */
  async handleAuthInvalidated() {
    try { await this.credentials()?.deleteRecord?.(ACCOUNT_CREDENTIAL_KEY) } catch { /* ignore */ }
    this.signedIn = false
    this.accountProfile = null
    this.membershipsCache = []
    this.voiceProfiles = null
    this.stopBackgroundSync()
    await this.restoreVoiceSelectionIfOurs()
    try {
      await this.writeGlobal(global => ({
        ...global,
        voice: { ...global.voice, enabled: false, voiceLockEnabled: false, profileId: null, previousSelection: null },
      }))
    } catch { /* ignore */ }
    await this.guardResetForAccount()
    this.notifyVoiceState()
  }

  // --------------------------------------------------------------------- account API calls

  async accountFetch(routePath, { method = 'GET', body, timeoutMs = READ_TIMEOUT_MS, retryOn401 = method === 'GET' } = {}) {
    const url = `${API_ORIGIN}${routePath}`
    let token = await this.getAccessToken()
    const make = async (bearer) => {
      const headers = { accept: 'application/json', authorization: `Bearer ${bearer}` }
      if (typeof body === 'string') headers['content-type'] = 'application/json'
      return this.fetchImpl(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      })
    }
    let response
    try {
      response = await make(token)
    } catch (error) {
      throw this.fetchFailure(error)
    }
    if (response.status === 401 && retryOn401) {
      const refreshed = await this.refreshAccessToken(true)
      token = refreshed.accessToken
      try {
        response = await make(token)
      } catch (error) {
        throw this.fetchFailure(error)
      }
      if (response.status === 401) {
        await this.handleAuthInvalidated()
        throw new SafeError(401, 'sign_in_required', SIGN_IN_MESSAGE)
      }
    }
    return response
  }

  fetchFailure(error) {
    if (isAbortLike(error)) return new SafeError(504, 'timeout', 'Radient did not respond in time.')
    return new SafeError(502, 'network_error', 'Could not reach Radient. Check your connection and try again.')
  }

  async readResponseBody(response) {
    try {
      const text = await response.text()
      if (!text) return null
      return JSON.parse(text)
    } catch {
      return null
    }
  }

  async apiGet(routePath, options = {}) {
    const response = await this.accountFetch(routePath, { ...options, method: 'GET', retryOn401: true })
    const body = await this.readResponseBody(response)
    if (!response.ok) throw apiErrorFromResponse(response.status, body)
    return unwrapApiResult(body)
  }

  async apiJson(method, routePath, json, options = {}) {
    const response = await this.accountFetch(routePath, {
      ...options,
      method,
      body: JSON.stringify(json),
      retryOn401: false,
      timeoutMs: options.timeoutMs ?? WRITE_TIMEOUT_MS,
    })
    const body = await this.readResponseBody(response)
    if (!response.ok) throw apiErrorFromResponse(response.status, body)
    return unwrapApiResult(body)
  }

  async apiDelete(routePath, options = {}) {
    const response = await this.accountFetch(routePath, {
      ...options, method: 'DELETE', retryOn401: false, timeoutMs: options.timeoutMs ?? WRITE_TIMEOUT_MS,
    })
    const body = await this.readResponseBody(response)
    if (!response.ok) throw apiErrorFromResponse(response.status, body)
    return unwrapApiResult(body)
  }

  async loadMe() {
    const me = mapMe(await this.apiGet('/v1/me'))
    this.accountProfile = {
      email: me.account.email || null,
      name: me.account.name || null,
      tenantId: me.account.tenantId ?? null,
      accountId: me.account.accountId || null,
    }
    this.membershipsCache = me.memberships
    return me
  }

  async ensureDefaultTenant(memberships) {
    const selected = this.global.selectedTenantId
    if (selected && memberships.some(m => m.tenantId === selected)) return selected
    const chosen = memberships.find(m => m.isHome)?.tenantId ?? memberships[0]?.tenantId ?? null
    if (chosen !== selected) await this.writeGlobal(global => ({ ...global, selectedTenantId: chosen }))
    return chosen
  }

  // --------------------------------------------------------------------- OAuth attempts

  /**
   * Open a Host-approved OAuth URL in the user's default browser. The DSH
   * Desktop main window denies window.open after an awaited host request
   * (Electron loses the click's user activation), so the Host does the OS open
   * when the renderer explicitly asks for it. This is only called for a URL
   * our own OAuth flow just minted.
   */
  async openExternalUrl(value) {
    let url
    try { url = new URL(value) } catch { return false }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
    if (url.username || url.password) return false
    if (this.openExternalImpl) {
      try {
        await this.openExternalImpl(url.href)
        return true
      } catch { return false }
    }
    try {
      let command
      let args
      if (process.platform === 'darwin') {
        command = 'open'
        args = [url.href]
      } else if (process.platform === 'win32') {
        command = 'cmd.exe'
        args = ['/d', '/s', '/c', 'start "" "' + url.href.replaceAll('"', '%22') + '"']
      } else {
        command = 'xdg-open'
        args = [url.href]
      }
      const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
      // Only report browserOpened after the OS launcher actually spawned, so
      // the renderer can still fall back to its manual/click-time path if the
      // platform command is missing. child_process emits exactly one of these.
      return await new Promise(resolve => {
        let settled = false
        const finish = (opened) => {
          if (settled) return
          settled = true
          resolve(opened)
        }
        child.once('spawn', () => { child.unref(); finish(true) })
        child.once('error', () => finish(false))
      })
    } catch { return false }
  }

  cleanupAuthAttempt(attempt) {
    if (!attempt) return
    if (attempt.timer) clearTimeout(attempt.timer)
    attempt.timer = null
    try { if (typeof attempt.dispose === 'function') attempt.dispose() } catch { /* ignore */ }
    attempt.dispose = null
    if (this.authAttempt === attempt) this.authAttempt = null
  }

  async authStart(body) {
    assertKeys(body, ['openExternal'])
    if (body.openExternal !== undefined) requireBoolean(body.openExternal, 'openExternal')
    const ws = this.service('webServer')
    if (!ws || typeof ws.getOrigin !== 'function') {
      throw new SafeError(503, 'web_server_unavailable', 'Radient sign-in is not available because the DSH web server is not running.')
    }
    if (!this.credentials()) throw new SafeError(503, 'service_unavailable', 'Radient sign-in is not available in this DSH build.')
    let origin
    try { origin = ws.getOrigin() } catch { origin = '' }
    if (!isLoopbackOrigin(origin)) {
      throw new SafeError(400, 'loopback_required', 'Radient sign-in only works from a local DSH window.')
    }
    if (this.authAttempt) this.cleanupAuthAttempt(this.authAttempt)
    const pkce = createPkcePair()
    const state = createState()
    const attemptId = createAttemptId()
    const redirectUri = callbackRedirectUri(origin)
    const expiresAt = this.now() + AUTH_ATTEMPT_TTL_MS
    const authorizeUrl = buildAuthorizeUrl({
      redirectUri, state, challenge: pkce.challenge, clientId: CLIENT_ID, scope: ACCOUNT_SCOPE,
    })
    const attempt = {
      id: attemptId, state, verifier: pkce.verifier, challenge: pkce.challenge,
      redirectUri, origin, expiresAt, createdAt: this.now(), timer: null, dispose: null,
    }
    this.authAttempt = attempt
    try {
      const dispose = this.ctx.on('webserver/request', async (req, res, next) => {
        if (this.authAttempt !== attempt) return next()
        const received = matchesCallbackRequest({
          origin: attempt.origin, method: req.method, url: req.url, hostHeader: req.headers?.host,
        })
        if (!received) return next()
        try {
          await this.answerAuthCallback(attempt, received, res)
        } catch {
          if (this.authAttempt === attempt) this.cleanupAuthAttempt(attempt)
          try { htmlPageResponse(res, 400, 'failed') } catch { /* ignore */ }
        }
      })
      attempt.dispose = typeof dispose === 'function' ? dispose : null
    } catch {
      this.authAttempt = null
      throw new SafeError(503, 'service_unavailable', 'Radient sign-in is not available in this DSH build.')
    }
    const timer = setTimeout(() => {
      if (this.authAttempt === attempt) this.cleanupAuthAttempt(attempt)
    }, AUTH_ATTEMPT_TTL_MS + 1000)
    timer.unref?.()
    attempt.timer = timer
    const browserOpened = body.openExternal === true ? await this.openExternalUrl(authorizeUrl) : false
    return { authorizeUrl, attemptId, expiresAt, ...(browserOpened ? { browserOpened: true } : {}) }
  }

  authCancel(body) {
    assertKeys(body, ['attemptId'])
    if (body.attemptId !== undefined) requireString(body.attemptId, 'attemptId', { max: 128 })
    const attempt = this.authAttempt
    if (!attempt) return { cancelled: false }
    if (body.attemptId !== undefined && body.attemptId !== attempt.id) return { cancelled: false }
    this.cleanupAuthAttempt(attempt)
    return { cancelled: true }
  }

  async answerAuthCallback(attempt, parsed, res) {
    const verdict = validateCallback({ attempt, parsed, now: this.now() })
    // This request matched the active attempt's exact callback origin/path, so
    // it owns the attempt's single use whether it succeeds or fails. Wrong
    // state, denial, expiry and missing code all end this attempt and remove
    // the temporary webserver listener.
    this.cleanupAuthAttempt(attempt)
    if (!verdict.ok) {
      if (verdict.reason === 'denied') htmlPageResponse(res, 200, 'cancelled')
      else if (verdict.reason === 'expired') htmlPageResponse(res, 400, 'expired')
      else htmlPageResponse(res, 400, 'failed')
      return
    }
    // Already consumed above, before any network await: the state is single-use.
    try {
      await this.exchangeCodeForAccount(attempt, verdict.code)
      htmlPageResponse(res, 200, 'success')
    } catch {
      this.logger?.warn?.('dsh-radient: account sign-in could not be completed')
      htmlPageResponse(res, 400, 'failed')
    }
  }

  async exchangeCodeForAccount(attempt, code) {
    const tokenResponse = await this.fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        grant_type: 'authorization_code', client_id: CLIENT_ID, code,
        redirect_uri: attempt.redirectUri, code_verifier: attempt.verifier,
      }),
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      redirect: 'error',
    })
    if (!tokenResponse.ok) throw new Error('token exchange failed')
    let token
    try { token = await tokenResponse.json() } catch { throw new Error('token response was not JSON') }
    if (!token || typeof token.access_token !== 'string' || !token.access_token) throw new Error('no access token')
    if (typeof token.refresh_token !== 'string' || !token.refresh_token) throw new Error('no refresh token')
    const meResponse = await this.fetchImpl(`${API_ORIGIN}/v1/me`, {
      headers: { authorization: `Bearer ${token.access_token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
      redirect: 'error',
    })
    if (!meResponse.ok) throw new Error('account verification failed')
    let meRaw
    try { meRaw = await meResponse.json() } catch { throw new Error('account verification was not JSON') }
    const me = mapMe(unwrapApiResult(meRaw))
    if (!me || typeof me !== 'object') throw new Error('account verification returned no account')
    const expiresIn = Number(token.expires_in)
    const payload = {
      format: ACCOUNT_FORMAT,
      clientId: CLIENT_ID,
      accessToken: token.access_token,
      refreshToken: token.refresh_token,
      accessTokenExpiresAt: this.now() + (Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : 3600) * 1000,
      scope: typeof token.scope === 'string' && token.scope ? token.scope : ACCOUNT_SCOPE,
      issuer: API_ORIGIN,
    }
    const creds = this.credentials()
    if (!creds || typeof creds.modifyRecord !== 'function') throw new Error('credentials unavailable')
    await creds.modifyRecord(ACCOUNT_CREDENTIAL_KEY, async () => ({ kind: 'grant', payload }))
    this.signedIn = true
    this.accountProfile = {
      email: me.account.email || null,
      name: me.account.name || null,
      tenantId: me.account.tenantId ?? null,
      accountId: me.account.accountId || null,
    }
    this.membershipsCache = me.memberships
    await this.ensureDefaultTenant(me.memberships)
    this.refreshVoiceProfiles().catch(() => {})
    this.notifyVoiceState()
    this.startBackgroundSync()
    this.guardResumeAfterSignIn().catch(() => {})
    return payload
  }

  async authSignout(body) {
    assertKeys(body, ['disconnectTools'])
    if (body.disconnectTools !== undefined) requireBoolean(body.disconnectTools, 'disconnectTools')
    if (this.authAttempt) this.cleanupAuthAttempt(this.authAttempt)
    const payload = await this.readAccountRecord()
    if (payload?.refreshToken) {
      try {
        await this.fetchImpl(REVOKE_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({ token: payload.refreshToken, token_type: 'refresh_token' }),
          signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
          redirect: 'error',
        })
      } catch { /* best effort */ }
    }
    try { await this.credentials()?.deleteRecord?.(ACCOUNT_CREDENTIAL_KEY) } catch { /* ignore */ }
    this.signedIn = false
    this.accountProfile = null
    this.membershipsCache = []
    this.voiceProfiles = null
    this.stopBackgroundSync()
    await this.restoreVoiceSelectionIfOurs()
    try {
      await this.writeGlobal(global => ({
        ...global,
        selectedTenantId: null,
        voice: { ...global.voice, enabled: false, voiceLockEnabled: false, profileId: null, previousSelection: null },
      }))
    } catch { /* ignore */ }
    await this.guardResetForAccount()
    if (body.disconnectTools === true) {
      const manager = this.service('mcpManager')
      if (manager && typeof manager.signOut === 'function') {
        try { await manager.signOut(MCP_SERVER_NAME) } catch { /* best effort */ }
      }
    }
    this.notifyVoiceState()
    return { toolsStillConnected: this.isToolsConnected() }
  }

  // --------------------------------------------------------------------- state

  buildToolsState() {
    const manager = this.service('mcpManager')
    const available = Boolean(manager) && typeof manager.list === 'function'
    const finalize = (state, row) => {
      state.canRevertPermissions = this.pendingScopeSnapshot !== null
      if (this.detectMapsGrantScopeMismatch(row)) {
        state.mapsGrantScopeMismatch = true
        state.status = 'maps_grant_scope_mismatch'
        state.reason = 'maps_grant_scope_mismatch'
      }
      return state
    }
    const out = {
      available,
      enabledTools: [...this.global.enabledTools],
      scopes: [...this.global.toolScopes],
      registered: false,
      status: 'not-registered',
      reason: null,
      toolCount: null,
      lastError: null,
      authorization: null,
      canRevertPermissions: this.pendingScopeSnapshot !== null,
      mapsGrantScopeMismatch: false,
    }
    if (!available) return finalize(out, undefined)
    let row
    try { row = manager.list().find(item => item.name === MCP_SERVER_NAME) } catch { row = undefined }
    if (!row) {
      if (this.mcpLastError) out.lastError = this.mcpLastError
      return finalize(out, undefined)
    }
    out.registered = true
    const status = row.status && typeof row.status === 'object' ? row.status : {}
    // Once DSH is connected on the new binding, grant.configuredScope matches the
    // current scope: re-consent succeeded, so the revert snapshot is obsolete.
    if (this.pendingScopeSnapshot && status.state === 'connected') this.pendingScopeSnapshot = null
    switch (status.state) {
      case 'connected':
        out.status = 'connected'
        out.toolCount = typeof status.toolCount === 'number' ? status.toolCount : null
        break
      case 'waiting-authorization':
        out.status = 'waiting-authorization'
        out.reason = toSafeText(status.reason, 60)
        out.lastError = toSafeText(status.lastError) ?? null
        break
      case 'connecting':
        out.status = 'connecting'
        break
      case 'reconnecting':
        out.status = 'reconnecting'
        out.lastError = toSafeText(status.lastError) ?? null
        break
      case 'disabled':
        out.status = 'disabled'
        break
      case 'waiting-credentials':
        out.status = 'failed'
        out.reason = 'waiting-credentials'
        out.lastError = toSafeText(status.lastError) ?? null
        break
      case 'failed':
        out.status = 'failed'
        out.reason = toSafeText(status.reason, 60) ?? 'failed'
        out.lastError = toSafeText(status.lastError) ?? null
        break
      case 'closed':
        out.status = 'failed'
        out.reason = 'closed'
        break
      default:
        out.status = 'failed'
        out.reason = 'unknown'
    }
    if (row.authorization && typeof row.authorization === 'object') {
      const auth = row.authorization
      const view = { id: String(auth.id ?? ''), phase: String(auth.phase ?? 'unknown') }
      if (typeof auth.authorizationUrl === 'string' && auth.authorizationUrl) view.authorizationUrl = auth.authorizationUrl
      if (typeof auth.lastError === 'string' && auth.lastError) view.lastError = toSafeText(auth.lastError) ?? undefined
      out.authorization = view
      if (!out.lastError && view.lastError) out.lastError = view.lastError
    }
    return finalize(out, row)
  }

  buildVoiceState() {
    const speech = this.service('speechToText')
    let currentProviderId = null
    let currentProviderMode = null
    if (speech && typeof speech.snapshot === 'function') {
      try {
        const selection = speech.snapshot()?.selection
        if (selection) {
          currentProviderId = selection.providerId ?? null
          currentProviderMode = selection.mode ?? null
        }
      } catch { /* ignore */ }
    }
    return {
      speechAvailable: Boolean(speech),
      enabled: this.global.voice.enabled === true,
      voiceLockEnabled: this.global.voice.enabled === true && this.global.voice.voiceLockEnabled === true,
      providerId: VOICE_PROVIDER_ID,
      currentProviderId,
      currentProviderMode,
      profileId: this.global.voice.profileId ?? null,
      hasProfile: Array.isArray(this.voiceProfiles) && this.voiceProfiles.length > 0,
      profilesCount: Array.isArray(this.voiceProfiles) ? this.voiceProfiles.length : null,
    }
  }

  buildHubState() {
    const links = this.listHubLinks().map(link => this.projectLink(link))
    const times = links.map(link => link.lastCheckedAt).filter(value => typeof value === 'number')
    return {
      autoPull: this.global.hub.autoPull === true,
      linkCount: links.length,
      syncing: this.syncing,
      links,
      lastCheckedAt: times.length ? Math.max(...times) : null,
    }
  }

  async buildState() {
    const record = await this.readAccountRecord()
    this.signedIn = Boolean(record)
    return {
      account: {
        signedIn: this.signedIn,
        email: this.signedIn ? (this.accountProfile?.email ?? null) : null,
        name: this.signedIn ? (this.accountProfile?.name ?? null) : null,
        tenantId: this.signedIn ? (this.accountProfile?.tenantId ?? null) : null,
      },
      selectedTenantId: this.global.selectedTenantId ?? null,
      memberships: this.membershipsCache.map(m => ({
        tenantId: m.tenantId, tenantName: m.tenantName, role: m.role, status: m.status, isHome: m.isHome,
      })),
      tools: this.buildToolsState(),
      voice: this.buildVoiceState(),
      hub: this.buildHubState(),
      guard: this.buildGuardState(),
    }
  }

  // --------------------------------------------------------------------- overview + trial

  async attempt(fn) {
    try { return { ok: true, value: await fn() } } catch (error) {
      const safe = toSafeError(error)
      if (safe.status === 401) throw safe
      return { ok: false, error: safe }
    }
  }

  async buildOverview() {
    const me = await this.loadMe()
    const selectedTenantId = await this.ensureDefaultTenant(me.memberships)
    const now = this.now()
    const endIso = new Date(now).toISOString()
    const startIso = new Date(now - 30 * 24 * 60 * 60 * 1000).toISOString()
    const query = `start_date=${encodeURIComponent(startIso)}&end_date=${encodeURIComponent(endIso)}`
    const [capacity, usage, trial, plan] = await Promise.all([
      this.attempt(() => this.apiGet('/v1/me/billing-sources/capacity')),
      this.attempt(() => this.apiGet(`/v1/me/billing-sources/usage?${query}`)),
      this.attempt(() => this.apiGet('/v1/team-trial/eligibility')),
      selectedTenantId
        ? this.attempt(() => this.apiGet(`/v1/tenants/${encodeURIComponent(selectedTenantId)}/plan`))
        : Promise.resolve(null),
    ])
    const partialErrors = {}
    if (!capacity.ok) partialErrors.capacity = 'Could not load credits.'
    if (!usage.ok) partialErrors.usage = 'Could not load usage.'
    if (!trial.ok) partialErrors.trial = 'Trial eligibility is temporarily unavailable.'
    if (selectedTenantId && plan && !plan.ok) partialErrors.plan = 'Could not load this organization\'s plan.'
    const overview = buildOverview({
      me,
      capacity: capacity.ok ? { ok: true, value: capacity.value } : null,
      usage: usage.ok ? { ok: true, value: usage.value } : null,
      trial: trial.ok ? { ok: true, value: trial.value } : null,
      plan: plan && plan.ok ? { ok: true, value: plan.value } : null,
      selectedTenantId,
      now,
      startIso,
      endIso,
      partialErrors,
    })
    if (this.voiceProfiles === null) this.refreshVoiceProfiles().catch(() => {})
    return overview
  }

  async accountOverview(body) {
    assertKeys(body, [])
    return this.buildOverview()
  }

  async accountSelect(body) {
    assertKeys(body, ['tenantId'])
    const tenantId = requireString(body.tenantId, 'tenantId', { min: 1, max: 200 })
    const me = mapMe(await this.apiGet('/v1/me'))
    this.membershipsCache = me.memberships
    if (!me.memberships.some(m => m.tenantId === tenantId)) {
      throw new SafeError(400, 'not_a_member', 'You are not a member of that organization.')
    }
    await this.writeGlobal(global => ({ ...global, selectedTenantId: tenantId }))
    return { selectedTenantId: tenantId }
  }

  async trialStart(body) {
    assertKeys(body, ['tenantId', 'termsVersion', 'confirm'])
    const tenantId = requireString(body.tenantId, 'tenantId', { min: 1, max: 200 })
    const termsVersion = requireString(body.termsVersion, 'termsVersion', { min: 1, max: 200 })
    if (body.confirm !== true) {
      throw new SafeError(400, 'confirmation_required', 'Confirm the Team trial terms to continue.')
    }
    const eligibility = await this.apiGet('/v1/team-trial/eligibility')
    if (!eligibility || eligibility.eligible !== true) {
      throw new SafeError(403, 'trial_not_eligible', 'This account is not eligible for the Team trial.')
    }
    if (eligibility.tenant_id !== tenantId) {
      throw new SafeError(403, 'trial_not_eligible', 'This account is not eligible for the Team trial.')
    }
    if (eligibility.terms_version !== termsVersion) {
      throw new SafeError(409, 'terms_changed', 'The Team trial terms changed. Review and confirm them again.')
    }
    try {
      await this.apiJson('POST', `/v1/tenants/${encodeURIComponent(tenantId)}/team-trial`, {
        terms_version: termsVersion, terms_accepted: true,
      })
    } catch (error) {
      if (error instanceof SafeError && error.status === 409 && error.code === 'terms_outdated') {
        throw new SafeError(409, 'terms_changed', 'The Team trial terms changed. Review and confirm them again.')
      }
      throw error
    }
    return this.buildOverview()
  }

  // --------------------------------------------------------------------- Radient tools (MCP)

  disposeMcpRegistration() {
    const registration = this.mcpRegistration
    this.mcpRegistration = null
    if (registration && typeof registration.dispose === 'function') {
      try { registration.dispose() } catch { /* ignore */ }
    }
  }

  syncMcpRegistration({ force = false } = {}) {
    const manager = this.service('mcpManager')
    if (!manager || typeof manager.register !== 'function') {
      this.disposeMcpRegistration()
      return
    }
    const enabled = this.global.enabledTools
    if (!enabled || enabled.length === 0) {
      this.disposeMcpRegistration()
      return
    }
    const scopeString = this.global.toolScopes.join(' ')
    if (!force && this.mcpRegistration && this.mcpRegistration.scopeString === scopeString) return
    this.disposeMcpRegistration()
    try {
      const dispose = manager.register(MCP_SERVER_NAME, {
        transport: 'streamable-http',
        url: MCP_URL,
        oauth: { credentialKey: MCP_CREDENTIAL_KEY, clientId: MCP_CLIENT_ID, scope: scopeString },
        toolLoading: MCP_TOOL_LOADING,
      })
      this.mcpRegistration = { dispose, scopeString }
      this.mcpLastError = null
    } catch {
      this.mcpRegistration = null
      this.mcpLastError = 'Radient tools could not be registered.'
    }
  }

  async toolsConfigure(body) {
    assertKeys(body, ['enabledTools', 'authorize'])
    if (!Array.isArray(body.enabledTools)) {
      throw new SafeError(400, 'invalid_body', 'enabledTools must be an array.')
    }
    if (body.authorize !== undefined) requireBoolean(body.authorize, 'authorize')
    for (const id of body.enabledTools) {
      if (typeof id !== 'string' || !TOOL_IDS.includes(id)) {
        throw new SafeError(400, 'invalid_tool', 'Unknown Radient tool group.')
      }
    }
    const beforeEnabledTools = [...this.global.enabledTools]
    const beforeScopes = this.global.toolScopes.join(' ')
    const enabledTools = normalizeEnabledTools(body.enabledTools)
    const toolScopes = scopesForTools(enabledTools)
    const changed = beforeScopes !== toolScopes.join(' ')

    // Scope changes dispose/rebind the single shared `/mcp` OAuth binding, which
    // briefly takes bridge/hub offline until re-consent. Keep the prior selection
    // so Cancel/Start-failure or an explicit Revert restores the old scope string
    // that still matches the retained stored OAuth grant (no browser loop).
    if (changed && enabledTools.length > 0) {
      this.pendingScopeSnapshot = {
        enabledTools: beforeEnabledTools,
        toolScopes: [...this.global.toolScopes],
      }
    } else if (enabledTools.length === 0) {
      this.pendingScopeSnapshot = null
    }

    await this.writeGlobal(global => ({ ...global, enabledTools, toolScopes }))
    this.syncMcpRegistration()
    this.syncMapsSkill()
    if (enabledTools.includes(MAPS_GROUP_ID)) this.mapsGuardBlockedWhileDisabled = false
    const state = await this.buildState()
    state.needsAuthorization = enabledTools.length > 0 && (changed || state.tools.status !== 'connected')
    state.canRevertPermissions = this.pendingScopeSnapshot !== null
    if (body.authorize === true && enabledTools.length > 0 && state.needsAuthorization) {
      state.authorizationStart = await this.toolsStart({ openExternal: false })
      state.needsAuthorization = state.tools.status !== 'connected'
    }
    return state
  }

  async restorePendingScopeSnapshot() {
    const snapshot = this.pendingScopeSnapshot
    if (!snapshot) return false
    this.pendingScopeSnapshot = null
    const enabledTools = normalizeEnabledTools(snapshot.enabledTools)
    const toolScopes = scopesForTools(enabledTools)
    await this.writeGlobal(global => ({ ...global, enabledTools, toolScopes }))
    this.syncMcpRegistration()
    this.syncMapsSkill()
    return true
  }

  async toolsStart(body) {
    assertKeys(body, ['openExternal'])
    if (body.openExternal !== undefined) requireBoolean(body.openExternal, 'openExternal')
    const manager = this.service('mcpManager')
    if (!manager || typeof manager.startAuthorization !== 'function') {
      throw new SafeError(503, 'service_unavailable', 'Radient tools are not available in this DSH build.')
    }
    if (!this.global.enabledTools.length) {
      throw new SafeError(400, 'tools_not_configured', 'Choose at least one Radient tool group first.')
    }
    let view
    try {
      view = await manager.startAuthorization(MCP_SERVER_NAME)
    } catch {
      // Immediate failure to open an auth flow must not strand bridge/hub offline.
      await this.restorePendingScopeSnapshot().catch(() => {})
      throw new SafeError(502, 'tools_authorization_failed', 'Could not start the Radient tools authorization.')
    }
    const result = { phase: typeof view?.phase === 'string' ? view.phase : 'unknown' }
    if (view?.id !== undefined) result.attemptId = String(view.id)
    if (typeof view?.authorizationUrl === 'string') result.authorizationUrl = view.authorizationUrl
    if (typeof view?.lastError === 'string') result.lastError = toSafeText(view.lastError) ?? undefined
    if (result.phase === 'failed' || result.phase === 'cancelled') {
      if (await this.restorePendingScopeSnapshot()) result.revertedPermissions = true
    } else if (result.phase === 'authorized') {
      this.pendingScopeSnapshot = null
    }
    if (result.authorizationUrl && body.openExternal === true && await this.openExternalUrl(result.authorizationUrl)) {
      result.browserOpened = true
    }
    return result
  }

  async toolsCancel(body) {
    assertKeys(body, ['attemptId', 'revertPermissions'])
    if (body.attemptId !== undefined) requireString(body.attemptId, 'attemptId', { max: 200 })
    if (body.revertPermissions !== undefined) requireBoolean(body.revertPermissions, 'revertPermissions')
    const manager = this.service('mcpManager')
    let attemptId = body.attemptId
    if (!attemptId && manager && typeof manager.list === 'function') {
      try {
        const row = manager.list().find(item => item.name === MCP_SERVER_NAME)
        attemptId = row?.authorization?.id
      } catch { attemptId = undefined }
    }
    let cancelled = false
    if (manager && typeof manager.cancelAuthorization === 'function' && attemptId) {
      try {
        await manager.cancelAuthorization(MCP_SERVER_NAME, attemptId)
        cancelled = true
      } catch {
        if (body.revertPermissions !== true && !this.pendingScopeSnapshot) {
          throw new SafeError(502, 'tools_cancel_failed', 'Could not cancel the Radient tools authorization.')
        }
      }
    }
    const shouldRevert = body.revertPermissions === true || Boolean(this.pendingScopeSnapshot && (cancelled || !attemptId))
    const reverted = shouldRevert ? await this.restorePendingScopeSnapshot() : false
    if (reverted) return { cancelled: true, revertedPermissions: true }
    return { cancelled }
  }

  async toolsDisconnect(body) {
    assertKeys(body, [])
    const manager = this.service('mcpManager')
    if (!manager || typeof manager.signOut !== 'function') {
      throw new SafeError(503, 'service_unavailable', 'Radient tools are not available in this DSH build.')
    }
    try { await manager.signOut(MCP_SERVER_NAME) } catch {
      throw new SafeError(502, 'tools_disconnect_failed', 'Could not disconnect Radient tools. Try again.')
    }
    this.pendingScopeSnapshot = null
    this.mapsGuardBlockedWhileDisabled = false
    this.mcpLastError = null
    return this.buildState()
  }

  isToolsConnected() {
    const manager = this.service('mcpManager')
    if (!manager || typeof manager.list !== 'function') return false
    try {
      const row = manager.list().find(item => item.name === MCP_SERVER_NAME)
      return row?.status?.state === 'connected'
    } catch { return false }
  }

  // --------------------------------------------------------------------- opt-in Maps group helpers

  mapsEnabled() {
    return Array.isArray(this.global.enabledTools) && this.global.enabledTools.includes(MAPS_GROUP_ID)
  }

  /**
   * Register/dispose the built-in `radient-maps-guide` runtime skill with DSH's
   * `ctx.skills` service so Maps voice/attribution/ToS guidance is loaded into the
   * skill catalog only while the `maps` group is enabled.
   */
  bindMapsSkills(skillsService) {
    this.skillsService = skillsService || null
    this.syncMapsSkill()
    return () => {
      if (this.skillsService === skillsService) this.skillsService = null
      this.disposeMapsSkill()
    }
  }

  syncMapsSkill() {
    if (this.disposed || !this.mapsEnabled() || !this.skillsService || typeof this.skillsService.register !== 'function') {
      this.disposeMapsSkill()
      return
    }
    if (this.mapsSkillActive) return
    try {
      this.mapsSkillDispose = this.skillsService.register(MAPS_GUIDE_SKILL)
      this.mapsSkillActive = true
    } catch {
      this.mapsSkillDispose = null
      this.mapsSkillActive = false
    }
  }

  disposeMapsSkill() {
    if (typeof this.mapsSkillDispose === 'function') {
      try { this.mapsSkillDispose() } catch { /* best effort */ }
    }
    this.mapsSkillDispose = null
    this.mapsSkillActive = false
  }

  mapsToolDescriptors() {
    return mapsToolDescriptors()
  }

  disposeMapsToolGuard() {
    if (typeof this.mapsToolGuardDispose === 'function') {
      try { this.mapsToolGuardDispose() } catch { /* best effort */ }
    }
    this.mapsToolGuardDispose = null
  }

  /**
   * Defense-in-depth pre-dispatch guard for DSH's native `/mcp` tool bridge.
   * DSH 0.3.0-rc.5 `ToolsService.guard` runs in `ToolExecutionPipeline` after
   * approval and before tool `execute` for every registered tool, including
   * `toolLoading: 'on-demand'` MCP tools loaded into per-agent scopes, and is
   * checked against `guards.global` plus agent chain layers. We block the exact
   * 7 public names `mcp__radient__maps_*` whenever `maps` is not in
   * `global.enabledTools`, so even a server grant that still carries `maps:read`
   * cannot execute paid Maps tools locally after opt-out.
   */
  bindMapsToolGuard(toolsService) {
    const service = toolsService || this.service('tools')
    this.disposeMapsToolGuard()
    if (!service || typeof service.guard !== 'function') return () => {}
    const host = this
    const dispose = service.guard((exec) => {
      const name = exec && typeof exec.name === 'string' ? exec.name : ''
      if (!MAPS_PUBLIC_TOOL_SET.has(name)) return undefined
      if (!host.mapsEnabled()) {
        host.mapsGuardBlockedWhileDisabled = true
        return { reason: 'Radient Maps is disabled in Settings. Enable Radient Maps and complete authorization before using Maps tools.' }
      }
      return undefined
    })
    if (typeof dispose === 'function') this.mapsToolGuardDispose = dispose
    return () => { this.disposeMapsToolGuard() }
  }

  /**
   * Observable post-authorization / state-refresh verification without reading
   * the manager-owned `mcp-client/radient` credential record: checks whether the
   * registered `/mcp` OAuth scope still requests `maps:read` while `maps` is off,
   * whether Maps tools are registered on `ctx.tools` globally, or whether our
   * pre-dispatch guard actually intercepted a Maps tool call while disabled.
   */
  detectMapsGrantScopeMismatch(row) {
    if (this.mapsEnabled()) return false
    if (this.mapsGuardBlockedWhileDisabled) return true
    const scopeHasMaps = value => typeof value === 'string' && value.split(/\s+/).includes('maps:read')
    if (scopeHasMaps(this.mcpRegistration?.scopeString)) return true
    const manager = this.service('mcpManager')
    if (manager && typeof manager.entries === 'function') {
      try {
        if (scopeHasMaps(manager.entries()?.[MCP_SERVER_NAME]?.oauth?.scope)) return true
      } catch { /* manager entries unavailable */ }
    }
    const tools = this.service('tools')
    if (tools && typeof tools.registered === 'function') {
      for (const publicName of MAPS_DSH_PUBLIC_TOOL_NAMES) {
        try {
          if (tools.registered(publicName, undefined)) return true
        } catch { /* tool registry lookup unavailable */ }
      }
    }
    return false
  }

  assertMapsToolsAllowed(name) {
    if (!isMapsToolName(name)) {
      throw new MapsError(400, 'invalid_input', 'Unknown Radient Maps tool.', { retryable: false })
    }
    if (!this.mapsEnabled()) {
      throw new MapsError(403, 'maps_opt_in_disabled', 'Radient Maps is turned off in Settings. Enable the Radient Maps tool group first.', { retryable: false })
    }
    return true
  }

  /** Thin REST handlers (caller supplies `rad-` key or non-OAuth personal bearer token); gated on local Maps opt-in. */
  async callMapsRestTool(name, params, options = {}) {
    this.assertMapsToolsAllowed(name)
    return callMapsRestTool(name, params, { fetchImpl: this.fetchImpl, ...options })
  }

  /** Thin MCP `tools/call` (`/mcp` OAuth `maps:read` token or `MAPS_MCP_URL` `/v1/mcp/maps` `rad-` key); gated on local Maps opt-in. */
  async callMapsMcpTool(name, params, options = {}) {
    this.assertMapsToolsAllowed(name)
    return callMapsMcpTool(name, params, { fetchImpl: this.fetchImpl, ...options })
  }

  /**
   * Run the existing Hosted MCP OAuth scope-elevation/re-consent flow for
   * `maps:read` (never assumes a prior grant already carries `maps:read`).
   * Ensures the `maps` group is enabled, re-registers `/mcp` with `maps:read`,
   * and starts `mcpManager.startAuthorization` (optionally opening the browser).
   */
  async mapsReauthorize({ openExternal = false } = {}) {
    if (openExternal !== undefined && typeof openExternal !== 'boolean') {
      throw new SafeError(400, 'invalid_body', 'openExternal must be true or false.')
    }
    const enabledTools = this.mapsEnabled()
      ? [...this.global.enabledTools]
      : [...this.global.enabledTools, MAPS_GROUP_ID]
    const configured = await this.toolsConfigure({ enabledTools })
    const started = await this.toolsStart({ openExternal: openExternal === true })
    return {
      ...started,
      mapsEnabled: this.mapsEnabled(),
      needsAuthorization: configured.needsAuthorization === true || started.phase !== 'authorized',
    }
  }

  // --------------------------------------------------------------------- Voice Lock

  getSpeechPreparationState() {
    if (!this.signedIn) return { phase: 'unavailable', reason: 'sign-in-required' }
    // Plain Radient STT needs no voice profile. Voice Lock is an explicit
    // extra layer and does need one.
    if (this.global.voice.voiceLockEnabled === true) {
      if (this.voiceProfiles === null) this.refreshVoiceProfiles().catch(() => {})
      if (!Array.isArray(this.voiceProfiles) || this.voiceProfiles.length === 0) {
        return { phase: 'failed', message: 'Set up a Radient Voice Lock profile in Settings → Radient.' }
      }
    }
    return { phase: 'ready' }
  }

  subscribeSpeechState(listener) {
    this.voiceListeners.add(listener)
    return () => { this.voiceListeners.delete(listener) }
  }

  notifyVoiceState() {
    for (const listener of [...this.voiceListeners]) {
      try { listener() } catch { /* ignore listener failures */ }
    }
  }

  createSpeechProvider() {
    return createVoiceProvider(this)
  }

  async refreshVoiceProfiles({ force = false } = {}) {
    if (this.voiceRefreshPromise && !force) return this.voiceRefreshPromise
    let promise
    promise = (async () => {
      if (!this.signedIn) await this.refreshSignedIn()
      if (!this.signedIn) {
        this.voiceProfiles = null
        this.notifyVoiceState()
        return null
      }
      const data = await this.apiGet('/v1/tools/voice-profiles')
      const profiles = Array.isArray(data?.profiles) ? data.profiles.map(mapVoiceProfile) : []
      this.voiceProfiles = profiles
      this.notifyVoiceState()
      return profiles
    })().finally(() => {
      if (this.voiceRefreshPromise === promise) this.voiceRefreshPromise = null
    })
    this.voiceRefreshPromise = promise
    return promise
  }

  voiceApiError(status, body) {
    const reason = body?.details && typeof body.details.reason === 'string' ? body.details.reason : null
    const rawCode = typeof body?.code === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(body.code) ? body.code : null
    const reasonAliases = {
      insufficient_speech: 'enrollment_too_short',
      low_snr: 'enrollment_low_snr',
      clipping_detected: 'enrollment_clipped',
      invalid_audio: 'enrollment_audio_invalid',
      enrollment_multiple_speakers: 'enrollment_multi_speaker_detected',
    }
    const alias = reason && Object.hasOwn(reasonAliases, reason) ? reasonAliases[reason] : null
    const enrollmentCode = typeof alias === 'string' && alias
      ? alias
      : (typeof reason === 'string' && /^enrollment_[a-z_]{2,40}$/.test(reason) ? reason : null)
    if (status === 400 && enrollmentCode) return new SafeError(400, enrollmentCode, 'That recording could not be used. Try again.')
    if (status === 409 && rawCode === 'profile_limit_reached') {
      return new SafeError(409, 'profile_limit', 'You have reached the limit of voice profiles.')
    }
    if (rawCode === 'consent_version_stale') {
      return new SafeError(409, 'consent_version_stale', 'The privacy disclosure changed. Review and confirm the updated terms to continue.')
    }
    if (rawCode === 'sample_limit_reached') {
      return new SafeError(409, 'sample_limit_reached', 'This profile already has the most samples.')
    }
    if (rawCode === 'voice_profile_not_found') {
      return new SafeError(404, 'voice_profile_not_found', 'That voice profile could not be found.')
    }
    if (rawCode === 'voice_profile_recalibration_required') {
      return new SafeError(409, rawCode, 'This voice profile needs to be set up again.')
    }
    if (rawCode === 'personal_auth_required') {
      return new SafeError(403, 'personal_auth_required', 'Voice Lock needs a personal Radient sign-in.')
    }
    if (status === 400 && rawCode) return new SafeError(400, rawCode, 'That recording could not be used. Try again.')
    if (status === 409 && rawCode) return new SafeError(409, rawCode, 'The voice profile could not be changed.')
    return apiErrorFromResponse(status, body)
  }

  async voiceFetch(routePath, { method = 'GET', body } = {}) {
    const response = await this.accountFetch(routePath, {
      method, body, retryOn401: method === 'GET', timeoutMs: this.config.speechTimeoutMs,
    })
    const parsed = await this.readResponseBody(response)
    if (!response.ok) throw this.voiceApiError(response.status, parsed)
    return unwrapApiResult(parsed)
  }

  voiceClip(clip, index = 0) {
    if (!isPlainObject(clip)) throw new SafeError(400, 'invalid_body', 'A voice clip is required.')
    const rawMime = typeof clip.mimeType === 'string' ? clip.mimeType.trim().toLowerCase() : ''
    const baseMime = rawMime.split(';', 1)[0].trim()
    // The browser records with MediaRecorder, so the accepted set is the
    // MediaRecorder family plus the format the DSH recorder emits.
    const MIME_EXTENSIONS = {
      'audio/wav': 'wav',
      'audio/x-wav': 'wav',
      'audio/wave': 'wav',
      'audio/webm': 'webm',
      'audio/ogg': 'ogg',
      'audio/oga': 'ogg',
      'audio/mp3': 'mp3',
      'audio/mpeg': 'mp3',
      'audio/mp4': 'm4a',
      'audio/m4a': 'm4a',
      'audio/x-m4a': 'm4a',
      'audio/flac': 'flac',
      'audio/x-flac': 'flac',
    }
    const extension = Object.hasOwn(MIME_EXTENSIONS, baseMime) ? MIME_EXTENSIONS[baseMime] : null
    if (typeof extension !== 'string' || extension.length === 0) {
      throw new SafeError(400, 'invalid_audio', 'Voice Lock does not accept this audio format.')
    }
    const bytes = decodeBase64Strict(clip.dataBase64, {
      maxBytes: VOICE_LIMITS.maxClipBytes,
      message: 'The audio clip is not valid base64.',
    })
    return { bytes, mimeType: baseMime, filename: `audio-${index + 1}.${extension}` }
  }

  async voiceConsent(body) {
    assertKeys(body, [])
    return mapVoiceConsent(await this.voiceFetch('/v1/tools/voice-profiles/consent'))
  }

  async voiceProfilesList(body) {
    assertKeys(body, [])
    const profiles = await this.refreshVoiceProfiles({ force: true })
    return { profiles: profiles ?? [] }
  }

  async voiceProfileCreate(body) {
    assertKeys(body, ['label', 'sensitivity', 'consentVersion', 'clips'])
    const label = requireString(body.label, 'label', { min: 1, max: VOICE_LIMITS.maxLabelLength }).trim()
    if (!label) throw new SafeError(400, 'invalid_body', 'A profile label is required.')
    if (!['relaxed', 'standard', 'strict'].includes(body.sensitivity)) {
      throw new SafeError(400, 'invalid_body', 'Choose a valid sensitivity.')
    }
    const consentVersion = requireString(body.consentVersion, 'consentVersion', { min: 1, max: 200 })
    if (!Array.isArray(body.clips) || body.clips.length < 1 || body.clips.length > VOICE_LIMITS.maxClips) {
      throw new SafeError(400, 'invalid_body', 'Provide one or two voice clips.')
    }
    const clips = body.clips.map((clip, index) => this.voiceClip(clip, index))
    if (this.voiceProfiles === null) {
      try { await this.refreshVoiceProfiles() } catch { /* fall through; server decides */ }
    }
    const isFirst = Array.isArray(this.voiceProfiles) && this.voiceProfiles.length === 0
    const form = new FormData()
    clips.forEach((clip) => form.append('files', new Blob([clip.bytes], { type: clip.mimeType }), clip.filename))
    form.append('consent_accepted', 'true')
    form.append('consent_version', consentVersion)
    form.append('label', label)
    form.append('sensitivity', body.sensitivity)
    if (isFirst) form.append('is_default', 'true')
    const result = await this.voiceFetch('/v1/tools/voice-profiles', { method: 'POST', body: form })
    const profile = mapVoiceProfile(result)
    let profiles = this.voiceProfiles
    try { profiles = await this.refreshVoiceProfiles({ force: true }) } catch { /* ignore */ }
    if (profile.id) {
      try {
        await this.writeGlobal(global => ({ ...global, voice: { ...global.voice, profileId: profile.id } }))
      } catch { /* ignore */ }
    }
    const found = profiles?.find(item => item.id === profile.id) ?? profile
    this.notifyVoiceState()
    return { profile: found }
  }

  async voiceSample(body) {
    assertKeys(body, ['profileId', 'clip'])
    const profileId = requireString(body.profileId, 'profileId', { min: 1, max: 200 })
    const clip = this.voiceClip(body.clip, 0)
    const form = new FormData()
    form.append('file', new Blob([clip.bytes], { type: clip.mimeType }), clip.filename)
    const result = await this.voiceFetch(`/v1/tools/voice-profiles/${encodeURIComponent(profileId)}/samples`, {
      method: 'POST', body: form,
    })
    const profile = mapVoiceProfile(result)
    try { await this.refreshVoiceProfiles({ force: true }) } catch { /* ignore */ }
    return { profile }
  }

  async voiceTest(body) {
    assertKeys(body, ['profileId', 'clip'])
    const profileId = requireString(body.profileId, 'profileId', { min: 1, max: 200 })
    const clip = this.voiceClip(body.clip, 0)
    const form = new FormData()
    form.append('file', new Blob([clip.bytes], { type: clip.mimeType }), clip.filename)
    const result = await this.voiceFetch(`/v1/tools/voice-profiles/${encodeURIComponent(profileId)}/test`, {
      method: 'POST', body: form,
    })
    return mapVoiceTest(result)
  }

  voiceUpdatePayload(body) {
    assertKeys(body, ['profileId', 'label', 'sensitivity', 'isDefault'])
    const profileId = requireString(body.profileId, 'profileId', { min: 1, max: 200 })
    const payload = {}
    if (body.label !== undefined) {
      const label = requireString(body.label, 'label', { min: 1, max: VOICE_LIMITS.maxLabelLength }).trim()
      if (!label) throw new SafeError(400, 'invalid_body', 'A profile label is required.')
      payload.label = label
    }
    if (body.sensitivity !== undefined) {
      if (!['relaxed', 'standard', 'strict'].includes(body.sensitivity)) {
        throw new SafeError(400, 'invalid_body', 'Choose a valid sensitivity.')
      }
      payload.sensitivity = body.sensitivity
    }
    if (body.isDefault !== undefined) {
      requireBoolean(body.isDefault, 'isDefault')
      payload.is_default = body.isDefault
    }
    if (Object.keys(payload).length === 0) throw new SafeError(400, 'invalid_body', 'Nothing to update.')
    return { profileId, payload }
  }

  async voiceUpdate(body) {
    const { profileId, payload } = this.voiceUpdatePayload(body)
    const result = await this.voiceFetch(`/v1/tools/voice-profiles/${encodeURIComponent(profileId)}`, {
      method: 'PATCH', body: JSON.stringify(payload),
    })
    const profile = mapVoiceProfile(result)
    try { await this.refreshVoiceProfiles({ force: true }) } catch { /* ignore */ }
    return { profile }
  }

  async voiceDelete(body) {
    assertKeys(body, ['profileId'])
    const profileId = requireString(body.profileId, 'profileId', { min: 1, max: 200 })
    await this.voiceFetch(`/v1/tools/voice-profiles/${encodeURIComponent(profileId)}`, { method: 'DELETE' })
    let profiles = this.voiceProfiles
    try { profiles = await this.refreshVoiceProfiles({ force: true }) } catch { /* ignore */ }
    if (this.global.voice.profileId === profileId) {
      const next = profiles?.find(item => item.isDefault)?.id ?? profiles?.[0]?.id ?? null
      await this.writeGlobal(global => ({ ...global, voice: { ...global.voice, profileId: next } }))
    }
    if (this.global.voice.voiceLockEnabled && Array.isArray(profiles) && profiles.length === 0) {
      // Removing the last profile removes the Voice Lock layer, not Radient
      // STT itself; the provider remains selected and usable without a filter.
      await this.writeGlobal(global => ({
        ...global, voice: { ...global.voice, voiceLockEnabled: false, profileId: null },
      }))
    }
    this.notifyVoiceState()
    return {}
  }

  async restoreVoiceSelectionIfOurs() {
    const speech = this.service('speechToText')
    const previous = this.global.voice.previousSelection
    if (!speech || !previous) return
    let selection
    try { selection = speech.snapshot()?.selection } catch { return }
    if (!selection || selection.mode !== 'explicit' || selection.providerId !== VOICE_PROVIDER_ID) return
    try {
      await speech.configure({
        providerId: previous.mode === 'auto' ? 'auto' : previous.providerId,
        language: previous.language ?? selection.language,
      })
    } catch { /* missing service/provider: leave the saved selection alone */ }
  }

  async voiceProviderSet(body) {
    assertKeys(body, ['enabled', 'voiceLockEnabled', 'profileId'])
    requireBoolean(body.enabled, 'enabled')
    if (body.voiceLockEnabled !== undefined) requireBoolean(body.voiceLockEnabled, 'voiceLockEnabled')
    if (body.profileId !== undefined && body.profileId !== null && typeof body.profileId !== 'string') {
      throw new SafeError(400, 'invalid_body', 'profileId must be a string or null.')
    }
    if (!body.enabled && body.voiceLockEnabled === true) {
      throw new SafeError(400, 'invalid_body', 'Turn on Radient speech-to-text before turning on Voice Lock.')
    }
    if (body.enabled) {
      const speech = this.service('speechToText')
      if (!speech || typeof speech.configure !== 'function') {
        throw new SafeError(503, 'service_unavailable', 'Speech-to-text is not available in this DSH build.')
      }
      if (!this.signedIn) {
        if (!(await this.readAccountRecord())) throw new SafeError(401, 'sign_in_required', SIGN_IN_MESSAGE)
        this.signedIn = true
      }
      // `enabled` picks the Radient STT provider. Voice Lock is an orthogonal
      // opt-in: it needs a voice profile but STT without it must not.
      const wantsLock = body.voiceLockEnabled === undefined
        ? (this.global.voice.enabled === true && this.global.voice.voiceLockEnabled === true)
        : body.voiceLockEnabled === true
      let profiles = this.voiceProfiles
      if (wantsLock || body.profileId !== undefined) {
        try { profiles = await this.refreshVoiceProfiles({ force: true }) } catch (error) {
          if (error instanceof SafeError && error.status === 401) throw error
          throw new SafeError(502, 'voice_unavailable', 'Could not load your Radient voice profiles.')
        }
      }
      let profileId = body.profileId !== undefined ? body.profileId : this.global.voice.profileId
      if (wantsLock) {
        if (!Array.isArray(profiles) || profiles.length === 0) {
          throw new SafeError(400, 'profile_required', 'Set up a Radient Voice Lock profile first.')
        }
        if (profileId !== null && profileId !== undefined && !profiles.some(item => item.id === profileId)) {
          if (body.profileId !== undefined) {
            throw new SafeError(400, 'profile_not_found', 'That Radient Voice Lock profile could not be found.')
          }
          profileId = profiles.find(item => item.isDefault)?.id ?? profiles[0]?.id ?? null
        }
        if (profileId === null || profileId === undefined) {
          profileId = profiles.find(item => item.isDefault)?.id ?? profiles[0]?.id ?? null
        }
      } else if (body.profileId !== undefined && profileId !== null
          && Array.isArray(profiles) && profiles.length > 0
          && !profiles.some(item => item.id === profileId)) {
        throw new SafeError(400, 'profile_not_found', 'That Radient Voice Lock profile could not be found.')
      }
      let snapshot
      try { snapshot = speech.snapshot()?.selection } catch { snapshot = undefined }
      const currentIsOurs = snapshot?.mode === 'explicit' && snapshot?.providerId === VOICE_PROVIDER_ID
      const previousSelection = currentIsOurs
        ? this.global.voice.previousSelection
        : (snapshot ? { mode: snapshot.mode, providerId: snapshot.providerId, language: snapshot.language } : null)
      const language = this.global.voice.previousSelection?.language ?? snapshot?.language ?? 'auto'
      const before = this.global.voice
      await this.writeGlobal(global => ({
        ...global,
        voice: { ...global.voice, enabled: true, voiceLockEnabled: wantsLock, profileId, previousSelection },
      }))
      try {
        await speech.configure({ providerId: VOICE_PROVIDER_ID, language })
      } catch {
        await this.writeGlobal(global => ({ ...global, voice: before }))
        throw new SafeError(503, 'service_unavailable', 'Could not select Radient speech-to-text in DSH.')
      }
      this.notifyVoiceState()
      return this.buildState()
    }
    // Disabling the STT provider also drops the Voice Lock layer. Restore the
    // previous selection only while the current selection is still ours.
    let nextProfileId = this.global.voice.profileId
    if (body.profileId !== undefined) nextProfileId = body.profileId === null ? null : requireString(body.profileId, 'profileId', { max: 200 })
    await this.restoreVoiceSelectionIfOurs()
    await this.writeGlobal(global => ({
      ...global,
      voice: { ...global.voice, enabled: false, voiceLockEnabled: false, profileId: nextProfileId, previousSelection: null },
    }))
    this.notifyVoiceState()
    return this.buildState()
  }

  async transcribeWithVoiceLock(input, signal) {
    // The DSH speech provider is one entry point for two modes. Plain Radient
    // STT is the default; Voice Lock is an explicit opt-in layer on the same
    // billable endpoint. Never send voiceprint fields when the user has not
    // opted into Voice Lock.
    const voiceLock = this.global.voice.voiceLockEnabled === true
    const surface = voiceLock ? 'Radient Voice Lock' : 'Radient speech-to-text'
    let payload
    try { payload = await this.readAccountRecord() } catch { payload = null }
    if (!payload) throw speechError('sign-in-required', 'Sign in to Radient to use speech-to-text.')
    let token
    try { token = await this.getAccessToken() } catch {
      throw speechError('sign-in-required', 'Sign in to Radient to use speech-to-text.')
    }
    const audio = input?.audio
    if (!(audio instanceof Uint8Array) || audio.byteLength === 0) {
      throw speechError('invalid-audio', 'The audio recording is not valid.')
    }
    let profileId = null
    if (voiceLock) {
      if (this.voiceProfiles === null) {
        try { await this.refreshVoiceProfiles({ force: true }) } catch (error) {
          if (error instanceof SafeError && error.status === 401) {
            throw speechError('sign-in-required', 'Sign in to Radient to use speech-to-text.')
          }
          throw speechError('service-error', 'Radient Voice Lock is unavailable right now.')
        }
      }
      if (!Array.isArray(this.voiceProfiles) || this.voiceProfiles.length === 0) {
        throw speechError('service-error', 'Set up a Radient Voice Lock profile in Settings → Radient.')
      }
      profileId = this.global.voice.profileId
      if (profileId && !this.voiceProfiles.some(item => item.id === profileId)) {
        try { await this.refreshVoiceProfiles({ force: true }) } catch { /* ignore */ }
        if (!this.voiceProfiles.some(item => item.id === profileId)) {
          throw speechError('service-error', 'The selected Radient Voice Lock profile no longer exists.')
        }
      }
      if (profileId === null || profileId === undefined) profileId = 'default'
    }
    const language = typeof input.language === 'string' ? input.language : 'auto'
    const makeForm = () => {
      const form = new FormData()
      form.append('file', new Blob([audio], { type: 'audio/wav' }), 'audio.wav')
      if (voiceLock) {
        form.append('speaker_isolation', 'voiceprint')
        form.append('voice_profile_id', profileId)
        form.append('isolation_fail_mode', 'closed')
        form.append('model', VOICE_MODEL)
      }
      if (/^[a-z]{2}$/.test(language)) form.append('language', language)
      return form
    }
    const started = this.now()
    const timeoutSignal = AbortSignal.timeout(this.config.speechTimeoutMs)
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
    const doFetch = bearer => this.fetchImpl(`${API_ORIGIN}/v1/tools/transcriptions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${bearer}`, accept: 'application/json' },
      body: makeForm(),
      signal: combined,
      redirect: 'error',
    })
    let response
    try {
      response = await doFetch(token)
    } catch (error) {
      if (signal?.aborted) throw speechError('timeout', `The ${surface} transcription was cancelled.`)
      if (timeoutSignal.aborted || isAbortLike(error)) throw speechError('timeout', `${surface} timed out.`)
      throw speechError('service-unavailable', 'Could not reach Radient. Check your connection and try again.')
    }
    if (response.status === 401) {
      // Auth was rejected before processing, so one retry after a forced refresh is safe.
      let refreshed
      try { refreshed = await this.refreshAccessToken(true) } catch {
        throw speechError('sign-in-required', 'Sign in to Radient to use speech-to-text.')
      }
      try {
        response = await doFetch(refreshed.accessToken)
      } catch (error) {
        if (signal?.aborted) throw speechError('timeout', `The ${surface} transcription was cancelled.`)
        if (timeoutSignal.aborted || isAbortLike(error)) throw speechError('timeout', `${surface} timed out.`)
        throw speechError('service-unavailable', 'Could not reach Radient. Check your connection and try again.')
      }
      if (response.status === 401) {
        await this.handleAuthInvalidated()
        throw speechError('sign-in-required', 'Sign in to Radient to use speech-to-text.')
      }
    }
    const inferenceSeconds = Math.max(0, (this.now() - started) / 1000)
    const audioSeconds = wavAudioSeconds(audio)
    if (response.status !== 200) {
      let body = null
      try { body = await response.json() } catch { /* ignore */ }
      const code = body?.code
      if (response.status === 402) throw speechError('quota-exceeded', `${surface} has no remaining credit.`)
      if (response.status === 429) throw speechError('rate-limited', `${surface} is rate limiting requests. Try again shortly.`)
      if (response.status === 408 || response.status === 504) throw speechError('timeout', `${surface} timed out.`)
      if (response.status === 400 || response.status === 413 || response.status === 415) {
        throw speechError('invalid-audio', 'Radient could not use this recording as audio.')
      }
      if (response.status === 500 || response.status === 503) {
        throw speechError('service-unavailable', `${surface} is temporarily unavailable.`)
      }
      if (response.status === 403 && code === 'personal_auth_required') {
        throw speechError('service-error', 'Radient speech-to-text needs a personal Radient sign-in.')
      }
      throw speechError('service-error', `${surface} could not transcribe this recording.`)
    }
    let raw
    try { raw = await response.json() } catch {
      throw speechError('service-error', `${surface} returned an unexpected response.`)
    }
    // The account API returns its success envelope `{ msg, result }`. Read the
    // result, not the envelope: speaker_isolation lives on the transcription.
    const body = unwrapApiResult(raw)
    if (voiceLock) {
      const verdict = evaluateVoiceLockResponse(body)
      if (!verdict.accepted) {
        throw speechError('service-error', 'Radient Voice Lock could not confirm that the transcript was filtered.')
      }
      return { text: verdict.text, audioSeconds, inferenceSeconds }
    }
    if (!body || typeof body.text !== 'string') {
      throw speechError('service-error', 'Radient speech-to-text returned an unexpected response.')
    }
    return { text: body.text, audioSeconds, inferenceSeconds }
  }

  // --------------------------------------------------------------------- Agent Hub API

  pluralFor(kind) {
    if (kind === 'agent') return 'agents'
    if (kind === 'skill') return 'skills'
    if (kind === 'team') return 'teams'
    return null
  }

  async assertOrgMembership(tenantId) {
    const me = mapMe(await this.apiGet('/v1/me'))
    this.membershipsCache = me.memberships
    if (!me.memberships.some(m => m.tenantId === tenantId)) {
      throw new SafeError(400, 'not_a_member', 'You are not a member of that organization.')
    }
  }

  hubListPath(kind, visibility, tenantId) {
    const plural = this.pluralFor(kind)
    if (visibility === 'org') return `/v1/tenants/${encodeURIComponent(tenantId)}/${plural}`
    return `/v1/${plural}`
  }

  async hubFetchList(kind, visibility, tenantId) {
    const rows = []
    let total = 0
    for (let page = 1; page <= 3; page += 1) {
      const base = this.hubListPath(kind, visibility, tenantId)
      const data = await this.apiGet(`${base}?page=${page}&per_page=100`)
      const records = Array.isArray(data?.records) ? data.records : []
      if (page === 1) total = typeof data?.total_records === 'number' ? data.total_records : records.length
      for (const raw of records) {
        rows.push(mapHubRow(kind, raw, {
          visibility, tenantId: visibility === 'org' ? tenantId : null,
          installed: this.isInstalled(kind, raw?.id, visibility, tenantId),
        }))
      }
      if (records.length < 100 || rows.length >= total) break
    }
    return rows
  }

  isInstalled(kind, hubId, visibility, tenantId) {
    if (kind !== 'skill') return false
    return this.listHubLinks().some(link =>
      link.kind === 'skill' && link.hubId === hubId && link.visibility === visibility
      && (link.tenantId ?? null) === (visibility === 'org' ? (tenantId ?? null) : null))
  }

  async hubSearch(body) {
    assertKeys(body, ['query', 'kind', 'visibility', 'tenantId'])
    const kind = body.kind === undefined ? 'all' : body.kind
    if (!['all', 'agent', 'skill', 'team'].includes(kind)) {
      throw new SafeError(400, 'invalid_body', 'Choose a valid Hub kind.')
    }
    const visibility = body.visibility === undefined ? 'public' : body.visibility
    if (visibility !== 'public' && visibility !== 'org') {
      throw new SafeError(400, 'invalid_body', 'Choose public or organization visibility.')
    }
    const query = body.query === undefined ? '' : requireString(body.query, 'query', { min: 0, max: 200 })
    let tenantId = null
    if (visibility === 'org') {
      tenantId = requireString(body.tenantId, 'tenantId', { min: 1, max: 200 })
      await this.assertOrgMembership(tenantId)
    }
    const kinds = kind === 'all' ? ['agent', 'skill', 'team'] : [kind]
    const items = []
    for (const one of kinds) {
      try {
        items.push(...await this.hubFetchList(one, visibility, tenantId))
      } catch (error) {
        if (kind === 'all' && error instanceof SafeError && error.status === 404) continue
        throw error
      }
    }
    const needle = query.trim().toLowerCase()
    const filtered = needle
      ? items.filter(item => `${item.name}\n${item.description}`.toLowerCase().includes(needle))
      : items
    return { items: filtered, total: filtered.length }
  }

  async hubDetailRaw(kind, id, visibility, tenantId) {
    const plural = this.pluralFor(kind)
    const base = visibility === 'org'
      ? `/v1/tenants/${encodeURIComponent(tenantId)}/${plural}`
      : `/v1/${plural}`
    return this.apiGet(`${base}/${encodeURIComponent(id)}`)
  }

  async hubDetail(body) {
    assertKeys(body, ['kind', 'id', 'visibility', 'tenantId'])
    if (!['agent', 'skill', 'team'].includes(body.kind)) {
      throw new SafeError(400, 'invalid_body', 'Choose a valid Hub kind.')
    }
    const id = requireString(body.id, 'id', { min: 1, max: 200 })
    const visibility = body.visibility === 'org' ? 'org' : 'public'
    if (body.visibility !== undefined && body.visibility !== 'public' && body.visibility !== 'org') {
      throw new SafeError(400, 'invalid_body', 'Choose public or organization visibility.')
    }
    let tenantId = null
    if (visibility === 'org') {
      tenantId = requireString(body.tenantId, 'tenantId', { min: 1, max: 200 })
      await this.assertOrgMembership(tenantId)
    }
    const raw = await this.hubDetailRaw(body.kind, id, visibility, tenantId)
    return mapHubDetail(body.kind, raw, { visibility, tenantId })
  }

  async hubInstall(body) {
    assertKeys(body, ['kind', 'id', 'visibility', 'tenantId', 'subscribe'])
    if (body.kind !== 'skill') {
      throw new SafeError(400, 'kind_unsupported', 'Only Agent Hub skills can be installed in this version.')
    }
    const id = requireString(body.id, 'id', { min: 1, max: 200 })
    const visibility = body.visibility === 'org' ? 'org' : 'public'
    if (body.visibility !== undefined && body.visibility !== 'public' && body.visibility !== 'org') {
      throw new SafeError(400, 'invalid_body', 'Choose public or organization visibility.')
    }
    let tenantId = null
    if (visibility === 'org') {
      tenantId = requireString(body.tenantId, 'tenantId', { min: 1, max: 200 })
      await this.assertOrgMembership(tenantId)
    }
    if (body.subscribe !== undefined) requireBoolean(body.subscribe, 'subscribe')
    const raw = await this.hubDetailRaw('skill', id, visibility, tenantId)
    if (raw?.bundle) throw new SafeError(400, 'bundle_unsupported', 'Bundle skills are not supported in this version.')
    if (!Array.isArray(raw?.files)) {
      throw new SafeError(400, 'invalid_hub_item', 'This Hub skill has no installable files.')
    }
    const { files, baseline } = validateSkillFiles(raw.files)
    const hubId = typeof raw.id === 'string' && raw.id ? raw.id : id
    if (this.listHubLinks().some(link =>
      link.kind === 'skill' && link.hubId === hubId && link.visibility === visibility
      && (link.tenantId ?? null) === tenantId)) {
      throw new SafeError(409, 'already_installed', 'This skill is already installed.')
    }
    const revision = typeof raw.revision === 'string' ? raw.revision : ''
    if (!revision) throw new SafeError(400, 'invalid_hub_item', 'This Hub skill has no revision identifier.')
    await mkdir(this.hubSkillsRoot, { recursive: true, mode: 0o700 })
    const installedName = await this.chooseInstalledName(deriveInstalledName(raw.name, hubId))
    await this.writeSkillTree(installedName, files, { replace: false })
    const link = {
      id: randomUUID(),
      kind: 'skill',
      visibility,
      tenantId: visibility === 'org' ? tenantId : null,
      hubId,
      slug: String(raw.id ?? id),
      installedName,
      title: typeof raw.name === 'string' ? raw.name : '',
      subscribe: body.subscribe === true,
      autoPush: false,
      autoPushAfter: null,
      revision,
      contentRevision: typeof raw.content_revision === 'number' ? raw.content_revision : 0,
      baseline,
      state: 'in-sync',
      lastCheckedAt: null,
      lastPulledAt: null,
      lastError: null,
    }
    await this.store.putLink(link)
    this.invalidateSkills()
    return { link: this.projectLink(link) }
  }

  async chooseInstalledName(base) {
    for (let n = 0; n < 100; n += 1) {
      const candidate = n === 0 ? base : `${base}-${n + 1}`
      if (!isKebabName(candidate)) continue
      const usedByLink = this.listHubLinks().some(link => link.installedName === candidate)
      if (usedByLink) continue
      let exists = false
      try { await lstat(path.join(this.hubSkillsRoot, candidate)); exists = true } catch { exists = false }
      if (!exists) return candidate
    }
    throw new SafeError(409, 'installed_name_unavailable', 'Could not choose a local name for this Hub skill.')
  }

  async writeStagedSkill(files) {
    const stagingRoot = path.join(this.hubSkillsRoot, '.staging')
    await mkdir(stagingRoot, { recursive: true, mode: 0o700 })
    const staging = path.join(stagingRoot, randomUUID())
    await mkdir(staging, { recursive: true, mode: 0o700 })
    try {
      for (const file of files) {
        if (hubPathProblem(file.path)) throw new SafeError(400, 'invalid_hub_path', 'This Hub skill contains an unsafe file path.')
        const target = path.resolve(staging, ...file.path.split('/'))
        if (!target.startsWith(`${path.resolve(staging)}${path.sep}`)) {
          throw new SafeError(400, 'invalid_hub_path', 'This Hub skill contains an unsafe file path.')
        }
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 })
        const handle = await openFileHandle(target, 'wx', 0o600)
        try {
          await handle.writeFile(file.content, 'utf8')
          await handle.sync()
        } finally {
          await handle.close()
        }
      }
      return staging
    } catch (error) {
      await rm(staging, { recursive: true, force: true }).catch(() => {})
      throw error
    }
  }

  async writeSkillTree(installedName, files, { replace }) {
    const staging = await this.writeStagedSkill(files)
    const final = path.join(this.hubSkillsRoot, installedName)
    const backup = path.join(this.hubSkillsRoot, `.backup-${randomUUID()}`)
    let hadOld = false
    if (replace) {
      try { await rename(final, backup); hadOld = true } catch (error) {
        if (error?.code !== 'ENOENT') {
          await rm(staging, { recursive: true, force: true }).catch(() => {})
          throw error
        }
      }
    }
    try {
      await rename(staging, final)
    } catch (error) {
      if (hadOld) await rename(backup, final).catch(() => {})
      await rm(staging, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    if (hadOld) await rm(backup, { recursive: true, force: true }).catch(() => {})
  }

  async localTree(installedName) {
    const dir = path.join(this.hubSkillsRoot, installedName)
    const files = []
    let unsafe = false
    const walk = async (current, prefix) => {
      let entries
      try { entries = await readdir(current, { withFileTypes: true }) } catch (error) {
        if (error?.code === 'ENOENT') return
        throw error
      }
      for (const entry of entries) {
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name
        if (entry.isSymbolicLink()) { unsafe = true; continue }
        if (entry.isDirectory()) { await walk(path.join(current, entry.name), rel); continue }
        if (!entry.isFile()) { unsafe = true; continue }
        let data
        try { data = await readFile(path.join(current, entry.name)) } catch { unsafe = true; continue }
        files.push({ path: rel, sha256: sha256Hex(data) })
      }
    }
    let rootStat
    try { rootStat = await lstat(dir) } catch (error) {
      if (error?.code === 'ENOENT') return { files: [], treeHash: '', missing: true, unsafe: false }
      throw error
    }
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      return { files: [], treeHash: '', missing: false, unsafe: true }
    }
    await walk(dir, '')
    files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    const treeHash = files.length ? treeHashFromBaseline(files) : ''
    return { files, treeHash, missing: false, unsafe }
  }

  async updateLinkRecord(link) {
    await this.store.putLink(link)
  }

  async syncOneLink(link, { manual }) {
    const checkedAt = this.now()
    let raw
    try {
      raw = await this.hubDetailRaw('skill', link.hubId, link.visibility, link.tenantId)
    } catch {
      await this.updateLinkRecord({ ...link, state: 'error', lastCheckedAt: checkedAt, lastError: 'Could not check the Hub.' })
      return false
    }
    const revision = typeof raw?.revision === 'string' ? raw.revision : ''
    if (!revision) {
      await this.updateLinkRecord({ ...link, state: 'error', lastCheckedAt: checkedAt, lastError: 'The Hub returned no revision.' })
      return false
    }
    let local
    try { local = await this.localTree(link.installedName) } catch {
      await this.updateLinkRecord({ ...link, state: 'error', lastCheckedAt: checkedAt, lastError: 'Could not read the local skill copy.' })
      return false
    }
    const localMatches = !local.unsafe && !local.missing && local.treeHash === link.baseline.treeHash
    if (revision === link.revision) {
      await this.updateLinkRecord({
        ...link,
        state: localMatches ? 'in-sync' : 'local-modified',
        lastCheckedAt: checkedAt,
        lastError: null,
      })
      return false
    }
    if (!localMatches) {
      await this.updateLinkRecord({
        ...link, state: 'local-modified', lastCheckedAt: checkedAt, lastError: null,
      })
      return false
    }
    if (!manual && link.subscribe !== true) {
      await this.updateLinkRecord({
        ...link, state: 'update-available', lastCheckedAt: checkedAt, lastError: null,
      })
      return false
    }
    let validated
    try { validated = validateSkillFiles(Array.isArray(raw.files) ? raw.files : []) } catch {
      await this.updateLinkRecord({
        ...link, state: 'error', lastCheckedAt: checkedAt,
        lastError: 'The Hub update has an invalid file layout.',
      })
      return false
    }
    // The local copy may have changed while the detail read was in flight; re-check before replacing it.
    let again
    try { again = await this.localTree(link.installedName) } catch { again = null }
    if (!again || again.unsafe || again.missing || again.treeHash !== link.baseline.treeHash) {
      await this.updateLinkRecord({
        ...link, state: 'conflict', lastCheckedAt: checkedAt,
        lastError: 'The local copy changed while updating.',
      })
      return false
    }
    try {
      await this.writeSkillTree(link.installedName, validated.files, { replace: true })
    } catch {
      await this.updateLinkRecord({
        ...link, state: 'error', lastCheckedAt: checkedAt,
        lastError: 'Could not write the updated skill files.',
      })
      return false
    }
    await this.updateLinkRecord({
      ...link,
      revision,
      contentRevision: typeof raw.content_revision === 'number' ? raw.content_revision : link.contentRevision,
      baseline: validated.baseline,
      state: 'in-sync',
      lastCheckedAt: checkedAt,
      lastPulledAt: this.now(),
      lastError: null,
    })
    this.invalidateSkills()
    return true
  }

  async runHubSync({ linkId }) {
    if (this.syncing) throw new SafeError(409, 'sync_in_progress', 'Agent Hub is already syncing.')
    this.syncing = true
    try {
      const record = await this.readAccountRecord()
      if (!record) throw new SafeError(401, 'sign_in_required', SIGN_IN_MESSAGE)
      this.signedIn = true
      let targets
      if (linkId !== undefined && linkId !== null) {
        const link = this.store.getLink(linkId)
        if (!link) throw new SafeError(404, 'unknown_link', 'That installed Hub skill could not be found.')
        targets = [link]
      } else {
        targets = this.listHubLinks().filter(link => link.subscribe === true)
      }
      let checked = 0
      let updated = 0
      for (const link of targets) {
        checked += 1
        try {
          if (await this.syncOneLink(link, { manual: linkId !== undefined && linkId !== null })) updated += 1
        } catch {
          await this.updateLinkRecord({ ...link, state: 'error', lastCheckedAt: this.now(), lastError: 'Could not sync this skill.' })
        }
      }
      return { checked, updated, links: this.listHubLinks().map(link => this.projectLink(link)) }
    } finally {
      this.syncing = false
    }
  }

  async hubSync(body) {
    assertKeys(body, ['linkId'])
    if (body.linkId !== undefined && body.linkId !== null) {
      requireString(body.linkId, 'linkId', { min: 1, max: 200 })
    }
    const previous = this.syncChain
    const run = previous.then(() => this.runHubSync({ linkId: body.linkId }))
    this.syncChain = run.then(() => {}, () => {})
    return run
  }

  async hubLink(body) {
    assertKeys(body, ['linkId', 'subscribe', 'autoPush'])
    const linkId = requireString(body.linkId, 'linkId', { min: 1, max: 200 })
    const link = this.store.getLink(linkId)
    if (!link) throw new SafeError(404, 'unknown_link', 'That installed Hub skill could not be found.')
    if (body.subscribe !== undefined) requireBoolean(body.subscribe, 'subscribe')
    if (body.autoPush !== undefined) requireBoolean(body.autoPush, 'autoPush')
    if (body.autoPush === true) {
      throw new SafeError(400, 'auto_push_unsupported', 'Automatic publishing is not included in this version.')
    }
    const next = {
      ...link,
      ...(body.subscribe !== undefined ? { subscribe: body.subscribe } : {}),
      ...(body.autoPush !== undefined ? { autoPush: false } : {}),
    }
    await this.store.putLink(next)
    return { link: this.projectLink(next) }
  }

  async hubUninstall(body) {
    assertKeys(body, ['linkId'])
    const linkId = requireString(body.linkId, 'linkId', { min: 1, max: 200 })
    const link = this.store.getLink(linkId)
    if (!link) throw new SafeError(404, 'unknown_link', 'That installed Hub skill could not be found.')
    const dir = path.join(this.hubSkillsRoot, link.installedName)
    const rel = path.relative(this.hubSkillsRoot, dir)
    if (!isKebabName(link.installedName) || rel.startsWith('..') || path.isAbsolute(rel) || rel.includes(path.sep)) {
      throw new SafeError(400, 'invalid_link', 'This installed skill path is not managed by Radient.')
    }
    try {
      const stat = await lstat(dir)
      if (stat.isSymbolicLink()) await unlink(dir)
      else await rm(dir, { recursive: true, force: true })
    } catch (error) {
      if (error?.code !== 'ENOENT') throw new SafeError(500, 'uninstall_failed', 'Could not remove the installed skill files.')
    }
    await this.store.deleteLink(linkId)
    this.invalidateSkills()
    return {}
  }

  // --------------------------------------------------------------------- Radient Guard telemetry

  guardConsentContext() {
    const consent = this.global.guard && this.global.guard.consent
    return consent && typeof consent === 'object' ? consent : null
  }

  guardHasTraceScope() {
    const consent = this.guardConsentContext()
    return Boolean(consent && Array.isArray(consent.scopes) && consent.scopes.includes('trace_detail'))
  }

  guardCaptureEnabled() {
    const selectedTenantId = this.global.selectedTenantId
    const view = this.guardView
    return !this.disposed && this.signedIn === true
      && view?.consentLive === true
      && view.tenantId === selectedTenantId
      && this.guardConsentContext()?.tenantId === selectedTenantId
      && this.global.guard.shareSessions === true
      && this.guardHasTraceScope()
      && Boolean(this.guardCredential)
  }

  buildGuardState() {
    const view = this.guardView
    const consent = this.guardConsentContext()
    const consentLive = view?.consentLive === true
    return {
      status: view?.status ?? 'unknown',
      checked: Boolean(view),
      tenantId: view?.tenantId ?? consent?.tenantId ?? null,
      orgDisplayName: view?.orgDisplayName ?? this.global.guard.orgName ?? null,
      prompt: view?.prompt ?? null,
      shareSessions: this.global.guard.shareSessions === true,
      traceAllowed: Boolean(consentLive && consent && Array.isArray(consent.scopes) && consent.scopes.includes('trace_detail')),
      scopes: consentLive && consent ? [...consent.scopes] : null,
      pending: this.guardPending.length,
      lastCheckedAt: view?.checkedAt ?? null,
      stopReason: view?.stopReason ?? null,
      promptDeclined: Boolean(view?.prompt && this.global.guard.declinedDigest === view.prompt.renderedTermsDigest),
    }
  }

  async readGuardCredential() {
    if (!this.global.guard.installId) return null
    let record
    try { record = await this.credentials()?.readRecord?.(GUARD_CREDENTIAL_KEY) } catch { return null }
    if (!record || record.kind !== 'grant' || !record.payload || typeof record.payload !== 'object') return null
    const payload = record.payload
    if (payload.format !== GUARD_CREDENTIAL_FORMAT) return null
    if (payload.installId !== this.global.guard.installId) return null
    if (typeof payload.privateKeyPem !== 'string' || !payload.privateKeyPem || payload.privateKeyPem.length > 4096) return null
    if (typeof payload.publicKey !== 'string') return null
    const raw = Buffer.from(payload.publicKey, 'base64url')
    if (raw.length !== 32 || raw.toString('base64url') !== payload.publicKey) return null
    if (typeof payload.tenantId !== 'string' || !payload.tenantId) return null
    if (!(payload.enrolledAt === null || (typeof payload.enrolledAt === 'number' && Number.isFinite(payload.enrolledAt)))) return null
    if (!(payload.deviceId === null || typeof payload.deviceId === 'string')) return null
    if (!guardPublicKeyMatchesPrivate(payload.publicKey, payload.privateKeyPem)) return null
    return { ...payload }
  }

  async writeGuardCredential(credential) {
    const creds = this.credentials()
    if (!creds || typeof creds.modifyRecord !== 'function') {
      throw new SafeError(500, 'guard_credentials_unavailable', 'Guard could not store this computer’s key. Try again.')
    }
    await creds.modifyRecord(GUARD_CREDENTIAL_KEY, async () => ({ kind: 'grant', payload: credential }))
    this.guardCredential = credential
  }

  newGuardCredential(installId, tenantId) {
    const key = generateGuardInstallKey()
    return {
      format: GUARD_CREDENTIAL_FORMAT,
      installId,
      privateKeyPem: key.privateKeyPem,
      publicKey: key.publicKey,
      tenantId,
      enrolledAt: null,
      deviceId: null,
    }
  }

  async ensureGuardInstallId() {
    if (this.global.guard.installId) return this.global.guard.installId
    const generated = randomUUID().replace(/-/g, '')
    const next = await this.writeGlobal(global => ({
      ...global,
      guard: { ...global.guard, installId: global.guard.installId || generated },
    }))
    return next.guard.installId
  }

  async guardSelectedTenant() {
    let tenantId = this.global.selectedTenantId
    if (!tenantId) {
      const me = await this.loadMe()
      tenantId = await this.ensureDefaultTenant(me.memberships)
    }
    if (!tenantId) throw new SafeError(409, 'no_organization', 'Select an organization before using Radient Guard.')
    return tenantId
  }

  guardQuery(tenantId, installId) {
    return `tenant=${encodeURIComponent(tenantId)}&install_id=${encodeURIComponent(installId)}`
  }

  async guardRequest(routePath, { method = 'GET', json, retryOn401 = false } = {}) {
    const response = await this.accountFetch(routePath, {
      method,
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
      retryOn401,
      timeoutMs: method === 'GET' ? READ_TIMEOUT_MS : WRITE_TIMEOUT_MS,
    })
    const body = await this.readResponseBody(response)
    if (!response.ok) throw apiErrorFromResponse(response.status, body)
    return unwrapApiResult(body)
  }

  guardFlushTimerClear() {
    if (this.guardFlushTimer) clearTimeout(this.guardFlushTimer)
    this.guardFlushTimer = null
  }

  guardScheduleFlush() {
    if (this.guardFlushTimer || this.disposed) return
    const delays = [30_000, 60_000, 120_000, 300_000, 600_000, 900_000]
    const delay = delays[Math.min(Math.max(0, this.guardFlushFailures - 1), delays.length - 1)] ?? 30_000
    this.guardFlushTimer = setTimeout(() => {
      this.guardFlushTimer = null
      this.guardFlushQueue().catch(() => {})
    }, delay)
    this.guardFlushTimer.unref?.()
  }

  persistGuardPending() {
    const snapshot = this.guardPending.slice()
    const run = this.guardPendingChain.then(() => this.writeGlobal(global => ({
      ...global,
      guard: { ...global.guard, pending: snapshot },
    })))
    this.guardPendingChain = run.then(() => {}, () => {})
    return run
  }

  async clearGuardPending() {
    this.guardPending = []
    this.guardFlushTimerClear()
    await this.persistGuardPending().catch(() => {})
  }

  async setGuardConsentContext(context) {
    await this.writeGlobal(global => ({
      ...global,
      guard: { ...global.guard, consent: context },
    }))
  }

  guardSetUnavailable(tenantId, orgName) {
    this.guardFlushTimerClear()
    this.guardTurns.clear()
    this.guardView = {
      status: 'unavailable',
      tenantId: tenantId ?? null,
      orgDisplayName: orgName ?? null,
      prompt: null,
      namespaceEpoch: null,
      checkedAt: this.now(),
      stopReason: null,
      consentLive: false,
    }
  }

  async clearGuardConsentContext() {
    if (this.guardConsentContext() === null) return
    try {
      await this.writeGlobal(global => ({ ...global, guard: { ...global.guard, consent: null } }))
    } catch { /* keep capture disabled in memory */ }
  }

  async guardStopForServer(stopReason, options = {}) {
    this.guardFlushTimerClear()
    this.guardTurns.clear()
    this.guardFlushFailures = 0
    const tenantId = this.guardView?.tenantId ?? this.guardConsentContext()?.tenantId ?? this.global.selectedTenantId ?? null
    const orgName = this.guardView?.orgDisplayName ?? this.global.guard.orgName ?? null
    this.guardPending = []
    this.guardView = {
      status: options.status || 'stopped',
      tenantId,
      orgDisplayName: orgName,
      prompt: null,
      namespaceEpoch: this.global.guard.namespaceEpoch ?? null,
      checkedAt: this.now(),
      stopReason: stopReason || null,
      consentLive: false,
    }
    try {
      await this.clearGuardPending()
      await this.writeGlobal(global => ({
        ...global,
        guard: { ...global.guard, shareSessions: false, consent: null },
      }))
    } catch { /* keep the in-memory stop */ }
  }

  async guardResetForAccount() {
    this.guardFlushTimerClear()
    this.guardTurns.clear()
    this.guardFlushFailures = 0
    this.guardPending = []
    this.guardView = null
    try {
      await this.clearGuardPending()
      await this.writeGlobal(global => ({
        ...global,
        guard: {
          ...global.guard,
          shareSessions: false, consent: null, orgName: null,
          declinedDigest: null, namespaceEpoch: null,
        },
      }))
    } catch { /* best effort while signing out */ }
  }

  async guardResetForNamespaceChange() {
    this.guardFlushTimerClear()
    this.guardTurns.clear()
    this.guardFlushFailures = 0
    this.guardPending = []
    this.guardView = null
    await this.clearGuardPending().catch(() => {})
    try {
      await this.writeGlobal(global => ({ ...global, guard: { ...global.guard, consent: null } }))
    } catch { /* the new status is still applied; stale consent stays unusable without a view */ }
  }

  async guardResumeAfterSignIn() {
    if (this.disposed || this.signedIn !== true) return
    if (this.global.guard.shareSessions !== true || !this.global.guard.installId) return
    if (!this.guardCredential || this.guardView?.consentLive === true) return
    if (this.guardResumePromise) return this.guardResumePromise
    const run = this.refreshGuardStatus().catch(() => {})
    this.guardResumePromise = run
    try { await run } finally { if (this.guardResumePromise === run) this.guardResumePromise = null }
  }

  async refreshGuardStatus(tenantId = null) {
    const tenant = tenantId || await this.guardSelectedTenant()
    const installId = await this.ensureGuardInstallId()
    let raw
    try {
      raw = await this.apiGet(`/v1/guard/status?${this.guardQuery(tenant, installId)}`)
    } catch (error) {
      if (error instanceof SafeError && error.status === 404) {
        this.guardSetUnavailable(tenant, this.global.guard.orgName ?? null)
        return this.buildGuardState()
      }
      throw error
    }
    const parsed = normalizeGuardStatus(raw, tenant)
    if (!parsed) throw new SafeError(502, 'invalid_guard_response', 'Guard returned an unexpected response. Try again.')

    // namespace_epoch is monotonic: a rolling pod can answer with a lower
    // epoch after a higher one was observed. Discard that whole response.
    const previousEpoch = this.global.guard.namespaceEpoch
    const parsedEpoch = parsed.namespaceEpoch
    if (parsedEpoch !== null && previousEpoch !== null && parsedEpoch < previousEpoch) {
      return this.buildGuardState()
    }
    if (parsedEpoch !== null && (previousEpoch === null || parsedEpoch > previousEpoch)) {
      if (previousEpoch !== null) await this.guardResetForNamespaceChange()
      await this.writeGlobal(global => ({
        ...global, guard: { ...global.guard, namespaceEpoch: parsedEpoch },
      }))
    }
    const epoch = parsedEpoch ?? previousEpoch ?? null

    // A decline is remembered for that exact offer only. A new/changed
    // digest (or accepting again) clears it; doing nothing with no prompt
    // does not lose it.
    if (parsed.prompt && this.global.guard.declinedDigest
      && this.global.guard.declinedDigest !== parsed.prompt.renderedTermsDigest) {
      await this.writeGlobal(global => ({ ...global, guard: { ...global.guard, declinedDigest: null } }))
    }

    // A widened prompt (status consent_required) can coexist with the old
    // live consent. The binding endpoint is the authority on whether any
    // trace_detail consent is still usable; fetch it for both states.
    let binding = null
    let bindingErrorCode = null
    if (parsed.status === 'sharing' || parsed.status === 'consent_required') {
      try {
        const rawBinding = await this.apiGet(`/v1/guard/binding?${this.guardQuery(tenant, installId)}`)
        binding = normalizeGuardBinding(rawBinding)
        if (!binding || binding.tenantId !== tenant) {
          throw new SafeError(502, 'invalid_guard_response', 'Guard returned an unexpected response. Try again.')
        }
      } catch (error) {
        if (error instanceof SafeError && error.status === 404) {
          this.guardSetUnavailable(tenant, this.global.guard.orgName ?? null)
          return this.buildGuardState()
        }
        if (error instanceof SafeError && error.code && GUARD_STOP_CODES.has(error.code)) {
          bindingErrorCode = error.code
        } else {
          throw error
        }
      }
    }
    const consentLive = Boolean(binding)
    if (binding) {
      await this.setGuardConsentContext({
        tenantId: tenant,
        collectionRev: binding.collectionRev,
        revocationGen: binding.revocationGen,
        namespaceEpoch: epoch,
        scopes: binding.scopes,
      })
    } else if (parsed.status === 'sharing') {
      if (bindingErrorCode) {
        await this.guardStopForServer(bindingErrorCode)
        return this.buildGuardState()
      }
      throw new SafeError(502, 'invalid_guard_response', 'Guard returned an unexpected response. Try again.')
    } else if (parsed.status === 'consent_required') {
      await this.clearGuardConsentContext()
    }

    const orgName = parsed.prompt?.orgDisplayName
      ?? this.global.guard.orgName
      ?? this.membershipsCache.find(member => member.tenantId === tenant)?.tenantName
      ?? null
    this.guardView = {
      status: parsed.status,
      tenantId: tenant,
      orgDisplayName: orgName,
      prompt: parsed.prompt,
      namespaceEpoch: epoch,
      checkedAt: this.now(),
      stopReason: null,
      consentLive,
    }
    if (parsed.prompt?.orgDisplayName && parsed.prompt.orgDisplayName !== this.global.guard.orgName) {
      try {
        await this.writeGlobal(global => ({
          ...global,
          guard: { ...global.guard, orgName: parsed.prompt.orgDisplayName },
        }))
      } catch { /* display name is best effort */ }
    }
    if (consentLive) {
      this.guardFlushQueue().catch(() => {})
    } else {
      this.guardTurns.clear()
      this.guardFlushTimerClear()
      if (parsed.status === 'consent_required') await this.clearGuardPending()
    }
    return this.buildGuardState()
  }

  async guardStatus(body) {
    assertKeys(body, [])
    await this.refreshGuardStatus()
    return this.buildGuardState()
  }

  guardConsentEnvelope(prompt, installId, namespaceEpoch, credential, enroll) {
    const payload = buildGuardConsentPayload({
      prompt,
      installId,
      namespaceEpoch,
      nonce: randomBytes(16).toString('hex'),
      ts: Math.floor(this.now() / 1000),
      enroll: enroll ? {
        publicKey: credential.publicKey,
        deviceName: guardDeviceName(this.guardSurface),
      } : null,
    })
    return signGuardEnvelope(GUARD_CONSENT_DOMAIN, payload, credential.privateKeyPem, guardPublicKeyToKeyId(credential.publicKey))
  }

  async guardConsent(body) {
    assertKeys(body, ['accept', 'tenantId', 'renderedTermsDigest'])
    if (body.accept !== true) throw new SafeError(400, 'confirmation_required', 'Confirm that you want to share Guard stats.')
    const tenantId = requireString(body.tenantId, 'tenantId', { min: 1, max: 200 })
    const digest = requireString(body.renderedTermsDigest, 'renderedTermsDigest', { min: 1, max: 200 })
    if (this.guardConsentBusy) throw new SafeError(409, 'consent_in_progress', 'Guard consent is already being recorded.')
    this.guardConsentBusy = true
    try {
      const selected = await this.guardSelectedTenant()
      if (selected !== tenantId) throw new SafeError(409, 'tenant_changed', 'The selected organization changed. Review Guard again.')
      await this.refreshGuardStatus(tenantId)
      const view = this.guardView
      const prompt = view?.status === 'consent_required' ? view.prompt : null
      if (!prompt) throw new SafeError(409, 'consent_not_required', 'There is no Guard consent offer to accept.')
      if (prompt.tenant !== tenantId) throw new SafeError(409, 'tenant_changed', 'The selected organization changed. Review Guard again.')
      if (prompt.renderedTermsDigest !== digest) {
        throw new SafeError(409, 'consent_changed', 'The Guard offer changed. Review it and try again.')
      }
      const installId = await this.ensureGuardInstallId()
      let credential = this.guardCredential && this.guardCredential.installId === installId ? this.guardCredential : null
      if (!credential) {
        credential = this.newGuardCredential(installId, prompt.tenant)
        await this.writeGuardCredential(credential)
      }
      let enroll = !credential.enrolledAt
      let envelope = this.guardConsentEnvelope(prompt, installId, view.namespaceEpoch, credential, enroll)
      let result
      try {
        result = await this.guardRequest('/v1/guard/consents', { method: 'POST', json: envelope, retryOn401: true })
      } catch (error) {
        if (error instanceof SafeError
          && (error.code === 'guard_device_unknown' || error.code === 'guard_device_revoked')) {
          // The install key predates this account or was revoked. This is still
          // inside the explicit consent click: replace the unusable key and
          // try the same signed offer once more with an enrolment block.
          credential = this.newGuardCredential(installId, prompt.tenant)
          await this.writeGuardCredential(credential)
          enroll = true
          envelope = this.guardConsentEnvelope(prompt, installId, view.namespaceEpoch, credential, enroll)
          result = await this.guardRequest('/v1/guard/consents', { method: 'POST', json: envelope, retryOn401: true })
        } else {
          throw error
        }
      }
      const resultScopes = result && Array.isArray(result.scopes)
        ? result.scopes.filter(scope => typeof scope === 'string') : prompt.scopes
      const collectionRev = result && Number.isSafeInteger(result.collection_rev) && result.collection_rev >= 1
        ? result.collection_rev : prompt.collectionRev
      const namespaceEpoch = result && Number.isSafeInteger(result.namespace_epoch) && result.namespace_epoch >= 1
        ? result.namespace_epoch : view.namespaceEpoch
      const highestEpoch = Math.max(this.global.guard.namespaceEpoch ?? 0, namespaceEpoch ?? 0) || null
      const deviceId = result && typeof result.device_id === 'string' ? result.device_id : credential.deviceId
      credential = {
        ...credential,
        tenantId: prompt.tenant,
        deviceId: deviceId || null,
        enrolledAt: credential.enrolledAt ?? this.now(),
      }
      await this.writeGuardCredential(credential)
      await this.writeGlobal(global => ({
        ...global,
        guard: {
          ...global.guard,
          orgName: prompt.orgDisplayName,
          declinedDigest: null,
          namespaceEpoch: highestEpoch,
          consent: {
            tenantId: prompt.tenant,
            collectionRev,
            revocationGen: prompt.revocationGen,
            namespaceEpoch: namespaceEpoch ?? null,
            scopes: resultScopes,
          },
        },
      }))
      this.guardView = {
        status: 'sharing',
        tenantId,
        orgDisplayName: prompt.orgDisplayName,
        prompt: null,
        namespaceEpoch: highestEpoch,
        checkedAt: this.now(),
        stopReason: null,
        consentLive: true,
      }
      if (this.global.guard.shareSessions === true) this.guardFlushQueue().catch(() => {})
      return this.buildGuardState()
    } finally {
      this.guardConsentBusy = false
    }
  }

  async guardShare(body) {
    assertKeys(body, ['enabled'])
    requireBoolean(body.enabled, 'enabled')
    if (body.enabled) {
      if (this.guardView?.status !== 'sharing' || this.guardView?.consentLive !== true
        || !this.guardHasTraceScope() || !this.guardCredential) {
        throw new SafeError(409, 'guard_consent_required', 'Allow Guard sharing for this computer first.')
      }
      await this.writeGlobal(global => ({ ...global, guard: { ...global.guard, shareSessions: true } }))
      this.guardFlushQueue().catch(() => {})
    } else {
      this.guardFlushTimerClear()
      this.guardTurns.clear()
      this.guardFlushFailures = 0
      await this.clearGuardPending()
      await this.writeGlobal(global => ({
        ...global,
        guard: { ...global.guard, shareSessions: false },
      }))
    }
    return this.buildGuardState()
  }

  async guardDismiss(body) {
    assertKeys(body, ['tenantId', 'renderedTermsDigest', 'decision'])
    const tenantId = requireString(body.tenantId, 'tenantId', { min: 1, max: 200 })
    const digest = requireString(body.renderedTermsDigest, 'renderedTermsDigest', { min: 1, max: 200 })
    const decision = requireString(body.decision, 'decision', { min: 1, max: 20 })
    if (decision !== 'decline' && decision !== 'later' && decision !== 'review') {
      throw new SafeError(400, 'invalid_body', 'decision must be decline, later or review.')
    }
    const selected = await this.guardSelectedTenant()
    if (selected !== tenantId) throw new SafeError(409, 'tenant_changed', 'The selected organization changed. Review Guard again.')
    const view = this.guardView
    const prompt = view?.status === 'consent_required' ? view.prompt : null
    if (!prompt) throw new SafeError(409, 'consent_not_required', 'There is no Guard consent offer to answer.')
    if (prompt.tenant !== tenantId || prompt.renderedTermsDigest !== digest) {
      throw new SafeError(409, 'consent_changed', 'The Guard offer changed. Review it and try again.')
    }
    if (decision === 'review') {
      await this.writeGlobal(global => ({ ...global, guard: { ...global.guard, declinedDigest: null } }))
      return this.buildGuardState()
    }
    await this.writeGlobal(global => ({
      ...global,
      guard: {
        ...global.guard,
        declinedDigest: digest,
        // "Don't share" on a first offer leaves no sharing enabled. "Keep
        // current" on a widening keeps the already-live consent shared.
        shareSessions: decision === 'decline' && view.consentLive !== true ? false : global.guard.shareSessions,
      },
    }))
    return this.buildGuardState()
  }

  async guardRevoke(body) {
    assertKeys(body, ['confirm'])
    requireBoolean(body.confirm, 'confirm')
    if (body.confirm !== true) throw new SafeError(400, 'confirmation_required', 'Confirm that you want to stop Guard sharing.')
    const tenantId = this.guardView?.tenantId
      ?? this.guardConsentContext()?.tenantId
      ?? await this.guardSelectedTenant()
    try {
      await this.guardRequest('/v1/guard/consents/revoke', { method: 'POST', json: { tenant: tenantId }, retryOn401: true })
    } catch (error) {
      if (error instanceof SafeError && error.status === 404) {
        await this.guardStopForServer('guard_not_available', { status: 'unavailable' })
        return this.buildGuardState()
      }
      throw error
    }
    await this.guardStopForServer('revoked')
    return this.buildGuardState()
  }

  onSessionEvent(session, event) {
    if (!this.guardCaptureEnabled()) return
    if (!session || typeof session.id !== 'string' || !session.id) return
    if (typeof session.isOwnSeq === 'function' && Number.isSafeInteger(event?.seq)) {
      try { if (!session.isOwnSeq(event.seq)) return } catch { /* treat as own */ }
    }
    const projected = projectGuardEvent(event)
    if (!projected) return
    const turn = projected.data.turn
    if (!Number.isSafeInteger(turn)) {
      // request/context and request/header have no turn number. They describe
      // the session's current route; attach them only when one turn is active.
      if (projected.type === 'request/context' || projected.type === 'request/header') {
        const active = [...this.guardTurns.values()].filter(entry => entry.sessionId === session.id)
        if (active.length === 1) active[0].events.push(projected)
      }
      return
    }
    const key = `${session.id}:${turn}`
    if (projected.type === 'turn/start') {
      const agentPreset = session.header && typeof session.header.agentPreset === 'string'
        ? session.header.agentPreset : null
      this.guardTurns.set(key, { sessionId: session.id, turn, events: [projected], agentPreset })
      return
    }
    const entry = this.guardTurns.get(key)
    if (!entry) return
    entry.events.push(projected)
    if (projected.type !== 'turn/end') return
    this.guardTurns.delete(key)
    const trace = reduceGuardTrace(entry.events, {
      sessionId: entry.sessionId,
      agentPreset: entry.agentPreset,
      clientVersion: this.dshVersion,
      surface: this.guardSurface,
    })
    if (!trace) return
    this.guardPending.push(trace)
    if (this.guardPending.length > GUARD_LIMITS.maxPending) {
      this.guardPending.splice(0, this.guardPending.length - GUARD_LIMITS.maxPending)
    }
    this.persistGuardPending().catch(() => {})
    this.guardFlushQueue().catch(() => {})
  }

  takeGuardBatch(context, credential) {
    const installId = this.global.guard.installId
    if (!installId) return null
    let count = Math.min(GUARD_LIMITS.maxBatchTraces, this.guardPending.length)
    while (count >= 1) {
      const traces = this.guardPending.slice(0, count)
      let envelope
      try {
        envelope = buildGuardTraceEnvelope({
          traces,
          tenantId: context.tenantId,
          installId,
          collectionRev: context.collectionRev,
          revocationGen: context.revocationGen,
          namespaceEpoch: context.namespaceEpoch,
          nonce: randomBytes(16).toString('hex'),
          ts: Math.floor(this.now() / 1000),
          batchId: randomBytes(16).toString('hex'),
          privateKeyPem: credential.privateKeyPem,
          keyId: guardPublicKeyToKeyId(credential.publicKey),
        })
      } catch {
        return null
      }
      if (canonicalGuardEnvelopeBytes(envelope) <= GUARD_LIMITS.maxBatchBytes) return { traces, envelope }
      count -= 1
    }
    return null
  }

  async guardFlushQueue() {
    if (this.guardFlushPromise) return this.guardFlushPromise
    this.guardFlushPromise = this.flushGuardQueue().finally(() => { this.guardFlushPromise = null })
    return this.guardFlushPromise
  }

  async flushGuardQueue() {
    this.guardFlushTimerClear()
    if (!this.guardCaptureEnabled()) return
    while (this.guardPending.length > 0 && this.guardCaptureEnabled()) {
      const context = this.guardConsentContext()
      const credential = this.guardCredential
      if (!context || !credential) return
      const batch = this.takeGuardBatch(context, credential)
      if (!batch) return
      let response
      try {
        response = await this.accountFetch('/v1/guard/traces', {
          method: 'POST',
          body: JSON.stringify(batch.envelope),
          retryOn401: true,
          timeoutMs: WRITE_TIMEOUT_MS,
        })
      } catch (error) {
        if (error instanceof SafeError && error.status === 401) {
          await this.guardStopForServer('sign_in_required')
          return
        }
        this.guardFlushFailures += 1
        this.guardScheduleFlush()
        return
      }
      const body = await this.readResponseBody(response)
      if (!response.ok) {
        const code = body && typeof body === 'object' && typeof body.code === 'string' ? body.code : null
        if (response.status === 404 || code === 'guard_not_available') {
          this.guardSetUnavailable(context.tenantId, this.guardView?.orgDisplayName ?? this.global.guard.orgName ?? null)
          return
        }
        if (code && GUARD_STOP_CODES.has(code)) {
          await this.guardStopForServer(code)
          return
        }
        this.guardFlushFailures += 1
        this.guardScheduleFlush()
        return
      }
      const sent = new Set(batch.traces)
      this.guardPending = this.guardPending.filter(trace => !sent.has(trace))
      this.guardFlushFailures = 0
      await this.persistGuardPending().catch(() => {})
    }
    if (this.guardPending.length === 0) this.guardFlushTimerClear()
  }

  // --------------------------------------------------------------------- routes

  buildRoutes() {
    const post = (name, handler, extra = {}) => ({
      path: `${ROUTE_PREFIX}${name}`, method: 'POST', handler, ...extra,
    })
    const get = (name, handler, extra = {}) => ({
      path: `${ROUTE_PREFIX}${name}`, method: 'GET', handler, ...extra,
    })
    return [
      get('state', async (body) => { assertKeys(body, []); return this.buildState() }),
      post('auth/start', (body) => this.authStart(body)),
      post('auth/cancel', (body) => this.authCancel(body)),
      post('auth/signout', (body) => this.authSignout(body)),
      post('account/select', (body) => this.accountSelect(body)),
      post('account/overview', (body) => this.accountOverview(body)),
      post('trial/start', (body) => this.trialStart(body)),
      post('tools/configure', (body) => this.toolsConfigure(body)),
      post('tools/start', (body) => this.toolsStart(body)),
      post('tools/cancel', (body) => this.toolsCancel(body)),
      post('tools/disconnect', (body) => this.toolsDisconnect(body)),
      post('guard/status', (body) => this.guardStatus(body)),
      post('guard/consent', (body) => this.guardConsent(body)),
      post('guard/share', (body) => this.guardShare(body)),
      post('guard/dismiss', (body) => this.guardDismiss(body)),
      post('guard/revoke', (body) => this.guardRevoke(body)),
      get('voice/consent', (body) => this.voiceConsent(body)),
      get('voice/profiles', (body) => this.voiceProfilesList(body)),
      post('voice/profile', (body) => this.voiceProfileCreate(body), { bodyLimit: BODY_LIMITS.voiceJson }),
      post('voice/sample', (body) => this.voiceSample(body), { bodyLimit: BODY_LIMITS.voiceJson }),
      post('voice/test', (body) => this.voiceTest(body), { bodyLimit: BODY_LIMITS.voiceJson }),
      post('voice/update', (body) => this.voiceUpdate(body)),
      post('voice/delete', (body) => this.voiceDelete(body)),
      post('voice/provider', (body) => this.voiceProviderSet(body)),
      post('hub/search', (body) => this.hubSearch(body)),
      post('hub/detail', (body) => this.hubDetail(body)),
      post('hub/install', (body) => this.hubInstall(body)),
      post('hub/sync', (body) => this.hubSync(body)),
      post('hub/link', (body) => this.hubLink(body)),
      post('hub/uninstall', (body) => this.hubUninstall(body)),
    ]
  }

  async dispatch(request) {
    const pathname = new URL(request.url).pathname
    const route = this.routeTable.find(entry => entry.path === pathname)
    if (!route) return errorResponse(404, 'not_found', 'Not found.')
    if (route.method !== request.method) {
      return jsonResponse(405, { ok: false, error: { code: 'method_not_allowed', message: 'Method not allowed.' } })
    }
    try {
      let body = {}
      if (request.method === 'POST') {
        body = await readJsonBody(request, { maxBytes: route.bodyLimit ?? BODY_LIMITS.json })
      }
      const value = await route.handler(body, request)
      if (value instanceof Response) return value
      return okResponse(value)
    } catch (error) {
      const safe = toSafeError(error)
      if (!(error instanceof SafeError)) this.logger?.warn?.('dsh-radient: a route failed with an internal error')
      return errorResponse(safe.status, safe.code, safe.message)
    }
  }

  /** Register the host's routes on a loaded `ctx.connection` (called by index.js). */
  registerRoutes(connection) {
    const disposers = []
    for (const route of this.routeTable) {
      const dispose = connection.fetch.register({
        path: route.path,
        methods: [route.method],
        requestBody: 'buffered',
        fetch: request => this.dispatch(request),
      })
      disposers.push(dispose)
    }
    return async () => { for (const dispose of disposers) { try { await dispose() } catch { /* ignore */ } } }
  }
}

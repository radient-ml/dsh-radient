/*
 * Radient for DeepSeek Harness — browser settings client.
 *
 * Loaded as a DSH web client module: the Host bundle declares `dsh.client` and
 * the browser asks window.__ModuleLoader__ for this factory. There is no build
 * step and no JSX; React arrives through the host module table (`require`).
 *
 * Security model for this file:
 *  - The browser never sees a Radient token. Every call goes through the
 *    owner-only same-origin Host bridge under /api/radient/*, which returns the
 *    {ok,value} / {ok,error} JSON envelope. All payloads still get validated
 *    shape-wise before use because upstream text is untrusted.
 *  - Agent Hub text is data, not UI. It is rendered only as React text children
 *    (or inside <pre>), never as markup. This file has no HTML injection API;
 *    the only <style> element is our static CSS string.
 *  - Voice Lock consent is enforced by the UI's state machine: the enrollment
 *    dialog fetches a fresh disclosure on every open, keeps the microphone
 *    closed until the checkbox is checked and the user presses the consent
 *    action, and clips live only in memory until the Host has stored the
 *    profile. Nothing is retried automatically.
 *  - Auth polling is deliberately narrow: GET /state is polled (~1.2 s) only
 *    while an account sign-in attempt or an MCP authorization attempt is
 *    pending. The intervals are cleaned up by React effects on terminal state
 *    or unmount.
 */
window.__ModuleLoader__.load({
  id: '@radient-ml/dsh-radient',
  factory(require) {
    'use strict'

    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback, useMemo, useId } = React

    const API_PREFIX = '/api/radient/'
    const OUR_PROVIDER_ID = 'radient-voice-lock'
    const POLL_MS = 1200
    const FINISH_DEFAULT_MS = 10 * 60 * 1000

    // ---------------------------------------------------------------------
    // Small pure helpers
    // ---------------------------------------------------------------------

    function cx() {
      let out = ''
      for (let i = 0; i < arguments.length; i += 1) {
        const part = arguments[i]
        if (part) out += (out ? ' ' : '') + part
      }
      return out
    }

    // The Host returns a closed {code,message} error. Keep the code for local
    // copy mapping; only a short, Host-authored message is ever shown verbatim.
    async function apiRequest(path, method, body) {
      let response
      try {
        const init = {
          method: method || 'GET',
          credentials: 'same-origin',
          headers: { accept: 'application/json' },
        }
        if ((method || 'GET') !== 'GET') {
          init.headers['content-type'] = 'application/json'
          init.body = JSON.stringify(body === undefined ? {} : body)
        }
        response = await fetch(API_PREFIX + path, init)
      } catch (cause) {
        const error = new Error('network')
        error.code = 'network'
        throw error
      }
      let payload = null
      try {
        payload = await response.json()
      } catch (cause) {
        payload = null
      }
      if (!payload || typeof payload !== 'object') {
        const error = new Error('bad_response')
        error.code = response.status === 404 ? 'bad_response' : 'bad_response'
        error.status = response.status
        throw error
      }
      if (payload.ok === true) return payload.value
      const info = payload.error && typeof payload.error === 'object' ? payload.error : {}
      const message = typeof info.message === 'string' && info.message ? info.message : 'request_failed'
      const error = new Error(message)
      error.code = typeof info.code === 'string' ? info.code : 'request_failed'
      error.serverMessage = message
      error.status = response.status
      throw error
    }

    function errorText(error, t, fallbackKey) {
      if (error && typeof error === 'object') {
        if (error.code === 'network') return t('errors.network')
        if (error.code === 'bad_response' || error.code === 'not_found') return t('errors.badResponse')
        if (typeof error.serverMessage === 'string' && error.serverMessage) return error.serverMessage
      }
      return t(fallbackKey || 'errors.generic')
    }

    function toEpochMs(value) {
      if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value
      if (typeof value === 'string' && value) {
        const parsed = Date.parse(value)
        if (Number.isFinite(parsed)) return parsed
      }
      return null
    }

    function toDate(value) {
      if (value === null || value === undefined) return null
      if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null
      const ms = toEpochMs(value)
      if (ms === null) return null
      const date = new Date(ms)
      return Number.isFinite(date.getTime()) ? date : null
    }

    function formatDate(value, locale, options) {
      const date = toDate(value)
      if (!date) return ''
      try {
        return new Intl.DateTimeFormat(locale || undefined, options || { day: 'numeric', month: 'long', year: 'numeric' }).format(date)
      } catch (cause) {
        return date.toISOString().slice(0, 10)
      }
    }

    function formatDateTime(value, locale) {
      return formatDate(value, locale, { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' })
    }

    // The v1 APIs carry Radient credit amounts in USD; the contract has no
    // currency field, so this formatter is the one place that assumption lives.
    function formatMoney(value, locale) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      try {
        return new Intl.NumberFormat(locale || undefined, { style: 'currency', currency: 'USD' }).format(value)
      } catch (cause) {
        return '$' + value.toFixed(2)
      }
    }

    function formatNumber(value, locale) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      try {
        return new Intl.NumberFormat(locale || undefined).format(value)
      } catch (cause) {
        return String(value)
      }
    }

    function formatScore(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '—'
      return String(Math.round(value * 1000) / 1000)
    }

    // Remote Agent Hub text is untrusted: drop bidi overrides and C0 controls
    // (keeping tab/newline/CR so <pre> reads naturally) before it becomes a
    // React text child. React escapes the rest; we never build markup from it.
    function safeText(value) {
      if (value === null || value === undefined) return ''
      const text = typeof value === 'string' ? value : String(value)
      return text
        .replace(/[\u202A-\u202E\u2066-\u2069]/g, '')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    }

    // After a state transition unmounts the control that had focus, put
    // focus on a predictable surviving target (tab / sign-in button / setup
    // button). One turn lets the new DOM commit first.
    function focusElementById(id) {
      if (typeof document === 'undefined' || typeof setTimeout !== 'function') return
      setTimeout(function () {
        const node = document.getElementById(id)
        if (node && typeof node.focus === 'function') {
          try { node.focus() } catch (cause) {}
        }
      }, 0)
    }

    // DSH Desktop is an Electron shell, where microphone permission is an OS
    // setting; the ordinary Web GUI uses the browser's site permission instead.
    function isDesktopShell() {
      return typeof navigator !== 'undefined' && /Electron/i.test(String(navigator.userAgent || ''))
    }

    function safeUrl(value) {
      if (typeof value !== 'string' || !value) return null
      try {
        const url = new URL(value)
        return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
      } catch (cause) {
        return null
      }
    }

    function plural(t, base, n) {
      const key = base + (Number(n) === 1 ? '.one' : '.other')
      return t(key, { n: n })
    }

    function sameToolSet(a, b) {
      if (a.length !== b.length) return false
      for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false
      return true
    }

    function orderedTools(list) {
      const set = new Set(Array.isArray(list) ? list : [])
      return TOOL_ORDER.filter(function (id) { return set.has(id) })
    }

    // ---------------------------------------------------------------------
    // Radient tool -> MCP scope mapping (the UI mirrors the Host whitelist;
    // the Host is the enforcement boundary and recomputes this itself).
    // ---------------------------------------------------------------------

    const TOOL_ORDER = ['bridge', 'vault', 'guard', 'hub', 'pass']
    const TOOL_SCOPES = {
      bridge: ['bridge:read', 'bridge:write', 'bridge:manage'],
      vault: ['vault:read'],
      guard: ['guard:read'],
      hub: ['hub:read', 'hub:write'],
      pass: ['pass:read'],
    }
    const SCOPE_GLOSS_KEY = {
      'mcp:read': 'tools.scope.mcp.read',
      'bridge:read': 'tools.scope.bridge.read',
      'bridge:write': 'tools.scope.bridge.write',
      'bridge:manage': 'tools.scope.bridge.manage',
      'vault:read': 'tools.scope.vault.read',
      'guard:read': 'tools.scope.guard.read',
      'hub:read': 'tools.scope.hub.read',
      'hub:write': 'tools.scope.hub.write',
      'pass:read': 'tools.scope.pass.read',
    }
    const TOOL_DEFS = [
      { id: 'bridge', name: 'tools.tool.bridge.name', desc: 'tools.tool.bridge.desc', team: true },
      { id: 'vault', name: 'tools.tool.vault.name', desc: 'tools.tool.vault.desc', team: true },
      { id: 'guard', name: 'tools.tool.guard.name', desc: 'tools.tool.guard.desc', team: true },
      { id: 'hub', name: 'tools.tool.hub.name', desc: 'tools.tool.hub.desc', team: false },
      { id: 'pass', name: 'tools.tool.pass.name', desc: 'tools.tool.pass.desc', team: false },
    ]

    function scopesForTools(enabledTools) {
      const enabled = new Set(Array.isArray(enabledTools) ? enabledTools : [])
      const out = []
      if (enabled.size > 0) out.push('mcp:read')
      for (const id of TOOL_ORDER) {
        if (!enabled.has(id)) continue
        for (const scope of TOOL_SCOPES[id]) out.push(scope)
      }
      return out
    }

    // Phases that mean "there is no live attempt to wait for". The Host mirrors
    // DSH mcp-manager's attempt view: starting, waiting-browser, exchanging,
    // committing are the non-terminal ones; authorized/cancelled/failed end it.
    // A few aliases are included so a host wording change cannot cause an
    // unbounded poll.
    const TERMINAL_AUTH_PHASES = new Set([
      'authorized', 'cancelled', 'canceled', 'failed', 'completed', 'complete',
      'connected', 'success', 'done', 'error', 'expired', 'rejected', 'idle',
      'none', 'not-started', 'not_registered', 'not-registered', 'disconnected',
      'denied',
    ])

    function isTerminalAuthPhase(phase) {
      return TERMINAL_AUTH_PHASES.has(String(phase || '').toLowerCase())
    }

    function hubLinkStateKind(link) {
      const raw = String(link && link.state || '').toLowerCase()
      if (['update-available', 'update_available', 'outdated', 'behind', 'update'].indexOf(raw) >= 0) return 'update'
      if (['local-modified', 'local_modified', 'modified'].indexOf(raw) >= 0) return 'local'
      if (['conflict', 'conflicted'].indexOf(raw) >= 0) return 'conflict'
      if (['removed-upstream', 'removed_upstream', 'missing-remote', 'missing_remote', 'gone'].indexOf(raw) >= 0) return 'removed'
      if (['failed', 'error'].indexOf(raw) >= 0) return 'failed'
      if (['updating'].indexOf(raw) >= 0) return 'updating'
      if (raw === '' || ['never-checked', 'never_checked', 'unchecked'].indexOf(raw) >= 0) return 'unchecked'
      return 'installed'
    }

    // Opening a URL after an awaited host request loses the browser's user
    // activation, so Chrome/Electron may silently block it. Reserve the browser
    // tab inside the click gesture, sever its opener, then navigate it once the
    // host returns the authorization URL.
    function openBrowserPopup() {
      try {
        const popup = window.open('about:blank', '_blank')
        if (!popup) return null
        try { popup.opener = null } catch (cause) {}
        return popup
      } catch (cause) {
        return null
      }
    }

    function discardBrowserPopup(popup) {
      if (!popup || popup.closed) return
      try { popup.close() } catch (cause) {}
    }

    function openBrowserUrl(url, popup) {
      const safe = safeUrl(url)
      if (!safe) {
        discardBrowserPopup(popup)
        return false
      }
      if (popup && !popup.closed) {
        try {
          // opener was severed when the blank tab was reserved.
          popup.location.href = safe
          return true
        } catch (cause) { /* fall back to a direct open below */ }
      }
      try {
        // Always noopener: the opened page gets no handle on the DSH window.
        window.open(safe, '_blank', 'noopener')
        return true
      } catch (cause) {
        return false
      }
    }

    // ---------------------------------------------------------------------
    // Static, scoped stylesheet. Every colour is one of the allowed DSH alias
    // tokens (plus transparent/currentColor); there are no literal colours.
    // The rule lives in a <style> child rendered by the component, so it
    // unmounts with the section and never injects styles into the host document.
    // ---------------------------------------------------------------------

    const CSS = `
.rd-root { color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 22px; min-width: 0; }
.rd-root *, .rd-root *::before, .rd-root *::after { box-sizing: border-box; }
.rd-root h2, .rd-root h3, .rd-root h4, .rd-root p { margin: 0; }
.rd-root ul { margin: 0; padding: 0; list-style: none; }
/* Keep this reset below component-class specificity. A .rd-root button rule
   outranked .rd-btn-primary and replaced its explicit foreground with the
   root label color, which is white-on-white in the dark theme. */
.rd-root :where(button, input, select, textarea) { font: inherit; color: inherit; }
.rd-root :focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.rd-root a { color: var(--dsw-alias-label-primary); }
.rd-shell { container-type: inline-size; display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.rd-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px 16px; flex-wrap: wrap; min-width: 0; }
.rd-title { font-size: 18px; line-height: 28px; font-weight: 500; min-width: 0; }
.rd-head-actions { display: flex; align-items: center; gap: 8px 16px; flex-wrap: wrap; min-width: 0; }
.rd-linkbtn { display: inline-flex; align-items: center; justify-content: flex-start; border: 0; background: transparent; padding: 0; min-height: 24px; min-width: 24px; font-size: 13px; line-height: 22px; text-decoration: underline; cursor: pointer; color: var(--dsw-alias-label-primary); border-radius: 4px; text-align: start; }
.rd-linkbtn:hover:not(:disabled) { opacity: 0.8; }
.rd-linkbtn:disabled { opacity: 0.4; cursor: not-allowed; }
.rd-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 36px; padding: 6px 12px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: transparent; cursor: pointer; font-size: 14px; line-height: 22px; text-align: center; }
.rd-btn:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-1); }
.rd-btn:disabled { opacity: 0.4; cursor: not-allowed; }
.rd-btn-primary { background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base); border-color: var(--dsw-alias-brand-primary); }
.rd-btn-primary:hover:not(:disabled) { background: var(--dsw-alias-brand-primary); opacity: 0.88; }
.rd-btn-danger { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-state-error-primary); }
.rd-btn-sm { min-height: 28px; padding: 2px 10px; font-size: 13px; }
.rd-btn-block { width: 100%; }
.rd-card { border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; padding: 16px; background: var(--dsw-alias-bg-layer-1); min-width: 0; }
.rd-card-title { font-size: 14px; line-height: 22px; font-weight: 500; min-width: 0; overflow-wrap: anywhere; }
.rd-body { font-size: 13px; line-height: 22px; min-width: 0; overflow-wrap: anywhere; }
.rd-muted { color: var(--dsw-alias-label-secondary); }
.rd-small { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rd-strong { font-weight: 500; }
.rd-num { font-variant-numeric: tabular-nums; }
.rd-sr { position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }
.rd-stack { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
.rd-stack-lg { display: flex; flex-direction: column; gap: 24px; min-width: 0; }
.rd-group { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.rd-group-title { font-size: 13px; line-height: 22px; font-weight: 500; overflow-wrap: anywhere; }
.rd-row { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px 16px; flex-wrap: wrap; min-width: 0; }
.rd-row-main { flex: 1 1 180px; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
.rd-row-side { flex: 0 0 auto; display: flex; flex-direction: column; gap: 4px; align-items: flex-end; text-align: end; margin-inline-start: auto; min-width: 0; }
.rd-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.rd-divider { border: 0; border-top: 1px solid var(--dsw-alias-border-l2); margin: 12px 0; }
.rd-notice { display: flex; align-items: flex-start; gap: 8px; padding: 8px 12px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); font-size: 13px; line-height: 22px; min-width: 0; overflow-wrap: anywhere; }
.rd-notice > div:last-child { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: 4px; }
.rd-notice-dot { width: 8px; height: 8px; border-radius: 999px; flex: none; margin-top: 7px; background: var(--dsw-alias-state-idle-primary); }
.rd-notice-warn { border-color: var(--dsw-alias-state-warn-primary); }
.rd-notice-warn .rd-notice-dot { background: var(--dsw-alias-state-warn-primary); }
.rd-notice-error { border-color: var(--dsw-alias-state-error-primary); }
.rd-notice-error .rd-notice-dot { background: var(--dsw-alias-state-error-primary); }
.rd-notice-info .rd-notice-dot { background: var(--dsw-alias-state-idle-primary); }
.rd-notice-ok .rd-notice-dot { background: var(--dsw-alias-state-success-primary); }
.rd-dot { display: inline-block; width: 8px; height: 8px; border-radius: 999px; flex: none; background: var(--dsw-alias-state-idle-primary); }
.rd-dot-on { background: var(--dsw-alias-state-success-primary); }
.rd-dot-warn { background: var(--dsw-alias-state-warn-primary); }
.rd-dot-error { background: var(--dsw-alias-state-error-primary); }
.rd-statusline { display: flex; align-items: center; gap: 8px; min-width: 0; font-weight: 500; overflow-wrap: anywhere; }
.rd-chip { display: inline-flex; align-items: center; gap: 6px; padding: 2px 8px; border-radius: 999px; background: var(--dsw-alias-bg-layer-1); border: 1px solid var(--dsw-alias-border-l2); font-size: 12px; line-height: 18px; font-weight: 500; min-width: 0; max-width: 100%; overflow-wrap: anywhere; }
.rd-tag { display: inline-flex; align-items: center; padding: 1px 8px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l2); font-size: 12px; line-height: 18px; font-weight: 500; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
.rd-avatar { width: 32px; height: 32px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); display: inline-flex; align-items: center; justify-content: center; flex: none; font-size: 12px; font-weight: 500; }
.rd-identity { display: flex; align-items: center; gap: 10px; min-width: 0; }
.rd-identity-text { min-width: 0; flex: 1; display: flex; flex-direction: column; }
.rd-identity-name { font-size: 14px; line-height: 22px; font-weight: 500; overflow-wrap: anywhere; }
.rd-identity-email { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rd-summary { display: flex; align-items: center; gap: 8px 12px; flex-wrap: wrap; min-width: 0; }
.rd-org { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.rd-org-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.rd-select { min-height: 32px; padding: 4px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); max-width: 100%; }
.rd-input { width: 100%; min-height: 32px; padding: 4px 8px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); }
.rd-input::placeholder { color: var(--dsw-alias-label-secondary); }
.rd-field { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.rd-fieldset { border: 0; padding: 0; margin: 0; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.rd-linkbtn-danger { color: var(--dsw-alias-state-error-primary); }
.rd-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
.rd-tabs { display: flex; align-items: stretch; gap: 4px; padding: 4px; border-radius: 10px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1); min-width: 0; }
.rd-tab { flex: 1 1 auto; min-height: 32px; padding: 4px 8px; border: 1px solid transparent; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-secondary); font-weight: 500; font-size: 13px; line-height: 20px; cursor: pointer; white-space: nowrap; }
.rd-tab[aria-selected="true"] { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
.rd-panel { min-width: 0; display: flex; flex-direction: column; gap: 24px; }
.rd-check { display: flex; align-items: flex-start; gap: 10px; padding: 10px 0; border-top: 1px solid var(--dsw-alias-border-l2); cursor: pointer; min-width: 0; }
.rd-check:first-child { border-top: 0; }
.rd-check input { width: 16px; height: 16px; margin: 3px 0 0; flex: none; accent-color: var(--dsw-alias-brand-primary); }
.rd-check-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.rd-check-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; justify-content: space-between; min-width: 0; }
.rd-check-name { font-size: 13px; line-height: 22px; font-weight: 500; }
.rd-switch { position: relative; width: 40px; height: 24px; flex: none; border: 0; padding: 0; border-radius: 999px; background: var(--dsw-alias-border-l2); cursor: pointer; }
.rd-switch::after { content: ""; position: absolute; top: 4px; inset-inline-start: 2px; width: 16px; height: 16px; border-radius: 999px; background: var(--dsw-alias-label-primary); }
.rd-switch[aria-checked="true"] { background: var(--dsw-alias-brand-primary); }
.rd-switch[aria-checked="true"]::after { inset-inline-start: 22px; background: var(--dsw-alias-bg-base); }
.rd-switch:disabled { opacity: 0.4; cursor: not-allowed; }
.rd-switch-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; min-width: 0; }
.rd-details { border-top: 1px solid var(--dsw-alias-border-l2); padding-top: 8px; margin-top: 8px; min-width: 0; }
.rd-details:first-child { border-top: 0; padding-top: 0; margin-top: 0; }
.rd-details > summary { cursor: pointer; font-size: 13px; line-height: 22px; border-radius: 4px; }
.rd-details-body { padding-top: 8px; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.rd-scope-list { display: flex; flex-direction: column; gap: 4px; }
.rd-scope { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; min-width: 0; }
.rd-code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rd-pre { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 240px; overflow: auto; padding: 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); }
.rd-skel { display: inline-block; height: 14px; max-width: 100%; border-radius: 6px; background: var(--dsw-alias-bg-skeleton); border: 0; vertical-align: middle; }
.rd-skel-line { height: 13px; border-radius: 6px; background: var(--dsw-alias-bg-skeleton); border: 0; margin: 4px 0; }
.rd-meter { display: flex; align-items: flex-end; gap: 2px; height: 28px; min-width: 0; }
.rd-meter span { flex: 1 1 0; min-width: 2px; border-radius: 2px; background: var(--dsw-alias-brand-primary); }
.rd-progress { width: 100%; height: 4px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2); overflow: hidden; }
.rd-progress-fill { height: 100%; background: var(--dsw-alias-brand-primary); }
.rd-progress-label { display: flex; justify-content: space-between; gap: 8px; }
.rd-quote { border-inline-start: 2px solid var(--dsw-alias-border-l2); padding-inline-start: 12px; font-size: 16px; line-height: 24px; font-weight: 400; overflow-wrap: anywhere; }
.rd-clip-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.rd-file-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; min-width: 0; }
.rd-radio-row { display: flex; align-items: flex-start; gap: 8px; min-width: 0; cursor: pointer; }
.rd-radio-hit { display: inline-flex; align-items: center; justify-content: center; flex: none; min-width: 24px; min-height: 24px; cursor: pointer; }
.rd-radio-row input { margin-top: 4px; flex: none; accent-color: var(--dsw-alias-brand-primary); }
.rd-seg .rd-radio-row { align-items: center; padding: 3px 8px; border: 1px solid transparent; border-radius: 6px; min-height: 28px; }
.rd-seg .rd-radio-row input { margin-top: 0; }
.rd-seg .rd-radio-row:has(input:checked) { background: var(--dsw-alias-bg-base); border-color: var(--dsw-alias-border-l2); }
.rd-seg .rd-radio-row:has(input:disabled) { opacity: 0.4; }
.rd-seg { display: inline-flex; gap: 4px; padding: 3px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-1); max-width: 100%; flex-wrap: wrap; }
.rd-seg button { border: 1px solid transparent; border-radius: 6px; background: transparent; padding: 3px 8px; min-height: 28px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); cursor: pointer; }
.rd-seg button[aria-pressed="true"] { background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l2); }
.rd-modal-overlay { position: fixed; inset: 0; z-index: 1000; display: flex; align-items: center; justify-content: center; padding: 16px; overflow: auto; background: var(--dsw-alias-bg-base); background: color-mix(in srgb, var(--dsw-alias-bg-base) 72%, transparent); }
.rd-modal { width: min(560px, 100%); max-height: calc(100vh - 32px); overflow: auto; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; padding: 20px; background: var(--dsw-alias-bg-layer-1); color: var(--dsw-alias-label-primary); display: flex; flex-direction: column; gap: 12px; }
.rd-modal-sm { width: min(420px, 100%); }
.rd-modal-title { font-size: 16px; line-height: 24px; font-weight: 500; overflow-wrap: anywhere; }
.rd-modal-actions { display: flex; align-items: center; justify-content: flex-end; gap: 8px; flex-wrap: wrap; margin-top: 4px; }
.rd-file-list { display: flex; flex-direction: column; gap: 8px; min-width: 0; }
.rd-list { display: flex; flex-direction: column; min-width: 0; }
.rd-list-row { border-top: 1px solid var(--dsw-alias-border-l2); padding: 10px 0; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
.rd-list-row:first-child { border-top: 0; padding-top: 0; }
.rd-item-title { display: inline-flex; align-items: center; min-height: 24px; border: 0; background: transparent; padding: 0; text-align: start; font-size: 14px; line-height: 22px; font-weight: 500; cursor: pointer; border-radius: 4px; overflow-wrap: anywhere; }
.rd-item-desc { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
.rd-inline-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.rd-meta { display: flex; gap: 4px 10px; flex-wrap: wrap; align-items: center; min-width: 0; }
.rd-hidden-file { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
@container (max-width: 480px) {
  .rd-tabs { display: grid; grid-template-columns: 1fr 1fr; }
  .rd-row { flex-direction: column; align-items: stretch; }
  .rd-row-side { align-items: flex-start; text-align: start; margin-inline-start: 0; }
  .rd-summary { align-items: flex-start; }
  .rd-check-head { justify-content: flex-start; }
}
@container (max-width: 400px) {
  .rd-btn { min-width: 0; }
  .rd-switch-row { gap: 12px; }
  .rd-actions .rd-btn { flex: 0 1 auto; }
}
@media (max-width: 767px) {
  .rd-btn, .rd-linkbtn, .rd-input, .rd-select, .rd-tab { min-height: 44px; }
  .rd-btn-sm { min-height: 44px; }
  .rd-linkbtn { padding-block: 11px; }
  .rd-details > summary { min-height: 44px; padding-block: 11px; }
  .rd-tab { padding: 10px 8px; }
  .rd-check { padding: 12px 0; }
  .rd-switch { width: 44px; height: 44px; background: transparent; }
  .rd-switch::before { content: ""; position: absolute; inset-inline: 4px; top: 10px; height: 24px; border-radius: 999px; background: var(--dsw-alias-border-l2); }
  .rd-switch::after { top: 12px; inset-inline-start: 6px; width: 20px; height: 20px; }
  .rd-switch[aria-checked="true"] { background: transparent; }
  .rd-switch[aria-checked="true"]::before { background: var(--dsw-alias-brand-primary); }
  .rd-switch[aria-checked="true"]::after { inset-inline-start: 18px; }
  .rd-seg button { min-height: 44px; }
  .rd-seg .rd-radio-row { min-height: 44px; padding: 10px 8px; }
  .rd-item-title { display: inline-flex; align-items: center; min-height: 44px; }
  .rd-radio-hit { min-width: 44px; min-height: 44px; }
  .rd-input, .rd-select { font-size: 16px; }
  .rd-modal-actions .rd-btn { flex: 1 1 auto; }
}
@media (prefers-reduced-motion: reduce) {
  .rd-root * { scroll-behavior: auto; }
}
`

    // ---------------------------------------------------------------------
    // Presentational primitives
    // ---------------------------------------------------------------------

    function VisuallyHidden({ children }) {
      return h('span', { className: 'rd-sr' }, children)
    }

    function ExternalLink({ t, href, children, className, hiddenLabel, onClick }) {
      const url = safeUrl(href)
      if (!url) return null
      const label = hiddenLabel || t('a11y.opensInConsole')
      return h('a', {
        href: url,
        target: '_blank',
        rel: 'noopener noreferrer',
        className: cx('rd-linkbtn', className),
        onClick: onClick,
      },
        children,
        h('span', { 'aria-hidden': 'true' }, ' ↗'),
        h(VisuallyHidden, null, ' ' + label)
      )
    }

    function Notice({ t, tone, role, children }) {
      return h('div', { className: cx('rd-notice', tone ? 'rd-notice-' + tone : 'rd-notice-info'), role: role || undefined },
        h('span', { className: 'rd-notice-dot', 'aria-hidden': 'true' }),
        h('div', null, children)
      )
    }

    function ErrorNotice({ t, error, fallbackKey, role, children }) {
      return h(Notice, { t, tone: 'error', role: role || 'alert' },
        h('span', { className: 'rd-body' }, errorText(error, t, fallbackKey)),
        children || null
      )
    }

    function SkeletonLine({ width }) {
      return h('div', { className: 'rd-skel-line', style: { width: width || '100%' }, 'aria-hidden': 'true' })
    }

    function Switch({ t, checked, onChange, label, disabled, describedBy }) {
      return h('button', {
        type: 'button',
        className: 'rd-switch',
        role: 'switch',
        'aria-checked': checked ? 'true' : 'false',
        'aria-label': label,
        'aria-describedby': describedBy || undefined,
        disabled: !!disabled,
        onClick: function () { if (!disabled) onChange(!checked) },
      })
    }

    function Disclosure({ summary, children, defaultOpen, id }) {
      return h('details', { className: 'rd-details', open: defaultOpen ? true : undefined, id: id },
        h('summary', null, summary),
        h('div', { className: 'rd-details-body' }, children)
      )
    }

    function Progress({ t, label, value, max, srLabel }) {
      const pct = max > 0 ? Math.max(0, Math.min(100, (value / max) * 100)) : 0
      return h('div', null,
        h('div', { className: 'rd-progress-label' },
          h('span', { className: 'rd-small rd-num' }, label || ''),
          srLabel ? h('span', { className: 'rd-small rd-num' }, srLabel) : null
        ),
        h('div', {
          className: 'rd-progress',
          role: 'progressbar',
          'aria-label': t('a11y.progress'),
          'aria-valuemin': 0,
          'aria-valuemax': max || 0,
          'aria-valuenow': Math.round(value),
        }, h('div', { className: 'rd-progress-fill', style: { width: pct.toFixed(1) + '%' } }))
      )
    }

    // Modal chrome: focus enters on the heading, Tab is trapped, Escape asks
    // to close (when not busy), scrolling behind is blocked by the overlay,
    // and focus returns to the invoker on unmount. No portals and no DOM
    // outside this React subtree are created.
    function Modal({ t, title, description, onClose, busy, small, children, describedId }) {
      const titleId = useId()
      const descId = useId()
      const dialogRef = useRef(null)
      const headingRef = useRef(null)
      const closeRef = useRef(onClose)
      closeRef.current = onClose
      const busyRef = useRef(busy)
      busyRef.current = busy

      useEffect(function () {
        if (headingRef.current && typeof headingRef.current.focus === 'function') {
          try { headingRef.current.focus() } catch (cause) {}
        }
      }, [title])

      useEffect(function () {
        const previous = typeof document !== 'undefined' ? document.activeElement : null
        const heading = headingRef.current
        if (heading && typeof heading.focus === 'function') {
          try { heading.focus() } catch (cause) {}
        }
        function onKeyDown(event) {
          if (event.key === 'Escape') {
            // Keep the host settings panel from closing under the dialog, and
            // refuse to close while a request/microphone action is in flight.
            event.preventDefault()
            event.stopPropagation()
            if (!busyRef.current) closeRef.current()
            return
          }
          if (event.key !== 'Tab') return
          const root = dialogRef.current
          if (!root) return
          const nodes = Array.prototype.slice.call(root.querySelectorAll(
            'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
          )).filter(function (node) {
            return node.getAttribute('aria-hidden') !== 'true' && (node.offsetParent !== null || node === document.activeElement)
          })
          if (nodes.length === 0) {
            event.preventDefault()
            return
          }
          const first = nodes[0]
          const last = nodes[nodes.length - 1]
          const active = document.activeElement
          if (event.shiftKey) {
            if (active === first || !root.contains(active)) {
              event.preventDefault()
              last.focus()
            }
          } else if (active === last || !root.contains(active)) {
            event.preventDefault()
            first.focus()
          }
        }
        document.addEventListener('keydown', onKeyDown, true)
        return function () {
          document.removeEventListener('keydown', onKeyDown, true)
          if (previous && typeof previous.focus === 'function' && document.contains(previous)) {
            try { previous.focus() } catch (cause) {}
          }
        }
      }, [])

      return h('div', {
        className: 'rd-modal-overlay',
        onMouseDown: function (event) {
          if (event.target === event.currentTarget && !busy) onClose()
        },
      },
        h('div', {
          className: cx('rd-modal', small && 'rd-modal-sm'),
          role: 'dialog',
          'aria-modal': 'true',
          'aria-labelledby': titleId,
          'aria-describedby': description ? descId : (describedId || undefined),
          'aria-busy': busy ? 'true' : undefined,
          ref: dialogRef,
          tabIndex: -1,
        },
          h('h2', { id: titleId, className: 'rd-modal-title', tabIndex: -1, ref: headingRef }, title),
          description ? h('p', { id: descId, className: 'rd-body' }, description) : null,
          typeof children === 'function' ? children() : children
        )
      )
    }

    function ConfirmDialog({ t, title, description, confirmLabel, cancelLabel, danger, busy, onConfirm, onCancel, error, children }) {
      return h(Modal, { t, title, description, onClose: onCancel, busy, small: true },
        children || null,
        error ? h(Notice, { t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, error)) : null,
        h('div', { className: 'rd-modal-actions' },
          h('button', { type: 'button', className: 'rd-btn', onClick: onCancel, disabled: !!busy }, cancelLabel || t('common.cancel')),
          h('button', {
            type: 'button',
            className: cx('rd-btn', danger ? 'rd-btn-danger' : 'rd-btn-primary'),
            onClick: onConfirm,
            disabled: !!busy,
            'aria-busy': busy ? 'true' : undefined,
          }, busy ? t('common.working') : confirmLabel)
        )
      )
    }

    function Tabs({ t, value, onChange, items }) {
      const refs = useRef([])
      function onKeyDown(event, index) {
        let next = null
        const nodes = items.map(function (_item, i) { return refs.current[i] })
        const current = nodes[index]
        if (event.key === 'Home') next = 0
        else if (event.key === 'End') next = items.length - 1
        else if (current && (event.key === 'ArrowRight' || event.key === 'ArrowLeft')) {
          // Move within the visible row. The 2x2 grid at narrow widths must
          // not hop diagonally across rows.
          const sameRow = []
          for (let i = 0; i < nodes.length; i += 1) {
            if (nodes[i] && Math.abs(nodes[i].offsetTop - current.offsetTop) < 2) sameRow.push(i)
          }
          const at = sameRow.indexOf(index)
          if (at >= 0) next = sameRow[(at + (event.key === 'ArrowRight' ? 1 : -1) + sameRow.length) % sameRow.length]
        } else if (current && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          // Move to the nearest control in the next/previous row (same column).
          const downward = event.key === 'ArrowDown'
          let candidate = null
          let best = Infinity
          for (let i = 0; i < nodes.length; i += 1) {
            const node = nodes[i]
            if (!node) continue
            const dt = node.offsetTop - current.offsetTop
            if (downward ? dt <= 1 : dt >= -1) continue
            const distance = Math.abs(dt) * 1000 + Math.abs(node.offsetLeft - current.offsetLeft)
            if (distance < best) { best = distance; candidate = i }
          }
          if (candidate !== null) next = candidate
        }
        if (next === null || next === undefined) return
        event.preventDefault()
        onChange(items[next].id)
        const node = refs.current[next]
        if (node) node.focus()
      }
      return h('div', { className: 'rd-tabs', role: 'tablist', 'aria-label': t('a11y.tabs'), 'aria-orientation': 'horizontal' },
        items.map(function (item, index) {
          const selected = item.id === value
          return h('button', {
            key: item.id,
            type: 'button',
            role: 'tab',
            id: 'rd-tab-' + item.id,
            ref: function (node) { refs.current[index] = node },
            'aria-selected': selected ? 'true' : 'false',
            // Only the selected tab names a rendered panel; the other tabs
            // would otherwise carry dangling aria-controls references.
            'aria-controls': selected ? 'rd-panel-' + item.id : undefined,
            tabIndex: selected ? 0 : -1,
            className: 'rd-tab',
            onClick: function () { onChange(item.id) },
            onKeyDown: function (event) { onKeyDown(event, index) },
          }, item.label)
        })
      )
    }

    // A tiny async loader with stale-response protection. `deps` is a literal
    // array at the call site; reload() starts a fresh request and keeps the
    // previous data visible while the next page loads (where appropriate).
    function useResource(loader, deps) {
      const [state, setState] = useState({ loading: true, data: null, error: null })
      const [tick, setTick] = useState(0)
      const seq = useRef(0)
      const loaderRef = useRef(loader)
      loaderRef.current = loader
      const depsList = deps || []
      useEffect(function () {
        const id = seq.current + 1
        seq.current = id
        setState(function (previous) { return { loading: true, data: previous.data, error: null } })
        Promise.resolve().then(function () { return loaderRef.current() }).then(
          function (data) { if (seq.current === id) setState({ loading: false, data: data, error: null }) },
          function (error) { if (seq.current === id) setState(function (previous) { return { loading: false, data: previous.data, error: error } }) }
        )
        return function () { seq.current += 1 }
      }, depsList.concat([tick]))
      const reload = useCallback(function () { setTick(function (v) { return v + 1 }) }, [])
      return { loading: state.loading, data: state.data, error: state.error, reload: reload }
    }

    // ---------------------------------------------------------------------
    // Radient mark for settings.section.icon (36×36 viewBox, currentColor).
    // ---------------------------------------------------------------------

    const RADIENT_NODE_POINTS = (function () {
      const points = []
      for (let i = 0; i < 6; i += 1) {
        const angle = (Math.PI / 3) * i - Math.PI / 2
        points.push([18 + Math.cos(angle) * 13.4, 18 + Math.sin(angle) * 13.4])
      }
      return points
    })()

    function RadientIcon({ size }) {
      const edge = typeof size === 'number' ? size : 18
      const hex = RADIENT_NODE_POINTS.map(function (p) { return p[0].toFixed(2) + ' ' + p[1].toFixed(2) }).join(' ')
      return h('svg', {
        viewBox: '0 0 36 36',
        width: edge,
        height: edge,
        role: 'presentation',
        focusable: 'false',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.6,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
      },
        h('polygon', { points: hex }),
        RADIENT_NODE_POINTS.map(function (p, index) {
          return h('line', { key: 'line-' + index, x1: 18, y1: 18, x2: p[0].toFixed(2), y2: p[1].toFixed(2) })
        }),
        h('circle', { cx: 18, cy: 18, r: 2.1, fill: 'currentColor', stroke: 'none' }),
        RADIENT_NODE_POINTS.map(function (p, index) {
          return h('circle', { key: 'node-' + index, cx: p[0].toFixed(2), cy: p[1].toFixed(2), r: 1.5, fill: 'currentColor', stroke: 'none' })
        })
      )
    }

    // ---------------------------------------------------------------------
    // Voice recorder (shared by enrollment, add-sample and test-mic)
    // ---------------------------------------------------------------------

    function pickRecorderMime() {
      const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']
      if (typeof MediaRecorder === 'undefined' || typeof MediaRecorder.isTypeSupported !== 'function') return ''
      for (let i = 0; i < candidates.length; i += 1) {
        try {
          if (MediaRecorder.isTypeSupported(candidates[i])) return candidates[i]
        } catch (cause) {}
      }
      return ''
    }

    function blobToBase64(blob) {
      return new Promise(function (resolve, reject) {
        if (typeof FileReader === 'undefined') {
          reject(new Error('no_file_reader'))
          return
        }
        const reader = new FileReader()
        reader.onload = function () {
          const result = typeof reader.result === 'string' ? reader.result : ''
          const comma = result.indexOf(',')
          resolve(comma >= 0 ? result.slice(comma + 1) : result)
        }
        reader.onerror = function () { reject(reader.error || new Error('read_failed')) }
        reader.readAsDataURL(blob)
      })
    }

    function stopStreamTracks(stream) {
      if (!stream) return
      try {
        const tracks = stream.getTracks()
        for (let i = 0; i < tracks.length; i += 1) tracks[i].stop()
      } catch (cause) {}
    }

    function mapMicError(error) {
      const name = error && error.name
      if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return 'denied'
      if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') return 'none'
      if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') return 'unavailable'
      return 'unavailable'
    }

    // Release every browser resource a recording holds. This runs on stop, on
    // cancel, on recorder error and in the unmount cleanup so the microphone
    // indicator can never stay lit after the dialog goes away.
    function releaseRecorder(rec, stopRecorder) {
      if (!rec) return
      rec.released = true
      if (rec.timer) { clearInterval(rec.timer); rec.timer = null }
      if (rec.source) { try { rec.source.disconnect() } catch (cause) {} rec.source = null }
      if (rec.analyser) rec.analyser = null
      if (rec.ctx) {
        try {
          const pending = rec.ctx.close()
          if (pending && typeof pending.catch === 'function') pending.catch(function () {})
        } catch (cause) {}
        rec.ctx = null
      }
      stopStreamTracks(rec.stream)
      rec.stream = null
      if (stopRecorder && rec.recorder) {
        try {
          rec.recorder.ondataavailable = null
          rec.recorder.onstop = null
          rec.recorder.onerror = null
          if (rec.recorder.state !== 'inactive') rec.recorder.stop()
        } catch (cause) {}
      }
    }

    function useVoiceRecorder(options) {
      const minSeconds = options.minSeconds
      const maxSeconds = options.maxSeconds
      const onClipRef = useRef(options.onClip)
      useEffect(function () { onClipRef.current = options.onClip }, [options.onClip])

      const [phase, setPhase] = useState('idle') // idle | requesting | recording | processing | done | error
      const [errorKind, setErrorKind] = useState(null)
      const [elapsedMs, setElapsedMs] = useState(0)
      const [level, setLevel] = useState(0)
      const recRef = useRef(null)
      const requestSeq = useRef(0)
      const startingRef = useRef(false)
      const mountedRef = useRef(true)

      useEffect(function () {
        mountedRef.current = true
        return function () {
          mountedRef.current = false
          const rec = recRef.current
          recRef.current = null
          if (rec) releaseRecorder(rec, true)
        }
      }, [])

      const cancel = useCallback(function () {
        requestSeq.current += 1
        startingRef.current = false
        const rec = recRef.current
        recRef.current = null
        if (rec) releaseRecorder(rec, true)
        if (mountedRef.current) {
          setPhase('idle')
          setErrorKind(null)
          setElapsedMs(0)
          setLevel(0)
        }
      }, [])

      const start = useCallback(async function () {
        if (recRef.current || startingRef.current) return
        if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function' || typeof MediaRecorder === 'undefined') {
          setErrorKind('unsupported')
          setPhase('error')
          return
        }
        if (typeof window !== 'undefined' && window.isSecureContext === false) {
          setErrorKind('insecure')
          setPhase('error')
          return
        }
        const token = requestSeq.current + 1
        requestSeq.current = token
        startingRef.current = true
        setErrorKind(null)
        setElapsedMs(0)
        setLevel(0)
        setPhase('requesting')
        let stream = null
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true })
        } catch (error) {
          if (token === requestSeq.current) startingRef.current = false
          if (token !== requestSeq.current || !mountedRef.current) return
          setErrorKind(mapMicError(error))
          setPhase('error')
          return
        }
        if (token !== requestSeq.current || !mountedRef.current) {
          if (token === requestSeq.current) startingRef.current = false
          stopStreamTracks(stream)
          return
        }
        startingRef.current = false
        if (recRef.current) {
          stopStreamTracks(stream)
          return
        }
        const mime = pickRecorderMime()
        let recorder
        try {
          recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream)
        } catch (error) {
          stopStreamTracks(stream)
          if (!mountedRef.current) return
          setErrorKind('unsupported')
          setPhase('error')
          return
        }
        const rec = {
          stream: stream,
          recorder: recorder,
          ctx: null,
          source: null,
          analyser: null,
          timer: null,
          chunks: [],
          startedAt: Date.now(),
          mimeType: mime || recorder.mimeType || '',
          released: false,
        }
        try {
          const AudioCtx = (typeof window !== 'undefined') && (window.AudioContext || window.webkitAudioContext)
          if (AudioCtx) {
            rec.ctx = new AudioCtx()
            rec.source = rec.ctx.createMediaStreamSource(stream)
            rec.analyser = rec.ctx.createAnalyser()
            rec.analyser.fftSize = 256
            rec.source.connect(rec.analyser)
          }
        } catch (error) {
          // A missing AudioContext must not block recording; the elapsed time
          // and elapsed-only status still carry the accessible state.
          rec.ctx = null
          rec.source = null
          rec.analyser = null
        }
        recorder.ondataavailable = function (event) {
          if (event.data && event.data.size > 0) rec.chunks.push(event.data)
        }
        recorder.onerror = function () {
          if (recRef.current !== rec) return
          recRef.current = null
          releaseRecorder(rec, false)
          if (!mountedRef.current) return
          setErrorKind('recording')
          setPhase('error')
        }
        recorder.onstop = function () {
          if (recRef.current !== rec) return
          recRef.current = null
          releaseRecorder(rec, false)
          const totalMs = Date.now() - rec.startedAt
          if (rec.chunks.length === 0) {
            if (mountedRef.current) {
              setErrorKind('recording')
              setPhase('error')
            }
            return
          }
          // The Stop button is disabled below minSeconds; this tolerance only
          // absorbs timer jitter right at the boundary.
          if (totalMs < Math.max(0, minSeconds * 1000 - 120)) {
            if (mountedRef.current) {
              setErrorKind('too_short')
              setPhase('error')
            }
            return
          }
          const blob = new Blob(rec.chunks, { type: rec.mimeType || 'audio/webm' })
          if (mountedRef.current) setPhase('processing')
          blobToBase64(blob).then(function (dataBase64) {
            if (!mountedRef.current) return
            setPhase('done')
            if (typeof onClipRef.current === 'function') {
              onClipRef.current({ mimeType: blob.type || rec.mimeType || 'audio/webm', dataBase64: dataBase64, durationMs: totalMs })
            }
          }, function () {
            if (!mountedRef.current) return
            setErrorKind('processing')
            setPhase('error')
          })
        }
        recRef.current = rec
        try {
          recorder.start()
        } catch (error) {
          recRef.current = null
          releaseRecorder(rec, true)
          if (!mountedRef.current) return
          setErrorKind('unsupported')
          setPhase('error')
          return
        }
        setPhase('recording')
        let reducedMotion = false
        try {
          reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
        } catch (cause) {}
        const tickMs = reducedMotion ? 250 : 100
        rec.timer = setInterval(function () {
          if (recRef.current !== rec) return
          const ms = Date.now() - rec.startedAt
          if (!mountedRef.current) return
          setElapsedMs(ms)
          let value = 0
          if (rec.analyser) {
            try {
              const buffer = new Uint8Array(rec.analyser.fftSize)
              rec.analyser.getByteTimeDomainData(buffer)
              let sum = 0
              for (let i = 0; i < buffer.length; i += 1) {
                const v = (buffer[i] - 128) / 128
                sum += v * v
              }
              value = Math.min(1, Math.sqrt(sum / buffer.length) * 4)
            } catch (cause) { value = 0 }
          }
          setLevel(value)
          if (ms >= maxSeconds * 1000 - 40) {
            // Auto-stop at the cap; the onstop handler still runs the same
            // in-memory base64 step, and only the server decides acceptance.
            try { if (rec.recorder.state !== 'inactive') rec.recorder.stop() } catch (cause) {}
          }
        }, tickMs)
      }, [minSeconds, maxSeconds])

      const stop = useCallback(function () {
        const rec = recRef.current
        if (!rec) return
        if (rec.recorder.state === 'inactive') return
        setPhase('processing')
        try { rec.recorder.stop() } catch (error) {
          recRef.current = null
          releaseRecorder(rec, false)
          if (mountedRef.current) {
            setErrorKind('recording')
            setPhase('error')
          }
        }
      }, [])

      return {
        phase: phase,
        errorKind: errorKind,
        elapsedMs: elapsedMs,
        level: level,
        start: start,
        stop: stop,
        cancel: cancel,
      }
    }

    function micErrorCopy(kind) {
      switch (kind) {
        case 'denied': return {
          title: 'voice.mic.deniedTitle',
          body: isDesktopShell() ? 'voice.mic.deniedBodyDesktop' : 'voice.mic.deniedBody',
          retry: true,
        }
        case 'none': return { title: 'voice.mic.noneTitle', body: 'voice.mic.noneBody', retry: true }
        case 'insecure': return { title: 'voice.mic.insecureTitle', body: 'voice.mic.insecureBody', retry: false }
        case 'unsupported': return { title: 'voice.mic.unsupportedTitle', body: 'voice.mic.unsupportedBody', retry: false }
        case 'recording': return { title: 'voice.mic.recordingErrorTitle', body: 'voice.mic.recordingErrorBody', retry: true }
        case 'processing': return { title: 'voice.mic.processingErrorTitle', body: 'voice.mic.processingErrorBody', retry: true }
        default: return { title: 'voice.mic.unavailableTitle', body: 'voice.mic.unavailableBody', retry: true }
      }
    }

    function LevelMeter({ t, level }) {
      const bars = []
      for (let i = 0; i < 28; i += 1) {
        const shape = 0.25 + 0.75 * Math.abs(Math.sin((i + 1) * 0.47))
        const height = Math.max(2, Math.round(level * shape * 28))
        bars.push(h('span', { key: i, style: { height: height + 'px' } }))
      }
      return h('div', { className: 'rd-meter', 'aria-hidden': 'true', 'data-level': level.toFixed(2) }, bars)
    }

    // The recorder view used by all three flows. It owns microphone access
    // only after its Start action (or the parent's explicit consent action
    // that mounts it); no timer, stream or context outlives this component.
    function Recorder({ t, instruction, phrase, minSeconds, maxSeconds, onClip, onCancel, cancelLabel, autoStart, hint, readoutKey }) {
      const recorder = useVoiceRecorder({ minSeconds: minSeconds, maxSeconds: maxSeconds, onClip: onClip })

      useEffect(function () {
        // The hook's startingRef makes a repeated effect invocation (React
        // StrictMode) a no-op; there is no sticky ref that would swallow the
        // real mount start after an effect re-run.
        if (autoStart) recorder.start()
      }, [autoStart])

      const phase = recorder.phase
      const elapsed = recorder.elapsedMs

      if (phase === 'error') {
        const short = recorder.errorKind === 'too_short'
        const copy = micErrorCopy(recorder.errorKind)
        return h('div', { className: 'rd-stack' },
          h('p', { className: 'rd-body rd-strong' }, instruction),
          phrase ? h('blockquote', { className: 'rd-quote' }, '“' + phrase + '”') : null,
          short
            ? h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, t('voice.record.tooShort')))
            : h(Notice, { t: t, tone: 'error', role: 'alert' },
                h('span', { className: 'rd-body rd-strong' }, t(copy.title)),
                h('span', { className: 'rd-body' }, t(copy.body))
              ),
          h('div', { className: 'rd-actions' },
            copy.retry
              ? h('button', { type: 'button', className: 'rd-btn rd-btn-primary', onClick: function () { recorder.start() } }, t('voice.record.retry'))
              : null,
            h('button', { type: 'button', className: 'rd-btn', onClick: function () { recorder.cancel(); if (onCancel) onCancel() } }, copy.retry ? (cancelLabel || t('voice.record.cancel')) : t('voice.mic.back'))
          )
        )
      }

      if (phase === 'done') {
        return h('div', { className: 'rd-stack' },
          h('p', { className: 'rd-body rd-strong' }, instruction),
          h('p', { className: 'rd-body', role: 'status' }, t('voice.record.gotIt'))
        )
      }

      if (phase === 'processing') {
        return h('div', { className: 'rd-stack' },
          h('p', { className: 'rd-body rd-strong' }, instruction),
          h('p', { className: 'rd-body', role: 'status' }, t('voice.record.checking')),
          h('div', { className: 'rd-actions' },
            h('button', { type: 'button', className: 'rd-btn', disabled: true }, t('voice.record.cancel'))
          )
        )
      }

      const recording = phase === 'recording'
      const minMs = minSeconds * 1000
      const canStop = recording && elapsed >= minMs
      const pct = Math.max(0, Math.min(100, (elapsed / (maxSeconds * 1000)) * 100))
      let status = 'voice.record.listening'
      if (recording) {
        if (elapsed >= minMs) status = 'voice.record.canStop'
        else if (elapsed >= 1000) status = 'voice.record.keepGoing'
      }
      if (phase === 'requesting') status = 'voice.record.requesting'

      return h('div', { className: 'rd-stack' },
        h('p', { className: 'rd-body rd-strong' }, instruction),
        phrase ? h('blockquote', { className: 'rd-quote' }, '“' + phrase + '”') : null,
        recording ? h(LevelMeter, { t: t, level: recorder.level }) : null,
        recording ? h('div', { className: 'rd-stack' },
          h('div', { className: 'rd-progress-label' },
            h('span', { className: 'rd-small rd-num', 'aria-live': 'off' }, t('voice.record.elapsed', { s: (elapsed / 1000).toFixed(1) })),
            h('span', { className: 'rd-small' }, t('voice.record.maxSeconds', { s: maxSeconds }))
          ),
          h('div', {
            className: 'rd-progress',
            role: 'progressbar',
            'aria-label': t('a11y.recordingProgress'),
            'aria-valuemin': 0,
            'aria-valuemax': maxSeconds,
            'aria-valuenow': Math.min(maxSeconds, Math.round(elapsed / 1000)),
            'aria-valuetext': t(readoutKey || 'voice.record.secondsReadout', { s: (elapsed / 1000).toFixed(1) }),
          }, h('div', { className: 'rd-progress-fill', style: { width: pct.toFixed(1) + '%' } })),
          h('p', { className: 'rd-body', role: 'status' }, t(status)),
          h('p', { className: 'rd-small' }, hint || t('voice.record.minHelp'))
        ) : null,
        phase === 'requesting' ? h('p', { className: 'rd-body', role: 'status' }, t('voice.record.requesting')) : null,
        phase === 'idle' ? h('p', { className: 'rd-small' }, t('voice.mic.permissionHint')) : null,
        h('div', { className: 'rd-actions' },
          phase === 'idle' || phase === 'requesting'
            ? h('button', { type: 'button', className: 'rd-btn rd-btn-primary', disabled: phase === 'requesting', onClick: function () { recorder.start() } }, t('voice.record.start'))
            : null,
          recording
            ? h('button', { type: 'button', className: 'rd-btn rd-btn-primary', disabled: !canStop, onClick: function () { recorder.stop() } }, t('voice.record.stop'))
            : null,
          h('button', { type: 'button', className: 'rd-btn', onClick: function () { recorder.cancel(); if (onCancel) onCancel() } }, cancelLabel || t('voice.record.cancel'))
        )
      )
    }

    // Map every Voice Lock server code (and common aliases) to one keyed
    // message. Unknown codes fall through to the Host's short safe message.
    function voiceErrorKey(code) {
      const raw = String(code || '').toLowerCase()
      if (raw.indexOf('short') >= 0) return 'voice.error.tooShort'
      if (raw.indexOf('snr') >= 0) return 'voice.error.lowSnr'
      if (raw.indexOf('clipped') >= 0 || raw.indexOf('too_loud') >= 0) return 'voice.error.clipped'
      if (raw.indexOf('multi_speaker') >= 0 || raw.indexOf('multispeaker') >= 0) return 'voice.error.multiSpeaker'
      if (raw.indexOf('too_long') >= 0) return 'voice.error.tooLong'
      if (raw.indexOf('invalid') >= 0 && raw.indexOf('audio') >= 0) return 'voice.error.invalidAudio'
      if (raw.indexOf('consent_version') >= 0 || raw.indexOf('consent_stale') >= 0) return 'voice.error.consentStale'
      if (raw.indexOf('personal_auth') >= 0 || raw.indexOf('personal') >= 0 && raw.indexOf('auth') >= 0) return 'voice.error.personalAuth'
      if (raw.indexOf('sample_limit') >= 0 || raw.indexOf('sample') >= 0 && raw.indexOf('limit') >= 0) return 'voice.error.sampleLimit'
      if (raw.indexOf('profile_limit') >= 0 || raw === 'limit' || raw.indexOf('profile') >= 0 && raw.indexOf('limit') >= 0) return 'voice.error.limit'
      if (raw.indexOf('too_large') >= 0 || raw.indexOf('payload') >= 0 || raw.indexOf('request_too_large') >= 0) return 'voice.error.tooLarge'
      if (raw.indexOf('timeout') >= 0 || raw.indexOf('network') >= 0) return 'voice.errors.network'
      if (raw.indexOf('plan') >= 0) return 'voice.error.plan'
      return null
    }

    function voiceErrorMessage(error, t, fallbackKey, consent) {
      const key = error && error.code ? voiceErrorKey(error.code) : null
      if (key === 'voice.error.limit' && consent && typeof consent.maxProfiles === 'number') {
        return t('voice.profiles.limit', { n: consent.maxProfiles })
      }
      if (key === 'voice.error.sampleLimit' && consent && typeof consent.maxSamplesPerProfile === 'number') {
        return t('voice.profiles.sampleLimit', { n: consent.maxSamplesPerProfile })
      }
      if (key) return t(key)
      return errorText(error, t, fallbackKey)
    }

    function consentFieldList(consent) {
      if (!consent || !consent.disclosure || typeof consent.disclosure !== 'object') return []
      const disclosure = consent.disclosure
      const defs = [
        ['enrollmentProcessing', 'voice.consent.heading.enrollment'],
        ['storageAndEncryption', 'voice.consent.heading.storage'],
        ['retentionAndErasure', 'voice.consent.heading.retention'],
        ['batchScratchHandling', 'voice.consent.heading.batch'],
        ['transcriptionVendorTerms', 'voice.consent.heading.vendor'],
        ['liveTranscription', 'voice.consent.heading.live'],
      ]
      const out = []
      for (let i = 0; i < defs.length; i += 1) {
        const value = disclosure[defs[i][0]]
        if (typeof value === 'string' && value.trim()) out.push({ heading: defs[i][1], text: value })
      }
      return out
    }

    function consentBadge(t, consent) {
      // Only claim zero retention when the server says so; absence/false is
      // not evidence of any other retention mode, so show no badge then.
      if (!consent || consent.zeroRetentionMode !== true) return null
      return h('span', { className: 'rd-tag' },
        h('span', { className: 'rd-dot rd-dot-on', 'aria-hidden': 'true' }),
        ' ' + t('voice.consent.zeroRetention')
      )
    }

    function consentLimitsText(t, consent) {
      if (!consent) return ''
      const parts = []
      if (typeof consent.maxProfiles === 'number') parts.push(t('voice.consent.limitProfiles', { n: consent.maxProfiles }))
      if (typeof consent.maxSamplesPerProfile === 'number') parts.push(t('voice.consent.limitSamples', { n: consent.maxSamplesPerProfile }))
      if (typeof consent.inactivityExpiryMonths === 'number') parts.push(t('voice.consent.limitExpiry', { n: consent.inactivityExpiryMonths }))
      return parts.join(' ')
    }

    function consentDetails(t, consent, options) {
      const showSummary = !options || options.summary !== false
      const fields = consentFieldList(consent)
      const version = consent && consent.consentVersion ? String(consent.consentVersion) : ''
      return h('div', { className: 'rd-stack' },
        showSummary && consent && consent.disclosure && typeof consent.disclosure.summary === 'string'
          ? h('p', { className: 'rd-body' }, safeText(consent.disclosure.summary))
          : null,
        h('div', { className: 'rd-actions' },
          consentBadge(t, consent),
          version ? h('span', { className: 'rd-code' }, t('voice.consent.version', { version: version })) : null
        ),
        consentLimitsText(t, consent) ? h('p', { className: 'rd-small' }, consentLimitsText(t, consent)) : null,
        fields.length
          ? h(Disclosure, { summary: t('voice.consent.fieldsLabel'), defaultOpen: options && options.defaultOpen === true },
              fields.map(function (field, index) {
                return h('div', { key: index, className: 'rd-stack' },
                  h('h4', { className: 'rd-group-title' }, t(field.heading)),
                  h('p', { className: 'rd-body' }, safeText(field.text))
                )
              })
            )
          : h('p', { className: 'rd-small' }, t('voice.consent.noDetails'))
      )
    }

    // Two-clip enrolment. The dialog fetches the disclosure fresh every time
    // it opens and gates both getUserMedia and the record action behind the
    // explicit checkbox + consent click. Clips live only in component state
    // (memory) and are sent once to the Host; a stale consent response sends
    // the flow back to a freshly fetched, unchecked consent step.
    function VoiceSetupModal({ t, mode, onClose, onCreated }) {
      const [consentState, setConsentState] = useState({ loading: true, data: null, error: null })
      const [stage, setStage] = useState('consent')
      const [checked, setChecked] = useState(false)
      const [normalClip, setNormalClip] = useState(null)
      const [quietClip, setQuietClip] = useState(null)
      const [recording, setRecording] = useState(null) // 'normal' | 'quiet' | null
      const [label, setLabel] = useState(t('voice.record.labelDefault'))
      const [saving, setSaving] = useState(false)
      const [submitError, setSubmitError] = useState(null)
      const [consentError, setConsentError] = useState(null)
      const [confirmDiscard, setConfirmDiscard] = useState(false)
      const mountedRef = useRef(true)
      const recordingKey = useRef(0)

      useEffect(function () {
        mountedRef.current = true
        return function () { mountedRef.current = false }
      }, [])

      const fetchConsent = useCallback(async function () {
        setConsentState(function (previous) { return { loading: true, data: previous.data, error: null } })
        try {
          const data = await apiRequest('voice/consent', 'GET')
          if (!mountedRef.current) return null
          setConsentState({ loading: false, data: data, error: null })
          return data
        } catch (error) {
          if (!mountedRef.current) return null
          setConsentState(function (previous) { return { loading: false, data: previous.data, error: error } })
          return null
        }
      }, [])

      useEffect(function () { fetchConsent() }, [fetchConsent])

      const consent = consentState.data
      const version = consent && consent.consentVersion ? String(consent.consentVersion) : ''

      // Any accepted clip is unsaved user work. Closing via Cancel, Escape or
      // the backdrop asks first (DESIGN 7.5); an in-flight clip is not saved.
      function requestClose() {
        if (saving) return
        if (confirmDiscard) { setConfirmDiscard(false); return }
        if (normalClip !== null || quietClip !== null) {
          setRecording(null)
          setConfirmDiscard(true)
          return
        }
        onClose()
      }

      function startConsentFlow() {
        if (!checked || !version) return
        setConsentError(null)
        setStage('record')
        setRecording('normal')
      }

      async function submitProfile() {
        // Two clips are mandatory: the server gets both or nothing.
        if (saving || !normalClip || !quietClip) return
        setSaving(true)
        setSubmitError(null)
        try {
          const value = await apiRequest('voice/profile', 'POST', {
            label: (label || '').trim() || t('voice.record.labelDefault'),
            sensitivity: 'standard',
            consentVersion: version,
            clips: [normalClip, quietClip].map(function (clip) { return { mimeType: clip.mimeType, dataBase64: clip.dataBase64 } }),
          })
          const profile = value && value.profile ? value.profile : null
          await onCreated(profile)
          if (mountedRef.current) onClose()
        } catch (error) {
          if (!mountedRef.current) return
          if (error && error.code === 'consent_version_stale') {
            // Never resubmit old clips against a new disclosure: the server
            // says the consent version changed, so show the fresh text with
            // the checkbox cleared and the in-memory clips dropped.
            await fetchConsent()
            setStage('consent')
            setChecked(false)
            setNormalClip(null)
            setQuietClip(null)
            setRecording(null)
            setConfirmDiscard(false)
            setConsentError('voice.consent.stale')
            setSubmitError(null)
          } else {
            setSubmitError(error)
          }
        } finally {
          if (mountedRef.current) setSaving(false)
        }
      }

      // A retake of the normal clip is still step 2; otherwise the quieter
      // step is only entered once the normal clip has been accepted.
      const stepLabel = stage === 'consent'
        ? t('voice.record.step.consent')
        : ((recording === 'normal' || normalClip === null) ? t('voice.record.step.normal') : t('voice.record.step.quiet'))

      let body
      if (confirmDiscard) {
        body = h('div', { className: 'rd-stack' },
          h('p', { className: 'rd-body' }, t('voice.record.discardBody')),
          h('div', { className: 'rd-modal-actions' },
            h('button', { type: 'button', className: 'rd-btn', onClick: function () { setConfirmDiscard(false) } }, t('voice.record.keepRecording')),
            h('button', { type: 'button', className: 'rd-btn rd-btn-danger', onClick: onClose }, t('voice.record.discard'))
          )
        )
      } else if (stage === 'consent') {
        body = h('div', { className: 'rd-stack' },
          h('p', { className: 'rd-body' }, t('voice.consent.lead')),
          consentState.loading && !consent
            ? h('div', { className: 'rd-stack', 'aria-busy': 'true' },
                h('p', { className: 'rd-small', role: 'status' }, t('voice.consent.loading')),
                h(SkeletonLine, { width: '90%' }), h(SkeletonLine, { width: '70%' })
              )
            : null,
          consentState.error && !consent
            ? h(Notice, { t: t, tone: 'error', role: 'alert' },
                h('span', { className: 'rd-body' }, t('voice.consent.loadFailed')),
                h('div', { className: 'rd-actions' },
                  h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: function () { fetchConsent() } }, t('voice.record.retry'))
                )
              )
            : null,
          consent ? consentDetails(t, consent, { summary: true, defaultOpen: true }) : null,
          consentError === 'voice.consent.stale'
            ? h(Notice, { t: t, tone: 'warn', role: 'alert' }, h('span', { className: 'rd-body' }, t('voice.consent.stale')))
            : null,
          consentError && consentError !== 'voice.consent.stale'
            ? h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, consentError))
            : null,
          consent
            ? h('label', { className: 'rd-check' },
                h('input', {
                  type: 'checkbox',
                  checked: checked,
                  onChange: function (event) { setChecked(event.target.checked) },
                  disabled: consentState.loading,
                }),
                h('span', { className: 'rd-check-text' },
                  h('span', { className: 'rd-body' }, t('voice.consent.checkbox', { version: version || '—' }))
                )
              )
            : null,
          h('div', { className: 'rd-modal-actions' },
            h('button', { type: 'button', className: 'rd-btn', onClick: requestClose }, t('voice.record.cancel')),
            h('button', {
              type: 'button',
              className: 'rd-btn rd-btn-primary',
              disabled: !checked || !version || consentState.loading,
              onClick: startConsentFlow,
            }, t('voice.consent.agree'))
          )
        )
      } else {
        body = h('div', { className: 'rd-stack' },
          recording === 'normal'
            ? h(Recorder, {
                key: 'normal-' + recordingKey.current,
                t: t,
                minSeconds: 3,
                maxSeconds: 30,
                instruction: t('voice.record.normalInstruction'),
                phrase: t('voice.record.phraseNormal'),
                autoStart: true,
                cancelLabel: normalClip !== null ? t('voice.record.back') : t('voice.record.cancel'),
                onClip: function (clip) {
                  setNormalClip(clip)
                  setRecording(null)
                },
                onCancel: function () {
                  if (normalClip !== null) setRecording(null)
                  else requestClose()
                },
              })
            : null,
          normalClip !== null && recording !== 'normal'
            ? h('div', { className: 'rd-stack' },
                h('p', { className: 'rd-body' }, quietClip ? t('voice.record.savedBoth') : t('voice.record.savedNormal')),
                h('p', { className: 'rd-small' }, quietClip ? t('voice.record.savedBothBody') : t('voice.record.quietOptional')),
                recording === 'quiet'
                  ? h(Recorder, {
                      key: 'quiet-rec-' + recordingKey.current,
                      t: t,
                      minSeconds: 3,
                      maxSeconds: 30,
                      instruction: t('voice.record.quietInstruction'),
                      phrase: t('voice.record.phraseQuiet'),
                      autoStart: true,
                      onClip: function (clip) {
                        setQuietClip(clip)
                        setRecording(null)
                      },
                      onCancel: function () { setRecording(null) },
                    })
                  : h('div', { className: 'rd-stack' },
                      h('div', { className: 'rd-actions' },
                        quietClip
                          ? h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: function () { setQuietClip(null); recordingKey.current += 1; setRecording('quiet') } }, t('voice.record.retakeQuiet'))
                          : h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: function () { recordingKey.current += 1; setRecording('quiet') } }, t('voice.record.recordQuiet')),
                        h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: function () { setSubmitError(null); recordingKey.current += 1; setRecording('normal') } }, t('voice.record.retakeNormal'))
                      ),
                      h('label', { className: 'rd-field' },
                        h('span', { className: 'rd-label' }, t('voice.record.label')),
                        h('input', {
                          type: 'text',
                          className: 'rd-input',
                          value: label,
                          onChange: function (event) { setLabel(event.target.value) },
                          disabled: saving,
                          maxLength: 64,
                        })
                      )
                    )
              )
            : null,
          submitError
            ? h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, voiceErrorMessage(submitError, t, 'voice.record.saveFailed', consent)))
            : null,
          h('div', { className: 'rd-modal-actions' },
            h('button', { type: 'button', className: 'rd-btn', onClick: requestClose, disabled: saving }, t('voice.record.cancel')),
            h('button', {
              type: 'button',
              className: 'rd-btn rd-btn-primary',
              // Both clips are required, and no clip may be mid-capture.
              disabled: saving || !normalClip || !quietClip || recording !== null,
              onClick: submitProfile,
              'aria-busy': saving ? 'true' : undefined,
            }, saving ? t('voice.record.saving') : t('voice.record.save'))
          )
        )
      }

      return h(Modal, {
        t: t,
        title: confirmDiscard ? t('voice.record.discardTitle') : t('voice.consent.title'),
        description: confirmDiscard ? undefined : t('voice.record.overview'),
        onClose: requestClose,
        busy: saving,
      },
        confirmDiscard
          ? body
          : h(React.Fragment, null,
              h('p', { className: 'rd-small' }, t('voice.record.notAuth')),
              h('div', { className: 'rd-small rd-strong' }, stepLabel),
              body
            )
      )
    }

    function TestMicModal({ t, profile, onClose, onAddSample }) {
      const [stage, setStage] = useState('intro')
      const [result, setResult] = useState(null)
      const [error, setError] = useState(null)
      const [attempt, setAttempt] = useState(0)
      const mountedRef = useRef(true)
      useEffect(function () { mountedRef.current = true; return function () { mountedRef.current = false } }, [])
      const label = profile && profile.label ? profile.label : t('voice.record.labelDefault')

      async function submitClip(clip) {
        setStage('submitting')
        setError(null)
        try {
          const value = await apiRequest('voice/test', 'POST', { profileId: profile.id, clip: { mimeType: clip.mimeType, dataBase64: clip.dataBase64 } })
          if (!mountedRef.current) return
          setResult(value && typeof value === 'object' ? value : {})
          setStage('result')
        } catch (err) {
          if (!mountedRef.current) return
          setError(err)
          setStage('error')
        }
      }

      function again() {
        setResult(null)
        setError(null)
        setAttempt(function (v) { return v + 1 })
        setStage('recording')
      }

      let body
      if (stage === 'intro') {
        body = h('div', { className: 'rd-stack' },
          h('p', { className: 'rd-body' }, t('voice.test.lead', { label: label })),
          h('div', { className: 'rd-modal-actions' },
            h('button', { type: 'button', className: 'rd-btn', onClick: onClose }, t('voice.test.done')),
            h('button', { type: 'button', className: 'rd-btn rd-btn-primary', onClick: again }, t('voice.test.start'))
          )
        )
      } else if (stage === 'recording') {
        body = h('div', { className: 'rd-stack' },
          h(Recorder, {
            key: 'test-rec-' + attempt,
            t: t,
            minSeconds: 2,
            maxSeconds: 5,
            instruction: t('voice.test.lead', { label: label }),
            hint: t('voice.test.hint'),
            readoutKey: 'voice.test.readout',
            autoStart: true,
            onClip: submitClip,
            onCancel: function () { setStage('intro') },
          })
        )
      } else if (stage === 'submitting') {
        body = h('div', { className: 'rd-stack' },
          h('p', { className: 'rd-body', role: 'status' }, t('voice.test.checking')),
          h('button', { type: 'button', className: 'rd-btn', disabled: true }, t('voice.test.cancel'))
        )
      } else if (stage === 'error') {
        body = h('div', { className: 'rd-stack' },
          h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, voiceErrorMessage(error, t, 'voice.test.failed'))),
          h('div', { className: 'rd-modal-actions' },
            h('button', { type: 'button', className: 'rd-btn', onClick: onClose }, t('voice.test.done')),
            h('button', { type: 'button', className: 'rd-btn rd-btn-primary', onClick: again }, t('voice.test.again'))
          )
        )
      } else {
        const matched = !!(result && result.matched === true)
        body = h('div', { className: 'rd-stack' },
          h('p', { className: 'rd-body rd-strong', role: 'status' }, t(matched ? 'voice.test.matched' : 'voice.test.notMatched')),
          h('p', { className: 'rd-body' }, t(matched ? 'voice.test.matchedBody' : 'voice.test.notMatchedBody')),
          matched ? null : h('p', { className: 'rd-body' }, t('voice.test.failClosedNote')),
          h(Disclosure, { summary: t('voice.test.details') },
            h('p', { className: 'rd-body rd-num' },
              t('voice.test.score', { score: formatScore(result && result.score) }) + ' · ' +
              t('voice.test.threshold', { threshold: formatScore(result && result.threshold) }) + ' · ' +
              t('voice.test.snr', { snr: formatScore(result && result.snrDb) })
            ),
            result && typeof result.effectiveThreshold === 'number'
              ? h('p', { className: 'rd-small' }, t('voice.test.effectiveThreshold', { threshold: formatScore(result.effectiveThreshold) }))
              : null,
            result && typeof result.voicedSecs === 'number'
              ? h('p', { className: 'rd-small' }, t('voice.test.voiced', { seconds: formatScore(result.voicedSecs) }))
              : null
          ),
          h('div', { className: 'rd-modal-actions' },
            !matched && onAddSample ? h('button', { type: 'button', className: 'rd-btn', onClick: function () { onAddSample(profile) } }, t('voice.profiles.addSample')) : null,
            h('button', { type: 'button', className: 'rd-btn', onClick: again }, t('voice.test.again')),
            h('button', { type: 'button', className: 'rd-btn rd-btn-primary', onClick: onClose }, t('voice.test.done'))
          )
        )
      }

      return h(Modal, {
        t: t,
        title: t('voice.test.title'),
        onClose: function () { if (stage !== 'submitting') onClose() },
        busy: stage === 'submitting',
        small: false,
      }, body)
    }

    function AddSampleModal({ t, profile, maxSamples, onClose, onAdded, consent }) {
      const [stage, setStage] = useState('intro')
      const [error, setError] = useState(null)
      const [attempt, setAttempt] = useState(0)
      const clipRef = useRef(null)
      const mountedRef = useRef(true)
      useEffect(function () { mountedRef.current = true; return function () { mountedRef.current = false } }, [])
      const label = profile && profile.label ? profile.label : t('voice.record.labelDefault')

      async function submitClip(clip) {
        clipRef.current = clip || clipRef.current
        if (!clipRef.current) return
        setStage('submitting')
        setError(null)
        try {
          const value = await apiRequest('voice/sample', 'POST', { profileId: profile.id, clip: { mimeType: clipRef.current.mimeType, dataBase64: clipRef.current.dataBase64 } })
          if (!mountedRef.current) return
          await onAdded(value && value.profile ? value.profile : null)
          if (mountedRef.current) onClose()
        } catch (err) {
          if (!mountedRef.current) return
          setError(err)
          setStage('error')
        }
      }

      function recordAgain() {
        clipRef.current = null
        setError(null)
        setAttempt(function (v) { return v + 1 })
        setStage('recording')
      }

      let body
      if (stage === 'intro') {
        body = h('div', { className: 'rd-stack' },
          h('p', { className: 'rd-body' }, t('voice.sample.lead')),
          h('p', { className: 'rd-small' }, consentLimitsText(t, consent)),
          h('div', { className: 'rd-modal-actions' },
            h('button', { type: 'button', className: 'rd-btn', onClick: onClose }, t('voice.record.cancel')),
            h('button', { type: 'button', className: 'rd-btn rd-btn-primary', onClick: recordAgain }, t('voice.record.start'))
          )
        )
      } else if (stage === 'recording') {
        body = h('div', { className: 'rd-stack' },
          h(Recorder, {
            key: 'sample-rec-' + attempt,
            t: t,
            minSeconds: 3,
            maxSeconds: 30,
            instruction: t('voice.sample.lead'),
            phrase: t('voice.record.phraseSample'),
            autoStart: true,
            onClip: submitClip,
            onCancel: function () { setStage('intro') },
          })
        )
      } else if (stage === 'submitting') {
        body = h('div', { className: 'rd-stack' },
          h('p', { className: 'rd-body', role: 'status' }, t('voice.record.checking')),
          h('button', { type: 'button', className: 'rd-btn', disabled: true }, t('voice.record.cancel'))
        )
      } else {
        body = h('div', { className: 'rd-stack' },
          h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, voiceErrorMessage(error, t, 'voice.sample.failed', consent))),
          h('div', { className: 'rd-modal-actions' },
            h('button', { type: 'button', className: 'rd-btn', onClick: onClose }, t('voice.record.cancel')),
            h('button', { type: 'button', className: 'rd-btn', onClick: recordAgain }, t('voice.test.again')),
            h('button', { type: 'button', className: 'rd-btn rd-btn-primary', onClick: function () { submitClip() } }, t('voice.record.retry'))
          )
        )
      }

      return h(Modal, {
        t: t,
        title: t('voice.sample.title'),
        onClose: function () { if (stage !== 'submitting') onClose() },
        busy: stage === 'submitting',
      }, body)
    }

    // ---------------------------------------------------------------------
    // Voice Lock tab
    // ---------------------------------------------------------------------

    function RenameProfileModal({ t, profile, onClose, onRename }) {
      const [value, setValue] = useState(profile.label || '')
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState(null)
      const mountedRef = useRef(true)
      useEffect(function () { mountedRef.current = true; return function () { mountedRef.current = false } }, [])
      async function submit(event) {
        if (event) event.preventDefault()
        const label = value.trim()
        if (!label || busy) return
        setBusy(true)
        setError(null)
        try {
          await onRename(label)
          if (mountedRef.current) onClose()
        } catch (err) {
          if (mountedRef.current) setError(errorText(err, t, 'voice.error.generic'))
        } finally {
          if (mountedRef.current) setBusy(false)
        }
      }
      return h(Modal, { t: t, title: t('voice.profiles.editLabel'), onClose: onClose, busy: busy, small: true },
        h('form', { className: 'rd-stack', onSubmit: submit },
          h('label', { className: 'rd-field' },
            h('span', { className: 'rd-label' }, t('voice.profiles.labelLabel')),
            h('input', {
              type: 'text',
              className: 'rd-input',
              value: value,
              maxLength: 64,
              onChange: function (event) { setValue(event.target.value) },
              disabled: busy,
            })
          ),
          error ? h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, error)) : null,
          h('div', { className: 'rd-modal-actions' },
            h('button', { type: 'button', className: 'rd-btn', onClick: onClose, disabled: busy }, t('common.cancel')),
            h('button', { type: 'submit', className: 'rd-btn rd-btn-primary', disabled: busy || !value.trim() }, busy ? t('common.working') : t('voice.profiles.renameSave'))
          )
        )
      )
    }

    function VoiceLockTab({ t, state, refreshState, announce, locale }) {
      const voice = (state && state.voice) || {}
      const profilesRes = useResource(function () { return apiRequest('voice/profiles', 'GET') }, [])
      const consentRes = useResource(function () { return apiRequest('voice/consent', 'GET') }, [])
      const profiles = profilesRes.data && Array.isArray(profilesRes.data.profiles) ? profilesRes.data.profiles : []
      const consent = consentRes.data || null
      const [modal, setModal] = useState(null)
      const [busy, setBusy] = useState(null)
      const [actionError, setActionError] = useState(null)
      const [deleteBusy, setDeleteBusy] = useState(false)
      const [deleteError, setDeleteError] = useState(null)
      const mountedRef = useRef(true)
      const pendingVoiceFocusRef = useRef(null)
      const switchLabelId = useId()
      const switchHelpId = useId()
      const lockLabelId = useId()
      const lockHelpId = useId()
      const sensitivityPrefix = useId()

      useEffect(function () {
        mountedRef.current = true
        return function () { mountedRef.current = false }
      }, [])

      // Deleting the last profile unmounts the confirm dialog and its delete
      // button. Focus the remaining meaningful control once the reload has
      // rendered (setup button for zero profiles, list title otherwise).
      useEffect(function () {
        const id = pendingVoiceFocusRef.current
        if (!id || typeof document === 'undefined') return
        const node = document.getElementById(id)
        if (node && typeof node.focus === 'function') {
          pendingVoiceFocusRef.current = null
          try { node.focus() } catch (cause) {}
        }
      })

      const speechAvailable = voice.speechAvailable === true
      const enabled = voice.enabled === true
      const voiceLockEnabled = voice.voiceLockEnabled === true && enabled
      const providerId = voice.providerId || OUR_PROVIDER_ID
      const currentProviderId = voice.currentProviderId || null
      const currentProviderMode = voice.currentProviderMode || null
      const mismatch = enabled && !!currentProviderId && currentProviderId !== providerId
      const maxProfiles = consent && typeof consent.maxProfiles === 'number' ? consent.maxProfiles : null
      const maxSamples = consent && typeof consent.maxSamplesPerProfile === 'number' ? consent.maxSamplesPerProfile : null
      const atMaxProfiles = maxProfiles !== null && profiles.length >= maxProfiles

      function providerLabel(id) {
        if (!id) return t('voice.providerFallback')
        if (id === providerId) return t('voice.providerName')
        return String(id)
      }

      const defaultProfileId = (function () {
        const preferred = profiles.find(function (p) { return p.isDefault === true })
        if (preferred && preferred.id) return preferred.id
        return profiles.length > 0 && profiles[0].id ? profiles[0].id : null
      })()

      async function setProvider(nextEnabled, nextVoiceLockEnabled, explicitProfileId) {
        if (busy) return
        setBusy('provider')
        setActionError(null)
        try {
          // `enabled` is Radient STT. Voice Lock is sent separately so the
          // default is standard speech-to-text, never an implicit biometric
          // filter. Turning STT off always drops the Voice Lock layer too.
          const wantsLock = nextEnabled === true && (nextVoiceLockEnabled === undefined ? voiceLockEnabled : nextVoiceLockEnabled === true)
          const body = { enabled: nextEnabled === true, voiceLockEnabled: wantsLock }
          if (wantsLock) body.profileId = explicitProfileId || voice.profileId || defaultProfileId || null
          await apiRequest('voice/provider', 'POST', body)
          const latest = await refreshState()
          if (nextEnabled) {
            announce(t(wantsLock ? 'voice.lockOnDone' : voiceLockEnabled ? 'voice.lockOffDone' : 'voice.onDone'))
          } else {
            const nextVoice = latest && latest.voice ? latest.voice : null
            const nextProvider = nextVoice && (nextVoice.currentProviderId || nextVoice.providerId)
            announce(t('voice.offDone', { provider: providerLabel(nextProvider || currentProviderId || providerId) }))
          }
        } catch (err) {
          if (mountedRef.current) setActionError(errorText(err, t, 'voice.providerFailed'))
        } finally {
          if (mountedRef.current) setBusy(null)
        }
      }

      async function updateProfile(profile, patch, fallbackKey, announceKey) {
        if (busy) return
        setBusy('update:' + profile.id)
        setActionError(null)
        try {
          await apiRequest('voice/update', 'POST', Object.assign({ profileId: profile.id }, patch))
          profilesRes.reload()
          await refreshState()
          if (announceKey) announce(t(announceKey))
        } catch (err) {
          if (mountedRef.current) setActionError(errorText(err, t, fallbackKey))
        } finally {
          if (mountedRef.current) setBusy(null)
        }
      }

      async function handleProfileCreated(profile) {
        profilesRes.reload()
        let latest = null
        try { latest = await refreshState() } catch (err) {}
        announce(t('voice.profiles.created'))
        if (!speechAvailable) return
        const v = latest && latest.voice ? latest.voice : null
        // Enrolling a profile passes through the explicit consent screen, so
        // finish the opt-in flow by turning on STT + Voice Lock. Merely
        // enabling STT does not turn Voice Lock on.
        if (v && v.enabled && v.voiceLockEnabled) return
        try {
          await apiRequest('voice/provider', 'POST', {
            enabled: true,
            voiceLockEnabled: true,
            profileId: (profile && profile.id) || (v && v.profileId) || null,
          })
          latest = await refreshState()
          if (latest && latest.voice && latest.voice.enabled && latest.voice.voiceLockEnabled) announce(t('voice.lockOnDone'))
        } catch (err) {
          if (mountedRef.current) setActionError(errorText(err, t, 'voice.providerFailed'))
        }
      }

      async function handleSampleAdded() {
        profilesRes.reload()
        try { await refreshState() } catch (err) {}
        announce(t('voice.sample.added'))
      }

      async function confirmDelete() {
        const profile = modal && modal.profile
        if (!profile || deleteBusy) return
        setDeleteBusy(true)
        setDeleteError(null)
        try {
          await apiRequest('voice/delete', 'POST', { profileId: profile.id })
          const wasLast = profiles.length <= 1
          pendingVoiceFocusRef.current = wasLast ? 'rd-voice-setup-empty' : 'rd-voice-profiles-title'
          setModal(null)
          profilesRes.reload()
          // Deleting the last profile drops Voice Lock but leaves Radient STT
          // selected and usable; the host already persisted that transition.
          await refreshState()
          announce(t('voice.profiles.deleted'))
        } catch (err) {
          if (mountedRef.current) setDeleteError(errorText(err, t, 'voice.error.generic'))
        } finally {
          if (mountedRef.current) setDeleteBusy(false)
        }
      }

      const sttHelperText = !speechAvailable
        ? null
        : enabled
          ? (mismatch ? t('voice.currentOther', { provider: providerLabel(currentProviderId) }) : t('voice.sttOn'))
          : t('voice.sttOff', { provider: currentProviderId ? providerLabel(currentProviderId) : t('voice.providerFallback') })
      const lockHelperText = !speechAvailable
        ? null
        : !enabled
          ? t('voice.lockNeedsStt')
          : (profilesRes.loading && !profilesRes.data)
            ? t('voice.profiles.loading')
            : profilesRes.error && !profilesRes.data
              ? t('voice.profiles.loadFailed')
              : profiles.length === 0
                ? t('voice.lockNeedsProfile')
                : mismatch ? null : voiceLockEnabled ? t('voice.lockOn') : t('voice.lockOff')
      const canToggle = speechAvailable && !busy
      const canLockToggle = speechAvailable && enabled && profiles.length > 0 && !busy

      const modalElement = (function () {
        if (!modal) return null
        if (modal.type === 'enroll') {
          return h(VoiceSetupModal, { t: t, mode: 'create', onClose: function () { setModal(null) }, onCreated: handleProfileCreated })
        }
        if (modal.type === 'test' && modal.profile) {
          return h(TestMicModal, {
            t: t,
            profile: modal.profile,
            onClose: function () { setModal(null) },
            onAddSample: function (profile) { setModal({ type: 'sample', profile: profile }) },
          })
        }
        if (modal.type === 'sample' && modal.profile) {
          return h(AddSampleModal, {
            t: t,
            profile: modal.profile,
            consent: consent,
            maxSamples: maxSamples,
            onClose: function () { setModal(null) },
            onAdded: handleSampleAdded,
          })
        }
        if (modal.type === 'edit' && modal.profile) {
          return h(RenameProfileModal, {
            t: t,
            profile: modal.profile,
            onClose: function () { setModal(null) },
            onRename: async function (label) {
              await apiRequest('voice/update', 'POST', { profileId: modal.profile.id, label: label })
              profilesRes.reload()
              await refreshState()
              announce(t('voice.profiles.renamed'))
            },
          })
        }
        if (modal.type === 'delete' && modal.profile) {
          const profile = modal.profile
          const profileLabel = profile.label || t('voice.record.labelDefault')
          const only = profiles.length <= 1
          return h(ConfirmDialog, {
            t: t,
            title: t('voice.profiles.deleteTitle'),
            description: t('voice.profiles.deleteBody', { label: profileLabel }) + (only ? ' ' + t('voice.profiles.deleteBodyOnly') : ''),
            confirmLabel: t('voice.profiles.deleteConfirm'),
            danger: true,
            busy: deleteBusy,
            error: deleteError,
            onCancel: function () { if (!deleteBusy) { setDeleteError(null); setModal(null) } },
            onConfirm: confirmDelete,
          })
        }
        return null
      })()

      // The profile list is a real list of cards, each with its own
      // fieldset for sensitivity and clearly labelled actions.
      function renderProfile(profile, index) {
        const profileLabel = profile.label || t('voice.profiles.fallbackLabel', { n: index + 1 })
        const sensitivity = ['relaxed', 'standard', 'strict'].indexOf(profile.sensitivity) >= 0 ? profile.sensitivity : 'standard'
        const vectorCount = typeof profile.vectorCount === 'number' ? profile.vectorCount : null
        const atSampleCap = maxSamples !== null && vectorCount !== null && vectorCount >= maxSamples
        const lastUsed = profile.lastUsedAt
          ? t('voice.profiles.lastUsed', { date: formatDate(profile.lastUsedAt, locale) })
          : t('voice.profiles.neverUsed')
        const metaParts = [lastUsed]
        if (profile.expiresAt) metaParts.push(t('voice.profiles.expires', { date: formatDate(profile.expiresAt, locale) }))
        const radioName = sensitivityPrefix + '-sensitivity-' + index
        return h('li', { key: profile.id || index, className: 'rd-card rd-stack' },
          h('div', { className: 'rd-row' },
            h('div', { className: 'rd-actions', style: { alignItems: 'flex-start', gap: '8px' } },
              profiles.length > 1
                ? h('label', { className: 'rd-radio-hit' },
                    h('input', {
                      type: 'radio',
                      name: sensitivityPrefix + '-default',
                      checked: profile.isDefault === true,
                      disabled: !!busy,
                      'aria-label': t('voice.profiles.useForDictation', { label: profileLabel }),
                      onChange: function () {
                        if (profile.isDefault !== true) updateProfile(profile, { isDefault: true }, 'voice.defaultFailed', 'voice.defaultChanged')
                      },
                      style: { accentColor: 'var(--dsw-alias-brand-primary)' },
                    })
                  )
                : null,
              h('div', { className: 'rd-row-main' },
                h('div', { className: 'rd-actions' },
                  h('h4', { className: 'rd-card-title' }, profileLabel),
                  profile.isDefault === true ? h('span', { className: 'rd-tag' }, t('voice.profiles.default')) : null
                ),
                h('p', { className: 'rd-small' }, metaParts.filter(Boolean).join(' · '))
              )
            )
          ),
          h('fieldset', { className: 'rd-fieldset' },
            h('legend', { className: 'rd-label' }, t('voice.profiles.sensitivityTitle', { label: profileLabel })),
            h('div', { className: 'rd-seg', role: 'radiogroup', 'aria-label': t('voice.profiles.sensitivityTitle', { label: profileLabel }) },
              ['relaxed', 'standard', 'strict'].map(function (value) {
                return h('label', { key: value, className: 'rd-radio-row', style: { alignItems: 'center' } },
                  h('input', {
                    type: 'radio',
                    name: radioName,
                    value: value,
                    checked: sensitivity === value,
                    disabled: !!busy,
                    onChange: function () {
                      if (sensitivity !== value) updateProfile(profile, { sensitivity: value }, 'voice.sensitivity.failed')
                    },
                  }),
                  h('span', { className: 'rd-body' }, t('voice.sensitivity.' + value))
                )
              })
            ),
            h('p', { className: 'rd-small' }, t('voice.sensitivity.help.' + sensitivity))
          ),
          h('div', { className: 'rd-actions' },
            h('button', { type: 'button', className: 'rd-btn rd-btn-sm', disabled: !!busy, onClick: function () { setModal({ type: 'test', profile: profile }) } }, t('voice.profiles.test')),
            h('button', {
              type: 'button',
              className: 'rd-btn rd-btn-sm',
              disabled: !!busy || atSampleCap,
              onClick: function () { setModal({ type: 'sample', profile: profile }) },
            }, t('voice.profiles.addSample')),
            h('button', { type: 'button', className: 'rd-linkbtn', disabled: !!busy, onClick: function () { setModal({ type: 'edit', profile: profile }) } }, t('voice.profiles.editLabel')),
            h('button', { type: 'button', className: 'rd-linkbtn rd-linkbtn-danger', disabled: !!busy, onClick: function () { setDeleteError(null); setModal({ type: 'delete', profile: profile }) } }, t('common.delete'))
          ),
          atSampleCap ? h('p', { className: 'rd-small' }, t('voice.profiles.sampleLimit', { n: maxSamples })) : null
        )
      }

      let profileSection
      if (profilesRes.loading && !profilesRes.data) {
        profileSection = h('div', { className: 'rd-card rd-stack', 'aria-busy': 'true' },
          h('span', { className: 'rd-sr', role: 'status' }, t('voice.profiles.loading')),
          h(SkeletonLine, { width: '60%' }), h(SkeletonLine, { width: '85%' }), h(SkeletonLine, { width: '45%' })
        )
      } else if (profilesRes.error && !profilesRes.data) {
        profileSection = h('div', { className: 'rd-card rd-stack' },
          h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, t('voice.profiles.loadFailed'))),
          h('div', { className: 'rd-actions' },
            h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: function () { profilesRes.reload() } }, t('common.tryAgain'))
          )
        )
      } else if (profiles.length === 0) {
        profileSection = h('div', { className: 'rd-card rd-stack' },
          h('h4', { className: 'rd-card-title' }, t('voice.profiles.empty')),
          h('p', { className: 'rd-body' }, t('voice.profiles.emptyBody')),
          h('div', { className: 'rd-actions' },
            h('button', { type: 'button', id: 'rd-voice-setup-empty', className: 'rd-btn rd-btn-primary', onClick: function () { setModal({ type: 'enroll' }) } }, t('voice.profiles.setup'))
          ),
          h('p', { className: 'rd-small' }, t('voice.profiles.setupTime'))
        )
      } else {
        profileSection = h('ul', { className: 'rd-stack' },
          profiles.map(renderProfile),
          profilesRes.error ? h('li', { key: 'reload-error' }, h(Notice, { t: t, tone: 'warn', role: 'alert' }, h('span', { className: 'rd-body' }, t('voice.profiles.loadFailed')))) : null
        )
      }

      const aboutSection = h('section', { className: 'rd-group' },
        h('h3', { className: 'rd-group-title' }, t('voice.about')),
        h('div', { className: 'rd-card rd-stack' },
          h('p', { className: 'rd-body' }, t('voice.aboutBody')),
          consent
            ? consentDetails(t, consent, { summary: true, defaultOpen: false })
            : consentRes.error
              ? h(Notice, { t: t, tone: 'error', role: 'alert' },
                  h('span', { className: 'rd-body' }, t('voice.consent.loadFailed')),
                  h('div', { className: 'rd-actions' },
                    h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: function () { consentRes.reload() } }, t('common.tryAgain'))
                  )
                )
              : consentRes.loading
                ? h('p', { className: 'rd-small', role: 'status' }, t('voice.consent.loading'))
                : null
        )
      )

      return h('div', { className: 'rd-panel' },
        actionError ? h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, actionError)) : null,
        !speechAvailable
          ? h(Notice, { t: t, tone: 'info' },
              h('span', { className: 'rd-body' }, t('voice.speechUnavailable')),
              h('span', { className: 'rd-small' }, t('voice.speechUnavailableHelp'))
            )
          : null,
        h('section', { className: 'rd-card rd-stack' },
          h('div', { className: 'rd-switch-row' },
            h('div', { className: 'rd-stack', style: { gap: '2px' } },
              h('div', { className: 'rd-card-title', id: switchLabelId }, t('voice.sttTitle')),
              h('p', { className: 'rd-body' }, t('voice.sttLead')),
              h('p', { className: 'rd-small' }, t('voice.sttBackground'))
            ),
            h(Switch, {
              t: t,
              checked: enabled,
              onChange: function (next) { if (!busy) setProvider(next, next ? voiceLockEnabled : false) },
              label: t('voice.sttToggle'),
              disabled: !canToggle,
              describedBy: sttHelperText ? switchHelpId : undefined,
            })
          ),
          sttHelperText ? h('p', { id: switchHelpId, className: 'rd-small' }, sttHelperText) : null,
          profilesRes.data
            ? h('p', { className: 'rd-small' }, plural(t, 'voice.profiles.count', profiles.length) + ' · ' + t('voice.currentProviderLine', { provider: providerLabel(currentProviderId || providerId) }))
            : null,
          mismatch
            ? h(Notice, { t: t, tone: 'warn' },
                h('span', { className: 'rd-body' }, t('voice.currentOther', { provider: providerLabel(currentProviderId) })),
                h('div', { className: 'rd-actions' },
                  h('button', { type: 'button', className: 'rd-btn rd-btn-sm', disabled: !!busy, onClick: function () { setProvider(true, voiceLockEnabled) } }, t('voice.useStt'))
                )
              )
            : null,
          enabled && currentProviderMode === 'explicit' && currentProviderId === null
            ? h('p', { className: 'rd-small' }, t('voice.providerUnknown'))
            : null
        ),
        h('section', { className: 'rd-card rd-stack' },
          h('div', { className: 'rd-switch-row' },
            h('div', { className: 'rd-stack', style: { gap: '2px' } },
              h('div', { className: 'rd-card-title', id: lockLabelId }, t('voice.lockTitle')),
              h('p', { className: 'rd-body' }, t('voice.lockLead')),
              h('p', { className: 'rd-small' }, t('voice.notAuth')),
              h('p', { className: 'rd-small' }, t('voice.failClosed'))
            ),
            h(Switch, {
              t: t,
              checked: voiceLockEnabled,
              onChange: function (next) { if (!busy) setProvider(true, next) },
              label: t('voice.lockToggle'),
              disabled: !canLockToggle,
              describedBy: lockHelperText ? lockHelpId : undefined,
            })
          ),
          lockHelperText ? h('p', { id: lockHelpId, className: 'rd-small' }, lockHelperText) : null
        ),
        h('section', { className: 'rd-group' },
          h('div', { className: 'rd-row' },
            h('h3', { className: 'rd-group-title', id: 'rd-voice-profiles-title', tabIndex: -1 }, t(profiles.length > 1 ? 'voice.profiles.titleMany' : 'voice.profiles.titleOne')),
            !atMaxProfiles
              ? h('button', { type: 'button', className: 'rd-btn rd-btn-sm', disabled: !!busy, onClick: function () { setModal({ type: 'enroll' }) } }, t('voice.profiles.add'))
              : null
          ),
          profileSection,
          atMaxProfiles ? h('p', { className: 'rd-small' }, t('voice.profiles.limit', { n: maxProfiles })) : null
        ),
        aboutSection,
        modalElement
      )
    }

    // ---------------------------------------------------------------------
    // Agent Hub tab — browse, detail, installed updates
    // ---------------------------------------------------------------------

    function hubKindTag(t, kind) {
      if (kind === 'agent' || kind === 'skill' || kind === 'team') return t('hub.kind.' + kind + '.one')
      return t('hub.kind.unknown.one')
    }

    function hubErrorText(error, t, fallbackKey) {
      if (error && typeof error === 'object') {
        if (error.code === 'team_plan_required') return t('hub.error.team_plan_required')
        if (error.code === 'not_a_member') return t('hub.error.not_a_member')
        if (error.code === 'insufficient_role') return t('hub.error.insufficient_role')
        if (error.code === 'bundle_unsupported') return t('hub.bundleUnsupported')
        if (error.code === 'not_found') return t('hub.detail.removed')
      }
      return errorText(error, t, fallbackKey)
    }

    function authorsText(value) {
      if (!value) return ''
      if (typeof value === 'string') return safeText(value)
      if (Array.isArray(value)) {
        const parts = []
        for (let i = 0; i < value.length; i += 1) {
          const entry = value[i]
          if (typeof entry === 'string') { parts.push(safeText(entry)); continue }
          if (entry && typeof entry === 'object') {
            const name = entry.name || entry.handle || entry.username
            if (name) parts.push(safeText(name))
          }
        }
        return parts.filter(Boolean).join(', ')
      }
      if (typeof value === 'object') {
        const name = value.name || value.handle || value.username
        return name ? safeText(name) : ''
      }
      return ''
    }

    function hubStateKindLabel(t, kind) {
      if (kind === 'update') return t('hub.installedView.stateUpdate')
      if (kind === 'local') return t('hub.installedView.tagLocal')
      if (kind === 'conflict') return t('hub.installedView.tagConflict')
      if (kind === 'removed') return t('hub.installedView.tagRemoved')
      if (kind === 'failed') return t('hub.installedView.stateFailed')
      if (kind === 'updating') return t('hub.installedView.stateUpdating')
      if (kind === 'unchecked') return t('hub.installedView.stateNever')
      return t('hub.installedView.stateInstalled')
    }

    function hubStateLongText(t, kind) {
      if (kind === 'local') return t('hub.installedView.stateLocalModified')
      if (kind === 'conflict') return t('hub.installedView.stateConflict')
      if (kind === 'removed') return t('hub.installedView.stateRemoved')
      if (kind === 'failed') return t('hub.installedView.stateFailed')
      return ''
    }

    function HubFileRow({ t, path, content }) {
      const [open, setOpen] = useState(false)
      return h('li', { className: 'rd-hidden-file' },
        h('div', { className: 'rd-file-head' },
          h('code', { className: 'rd-code' }, path),
          h('button', {
            type: 'button',
            className: 'rd-btn rd-btn-sm',
            'aria-expanded': open ? 'true' : 'false',
            onClick: function () { setOpen(function (v) { return !v }) },
          }, t(open ? 'hub.detail.hide' : 'hub.detail.show'))
        ),
        open ? h('pre', { className: 'rd-pre', tabIndex: 0 }, content) : null
      )
    }

    function HubBrowseView({ t, visibility, setVisibility, memberships, selectedTenantId, locale, onOpenDetail, queryInput, setQueryInput, committedQuery, setCommittedQuery, kind, setKind, searchTick, bumpSearchTick, links, planInfo }) {
      const searchId = useId()
      const activeTenantId = selectedTenantId || (memberships[0] && memberships[0].tenantId) || null
      const orgMembership = memberships.find(function (m) { return m.tenantId === activeTenantId }) || null
      const orgName = orgMembership ? (orgMembership.tenantName || t('hub.orgName')) : null
      const isOrg = visibility === 'org'
      const blockedOrg = isOrg && !activeTenantId
      const searchRes = useResource(function () {
        if (blockedOrg) return Promise.resolve({ items: [] })
        const body = { query: committedQuery.trim(), kind: kind, visibility: visibility }
        if (isOrg && activeTenantId) body.tenantId = activeTenantId
        return apiRequest('hub/search', 'POST', body)
      }, [committedQuery, kind, visibility, activeTenantId, searchTick])

      const data = searchRes.data
      const items = data && Array.isArray(data.items) ? data.items : []
      const loadingInitial = searchRes.loading && !data
      const searching = searchRes.loading && !!data

      function submitSearch(event) {
        if (event) event.preventDefault()
        setCommittedQuery(queryInput)
        bumpSearchTick()
      }

      function clearFilters() {
        setQueryInput('')
        setCommittedQuery('')
        setKind('all')
        bumpSearchTick()
      }

      const results = []
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i] || {}
        const name = safeText(item.name) || t('hub.untitled')
        const description = safeText(item.description)
        const metaParts = []
        if (item.version) metaParts.push(t('hub.detail.version', { version: safeText(item.version) }))
        if (item.revision) metaParts.push(t('hub.detail.revision', { revision: safeText(item.revision) }))
        if (item.updatedAt) metaParts.push(t('hub.detail.updated', { date: formatDate(item.updatedAt, locale) }))
        results.push(h('li', { key: String(item.id) + ':' + String(item.kind) + ':' + i, className: 'rd-list-row' },
          h('div', { className: 'rd-actions' },
            h('button', {
              type: 'button',
              className: 'rd-item-title',
              'aria-label': t('hub.openDetails', { name: name }),
              onClick: function (event) { onOpenDetail({ kind: item.kind, id: item.id, visibility: item.visibility || visibility, tenantId: item.tenantId || (isOrg ? activeTenantId : null), item: item }, event && event.currentTarget) },
            }, name),
            h('span', { className: 'rd-tag' }, hubKindTag(t, item.kind)),
            item.installed ? h('span', { className: 'rd-tag' }, t('hub.installedBadge')) : null
          ),
          description ? h('p', { className: 'rd-body rd-muted rd-item-desc' }, description) : null,
          metaParts.length ? h('p', { className: 'rd-small' }, metaParts.join(' · ')) : null
        ))
      }

      const visibilityControl = h('div', { className: 'rd-actions' },
        h('span', { className: 'rd-label' }, t('hub.visibilityAria')),
        h('div', { className: 'rd-seg', role: 'group', 'aria-label': t('hub.visibilityAria') },
          h('button', {
            type: 'button',
            'aria-pressed': visibility === 'public' ? 'true' : 'false',
            onClick: function () { setVisibility('public') },
          }, t('hub.public')),
          orgName
            ? h('button', {
                type: 'button',
                'aria-pressed': visibility === 'org' ? 'true' : 'false',
                onClick: function () { setVisibility('org') },
              }, orgName)
            : null
        )
      )

      // A private-hub plan/role refusal is terminal: a generic retry can
      // never succeed. Show a locked explanation with the Console team/trial
      // route instead (DESIGN 6.4) and keep Public selectable above.
      const lockedCode = isOrg && searchRes.error ? searchRes.error.code : null
      const lockedTeam = lockedCode === 'team_plan_required'
      const lockedNoAccess = lockedCode === 'insufficient_role' || lockedCode === 'not_a_member'
      if (lockedTeam || lockedNoAccess) {
        const orgLabel = orgName || t('hub.orgName')
        let lockedCard
        if (lockedNoAccess) {
          lockedCard = h('div', { className: 'rd-card rd-stack' },
            h('p', { className: 'rd-body rd-strong' }, t('hub.org.noAccess', { org: orgLabel }))
          )
        } else {
          const canManage = !planInfo || planInfo.canManage
          const trialEligible = !!(planInfo && planInfo.trialEligible)
          const trial = planInfo && planInfo.trial ? planInfo.trial : null
          const trialUrl = trialEligible
            ? (safeUrl(trial && trial.subscribeUrl) || buildTrialUrl(links, (trial && trial.tenantId) || activeTenantId || selectedTenantId))
            : null
          const teamUrl = safeUrl(links && links.team) || safeUrl(links && links.billing)
          lockedCard = h('div', { className: 'rd-card rd-stack' },
            h('p', { className: 'rd-body rd-strong' }, t('hub.org.teamPlanTitle', { org: orgLabel })),
            h('p', { className: 'rd-body' }, t('hub.org.teamPlanBody')),
            canManage && trialUrl ? h('p', null, h(ExternalLink, { t: t, href: trialUrl }, t('account.plan.startTrial'))) : null,
            teamUrl ? h('p', null, h(ExternalLink, { t: t, href: teamUrl }, t('hub.org.viewTeamPlan'))) : null,
            !canManage ? h('p', { className: 'rd-small' }, t('hub.org.askAdmin')) : null,
            canManage && !trialUrl && teamUrl ? null : null
          )
        }
        return h('div', { className: 'rd-panel' }, visibilityControl, lockedCard)
      }

      return h('div', { className: 'rd-panel' },
        visibilityControl,
        !orgName ? h('p', { className: 'rd-small' }, t('hub.org.noOrg')) : null,
        blockedOrg
          ? h('div', { className: 'rd-card' },
              h(Notice, { t: t, tone: 'info' }, h('span', { className: 'rd-body' }, t('hub.org.noOrg')))
            )
          : h(React.Fragment, null,
              h('form', { className: 'rd-field', onSubmit: submitSearch },
                h('label', { className: 'rd-label', htmlFor: searchId }, t('hub.searchLabel')),
                h('div', { className: 'rd-actions' },
                  h('input', {
                    id: searchId,
                    type: 'search',
                    className: 'rd-input',
                    style: { flex: '1 1 200px', minWidth: 0 },
                    value: queryInput,
                    placeholder: t('hub.searchPlaceholder'),
                    onChange: function (event) { setQueryInput(event.target.value) },
                  }),
                  h('button', { type: 'submit', className: 'rd-btn' }, t('hub.searchButton'))
                )
              ),
              h('div', { className: 'rd-seg', role: 'group', 'aria-label': t('hub.kindFilterAria') },
                ['all', 'agent', 'skill', 'team'].map(function (value) {
                  return h('button', {
                    key: value,
                    type: 'button',
                    'aria-pressed': kind === value ? 'true' : 'false',
                    onClick: function () { setKind(value) },
                  }, t('hub.kind.' + value))
                })
              ),
              searching ? h('p', { className: 'rd-small', role: 'status' }, t('hub.searching')) : null,
              loadingInitial
                ? h('div', { className: 'rd-stack', 'aria-busy': 'true' },
                    h('span', { className: 'rd-sr', role: 'status' }, t('hub.loading')),
                    h(SkeletonLine, { width: '65%' }), h(SkeletonLine, { width: '95%' }),
                    h(SkeletonLine, { width: '60%' }), h(SkeletonLine, { width: '90%' }), h(SkeletonLine, { width: '50%' })
                  )
                : null,
              searchRes.error
                ? h(Notice, { t: t, tone: 'error', role: 'alert' },
                    h('span', { className: 'rd-body' }, t('hub.searchFailed')),
                    h('span', { className: 'rd-small' }, hubErrorText(searchRes.error, t, 'hub.loadFailed')),
                    h('div', { className: 'rd-actions' },
                      h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: function () { searchRes.reload() } }, t('common.tryAgain'))
                    )
                  )
                : null,
              !loadingInitial && data && !searchRes.error && items.length === 0
                ? h('div', { className: 'rd-card rd-stack' },
                    h('p', { className: 'rd-body rd-strong' }, t('hub.empty')),
                    h('p', { className: 'rd-small' }, t('hub.emptyHint')),
                    h('div', { className: 'rd-actions' },
                      h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: clearFilters }, t('hub.clearFilters'))
                    )
                  )
                : null,
              data && typeof data.total === 'number'
                ? h('p', { className: 'rd-small' }, plural(t, 'hub.results', data.total))
                : null,
              results.length > 0
                ? h('ul', { className: 'rd-list' }, results)
                : null,
              data && items.length > 0 ? h('p', { className: 'rd-small' }, t('hub.installSkillOnly')) : null
            )
      )
    }

    function HubInstalledView({ t, state, refreshState, announce, locale, onOpenDetail, onBrowse }) {
      const hub = state.hub || {}
      const links = Array.isArray(hub.links) ? hub.links : []
      const [busy, setBusy] = useState(null)
      const [error, setError] = useState(null)
      const [toggleBusy, setToggleBusy] = useState(null)
      const [removeTarget, setRemoveTarget] = useState(null)
      const [removeBusy, setRemoveBusy] = useState(false)
      const [removeError, setRemoveError] = useState(null)
      const mountedRef = useRef(true)
      useEffect(function () { mountedRef.current = true; return function () { mountedRef.current = false } }, [])

      async function runSync(linkId) {
        if (busy) return
        setBusy(linkId || 'all')
        setError(null)
        try {
          const value = await apiRequest('hub/sync', 'POST', linkId ? { linkId: linkId } : {})
          await refreshState()
          if (value && typeof value.checked === 'number' && typeof value.updated === 'number') {
            announce(t('hub.installedView.syncDone', { checked: value.checked, updated: value.updated }))
          }
        } catch (err) {
          if (mountedRef.current) setError(hubErrorText(err, t, linkId ? 'hub.installedView.linkFailed' : 'hub.installedView.syncFailed'))
        } finally {
          if (mountedRef.current) setBusy(null)
        }
      }

      async function toggleAuto(link, next) {
        if (toggleBusy || busy) return
        setToggleBusy(link.id)
        setError(null)
        try {
          await apiRequest('hub/link', 'POST', { linkId: link.id, subscribe: !!next })
          await refreshState()
          announce(t('hub.installedView.autoSaved'))
        } catch (err) {
          if (mountedRef.current) setError(hubErrorText(err, t, 'hub.installedView.syncFailed'))
        } finally {
          if (mountedRef.current) setToggleBusy(null)
        }
      }

      async function confirmRemove() {
        if (!removeTarget || removeBusy) return
        setRemoveBusy(true)
        setRemoveError(null)
        const title = safeText(removeTarget.title) || safeText(removeTarget.installedName) || t('hub.untitled')
        try {
          await apiRequest('hub/uninstall', 'POST', { linkId: removeTarget.id })
          setRemoveTarget(null)
          await refreshState()
          announce(t('hub.installedView.removed', { name: title }))
        } catch (err) {
          if (mountedRef.current) setRemoveError(hubErrorText(err, t, 'hub.installedView.syncFailed'))
        } finally {
          if (mountedRef.current) setRemoveBusy(false)
        }
      }

      const lastChecked = hub.lastCheckedAt
        ? t('hub.installedView.lastChecked', { time: formatDateTime(hub.lastCheckedAt, locale) })
        : t('hub.installedView.neverChecked')

      const rows = []
      for (let i = 0; i < links.length; i += 1) {
        const link = links[i] || {}
        const name = safeText(link.title) || safeText(link.installedName) || t('hub.untitled')
        const stateKind = hubLinkStateKind(link)
        const stateText = hubStateKindLabel(t, stateKind)
        const stateLongText = hubStateLongText(t, stateKind)
        const metaParts = []
        if (link.revision) metaParts.push(t('hub.installedView.revision', { revision: safeText(link.revision) }))
        if (link.lastCheckedAt) metaParts.push(t('hub.installedView.linkChecked', { time: formatDateTime(link.lastCheckedAt, locale) }))
        const toggleDisabled = !!busy || toggleBusy === link.id
        rows.push(h('li', { key: link.id || i, className: 'rd-list-row' },
          h('div', { className: 'rd-actions' },
            h('button', {
              type: 'button',
              className: 'rd-item-title',
              'aria-label': t('hub.openDetails', { name: name }),
              onClick: function (event) {
                onOpenDetail({ kind: link.kind, id: link.hubId, visibility: link.visibility || 'public', tenantId: link.tenantId || null, item: { name: name } }, event && event.currentTarget)
              },
            }, name),
            link.kind ? h('span', { className: 'rd-tag' }, hubKindTag(t, link.kind)) : null,
            h('span', { className: 'rd-tag' }, stateText)
          ),
          metaParts.length ? h('p', { className: 'rd-small' }, metaParts.join(' · ')) : null,
          stateLongText ? h('p', { className: 'rd-small' }, stateLongText) : null,
          link.lastError ? h('p', { className: 'rd-small' }, safeText(link.lastError)) : null,
          h('div', { className: 'rd-actions' },
            stateKind === 'update'
              ? h('button', { type: 'button', className: 'rd-btn rd-btn-sm', disabled: !!busy, onClick: function () { runSync(link.id) } }, t('hub.installedView.update'))
              : null,
            link.subscribe !== true && stateKind !== 'update'
              ? h('button', { type: 'button', className: 'rd-btn rd-btn-sm', disabled: !!busy || !!hub.syncing, onClick: function () { runSync(link.id) } }, t('hub.installedView.checkAll'))
              : null,
            h('div', { className: 'rd-actions', style: { flexWrap: 'wrap' } },
              h(Switch, {
                t: t,
                checked: link.subscribe === true,
                onChange: function (next) { toggleAuto(link, next) },
                label: t('hub.installedView.autoUpdate'),
                disabled: toggleDisabled,
              }),
              h('span', { className: 'rd-body' }, t('hub.installedView.autoUpdate'))
            ),
            h('button', {
              type: 'button',
              className: 'rd-linkbtn rd-linkbtn-danger',
              disabled: !!busy || removeBusy,
              onClick: function () { if (!removeBusy) { setRemoveError(null); setRemoveTarget(link) } },
            }, t('hub.installedView.remove'))
          )
        ))
      }

      return h('div', { className: 'rd-panel' },
        h('div', { className: 'rd-row' },
          h('p', { className: 'rd-small' }, lastChecked),
          h('button', {
            type: 'button',
            className: 'rd-btn rd-btn-sm',
            disabled: !!busy || !!hub.syncing,
            onClick: function () { runSync(null) },
          }, busy === 'all' || hub.syncing ? t('hub.installedView.checking') : t('hub.installedView.checkAll'))
        ),
        error ? h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, error)) : null,
        links.length === 0
          ? h('div', { className: 'rd-card rd-stack' },
              h('p', { className: 'rd-body rd-strong' }, t('hub.installedView.empty')),
              h('p', { className: 'rd-small' }, t('hub.installedView.emptyHint')),
              h('div', { className: 'rd-actions' },
                h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: onBrowse }, t('hub.browseButton'))
              )
            )
          : h('ul', { className: 'rd-list' }, rows),
        h('p', { className: 'rd-small' }, t('hub.installedView.autoUpdateHelp')),
        removeTarget
          ? h(ConfirmDialog, {
              t: t,
              title: t('hub.installedView.removeTitle', { name: safeText(removeTarget.title) || safeText(removeTarget.installedName) || t('hub.untitled') }),
              description: t('hub.installedView.removeBody'),
              confirmLabel: t('hub.installedView.removeConfirm'),
              danger: true,
              busy: removeBusy,
              error: removeError,
              onCancel: function () { if (!removeBusy) { setRemoveError(null); setRemoveTarget(null) } },
              onConfirm: confirmRemove,
            })
          : null
      )
    }

    function HubDetailView({ t, request, state, refreshState, announce, locale, onBack }) {
      const [installBusy, setInstallBusy] = useState(false)
      const [installError, setInstallError] = useState(null)
      const headingRef = useRef(null)
      const mountedRef = useRef(true)
      useEffect(function () { mountedRef.current = true; return function () { mountedRef.current = false } }, [])

      const detailRes = useResource(function () {
        const body = { kind: request.kind, id: request.id, visibility: request.visibility || 'public' }
        if ((request.visibility || 'public') === 'org' && request.tenantId) body.tenantId = request.tenantId
        return apiRequest('hub/detail', 'POST', body)
      }, [request.kind, request.id, request.visibility, request.tenantId])

      const detail = detailRes.data
      const name = safeText(detail && detail.name) || safeText(request.item && request.item.name) || t('hub.untitled')
      const detailStateKey = detail ? ('loaded:' + String(detail.id)) : (detailRes.loading ? 'loading' : 'error')
      useEffect(function () {
        if (headingRef.current && typeof headingRef.current.focus === 'function') {
          try { headingRef.current.focus() } catch (cause) {}
        }
      }, [detailStateKey])
      const installedLink = (function () {
        const links = state.hub && Array.isArray(state.hub.links) ? state.hub.links : []
        for (let i = 0; i < links.length; i += 1) {
          const link = links[i]
          if (!link) continue
          if (String(link.kind) === String(detail && detail.kind ? detail.kind : request.kind) && String(link.hubId) === String(detail && detail.id ? detail.id : request.id)) return link
        }
        return null
      })()

      async function install() {
        if (installBusy || !detail) return
        setInstallBusy(true)
        setInstallError(null)
        try {
          const body = {
            kind: 'skill',
            id: detail.id || request.id,
            visibility: detail.visibility || request.visibility || 'public',
            subscribe: true,
          }
          if ((detail.visibility || request.visibility) === 'org') body.tenantId = detail.tenantId || request.tenantId || null
          if (body.tenantId === null) delete body.tenantId
          await apiRequest('hub/install', 'POST', body)
          await refreshState()
          announce(t('hub.installSuccess', { name: name }))
        } catch (err) {
          if (mountedRef.current) setInstallError(hubErrorText(err, t, 'hub.installFailed'))
        } finally {
          if (mountedRef.current) setInstallBusy(false)
        }
      }

      const backButton = h('div', null,
        h('button', { type: 'button', className: 'rd-linkbtn', onClick: onBack }, '← ' + t('hub.detail.back'))
      )

      if (!detail) {
        if (detailRes.loading) {
          return h('div', { className: 'rd-panel' },
            backButton,
            h('div', { className: 'rd-card rd-stack', 'aria-busy': 'true' },
              h('h3', { className: 'rd-card-title', tabIndex: -1, ref: headingRef }, name),
              h('span', { className: 'rd-sr', role: 'status' }, t('hub.detail.loading')),
              h(SkeletonLine, { width: '55%' }), h(SkeletonLine, { width: '90%' }), h(SkeletonLine, { width: '80%' })
            )
          )
        }
        const removed = detailRes.error && (detailRes.error.code === 'not_found' || detailRes.error.code === 'removed')
        return h('div', { className: 'rd-panel' },
          backButton,
          h('div', { className: 'rd-card rd-stack' },
            h('h3', { className: 'rd-card-title', tabIndex: -1, ref: headingRef }, name),
            removed
              ? h('p', { className: 'rd-body' }, t('hub.detail.removed'))
              : h(Notice, { t: t, tone: 'error', role: 'alert' },
                  h('span', { className: 'rd-body' }, t('hub.detail.failed')),
                  h('span', { className: 'rd-small' }, hubErrorText(detailRes.error, t, 'hub.loadFailed'))
                ),
            h('div', { className: 'rd-actions' },
              !removed ? h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: function () { detailRes.reload() } }, t('common.tryAgain')) : null
            )
          )
        )
      }

      const kind = detail.kind || request.kind
      const isBundle = !!detail.bundle || kind === 'bundle'
      const isSkill = kind === 'skill'
      const authors = authorsText(detail.authors)
      const visibilityValue = detail.visibility || request.visibility || 'public'
      const visibilityLabel = visibilityValue === 'public' ? t('hub.detail.visibility.public') : t('hub.detail.visibility.org')
      const metaParts = []
      metaParts.push(visibilityLabel)
      if (authors) metaParts.push(t('hub.detail.by', { authors: authors }))
      if (detail.updatedAt) metaParts.push(t('hub.detail.updated', { date: formatDate(detail.updatedAt, locale) }))
      if (detail.version) metaParts.push(t('hub.detail.version', { version: safeText(detail.version) }))
      if (detail.revision) metaParts.push(t('hub.detail.revision', { revision: safeText(detail.revision) }))
      const description = safeText(detail.description)
      const files = Array.isArray(detail.files) ? detail.files : []

      return h('div', { className: 'rd-panel' },
        backButton,
        h('div', { className: 'rd-card rd-stack' },
          h('div', { className: 'rd-actions' },
            h('h3', { className: 'rd-card-title', tabIndex: -1, ref: headingRef }, name),
            h('span', { className: 'rd-tag' }, hubKindTag(t, kind)),
            installedLink ? h('span', { className: 'rd-tag' }, t('hub.installedBadge')) : null
          ),
          h('p', { className: 'rd-small' }, metaParts.join(' · ')),
          description ? h('p', { className: 'rd-body' }, description) : h('p', { className: 'rd-small' }, t('hub.detail.noDescription')),
          h(Notice, { t: t, tone: 'warn' }, h('span', { className: 'rd-body' }, t(isSkill ? 'hub.cautionSkill' : 'hub.caution')))
        ),
        h('section', { className: 'rd-group' },
          h('h4', { className: 'rd-group-title' }, t('hub.detail.files', { n: files.length })),
          files.length === 0
            ? h('p', { className: 'rd-small' }, t('hub.detail.noFiles'))
            : h('ul', { className: 'rd-list' },
                files.map(function (file, index) {
                  const f = file && typeof file === 'object' ? file : {}
                  return h(HubFileRow, {
                    key: index,
                    t: t,
                    path: safeText(f.path) || t('hub.detail.untitledFile'),
                    content: safeText(typeof f.content === 'string' ? f.content : ''),
                  })
                })
              )
        ),
        isBundle
          ? h(Notice, { t: t, tone: 'warn' }, h('span', { className: 'rd-body' }, t('hub.bundleUnsupported')))
          : !isSkill
            ? h(Notice, { t: t, tone: 'info' },
                h('span', { className: 'rd-body' }, t('hub.installUnavailable')),
                h('span', { className: 'rd-small' }, t('hub.installSkillOnly'))
              )
            : installedLink
              ? h('div', { className: 'rd-card rd-stack' },
                  h('p', { className: 'rd-body' }, t('hub.detail.installedNote')),
                  h('p', { className: 'rd-small' }, t('hub.installedView.autoUpdateHelp'))
                )
              : h('div', { className: 'rd-card rd-stack' },
                  h('p', { className: 'rd-small' }, t('hub.detail.installHint')),
                  installError ? h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, installError)) : null,
                  h('div', { className: 'rd-actions' },
                    h('button', {
                      type: 'button',
                      className: 'rd-btn rd-btn-primary',
                      disabled: installBusy,
                      'aria-busy': installBusy ? 'true' : undefined,
                      onClick: install,
                    }, installBusy ? t('hub.installing') : t('hub.install'))
                  )
                )
      )
    }

    function AgentHubTab({ t, state, refreshState, announce, locale, memberships, selectedTenantId, links, planInfo }) {
      const [mode, setMode] = useState('browse')
      const [visibility, setVisibility] = useState('public')
      const [detail, setDetail] = useState(null)
      const [queryInput, setQueryInput] = useState('')
      const [committedQuery, setCommittedQuery] = useState('')
      const [kind, setKind] = useState('all')
      const [searchTick, setSearchTick] = useState(0)
      const detailTriggerRef = useRef(null)

      const hub = state.hub
      const hubUnavailable = !hub || hub.available === false

      function openDetail(request, trigger) {
        detailTriggerRef.current = trigger || null
        setDetail(request)
      }

      function closeDetail() {
        const trigger = detailTriggerRef.current
        detailTriggerRef.current = null
        setDetail(null)
        // The browse/installed panel stays mounted (display:none) while the
        // detail is open, so after Back the invoking title button is still in
        // the document. Focus it once the panel is visible again.
        if (trigger && typeof trigger.focus === 'function') {
          setTimeout(function () {
            if (typeof document !== 'undefined' && document.contains(trigger)) {
              try { trigger.focus() } catch (cause) {}
            }
          }, 0)
        }
      }

      if (hubUnavailable) {
        return h('div', { className: 'rd-panel' },
          h(Notice, { t: t, tone: 'warn' }, h('span', { className: 'rd-body' }, t('hub.availableFalse')))
        )
      }

      const listPanel = h('div', { className: 'rd-panel', style: detail ? { display: 'none' } : undefined },
        h('div', { className: 'rd-seg', role: 'group', 'aria-label': t('hub.modeAria') },
          h('button', { type: 'button', 'aria-pressed': mode === 'browse' ? 'true' : 'false', onClick: function () { setMode('browse') } }, t('hub.browse')),
          h('button', { type: 'button', 'aria-pressed': mode === 'installed' ? 'true' : 'false', onClick: function () { setMode('installed') } }, t('hub.installed'))
        ),
        mode === 'browse'
          ? h(HubBrowseView, {
              t: t,
              visibility: visibility,
              setVisibility: setVisibility,
              memberships: memberships,
              selectedTenantId: selectedTenantId,
              locale: locale,
              onOpenDetail: openDetail,
              queryInput: queryInput,
              setQueryInput: setQueryInput,
              committedQuery: committedQuery,
              setCommittedQuery: setCommittedQuery,
              kind: kind,
              setKind: setKind,
              searchTick: searchTick,
              bumpSearchTick: function () { setSearchTick(function (v) { return v + 1 }) },
              links: links,
              planInfo: planInfo,
            })
          : h(HubInstalledView, {
              t: t,
              state: state,
              refreshState: refreshState,
              announce: announce,
              locale: locale,
              onOpenDetail: openDetail,
              onBrowse: function () { setMode('browse') },
            }),
        h('p', { className: 'rd-small' }, t('hub.mcpNote'))
      )

      return h(React.Fragment, null,
        detail
          ? h('div', { className: 'rd-panel' },
              h(HubDetailView, {
                t: t,
                request: detail,
                state: state,
                refreshState: refreshState,
                announce: announce,
                locale: locale,
                onBack: closeDetail,
              })
            )
          : null,
        listPanel
      )
    }

    // ---------------------------------------------------------------------
    // Tools tab
    // ---------------------------------------------------------------------

    function toolReasonText(t, reason) {
      const raw = String(reason || '').toLowerCase()
      if (raw === 'missing') return t('tools.reason.missing')
      if (raw === 'expired') return t('tools.reason.expired')
      if (raw === 'binding') return t('tools.reason.binding')
      if (raw === 'rejected') return t('tools.reason.rejected')
      if (raw === 'scope') return t('tools.reason.scope')
      return raw ? t('tools.reason.generic') : ''
    }

    function ToolsTab({ t, state, refreshState, announce, links }) {
      const tools = state.tools || {}
      const saved = orderedTools(Array.isArray(tools.enabledTools) ? tools.enabledTools : [])
      const savedKey = saved.join(',')
      const [selected, setSelected] = useState(saved)
      const prevSavedRef = useRef(savedKey)
      const [phase, setPhase] = useState('idle')
      const [error, setError] = useState(null)
      const [confirmDisconnect, setConfirmDisconnect] = useState(false)
      const [disconnectBusy, setDisconnectBusy] = useState(false)
      const [disconnectError, setDisconnectError] = useState(null)
      const [previousStatus, setPreviousStatus] = useState(tools.status || 'not-registered')
      const mountedRef = useRef(true)
      const checkboxPrefix = useId()

      useEffect(function () {
        mountedRef.current = true
        return function () { mountedRef.current = false }
      }, [])
      useEffect(function () {
        if (prevSavedRef.current !== savedKey) {
          prevSavedRef.current = savedKey
          setSelected(saved)
        }
      }, [savedKey])

      const status = tools.status || 'not-registered'
      useEffect(function () {
        if (previousStatus !== status) {
          if (status === 'connected') announce(t('tools.connected'))
          setPreviousStatus(status)
        }
      }, [status])

      const auth = tools.authorization && typeof tools.authorization === 'object' ? tools.authorization : null
      const pendingAuth = !!(auth && !isTerminalAuthPhase(auth.phase))
      const connected = status === 'connected'
      const unavailable = tools.available === false
      const dirty = !sameToolSet(selected, saved)
      const scopes = scopesForTools(selected)
      const busy = phase !== 'idle'

      function toggleTool(id, checked) {
        setError(null)
        setSelected(function (previous) {
          const set = new Set(previous)
          if (checked) set.add(id)
          else set.delete(id)
          return orderedTools(Array.from(set))
        })
      }

      async function configure() {
        if (busy) return
        setPhase('saving')
        setError(null)
        try {
          await apiRequest('tools/configure', 'POST', { enabledTools: selected })
          await refreshState()
        } catch (err) {
          if (mountedRef.current) setError(err)
        } finally {
          if (mountedRef.current) setPhase('idle')
        }
      }

      async function startAuthorization() {
        if (busy) return
        // Reserve a tab synchronously in the click turn (web shells only).
        // DSH Desktop denies window.open and uses the Host's default-browser opener.
        const popup = isDesktopShell() ? null : openBrowserPopup()
        setPhase('starting')
        setError(null)
        try {
          const value = await apiRequest('tools/start', 'POST', { openExternal: isDesktopShell() })
          if (value && typeof value.authorizationUrl === 'string' && value.authorizationUrl) {
            // DSH Desktop denies window.open outside the click turn; the Host
            // already opened the default browser there. Other shells use the
            // tab reserved synchronously above.
            if (value.browserOpened !== true) openBrowserUrl(value.authorizationUrl, popup)
            else discardBrowserPopup(popup)
          } else {
            discardBrowserPopup(popup)
          }
          await refreshState()
        } catch (err) {
          discardBrowserPopup(popup)
          if (mountedRef.current) setError(err)
        } finally {
          if (mountedRef.current) setPhase('idle')
        }
      }

      async function cancelAuthorization() {
        if (busy) return
        setPhase('cancelling')
        setError(null)
        try {
          const body = {}
          if (auth && auth.id) body.attemptId = auth.id
          await apiRequest('tools/cancel', 'POST', body)
          await refreshState()
          announce(t('tools.cancelled'))
        } catch (err) {
          if (mountedRef.current) setError(err)
        } finally {
          if (mountedRef.current) setPhase('idle')
        }
      }

      async function disconnect() {
        if (disconnectBusy) return
        setDisconnectBusy(true)
        setDisconnectError(null)
        try {
          await apiRequest('tools/disconnect', 'POST', {})
          setConfirmDisconnect(false)
          await refreshState()
          announce(t('tools.disconnected'))
        } catch (err) {
          if (mountedRef.current) setDisconnectError(errorText(err, t, 'tools.disconnectFailed'))
        } finally {
          if (mountedRef.current) setDisconnectBusy(false)
        }
      }

      if (unavailable) {
        return h('div', { className: 'rd-panel' },
          h('p', { className: 'rd-body rd-muted' }, t('tools.lead')),
          h(Notice, { t: t, tone: 'warn' }, h('span', { className: 'rd-body' }, t('tools.unavailable')))
        )
      }

      // Derive the connection status card from the actual mcp-manager view.
      const toolCount = typeof tools.toolCount === 'number' ? tools.toolCount : null
      let statusMeta
      if (pendingAuth) {
        statusMeta = { dot: 'rd-dot-warn', title: t('tools.status.waiting'), body: t('tools.status.waitingBody') }
      } else if (status === 'connected') {
        statusMeta = {
          dot: 'rd-dot-on',
          title: t('tools.status.connected'),
          body: toolCount !== null ? plural(t, 'tools.status.connectedCount', toolCount) : t('tools.status.connectedBody'),
        }
      } else if (status === 'waiting-authorization') {
        statusMeta = { dot: 'rd-dot-warn', title: t('tools.status.needsAuth'), body: t('tools.status.needsAuthBody') }
      } else if (status === 'connecting') {
        statusMeta = { dot: 'rd-dot-warn', title: t('tools.status.connecting'), body: t('tools.status.connectingBody') }
      } else if (status === 'reconnecting') {
        statusMeta = { dot: 'rd-dot-warn', title: t('tools.status.reconnecting'), body: t('tools.status.reconnectingBody') }
      } else if (status === 'failed') {
        statusMeta = { dot: 'rd-dot-error', title: t('tools.status.failed'), body: t('tools.status.failedBody') }
      } else if (status === 'disabled') {
        statusMeta = { dot: 'rd-dot', title: t('tools.status.disabled'), body: t('tools.status.disabledBody') }
      } else {
        statusMeta = {
          dot: 'rd-dot',
          title: t('tools.status.notConnected'),
          body: saved.length === 0 ? t('tools.status.noTools') : t('tools.status.notConnectedBody'),
        }
      }

      const reasonText = tools.reason ? toolReasonText(t, tools.reason) : ''
      const toolRows = TOOL_DEFS.map(function (def) {
        const descId = checkboxPrefix + '-' + def.id + '-desc'
        return h('li', { key: def.id },
          h('label', { className: 'rd-check' },
            h('input', {
              type: 'checkbox',
              checked: selected.indexOf(def.id) >= 0,
              disabled: !!busy || pendingAuth,
              'aria-describedby': descId,
              onChange: function (event) { toggleTool(def.id, event.target.checked) },
            }),
            h('span', { className: 'rd-check-text' },
              h('span', { className: 'rd-check-head' },
                h('span', { className: 'rd-check-name' }, t(def.name)),
                def.team ? h('span', { className: 'rd-tag' }, t('tools.teamPlan')) : null
              ),
              h('span', { className: 'rd-body rd-muted', id: descId }, t(def.desc))
            )
          )
        )
      })

      const scopeSummary = selected.length > 0 ? plural(t, 'tools.permissionsCount', selected.length) : t('tools.permissions.summary')
      const scopeDetails = h(Disclosure, { summary: scopeSummary },
        scopes.length === 0
          ? h('p', { className: 'rd-body' }, t('tools.permissions.none'))
          : h(React.Fragment, null,
              h('p', { className: 'rd-body' }, t('tools.permissions.base')),
              h('ul', { className: 'rd-scope-list' },
                scopes.map(function (scope) {
                  return h('li', { key: scope, className: 'rd-scope' },
                    h('code', { className: 'rd-code' }, scope),
                    h('span', { className: 'rd-body' }, t(SCOPE_GLOSS_KEY[scope] || 'tools.scope.unknown'))
                  )
                })
              ),
              dirty ? h('p', { className: 'rd-small' }, t('tools.permissions.next')) : null
            )
      )

      // A selection is a draft until /tools/configure persists it. Configure
      // never starts MCP authorization: the state becomes
      // waiting-authorization and the user explicitly presses the Authorize
      // button, which calls /tools/start and opens the returned URL.
      const buttonLabel = phase === 'saving'
        ? t('tools.saving')
        : phase === 'starting'
          ? t('tools.openingBrowser')
          : phase === 'cancelling'
            ? t('tools.cancelling')
            : null

      let primary = null
      let secondary = null
      if (pendingAuth) {
        if (auth && auth.authorizationUrl && safeUrl(auth.authorizationUrl)) {
          secondary = h(ExternalLink, {
            t: t,
            href: auth.authorizationUrl,
            hiddenLabel: t('a11y.opensInNewTab'),
          }, t('tools.openAuthAgain'))
        }
        primary = h('button', {
          type: 'button', className: 'rd-btn', disabled: !!busy,
          onClick: cancelAuthorization,
        }, phase === 'cancelling' ? t('common.working') : t('tools.cancel'))
      } else if (selected.length === 0) {
        if (saved.length > 0) {
          primary = h('button', { type: 'button', className: 'rd-btn rd-btn-primary', disabled: !!busy, onClick: configure }, buttonLabel || t('tools.save'))
        } else {
          primary = h('button', { type: 'button', className: 'rd-btn rd-btn-primary', disabled: true }, t('tools.chooseTool'))
        }
      } else if (dirty) {
        primary = h('button', { type: 'button', className: 'rd-btn rd-btn-primary', disabled: !!busy, onClick: configure }, buttonLabel || t('tools.save'))
      } else if (status === 'waiting-authorization' || status === 'failed' || status === 'reconnecting' || status === 'connecting') {
        if (status === 'failed' || status === 'reconnecting' || status === 'connecting') {
          secondary = h('button', { type: 'button', className: 'rd-btn rd-btn-sm', disabled: !!busy, onClick: configure }, t('tools.save'))
        }
        primary = h('button', { type: 'button', className: 'rd-btn rd-btn-primary', disabled: !!busy, onClick: startAuthorization }, buttonLabel || t('tools.authorize'))
      } else if (connected) {
        secondary = h('button', { type: 'button', className: 'rd-btn rd-btn-sm', disabled: !!busy, onClick: startAuthorization }, buttonLabel || t('tools.reauthorise'))
      } else if (tools.registered === true) {
        primary = h('button', { type: 'button', className: 'rd-btn rd-btn-primary', disabled: !!busy, onClick: startAuthorization }, buttonLabel || t('tools.authorize'))
      } else {
        primary = h('button', { type: 'button', className: 'rd-btn rd-btn-primary', disabled: !!busy, onClick: configure }, buttonLabel || t('tools.save'))
      }

      const mcpUrl = safeUrl(links && links.mcp)

      return h('div', { className: 'rd-panel' },
        h('p', { className: 'rd-body rd-muted' }, t('tools.lead')),
        error ? h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, errorText(error, t, 'tools.saveFailed'))) : null,
        h('div', { className: 'rd-card rd-stack' },
          h('div', { className: 'rd-stack', style: { gap: '2px' } },
            h('div', { className: 'rd-statusline' },
              h('span', { className: 'rd-dot ' + statusMeta.dot, 'aria-hidden': 'true' }),
              h('span', { className: 'rd-card-title', role: 'status' }, statusMeta.title)
            ),
            h('p', { className: 'rd-body' }, statusMeta.body),
            saved.length === 0 && status !== 'connected' ? h('p', { className: 'rd-small' }, t('tools.status.noToolsBody')) : null,
            reasonText ? h('p', { className: 'rd-small' }, reasonText) : null,
            tools.lastError ? h('p', { className: 'rd-small' }, safeText(tools.lastError)) : null
          ),
          dirty
            ? h(Notice, { t: t, tone: 'warn' },
                h('span', { className: 'rd-body' }, t('tools.selectionChanged')),
                h('span', { className: 'rd-small' }, t('tools.selectionChangedBody'))
              )
            : null,
          h('ul', { className: 'rd-list' }, toolRows),
          scopeDetails,
          h('div', { className: 'rd-actions' },
            primary,
            secondary,
            (connected || tools.registered === true) && !pendingAuth
              ? h('button', {
                  type: 'button', className: 'rd-linkbtn rd-linkbtn-danger', disabled: !!busy,
                  onClick: function () { setDisconnectError(null); setConfirmDisconnect(true) },
                }, t('tools.disconnect'))
              : null
          ),
          primary && (status === 'waiting-authorization' || status === 'failed' || status === 'reconnecting' || status === 'connecting' || (connected && !dirty))
            ? h('p', { className: 'rd-small' }, t('tools.browserHelper'))
            : null,
          dirty ? h('p', { className: 'rd-small' }, t('tools.applyAfter')) : null,
          h('p', { className: 'rd-small' }, t('tools.separateGrants')),
          h('p', { className: 'rd-small' }, t('tools.policy')),
          mcpUrl ? h('div', { className: 'rd-actions' }, h(ExternalLink, { t: t, href: mcpUrl }, t('tools.consoleMcp'))) : null
        ),
        confirmDisconnect
          ? h(ConfirmDialog, {
              t: t,
              title: t('tools.disconnectTitle'),
              description: t('tools.disconnectBody'),
              confirmLabel: t('tools.disconnectConfirm'),
              danger: true,
              busy: disconnectBusy,
              error: disconnectError,
              onCancel: function () { if (!disconnectBusy) { setDisconnectError(null); setConfirmDisconnect(false) } },
              onConfirm: disconnect,
            })
          : null
      )
    }

    // ---------------------------------------------------------------------
    // Account tab
    // ---------------------------------------------------------------------

    // --------------------------------------------------------------------- Radient Guard

    function guardScopeText(t, scope, org) {
      switch (scope) {
        case 'decisions': return t('guard.scope.decisions')
        case 'task_time': return t('guard.scope.taskTime')
        case 'review_cycles': return t('guard.scope.reviewCycles')
        case 'reports': return t('guard.scope.reports', { org: org || '' })
        case 'trace_detail': return t('guard.scope.traceDetail')
        case 'admin_share': return t('guard.scope.adminShare')
        default: return String(scope)
      }
    }

    function guardScopeShort(t, scope) {
      switch (scope) {
        case 'decisions': return t('guard.scopeShort.decisions')
        case 'task_time': return t('guard.scopeShort.taskTime')
        case 'review_cycles': return t('guard.scopeShort.reviewCycles')
        case 'reports': return t('guard.scopeShort.reports')
        case 'trace_detail': return t('guard.scopeShort.traceDetail')
        case 'admin_share': return t('guard.scopeShort.adminShare')
        default: return String(scope)
      }
    }

    function guardReasonText(t, prompt) {
      const org = safeText(prompt.orgDisplayName) || t('guard.unknownOrg')
      switch (prompt.reason) {
        case 'new_org': return t('guard.reason.newOrg', { org: org })
        case 'widened': {
          const added = (Array.isArray(prompt.addedScopes) ? prompt.addedScopes : [])
            .map(function (scope) { return guardScopeShort(t, scope) }).join(', ')
          return t('guard.reason.widened', { org: org, scopes: added || t('guard.scope.new') })
        }
        case 'reactivated': return t('guard.reason.reactivated', { org: org })
        case 'plan_gap': return t('guard.reason.planGap', { org: org })
        case 'new_device': return t('guard.reason.newDevice', { org: org })
        case 'rejoined': return t('guard.reason.rejoined', { org: org })
        default: return t('guard.reason.unknown', { org: org })
      }
    }

    function guardScopeRows(t, prompt, org) {
      const added = new Set(Array.isArray(prompt.addedScopes) ? prompt.addedScopes : [])
      return (Array.isArray(prompt.scopes) ? prompt.scopes : []).map(function (scope) {
        return h('li', { key: scope, className: 'rd-scope' },
          h('span', { className: 'rd-body' }, guardScopeText(t, scope, org)),
          added.has(scope) ? h('span', { className: 'rd-tag' }, t('guard.scope.new')) : null
        )
      })
    }

    function GuardTab({ t, state, refreshState, announce, links, selectedTenantId, refreshSignal }) {
      const initialGuard = state && state.guard && state.guard.checked === true ? state.guard : null
      const [data, setData] = useState(initialGuard)
      const [loading, setLoading] = useState(true)
      const [error, setError] = useState(null)
      const [busy, setBusy] = useState(null)
      const [actionError, setActionError] = useState(null)
      const [stopOpen, setStopOpen] = useState(false)
      const [stopError, setStopError] = useState(null)
      const [armed, setArmed] = useState(false)
      const [armTick, setArmTick] = useState(0)
      const [focusTarget, setFocusTarget] = useState(null)
      const promptId = useId()
      const mountedRef = useRef(true)
      const outcomeTitleId = 'rd-guard-outcome-title'

      useEffect(function () {
        mountedRef.current = true
        return function () { mountedRef.current = false }
      }, [])

      const loadGuard = useCallback(function () {
        setLoading(true)
        setError(null)
        setActionError(null)
        // Every status read re-enters the 500 ms safe-choice grace. Drop the
        // old armed state now so a keypress during the in-flight check cannot
        // stand in for a fresh, deliberate choice.
        setArmed(false)
        return apiRequest('guard/status', 'POST', {}).then(function (value) {
          if (!mountedRef.current) return
          setData(value || null)
          setArmTick(function (v) { return v + 1 })
          setLoading(false)
        }, function (err) {
          if (!mountedRef.current) return
          setError(err)
          setLoading(false)
        })
      }, [selectedTenantId])

      useEffect(function () { loadGuard() }, [loadGuard, refreshSignal])

      const prompt = data && data.status === 'consent_required' ? data.prompt : null
      const declined = !!(prompt && data && data.promptDeclined === true)
      const safeId = 'rd-guard-decline-' + String(promptId).replace(/[^a-zA-Z0-9_-]/g, '') + '-' + String(prompt && prompt.collectionRev)

      useEffect(function () {
        if (!prompt || declined || loading) return undefined
        setArmed(false)
        const timer = setTimeout(function () { if (mountedRef.current) setArmed(true) }, 500)
        return function () { clearTimeout(timer) }
      }, [prompt && prompt.renderedTermsDigest, declined, armTick, loading])

      useEffect(function () {
        if (armed && prompt && !declined) focusElementById(safeId)
      }, [armed, prompt && prompt.renderedTermsDigest, declined, safeId])

      useEffect(function () {
        if (!focusTarget) return
        focusElementById(focusTarget)
        setFocusTarget(null)
      }, [focusTarget, data])

      useEffect(function () {
        if (!prompt || declined) return undefined
        function onKeyDown(event) {
          if (event.key !== 'Escape' || !armed || busy) return
          decidePrompt('later')
        }
        document.addEventListener('keydown', onKeyDown)
        return function () { document.removeEventListener('keydown', onKeyDown) }
      }, [prompt && prompt.renderedTermsDigest, declined, armed, busy])

      useEffect(function () {
        if (!data || data.status !== 'sharing') return undefined
        const timer = setInterval(function () {
          if (mountedRef.current && !loading && !busy) loadGuard()
        }, 15000)
        return function () { clearInterval(timer) }
      }, [data && data.status, loadGuard, loading, busy])

      async function acceptPrompt() {
        if (!prompt || busy) return
        setBusy('consent')
        setActionError(null)
        try {
          const next = await apiRequest('guard/consent', 'POST', {
            accept: true,
            tenantId: prompt.tenant,
            renderedTermsDigest: prompt.renderedTermsDigest,
          })
          if (!mountedRef.current) return
          setData(next)
          setFocusTarget(outcomeTitleId)
          announce(t('guard.announce.shared', { org: prompt.orgDisplayName || t('guard.unknownOrg') }))
          if (refreshState) refreshState().catch(function () {})
        } catch (err) {
          if (!mountedRef.current) return
          setActionError(err)
          if (err && (err.code === 'consent_changed' || err.code === 'consent_not_required' || err.code === 'guard_offer_stale')) {
            loadGuard()
          }
        } finally {
          if (mountedRef.current) setBusy(null)
        }
      }

      async function decidePrompt(decision) {
        if (!prompt || busy) return
        setBusy(decision === 'review' ? 'review' : 'prompt')
        setActionError(null)
        try {
          const next = await apiRequest('guard/dismiss', 'POST', {
            tenantId: prompt.tenant,
            renderedTermsDigest: prompt.renderedTermsDigest,
            decision: decision,
          })
          if (!mountedRef.current) return
          setData(next)
          setArmTick(function (v) { return v + 1 })
          setFocusTarget(outcomeTitleId)
          if (refreshState) refreshState().catch(function () {})
        } catch (err) {
          if (!mountedRef.current) return
          setActionError(err)
          if (err && (err.code === 'consent_changed' || err.code === 'consent_not_required' || err.code === 'guard_offer_stale')) {
            loadGuard()
          }
        } finally {
          if (mountedRef.current) setBusy(null)
        }
      }

      async function setShareSessions(nextEnabled) {
        if (busy) return
        setBusy('share')
        setActionError(null)
        try {
          const next = await apiRequest('guard/share', 'POST', { enabled: nextEnabled })
          if (!mountedRef.current) return
          setData(next)
          announce(nextEnabled ? t('guard.announce.sharingOn') : t('guard.announce.sharingOff'))
          if (refreshState) refreshState().catch(function () {})
        } catch (err) {
          if (mountedRef.current) setActionError(err)
        } finally {
          if (mountedRef.current) setBusy(null)
        }
      }

      async function stopSharing() {
        if (busy) return
        setBusy('stop')
        setStopError(null)
        try {
          const next = await apiRequest('guard/revoke', 'POST', { confirm: true })
          if (!mountedRef.current) return
          setData(next)
          setStopOpen(false)
          setActionError(null)
          setFocusTarget(outcomeTitleId)
          announce(t('guard.announce.stopped'))
          if (refreshState) refreshState().catch(function () {})
        } catch (err) {
          if (mountedRef.current) setStopError(errorText(err, t, 'guard.error.stop'))
        } finally {
          if (mountedRef.current) setBusy(null)
        }
      }

      const status = data && typeof data.status === 'string' ? data.status : 'unknown'
      const org = safeText((data && data.orgDisplayName) || (prompt && prompt.orgDisplayName)) || t('guard.unknownOrg')
      const checkButton = h('button', {
        type: 'button', className: 'rd-btn rd-btn-sm', disabled: loading || !!busy,
        onClick: function () { loadGuard() },
      }, loading ? t('guard.loadingAction') : t('guard.refresh'))
      const consoleLink = links && links.guard
        ? h(ExternalLink, { t: t, href: links.guard }, t('guard.openConsole'))
        : null

      let content = null
      if (!data && loading) {
        content = h('div', { className: 'rd-card rd-stack', 'aria-busy': 'true' },
          h('span', { className: 'rd-sr', role: 'status' }, t('guard.loading')),
          h(SkeletonLine, { width: '42%' }), h(SkeletonLine, { width: '88%' }), h(SkeletonLine, { width: '64%' })
        )
      } else if (!data) {
        content = h('div', { className: 'rd-card rd-stack' },
          h('h3', { className: 'rd-card-title', id: outcomeTitleId, tabIndex: -1 }, t('guard.error.loadTitle')),
          h('p', { className: 'rd-body' }, t('guard.error.loadBody')),
          h('div', { className: 'rd-actions' }, checkButton)
        )
      } else if (status === 'consent_required' && prompt) {
        const widened = Array.isArray(prompt.addedScopes) && prompt.addedScopes.length > 0
        const orgLabel = safeText(prompt.orgDisplayName) || t('guard.unknownOrg')
        if (declined) {
          content = h('div', { className: 'rd-card rd-stack' },
            h('h3', { className: 'rd-card-title', id: outcomeTitleId, tabIndex: -1 }, t('guard.prompt.title', { org: orgLabel })),
            h('p', { className: 'rd-body' }, widened ? t('guard.prompt.dismissedWidened') : t('guard.prompt.dismissed')),
            actionError ? h(ErrorNotice, { t: t, error: actionError, fallbackKey: 'guard.error.consent' }) : null,
            h('div', { className: 'rd-actions' },
              h('button', {
                type: 'button', className: 'rd-btn', disabled: !!busy,
                onClick: function () { decidePrompt('review') },
              }, t('guard.prompt.reviewAgain')),
              checkButton
            )
          )
        } else {
          content = h('div', { className: 'rd-card rd-stack' },
            h('h3', { className: 'rd-card-title', id: outcomeTitleId, tabIndex: -1 }, t('guard.prompt.title', { org: orgLabel })),
            h('p', { className: 'rd-body' }, guardReasonText(t, prompt)),
            h('p', { className: 'rd-body' }, t('guard.prompt.wouldSend')),
            h('ul', { className: 'rd-scope-list' }, guardScopeRows(t, prompt, orgLabel)),
            h('p', { className: 'rd-small' }, t('guard.prompt.inProgress')),
            h('p', { className: 'rd-body' }, t('guard.prompt.never')),
            h('p', { className: 'rd-small' }, t('guard.prompt.onlyTrace')),
            h('p', { className: 'rd-small' }, t('guard.prompt.v1')),
            h(Disclosure, { summary: t('guard.prompt.whoSees') },
              h('p', { className: 'rd-body' }, t('guard.prompt.whoSeesBody', { org: orgLabel }))
            ),
            actionError ? h(ErrorNotice, { t: t, error: actionError, fallbackKey: 'guard.error.consent' }) : null,
            h('div', { className: 'rd-actions' },
              h('button', {
                id: safeId, type: 'button', className: 'rd-btn',
                disabled: !armed || !!busy,
                onClick: function () { decidePrompt('decline') },
              }, widened ? t('guard.prompt.keepCurrent') : t('guard.prompt.dontShare')),
              h('button', {
                type: 'button', className: 'rd-btn', disabled: !armed || !!busy,
                onClick: function () { decidePrompt('later') },
              }, t('guard.prompt.decideLater')),
              h('button', {
                type: 'button', className: 'rd-btn rd-btn-primary', disabled: !armed || !!busy,
                onClick: acceptPrompt,
              }, busy === 'consent' ? t('common.working') : widened ? t('guard.prompt.shareNew') : t('guard.prompt.share'))
            ),
            h('div', { className: 'rd-actions' }, checkButton, consoleLink)
          )
        }
      } else if (status === 'sharing') {
        const pendingText = data.pending === 0
          ? t('guard.sharing.pendingNone')
          : plural(t, 'guard.sharing.pending', data.pending)
        const scopeNames = Array.isArray(data.scopes) && data.scopes.length
          ? data.scopes.map(function (scope) { return guardScopeShort(t, scope) }).join(', ')
          : ''
        content = h('div', { className: 'rd-stack-lg' },
          h('div', { className: 'rd-card rd-stack' },
            h('h3', { className: 'rd-card-title', id: outcomeTitleId, tabIndex: -1 },
              data.shareSessions === true && data.traceAllowed === true
                ? t('guard.sharing.titleOn', { org: org })
                : t('guard.sharing.titleOff', { org: org })),
            h('p', { className: 'rd-body' }, t('guard.sharing.sub')),
            h('p', { className: 'rd-small' }, t('guard.sharing.v1')),
            h('p', { className: 'rd-body' }, t('guard.prompt.never')),
            h('div', { className: 'rd-switch-row' },
              h('div', { className: 'rd-row-main' },
                h('span', { className: 'rd-body rd-strong' }, t('guard.sharing.switchLabel')),
                h('span', { className: 'rd-small', id: 'rd-guard-share-help' }, t('guard.sharing.switchDesc'))
              ),
              h(Switch, {
                t: t, checked: data.shareSessions === true,
                onChange: function (next) { setShareSessions(next) },
                label: t('guard.sharing.switchLabel'),
                disabled: !!busy || data.traceAllowed !== true,
                describedBy: 'rd-guard-share-help',
              })
            ),
            data.shareSessions
              ? h('p', { className: 'rd-body' }, t('guard.sharing.on'))
              : h('p', { className: 'rd-body' }, t('guard.sharing.off')),
            h('p', { className: 'rd-small' }, t('guard.sharing.scopeNote')),
            h('p', { className: 'rd-small' }, t('guard.sharing.onlyTrace')),
            data.traceAllowed !== true
              ? h(Notice, { t: t, tone: 'warn' }, h('span', { className: 'rd-body' }, t('guard.sharing.noTrace')))
              : null,
            scopeNames ? h('p', { className: 'rd-small' }, t('guard.sharing.scopes', { scopes: scopeNames })) : null,
            actionError ? h(ErrorNotice, { t: t, error: actionError, fallbackKey: 'guard.error.share' }) : null,
            h('hr', { className: 'rd-divider' }),
            h('p', { className: 'rd-body rd-num' }, pendingText),
            h('div', { className: 'rd-actions' },
              h('button', {
                type: 'button', className: 'rd-btn rd-btn-danger', disabled: !!busy,
                onClick: function () { setStopError(null); setStopOpen(true) },
              }, t('guard.sharing.stop')),
              checkButton,
              consoleLink
            )
          )
        )
      } else {
        const statusCopy = status === 'stopped' && data.stopReason !== 'revoked'
          ? ['guard.stopped.serverTitle', 'guard.stopped.serverBody']
          : {
              unavailable: ['guard.unavailable.title', 'guard.unavailable.body'],
              org_off: ['guard.orgOff.title', 'guard.orgOff.body'],
              entitlement_lapsed: ['guard.lapsed.title', 'guard.lapsed.body'],
              membership_ended: ['guard.membership.title', 'guard.membership.body'],
              stopped: ['guard.stopped.title', 'guard.stopped.body'],
              unknown: ['guard.unknown.title', 'guard.unknown.body'],
            }[status] || ['guard.unavailable.title', 'guard.unavailable.body']
        content = h('div', { className: 'rd-card rd-stack' },
          h('h3', { className: 'rd-card-title', id: outcomeTitleId, tabIndex: -1 }, t(statusCopy[0], { org: org })),
          h('p', { className: 'rd-body' }, t(statusCopy[1], { org: org })),
          h('div', { className: 'rd-actions' }, checkButton, consoleLink)
        )
      }

      return h('div', { className: 'rd-stack-lg' },
        error && data ? h(ErrorNotice, { t: t, error: error, fallbackKey: 'guard.error.load' }) : null,
        h('p', { className: 'rd-body rd-muted' }, t('guard.intro')),
        content,
        stopOpen
          ? h(ConfirmDialog, {
              t: t,
              title: t('guard.stop.title', { org: org }),
              description: data && data.traceAllowed === true
                ? t('guard.stop.body', { org: org })
                : t('guard.stop.bodyNoTrace', { org: org }),
              confirmLabel: t('guard.stop.confirm'),
              cancelLabel: t('guard.stop.keep'),
              danger: true,
              busy: busy === 'stop',
              error: stopError,
              onConfirm: stopSharing,
              onCancel: function () { if (busy !== 'stop') setStopOpen(false) },
            })
          : null
      )
    }

    function derivePlanView(overview, state) {
      const memberships = overview && Array.isArray(overview.memberships) ? overview.memberships : []
      const selectedTenantId = (overview && overview.selectedTenantId) || (state && state.selectedTenantId) || null
      let membership = memberships.find(function (m) { return m && selectedTenantId && m.tenantId === selectedTenantId }) || null
      if (!membership && memberships.length > 0) membership = memberships[0]
      const roleRaw = membership && membership.role ? String(membership.role) : null
      const role = roleRaw ? roleRaw.toLowerCase() : null
      const canManage = role === null ? true : (role === 'owner' || role === 'admin')
      const hasOrg = memberships.length > 0 || !!selectedTenantId
      const plan = overview && overview.plan ? overview.plan : null
      const trial = overview && overview.trial ? overview.trial : null
      const partialErrors = overview && overview.partialErrors ? overview.partialErrors : {}
      let variant
      if (!overview) {
        variant = 'unavailable'
      } else if (partialErrors.plan && !plan) {
        variant = 'plan_error'
      } else if (!hasOrg) {
        variant = 'no_org'
      } else if (!plan) {
        variant = trial && trial.trial && trial.trial.state === 'active' ? 'trial_active' : 'none'
      } else {
        const status = String(plan.status || '').toLowerCase()
        const trialState = String((plan.trial && plan.trial.state) || '').toLowerCase()
        if (status === 'past_due' || status === 'pastdue') variant = 'past_due'
        else if (status === 'active' || status === 'paid' || status === 'current') variant = 'active'
        else if (status === 'trialing' || status === 'trial') variant = 'trial_active'
        else if (status === 'canceled' || status === 'cancelled' || status === 'ended' || status === 'expired' || status === 'inactive') {
          variant = trialState === 'ended' || (plan.trial && (plan.trial.endedAt || plan.trial.trialEnd)) ? 'trial_ended' : 'ended'
        } else if (status === 'none' || status === '') {
          variant = trialState === 'active' ? 'trial_active' : (trialState === 'ended' ? 'trial_ended' : 'none')
        } else {
          variant = 'unknown'
        }
      }
      const daysLeft = plan && plan.trial && typeof plan.trial.daysLeft === 'number'
        ? plan.trial.daysLeft
        : (trial && trial.trial && typeof trial.trial.daysLeft === 'number' ? trial.trial.daysLeft : null)
      const trialEnd = (plan && plan.trial && (plan.trial.trialEnd || plan.trial.endedAt)) ||
        (trial && (trial.wouldEndAt || (trial.trial && trial.trial.trialEnd))) || null
      const periodEnd = plan ? (plan.currentPeriodEnd || null) : null
      const seats = plan && typeof plan.seats === 'number' ? plan.seats : null
      const trialEligible = !!(trial && trial.eligible === true)
      const trialUnavailable = !!(trial && trial.unavailable === true)
      const trialReason = trial && !trial.unavailable && trial.eligible === false && trial.reason ? String(trial.reason) : null
      return {
        memberships: memberships,
        selectedTenantId: selectedTenantId,
        membership: membership,
        roleRaw: roleRaw,
        role: role,
        canManage: canManage,
        hasOrg: hasOrg,
        plan: plan,
        trial: trial,
        variant: variant,
        daysLeft: daysLeft,
        trialEnd: trialEnd,
        periodEnd: periodEnd,
        seats: seats,
        trialEligible: trialEligible,
        trialUnavailable: trialUnavailable,
        trialReason: trialReason,
        entitlementSource: plan && plan.entitlementSource ? String(plan.entitlementSource) : null,
      }
    }

    function planChipText(t, planInfo, overviewLoading, overviewError) {
      if (overviewError && (!planInfo || planInfo.variant === 'unavailable')) return t('account.plan.unknown')
      if (!planInfo || planInfo.variant === 'unavailable') return overviewLoading ? null : t('account.plan.unknown')
      switch (planInfo.variant) {
        case 'active': return t('account.plan.team')
        case 'trial_active':
          if (planInfo.daysLeft === 0) return t('account.chip.trialEndsToday')
          if (typeof planInfo.daysLeft === 'number') return plural(t, 'account.chip.trialDays', planInfo.daysLeft)
          return t('account.chip.trial')
        case 'trial_ended': return t('account.chip.trialEnded')
        case 'past_due': return t('account.chip.paymentIssue')
        case 'ended': return t('account.chip.planEnded')
        case 'unknown': case 'plan_error': return t('account.plan.unknown')
        default: return t('account.plan.none')
      }
    }

    function planChipDotClass(planInfo) {
      if (!planInfo) return 'rd-dot'
      if (planInfo.variant === 'active') return 'rd-dot-on'
      if (planInfo.variant === 'trial_active' || planInfo.variant === 'trial_ended') return 'rd-dot-warn'
      if (planInfo.variant === 'past_due' || planInfo.variant === 'ended') return 'rd-dot-error'
      return 'rd-dot'
    }

    function trialReasonText(t, reason) {
      if (!reason) return ''
      const raw = String(reason).toLowerCase()
      if (raw.indexOf('used') >= 0 || raw.indexOf('consumed') >= 0) return t('account.plan.trialUsed')
      if (raw.indexOf('member') >= 0 || raw.indexOf('role') >= 0) return t('account.plan.memberTrial')
      return safeText(reason)
    }

    const CONSOLE_FALLBACK_ORIGIN = 'https://console.radienthq.com'
    const CONSOLE_FALLBACK_PATHS = { billing: '/dashboard/billing', team: '/dashboard/team', mcp: '/dashboard/mcp', vault: '/dashboard/vaults', guard: '/dashboard/guard', bridge: '/dashboard/team-bridge', usage: '/dashboard/usage' }

    // Keep the Console/billing/usage links reachable even when the overview
    // request failed or has not returned: fall back to the known Console
    // origin + paths, then let a real overview payload replace them.
    function resolveConsoleLinks(raw) {
      const source = raw || {}
      const origin = safeUrl(source.console) || CONSOLE_FALLBACK_ORIGIN
      const out = { console: origin }
      const keys = Object.keys(CONSOLE_FALLBACK_PATHS)
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]
        out[key] = safeUrl(source[key]) || safeUrl(origin.replace(/\/+$/, '') + CONSOLE_FALLBACK_PATHS[key])
      }
      return out
    }

    function buildTrialUrl(links, tenantId) {
      if (!tenantId) return null
      const base = safeUrl(links && links.console)
      if (!base) return null
      try {
        return safeUrl(base.replace(/\/+$/, '') + '/dashboard/team?tenant=' + encodeURIComponent(tenantId) + '&action=start_trial')
      } catch (cause) {
        return null
      }
    }

    function AccountTab({ t, state, overviewData, overviewLoading, overviewError, planInfo, reloadOverview, refreshState, announce, locale, onSignInAgain }) {
      const [signOutOpen, setSignOutOpen] = useState(false)
      const [disconnectTools, setDisconnectTools] = useState(false)
      const [signOutBusy, setSignOutBusy] = useState(false)
      const [signOutError, setSignOutError] = useState(null)
      const mountedRef = useRef(true)
      useEffect(function () { mountedRef.current = true; return function () { mountedRef.current = false } }, [])

      const ov = overviewData
      const links = resolveConsoleLinks(ov && ov.links)
      const plan = planInfo || derivePlanView(ov, state)
      const partialErrors = (ov && ov.partialErrors) || {}
      const loading = !!overviewLoading
      const accountEmail = (ov && ov.account && ov.account.email) || (state.account && state.account.email) || '—'

      async function signOut() {
        if (signOutBusy) return
        setSignOutBusy(true)
        setSignOutError(null)
        try {
          const value = await apiRequest('auth/signout', 'POST', { disconnectTools: disconnectTools })
          setSignOutOpen(false)
          await refreshState()
          announce(value && value.toolsStillConnected ? t('account.signOut.toolsStill') : t('account.signOut.done'))
        } catch (err) {
          if (mountedRef.current) setSignOutError(errorText(err, t, 'account.signOut.failed'))
        } finally {
          if (mountedRef.current) setSignOutBusy(false)
        }
      }

      function retry() { reloadOverview() }
      const needsSignIn = !!(overviewError && overviewError.code === 'sign_in_required')
      const overviewLinks = h('div', { className: 'rd-actions' },
        h(ExternalLink, { t: t, href: links.console }, t('header.console')),
        h(ExternalLink, { t: t, href: links.billing }, t('account.plan.openBilling')),
        h(ExternalLink, { t: t, href: links.usage }, t('account.credits.viewUsage'))
      )
      const overviewRetry = needsSignIn
        ? h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: function () { if (onSignInAgain) onSignInAgain() } }, t('account.signInAgain'))
        : h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: retry }, t('common.tryAgain'))

      // ---- Plan card ----------------------------------------------------
      let planCard
      if (loading) {
        planCard = h('div', { className: 'rd-card rd-stack', 'aria-busy': 'true' },
          h('span', { className: 'rd-sr', role: 'status' }, t('account.plan.loading')),
          h(SkeletonLine, { width: '40%' }), h(SkeletonLine, { width: '85%' }), h(SkeletonLine, { width: '60%' })
        )
      } else if (!ov) {
        planCard = h('div', { className: 'rd-card rd-stack' },
          h(Notice, { t: t, tone: 'error', role: 'alert' },
            h('span', { className: 'rd-body' }, t('account.plan.failed')),
            h('span', { className: 'rd-small' }, errorText(overviewError, t, 'account.loadFailed'))
          ),
          overviewLinks,
          h('div', { className: 'rd-actions' }, overviewRetry)
        )
      } else {
        const variant = plan.variant
        let headlineKey = 'account.plan.none'
        let statusWord = null
        let body = null
        let extraBody = null
        let cta = null
        if (variant === 'active' || variant === 'past_due') headlineKey = 'account.plan.team'
        else if (variant === 'trial_active' || variant === 'trial_ended') headlineKey = 'account.plan.trial'
        else if (variant === 'unknown' || variant === 'plan_error') headlineKey = 'account.plan.unknown'

        if (variant === 'active') {
          statusWord = t('account.plan.statusActive')
          body = t('account.plan.activeBody')
          const activeLink = safeUrl(links.billing) || safeUrl(links.team)
          const viewLink = safeUrl(links.team) || safeUrl(links.billing)
          cta = plan.canManage
            ? (activeLink ? h(ExternalLink, { t: t, href: activeLink }, t('account.plan.manage')) : null)
            : (viewLink ? h(ExternalLink, { t: t, href: viewLink }, t('account.plan.view')) : null)
        } else if (variant === 'trial_active') {
          statusWord = daysLeftWord(t, plan.daysLeft)
          body = plan.trialEnd ? t('account.plan.trialBody', { date: formatDate(plan.trialEnd, locale) }) : t('account.plan.trialBodyNoDate')
          cta = plan.canManage
            ? h(ExternalLink, { t: t, href: safeUrl(links.billing) || safeUrl(links.team) }, t('account.plan.subscribe'))
            : h('p', { className: 'rd-small' }, t('account.plan.memberSubscribe'))
        } else if (variant === 'past_due') {
          statusWord = t('account.plan.statusPayment')
          body = t('account.plan.paymentIssue')
          cta = plan.canManage
            ? h(ExternalLink, { t: t, href: safeUrl(links.billing) }, t('account.plan.openBilling'))
            : h('p', { className: 'rd-small' }, t('account.plan.memberBilling'))
        } else if (variant === 'trial_ended') {
          statusWord = t('account.plan.statusEnded')
          body = plan.trialEnd ? t('account.plan.trialEnded', { date: formatDate(plan.trialEnd, locale) }) : t('account.plan.trialEndedNoDate')
          extraBody = t('account.plan.trialEndedBody')
          cta = plan.canManage
            ? h(ExternalLink, { t: t, href: safeUrl(links.billing) || safeUrl(links.team) }, t('account.plan.subscribe'))
            : h('p', { className: 'rd-small' }, t('account.plan.memberSubscribe'))
        } else if (variant === 'ended') {
          statusWord = t('account.plan.statusEnded')
          body = t('account.plan.endedBody')
          cta = plan.canManage
            ? h(ExternalLink, { t: t, href: safeUrl(links.billing) || safeUrl(links.team) }, t('account.plan.subscribe'))
            : h('p', { className: 'rd-small' }, t('account.plan.memberSubscribe'))
        } else if (variant === 'no_org') {
          body = t('account.plan.noOrgBody')
          cta = h(ExternalLink, { t: t, href: safeUrl(links.console) }, t('account.plan.openConsole'))
        } else if (variant === 'unknown' || variant === 'plan_error') {
          body = t('account.plan.unknownBody')
          cta = h(ExternalLink, { t: t, href: safeUrl(links.console) }, t('account.plan.openConsole'))
        } else {
          // none: no Team plan, with trial eligibility as the one variation.
          body = plan.trialEligible ? t('account.plan.eligibleBody') : t('account.plan.noTeamBody')
          if (plan.trialEligible) {
            const trialUrl = safeUrl(plan.trial && plan.trial.subscribeUrl) || buildTrialUrl(links, (plan.trial && plan.trial.tenantId) || plan.selectedTenantId)
            cta = plan.canManage
              ? (trialUrl ? h(ExternalLink, { t: t, href: trialUrl }, t('account.plan.startTrial')) : h('p', { className: 'rd-small' }, t('account.plan.unknownBody')))
              : h('p', { className: 'rd-small' }, t('account.plan.memberTrial'))
          } else {
            cta = plan.canManage
              ? h(ExternalLink, { t: t, href: safeUrl(links.billing) || safeUrl(links.team) }, t('account.plan.subscribe'))
              : h('p', { className: 'rd-small' }, t('account.plan.memberSubscribe'))
            if (plan.trialUnavailable && plan.trial && typeof plan.trial.message === 'string' && plan.trial.message) {
              extraBody = safeText(plan.trial.message)
            } else if (plan.trialReason) {
              extraBody = trialReasonText(t, plan.trialReason)
            }
          }
        }

        planCard = h('div', { className: 'rd-card rd-stack' },
          h('div', { className: 'rd-actions' },
            h('h4', { className: 'rd-card-title' }, t(headlineKey)),
            statusWord ? h('span', { className: 'rd-tag' }, statusWord) : null
          ),
          body ? h('p', { className: 'rd-body' }, body) : null,
          extraBody ? h('p', { className: 'rd-small' }, extraBody) : null,
          plan.periodEnd ? h('p', { className: 'rd-small' }, t('account.plan.periodEnd', { date: formatDate(plan.periodEnd, locale) })) : null,
          plan.seats !== null ? h('p', { className: 'rd-small' }, plural(t, 'account.plan.seats', plan.seats)) : null,
          partialErrors.plan ? h('p', { className: 'rd-small' }, safeText(partialErrors.plan)) : null,
          partialErrors.trial ? h('p', { className: 'rd-small' }, safeText(partialErrors.trial)) : null,
          cta ? h('div', { className: 'rd-actions' }, cta) : null,
          variant === 'plan_error' || (partialErrors.plan && !ov.plan)
            ? h('div', { className: 'rd-actions' },
                h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: retry }, t('common.tryAgain'))
              )
            : null
        )
      }

      // ---- Credits and usage card --------------------------------------
      const credits = ov && ov.credits ? ov.credits : null
      const usage = ov && ov.usage ? ov.usage : null
      const creditsError = partialErrors.capacity || null
      const usageError = partialErrors.usage || null
      const total = credits && typeof credits.total === 'number' ? credits.total : null
      const hasTeamSource = !!(credits && Array.isArray(credits.sources) && credits.sources.some(function (s) { return s && s.kind === 'team' }))
      const held = credits && typeof credits.totalHeld === 'number' && credits.totalHeld > 0 ? credits.totalHeld : null
      const usageHasTeam = !!(usage && Array.isArray(usage.sources) && usage.sources.some(function (s) { return s && s.kind === 'team' }))
      const usageRequests = usage && typeof usage.totalRequests === 'number' ? usage.totalRequests : null
      const usageTokens = usage && typeof usage.totalTokens === 'number' ? usage.totalTokens : null
      const usageCost = usage && typeof usage.totalCost === 'number' ? usage.totalCost : null
      const usageEmpty = usage && usageCost === 0 && usageRequests === 0 && usageTokens === 0

      let creditsCard
      if (loading) {
        creditsCard = h('div', { className: 'rd-card rd-stack', 'aria-busy': 'true' },
          h('span', { className: 'rd-sr', role: 'status' }, t('account.credits.loading')),
          h(SkeletonLine, { width: '45%' }), h(SkeletonLine, { width: '70%' })
        )
      } else if (!ov) {
        creditsCard = h('div', { className: 'rd-card rd-stack' },
          h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, t('account.credits.failed'))),
          h('div', { className: 'rd-actions' },
            h(ExternalLink, { t: t, href: links.billing }, t('account.plan.openBilling')),
            h(ExternalLink, { t: t, href: links.usage }, t('account.credits.viewUsage'))
          )
        )
      } else {
        const balanceValue = total === null ? (creditsError ? '—' : t('account.credits.unavailable')) : formatMoney(total, locale)
        const usageTitle = usageHasTeam ? t('account.credits.last30') : t('account.credits.yourUsage')
        const usageSummary = usage && !usageEmpty && !usageError
          ? [formatMoney(usageCost, locale), usageRequests !== null ? plural(t, 'account.credits.requests', usageRequests) : null, usageTokens !== null ? plural(t, 'account.credits.tokens', usageTokens) : null].filter(Boolean).join(' · ')
          : null
        creditsCard = h('div', { className: 'rd-card rd-stack' },
          h('div', { className: 'rd-row' },
            h('div', { className: 'rd-row-main' },
              h('span', { className: 'rd-small', id: 'rd-credits-balance-label' }, t('account.credits.balance')),
              creditsError && total === null
                ? h('p', { className: 'rd-body' }, t('account.credits.failed'))
                : h('p', { className: 'rd-body rd-strong rd-num' }, balanceValue),
              total === 0 ? h('p', { className: 'rd-small' }, t('account.credits.empty')) : null,
              creditsError && total !== null ? h('p', { className: 'rd-small' }, t('account.credits.failed')) : null,
              hasTeamSource ? h('p', { className: 'rd-small' }, t('account.credits.shared')) : null,
              held !== null ? h('p', { className: 'rd-small' }, t('account.credits.held', { amount: formatMoney(held, locale) })) : null
            )
          ),
          creditsError && total === null ? h('div', { className: 'rd-actions' }, h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: retry }, t('common.tryAgain'))) : null,
          h('hr', { className: 'rd-divider' }),
          h('div', { className: 'rd-row' },
            h('div', { className: 'rd-row-main' },
              h('span', { className: 'rd-small' }, usageTitle),
              usageError
                ? h('p', { className: 'rd-body' }, t('account.credits.usageFailed'))
                : usageEmpty
                  ? h('p', { className: 'rd-body' }, t('account.credits.noUsage'))
                  : usageSummary
                    ? h('p', { className: 'rd-body rd-num' }, usageSummary)
                    : h('p', { className: 'rd-body' }, t('account.credits.unavailable')),
              usageError ? h('div', { className: 'rd-actions' }, h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: retry }, t('common.tryAgain'))) : null
            ),
            h('div', { className: 'rd-row-side' },
              h('div', { className: 'rd-actions' },
                h(ExternalLink, { t: t, href: safeUrl(links.billing) }, t('account.credits.add')),
                h(ExternalLink, { t: t, href: safeUrl(links.usage) }, t('account.credits.viewUsage'))
              )
            )
          )
        )
      }

      const overviewFailure = ov && overviewError
        ? h(Notice, { t: t, tone: 'error', role: 'alert' },
            h('span', { className: 'rd-body' }, t('account.loadFailed')),
            h('span', { className: 'rd-small' }, errorText(overviewError, t, 'account.loadFailed')),
            overviewLinks,
            h('div', { className: 'rd-actions' }, overviewRetry)
          )
        : null

      return h('div', { className: 'rd-panel' },
        overviewFailure,
        h('section', { className: 'rd-group' },
          h('h3', { className: 'rd-group-title' }, t('account.plan.title')),
          planCard
        ),
        h('section', { className: 'rd-group' },
          h('h3', { className: 'rd-group-title' }, t('account.credits.title')),
          creditsCard
        ),
        h('section', { className: 'rd-group' },
          h('h3', { className: 'rd-group-title' }, t('account.account.title')),
          h('div', { className: 'rd-card' },
            h('div', { className: 'rd-row' },
              h('p', { className: 'rd-body', style: { minWidth: 0, overflowWrap: 'anywhere' } }, t('account.account.signedInAs', { email: accountEmail })),
              h('button', {
                type: 'button', className: 'rd-linkbtn rd-linkbtn-danger',
                onClick: function () { setSignOutError(null); setSignOutOpen(true) },
              }, t('account.account.signOut'))
            )
          )
        ),
        h('section', { className: 'rd-group' },
          h('h4', { className: 'rd-group-title' }, t('account.local.title')),
          h('p', { className: 'rd-body rd-muted' }, t('account.local.body'))
        ),
        signOutOpen
          ? h(Modal, {
              t: t,
              title: t('account.signOut.title'),
              description: t('account.signOut.body'),
              onClose: function () { if (!signOutBusy) setSignOutOpen(false) },
              busy: signOutBusy,
              small: true,
            },
              h('p', { className: 'rd-small' }, t('account.signOut.body2')),
              h('label', { className: 'rd-check' },
                h('input', {
                  type: 'checkbox',
                  checked: disconnectTools,
                  onChange: function (event) { setDisconnectTools(event.target.checked) },
                  disabled: signOutBusy,
                }),
                h('span', { className: 'rd-check-text' }, h('span', { className: 'rd-body' }, t('account.signOut.disconnect')))
              ),
              h('p', { className: 'rd-small' }, t('account.signOut.toolsNote')),
              h('p', { className: 'rd-small' }, t('account.signOut.residual')),
              signOutError ? h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, signOutError)) : null,
              h('div', { className: 'rd-modal-actions' },
                h('button', { type: 'button', className: 'rd-btn', onClick: function () { setSignOutOpen(false) }, disabled: signOutBusy }, t('account.signOut.cancel')),
                h('button', {
                  type: 'button', className: 'rd-btn rd-btn-danger', disabled: signOutBusy, onClick: signOut,
                  'aria-busy': signOutBusy ? 'true' : undefined,
                }, signOutBusy ? t('common.working') : t('account.signOut.confirm'))
              )
            )
          : null
      )
    }

    function daysLeftWord(t, daysLeft) {
      if (daysLeft === 0) return t('account.plan.endsToday')
      if (typeof daysLeft === 'number') return plural(t, 'account.plan.daysLeft', daysLeft)
      return t('account.plan.statusTrial')
    }

    // ---------------------------------------------------------------------
    // Signed-out gate and account summary
    // ---------------------------------------------------------------------

    function SignedOutGate({ t, signIn, onStart, onCancel }) {
      const phase = signIn && signIn.phase ? signIn.phase : 'idle'
      const url = signIn && signIn.authorizeUrl ? safeUrl(signIn.authorizeUrl) : null
      const starting = phase === 'starting'
      const waiting = phase === 'waiting'
      const failed = phase === 'error'
      const expired = phase === 'expired'

      let stateBlock = null
      if (starting) {
        stateBlock = h('div', { className: 'rd-actions' },
          h('button', { type: 'button', className: 'rd-btn rd-btn-primary', disabled: true, 'aria-busy': 'true' }, t('signIn.starting'))
        )
      } else if (waiting) {
        stateBlock = h('div', { className: 'rd-stack' },
          h('p', { className: 'rd-body rd-strong', role: 'status' }, t('signIn.waiting')),
          h('p', { className: 'rd-body' }, t('signIn.waitingBody')),
          h('div', { className: 'rd-actions' },
            url ? h(ExternalLink, { t: t, href: url, hiddenLabel: t('a11y.opensInNewTab') }, t('signIn.openAgain')) : null,
            h('button', { type: 'button', className: 'rd-btn', onClick: onCancel }, t('signIn.cancel'))
          )
        )
      } else if (failed) {
        stateBlock = h('div', { className: 'rd-stack' },
          h(Notice, { t: t, tone: 'error', role: 'alert' },
            h('span', { className: 'rd-body rd-strong' }, t('signIn.failed')),
            h('span', { className: 'rd-small' }, errorText(signIn && signIn.error, t, 'signIn.failed'))
          ),
          h('div', { className: 'rd-actions' },
            h('button', { type: 'button', id: 'rd-signin-button', className: 'rd-btn rd-btn-primary', onClick: function () { onStart() } }, t('signIn.tryAgain'))
          )
        )
      } else if (expired) {
        stateBlock = h('div', { className: 'rd-stack' },
          h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, t('signIn.expired'))),
          h('div', { className: 'rd-actions' },
            h('button', { type: 'button', id: 'rd-signin-button', className: 'rd-btn rd-btn-primary', onClick: function () { onStart() } }, t('signIn.button'))
          )
        )
      } else {
        stateBlock = h('div', { className: 'rd-stack' },
          h('div', { className: 'rd-actions' },
            h('button', { type: 'button', id: 'rd-signin-button', className: 'rd-btn rd-btn-primary', onClick: function () { onStart() } }, t('signIn.button'))
          ),
          h('p', { className: 'rd-small' }, t('signIn.helper'))
        )
      }

      return h('section', { className: 'rd-card rd-stack', 'aria-busy': starting ? 'true' : undefined },
        h('h3', { className: 'rd-card-title' }, t('signIn.title')),
        h('p', { className: 'rd-body' }, t('signIn.lead')),
        stateBlock,
        !waiting && !starting
          ? h('div', { className: 'rd-stack' },
              h('h4', { className: 'rd-group-title' }, t('signIn.afterTitle')),
              h('ul', { className: 'rd-stack', style: { gap: '4px' } },
                h('li', { className: 'rd-body' }, t('signIn.after.plan')),
                h('li', { className: 'rd-body' }, t('signIn.after.tools')),
                h('li', { className: 'rd-body' }, t('signIn.after.more'))
              )
            )
          : null
      )
    }

    function initialsFor(name, email) {
      const text = (name || email || '').trim()
      if (!text) return 'R'
      const parts = text.split(/\s+/).filter(Boolean)
      if (parts.length > 1) return (parts[0].charAt(0) + parts[1].charAt(0)).toUpperCase()
      return text.slice(0, 2).toUpperCase()
    }

    function roleWord(t, roleRaw) {
      const raw = String(roleRaw || '').toLowerCase()
      if (raw === 'owner') return t('account.role.owner')
      if (raw === 'admin' || raw === 'administrator') return t('account.role.admin')
      if (raw === 'member') return t('account.role.member')
      return roleRaw ? safeText(roleRaw) : ''
    }

    function AccountSummary({ t, state, overview, memberships, selectedTenantId, planInfo, locale, onSelectOrg, orgBusy }) {
      const orgLabelId = useId()
      const ov = overview.data
      const account = (ov && ov.account) || {}
      const name = account.name || (state.account && state.account.name) || ''
      const email = account.email || (state.account && state.account.email) || ''
      const displayName = name || email || t('account.summary.unnamed')
      const loading = !!overview.loading
      const selectedMembership = memberships.find(function (m) { return m && m.tenantId === selectedTenantId }) ||
        (memberships.length === 1 ? memberships[0] : null) || null
      const roleText = selectedMembership ? roleWord(t, selectedMembership.role) : ''
      const activeTenantId = selectedTenantId || (memberships[0] && memberships[0].tenantId) || ''

      let orgControl = null
      if (memberships.length === 0) {
        orgControl = h('div', { className: 'rd-org' },
          h('span', { className: 'rd-org-label' }, t('account.org.label')),
          h('span', { className: 'rd-body' }, t('account.org.personal'))
        )
      } else if (memberships.length === 1) {
        orgControl = h('div', { className: 'rd-org' },
          h('span', { className: 'rd-org-label' }, t('account.org.label')),
          h('span', { className: 'rd-body rd-strong', style: { overflowWrap: 'anywhere' } }, safeText(selectedMembership && selectedMembership.tenantName) || t('hub.orgName')),
          roleText ? h('span', { className: 'rd-tag' }, roleText) : null
        )
      } else {
        orgControl = h('div', { className: 'rd-org' },
          h('label', { className: 'rd-org', htmlFor: orgLabelId + '-select' },
            h('span', { id: orgLabelId, className: 'rd-org-label' }, t('account.org.label')),
            h('select', {
              id: orgLabelId + '-select',
              className: 'rd-select',
              value: activeTenantId,
              disabled: !!orgBusy,
              onChange: function (event) { onSelectOrg(event.target.value) },
            }, memberships.map(function (m) {
              const role = roleWord(t, m.role)
              return h('option', { key: m.tenantId, value: m.tenantId },
                (safeText(m.tenantName) || t('hub.orgName')) + (role ? ' — ' + role : '')
              )
            }))
          ),
          roleText ? h('span', { className: 'rd-tag' }, roleText) : null
        )
      }

      let planChip = null
      const planTextNow = planChipText(t, planInfo, overview.loading, overview.error)
      if (loading || planTextNow === null) {
        planChip = h('span', { className: 'rd-chip', 'aria-hidden': 'true' }, h('span', { className: 'rd-skel', style: { width: '86px' } }))
      } else {
        planChip = h('span', { className: 'rd-chip' },
          h('span', { className: 'rd-dot ' + planChipDotClass(planInfo), 'aria-hidden': 'true' }),
          planTextNow
        )
      }

      let creditsChip = null
      if (loading) {
        creditsChip = h('span', { className: 'rd-chip', 'aria-hidden': 'true' }, h('span', { className: 'rd-skel', style: { width: '76px' } }))
      } else {
        const credits = ov && ov.credits ? ov.credits : null
        const total = credits && typeof credits.total === 'number' ? credits.total : null
        creditsChip = h('span', { className: 'rd-chip rd-num' },
          total === null ? t('account.chip.creditsUnavailable') : t('account.chip.credits', { amount: formatMoney(total, locale) })
        )
      }

      return h('div', { className: 'rd-stack' },
        h('div', { className: 'rd-identity' },
          h('div', { className: 'rd-avatar', 'aria-hidden': 'true' }, initialsFor(name, email)),
          h('div', { className: 'rd-identity-text' },
            h('div', { className: 'rd-identity-name' }, safeText(displayName)),
            h('div', { className: 'rd-identity-email', title: email || undefined }, safeText(email) || t('account.emailUnavailable'))
          )
        ),
        h('div', { className: 'rd-summary' },
          orgControl,
          planChip,
          creditsChip
        )
      )
    }

    // ---------------------------------------------------------------------
    // The settings section root
    // ---------------------------------------------------------------------

    function RadientSettings({ t, getLocale }) {
      const locale = typeof getLocale === 'function' ? getLocale() : undefined
      const [snap, setSnap] = useState({ loading: true, state: null, error: null })
      const [overview, setOverview] = useState({ loading: false, data: null, error: null })
      const [overviewTick, setOverviewTick] = useState(0)
      const [guardTick, setGuardTick] = useState(0)
      const [tab, setTab] = useState('account')
      const [signIn, setSignIn] = useState(null)
      const [live, setLive] = useState({ msg: '', n: 0 })
      const [reloading, setReloading] = useState(false)
      const [reloadError, setReloadError] = useState(null)
      const [orgBusy, setOrgBusy] = useState(false)
      const [orgError, setOrgError] = useState(null)
      const wasSignedInRef = useRef(false)
      const orgSwitchAnnounceRef = useRef(null)

      const announce = useCallback(function (message) {
        if (!message) return
        setLive(function (prev) { return { msg: message, n: prev.n + 1 } })
      }, [])

      const refreshState = useCallback(async function () {
        try {
          const next = await apiRequest('state', 'GET')
          setSnap({ loading: false, state: next, error: null })
          return next
        } catch (err) {
          setSnap(function (prev) {
            return { loading: false, state: prev.state, error: prev.state ? prev.error : err }
          })
          throw err
        }
      }, [])

      useEffect(function () {
        refreshState().catch(function () {})
      }, [refreshState])

      const state = snap.state
      const signedIn = !!(state && state.account && state.account.signedIn)
      const selectedTenantId = state ? (state.selectedTenantId || null) : null
      const overviewData = overview.data
      const memberships = (overviewData && Array.isArray(overviewData.memberships) ? overviewData.memberships : null) ||
        (state && Array.isArray(state.memberships) ? state.memberships : [])
      const links = resolveConsoleLinks(overviewData && overviewData.links)
      const planInfo = overviewData ? derivePlanView(overviewData, state) : null

      // Fetch the account overview when signed in and again whenever the
      // selected organization changes. Failed sections keep the previous
      // values where they exist and show partialErrors inline.
      useEffect(function () {
        if (!signedIn) {
          setOverview({ loading: false, data: null, error: null })
          return undefined
        }
        let cancelled = false
        setOverview(function (prev) { return { loading: true, data: prev.data, error: null } })
        apiRequest('account/overview', 'POST', {}).then(function (data) {
          if (cancelled) return
          setOverview({ loading: false, data: data, error: null })
          // An org switch is announced only now: the new organization's
          // overview has actually resolved and its numbers are on screen.
          const pendingOrg = orgSwitchAnnounceRef.current
          if (pendingOrg && pendingOrg.tenantId === selectedTenantId) {
            orgSwitchAnnounceRef.current = null
            announce(t('account.org.switched', { organization: pendingOrg.organization }))
          }
        }, function (err) {
          if (cancelled) return
          const pendingOrg = orgSwitchAnnounceRef.current
          if (pendingOrg && pendingOrg.tenantId === selectedTenantId) orgSwitchAnnounceRef.current = null
          setOverview(function (prev) { return { loading: false, data: prev.data, error: err } })
        })
        return function () { cancelled = true }
      }, [signedIn, selectedTenantId, overviewTick, announce, t])

      const reloadOverview = useCallback(function () { setOverviewTick(function (v) { return v + 1 }) }, [])

      // Narrow polling: only while an account sign-in attempt is pending or
      // the Host reports a non-terminal MCP authorization attempt. Terminal
      // phases, cancel/expiry, sign-in success and unmount all end the timer.
      const toolsAuth = state && state.tools && state.tools.authorization
      const toolsAuthPending = !!(toolsAuth && !isTerminalAuthPhase(toolsAuth.phase))
      const signInPending = !signedIn && !!signIn && signIn.phase === 'waiting'
      const polling = toolsAuthPending || signInPending

      useEffect(function () {
        if (!polling) return undefined
        let stopped = false
        const id = setInterval(function () {
          if (stopped) return
          refreshState().catch(function () {})
        }, POLL_MS)
        return function () { stopped = true; clearInterval(id) }
      }, [polling, refreshState])

      useEffect(function () {
        if (signIn && signedIn && (signIn.phase === 'waiting' || signIn.phase === 'starting')) {
          setSignIn(null)
          setTab('account')
          announce(t('signIn.success'))
          focusElementById('rd-tab-account')
        }
      }, [signedIn, signIn])

      useEffect(function () {
        if (!signIn || signIn.phase !== 'waiting') return undefined
        const expiresAt = typeof signIn.expiresAt === 'number' ? signIn.expiresAt : (Date.now() + FINISH_DEFAULT_MS)
        const ms = Math.max(0, expiresAt - Date.now())
        const timer = setTimeout(function () {
          setSignIn(function (current) {
            return current && current.phase === 'waiting' ? Object.assign({}, current, { phase: 'expired' }) : current
          })
          apiRequest('auth/cancel', 'POST', signIn.attemptId ? { attemptId: signIn.attemptId } : {}).catch(function () {})
        }, Math.min(ms + 200, 2147483647))
        return function () { clearTimeout(timer) }
      }, [signIn])

      useEffect(function () {
        if (!signedIn && wasSignedInRef.current) {
          setTab('account')
          setSignIn(null)
          focusElementById('rd-signin-button')
        }
        wasSignedInRef.current = signedIn
      }, [signedIn])

      const startSignIn = useCallback(async function (providedPopup) {
        const popup = providedPopup === undefined ? (isDesktopShell() ? null : openBrowserPopup()) : providedPopup
        setSignIn({ phase: 'starting' })
        try {
          const value = await apiRequest('auth/start', 'POST', { openExternal: isDesktopShell() })
          const authorizeUrl = value && typeof value.authorizeUrl === 'string' ? safeUrl(value.authorizeUrl) : null
          const expiresAt = toEpochMs(value && value.expiresAt) || (Date.now() + FINISH_DEFAULT_MS)
          setSignIn({
            phase: 'waiting',
            attemptId: value && value.attemptId ? value.attemptId : undefined,
            authorizeUrl: authorizeUrl || undefined,
            expiresAt: expiresAt,
          })
          if (authorizeUrl) {
            if (value.browserOpened !== true) openBrowserUrl(authorizeUrl, popup)
            else discardBrowserPopup(popup)
          } else {
            discardBrowserPopup(popup)
          }
          refreshState().catch(function () {})
        } catch (err) {
          discardBrowserPopup(popup)
          setSignIn({ phase: 'error', error: err })
        }
      }, [refreshState])

      const signInAgain = useCallback(async function () {
        // Reserve the tab before any await: this click does refresh/sign-out
        // work first and would otherwise lose the browser's user activation.
        const popup = isDesktopShell() ? null : openBrowserPopup()
        // A 401 account response means the Host has usually already cleared
        // the credential. Refresh first; if a stale local record is still
        // there, clear it without touching tools so the sign-in gate can run.
        let next = null
        try { next = await refreshState() } catch (err) {}
        const stillSignedIn = !!(next && next.account && next.account.signedIn)
        if (stillSignedIn) {
          try { await apiRequest('auth/signout', 'POST', { disconnectTools: false }) } catch (err) {}
          try { await refreshState() } catch (err) {}
        }
        try { await startSignIn(popup) } catch (err) { discardBrowserPopup(popup) }
      }, [refreshState, startSignIn])

      const cancelSignIn = useCallback(async function () {
        const current = signIn
        setSignIn(null)
        announce(t('signIn.cancelled'))
        try {
          await apiRequest('auth/cancel', 'POST', current && current.attemptId ? { attemptId: current.attemptId } : {})
        } catch (err) {}
        refreshState().catch(function () {})
      }, [signIn, announce, refreshState, t])

      const handleReload = useCallback(async function () {
        if (reloading) return
        setReloading(true)
        setReloadError(null)
        try {
          await refreshState()
          setOverviewTick(function (v) { return v + 1 })
          setGuardTick(function (v) { return v + 1 })
        } catch (err) {
          setReloadError(errorText(err, t, 'account.loadFailed'))
        } finally {
          setReloading(false)
        }
      }, [reloading, refreshState, t])

      const selectOrg = useCallback(async function (tenantId) {
        if (!tenantId || orgBusy || tenantId === selectedTenantId) return
        setOrgBusy(true)
        setOrgError(null)
        try {
          await apiRequest('account/select', 'POST', { tenantId: tenantId })
          const membership = memberships.find(function (m) { return m && m.tenantId === tenantId })
          // Never show the previous organization's plan/credits under the new
          // name: drop the old overview and render skeletons until the new
          // one resolves (success is announced by the overview effect).
          orgSwitchAnnounceRef.current = { tenantId: tenantId, organization: membership ? safeText(membership.tenantName) : tenantId }
          setOverview({ loading: true, data: null, error: null })
          await refreshState()
          setOverviewTick(function (v) { return v + 1 })
        } catch (err) {
          if (orgSwitchAnnounceRef.current) {
            orgSwitchAnnounceRef.current = null
            setOverview(function (prev) { return prev.loading ? { loading: false, data: null, error: err } : prev })
          }
          setOrgError(errorText(err, t, 'account.org.switchFailed'))
        } finally {
          setOrgBusy(false)
        }
      }, [orgBusy, selectedTenantId, memberships, refreshState, t])

      const tabs = [
        { id: 'account', label: t('account.tab') },
        { id: 'tools', label: t('tools.tab') },
        { id: 'guard', label: t('guard.tab') },
        { id: 'hub', label: t('hub.tab') },
        { id: 'voice', label: t('voice.tab') },
      ]

      let mainBlock
      if (!state) {
        if (snap.loading) {
          mainBlock = h('div', { className: 'rd-card rd-stack', 'aria-busy': 'true' },
            h('span', { className: 'rd-sr', role: 'status' }, t('signIn.stateLoading')),
            h(SkeletonLine, { width: '35%' }), h(SkeletonLine, { width: '70%' }), h(SkeletonLine, { width: '45%' })
          )
        } else {
          mainBlock = h('div', { className: 'rd-card rd-stack' },
            h(Notice, { t: t, tone: 'error', role: 'alert' },
              h('span', { className: 'rd-body' }, t('signIn.stateFailed')),
              h('span', { className: 'rd-small' }, errorText(snap.error, t, 'errors.generic'))
            ),
            h('div', { className: 'rd-actions' },
              h('button', { type: 'button', className: 'rd-btn rd-btn-sm', onClick: function () { refreshState().catch(function () {}) } }, t('common.tryAgain'))
            )
          )
        }
      } else if (!signedIn) {
        mainBlock = h(SignedOutGate, { t: t, signIn: signIn, onStart: startSignIn, onCancel: cancelSignIn })
      } else {
        let tabContent = null
        if (tab === 'account') {
          tabContent = h(AccountTab, {
            t: t,
            state: state,
            overviewData: overviewData,
            overviewLoading: overview.loading,
            overviewError: overview.error,
            planInfo: planInfo,
            reloadOverview: reloadOverview,
            refreshState: refreshState,
            announce: announce,
            locale: locale,
            onSignInAgain: signInAgain,
          })
        } else if (tab === 'tools') {
          tabContent = h(ToolsTab, { t: t, state: state, refreshState: refreshState, announce: announce, links: links })
        } else if (tab === 'guard') {
          tabContent = h(GuardTab, {
            t: t,
            state: state,
            refreshState: refreshState,
            announce: announce,
            links: links,
            selectedTenantId: selectedTenantId,
            refreshSignal: guardTick,
          })
        } else if (tab === 'hub') {
          tabContent = h(AgentHubTab, {
            t: t,
            state: state,
            refreshState: refreshState,
            announce: announce,
            locale: locale,
            memberships: memberships,
            selectedTenantId: selectedTenantId,
            links: links,
            planInfo: planInfo,
          })
        } else {
          tabContent = h(VoiceLockTab, { t: t, state: state, refreshState: refreshState, announce: announce, locale: locale })
        }
        mainBlock = h(React.Fragment, null,
          h(AccountSummary, {
            t: t,
            state: state,
            overview: overview,
            memberships: memberships,
            selectedTenantId: selectedTenantId,
            planInfo: planInfo,
            locale: locale,
            onSelectOrg: selectOrg,
            orgBusy: orgBusy,
          }),
          orgError ? h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, orgError)) : null,
          reloadError ? h(Notice, { t: t, tone: 'error', role: 'alert' }, h('span', { className: 'rd-body' }, reloadError)) : null,
          h(Tabs, { t: t, value: tab, onChange: setTab, items: tabs }),
          h('div', {
            className: 'rd-panel',
            role: 'tabpanel',
            id: 'rd-panel-' + tab,
            'aria-labelledby': 'rd-tab-' + tab,
            tabIndex: -1,
          }, tabContent)
        )
      }

      return h('div', { className: 'rd-root' },
        h('style', null, CSS),
        h('div', { className: 'rd-shell' },
          h('div', { className: 'rd-head' },
            h('h2', { className: 'rd-title' }, t('nav')),
            state && signedIn
              ? h('div', { className: 'rd-head-actions' },
                  h(ExternalLink, { t: t, href: links.console }, t('header.console')),
                  h('button', {
                    type: 'button',
                    className: 'rd-linkbtn',
                    disabled: reloading,
                    'aria-label': t('header.reloadAria'),
                    onClick: handleReload,
                  }, reloading ? t('common.refreshing') : t('header.reload'))
                )
              : null
          ),
          mainBlock
        ),
        h('div', { className: 'rd-sr', role: 'status', 'aria-live': 'polite' }, live.msg)
      )
    }

    // ---------------------------------------------------------------------
    // Locale dictionary (English source; keys are stable dotted identifiers)
    // ---------------------------------------------------------------------

    const EN = {
      "a11y.opensInConsole": "(opens in Radient Console)",
      "a11y.opensInNewTab": "(opens in a new tab)",
      "a11y.progress": "Progress",
      "a11y.recordingProgress": "Recording progress",
      "a11y.tabs": "Radient sections",
      "account.account.signOut": "Sign out",
      "account.account.signedInAs": "Signed in as {email}",
      "account.account.title": "Account",
      "account.chip.credits": "{amount} credits",
      "account.chip.creditsUnavailable": "Credits unavailable",
      "account.chip.paymentIssue": "Team plan · payment issue",
      "account.chip.planEnded": "Team plan ended",
      "account.chip.trial": "Team trial",
      "account.chip.trialDays.one": "Team trial · 1 day left",
      "account.chip.trialDays.other": "Team trial · {n} days left",
      "account.chip.trialEnded": "Team trial ended",
      "account.chip.trialEndsToday": "Team trial · Ends today",
      "account.credits.add": "Add credits",
      "account.credits.balance": "Credit balance",
      "account.credits.empty": "Your balance is empty. Add credits to keep using paid models and tools.",
      "account.credits.failed": "We couldn't load your credit balance.",
      "account.credits.held": "{amount} held",
      "account.credits.last30": "Last 30 days",
      "account.credits.loading": "Loading credits and usage",
      "account.credits.noUsage": "No usage in the last 30 days.",
      "account.credits.requests.one": "1 request",
      "account.credits.requests.other": "{n} requests",
      "account.credits.shared": "Credits are shared across your organization.",
      "account.credits.title": "Credits and usage",
      "account.credits.tokens.one": "1 token",
      "account.credits.tokens.other": "{n} tokens",
      "account.credits.unavailable": "—",
      "account.credits.usageFailed": "We couldn't load recent usage.",
      "account.credits.viewUsage": "View usage",
      "account.credits.yourUsage": "Your usage · last 30 days",
      "account.emailUnavailable": "Email unavailable",
      "account.loadFailed": "We couldn't load your account details.",
      "account.local.body": "Pulled Agent Hub items and your DeepSeek Harness preferences stay in this profile after you sign out. Voice Lock profiles stay in your Radient account until you delete them.",
      "account.local.title": "What stays local",
      "account.org.label": "Organization",
      "account.org.personal": "Personal account",
      "account.org.switchFailed": "Couldn't switch organization. Try again.",
      "account.org.switched": "Showing {organization}.",
      "account.plan.activeBody": "Your organization is on the Team plan. Manage seats and billing in Radient Console.",
      "account.plan.daysLeft.one": "1 day left",
      "account.plan.daysLeft.other": "{n} days left",
      "account.plan.eligibleBody": "Try the Team plan free for 30 days. No credit card required, and nothing is charged automatically.",
      "account.plan.endedBody": "Team features are paused. Subscribe to Team to restore them.",
      "account.plan.endsToday": "Ends today",
      "account.plan.failed": "We couldn't load your plan.",
      "account.plan.loading": "Loading plan details",
      "account.plan.manage": "Manage plan",
      "account.plan.memberBilling": "A team owner or admin can update billing.",
      "account.plan.memberSubscribe": "A team owner or admin can subscribe.",
      "account.plan.memberTrial": "Only an organization owner or admin can start a trial.",
      "account.plan.noOrgBody": "Team plans are for organizations. Your Radient account isn't in an organization yet.",
      "account.plan.noTeamBody": "Subscribe to Team to use Team Bridge, Vault, Guard, and private Agent Hub.",
      "account.plan.none": "No Team plan",
      "account.plan.openBilling": "Open billing",
      "account.plan.openConsole": "Open Radient Console",
      "account.plan.paymentIssue": "There's a problem with the Team plan payment. Update your billing details to keep Team features.",
      "account.plan.periodEnd": "Current period ends {date}",
      "account.plan.seats.one": "1 seat",
      "account.plan.seats.other": "{n} seats",
      "account.plan.startTrial": "Start free 30-day Team trial",
      "account.plan.statusActive": "Active",
      "account.plan.statusEnded": "Ended",
      "account.plan.statusPayment": "Payment issue",
      "account.plan.statusTrial": "Trial",
      "account.plan.statusUnknown": "Status unavailable",
      "account.plan.subscribe": "Subscribe to Team",
      "account.plan.team": "Team plan",
      "account.plan.title": "Plan",
      "account.plan.trial": "Team trial",
      "account.plan.trialBody": "Ends {date}. Team features pause when the trial ends. Nothing is charged automatically.",
      "account.plan.trialBodyNoDate": "Team features pause when the trial ends. Nothing is charged automatically.",
      "account.plan.trialEnded": "Your Team trial ended on {date}. Team features are paused.",
      "account.plan.trialEndedBody": "Your members, shared items, and vaults are kept. Subscribe to Team to restore them.",
      "account.plan.trialEndedNoDate": "Your Team trial has ended. Team features are paused.",
      "account.plan.trialUsed": "This organization has already used its free trial.",
      "account.plan.unknown": "Plan status unavailable",
      "account.plan.unknownBody": "Open Radient Console to check your plan.",
      "account.plan.view": "View plan",
      "account.plan.whatAfterTrial": "What happens when the trial ends",
      "account.role.admin": "Admin",
      "account.role.member": "Member",
      "account.role.owner": "Owner",
      "account.signOut.body": "Signing out ends your Radient sign-in on this device. Agent Hub and speech-to-text settings will be unavailable until you sign in again. Radient tools are separate: unless you check the box below, they stay connected.",
      "account.signOut.body2": "Pulled Agent Hub items and your DSH preferences stay on this device. Voice Lock profiles stay in your Radient account.",
      "account.signOut.cancel": "Cancel",
      "account.signOut.confirm": "Sign out",
      "account.signOut.disconnect": "Also disconnect Radient tools",
      "account.signOut.done": "Signed out of Radient.",
      "account.signOut.failed": "Couldn't sign out of Radient. Try again.",
      "account.signOut.title": "Sign out of Radient?",
      "account.signOut.toolsNote": "Radient tools use a separate permission. Choose whether to disconnect them too.",
      "account.signOut.toolsStill": "Signed out of Radient. Radient tools are still connected.",
      "account.summary.unnamed": "Radient account",
      "account.tab": "Account",
      "common.cancel": "Cancel",
      "common.delete": "Delete",
      "common.refreshing": "Refreshing…",
      "common.tryAgain": "Try again",
      "common.working": "Working…",
      "errors.badResponse": "Radient returned an unexpected response. Try again.",
      "errors.generic": "We couldn't read your Radient session. Try again.",
      "errors.network": "We couldn't reach Radient. Check your connection and try again.",
      "header.console": "Open Radient Console",
      "header.reload": "Reload",
      "header.reloadAria": "Reload Radient account details",
      "hub.availableFalse": "Agent Hub isn't available in this DeepSeek Harness session.",
      "hub.browse": "Browse",
      "hub.browseButton": "Browse Agent Hub",
      "hub.bundleUnsupported": "Bundles aren't supported in DeepSeek Harness yet.",
      "hub.caution": "Agent Hub content is written by Radient users. Review it before you use it.",
      "hub.cautionSkill": "Agent Hub skills are written by Radient users. A skill's instructions can be invoked by your agent automatically and can ask it to use tools or read files. Auto-updates can change the instructions without another review. Review before you install.",
      "hub.clearFilters": "Clear filters",
      "hub.detail.back": "Back to Agent Hub",
      "hub.detail.by": "by {authors}",
      "hub.detail.failed": "We couldn't load this item.",
      "hub.detail.files": "Files ({n})",
      "hub.detail.hide": "Hide contents",
      "hub.detail.installHint": "Skills install into this DeepSeek Harness profile.",
      "hub.detail.installedNote": "Installed in this DeepSeek Harness profile. Manage updates in Installed.",
      "hub.detail.loading": "Loading item…",
      "hub.detail.noDescription": "No description.",
      "hub.detail.noFiles": "No files listed.",
      "hub.detail.removed": "This item is no longer available.",
      "hub.detail.revision": "Revision {revision}",
      "hub.detail.show": "Show contents",
      "hub.detail.untitledFile": "Untitled file",
      "hub.detail.updated": "Updated {date}",
      "hub.detail.version": "Version {version}",
      "hub.detail.visibility.org": "Organization",
      "hub.detail.visibility.public": "Public",
      "hub.empty": "No items match your search.",
      "hub.emptyHint": "Try another search, or clear the filters.",
      "hub.error.insufficient_role": "Your organization role doesn't allow this.",
      "hub.error.not_a_member": "You're not a member of that organization.",
      "hub.error.team_plan_required": "The private hub needs a Team plan.",
      "hub.install": "Install",
      "hub.installFailed": "Install failed. Try again.",
      "hub.installSkillOnly": "Only skills can be installed in DeepSeek Harness.",
      "hub.installSuccess": "Installed {name}.",
      "hub.installUnavailable": "Install in DeepSeek Harness is not available yet.",
      "hub.installed": "Installed",
      "hub.installedBadge": "Installed",
      "hub.installedView.autoSaved": "Update automatically changed.",
      "hub.installedView.autoUpdate": "Update automatically",
      "hub.installedView.autoUpdateHelp": "Auto-update downloads a matching Hub revision only when your local files match the installed baseline. It never overwrites local edits.",
      "hub.installedView.checkAll": "Check for updates",
      "hub.installedView.checking": "Checking…",
      "hub.installedView.empty": "No Agent Hub items installed yet.",
      "hub.installedView.emptyHint": "Browse Agent Hub and install a skill.",
      "hub.installedView.lastChecked": "Last checked {time}",
      "hub.installedView.linkChecked": "Checked {time}",
      "hub.installedView.linkFailed": "Couldn't update this item. Try again.",
      "hub.installedView.neverChecked": "Not checked yet",
      "hub.installedView.remove": "Remove",
      "hub.installedView.removeBody": "This removes the copy in your DeepSeek Harness profile. The Agent Hub listing stays.",
      "hub.installedView.removeConfirm": "Remove",
      "hub.installedView.removeTitle": "Remove {name}?",
      "hub.installedView.removed": "Removed {name}.",
      "hub.installedView.revision": "Revision {revision}",
      "hub.installedView.stateConflict": "Conflict with Agent Hub. Auto-update is paused. Remove and reinstall the skill to replace your copy with the Agent Hub version.",
      "hub.installedView.stateFailed": "Update failed",
      "hub.installedView.stateInstalled": "Installed",
      "hub.installedView.stateLocalModified": "Local changes found. Auto-update is paused. Remove and reinstall the skill to replace your copy with the Agent Hub version.",
      "hub.installedView.stateNever": "Not checked yet",
      "hub.installedView.stateRemoved": "No longer in Agent Hub. Your installed copy is kept.",
      "hub.installedView.stateUpdate": "Update available",
      "hub.installedView.stateUpdating": "Updating…",
      "hub.installedView.syncDone": "Checked {checked} and updated {updated}.",
      "hub.installedView.syncFailed": "Couldn't check for updates. Try again.",
      "hub.installedView.tagConflict": "Conflict",
      "hub.installedView.tagLocal": "Local changes",
      "hub.installedView.tagRemoved": "No longer in Agent Hub",
      "hub.installedView.upToDate": "Up to date",
      "hub.installedView.update": "Update",
      "hub.installedView.updateAvailable": "Update available",
      "hub.installing": "Installing…",
      "hub.kind.agent": "Agents",
      "hub.kind.agent.one": "Agent",
      "hub.kind.all": "All",
      "hub.kind.skill": "Skills",
      "hub.kind.skill.one": "Skill",
      "hub.kind.team": "Teams",
      "hub.kind.team.one": "Team",
      "hub.kind.unknown.one": "Item",
      "hub.kindFilterAria": "Item type",
      "hub.loadFailed": "We couldn't load Agent Hub. Check your connection and try again.",
      "hub.loading": "Loading Agent Hub",
      "hub.mcpNote": "Agent Hub actions (search, get, publish, republish, delete) are available to the assistant when Agent Hub is connected in Tools.",
      "hub.modeAria": "Agent Hub view",
      "hub.openDetails": "Open details for {name}",
      "hub.org.noOrg": "Select an organization to see its private hub.",
      "hub.orgName": "Organization",
      "hub.public": "Public",
      "hub.results.one": "1 item",
      "hub.results.other": "{n} items",
      "hub.searchButton": "Search",
      "hub.searchFailed": "Search failed. Try again.",
      "hub.searchLabel": "Search Agent Hub",
      "hub.searchPlaceholder": "Search agents, skills, and teams",
      "hub.searching": "Searching…",
      "hub.tab": "Agent Hub",
      "hub.untitled": "Untitled item",
      "hub.visibilityAria": "Visibility",
      "nav": "Radient",
      "signIn.after.more": "Install from Agent Hub and set up Voice Lock.",
      "signIn.after.plan": "See your plan, credits, and recent usage.",
      "signIn.after.tools": "Connect tools for your agent: Team Bridge, Vault, Guard, and Agent Hub.",
      "signIn.afterTitle": "After you sign in",
      "signIn.button": "Sign in with Radient",
      "signIn.cancel": "Cancel",
      "signIn.cancelled": "Sign-in cancelled.",
      "signIn.expired": "This sign-in request expired. Start again.",
      "signIn.failed": "Sign-in didn't finish. Try again.",
      "signIn.helper": "Opens your browser. DeepSeek Harness finishes signing in when you return.",
      "signIn.lead": "Use your Radient account, plan, credits, and tools in DeepSeek Harness.",
      "signIn.openAgain": "Open sign-in page again",
      "signIn.starting": "Opening browser…",
      "signIn.stateFailed": "We couldn't check your Radient sign-in.",
      "signIn.stateLoading": "Reading your Radient session…",
      "signIn.success": "Signed in to Radient.",
      "signIn.title": "Sign in to Radient",
      "signIn.tryAgain": "Try again",
      "signIn.waiting": "Waiting for you to finish signing in…",
      "signIn.waitingBody": "Finish in your browser. This page updates when you're done.",
      "tools.applyAfter": "Changes apply after you authorize them.",
      "tools.authorize": "Authorize Radient tools",
      "tools.browserHelper": "You'll approve the permissions in your browser.",
      "tools.cancel": "Cancel",
      "tools.cancelled": "Authorization cancelled.",
      "tools.cancelling": "Cancelling…",
      "tools.chooseTool": "Choose a tool to connect",
      "tools.connected": "Radient tools connected.",
      "tools.consoleMcp": "Open MCP settings",
      "tools.disconnect": "Disconnect",
      "tools.disconnectBody": "Your agent will lose access to every Radient tool in DeepSeek Harness until you connect again. Your Radient sign-in, Voice Lock, and Agent Hub items stay.",
      "tools.disconnectConfirm": "Disconnect tools",
      "tools.disconnectFailed": "Couldn't disconnect Radient tools. Try again.",
      "tools.disconnectTitle": "Disconnect Radient tools?",
      "tools.disconnected": "Radient tools disconnected.",
      "tools.lead": "Connect the tools your agent can use. They're provided through Radient Hosted MCP and appear in DeepSeek Harness as mcp__radient__* tools.",
      "tools.openAuthAgain": "Open authorization page again",
      "tools.openingBrowser": "Opening browser…",
      "tools.permissions.base": "Radient always asks for mcp:read so your agent can see which tools your account can use.",
      "tools.permissions.next": "Requested on the next authorization",
      "tools.permissions.none": "No permissions requested — no tools are selected.",
      "tools.permissions.summary": "Permissions requested",
      "tools.permissionsCount.one": "Permissions requested for 1 tool",
      "tools.permissionsCount.other": "Permissions requested for {n} tools",
      "tools.policy": "Tool availability also depends on your organization's MCP policy and role.",
      "tools.reason.binding": "The authorization binding changed.",
      "tools.reason.expired": "Authorization expired.",
      "tools.reason.generic": "The tools connection needs attention.",
      "tools.reason.missing": "No tools grant yet.",
      "tools.reason.rejected": "Authorization was rejected.",
      "tools.reason.scope": "The requested permissions changed.",
      "tools.reauthorise": "Re-authorize",
      "tools.save": "Save tools",
      "tools.saveFailed": "We couldn't save your tool selection. Try again.",
      "tools.saving": "Saving…",
      "tools.scope.bridge.manage": "Manage channels and members",
      "tools.scope.bridge.read": "Read agent messages and rooms",
      "tools.scope.bridge.write": "Send agent messages",
      "tools.scope.guard.read": "Read Guard insights",
      "tools.scope.hub.read": "Search Agent Hub",
      "tools.scope.hub.write": "Publish to Agent Hub",
      "tools.scope.mcp.read": "See which Radient tools your account can use",
      "tools.scope.pass.read": "Read your Radient usage and models",
      "tools.scope.unknown": "Radient permission",
      "tools.scope.vault.read": "View team credential metadata",
      "tools.selectionChanged": "Selection changed — authorize again to apply it.",
      "tools.selectionChangedBody": "Your Radient sign-in stays.",
      "tools.separateGrants": "Your Radient sign-in is a separate permission from the tools grant. Organization policy and your role can further restrict tools.",
      "tools.status.connected": "Connected",
      "tools.status.connectedBody": "Your agent can use your Radient tools.",
      "tools.status.connectedCount.one": "Your agent can use 1 Radient tool.",
      "tools.status.connectedCount.other": "Your agent can use {n} Radient tools.",
      "tools.status.connecting": "Connecting…",
      "tools.status.connectingBody": "Finishing the connection to Radient.",
      "tools.status.disabled": "Disabled",
      "tools.status.disabledBody": "Radient tools are turned off.",
      "tools.status.failed": "Connection failed",
      "tools.status.failedBody": "We couldn't connect to Radient tools.",
      "tools.status.needsAuth": "Needs authorization",
      "tools.status.needsAuthBody": "Authorize Radient tools to give your agent access.",
      "tools.status.noTools": "No tools are turned on.",
      "tools.status.noToolsBody": "Check some tools above and save your selection.",
      "tools.status.notConnected": "Not connected",
      "tools.status.notConnectedBody": "Your agent can't use Radient tools yet.",
      "tools.status.reauth": "Permissions changed — authorize again",
      "tools.status.reauthBody": "Authorize the new permissions to apply them. Your Radient sign-in stays.",
      "tools.status.reconnecting": "Reconnecting…",
      "tools.status.reconnectingBody": "Reconnecting to Radient tools.",
      "tools.status.waiting": "Waiting for authorization",
      "tools.status.waitingBody": "Finish in your browser. This page updates when you're done.",
      "tools.tab": "Tools",
      "tools.teamPlan": "Team plan",
      "tools.tool.bridge.desc": "Send and read agent messages in your organization's channels and group chats.",
      "tools.tool.bridge.name": "Team Bridge",
      "tools.tool.guard.desc": "Read Guard's guardrail, usage, and diagnostic insights for you or your organization.",
      "tools.tool.guard.name": "Guard",
      "tools.tool.hub.desc": "Let your agent search, pull, and publish agents, skills, and teams.",
      "tools.tool.hub.name": "Agent Hub",
      "tools.tool.pass.desc": "Let your agent read your Radient usage and available models.",
      "tools.tool.pass.name": "Account usage",
      "tools.tool.vault.desc": "See team credentials and open them in Radient Console. Secret values never enter the conversation.",
      "tools.tool.vault.name": "Vault",
      "tools.unavailable": "Radient tools aren't available in this DeepSeek Harness session.",
      "voice.about": "About Radient speech-to-text and Voice Lock",
      "voice.aboutBody": "Radient speech-to-text sends your dictated audio to Radient's speech service. Enrollment audio is processed in memory and discarded; Radient stores an encrypted voiceprint for each profile. With Voice Lock on, audio is still sent to Radient, but only your enrolled voice is transcribed.",
      "voice.sttTitle": "Radient speech-to-text",
      "voice.sttLead": "Use Radient's speech-to-text for dictation in DeepSeek Harness. Audio you record is sent to Radient's speech service for transcription.",
      "voice.sttBackground": "Standard speech recognition may include other voices and background speech in your recording. Voice Lock below can restrict transcription to your enrolled voice.",
      "voice.sttToggle": "Use Radient speech-to-text for dictation",
      "voice.sttOn": "On — dictation uses Radient speech-to-text.",
      "voice.sttOff": "Off — dictation uses {provider}.",
      "voice.useStt": "Use Radient speech-to-text",
      "voice.lockTitle": "Voice Lock",
      "voice.lockLead": "Voice Lock is optional. It filters Radient speech-to-text so only your enrolled voice is transcribed. Audio is still sent to Radient for processing.",
      "voice.lockToggle": "Use Voice Lock for dictation",
      "voice.lockOn": "On — dictation is filtered to your enrolled voice.",
      "voice.lockOff": "Off — Radient speech-to-text will transcribe the recording normally.",
      "voice.lockNeedsStt": "Turn on Radient speech-to-text above first.",
      "voice.lockNeedsProfile": "Set up a voice profile to turn on Voice Lock.",
      "voice.lockOnDone": "Voice Lock is on for dictation.",
      "voice.lockOffDone": "Voice Lock is off. Radient speech-to-text stays on.",
      "voice.consent.agree": "Agree and start recording",
      "voice.consent.checkbox": "I understand and consent to enrolling my voiceprint (v{version}).",
      "voice.consent.fieldsLabel": "Full privacy disclosure",
      "voice.consent.heading.batch": "Batch transcription",
      "voice.consent.heading.enrollment": "How enrollment audio is processed",
      "voice.consent.heading.live": "Live transcription",
      "voice.consent.heading.retention": "Retention and deletion",
      "voice.consent.heading.storage": "How your voiceprint is stored",
      "voice.consent.heading.vendor": "Transcription provider terms",
      "voice.consent.lead": "Read two short phrases aloud so dictation keeps only your voice.",
      "voice.consent.limitExpiry": "Profiles expire after {n} months without use.",
      "voice.consent.limitProfiles": "Up to {n} voice profiles.",
      "voice.consent.limitSamples": "Up to {n} samples per profile.",
      "voice.consent.loadFailed": "We couldn't load the privacy disclosure. Check your connection and try again.",
      "voice.consent.loading": "Loading privacy disclosure…",
      "voice.consent.noDetails": "No additional privacy details are available.",
      "voice.consent.stale": "The privacy disclosure changed. Review and confirm the updated terms to continue.",
      "voice.consent.title": "Set up Voice Lock",
      "voice.consent.version": "Consent version {version}",
      "voice.consent.zeroRetention": "Zero-retention mode",
      "voice.currentOther": "Radient speech-to-text is on, but DeepSeek Harness is using {provider} for dictation.",
      "voice.defaultChanged": "Default voice profile changed.",
      "voice.defaultFailed": "Couldn't change the default voice profile. Try again.",
      "voice.error.clipped": "That was too loud for your microphone. Move back a little and try again.",
      "voice.error.consentStale": "The privacy disclosure changed. Review and confirm the updated terms to continue.",
      "voice.error.generic": "Voice calibration failed. Check your microphone and try again.",
      "voice.error.invalidAudio": "That recording couldn't be read. Check your microphone and try again.",
      "voice.error.limit": "You've reached the limit of voice profiles. Delete one to add another.",
      "voice.error.lowSnr": "There's too much background noise. Move closer to your microphone or find a quieter spot, then try again.",
      "voice.error.multiSpeaker": "More than one voice was detected. Record on your own in a quiet spot and try again.",
      "voice.error.personalAuth": "Radient speech-to-text needs a personal Radient sign-in. Sign in again to continue.",
      "voice.error.plan": "Voice Lock isn't included in your plan.",
      "voice.error.sampleLimit": "This profile already has the most samples.",
      "voice.error.tooLarge": "That recording was too large to upload. Try a shorter phrase.",
      "voice.error.tooLong": "That was too long. Say the phrase at a natural pace, then stop.",
      "voice.error.tooShort": "That was a little short. Say the full phrase aloud and try again.",
      "voice.errors.network": "We couldn't reach Radient. Check your connection and try again.",
      "voice.mic.back": "Back",
      "voice.mic.deniedBody": "Allow microphone access for this site in your browser, then try again.",
      "voice.mic.deniedBodyDesktop": "Allow microphone access for DeepSeek Harness in your system settings, then try again.",
      "voice.mic.deniedTitle": "Microphone access is blocked.",
      "voice.mic.insecureBody": "Open DeepSeek Harness over a secure connection to set up Voice Lock.",
      "voice.mic.insecureTitle": "This page can't use the microphone.",
      "voice.mic.noneBody": "Connect a microphone, then try again.",
      "voice.mic.noneTitle": "No microphone found.",
      "voice.mic.permissionHint": "Your browser will ask for microphone permission.",
      "voice.mic.processingErrorBody": "Try recording again.",
      "voice.mic.processingErrorTitle": "We couldn't process that recording.",
      "voice.mic.recordingErrorBody": "Try recording again.",
      "voice.mic.recordingErrorTitle": "Recording stopped unexpectedly.",
      "voice.mic.unavailableBody": "Close any app using the microphone, then try again.",
      "voice.mic.unavailableTitle": "The microphone isn't available.",
      "voice.mic.unsupportedBody": "Use DeepSeek Harness Desktop or a current browser to set up Voice Lock.",
      "voice.mic.unsupportedTitle": "This browser can't record audio.",
      "voice.notAuth": "Voice Lock is a speech filter, never an authentication factor.",
      "voice.offDone": "Radient speech-to-text is off. Dictation uses {provider} again.",
      "voice.onDone": "Radient speech-to-text is on for dictation.",
      "voice.profiles.add": "Add profile",
      "voice.profiles.addSample": "Add mic sample",
      "voice.profiles.created": "Voice profile saved.",
      "voice.profiles.default": "Default",
      "voice.profiles.deleteBody": "This deletes {label} and its voice data from your Radient account. This can't be undone.",
      "voice.profiles.deleteBodyOnly": "It's your only profile. If Voice Lock is on, it will be turned off; your Radient speech-to-text setting is unchanged.",
      "voice.profiles.deleteConfirm": "Delete profile",
      "voice.profiles.deleteTitle": "Delete this voice profile?",
      "voice.profiles.deleted": "Voice profile deleted.",
      "voice.profiles.editLabel": "Edit label",
      "voice.profiles.empty": "No voice profile yet",
      "voice.profiles.emptyBody": "Set up a voice profile to turn Voice Lock on. You'll read two short phrases.",
      "voice.profiles.expires": "Expires {date}",
      "voice.profiles.fallbackLabel": "Voice profile {n}",
      "voice.profiles.labelLabel": "Profile label",
      "voice.profiles.lastUsed": "Last used {date}",
      "voice.profiles.limit": "You've reached the limit of {n} voice profiles. Delete one to add another.",
      "voice.profiles.loadFailed": "We couldn't load your voice profiles.",
      "voice.profiles.loading": "Loading voice profiles",
      "voice.profiles.neverUsed": "Never used",
      "voice.profiles.renameSave": "Save label",
      "voice.profiles.renamed": "Profile label updated.",
      "voice.profiles.sampleLimit": "This profile already has the most samples ({n}).",
      "voice.profiles.sensitivityTitle": "Sensitivity for {label}",
      "voice.profiles.setup": "Set up Voice Lock",
      "voice.profiles.setupTime": "Takes about 30 seconds.",
      "voice.profiles.test": "Test mic",
      "voice.profiles.titleMany": "Voice profiles",
      "voice.profiles.titleOne": "Voice profile",
      "voice.profiles.useForDictation": "Use {label} for dictation",
      "voice.providerFailed": "Couldn't switch your dictation provider. Try again.",
      "voice.providerFallback": "your previous dictation provider",
      "voice.providerName": "Radient speech-to-text",
      "voice.providerUnknown": "DeepSeek Harness isn't reporting the selected provider.",
      "voice.record.canStop": "You can stop now.",
      "voice.record.cancel": "Cancel",
      "voice.record.checking": "Checking audio…",
      "voice.record.elapsed": "{s} s",
      "voice.record.gotIt": "Got it",
      "voice.record.keepGoing": "Keep going…",
      "voice.record.label": "Profile label",
      "voice.record.labelDefault": "My voice",
      "voice.record.listening": "Listening…",
      "voice.record.max": "30 s max",
      "voice.record.minHelp": "Speak naturally for about 5–8 seconds, then stop.",
      "voice.record.normalInstruction": "Say this aloud in your normal voice.",
      "voice.record.notAuth": "Voice Lock is a speech filter, never an authentication factor.",
      "voice.record.overview": "Set up Voice Lock and record two short clips.",
      "voice.record.phraseNormal": "Look through this workspace and tell me which changes still need a review.",
      "voice.record.phraseQuiet": "Summarize the notes from this afternoon and tell me what needs attention before tomorrow morning.",
      "voice.record.phraseSample": "Show the recent updates for this workspace and highlight anything that still needs a decision.",
      "voice.record.quietInstruction": "Lean back slightly and say this a little more quietly.",
      "voice.record.quietOptional": "Now record the quieter clip to finish your voice profile.",
      "voice.record.recordQuiet": "Record quieter clip",
      "voice.record.requesting": "Waiting for microphone permission…",
      "voice.record.retakeQuiet": "Retake quieter clip",
      "voice.record.retry": "Try again",
      "voice.record.save": "Save voiceprint",
      "voice.record.saveFailed": "Radient couldn't save your voice profile. Try again.",
      "voice.record.savedBoth": "Both recordings are ready.",
      "voice.record.savedBothBody": "You can retake the quieter recording or save your profile now.",
      "voice.record.savedNormal": "Your normal recording is saved in memory.",
      "voice.record.saving": "Saving your voice profile…",
      "voice.record.secondsReadout": "{s} seconds recorded. Aim for 5 to 8 seconds.",
      "voice.record.start": "Start recording",
      "voice.record.step.consent": "Step 1 of 3 · Consent",
      "voice.record.step.normal": "Step 2 of 3 · Normal voice",
      "voice.record.step.quiet": "Step 3 of 3 · Quieter voice",
      "voice.record.stop": "Done speaking",
      "voice.record.tooShort": "That was a little short. Say the full phrase aloud and try again.",
      "voice.sample.added": "Mic sample added.",
      "voice.sample.failed": "Couldn't add this mic sample. Try again.",
      "voice.sample.lead": "Record with the microphone you want this profile to recognize.",
      "voice.sample.title": "Add mic sample",
      "voice.sensitivity.failed": "Couldn't save sensitivity. Try again.",
      "voice.sensitivity.help.relaxed": "Easier to match in noisier environments.",
      "voice.sensitivity.help.standard": "Balanced matching for everyday desk and room environments.",
      "voice.sensitivity.help.strict": "Tighter matching. Your own voice may be rejected more often.",
      "voice.sensitivity.relaxed": "Relaxed",
      "voice.sensitivity.standard": "Standard",
      "voice.sensitivity.strict": "Strict",
      "voice.speechUnavailable": "Dictation isn't turned on in DeepSeek Harness.",
      "voice.speechUnavailableHelp": "Enable Voice Input in Plugins, then come back here.",
      "voice.tab": "Speech to text",
      "voice.test.again": "Test again",
      "voice.test.cancel": "Cancel",
      "voice.test.checking": "Checking your voice…",
      "voice.test.details": "Details",
      "voice.test.done": "Done",
      "voice.test.effectiveThreshold": "Effective threshold {threshold}",
      "voice.test.failClosedNote": "With your current setting, this dictation would be blocked.",
      "voice.test.failed": "Couldn't test your microphone. Try again.",
      "voice.test.lead": "Say a quick sentence. Voice Lock will check whether it matches {label}.",
      "voice.test.matched": "Matched your voice",
      "voice.test.matchedBody": "Voice Lock would keep this dictation.",
      "voice.test.notMatched": "Didn't match your voice",
      "voice.test.notMatchedBody": "Voice Lock wouldn't keep this dictation. Try again in a quiet spot. If you've changed microphones, add a mic sample.",
      "voice.test.score": "Match score {score}",
      "voice.test.snr": "SNR {snr} dB",
      "voice.test.start": "Start test",
      "voice.test.threshold": "Threshold {threshold}",
      "voice.test.title": "Test your microphone",
      "voice.test.voiced": "Voiced {seconds} s",
      "voice.record.maxSeconds": "{s} s max",
      "voice.test.hint": "Record 2 to 5 seconds, then stop.",
      "voice.test.readout": "{s} seconds recorded.",
      "voice.failClosed": "If Voice Lock can't match your voice, dictation is blocked.",
      "voice.currentProviderLine": "Current DSH dictation provider: {provider}",
      "voice.profiles.count.one": "1 voice profile",
      "voice.profiles.count.other": "{n} voice profiles",
      "account.signInAgain": "Sign in again",
      "account.signOut.residual": "The current access token stays valid until it expires. Disconnecting tools only ends them in this DeepSeek Harness; revoke access in Radient Console to end it elsewhere.",
      "hub.org.teamPlanTitle": "The {org} private hub is part of the Team plan.",
      "hub.org.teamPlanBody": "Share agents, skills, and teams privately with your organization.",
      "hub.org.viewTeamPlan": "View Team plan",
      "hub.org.noAccess": "You don't have access to {org}'s private hub.",
      "hub.org.askAdmin": "Ask an organization owner or admin to upgrade.",
      "voice.record.discardTitle": "Stop setting up Voice Lock?",
      "voice.record.discardBody": "Your recordings won't be saved.",
      "voice.record.keepRecording": "Keep recording",
      "voice.record.discard": "Discard recordings",
      "voice.record.back": "Back",
      "voice.record.retakeNormal": "Retake normal clip",
      "guard.tab": "Guard",
      "guard.intro": "Radient Guard is an optional, per-organization telemetry program for DeepSeek Harness. This tab is separate from the Guard tools your agent can connect in Tools. Sharing needs your consent here and, separately, the sharing switch once consent is active.",
      "guard.loading": "Checking Radient Guard status…",
      "guard.loadingAction": "Checking…",
      "guard.refresh": "Check status",
      "guard.openConsole": "Open Guard in Radient Console",
      "guard.unknownOrg": "your organization",
      "guard.error.loadTitle": "Couldn't check Radient Guard.",
      "guard.error.loadBody": "Guard status couldn't be loaded. Check your connection and try again.",
      "guard.error.load": "Couldn't check Radient Guard status.",
      "guard.error.consent": "Guard could not record your choice. Try again.",
      "guard.error.share": "Guard could not change the sharing switch. Try again.",
      "guard.error.stop": "Guard could not stop sharing. Try again.",
      "guard.unavailable.title": "Radient Guard isn't available for this organization.",
      "guard.unavailable.body": "Guard may be turned off, or this account may not have access. An organization owner or admin can check in Radient Console.",
      "guard.orgOff.title": "Radient Guard is off for {org}.",
      "guard.orgOff.body": "An organization owner or admin can turn it on in Radient Console.",
      "guard.lapsed.title": "Radient Guard needs an active Team plan for {org}.",
      "guard.lapsed.body": "The organization's Team plan has lapsed. Ask an owner or admin to renew it, or open Radient Console to view the plan.",
      "guard.membership.title": "Your membership in {org} has ended.",
      "guard.membership.body": "Guard sharing is stopped for this account. Ask an organization owner or admin if you need access again.",
      "guard.stopped.title": "You stopped sharing Guard stats.",
      "guard.stopped.body": "Nothing from this computer is being shared. Check Guard status again if you want to share.",
      "guard.stopped.serverTitle": "Guard sharing was stopped for this computer.",
      "guard.stopped.serverBody": "DeepSeek Harness is no longer sending Guard telemetry from this computer. Check status to see whether sharing can resume.",
      "guard.unknown.title": "Guard status hasn't loaded yet.",
      "guard.unknown.body": "Check status to see whether your organization uses Guard.",
      "guard.prompt.title": "Share Guard stats with {org}?",
      "guard.prompt.wouldSend": "From this computer, for new turns you start in DeepSeek Harness after you turn sharing on, Guard would send:",
      "guard.prompt.never": "Never sent: file paths, commands, prompts, code, model output or tool arguments.",
      "guard.prompt.inProgress": "A turn already in progress when sharing is turned on is never included.",
      "guard.prompt.onlyTrace": "This version of DeepSeek Harness only sends step-by-step task timing (trace_detail). It doesn't collect the other families listed above.",
      "guard.prompt.v1": "This version has no per-session picker and no on-device content check yet. While sharing is on, every new turn on this computer is included, including a new turn in an already-open session. A turn already in progress when sharing is turned on is never included.",
      "guard.prompt.whoSees": "Who sees what",
      "guard.prompt.whoSeesBody": "The 5-person minimum for aggregate event and report charts does not apply to safety diagnostics. If you share timing with admins, they can see how long each step took, along with your name and email, but not the content of the steps. If you also share safety signals on that computer, admins and assistants they authorize to read diagnostics can see eligible approval counts and wait times for the workspace and for you by name. Neither can see your private AI review.",
      "guard.prompt.dontShare": "Don't share",
      "guard.prompt.keepCurrent": "Keep current",
      "guard.prompt.decideLater": "Decide later",
      "guard.prompt.share": "Share",
      "guard.prompt.shareNew": "Share the new items",
      "guard.prompt.dismissed": "Nothing is shared. You can review the offer again or check status later.",
      "guard.prompt.dismissedWidened": "You're still sharing only what you already agreed to. You can review the offer again or check status later.",
      "guard.prompt.reviewAgain": "Review Guard offer",
      "guard.scope.new": "New",
      "guard.scope.decisions": "Guardrail results: whether each check allowed, asked or blocked, and the rule type",
      "guard.scope.taskTime": "Task time, in ranges such as 5–15 min",
      "guard.scope.reviewCycles": "Review rounds per change, and whether it merged or closed",
      "guard.scope.reports": "Reports you choose to send from settings, such as a suspected exposed key, too much blocking, or another issue. In aggregate charts, {org} admins see counts only for report kinds that at least 5 people sent that day. No one at {org} can open your report. Radient staff open a report only when you ask us for help with it or the law requires it.",
      "guard.scope.traceDetail": "Step-by-step relative timing of your tasks, without content (kept 14 days)",
      "guard.scope.adminShare": "Let {org} admins see your step-by-step task timing with your name and email, but without your computer ID or the exact time the trace was recorded",
      "guard.scopeShort.decisions": "Guardrail results",
      "guard.scopeShort.taskTime": "task time",
      "guard.scopeShort.reviewCycles": "review rounds",
      "guard.scopeShort.reports": "reports",
      "guard.scopeShort.traceDetail": "step-by-step timing",
      "guard.scopeShort.adminShare": "admin sharing",
      "guard.reason.newOrg": "{org} turned on Radient Guard.",
      "guard.reason.widened": "{org} wants to collect more: {scopes}. Until you choose, Guard keeps sharing only what you already agreed to.",
      "guard.reason.reactivated": "{org} turned Radient Guard back on. Nothing is shared until you choose again.",
      "guard.reason.planGap": "{org}'s Team plan lapsed and restarted, so Guard needs your answer again. Nothing is shared until you choose.",
      "guard.reason.newDevice": "This is a new computer for your Radient account. You choose per computer, so choose for this one.",
      "guard.reason.rejoined": "You rejoined {org}. Your earlier answer ended when you left, so choose again.",
      "guard.reason.unknown": "Review what {org} is asking to share through Guard.",
      "guard.sharing.titleOn": "DeepSeek Harness is sharing Guard telemetry with {org}",
      "guard.sharing.titleOff": "You've allowed Guard to share with {org}",
      "guard.sharing.sub": "DeepSeek Harness shares Guard telemetry from this computer only after you turn the switch below on.",
      "guard.sharing.on": "Sharing is on for new DeepSeek Harness turns.",
      "guard.sharing.off": "Sharing is off for new DeepSeek Harness turns.",
      "guard.sharing.switchLabel": "Share new DeepSeek Harness turns",
      "guard.sharing.switchDesc": "Includes new turns that start while this switch is on. A turn already in progress is never included.",
      "guard.sharing.v1": "This version has no per-session picker and no on-device content check. Every new turn is included while the switch is on, including a new turn in an already-open session. A turn already in progress when sharing is turned on is never included.",
      "guard.sharing.scopeNote": "The switch applies to new turns on this computer. Stop sharing ends your consent for all your computers.",
      "guard.sharing.onlyTrace": "This version collects only step-by-step task timing (trace_detail), not the other scope families.",
      "guard.sharing.scopes": "Scopes you allowed: {scopes}.",
      "guard.sharing.pendingNone": "No traces waiting to send.",
      "guard.sharing.pending.one": "1 trace waiting to send",
      "guard.sharing.pending.other": "{n} traces waiting to send",
      "guard.sharing.stop": "Stop sharing",
      "guard.sharing.noTrace": "This consent does not include step-by-step timing (trace_detail), so DeepSeek Harness cannot send Guard traces. An organization owner or admin can widen the Guard offer in Radient Console; check status here afterwards to answer it.",
      "guard.stop.title": "Stop sharing with {org}?",
      "guard.stop.body": "This also stops sharing from other computers. Guard stops sending from all your computers now and deletes your step-by-step timing. Copies in backups are gone within 31 days. Other records you already sent stay until they expire: raw stats after 90 days, released totals and reports after 180 days. Past totals that included you stay published. They never show you on your own.",
      "guard.stop.bodyNoTrace": "This also stops sharing from other computers. Guard stops sending from all your computers now. Other records you already sent stay until they expire: raw stats after 90 days, released totals and reports after 180 days. Past totals that included you stay published. They never show you on your own.",
      "guard.stop.confirm": "Stop sharing",
      "guard.stop.keep": "Keep sharing",
      "guard.announce.shared": "Guard consent recorded for {org}.",
      "guard.announce.sharingOn": "Sharing is on for new DeepSeek Harness turns.",
      "guard.announce.sharingOff": "Sharing is off for new DeepSeek Harness turns.",
      "guard.announce.stopped": "Guard sharing stopped. Nothing from this computer is being shared."
    }

    // v1 ships the English source dictionary only. A missing zh dictionary
    // falls back through the locale service's built-in en fallback, so no raw
    // keys appear for other active locales.

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const t = ctx.locale.bind('radient')
        ctx.effect(function () {
          return ctx.locale.register('radient', { en: EN })
        }, 'radient: dictionaries')

        function RadientSection(props) {
          return h(RadientSettings, Object.assign({}, props, {
            getLocale: function () {
              try {
                const snapshot = ctx.locale.getSnapshot()
                return snapshot && snapshot.active
              } catch (cause) {
                return undefined
              }
            },
          }))
        }

        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({
            name: 'settings.section',
            id: 'radient',
            order: 25,
            label: function () { return t('nav') },
            locale: 'radient',
          }, RadientSection)
        })

        // Optional monochrome navigation icon addressed by the same id. The
        // settings shell renders currentColor SVG inside its nav row.
        ctx.slots.inject('settings.section.icon', function () {
          return ctx.slots.register({
            name: 'settings.section.icon',
            id: 'radient',
            order: 25,
            label: function () { return t('nav') },
          }, RadientIcon)
        })
      },
    }
  },
  })

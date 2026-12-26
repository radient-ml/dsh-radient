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

    // Cross-cutting Host error codes whose meaning is stable across every
    // surface. Domain-specific codes (voice samples, Hub permissions, Guard
    // consent) are handled by voiceErrorKey/hubErrorText before this runs so
    // their context-specific copy still wins; unknown codes keep serverMessage.
    const ERROR_CODE_KEYS = {
      sign_in_required: 'errors.signInRequired',
      unauthorized: 'errors.signInRequired',
      forbidden: 'errors.forbidden',
      quota_exceeded: 'errors.quotaExceeded',
      rate_limited: 'errors.rateLimited',
      timeout: 'errors.timeout',
      network_error: 'errors.network',
      service_unavailable: 'errors.serviceUnavailable',
      method_not_allowed: 'errors.methodNotAllowed',
      internal_error: 'errors.internalError',
      request_failed: 'errors.requestFailed',
      invalid_request: 'errors.invalidRequest',
      invalid_body: 'errors.invalidRequest',
      invalid_json: 'errors.invalidRequest',
    }

    function errorText(error, t, fallbackKey) {
      if (error && typeof error === 'object') {
        if (error.code === 'network') return t('errors.network')
        if (error.code === 'bad_response' || error.code === 'not_found') return t('errors.badResponse')
        if (typeof error.code === 'string' && Object.prototype.hasOwnProperty.call(ERROR_CODE_KEYS, error.code)) {
          return t(ERROR_CODE_KEYS[error.code])
        }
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
        // Pin the Gregorian calendar so ar-SA/ar-* default Islamic calendars never
        // rewrite billing/trial dates into a different era/year numbering.
        const opts = Object.assign({ day: 'numeric', month: 'long', year: 'numeric' }, options || {}, { calendar: 'gregory' })
        return new Intl.DateTimeFormat(locale || undefined, opts).format(date)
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

    // <i18n-core:start>
    // Generated from i18n/core.mjs by scripts/i18n-build.mjs — edit i18n/core.mjs instead.
    const RadientI18n = (function () {
        const RADIENT_LOCALE_CODES = Object.freeze(['en', 'fr', 'es', 'zh-CN', 'ru', 'vi', 'ur', 'hi', 'ko', 'ar', 'pt', 'uk'])

        const RADIENT_TARGET_CODES = Object.freeze(RADIENT_LOCALE_CODES.filter(function (code) { return code !== 'en' }))

        const RADIENT_ENDONYMS = Object.freeze({
          en: 'English',
          fr: 'Français',
          es: 'Español',
          'zh-CN': '简体中文',
          ru: 'Русский',
          vi: 'Tiếng Việt',
          ur: 'اردو',
          hi: 'हिन्दी',
          ko: '한국어',
          ar: 'العربية',
          pt: 'Português',
          uk: 'Українська',
        })

        const RADIENT_LOCALE_STORAGE_KEY = 'dsh-radient.locale'

        // Match only locales Radient actually ships. Returns null for unsupported tags
        // (including Traditional Chinese and app-only languages like German/Japanese)
        // so callers can distinguish "explicitly supported" from "fell back to English".
        function matchRadientLocaleTag(tag) {
          if (typeof tag !== 'string') return null
          const cleaned = tag.trim().replace(/_/g, '-')
          if (!cleaned) return null
          const lower = cleaned.toLowerCase()

          // DSH's Chinese active tag is 'zh' (Simplified Chinese in DSH's catalog).
          // Traditional Chinese (Hant script or TW/HK/MO region) is not one of our 12
          // locales, so do not silently serve Simplified Chinese to Traditional users.
          if (lower === 'zh') return 'zh-CN'
          if (lower.indexOf('zh-') === 0) {
            const parts = lower.split('-')
            const traditional = parts.indexOf('hant') !== -1 ||
              parts.slice(1).some(function (part) { return part === 'tw' || part === 'hk' || part === 'mo' })
            return traditional ? null : 'zh-CN'
          }

          for (let i = 0; i < RADIENT_LOCALE_CODES.length; i += 1) {
            if (RADIENT_LOCALE_CODES[i].toLowerCase() === lower) return RADIENT_LOCALE_CODES[i]
          }
          const primary = lower.split('-')[0]
          if (RADIENT_LOCALE_CODES.indexOf(primary) !== -1) return primary
          return null
        }

        function normalizeRadientLocale(tag) {
          return matchRadientLocaleTag(tag) || 'en'
        }

        function resolveEffectiveRadientLocale(dshActiveTag, overrideTag) {
          if (typeof overrideTag === 'string') {
            const choice = overrideTag.trim()
            if (choice && choice.toLowerCase() !== 'auto') {
              const matched = matchRadientLocaleTag(choice)
              if (matched) return matched
            }
          }
          return normalizeRadientLocale(dshActiveTag)
        }

        function radientTextDirection(code) {
          const normalized = normalizeRadientLocale(code)
          return normalized === 'ar' || normalized === 'ur' ? 'rtl' : 'ltr'
        }

        // Arabic UI uses Latin digits (0-9) for prices, quotas and counts so numerals
        // stay aligned with billing figures; pair with calendar: 'gregory' in date formatters.
        function radientIntlTag(code) {
          const normalized = normalizeRadientLocale(code)
          return normalized === 'ar' ? 'ar-u-nu-latn' : normalized
        }

        function radientBcp47Lang(code) {
          return normalizeRadientLocale(code)
        }

        // Same replacement semantics as DSH LocaleRuntime.translate: /\{(\w+)\}/g and
        // untouched match text when a parameter name is absent.
        function interpolateTemplate(template, params) {
          if (typeof template !== 'string') return ''
          if (params === null || params === undefined) return template
          return template.replace(/\{(\w+)\}/g, function (match, name) {
            return name in Object(params) ? String(params[name]) : match
          })
        }

        function dictLookup(dicts, code, key) {
          if (!dicts || typeof dicts !== 'object') return undefined
          const primary = dicts[code]
          if (primary && typeof primary === 'object' && typeof primary[key] === 'string') return primary[key]
          const normalized = normalizeRadientLocale(code)
          if (normalized !== code) {
            const alt = dicts[normalized]
            if (alt && typeof alt === 'object' && typeof alt[key] === 'string') return alt[key]
          }
          return undefined
        }

        function lookupRadientString(dicts, code, key, params) {
          let value = dictLookup(dicts, code, key)
          if (typeof value !== 'string') {
            const en = dicts && dicts.en
            value = en && typeof en === 'object' && typeof en[key] === 'string' ? en[key] : undefined
          }
          const resolved = typeof value === 'string' ? value : String(key)
          return params !== undefined ? interpolateTemplate(resolved, params) : resolved
        }

        function pluralCategoryFor(code, n) {
          const num = Number(n)
          try {
            if (typeof Intl !== 'undefined' && typeof Intl.PluralRules === 'function') {
              return new Intl.PluralRules(radientIntlTag(code)).select(num)
            }
          } catch (cause) { /* fall through to English binary rule */ }
          return num === 1 ? 'one' : 'other'
        }

        function pluralCategoriesFor(code) {
          try {
            if (typeof Intl !== 'undefined' && typeof Intl.PluralRules === 'function') {
              return new Intl.PluralRules(code).resolvedOptions().pluralCategories.slice()
            }
          } catch (cause) { /* fall through */ }
          return ['one', 'other']
        }

        // Flat CLDR-suffix lookup. Never prefers .one for counts whose English rule is
        // not 'one', and never leaks a raw dotted key while the English family exists.
        function lookupRadientPlural(dicts, code, base, n) {
          const targetCode = (dicts && dicts[code]) ? code : normalizeRadientLocale(code)
          const targetDict = dicts && dicts[targetCode] && typeof dicts[targetCode] === 'object' ? dicts[targetCode] : null
          const enDict = dicts && dicts.en && typeof dicts.en === 'object' ? dicts.en : null
          const cat = pluralCategoryFor(targetCode, n)
          const enCat = pluralCategoryFor('en', n)
          const candidates = [
            [targetDict, base + '.' + cat],
            [targetDict, base + '.' + enCat],
            [targetDict, base + '.other'],
            [enDict, base + '.' + enCat],
            [enDict, base + '.other'],
          ]
          for (let i = 0; i < candidates.length; i += 1) {
            const dict = candidates[i][0]
            const key = candidates[i][1]
            if (dict && typeof dict[key] === 'string' && dict[key]) {
              return interpolateTemplate(dict[key], { n: n })
            }
          }
          return lookupRadientString(dicts, targetCode, base + '.other', { n: n })
        }

        function makeRadientTranslator(dicts, code) {
          const normalizedCode = normalizeRadientLocale(code)
          function t(key, params) {
            return lookupRadientString(dicts, normalizedCode, key, params)
          }
          t.localeCode = normalizedCode
          return t
        }

        // t.localeCode is attached by makeRadientTranslator. Plain DSH-bound functions
        // (or test stubs) lack it and safely default to 'en'.
        function pluralWithDicts(dicts, t, base, n) {
          const code = t && typeof t.localeCode === 'string' && t.localeCode ? t.localeCode : 'en'
          return lookupRadientPlural(dicts, code, base, n)
        }

        // Storage is injected so this stays pure in Node and inside the client factory.
        function readStoredRadientLocaleOverride(storage) {
          if (!storage || typeof storage.getItem !== 'function') return 'auto'
          try {
            const raw = storage.getItem(RADIENT_LOCALE_STORAGE_KEY)
            if (typeof raw !== 'string' || !raw.trim() || raw.trim().toLowerCase() === 'auto') return 'auto'
            return matchRadientLocaleTag(raw) || 'auto'
          } catch (cause) {
            return 'auto'
          }
        }
      return {
    RADIENT_LOCALE_CODES: RADIENT_LOCALE_CODES,
    RADIENT_TARGET_CODES: RADIENT_TARGET_CODES,
    RADIENT_ENDONYMS: RADIENT_ENDONYMS,
    RADIENT_LOCALE_STORAGE_KEY: RADIENT_LOCALE_STORAGE_KEY,
    matchRadientLocaleTag: matchRadientLocaleTag,
    normalizeRadientLocale: normalizeRadientLocale,
    resolveEffectiveRadientLocale: resolveEffectiveRadientLocale,
    radientTextDirection: radientTextDirection,
    radientIntlTag: radientIntlTag,
    radientBcp47Lang: radientBcp47Lang,
    interpolateTemplate: interpolateTemplate,
    lookupRadientString: lookupRadientString,
    pluralCategoryFor: pluralCategoryFor,
    pluralCategoriesFor: pluralCategoriesFor,
    lookupRadientPlural: lookupRadientPlural,
    makeRadientTranslator: makeRadientTranslator,
    pluralWithDicts: pluralWithDicts,
    readStoredRadientLocaleOverride: readStoredRadientLocaleOverride,
      }
    })()
    // <i18n-core:end>

    function plural(t, base, n) {
      return RadientI18n.pluralWithDicts(RADIENT_LOCALES, t, base, n)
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

    const TOOL_ORDER = ['bridge', 'vault', 'guard', 'hub', 'pass', 'maps']
    const TOOL_SCOPES = {
      bridge: ['bridge:read', 'bridge:write', 'bridge:manage'],
      vault: ['vault:read'],
      guard: ['guard:read'],
      hub: ['hub:read', 'hub:write'],
      pass: ['pass:read'],
      maps: ['maps:read'],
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
      'maps:read': 'tools.scope.maps.read',
    }
    const TOOL_DEFS = [
      { id: 'bridge', name: 'tools.tool.bridge.name', desc: 'tools.tool.bridge.desc', team: true },
      { id: 'vault', name: 'tools.tool.vault.name', desc: 'tools.tool.vault.desc', team: true },
      { id: 'guard', name: 'tools.tool.guard.name', desc: 'tools.tool.guard.desc', team: true },
      { id: 'hub', name: 'tools.tool.hub.name', desc: 'tools.tool.hub.desc', team: false },
      { id: 'pass', name: 'tools.tool.pass.name', desc: 'tools.tool.pass.desc', team: false },
      { id: 'maps', name: 'tools.tool.maps.name', desc: 'tools.tool.maps.desc', team: false },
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
.rd-lang-picker { display: inline-flex; align-items: center; gap: 8px; min-width: 0; }
.rd-lang-label { font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }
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
.rd-code { direction: ltr; unicode-bidi: isolate; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); overflow-wrap: anywhere; }
.rd-pre { direction: ltr; unicode-bidi: isolate; margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; max-height: 240px; overflow: auto; padding: 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-primary); }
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
      if (raw === 'maps_grant_scope_mismatch') return t('tools.reason.mapsGrantMismatch')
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
      const scopeChanged = scopes.join(' ') !== scopesForTools(saved).join(' ')
      const canRevertPermissions = tools.canRevertPermissions === true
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

      // Combined single-click Save & Authorize: configure scopes and immediately
      // start OAuth in the same user gesture so `/mcp` is never parked offline
      // waiting for a second click. Revert stays available until consent lands.
      async function saveAndAuthorize() {
        if (busy) return
        const popup = isDesktopShell() ? null : openBrowserPopup()
        setPhase('saving')
        setError(null)
        try {
          await apiRequest('tools/configure', 'POST', { enabledTools: selected })
          if (mountedRef.current) setPhase('starting')
          const value = await apiRequest('tools/start', 'POST', { openExternal: Boolean(isDesktopShell()) })
          if (value && typeof value.authorizationUrl === 'string' && value.authorizationUrl) {
            if (value.browserOpened !== true) { openBrowserUrl(value.authorizationUrl, popup) }
            else { discardBrowserPopup(popup) }
          } else {
            discardBrowserPopup(popup)
          }
          await refreshState()
        } catch (err) {
          discardBrowserPopup(popup)
          if (mountedRef.current) setError(err)
          try { await refreshState() } catch (cause) {}
        } finally {
          if (mountedRef.current) setPhase('idle')
        }
      }

      async function revertPermissions() {
        if (busy) return
        setPhase('reverting')
        setError(null)
        try {
          const body = { revertPermissions: true }
          if (auth && auth.id) body.attemptId = String(auth.id)
          await apiRequest('tools/cancel', 'POST', body)
          await refreshState()
          announce(t('tools.revertedPermissions'))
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
          const result = await apiRequest('tools/cancel', 'POST', body)
          await refreshState()
          announce(result && result.revertedPermissions === true ? t('tools.revertedPermissions') : t('tools.cancelled'))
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
      if (status === 'maps_grant_scope_mismatch') {
        statusMeta = { dot: 'rd-dot-error', title: t('tools.status.mapsGrantMismatch'), body: t('tools.status.mapsGrantMismatchBody') }
      } else if (pendingAuth) {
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
            : phase === 'reverting'
              ? t('common.working')
              : null

      let primary = null
      let secondary = null
      if (status === 'maps_grant_scope_mismatch') {
        primary = h('button', {
          type: 'button', className: 'rd-btn rd-btn-primary', disabled: !!busy,
          onClick: function () { setDisconnectError(null); setConfirmDisconnect(true) },
        }, t('tools.disconnect'))
      } else if (pendingAuth) {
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
      } else if (dirty && scopeChanged) {
        primary = h('button', { type: 'button', className: 'rd-btn rd-btn-primary', disabled: !!busy, onClick: saveAndAuthorize }, buttonLabel || t('tools.saveAndAuthorize'))
        secondary = h('button', { type: 'button', className: 'rd-btn rd-btn-sm', disabled: !!busy, onClick: configure }, t('tools.save'))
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
                h('span', { className: 'rd-small' }, scopeChanged ? t('tools.scopeChangeWarning') : t('tools.selectionChangedBody'))
              )
            : null,
          h('ul', { className: 'rd-list' }, toolRows),
          scopeDetails,
          h('div', { className: 'rd-actions' },
            primary,
            secondary,
            canRevertPermissions && status !== 'connected'
              ? h('button', { type: 'button', className: 'rd-btn rd-btn-sm', disabled: !!busy, onClick: revertPermissions }, buttonLabel || t('tools.revertPermissions'))
              : null,
            (connected || tools.registered === true) && !pendingAuth && status !== 'maps_grant_scope_mismatch'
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

    function RadientSettings({ t, getLocale, radientLocaleCode, radientLang, radientDir, localeChoice, onLocaleChoiceChange }) {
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

      const rootLang = radientLang || radientLocaleCode || 'en'
      const rootDir = radientDir || 'ltr'
      const currentChoice = localeChoice || 'auto'
      const languageOptions = [h('option', { key: 'auto', value: 'auto' }, t('common.languageAuto'))].concat(
        RadientI18n.RADIENT_LOCALE_CODES.map(function (code) {
          // Endonyms name each language in itself so a speaker who cannot read
          // the current UI language can still find theirs. lang/dir on option
          // give assistive tech and font shaping the right locale for the label.
          return h('option', {
            key: code,
            value: code,
            lang: code,
            dir: RadientI18n.radientTextDirection(code),
          }, RadientI18n.RADIENT_ENDONYMS[code])
        })
      )

      // Modals render in-tree (no portal), so lang/dir on .rd-root inherit to
      // dialogs and inherit CSS direction for RTL mirroring automatically.
      return h('div', { className: 'rd-root', lang: rootLang, dir: rootDir },
        h('style', null, CSS),
        h('div', { className: 'rd-shell' },
          h('div', { className: 'rd-head' },
            h('h2', { className: 'rd-title' }, t('nav')),
            h('div', { className: 'rd-head-actions' },
              h('label', { className: 'rd-lang-picker' },
                h('span', { className: 'rd-lang-label' }, t('common.language')),
                h('select', {
                  className: 'rd-select',
                  'aria-label': t('common.language'),
                  value: currentChoice,
                  onChange: function (event) {
                    if (typeof onLocaleChoiceChange === 'function') onLocaleChoiceChange(event.target.value)
                  },
                }, languageOptions)
              ),
              state && signedIn
                ? [
                    h(ExternalLink, { key: 'console', t: t, href: links.console }, t('header.console')),
                    h('button', {
                      key: 'reload',
                      type: 'button',
                      className: 'rd-linkbtn',
                      disabled: reloading,
                      'aria-label': t('header.reloadAria'),
                      onClick: handleReload,
                    }, reloading ? t('common.refreshing') : t('header.reload')),
                  ]
                : null
            )
          ),
          mainBlock
        ),
        h('div', { className: 'rd-sr', role: 'status', 'aria-live': 'polite' }, live.msg)
      )
    }

    // ---------------------------------------------------------------------
    // Locale dictionary (English source; keys are stable dotted identifiers)
    // ---------------------------------------------------------------------

    // <i18n-dictionaries:start>
    // Generated from i18n/locales/*.json by scripts/i18n-build.mjs — edit i18n/locales/*.json instead.
    const RADIENT_LOCALES = {
      "en": {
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
        "common.language": "Language",
        "common.languageAuto": "Automatic (follow app language)",
        "common.working": "Working…",
        "errors.badResponse": "Radient returned an unexpected response. Try again.",
        "errors.generic": "We couldn't read your Radient session. Try again.",
        "errors.network": "We couldn't reach Radient. Check your connection and try again.",
        "errors.signInRequired": "Sign in to Radient again to continue.",
        "errors.forbidden": "Radient did not allow this action.",
        "errors.quotaExceeded": "This Radient account is out of credits.",
        "errors.rateLimited": "Radient is rate limiting requests. Wait a moment and try again.",
        "errors.timeout": "Radient did not respond in time.",
        "errors.serviceUnavailable": "Radient is temporarily unavailable. Try again.",
        "errors.methodNotAllowed": "That action is not supported here. Refresh and try again.",
        "errors.internalError": "Radient couldn't complete that request. Try again.",
        "errors.requestFailed": "Radient couldn't complete that request. Try again.",
        "errors.invalidRequest": "Radient refused the request. Check your input and try again.",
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
        "tools.scope.maps.read": "Find places and routes on Google Maps (billed per call)",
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
        "tools.tool.maps.desc": "Let your agent find places, routes and maps on Google Maps. Billed per call from your Radient credit balance at Google's rates. Results appear on screen and are marked not to be read aloud.",
        "tools.tool.maps.name": "Radient Maps",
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
        "guard.announce.stopped": "Guard sharing stopped. Nothing from this computer is being shared.",
        "tools.saveAndAuthorize": "Save & Authorize",
        "tools.scopeChangeWarning": "Changing tool-group permissions requires Radient OAuth re-authorization (including Google Maps when Maps is selected) and briefly reconnects Team Bridge and Agent Hub as well as Maps. You can revert permissions to restore your previous selection without a browser prompt.",
        "tools.revertPermissions": "Revert permissions",
        "tools.revertedPermissions": "Previous tool permissions restored.",
        "tools.status.mapsGrantMismatch": "Maps grant mismatch",
        "tools.status.mapsGrantMismatchBody": "Google Maps tools are still present on your Radient grant while Maps is turned off. They are blocked in DeepSeek Harness; disconnect Radient tools to clear the stored grant immediately, or re-authorize without Maps.",
        "tools.reason.mapsGrantMismatch": "Maps tools are blocked until you disconnect or re-authorize."
      },
      "fr": {
        "a11y.opensInConsole": "(s’ouvre dans Radient Console)",
        "a11y.opensInNewTab": "(s’ouvre dans un nouvel onglet)",
        "a11y.progress": "Progression",
        "a11y.recordingProgress": "Progression de l’enregistrement",
        "a11y.tabs": "Sections Radient",
        "account.account.signOut": "Se déconnecter",
        "account.account.signedInAs": "Connecté en tant que {email}",
        "account.account.title": "Compte",
        "account.chip.credits": "{amount} de crédits",
        "account.chip.creditsUnavailable": "Crédits indisponibles",
        "account.chip.paymentIssue": "Forfait Team · problème de paiement",
        "account.chip.planEnded": "Forfait Team terminé",
        "account.chip.trial": "Essai Team",
        "account.chip.trialDays.one": "Essai Team · {n} jour restant",
        "account.chip.trialDays.many": "Essai Team · {n} jours restants",
        "account.chip.trialDays.other": "Essai Team · {n} jours restants",
        "account.chip.trialEnded": "Essai Team terminé",
        "account.chip.trialEndsToday": "Essai Team · Se termine aujourd’hui",
        "account.credits.add": "Ajouter des crédits",
        "account.credits.balance": "Solde de crédits",
        "account.credits.empty": "Votre solde est épuisé. Ajoutez des crédits pour continuer à utiliser les modèles et outils payants.",
        "account.credits.failed": "Impossible de charger votre solde de crédits.",
        "account.credits.held": "{amount} réservés",
        "account.credits.last30": "30 derniers jours",
        "account.credits.loading": "Chargement des crédits et de l’utilisation",
        "account.credits.noUsage": "Aucune utilisation au cours des 30 derniers jours.",
        "account.credits.requests.one": "{n} requête",
        "account.credits.requests.many": "{n} requêtes",
        "account.credits.requests.other": "{n} requêtes",
        "account.credits.shared": "Les crédits sont partagés au sein de votre organisation.",
        "account.credits.title": "Crédits et utilisation",
        "account.credits.tokens.one": "{n} token",
        "account.credits.tokens.many": "{n} tokens",
        "account.credits.tokens.other": "{n} tokens",
        "account.credits.unavailable": "N/A",
        "account.credits.usageFailed": "Impossible de charger l’utilisation récente.",
        "account.credits.viewUsage": "Voir l’utilisation",
        "account.credits.yourUsage": "Votre utilisation · 30 derniers jours",
        "account.emailUnavailable": "E-mail indisponible",
        "account.loadFailed": "Impossible de charger les informations de votre compte.",
        "account.local.body": "Les éléments récupérés depuis Agent Hub et vos préférences DeepSeek Harness restent dans ce profil après votre déconnexion. Les profils Voice Lock restent dans votre compte Radient jusqu’à ce que vous les supprimiez.",
        "account.local.title": "Ce qui reste en local",
        "account.org.label": "Organisation",
        "account.org.personal": "Compte personnel",
        "account.org.switchFailed": "Impossible de changer d’organisation. Réessayez.",
        "account.org.switched": "Organisation affichée : {organization}.",
        "account.plan.activeBody": "Votre organisation utilise le forfait Team. Gérez les sièges et la facturation dans Radient Console.",
        "account.plan.daysLeft.one": "{n} jour restant",
        "account.plan.daysLeft.many": "{n} jours restants",
        "account.plan.daysLeft.other": "{n} jours restants",
        "account.plan.eligibleBody": "Essayez gratuitement le forfait Team pendant 30 jours. Aucune carte bancaire requise et aucun prélèvement automatique.",
        "account.plan.endedBody": "Les fonctionnalités du forfait Team sont en pause. Abonnez-vous au forfait Team pour les réactiver.",
        "account.plan.endsToday": "Se termine aujourd’hui",
        "account.plan.failed": "Impossible de charger votre forfait.",
        "account.plan.loading": "Chargement des informations du forfait",
        "account.plan.manage": "Gérer le forfait",
        "account.plan.memberBilling": "Un propriétaire ou administrateur d’équipe peut modifier la facturation.",
        "account.plan.memberSubscribe": "Un propriétaire ou administrateur d’équipe peut s’abonner.",
        "account.plan.memberTrial": "Seul un propriétaire ou administrateur d’organisation peut démarrer un essai.",
        "account.plan.noOrgBody": "Les forfaits Team sont destinés aux organisations. Votre compte Radient n’appartient encore à aucune organisation.",
        "account.plan.noTeamBody": "Abonnez-vous au forfait Team pour utiliser Team Bridge, Vault, Guard et Agent Hub en privé.",
        "account.plan.none": "Aucun forfait Team",
        "account.plan.openBilling": "Ouvrir la facturation",
        "account.plan.openConsole": "Ouvrir Radient Console",
        "account.plan.paymentIssue": "Un problème affecte le paiement du forfait Team. Mettez à jour vos informations de facturation pour conserver les fonctionnalités du forfait Team.",
        "account.plan.periodEnd": "La période actuelle se termine le {date}",
        "account.plan.seats.one": "{n} siège",
        "account.plan.seats.many": "{n} sièges",
        "account.plan.seats.other": "{n} sièges",
        "account.plan.startTrial": "Démarrer l’essai Team gratuit de 30 jours",
        "account.plan.statusActive": "Actif",
        "account.plan.statusEnded": "Terminé",
        "account.plan.statusPayment": "Problème de paiement",
        "account.plan.statusTrial": "Essai",
        "account.plan.statusUnknown": "Statut indisponible",
        "account.plan.subscribe": "S’abonner au forfait Team",
        "account.plan.team": "Forfait Team",
        "account.plan.title": "Forfait",
        "account.plan.trial": "Essai Team",
        "account.plan.trialBody": "Se termine le {date}. Les fonctionnalités du forfait Team sont mises en pause à la fin de l’essai. Aucun prélèvement automatique.",
        "account.plan.trialBodyNoDate": "Les fonctionnalités du forfait Team sont mises en pause à la fin de l’essai. Aucun prélèvement automatique.",
        "account.plan.trialEnded": "Votre essai Team a pris fin le {date}. Les fonctionnalités du forfait Team sont en pause.",
        "account.plan.trialEndedBody": "Vos membres, éléments partagés et Vaults sont conservés. Abonnez-vous au forfait Team pour tout rétablir.",
        "account.plan.trialEndedNoDate": "Votre essai Team a pris fin. Les fonctionnalités du forfait Team sont en pause.",
        "account.plan.trialUsed": "Cette organisation a déjà utilisé son essai gratuit.",
        "account.plan.unknown": "Statut du forfait indisponible",
        "account.plan.unknownBody": "Ouvrez Radient Console pour vérifier votre forfait.",
        "account.plan.view": "Voir le forfait",
        "account.plan.whatAfterTrial": "Ce qui se passe à la fin de l’essai",
        "account.role.admin": "Administrateur",
        "account.role.member": "Membre",
        "account.role.owner": "Propriétaire",
        "account.signOut.body": "La déconnexion met fin à votre connexion à Radient sur cet appareil. Les paramètres d’Agent Hub et de reconnaissance vocale seront indisponibles jusqu’à ce que vous vous reconnectiez. Les outils Radient sont distincts : sauf si vous cochez la case ci-dessous, ils restent connectés.",
        "account.signOut.body2": "Les éléments d’Agent Hub récupérés et vos préférences DSH restent sur cet appareil. Les profils Voice Lock restent dans votre compte Radient.",
        "account.signOut.cancel": "Annuler",
        "account.signOut.confirm": "Se déconnecter",
        "account.signOut.disconnect": "Déconnecter aussi les outils Radient",
        "account.signOut.done": "Déconnecté de Radient.",
        "account.signOut.failed": "Impossible de se déconnecter de Radient. Réessayez.",
        "account.signOut.title": "Se déconnecter de Radient ?",
        "account.signOut.toolsNote": "Les outils Radient utilisent une permission distincte. Choisissez si vous souhaitez aussi les déconnecter.",
        "account.signOut.toolsStill": "Déconnecté de Radient. Les outils Radient restent connectés.",
        "account.summary.unnamed": "Compte Radient",
        "account.tab": "Compte",
        "common.cancel": "Annuler",
        "common.delete": "Supprimer",
        "common.refreshing": "Actualisation…",
        "common.tryAgain": "Réessayer",
        "common.language": "Langue",
        "common.languageAuto": "Automatique (langue de l’application)",
        "common.working": "En cours…",
        "errors.badResponse": "Radient a renvoyé une réponse inattendue. Réessayez.",
        "errors.generic": "Impossible de lire votre session Radient. Réessayez.",
        "errors.network": "Impossible de joindre Radient. Vérifiez votre connexion et réessayez.",
        "errors.signInRequired": "Connectez-vous à nouveau à Radient pour continuer.",
        "errors.forbidden": "Radient n’a pas autorisé cette action.",
        "errors.quotaExceeded": "Ce compte Radient n’a plus de crédits.",
        "errors.rateLimited": "Radient limite le débit des requêtes. Patientez un instant puis réessayez.",
        "errors.timeout": "Radient n’a pas répondu à temps.",
        "errors.serviceUnavailable": "Radient est temporairement indisponible. Réessayez.",
        "errors.methodNotAllowed": "Cette action n’est pas prise en charge ici. Actualisez et réessayez.",
        "errors.internalError": "Radient n’a pas pu traiter cette demande. Réessayez.",
        "errors.requestFailed": "Radient n’a pas pu traiter cette demande. Réessayez.",
        "errors.invalidRequest": "Radient a refusé la demande. Vérifiez votre saisie et réessayez.",
        "header.console": "Ouvrir Radient Console",
        "header.reload": "Actualiser",
        "header.reloadAria": "Actualiser les informations du compte Radient",
        "hub.availableFalse": "Agent Hub n’est pas disponible dans cette session DeepSeek Harness.",
        "hub.browse": "Parcourir",
        "hub.browseButton": "Parcourir Agent Hub",
        "hub.bundleUnsupported": "Les bundles ne sont pas encore pris en charge dans DeepSeek Harness.",
        "hub.caution": "Le contenu d’Agent Hub est rédigé par des utilisateurs de Radient. Examinez-le avant de l’utiliser.",
        "hub.cautionSkill": "Les compétences d’Agent Hub sont rédigées par des utilisateurs de Radient. Les instructions d’une compétence peuvent être invoquées automatiquement par votre agent et peuvent lui demander d’utiliser des outils ou de lire des fichiers. Les mises à jour automatiques peuvent modifier ces instructions sans nouvel examen. Examinez-les avant d’installer.",
        "hub.clearFilters": "Effacer les filtres",
        "hub.detail.back": "Retour à Agent Hub",
        "hub.detail.by": "par {authors}",
        "hub.detail.failed": "Impossible de charger cet élément.",
        "hub.detail.files": "Fichiers ({n})",
        "hub.detail.hide": "Masquer le contenu",
        "hub.detail.installHint": "Les compétences s’installent dans ce profil DeepSeek Harness.",
        "hub.detail.installedNote": "Installé dans ce profil DeepSeek Harness. Gérez les mises à jour dans l’onglet Installés.",
        "hub.detail.loading": "Chargement de l’élément…",
        "hub.detail.noDescription": "Aucune description.",
        "hub.detail.noFiles": "Aucun fichier répertorié.",
        "hub.detail.removed": "Cet élément n’est plus disponible.",
        "hub.detail.revision": "Révision {revision}",
        "hub.detail.show": "Afficher le contenu",
        "hub.detail.untitledFile": "Fichier sans nom",
        "hub.detail.updated": "Mis à jour le {date}",
        "hub.detail.version": "Version {version}",
        "hub.detail.visibility.org": "Organisation",
        "hub.detail.visibility.public": "Public",
        "hub.empty": "Aucun élément ne correspond à votre recherche.",
        "hub.emptyHint": "Essayez une autre recherche ou effacez les filtres.",
        "hub.error.insufficient_role": "Votre rôle dans l’organisation ne le permet pas.",
        "hub.error.not_a_member": "Votre compte n’est pas membre de cette organisation.",
        "hub.error.team_plan_required": "Le hub privé nécessite un forfait Team.",
        "hub.install": "Installer",
        "hub.installFailed": "Échec de l’installation. Réessayez.",
        "hub.installSkillOnly": "Seules les compétences peuvent être installées dans DeepSeek Harness.",
        "hub.installSuccess": "Élément installé : {name}.",
        "hub.installUnavailable": "L’installation dans DeepSeek Harness n’est pas encore disponible.",
        "hub.installed": "Installés",
        "hub.installedBadge": "Installé",
        "hub.installedView.autoSaved": "Réglage de mise à jour automatique modifié.",
        "hub.installedView.autoUpdate": "Mise à jour automatique",
        "hub.installedView.autoUpdateHelp": "La mise à jour automatique ne télécharge une révision correspondante d’Agent Hub que si vos fichiers locaux correspondent à la version de référence installée. Elle n’écrase jamais les modifications locales.",
        "hub.installedView.checkAll": "Rechercher des mises à jour",
        "hub.installedView.checking": "Vérification…",
        "hub.installedView.empty": "Aucun élément d’Agent Hub installé pour le moment.",
        "hub.installedView.emptyHint": "Parcourez Agent Hub et installez une compétence.",
        "hub.installedView.lastChecked": "Dernière vérification : {time}",
        "hub.installedView.linkChecked": "Vérification : {time}",
        "hub.installedView.linkFailed": "Impossible de mettre à jour cet élément. Réessayez.",
        "hub.installedView.neverChecked": "Pas encore vérifié",
        "hub.installedView.remove": "Supprimer",
        "hub.installedView.removeBody": "Cette action supprime la copie présente dans votre profil DeepSeek Harness. La fiche reste disponible dans Agent Hub.",
        "hub.installedView.removeConfirm": "Supprimer",
        "hub.installedView.removeTitle": "Supprimer {name} ?",
        "hub.installedView.removed": "Élément supprimé : {name}.",
        "hub.installedView.revision": "Révision {revision}",
        "hub.installedView.stateConflict": "Conflit avec Agent Hub. La mise à jour automatique est en pause. Supprimez puis réinstallez la compétence pour remplacer votre copie par la version d’Agent Hub.",
        "hub.installedView.stateFailed": "Échec de la mise à jour",
        "hub.installedView.stateInstalled": "Installé",
        "hub.installedView.stateLocalModified": "Modifications locales détectées. La mise à jour automatique est en pause. Supprimez puis réinstallez la compétence pour remplacer votre copie par la version d’Agent Hub.",
        "hub.installedView.stateNever": "Pas encore vérifié",
        "hub.installedView.stateRemoved": "Plus disponible dans Agent Hub. Votre copie installée est conservée.",
        "hub.installedView.stateUpdate": "Mise à jour disponible",
        "hub.installedView.stateUpdating": "Mise à jour…",
        "hub.installedView.syncDone": "Éléments vérifiés : {checked}, éléments mis à jour : {updated}.",
        "hub.installedView.syncFailed": "Impossible de rechercher les mises à jour. Réessayez.",
        "hub.installedView.tagConflict": "Conflit",
        "hub.installedView.tagLocal": "Modifications locales",
        "hub.installedView.tagRemoved": "Plus disponible dans Agent Hub",
        "hub.installedView.upToDate": "À jour",
        "hub.installedView.update": "Mettre à jour",
        "hub.installedView.updateAvailable": "Mise à jour disponible",
        "hub.installing": "Installation…",
        "hub.kind.agent": "Agents",
        "hub.kind.agent.one": "Agent",
        "hub.kind.all": "Tous",
        "hub.kind.skill": "Compétences",
        "hub.kind.skill.one": "Compétence",
        "hub.kind.team": "Équipes",
        "hub.kind.team.one": "Équipe",
        "hub.kind.unknown.one": "Élément",
        "hub.kindFilterAria": "Type d’élément",
        "hub.loadFailed": "Impossible de charger Agent Hub. Vérifiez votre connexion et réessayez.",
        "hub.loading": "Chargement d’Agent Hub",
        "hub.mcpNote": "Les actions d’Agent Hub (rechercher, obtenir, publier, republier, supprimer) sont disponibles pour l’assistant lorsque Agent Hub est connecté dans l’onglet Outils.",
        "hub.modeAria": "Vue d’Agent Hub",
        "hub.openDetails": "Ouvrir les détails de l’élément {name}",
        "hub.org.noOrg": "Sélectionnez une organisation pour voir son hub privé.",
        "hub.orgName": "Organisation",
        "hub.public": "Public",
        "hub.results.one": "{n} élément",
        "hub.results.many": "{n} éléments",
        "hub.results.other": "{n} éléments",
        "hub.searchButton": "Rechercher",
        "hub.searchFailed": "Échec de la recherche. Réessayez.",
        "hub.searchLabel": "Rechercher dans Agent Hub",
        "hub.searchPlaceholder": "Rechercher des agents, des compétences et des équipes",
        "hub.searching": "Recherche…",
        "hub.tab": "Agent Hub",
        "hub.untitled": "Élément sans titre",
        "hub.visibilityAria": "Visibilité",
        "nav": "Radient",
        "signIn.after.more": "Installez des éléments depuis Agent Hub et configurez Voice Lock.",
        "signIn.after.plan": "Consultez votre forfait, vos crédits et votre utilisation récente.",
        "signIn.after.tools": "Connectez des outils pour votre agent : Team Bridge, Vault, Guard et Agent Hub.",
        "signIn.afterTitle": "Après la connexion",
        "signIn.button": "Se connecter avec Radient",
        "signIn.cancel": "Annuler",
        "signIn.cancelled": "Connexion annulée.",
        "signIn.expired": "Cette demande de connexion a expiré. Recommencez.",
        "signIn.failed": "La connexion n’a pas abouti. Réessayez.",
        "signIn.helper": "Ouvre votre navigateur. DeepSeek Harness termine la connexion à votre retour.",
        "signIn.lead": "Utilisez votre compte Radient, votre forfait, vos crédits et vos outils dans DeepSeek Harness.",
        "signIn.openAgain": "Ouvrir à nouveau la page de connexion",
        "signIn.starting": "Ouverture du navigateur…",
        "signIn.stateFailed": "Impossible de vérifier votre connexion à Radient.",
        "signIn.stateLoading": "Lecture de votre session Radient…",
        "signIn.success": "Connecté à Radient.",
        "signIn.title": "Connexion à Radient",
        "signIn.tryAgain": "Réessayer",
        "signIn.waiting": "En attente de la fin de votre connexion…",
        "signIn.waitingBody": "Terminez dans votre navigateur. Cette page se met à jour dès que vous avez terminé.",
        "tools.applyAfter": "Les modifications s’appliquent après leur autorisation.",
        "tools.authorize": "Autoriser les outils Radient",
        "tools.browserHelper": "L’approbation des permissions se fait dans votre navigateur.",
        "tools.cancel": "Annuler",
        "tools.cancelled": "Autorisation annulée.",
        "tools.cancelling": "Annulation…",
        "tools.chooseTool": "Choisir un outil à connecter",
        "tools.connected": "Outils Radient connectés.",
        "tools.consoleMcp": "Ouvrir les paramètres MCP",
        "tools.disconnect": "Déconnecter",
        "tools.disconnectBody": "Votre agent perdra l’accès à tous les outils Radient dans DeepSeek Harness jusqu’à ce que vous les reconnectiez. Votre connexion à Radient, Voice Lock et les éléments d’Agent Hub restent en place.",
        "tools.disconnectConfirm": "Déconnecter les outils",
        "tools.disconnectFailed": "Impossible de déconnecter les outils Radient. Réessayez.",
        "tools.disconnectTitle": "Déconnecter les outils Radient ?",
        "tools.disconnected": "Outils Radient déconnectés.",
        "tools.lead": "Connectez les outils que votre agent peut utiliser. Ils sont fournis via le MCP hébergé Radient et apparaissent dans DeepSeek Harness comme outils mcp__radient__*.",
        "tools.openAuthAgain": "Ouvrir à nouveau la page d’autorisation",
        "tools.openingBrowser": "Ouverture du navigateur…",
        "tools.permissions.base": "Radient demande toujours mcp:read pour que votre agent puisse voir quels outils votre compte peut utiliser.",
        "tools.permissions.next": "Demandées lors de la prochaine autorisation",
        "tools.permissions.none": "Aucune permission demandée — aucun outil n’est sélectionné.",
        "tools.permissions.summary": "Permissions demandées",
        "tools.permissionsCount.one": "Permissions demandées pour {n} outil",
        "tools.permissionsCount.many": "Permissions demandées pour {n} outils",
        "tools.permissionsCount.other": "Permissions demandées pour {n} outils",
        "tools.policy": "La disponibilité des outils dépend aussi de la politique MCP et du rôle de votre organisation.",
        "tools.reason.binding": "La liaison d’autorisation a changé.",
        "tools.reason.expired": "L’autorisation a expiré.",
        "tools.reason.generic": "La connexion des outils nécessite votre attention.",
        "tools.reason.missing": "Aucune autorisation d’outils pour le moment.",
        "tools.reason.rejected": "L’autorisation a été refusée.",
        "tools.reason.scope": "Les permissions demandées ont changé.",
        "tools.reauthorise": "Réautoriser",
        "tools.save": "Enregistrer les outils",
        "tools.saveFailed": "Impossible d’enregistrer votre sélection d’outils. Réessayez.",
        "tools.saving": "Enregistrement…",
        "tools.scope.bridge.manage": "Gérer les canaux et les membres",
        "tools.scope.bridge.read": "Lire les messages d’agents et les salons",
        "tools.scope.bridge.write": "Envoyer des messages d’agents",
        "tools.scope.guard.read": "Lire les analyses Guard",
        "tools.scope.hub.read": "Rechercher dans Agent Hub",
        "tools.scope.hub.write": "Publier sur Agent Hub",
        "tools.scope.maps.read": "Rechercher des lieux et des itinéraires sur Google Maps (facturé par appel)",
        "tools.scope.mcp.read": "Voir quels outils Radient votre compte peut utiliser",
        "tools.scope.pass.read": "Lire votre utilisation Radient et les modèles",
        "tools.scope.unknown": "Permission Radient",
        "tools.scope.vault.read": "Voir les métadonnées des identifiants de l’équipe",
        "tools.selectionChanged": "La sélection a changé — autorisez à nouveau pour l’appliquer.",
        "tools.selectionChangedBody": "Votre connexion à Radient reste active.",
        "tools.separateGrants": "Votre connexion à Radient est une permission distincte de l’autorisation des outils. La politique de l’organisation et votre rôle peuvent restreindre davantage les outils.",
        "tools.status.connected": "Connecté",
        "tools.status.connectedBody": "Votre agent peut utiliser vos outils Radient.",
        "tools.status.connectedCount.one": "Votre agent peut utiliser {n} outil Radient.",
        "tools.status.connectedCount.many": "Votre agent peut utiliser {n} outils Radient.",
        "tools.status.connectedCount.other": "Votre agent peut utiliser {n} outils Radient.",
        "tools.status.connecting": "Connexion en cours…",
        "tools.status.connectingBody": "Finalisation de la connexion à Radient.",
        "tools.status.disabled": "Désactivé",
        "tools.status.disabledBody": "Les outils Radient sont désactivés.",
        "tools.status.failed": "Échec de la connexion",
        "tools.status.failedBody": "La connexion aux outils Radient a échoué.",
        "tools.status.needsAuth": "Autorisation requise",
        "tools.status.needsAuthBody": "Autorisez les outils Radient pour que votre agent puisse y accéder.",
        "tools.status.noTools": "Aucun outil n’est activé.",
        "tools.status.noToolsBody": "Cochez des outils ci-dessus et enregistrez votre sélection.",
        "tools.status.notConnected": "Non connecté",
        "tools.status.notConnectedBody": "Votre agent ne peut pas encore utiliser les outils Radient.",
        "tools.status.reauth": "Permissions modifiées — autorisez à nouveau",
        "tools.status.reauthBody": "Autorisez les nouvelles permissions pour les appliquer. Votre connexion à Radient reste active.",
        "tools.status.reconnecting": "Reconnexion…",
        "tools.status.reconnectingBody": "Reconnexion aux outils Radient en cours.",
        "tools.status.waiting": "En attente d’autorisation",
        "tools.status.waitingBody": "Terminez dans votre navigateur. Cette page se met à jour dès que vous avez terminé.",
        "tools.tab": "Outils",
        "tools.teamPlan": "Forfait Team",
        "tools.tool.bridge.desc": "Envoyer et lire des messages d’agents dans les canaux et les conversations de groupe de votre organisation.",
        "tools.tool.bridge.name": "Team Bridge",
        "tools.tool.guard.desc": "Lire les analyses de Guard sur les garde-fous, l’utilisation et les diagnostics pour vous ou votre organisation.",
        "tools.tool.guard.name": "Guard",
        "tools.tool.hub.desc": "Permettre à votre agent de rechercher, récupérer et publier des agents, des compétences et des équipes.",
        "tools.tool.hub.name": "Agent Hub",
        "tools.tool.maps.desc": "Permettre à votre agent de trouver des lieux, des itinéraires et des cartes sur Google Maps. Facturé par appel sur votre solde de crédit Radient aux tarifs de Google. Les résultats s'affichent à l'écran et sont marqués comme ne devant pas être lus à voix haute.",
        "tools.tool.maps.name": "Radient Maps",
        "tools.tool.pass.desc": "Permettre à votre agent de lire votre utilisation Radient et les modèles disponibles.",
        "tools.tool.pass.name": "Utilisation du compte",
        "tools.tool.vault.desc": "Voir les identifiants de l’équipe et les ouvrir dans Radient Console. Les valeurs secrètes n’entrent jamais dans la conversation.",
        "tools.tool.vault.name": "Vault",
        "tools.unavailable": "Les outils Radient ne sont pas disponibles dans cette session DeepSeek Harness.",
        "voice.about": "À propos de la reconnaissance vocale Radient et de Voice Lock",
        "voice.aboutBody": "La reconnaissance vocale Radient envoie votre audio dicté au service vocal de Radient. L’audio d’enrôlement est traité en mémoire puis supprimé ; Radient stocke une empreinte vocale chiffrée pour chaque profil. Lorsque Voice Lock est activé, l’audio est toujours envoyé à Radient, mais seule votre voix enrôlée est transcrite.",
        "voice.sttTitle": "Reconnaissance vocale Radient",
        "voice.sttLead": "Utilisez la reconnaissance vocale Radient pour la dictée dans DeepSeek Harness. L’audio que vous enregistrez est envoyé au service vocal de Radient pour transcription.",
        "voice.sttBackground": "La reconnaissance vocale standard peut transcrire d’autres voix et des paroles de fond présentes dans votre enregistrement. Voice Lock ci-dessous peut restreindre la transcription à votre voix enrôlée.",
        "voice.sttToggle": "Utiliser la reconnaissance vocale Radient pour la dictée",
        "voice.sttOn": "Activée — la dictée utilise la reconnaissance vocale Radient.",
        "voice.sttOff": "Désactivée — la dictée utilise {provider}.",
        "voice.useStt": "Utiliser la reconnaissance vocale Radient",
        "voice.lockTitle": "Voice Lock",
        "voice.lockLead": "Voice Lock est facultatif. Il filtre la reconnaissance vocale Radient pour que seule votre voix enrôlée soit transcrite. L’audio est toujours envoyé à Radient pour traitement.",
        "voice.lockToggle": "Utiliser Voice Lock pour la dictée",
        "voice.lockOn": "Activé — la dictée est limitée à votre voix enrôlée.",
        "voice.lockOff": "Désactivé — la reconnaissance vocale Radient transcrira l’enregistrement normalement.",
        "voice.lockNeedsStt": "Activez d’abord la reconnaissance vocale Radient ci-dessus.",
        "voice.lockNeedsProfile": "Configurez un profil vocal pour activer Voice Lock.",
        "voice.lockOnDone": "Voice Lock est activé pour la dictée.",
        "voice.lockOffDone": "Voice Lock est désactivé. La reconnaissance vocale Radient reste activée.",
        "voice.consent.agree": "Accepter et commencer l’enregistrement",
        "voice.consent.checkbox": "Je comprends et je consens à l’enrôlement de mon empreinte vocale (v{version}).",
        "voice.consent.fieldsLabel": "Informations complètes de confidentialité",
        "voice.consent.heading.batch": "Transcription par lots",
        "voice.consent.heading.enrollment": "Comment l’audio d’enrôlement est traité",
        "voice.consent.heading.live": "Transcription en direct",
        "voice.consent.heading.retention": "Conservation et suppression",
        "voice.consent.heading.storage": "Comment votre empreinte vocale est stockée",
        "voice.consent.heading.vendor": "Conditions du fournisseur de transcription",
        "voice.consent.lead": "Lisez à voix haute deux courtes phrases pour que la dictée ne retienne que votre voix.",
        "voice.consent.limitExpiry": "Les profils expirent après {n} mois sans utilisation.",
        "voice.consent.limitProfiles": "Jusqu’à {n} profils vocaux.",
        "voice.consent.limitSamples": "Jusqu’à {n} échantillons par profil.",
        "voice.consent.loadFailed": "Impossible de charger les informations de confidentialité. Vérifiez votre connexion et réessayez.",
        "voice.consent.loading": "Chargement des informations de confidentialité…",
        "voice.consent.noDetails": "Aucun détail supplémentaire sur la confidentialité n’est disponible.",
        "voice.consent.stale": "Les informations de confidentialité ont changé. Relisez et confirmez les conditions mises à jour pour continuer.",
        "voice.consent.title": "Configurer Voice Lock",
        "voice.consent.version": "Version du consentement {version}",
        "voice.consent.zeroRetention": "Sans conservation",
        "voice.currentOther": "La reconnaissance vocale Radient est activée, mais DeepSeek Harness utilise {provider} pour la dictée.",
        "voice.defaultChanged": "Profil vocal par défaut modifié.",
        "voice.defaultFailed": "Impossible de modifier le profil vocal par défaut. Réessayez.",
        "voice.error.clipped": "Le son était trop fort pour votre microphone. Éloignez-vous un peu et réessayez.",
        "voice.error.consentStale": "Les informations de confidentialité ont changé. Relisez et confirmez les conditions mises à jour pour continuer.",
        "voice.error.generic": "Échec du calibrage vocal. Vérifiez votre microphone et réessayez.",
        "voice.error.invalidAudio": "Cet enregistrement n’a pas pu être lu. Vérifiez votre microphone et réessayez.",
        "voice.error.limit": "Limite de profils vocaux atteinte. Supprimez-en un pour en ajouter un autre.",
        "voice.error.lowSnr": "Il y a trop de bruit de fond. Rapprochez-vous du microphone ou trouvez un endroit plus calme, puis réessayez.",
        "voice.error.multiSpeaker": "Plus d’une voix a été détectée. Enregistrez uniquement votre voix dans un endroit calme, puis réessayez.",
        "voice.error.personalAuth": "La reconnaissance vocale Radient nécessite une connexion à un compte Radient personnel. Connectez-vous à nouveau pour continuer.",
        "voice.error.plan": "Voice Lock n’est pas inclus dans votre forfait.",
        "voice.error.sampleLimit": "Ce profil a déjà atteint le nombre maximal d’échantillons.",
        "voice.error.tooLarge": "Cet enregistrement est trop volumineux pour être envoyé. Essayez une phrase plus courte.",
        "voice.error.tooLong": "L’enregistrement était trop long. Dites la phrase à un rythme naturel, puis arrêtez.",
        "voice.error.tooShort": "C’était un peu court. Dites la phrase entière à voix haute puis réessayez.",
        "voice.errors.network": "Impossible de joindre Radient. Vérifiez votre connexion et réessayez.",
        "voice.mic.back": "Retour",
        "voice.mic.deniedBody": "Autorisez l’accès au microphone pour ce site dans votre navigateur, puis réessayez.",
        "voice.mic.deniedBodyDesktop": "Autorisez l’accès au microphone pour DeepSeek Harness dans vos paramètres système, puis réessayez.",
        "voice.mic.deniedTitle": "L’accès au microphone est bloqué.",
        "voice.mic.insecureBody": "Ouvrez DeepSeek Harness via une connexion sécurisée pour configurer Voice Lock.",
        "voice.mic.insecureTitle": "Cette page ne peut pas utiliser le microphone.",
        "voice.mic.noneBody": "Connectez un microphone, puis réessayez.",
        "voice.mic.noneTitle": "Aucun microphone trouvé.",
        "voice.mic.permissionHint": "Votre navigateur demandera l’autorisation d’utiliser le microphone.",
        "voice.mic.processingErrorBody": "Réessayez l’enregistrement.",
        "voice.mic.processingErrorTitle": "Impossible de traiter cet enregistrement.",
        "voice.mic.recordingErrorBody": "Réessayez l’enregistrement.",
        "voice.mic.recordingErrorTitle": "L’enregistrement s’est arrêté de façon inattendue.",
        "voice.mic.unavailableBody": "Fermez toute application utilisant le microphone, puis réessayez.",
        "voice.mic.unavailableTitle": "Le microphone n’est pas disponible.",
        "voice.mic.unsupportedBody": "Utilisez DeepSeek Harness Desktop ou un navigateur récent pour configurer Voice Lock.",
        "voice.mic.unsupportedTitle": "Ce navigateur ne peut pas enregistrer l’audio.",
        "voice.notAuth": "Voice Lock est un filtre vocal, jamais un facteur d’authentification.",
        "voice.offDone": "La reconnaissance vocale Radient est désactivée. La dictée utilise de nouveau {provider}.",
        "voice.onDone": "La reconnaissance vocale Radient est activée pour la dictée.",
        "voice.profiles.add": "Ajouter un profil",
        "voice.profiles.addSample": "Ajouter un échantillon micro",
        "voice.profiles.created": "Profil vocal enregistré.",
        "voice.profiles.default": "Par défaut",
        "voice.profiles.deleteBody": "Cette action supprime {label} et ses données vocales de votre compte Radient. Cette action est irréversible.",
        "voice.profiles.deleteBodyOnly": "C’est votre seul profil. Si Voice Lock est activé, il sera désactivé ; votre paramètre de reconnaissance vocale Radient reste inchangé.",
        "voice.profiles.deleteConfirm": "Supprimer le profil",
        "voice.profiles.deleteTitle": "Supprimer ce profil vocal ?",
        "voice.profiles.deleted": "Profil vocal supprimé.",
        "voice.profiles.editLabel": "Modifier le nom",
        "voice.profiles.empty": "Aucun profil vocal pour le moment",
        "voice.profiles.emptyBody": "Configurez un profil vocal pour activer Voice Lock. Il vous suffit de lire deux courtes phrases.",
        "voice.profiles.expires": "Expire le {date}",
        "voice.profiles.fallbackLabel": "Profil vocal {n}",
        "voice.profiles.labelLabel": "Nom du profil",
        "voice.profiles.lastUsed": "Dernière utilisation : {date}",
        "voice.profiles.limit": "Limite de {n} profils vocaux atteinte. Supprimez-en un pour en ajouter un autre.",
        "voice.profiles.loadFailed": "Impossible de charger vos profils vocaux.",
        "voice.profiles.loading": "Chargement des profils vocaux",
        "voice.profiles.neverUsed": "Jamais utilisé",
        "voice.profiles.renameSave": "Enregistrer le nom",
        "voice.profiles.renamed": "Nom du profil mis à jour.",
        "voice.profiles.sampleLimit": "Ce profil a déjà atteint le nombre maximal d’échantillons ({n}).",
        "voice.profiles.sensitivityTitle": "Sensibilité du profil {label}",
        "voice.profiles.setup": "Configurer Voice Lock",
        "voice.profiles.setupTime": "Environ 30 secondes.",
        "voice.profiles.test": "Tester le micro",
        "voice.profiles.titleMany": "Profils vocaux",
        "voice.profiles.titleOne": "Profil vocal",
        "voice.profiles.useForDictation": "Utiliser {label} pour la dictée",
        "voice.providerFailed": "Impossible de changer de fournisseur de dictée. Réessayez.",
        "voice.providerFallback": "votre précédent fournisseur de dictée",
        "voice.providerName": "Reconnaissance vocale Radient",
        "voice.providerUnknown": "DeepSeek Harness n’indique pas le fournisseur sélectionné.",
        "voice.record.canStop": "Arrêt possible maintenant.",
        "voice.record.cancel": "Annuler",
        "voice.record.checking": "Vérification de l’audio…",
        "voice.record.elapsed": "{s} s",
        "voice.record.gotIt": "C’est bon",
        "voice.record.keepGoing": "Continuez…",
        "voice.record.label": "Nom du profil",
        "voice.record.labelDefault": "Ma voix",
        "voice.record.listening": "Écoute…",
        "voice.record.max": "30 s max",
        "voice.record.minHelp": "Parlez naturellement pendant environ 5–8 secondes, puis arrêtez.",
        "voice.record.normalInstruction": "Dites cette phrase à voix haute avec votre voix habituelle.",
        "voice.record.notAuth": "Voice Lock est un filtre vocal, jamais un facteur d’authentification.",
        "voice.record.overview": "Configurez Voice Lock et enregistrez deux courts extraits.",
        "voice.record.phraseNormal": "Parcourez cet espace de travail et dites-moi quelles modifications doivent encore être revues.",
        "voice.record.phraseQuiet": "Résumez les notes de cet après-midi et dites-moi ce qui demande de l’attention avant demain matin.",
        "voice.record.phraseSample": "Affichez les mises à jour récentes de cet espace de travail et mettez en évidence tout ce qui nécessite encore une décision.",
        "voice.record.quietInstruction": "Reculez légèrement et dites ceci un peu plus doucement.",
        "voice.record.quietOptional": "Enregistrez maintenant l’extrait à voix plus basse pour terminer votre profil vocal.",
        "voice.record.recordQuiet": "Enregistrer l’extrait à voix plus basse",
        "voice.record.requesting": "En attente de l’autorisation du microphone…",
        "voice.record.retakeQuiet": "Réenregistrer l’extrait à voix plus basse",
        "voice.record.retry": "Réessayer",
        "voice.record.save": "Enregistrer l’empreinte vocale",
        "voice.record.saveFailed": "Radient n’a pas pu enregistrer votre profil vocal. Réessayez.",
        "voice.record.savedBoth": "Les deux enregistrements sont prêts.",
        "voice.record.savedBothBody": "Choisissez de réenregistrer l’extrait à voix plus basse ou d’enregistrer votre profil maintenant.",
        "voice.record.savedNormal": "Votre enregistrement en voix normale est conservé en mémoire.",
        "voice.record.saving": "Enregistrement de votre profil vocal…",
        "voice.record.secondsReadout": "{s} s enregistrées. Visez 5 à 8 secondes.",
        "voice.record.start": "Démarrer l’enregistrement",
        "voice.record.step.consent": "Étape 1 sur 3 · Consentement",
        "voice.record.step.normal": "Étape 2 sur 3 · Voix normale",
        "voice.record.step.quiet": "Étape 3 sur 3 · Voix plus basse",
        "voice.record.stop": "J’ai fini de parler",
        "voice.record.tooShort": "C’était un peu court. Dites la phrase entière à voix haute puis réessayez.",
        "voice.sample.added": "Échantillon micro ajouté.",
        "voice.sample.failed": "Impossible d’ajouter cet échantillon micro. Réessayez.",
        "voice.sample.lead": "Enregistrez avec le microphone que vous souhaitez que ce profil reconnaisse.",
        "voice.sample.title": "Ajouter un échantillon micro",
        "voice.sensitivity.failed": "Impossible d’enregistrer la sensibilité. Réessayez.",
        "voice.sensitivity.help.relaxed": "Correspondance plus facile dans les environnements bruyants.",
        "voice.sensitivity.help.standard": "Correspondance équilibrée, adaptée au bureau et aux pièces au quotidien.",
        "voice.sensitivity.help.strict": "Correspondance plus stricte. Votre propre voix peut être rejetée plus souvent.",
        "voice.sensitivity.relaxed": "Assouplie",
        "voice.sensitivity.standard": "Standard",
        "voice.sensitivity.strict": "Stricte",
        "voice.speechUnavailable": "La dictée n’est pas activée dans DeepSeek Harness.",
        "voice.speechUnavailableHelp": "Activez Voice Input dans Plugins, puis revenez ici.",
        "voice.tab": "Reconnaissance vocale",
        "voice.test.again": "Tester à nouveau",
        "voice.test.cancel": "Annuler",
        "voice.test.checking": "Vérification de votre voix…",
        "voice.test.details": "Détails",
        "voice.test.done": "Terminé",
        "voice.test.effectiveThreshold": "Seuil effectif {threshold}",
        "voice.test.failClosedNote": "Avec votre paramètre actuel, cette dictée serait bloquée.",
        "voice.test.failed": "Impossible de tester votre microphone. Réessayez.",
        "voice.test.lead": "Dites une courte phrase. Voice Lock vérifiera si votre voix correspond à celle du profil {label}.",
        "voice.test.matched": "Correspond à votre voix",
        "voice.test.matchedBody": "Voice Lock laisserait passer cette dictée.",
        "voice.test.notMatched": "Ne correspond pas à votre voix",
        "voice.test.notMatchedBody": "Voice Lock ne laisserait pas passer cette dictée. Réessayez dans un endroit calme. Si vous avez changé de microphone, ajoutez un échantillon micro.",
        "voice.test.score": "Score de correspondance {score}",
        "voice.test.snr": "RSB {snr} dB",
        "voice.test.start": "Démarrer le test",
        "voice.test.threshold": "Seuil {threshold}",
        "voice.test.title": "Tester votre microphone",
        "voice.test.voiced": "Durée de parole : {seconds} s",
        "voice.record.maxSeconds": "{s} s max",
        "voice.test.hint": "Enregistrez 2 à 5 secondes, puis arrêtez.",
        "voice.test.readout": "{s} s enregistrées.",
        "voice.failClosed": "Si Voice Lock ne trouve pas de correspondance pour votre voix, la dictée est bloquée.",
        "voice.currentProviderLine": "Fournisseur de dictée DSH actuel : {provider}",
        "voice.profiles.count.one": "{n} profil vocal",
        "voice.profiles.count.many": "{n} profils vocaux",
        "voice.profiles.count.other": "{n} profils vocaux",
        "account.signInAgain": "Se reconnecter",
        "account.signOut.residual": "Le token d’accès actuel reste valide jusqu’à son expiration. Déconnecter les outils met fin à leur connexion uniquement dans ce DeepSeek Harness ; révoquez l’accès dans Radient Console pour mettre fin à cet accès ailleurs.",
        "hub.org.teamPlanTitle": "Le hub privé de {org} fait partie du forfait Team.",
        "hub.org.teamPlanBody": "Partagez des agents, des compétences et des équipes en privé avec votre organisation.",
        "hub.org.viewTeamPlan": "Voir le forfait Team",
        "hub.org.noAccess": "Ce compte n’a pas accès au hub privé de {org}.",
        "hub.org.askAdmin": "Demandez à un propriétaire ou administrateur de l’organisation de faire évoluer le forfait.",
        "voice.record.discardTitle": "Arrêter la configuration de Voice Lock ?",
        "voice.record.discardBody": "Vos enregistrements ne seront pas conservés.",
        "voice.record.keepRecording": "Continuer l’enregistrement",
        "voice.record.discard": "Supprimer les enregistrements",
        "voice.record.back": "Retour",
        "voice.record.retakeNormal": "Réenregistrer l’extrait en voix normale",
        "guard.tab": "Guard",
        "guard.intro": "Radient Guard est un programme facultatif de télémétrie par organisation pour DeepSeek Harness. Cet onglet est distinct des outils Guard que votre agent peut connecter dans l’onglet Outils. Le partage exige votre consentement ici et, séparément, l’activation de l’interrupteur de partage une fois le consentement actif.",
        "guard.loading": "Vérification du statut de Radient Guard…",
        "guard.loadingAction": "Vérification…",
        "guard.refresh": "Vérifier le statut",
        "guard.openConsole": "Ouvrir Guard dans Radient Console",
        "guard.unknownOrg": "votre organisation",
        "guard.error.loadTitle": "Impossible de vérifier Radient Guard.",
        "guard.error.loadBody": "Le statut de Guard n’a pas pu être chargé. Vérifiez votre connexion et réessayez.",
        "guard.error.load": "Impossible de vérifier le statut de Radient Guard.",
        "guard.error.consent": "Guard n’a pas pu enregistrer votre choix. Réessayez.",
        "guard.error.share": "Guard n’a pas pu modifier l’interrupteur de partage. Réessayez.",
        "guard.error.stop": "Guard n’a pas pu arrêter le partage. Réessayez.",
        "guard.unavailable.title": "Radient Guard n’est pas disponible pour cette organisation.",
        "guard.unavailable.body": "Guard est peut-être désactivé, ou ce compte n’y a peut-être pas accès. Un propriétaire ou administrateur de l’organisation peut vérifier le statut dans Radient Console.",
        "guard.orgOff.title": "Radient Guard est désactivé pour {org}.",
        "guard.orgOff.body": "Un propriétaire ou administrateur de l’organisation peut l’activer dans Radient Console.",
        "guard.lapsed.title": "Radient Guard nécessite un forfait Team actif pour {org}.",
        "guard.lapsed.body": "Le forfait Team de l’organisation a expiré. Demandez à un propriétaire ou administrateur de le renouveler, ou ouvrez Radient Console pour consulter le forfait.",
        "guard.membership.title": "Votre appartenance à {org} a pris fin.",
        "guard.membership.body": "Le partage Guard est arrêté pour ce compte. Demandez à un propriétaire ou administrateur de l’organisation si vous devez de nouveau y accéder.",
        "guard.stopped.title": "Partage des statistiques Guard arrêté par vos soins.",
        "guard.stopped.body": "Rien n’est partagé depuis cet ordinateur. Vérifiez à nouveau le statut de Guard si vous souhaitez partager.",
        "guard.stopped.serverTitle": "Le partage Guard a été arrêté pour cet ordinateur.",
        "guard.stopped.serverBody": "DeepSeek Harness n’envoie plus de télémétrie Guard depuis cet ordinateur. Vérifiez le statut pour savoir si le partage peut reprendre.",
        "guard.unknown.title": "Le statut de Guard n’a pas encore été chargé.",
        "guard.unknown.body": "Vérifiez le statut pour voir si votre organisation utilise Guard.",
        "guard.prompt.title": "Partager les statistiques Guard avec {org} ?",
        "guard.prompt.wouldSend": "Depuis cet ordinateur, pour les nouveaux tours que vous démarrez dans DeepSeek Harness après avoir activé le partage, Guard enverrait :",
        "guard.prompt.never": "Jamais envoyés : chemins de fichiers, commandes, prompts, code, sorties de modèle ou arguments d’outils.",
        "guard.prompt.inProgress": "Un tour déjà en cours lorsque le partage est activé n’est jamais inclus.",
        "guard.prompt.onlyTrace": "Cette version de DeepSeek Harness envoie uniquement le chronométrage étape par étape des tâches (trace_detail). Elle ne collecte pas les autres familles listées ci-dessus.",
        "guard.prompt.v1": "Cette version ne dispose pas encore de sélecteur par session ni de vérification du contenu sur l’appareil. Tant que le partage est activé, chaque nouveau tour sur cet ordinateur est inclus, y compris un nouveau tour dans une session déjà ouverte. Un tour déjà en cours lorsque le partage est activé n’est jamais inclus.",
        "guard.prompt.whoSees": "Qui voit quoi",
        "guard.prompt.whoSeesBody": "Le minimum de 5 personnes pour les graphiques agrégés d’événements et de rapports ne s’applique pas aux diagnostics de sécurité. Si vous partagez le chronométrage avec des administrateurs, ils peuvent voir la durée de chaque étape, ainsi que votre nom et votre adresse e-mail, mais pas le contenu des étapes. Si vous partagez aussi des signaux de sécurité sur cet ordinateur, les administrateurs et les assistants qu’ils autorisent à lire les diagnostics peuvent voir les nombres d’approbations éligibles et les temps d’attente pour l’espace de travail et pour vous nominativement. Ni les administrateurs ni les assistants qu’ils autorisent ne peuvent voir votre revue privée par IA.",
        "guard.prompt.dontShare": "Ne pas partager",
        "guard.prompt.keepCurrent": "Conserver l’existant",
        "guard.prompt.decideLater": "Décider plus tard",
        "guard.prompt.share": "Partager",
        "guard.prompt.shareNew": "Partager les nouveaux éléments",
        "guard.prompt.dismissed": "Rien n’est partagé ; vous pouvez réexaminer l’offre ou vérifier le statut plus tard.",
        "guard.prompt.dismissedWidened": "Seul ce que vous avez déjà accepté continue d’être partagé ; vous pouvez réexaminer l’offre ou vérifier le statut plus tard.",
        "guard.prompt.reviewAgain": "Réexaminer l’offre Guard",
        "guard.scope.new": "Nouveau",
        "guard.scope.decisions": "Résultats des garde-fous : si chaque contrôle a autorisé, demandé une approbation ou bloqué, et le type de règle",
        "guard.scope.taskTime": "Durée des tâches, par plages telles que 5–15 min",
        "guard.scope.reviewCycles": "Tours de revue par modification, et si elle a été fusionnée ou fermée",
        "guard.scope.reports": "Rapports que vous choisissez d’envoyer depuis les paramètres, par exemple une clé présumée exposée, un blocage excessif ou un autre problème. Dans les graphiques agrégés, les administrateurs de {org} ne voient les compteurs que pour les types de rapports envoyés ce jour-là par au moins 5 personnes. Personne chez {org} ne peut ouvrir votre rapport. Le personnel de Radient n’ouvre un rapport que lorsque vous nous demandez de l’aide à son sujet ou que la loi l’exige.",
        "guard.scope.traceDetail": "Chronométrage relatif étape par étape de vos tâches, sans contenu (conservé 14 jours)",
        "guard.scope.adminShare": "Autoriser les administrateurs de {org} à voir le chronométrage étape par étape de vos tâches, avec votre nom et votre adresse e-mail, mais sans l’identifiant de votre ordinateur ni l’heure exacte à laquelle la trace a été enregistrée",
        "guard.scopeShort.decisions": "résultats des garde-fous",
        "guard.scopeShort.taskTime": "durée des tâches",
        "guard.scopeShort.reviewCycles": "tours de revue",
        "guard.scopeShort.reports": "rapports",
        "guard.scopeShort.traceDetail": "chronométrage étape par étape",
        "guard.scopeShort.adminShare": "partage avec les administrateurs",
        "guard.reason.newOrg": "{org} a activé Radient Guard.",
        "guard.reason.widened": "{org} souhaite collecter davantage : {scopes}. Tant que vous n’avez pas choisi, Guard continue de partager uniquement ce que vous avez déjà accepté.",
        "guard.reason.reactivated": "{org} a réactivé Radient Guard. Rien n’est partagé tant que vous n’avez pas refait votre choix.",
        "guard.reason.planGap": "Le forfait Team de {org} a expiré puis a été réactivé, donc Guard a de nouveau besoin de votre réponse. Rien n’est partagé tant que vous n’avez pas choisi.",
        "guard.reason.newDevice": "C’est un nouvel ordinateur pour votre compte Radient. Le choix de partage se fait par ordinateur. Faites votre choix pour celui-ci.",
        "guard.reason.rejoined": "De retour dans {org}. Votre précédente réponse a pris fin lors de votre départ. Choisissez à nouveau.",
        "guard.reason.unknown": "Vérifiez ce que {org} demande à partager via Guard.",
        "guard.sharing.titleOn": "DeepSeek Harness partage la télémétrie Guard avec {org}",
        "guard.sharing.titleOff": "Guard est autorisé à partager avec {org}",
        "guard.sharing.sub": "DeepSeek Harness ne partage la télémétrie Guard depuis cet ordinateur qu’après votre activation de l’interrupteur ci-dessous.",
        "guard.sharing.on": "Le partage est activé pour les nouveaux tours DeepSeek Harness.",
        "guard.sharing.off": "Le partage est désactivé pour les nouveaux tours DeepSeek Harness.",
        "guard.sharing.switchLabel": "Partager les nouveaux tours DeepSeek Harness",
        "guard.sharing.switchDesc": "Inclut les nouveaux tours qui commencent tant que cet interrupteur est activé. Un tour déjà en cours n’est jamais inclus.",
        "guard.sharing.v1": "Cette version ne dispose d’aucun sélecteur par session ni d’aucune vérification du contenu sur l’appareil. Chaque nouveau tour est inclus tant que l’interrupteur est activé, y compris un nouveau tour dans une session déjà ouverte. Un tour déjà en cours lorsque le partage est activé n’est jamais inclus.",
        "guard.sharing.scopeNote": "L’interrupteur s’applique aux nouveaux tours sur cet ordinateur. Arrêter le partage met fin à votre consentement pour tous vos ordinateurs.",
        "guard.sharing.onlyTrace": "Cette version collecte uniquement le chronométrage étape par étape des tâches (trace_detail), pas les autres familles de portées.",
        "guard.sharing.scopes": "Portées autorisées : {scopes}.",
        "guard.sharing.pendingNone": "Aucune trace en attente d’envoi.",
        "guard.sharing.pending.one": "{n} trace en attente d’envoi",
        "guard.sharing.pending.many": "{n} traces en attente d’envoi",
        "guard.sharing.pending.other": "{n} traces en attente d’envoi",
        "guard.sharing.stop": "Arrêter le partage",
        "guard.sharing.noTrace": "Ce consentement n’inclut pas le chronométrage étape par étape (trace_detail), donc DeepSeek Harness ne peut pas envoyer de traces Guard. Un propriétaire ou administrateur de l’organisation peut élargir l’offre Guard dans Radient Console ; vérifiez ensuite le statut ici pour y répondre.",
        "guard.stop.title": "Arrêter le partage avec {org} ?",
        "guard.stop.body": "Cette action arrête aussi le partage depuis vos autres ordinateurs. Guard cesse immédiatement tout envoi depuis tous vos ordinateurs et supprime votre chronométrage étape par étape. Les copies dans les sauvegardes disparaissent dans un délai maximal de 31 jours. Les autres enregistrements que vous avez déjà envoyés restent conservés jusqu’à leur expiration : statistiques brutes après 90 jours, totaux publiés et rapports après 180 jours. Les totaux passés qui vous incluent restent publiés. Ils ne vous font jamais apparaître isolément.",
        "guard.stop.bodyNoTrace": "Cette action arrête aussi le partage depuis vos autres ordinateurs. Guard cesse immédiatement tout envoi depuis tous vos ordinateurs. Les autres enregistrements que vous avez déjà envoyés restent conservés jusqu’à leur expiration : statistiques brutes après 90 jours, totaux publiés et rapports après 180 jours. Les totaux passés qui vous incluent restent publiés. Ils ne vous font jamais apparaître isolément.",
        "guard.stop.confirm": "Arrêter le partage",
        "guard.stop.keep": "Continuer à partager",
        "guard.announce.shared": "Consentement Guard enregistré pour {org}.",
        "guard.announce.sharingOn": "Le partage est activé pour les nouveaux tours DeepSeek Harness.",
        "guard.announce.sharingOff": "Le partage est désactivé pour les nouveaux tours DeepSeek Harness.",
        "guard.announce.stopped": "Partage Guard arrêté. Rien n’est partagé depuis cet ordinateur.",
        "tools.saveAndAuthorize": "Enregistrer et autoriser",
        "tools.scopeChangeWarning": "Modifier les groupes d'outils nécessite une nouvelle autorisation OAuth Radient (y compris Google Maps lorsque Maps est sélectionné) et reconnecte brièvement Team Bridge et Agent Hub ainsi que Maps. Vous pouvez rétablir les permissions pour restaurer votre sélection précédente sans invite du navigateur.",
        "tools.revertPermissions": "Rétablir les permissions",
        "tools.revertedPermissions": "Permissions d'outils précédentes restaurées.",
        "tools.status.mapsGrantMismatch": "Incohérence de la permission Maps",
        "tools.status.mapsGrantMismatchBody": "Les outils Google Maps sont encore présents dans votre autorisation Radient alors que Maps est désactivé. Ils sont bloqués dans DeepSeek Harness ; déconnectez les outils Radient pour effacer immédiatement l'autorisation enregistrée ou réautorisez sans Maps.",
        "tools.reason.mapsGrantMismatch": "Les outils Maps sont bloqués jusqu'à ce que vous déconnectiez ou réautorisiez."
      },
      "es": {
        "a11y.opensInConsole": "(se abre en Radient Console)",
        "a11y.opensInNewTab": "(se abre en una pestaña nueva)",
        "a11y.progress": "Progreso",
        "a11y.recordingProgress": "Progreso de grabación",
        "a11y.tabs": "Secciones de Radient",
        "account.account.signOut": "Cerrar sesión",
        "account.account.signedInAs": "Sesión iniciada como {email}",
        "account.account.title": "Cuenta",
        "account.chip.credits": "{amount} de créditos",
        "account.chip.creditsUnavailable": "Créditos no disponibles",
        "account.chip.paymentIssue": "Plan Team · problema de pago",
        "account.chip.planEnded": "Plan Team finalizado",
        "account.chip.trial": "Prueba de Team",
        "account.chip.trialDays.one": "Prueba de Team · {n} día restante",
        "account.chip.trialDays.many": "Prueba de Team · {n} días restantes",
        "account.chip.trialDays.other": "Prueba de Team · {n} días restantes",
        "account.chip.trialEnded": "Prueba de Team finalizada",
        "account.chip.trialEndsToday": "Prueba de Team · termina hoy",
        "account.credits.add": "Añadir créditos",
        "account.credits.balance": "Saldo de créditos",
        "account.credits.empty": "Tu saldo está vacío. Añade créditos para seguir usando modelos y herramientas de pago.",
        "account.credits.failed": "No se pudo cargar tu saldo de créditos.",
        "account.credits.held": "{amount} retenidos",
        "account.credits.last30": "Últimos 30 días",
        "account.credits.loading": "Cargando créditos y uso",
        "account.credits.noUsage": "No hay uso en los últimos 30 días.",
        "account.credits.requests.one": "{n} solicitud",
        "account.credits.requests.many": "{n} solicitudes",
        "account.credits.requests.other": "{n} solicitudes",
        "account.credits.shared": "Los créditos se comparten dentro de tu organización.",
        "account.credits.title": "Créditos y uso",
        "account.credits.tokens.one": "{n} token",
        "account.credits.tokens.many": "{n} tokens",
        "account.credits.tokens.other": "{n} tokens",
        "account.credits.unavailable": "No disponible",
        "account.credits.usageFailed": "No se pudo cargar el uso reciente.",
        "account.credits.viewUsage": "Ver uso",
        "account.credits.yourUsage": "Tu uso · últimos 30 días",
        "account.emailUnavailable": "Correo no disponible",
        "account.loadFailed": "No se pudieron cargar los datos de tu cuenta.",
        "account.local.body": "Los elementos descargados de Agent Hub y tus preferencias de DeepSeek Harness se conservan en este perfil después de cerrar sesión. Los perfiles de Voice Lock se conservan en tu cuenta de Radient hasta que los elimines.",
        "account.local.title": "Qué se conserva en local",
        "account.org.label": "Organización",
        "account.org.personal": "Cuenta personal",
        "account.org.switchFailed": "No se pudo cambiar de organización. Vuelve a intentarlo.",
        "account.org.switched": "Mostrando {organization}.",
        "account.plan.activeBody": "Tu organización tiene el plan Team. Gestiona las plazas y la facturación en Radient Console.",
        "account.plan.daysLeft.one": "{n} día restante",
        "account.plan.daysLeft.many": "{n} días restantes",
        "account.plan.daysLeft.other": "{n} días restantes",
        "account.plan.eligibleBody": "Prueba el plan Team gratis durante 30 días. No se requiere tarjeta de crédito y no se cobra nada automáticamente.",
        "account.plan.endedBody": "Las funciones de Team están en pausa. Suscríbete a Team para restaurarlas.",
        "account.plan.endsToday": "Termina hoy",
        "account.plan.failed": "No se pudo cargar tu plan.",
        "account.plan.loading": "Cargando detalles del plan",
        "account.plan.manage": "Gestionar plan",
        "account.plan.memberBilling": "Un propietario o administrador del equipo puede actualizar la facturación.",
        "account.plan.memberSubscribe": "Un propietario o administrador del equipo puede suscribirse.",
        "account.plan.memberTrial": "Solo un propietario o administrador de la organización puede iniciar una prueba.",
        "account.plan.noOrgBody": "Los planes Team son para organizaciones. Tu cuenta de Radient todavía no está en una organización.",
        "account.plan.noTeamBody": "Suscríbete a Team para usar Team Bridge, Vault, Guard y Agent Hub privado.",
        "account.plan.none": "Sin plan Team",
        "account.plan.openBilling": "Abrir facturación",
        "account.plan.openConsole": "Abrir Radient Console",
        "account.plan.paymentIssue": "Hay un problema con el pago del plan Team. Actualiza tus datos de facturación para conservar las funciones de Team.",
        "account.plan.periodEnd": "El periodo actual termina el {date}",
        "account.plan.seats.one": "{n} plaza",
        "account.plan.seats.many": "{n} plazas",
        "account.plan.seats.other": "{n} plazas",
        "account.plan.startTrial": "Probar Team gratis durante 30 días",
        "account.plan.statusActive": "Activo",
        "account.plan.statusEnded": "Finalizado",
        "account.plan.statusPayment": "Problema de pago",
        "account.plan.statusTrial": "En prueba",
        "account.plan.statusUnknown": "Estado no disponible",
        "account.plan.subscribe": "Suscribirse a Team",
        "account.plan.team": "Plan Team",
        "account.plan.title": "Plan",
        "account.plan.trial": "Prueba de Team",
        "account.plan.trialBody": "Termina el {date}. Las funciones de Team se pausan cuando termina la prueba. No se cobra nada automáticamente.",
        "account.plan.trialBodyNoDate": "Las funciones de Team se pausan cuando termina la prueba. No se cobra nada automáticamente.",
        "account.plan.trialEnded": "Tu prueba de Team terminó el {date}. Las funciones de Team están en pausa.",
        "account.plan.trialEndedBody": "Tus miembros, elementos compartidos y bóvedas se conservan. Suscríbete a Team para restaurarlos.",
        "account.plan.trialEndedNoDate": "Tu prueba de Team ha terminado. Las funciones de Team están en pausa.",
        "account.plan.trialUsed": "Esta organización ya ha utilizado su prueba gratuita.",
        "account.plan.unknown": "Estado del plan no disponible",
        "account.plan.unknownBody": "Abre Radient Console para consultar tu plan.",
        "account.plan.view": "Ver plan",
        "account.plan.whatAfterTrial": "Qué ocurre al terminar la prueba",
        "account.role.admin": "Administrador",
        "account.role.member": "Miembro",
        "account.role.owner": "Propietario",
        "account.signOut.body": "Cerrar sesión termina tu inicio de sesión de Radient en este dispositivo. Los ajustes de Agent Hub y de voz a texto no estarán disponibles hasta que vuelvas a iniciar sesión. Las herramientas de Radient son independientes: siguen conectadas salvo que marques la casilla de abajo.",
        "account.signOut.body2": "Los elementos descargados de Agent Hub y tus preferencias de DSH se conservan en este dispositivo. Los perfiles de Voice Lock se conservan en tu cuenta de Radient.",
        "account.signOut.cancel": "Cancelar",
        "account.signOut.confirm": "Cerrar sesión",
        "account.signOut.disconnect": "Desconectar también las herramientas de Radient",
        "account.signOut.done": "Has cerrado sesión en Radient.",
        "account.signOut.failed": "No se pudo cerrar sesión en Radient. Vuelve a intentarlo.",
        "account.signOut.title": "¿Cerrar sesión en Radient?",
        "account.signOut.toolsNote": "Las herramientas de Radient usan un permiso independiente. Elige si también quieres desconectarlas.",
        "account.signOut.toolsStill": "Has cerrado sesión en Radient. Las herramientas de Radient siguen conectadas.",
        "account.summary.unnamed": "Cuenta de Radient",
        "account.tab": "Cuenta",
        "common.cancel": "Cancelar",
        "common.delete": "Eliminar",
        "common.refreshing": "Actualizando…",
        "common.tryAgain": "Reintentar",
        "common.language": "Idioma",
        "common.languageAuto": "Automático (idioma de la app)",
        "common.working": "Trabajando…",
        "errors.badResponse": "Radient devolvió una respuesta inesperada. Vuelve a intentarlo.",
        "errors.generic": "No se pudo leer tu sesión de Radient. Vuelve a intentarlo.",
        "errors.network": "No se pudo conectar con Radient. Comprueba tu conexión y vuelve a intentarlo.",
        "errors.signInRequired": "Vuelve a iniciar sesión en Radient para continuar.",
        "errors.forbidden": "Radient no permitió esta acción.",
        "errors.quotaExceeded": "Esta cuenta de Radient no tiene créditos.",
        "errors.rateLimited": "Radient está limitando la frecuencia de solicitudes. Espera un momento y vuelve a intentarlo.",
        "errors.timeout": "Radient no respondió a tiempo.",
        "errors.serviceUnavailable": "Radient no está disponible temporalmente. Vuelve a intentarlo.",
        "errors.methodNotAllowed": "Esa acción no es compatible aquí. Recarga y vuelve a intentarlo.",
        "errors.internalError": "Radient no pudo completar esa solicitud. Vuelve a intentarlo.",
        "errors.requestFailed": "Radient no pudo completar esa solicitud. Vuelve a intentarlo.",
        "errors.invalidRequest": "Radient rechazó la solicitud. Comprueba lo que has introducido y vuelve a intentarlo.",
        "header.console": "Abrir Radient Console",
        "header.reload": "Recargar",
        "header.reloadAria": "Recargar los datos de la cuenta de Radient",
        "hub.availableFalse": "Agent Hub no está disponible en esta sesión de DeepSeek Harness.",
        "hub.browse": "Explorar",
        "hub.browseButton": "Explorar Agent Hub",
        "hub.bundleUnsupported": "DeepSeek Harness aún no admite paquetes.",
        "hub.caution": "El contenido de Agent Hub lo escriben usuarios de Radient. Revísalo antes de usarlo.",
        "hub.cautionSkill": "Las habilidades de Agent Hub las escriben usuarios de Radient. Tu agente puede invocar automáticamente las instrucciones de una habilidad, que pueden pedirle que use herramientas o lea archivos. Las actualizaciones automáticas pueden cambiar las instrucciones sin otra revisión. Revísalas antes de instalar.",
        "hub.clearFilters": "Borrar filtros",
        "hub.detail.back": "Volver a Agent Hub",
        "hub.detail.by": "por {authors}",
        "hub.detail.failed": "No se pudo cargar este elemento.",
        "hub.detail.files": "Archivos ({n})",
        "hub.detail.hide": "Ocultar contenido",
        "hub.detail.installHint": "Las habilidades se instalan en este perfil de DeepSeek Harness.",
        "hub.detail.installedNote": "Instalado en este perfil de DeepSeek Harness. Gestiona las actualizaciones en Instalados.",
        "hub.detail.loading": "Cargando elemento…",
        "hub.detail.noDescription": "Sin descripción.",
        "hub.detail.noFiles": "No hay archivos en la lista.",
        "hub.detail.removed": "Este elemento ya no está disponible.",
        "hub.detail.revision": "Revisión {revision}",
        "hub.detail.show": "Mostrar contenido",
        "hub.detail.untitledFile": "Archivo sin título",
        "hub.detail.updated": "Actualizado el {date}",
        "hub.detail.version": "Versión {version}",
        "hub.detail.visibility.org": "Organización",
        "hub.detail.visibility.public": "Público",
        "hub.empty": "Ningún elemento coincide con tu búsqueda.",
        "hub.emptyHint": "Prueba con otra búsqueda o borra los filtros.",
        "hub.error.insufficient_role": "Tu rol en la organización no permite hacer esto.",
        "hub.error.not_a_member": "No eres miembro de esa organización.",
        "hub.error.team_plan_required": "El Agent Hub privado requiere un plan Team.",
        "hub.install": "Instalar",
        "hub.installFailed": "No se pudo instalar. Vuelve a intentarlo.",
        "hub.installSkillOnly": "Solo se pueden instalar habilidades en DeepSeek Harness.",
        "hub.installSuccess": "Se ha instalado {name}.",
        "hub.installUnavailable": "La instalación en DeepSeek Harness aún no está disponible.",
        "hub.installed": "Instalados",
        "hub.installedBadge": "Instalado",
        "hub.installedView.autoSaved": "Se cambió el ajuste de actualización automática.",
        "hub.installedView.autoUpdate": "Actualizar automáticamente",
        "hub.installedView.autoUpdateHelp": "La actualización automática descarga la revisión de Agent Hub correspondiente solo cuando tus archivos locales coinciden con la base instalada. Nunca sobrescribe los cambios locales.",
        "hub.installedView.checkAll": "Buscar actualizaciones",
        "hub.installedView.checking": "Comprobando…",
        "hub.installedView.empty": "Aún no hay elementos de Agent Hub instalados.",
        "hub.installedView.emptyHint": "Explora Agent Hub e instala una habilidad.",
        "hub.installedView.lastChecked": "Última comprobación: {time}",
        "hub.installedView.linkChecked": "Comprobado: {time}",
        "hub.installedView.linkFailed": "No se pudo actualizar este elemento. Vuelve a intentarlo.",
        "hub.installedView.neverChecked": "Aún no comprobado",
        "hub.installedView.remove": "Quitar",
        "hub.installedView.removeBody": "Esto quita la copia de tu perfil de DeepSeek Harness. La ficha en Agent Hub se conserva.",
        "hub.installedView.removeConfirm": "Quitar",
        "hub.installedView.removeTitle": "¿Quitar {name}?",
        "hub.installedView.removed": "Se quitó {name}.",
        "hub.installedView.revision": "Revisión {revision}",
        "hub.installedView.stateConflict": "Conflicto con Agent Hub. La actualización automática está en pausa. Quita y vuelve a instalar la habilidad para sustituir tu copia por la versión de Agent Hub.",
        "hub.installedView.stateFailed": "Error al actualizar",
        "hub.installedView.stateInstalled": "Instalado",
        "hub.installedView.stateLocalModified": "Se encontraron cambios locales. La actualización automática está en pausa. Quita y vuelve a instalar la habilidad para sustituir tu copia por la versión de Agent Hub.",
        "hub.installedView.stateNever": "Aún no comprobado",
        "hub.installedView.stateRemoved": "Ya no está en Agent Hub. Tu copia instalada se conserva.",
        "hub.installedView.stateUpdate": "Actualización disponible",
        "hub.installedView.stateUpdating": "Actualizando…",
        "hub.installedView.syncDone": "Se comprobaron {checked} y se actualizaron {updated}.",
        "hub.installedView.syncFailed": "No se pudieron comprobar las actualizaciones. Vuelve a intentarlo.",
        "hub.installedView.tagConflict": "Conflicto",
        "hub.installedView.tagLocal": "Cambios locales",
        "hub.installedView.tagRemoved": "Ya no está en Agent Hub",
        "hub.installedView.upToDate": "Al día",
        "hub.installedView.update": "Actualizar",
        "hub.installedView.updateAvailable": "Actualización disponible",
        "hub.installing": "Instalando…",
        "hub.kind.agent": "Agentes",
        "hub.kind.agent.one": "Agente",
        "hub.kind.all": "Todos",
        "hub.kind.skill": "Habilidades",
        "hub.kind.skill.one": "Habilidad",
        "hub.kind.team": "Equipos",
        "hub.kind.team.one": "Equipo",
        "hub.kind.unknown.one": "Elemento",
        "hub.kindFilterAria": "Tipo de elemento",
        "hub.loadFailed": "No se pudo cargar Agent Hub. Comprueba tu conexión y vuelve a intentarlo.",
        "hub.loading": "Cargando Agent Hub",
        "hub.mcpNote": "Las acciones de Agent Hub (buscar, obtener, publicar, volver a publicar y eliminar) están disponibles para el asistente cuando Agent Hub está conectado en Herramientas.",
        "hub.modeAria": "Vista de Agent Hub",
        "hub.openDetails": "Abrir detalles de {name}",
        "hub.org.noOrg": "Selecciona una organización para ver su Agent Hub privado.",
        "hub.orgName": "Organización",
        "hub.public": "Público",
        "hub.results.one": "{n} elemento",
        "hub.results.many": "{n} elementos",
        "hub.results.other": "{n} elementos",
        "hub.searchButton": "Buscar",
        "hub.searchFailed": "No se pudo completar la búsqueda. Vuelve a intentarlo.",
        "hub.searchLabel": "Buscar en Agent Hub",
        "hub.searchPlaceholder": "Buscar agentes, habilidades y equipos",
        "hub.searching": "Buscando…",
        "hub.tab": "Agent Hub",
        "hub.untitled": "Elemento sin título",
        "hub.visibilityAria": "Visibilidad",
        "nav": "Radient",
        "signIn.after.more": "Instalar desde Agent Hub y configurar Voice Lock.",
        "signIn.after.plan": "Ver tu plan, créditos y uso reciente.",
        "signIn.after.tools": "Conectar herramientas para tu agente: Team Bridge, Vault, Guard y Agent Hub.",
        "signIn.afterTitle": "Después de iniciar sesión",
        "signIn.button": "Iniciar sesión con Radient",
        "signIn.cancel": "Cancelar",
        "signIn.cancelled": "Inicio de sesión cancelado.",
        "signIn.expired": "Esta solicitud de inicio de sesión ha caducado. Vuelve a empezar.",
        "signIn.failed": "No se completó el inicio de sesión. Vuelve a intentarlo.",
        "signIn.helper": "Abre tu navegador. DeepSeek Harness termina de iniciar sesión cuando regresas.",
        "signIn.lead": "Usa tu cuenta de Radient, tu plan, tus créditos y tus herramientas en DeepSeek Harness.",
        "signIn.openAgain": "Reabrir página de inicio de sesión",
        "signIn.starting": "Abriendo el navegador…",
        "signIn.stateFailed": "No se pudo comprobar tu inicio de sesión de Radient.",
        "signIn.stateLoading": "Leyendo tu sesión de Radient…",
        "signIn.success": "Has iniciado sesión en Radient.",
        "signIn.title": "Iniciar sesión en Radient",
        "signIn.tryAgain": "Reintentar",
        "signIn.waiting": "Esperando a que termines de iniciar sesión…",
        "signIn.waitingBody": "Termina en tu navegador. Esta página se actualiza cuando termines.",
        "tools.applyAfter": "Los cambios se aplican después de autorizarlos.",
        "tools.authorize": "Autorizar herramientas de Radient",
        "tools.browserHelper": "Aprobarás los permisos en tu navegador.",
        "tools.cancel": "Cancelar",
        "tools.cancelled": "Autorización cancelada.",
        "tools.cancelling": "Cancelando…",
        "tools.chooseTool": "Elige una herramienta para conectar",
        "tools.connected": "Herramientas de Radient conectadas.",
        "tools.consoleMcp": "Abrir ajustes de MCP",
        "tools.disconnect": "Desconectar",
        "tools.disconnectBody": "Tu agente perderá el acceso a todas las herramientas de Radient en DeepSeek Harness hasta que vuelvas a conectarlas. Tu sesión de Radient, Voice Lock y los elementos de Agent Hub se mantienen.",
        "tools.disconnectConfirm": "Desconectar herramientas",
        "tools.disconnectFailed": "No se pudieron desconectar las herramientas de Radient. Vuelve a intentarlo.",
        "tools.disconnectTitle": "¿Desconectar las herramientas de Radient?",
        "tools.disconnected": "Herramientas de Radient desconectadas.",
        "tools.lead": "Conecta las herramientas que tu agente puede usar. Se proporcionan a través de MCP alojado de Radient y aparecen en DeepSeek Harness como herramientas mcp__radient__*.",
        "tools.openAuthAgain": "Reabrir página de autorización",
        "tools.openingBrowser": "Abriendo el navegador…",
        "tools.permissions.base": "Radient siempre solicita mcp:read para que tu agente pueda ver qué herramientas puede usar tu cuenta.",
        "tools.permissions.next": "Se solicitan en la próxima autorización",
        "tools.permissions.none": "No se han solicitado permisos — no hay herramientas seleccionadas.",
        "tools.permissions.summary": "Permisos solicitados",
        "tools.permissionsCount.one": "Permisos solicitados para {n} herramienta",
        "tools.permissionsCount.many": "Permisos solicitados para {n} herramientas",
        "tools.permissionsCount.other": "Permisos solicitados para {n} herramientas",
        "tools.policy": "La disponibilidad de las herramientas también depende de la política de MCP y del rol de tu organización.",
        "tools.reason.binding": "El vínculo de autorización cambió.",
        "tools.reason.expired": "Autorización caducada.",
        "tools.reason.generic": "La conexión de herramientas requiere atención.",
        "tools.reason.missing": "Aún sin concesión de herramientas.",
        "tools.reason.rejected": "Autorización rechazada.",
        "tools.reason.scope": "Los permisos solicitados cambiaron.",
        "tools.reauthorise": "Volver a autorizar",
        "tools.save": "Guardar herramientas",
        "tools.saveFailed": "No se pudo guardar tu selección de herramientas. Vuelve a intentarlo.",
        "tools.saving": "Guardando…",
        "tools.scope.bridge.manage": "Gestionar canales y miembros",
        "tools.scope.bridge.read": "Leer mensajes de agentes y salas",
        "tools.scope.bridge.write": "Enviar mensajes de agentes",
        "tools.scope.guard.read": "Leer análisis de Guard",
        "tools.scope.hub.read": "Buscar en Agent Hub",
        "tools.scope.hub.write": "Publicar en Agent Hub",
        "tools.scope.maps.read": "Buscar lugares y rutas en Google Maps (se cobra por llamada)",
        "tools.scope.mcp.read": "Ver qué herramientas de Radient puede usar tu cuenta",
        "tools.scope.pass.read": "Leer tu uso y modelos de Radient",
        "tools.scope.unknown": "Permiso de Radient",
        "tools.scope.vault.read": "Ver metadatos de credenciales del equipo",
        "tools.selectionChanged": "Selección modificada — vuelve a autorizar para aplicarla.",
        "tools.selectionChangedBody": "Tu sesión de Radient se mantiene.",
        "tools.separateGrants": "El permiso de tu sesión de Radient es independiente de la concesión de herramientas. La política de la organización y tu rol pueden restringir aún más las herramientas.",
        "tools.status.connected": "Conectado",
        "tools.status.connectedBody": "Tu agente puede usar tus herramientas de Radient.",
        "tools.status.connectedCount.one": "Tu agente puede usar {n} herramienta de Radient.",
        "tools.status.connectedCount.many": "Tu agente puede usar {n} herramientas de Radient.",
        "tools.status.connectedCount.other": "Tu agente puede usar {n} herramientas de Radient.",
        "tools.status.connecting": "Conectando…",
        "tools.status.connectingBody": "Completando la conexión con Radient.",
        "tools.status.disabled": "Desactivado",
        "tools.status.disabledBody": "Las herramientas de Radient están desactivadas.",
        "tools.status.failed": "Fallo de conexión",
        "tools.status.failedBody": "No se pudo conectar con las herramientas de Radient.",
        "tools.status.needsAuth": "Requiere autorización",
        "tools.status.needsAuthBody": "Autoriza las herramientas de Radient para que tu agente tenga acceso.",
        "tools.status.noTools": "No hay herramientas activadas.",
        "tools.status.noToolsBody": "Marca algunas herramientas arriba y guarda tu selección.",
        "tools.status.notConnected": "No conectado",
        "tools.status.notConnectedBody": "Tu agente aún no puede usar las herramientas de Radient.",
        "tools.status.reauth": "Permisos modificados — vuelve a autorizar",
        "tools.status.reauthBody": "Autoriza los permisos nuevos para aplicarlos. Tu sesión de Radient se mantiene.",
        "tools.status.reconnecting": "Reconectando…",
        "tools.status.reconnectingBody": "Reconectando con las herramientas de Radient.",
        "tools.status.waiting": "Esperando autorización",
        "tools.status.waitingBody": "Termina en tu navegador. Esta página se actualiza cuando termines.",
        "tools.tab": "Herramientas",
        "tools.teamPlan": "Plan Team",
        "tools.tool.bridge.desc": "Envía y lee mensajes de agentes en los canales y chats de grupo de tu organización.",
        "tools.tool.bridge.name": "Team Bridge",
        "tools.tool.guard.desc": "Lee los análisis de Guard sobre controles de seguridad, uso y diagnóstico para ti o tu organización.",
        "tools.tool.guard.name": "Guard",
        "tools.tool.hub.desc": "Permite a tu agente buscar, hacer pull y publicar agentes, habilidades y equipos.",
        "tools.tool.hub.name": "Agent Hub",
        "tools.tool.maps.desc": "Permite a tu agente buscar lugares, rutas y mapas en Google Maps. Se cobra por llamada de tu saldo de crédito de Radient a las tarifas de Google. Los resultados se muestran en pantalla y están marcados para no leerse en voz alta.",
        "tools.tool.maps.name": "Radient Maps",
        "tools.tool.pass.desc": "Permite a tu agente leer tu uso de Radient y los modelos disponibles.",
        "tools.tool.pass.name": "Uso de la cuenta",
        "tools.tool.vault.desc": "Ve las credenciales del equipo y ábrelas en Radient Console. Los valores secretos nunca entran en la conversación.",
        "tools.tool.vault.name": "Vault",
        "tools.unavailable": "Las herramientas de Radient no están disponibles en esta sesión de DeepSeek Harness.",
        "voice.about": "Acerca de la voz a texto de Radient y Voice Lock",
        "voice.aboutBody": "La función de voz a texto de Radient envía el audio que dictas al servicio de voz de Radient. El audio de registro se procesa en memoria y se descarta; Radient guarda una huella de voz cifrada para cada perfil. Con Voice Lock activado, el audio sigue enviándose a Radient, pero solo se transcribe tu voz registrada.",
        "voice.sttTitle": "Voz a texto de Radient",
        "voice.sttLead": "Usa la función de voz a texto de Radient para el dictado en DeepSeek Harness. El audio que grabas se envía al servicio de voz de Radient para su transcripción.",
        "voice.sttBackground": "El reconocimiento de voz estándar puede incluir otras voces y habla de fondo en tu grabación. Voice Lock, más abajo, puede limitar la transcripción a tu voz registrada.",
        "voice.sttToggle": "Usar voz a texto de Radient para el dictado",
        "voice.sttOn": "Activado — el dictado usa voz a texto de Radient.",
        "voice.sttOff": "Desactivado — el dictado usa {provider}.",
        "voice.useStt": "Usar voz a texto de Radient",
        "voice.lockTitle": "Voice Lock",
        "voice.lockLead": "Voice Lock es opcional. Filtra la voz a texto de Radient para que solo se transcriba tu voz registrada. El audio sigue enviándose a Radient para su procesamiento.",
        "voice.lockToggle": "Usar Voice Lock para el dictado",
        "voice.lockOn": "Activado — el dictado se limita a tu voz registrada.",
        "voice.lockOff": "Desactivado — la voz a texto de Radient transcribirá la grabación normalmente.",
        "voice.lockNeedsStt": "Activa primero la voz a texto de Radient más arriba.",
        "voice.lockNeedsProfile": "Configura un perfil de voz para activar Voice Lock.",
        "voice.lockOnDone": "Voice Lock está activado para el dictado.",
        "voice.lockOffDone": "Voice Lock está desactivado. La voz a texto de Radient sigue activada.",
        "voice.consent.agree": "Aceptar y empezar a grabar",
        "voice.consent.checkbox": "Entiendo y doy mi consentimiento para registrar mi huella de voz (v{version}).",
        "voice.consent.fieldsLabel": "Información completa de privacidad",
        "voice.consent.heading.batch": "Transcripción por lotes",
        "voice.consent.heading.enrollment": "Cómo se procesa el audio de registro",
        "voice.consent.heading.live": "Transcripción en vivo",
        "voice.consent.heading.retention": "Conservación y eliminación",
        "voice.consent.heading.storage": "Cómo se almacena tu huella de voz",
        "voice.consent.heading.vendor": "Condiciones del proveedor de transcripción",
        "voice.consent.lead": "Lee en voz alta dos frases cortas para que el dictado solo conserve tu voz.",
        "voice.consent.limitExpiry": "Los perfiles caducan tras {n} meses sin uso.",
        "voice.consent.limitProfiles": "Hasta {n} perfiles de voz.",
        "voice.consent.limitSamples": "Hasta {n} muestras por perfil.",
        "voice.consent.loadFailed": "No se pudo cargar la información de privacidad. Comprueba tu conexión y vuelve a intentarlo.",
        "voice.consent.loading": "Cargando información de privacidad…",
        "voice.consent.noDetails": "No hay detalles de privacidad adicionales disponibles.",
        "voice.consent.stale": "La información de privacidad cambió. Revisa y confirma las condiciones actualizadas para continuar.",
        "voice.consent.title": "Configurar Voice Lock",
        "voice.consent.version": "Versión del consentimiento {version}",
        "voice.consent.zeroRetention": "Modo de conservación cero",
        "voice.currentOther": "La función de voz a texto de Radient está activada, pero DeepSeek Harness usa {provider} para el dictado.",
        "voice.defaultChanged": "Se cambió el perfil de voz predeterminado.",
        "voice.defaultFailed": "No se pudo cambiar el perfil de voz predeterminado. Vuelve a intentarlo.",
        "voice.error.clipped": "Fue demasiado fuerte para tu micrófono. Aléjate un poco y vuelve a intentarlo.",
        "voice.error.consentStale": "La información de privacidad cambió. Revisa y confirma las condiciones actualizadas para continuar.",
        "voice.error.generic": "La calibración de voz falló. Comprueba tu micrófono y vuelve a intentarlo.",
        "voice.error.invalidAudio": "No se pudo leer esa grabación. Comprueba tu micrófono y vuelve a intentarlo.",
        "voice.error.limit": "Has alcanzado el límite de perfiles de voz. Elimina uno para añadir otro.",
        "voice.error.lowSnr": "Hay demasiado ruido de fondo. Acércate al micrófono o busca un lugar más silencioso y vuelve a intentarlo.",
        "voice.error.multiSpeaker": "Se detectó más de una voz. Graba sin otras personas en un lugar tranquilo y vuelve a intentarlo.",
        "voice.error.personalAuth": "La voz a texto de Radient necesita que inicies sesión con una cuenta personal de Radient. Vuelve a iniciar sesión para continuar.",
        "voice.error.plan": "Voice Lock no está incluido en tu plan.",
        "voice.error.sampleLimit": "Este perfil ya tiene el máximo de muestras.",
        "voice.error.tooLarge": "Esa grabación era demasiado grande para subirla. Prueba con una frase más corta.",
        "voice.error.tooLong": "Fue demasiado largo. Di la frase a un ritmo natural y luego detente.",
        "voice.error.tooShort": "Fue un poco corto. Di la frase completa en voz alta y vuelve a intentarlo.",
        "voice.errors.network": "No se pudo conectar con Radient. Comprueba tu conexión y vuelve a intentarlo.",
        "voice.mic.back": "Volver",
        "voice.mic.deniedBody": "Permite el acceso al micrófono para este sitio en tu navegador y vuelve a intentarlo.",
        "voice.mic.deniedBodyDesktop": "Permite el acceso al micrófono para DeepSeek Harness en los ajustes del sistema y vuelve a intentarlo.",
        "voice.mic.deniedTitle": "El acceso al micrófono está bloqueado.",
        "voice.mic.insecureBody": "Abre DeepSeek Harness mediante una conexión segura para configurar Voice Lock.",
        "voice.mic.insecureTitle": "Esta página no puede usar el micrófono.",
        "voice.mic.noneBody": "Conecta un micrófono y vuelve a intentarlo.",
        "voice.mic.noneTitle": "No se encontró ningún micrófono.",
        "voice.mic.permissionHint": "Tu navegador pedirá permiso para usar el micrófono.",
        "voice.mic.processingErrorBody": "Prueba a grabar de nuevo.",
        "voice.mic.processingErrorTitle": "No se pudo procesar esa grabación.",
        "voice.mic.recordingErrorBody": "Prueba a grabar de nuevo.",
        "voice.mic.recordingErrorTitle": "La grabación se detuvo de forma inesperada.",
        "voice.mic.unavailableBody": "Cierra cualquier app que esté usando el micrófono y vuelve a intentarlo.",
        "voice.mic.unavailableTitle": "El micrófono no está disponible.",
        "voice.mic.unsupportedBody": "Usa la app de escritorio de DeepSeek Harness o un navegador actualizado para configurar Voice Lock.",
        "voice.mic.unsupportedTitle": "Este navegador no puede grabar audio.",
        "voice.notAuth": "Voice Lock es un filtro de voz, nunca un factor de autenticación.",
        "voice.offDone": "La función de voz a texto de Radient está desactivada. El dictado vuelve a usar {provider}.",
        "voice.onDone": "La función de voz a texto de Radient está activada para el dictado.",
        "voice.profiles.add": "Añadir perfil",
        "voice.profiles.addSample": "Añadir muestra de micrófono",
        "voice.profiles.created": "Perfil de voz guardado.",
        "voice.profiles.default": "Predeterminado",
        "voice.profiles.deleteBody": "Esto elimina {label} y sus datos de voz de tu cuenta de Radient. Esta acción no se puede deshacer.",
        "voice.profiles.deleteBodyOnly": "Es tu único perfil. Si Voice Lock está activado, se desactivará; el ajuste de voz a texto de Radient no cambia.",
        "voice.profiles.deleteConfirm": "Eliminar perfil",
        "voice.profiles.deleteTitle": "¿Eliminar este perfil de voz?",
        "voice.profiles.deleted": "Perfil de voz eliminado.",
        "voice.profiles.editLabel": "Editar etiqueta",
        "voice.profiles.empty": "Aún no hay perfil de voz",
        "voice.profiles.emptyBody": "Configura un perfil de voz para activar Voice Lock. Leerás dos frases cortas.",
        "voice.profiles.expires": "Caduca el {date}",
        "voice.profiles.fallbackLabel": "Perfil de voz {n}",
        "voice.profiles.labelLabel": "Etiqueta del perfil",
        "voice.profiles.lastUsed": "Usado por última vez el {date}",
        "voice.profiles.limit": "Has alcanzado el límite de {n} perfiles de voz. Elimina uno para añadir otro.",
        "voice.profiles.loadFailed": "No se pudieron cargar tus perfiles de voz.",
        "voice.profiles.loading": "Cargando perfiles de voz",
        "voice.profiles.neverUsed": "Nunca usado",
        "voice.profiles.renameSave": "Guardar etiqueta",
        "voice.profiles.renamed": "Etiqueta del perfil actualizada.",
        "voice.profiles.sampleLimit": "Este perfil ya tiene el máximo de muestras ({n}).",
        "voice.profiles.sensitivityTitle": "Sensibilidad para {label}",
        "voice.profiles.setup": "Configurar Voice Lock",
        "voice.profiles.setupTime": "Tarda unos 30 segundos.",
        "voice.profiles.test": "Probar micrófono",
        "voice.profiles.titleMany": "Perfiles de voz",
        "voice.profiles.titleOne": "Perfil de voz",
        "voice.profiles.useForDictation": "Usar {label} para el dictado",
        "voice.providerFailed": "No se pudo cambiar tu proveedor de dictado. Vuelve a intentarlo.",
        "voice.providerFallback": "tu proveedor de dictado anterior",
        "voice.providerName": "Voz a texto de Radient",
        "voice.providerUnknown": "DeepSeek Harness no especifica el proveedor seleccionado.",
        "voice.record.canStop": "Ya puedes detener la grabación.",
        "voice.record.cancel": "Cancelar",
        "voice.record.checking": "Comprobando audio…",
        "voice.record.elapsed": "{s} s",
        "voice.record.gotIt": "Entendido",
        "voice.record.keepGoing": "Sigue hablando…",
        "voice.record.label": "Etiqueta del perfil",
        "voice.record.labelDefault": "Mi voz",
        "voice.record.listening": "Escuchando…",
        "voice.record.max": "30 s máx.",
        "voice.record.minHelp": "Habla con naturalidad durante unos 5–8 segundos y luego detente.",
        "voice.record.normalInstruction": "Di esto en voz alta con tu voz habitual.",
        "voice.record.notAuth": "Voice Lock es un filtro de voz, nunca un factor de autenticación.",
        "voice.record.overview": "Configura Voice Lock y graba dos tomas cortas.",
        "voice.record.phraseNormal": "Examina este espacio de trabajo y dime qué cambios aún necesitan revisión.",
        "voice.record.phraseQuiet": "Resume las notas de esta tarde y dime qué necesita atención antes de mañana por la mañana.",
        "voice.record.phraseSample": "Muestra las actualizaciones recientes de este espacio de trabajo y destaca lo que aún necesita una decisión.",
        "voice.record.quietInstruction": "Apóyate un poco hacia atrás y dilo un poco más bajo.",
        "voice.record.quietOptional": "Ahora graba la toma más suave para terminar tu perfil de voz.",
        "voice.record.recordQuiet": "Grabar toma más suave",
        "voice.record.requesting": "Esperando permiso para el micrófono…",
        "voice.record.retakeQuiet": "Repetir toma más suave",
        "voice.record.retry": "Reintentar",
        "voice.record.save": "Guardar huella de voz",
        "voice.record.saveFailed": "Radient no pudo guardar tu perfil de voz. Vuelve a intentarlo.",
        "voice.record.savedBoth": "Las dos grabaciones están listas.",
        "voice.record.savedBothBody": "Puedes repetir la grabación más suave o guardar tu perfil ahora.",
        "voice.record.savedNormal": "Tu grabación con voz normal se guardó en memoria.",
        "voice.record.saving": "Guardando tu perfil de voz…",
        "voice.record.secondsReadout": "{s} segundos grabados. Intenta que sea de 5 a 8 segundos.",
        "voice.record.start": "Iniciar grabación",
        "voice.record.step.consent": "Paso 1 de 3 · Consentimiento",
        "voice.record.step.normal": "Paso 2 de 3 · Voz normal",
        "voice.record.step.quiet": "Paso 3 de 3 · Voz más suave",
        "voice.record.stop": "Terminar de hablar",
        "voice.record.tooShort": "Fue un poco corto. Di la frase completa en voz alta y vuelve a intentarlo.",
        "voice.sample.added": "Muestra de micrófono añadida.",
        "voice.sample.failed": "No se pudo añadir esta muestra de micrófono. Vuelve a intentarlo.",
        "voice.sample.lead": "Graba con el micrófono que quieras que use este perfil para reconocerte.",
        "voice.sample.title": "Añadir muestra de micrófono",
        "voice.sensitivity.failed": "No se pudo guardar la sensibilidad. Vuelve a intentarlo.",
        "voice.sensitivity.help.relaxed": "Coincidencia más fácil en entornos con más ruido.",
        "voice.sensitivity.help.standard": "Coincidencia equilibrada para entornos cotidianos como un escritorio o una habitación.",
        "voice.sensitivity.help.strict": "Coincidencia más estricta. Tu propia voz puede rechazarse más a menudo.",
        "voice.sensitivity.relaxed": "Relajada",
        "voice.sensitivity.standard": "Estándar",
        "voice.sensitivity.strict": "Estricta",
        "voice.speechUnavailable": "El dictado no está activado en DeepSeek Harness.",
        "voice.speechUnavailableHelp": "Activa Voice Input en Plugins y luego vuelve aquí.",
        "voice.tab": "Voz a texto",
        "voice.test.again": "Probar de nuevo",
        "voice.test.cancel": "Cancelar",
        "voice.test.checking": "Comprobando tu voz…",
        "voice.test.details": "Detalles",
        "voice.test.done": "Listo",
        "voice.test.effectiveThreshold": "Umbral efectivo {threshold}",
        "voice.test.failClosedNote": "Con tu ajuste actual, este dictado se bloquearía.",
        "voice.test.failed": "No se pudo probar tu micrófono. Vuelve a intentarlo.",
        "voice.test.lead": "Di una frase corta. Voice Lock comprobará si coincide con {label}.",
        "voice.test.matched": "Coincide con tu voz",
        "voice.test.matchedBody": "Voice Lock dejaría pasar este dictado.",
        "voice.test.notMatched": "No coincide con tu voz",
        "voice.test.notMatchedBody": "Voice Lock no dejaría pasar este dictado. Vuelve a intentarlo en un lugar tranquilo. Si has cambiado de micrófono, añade una muestra de micrófono.",
        "voice.test.score": "Puntuación de coincidencia {score}",
        "voice.test.snr": "SNR: {snr} dB",
        "voice.test.start": "Iniciar prueba",
        "voice.test.threshold": "Umbral {threshold}",
        "voice.test.title": "Probar el micrófono",
        "voice.test.voiced": "{seconds} s de voz",
        "voice.record.maxSeconds": "{s} s máx.",
        "voice.test.hint": "Graba de 2 a 5 segundos y luego detente.",
        "voice.test.readout": "{s} segundos grabados.",
        "voice.failClosed": "Si Voice Lock no encuentra coincidencia con tu voz, el dictado se bloquea.",
        "voice.currentProviderLine": "proveedor actual de dictado en DSH: {provider}",
        "voice.profiles.count.one": "{n} perfil de voz",
        "voice.profiles.count.many": "{n} perfiles de voz",
        "voice.profiles.count.other": "{n} perfiles de voz",
        "account.signInAgain": "Volver a iniciar sesión",
        "account.signOut.residual": "El token de acceso actual sigue siendo válido hasta que caduque. Desconectar las herramientas solo termina su conexión en este DeepSeek Harness; revoca el acceso en Radient Console para terminarlo también en otros entornos.",
        "hub.org.teamPlanTitle": "El Agent Hub privado de {org} forma parte del plan Team.",
        "hub.org.teamPlanBody": "Comparte agentes, habilidades y equipos de forma privada con tu organización.",
        "hub.org.viewTeamPlan": "Ver plan Team",
        "hub.org.noAccess": "No tienes acceso al Agent Hub privado de {org}.",
        "hub.org.askAdmin": "Pide a un propietario o administrador de la organización que mejore el plan.",
        "voice.record.discardTitle": "¿Dejar de configurar Voice Lock?",
        "voice.record.discardBody": "Tus grabaciones no se guardarán.",
        "voice.record.keepRecording": "Seguir grabando",
        "voice.record.discard": "Descartar grabaciones",
        "voice.record.back": "Volver",
        "voice.record.retakeNormal": "Repetir toma con voz normal",
        "guard.tab": "Guard",
        "guard.intro": "Radient Guard es un programa de telemetría opcional y por organización para DeepSeek Harness. Esta pestaña es independiente de las herramientas de Guard que tu agente puede conectar en Herramientas. Para compartir se necesita tu consentimiento aquí y, por separado, activar el interruptor de compartir cuando el consentimiento esté activo.",
        "guard.loading": "Comprobando el estado de Radient Guard…",
        "guard.loadingAction": "Comprobando…",
        "guard.refresh": "Comprobar estado",
        "guard.openConsole": "Abrir Guard en Radient Console",
        "guard.unknownOrg": "tu organización",
        "guard.error.loadTitle": "No se pudo comprobar Radient Guard.",
        "guard.error.loadBody": "No se pudo cargar el estado de Guard. Comprueba tu conexión y vuelve a intentarlo.",
        "guard.error.load": "No se pudo comprobar el estado de Radient Guard.",
        "guard.error.consent": "Guard no pudo registrar tu elección. Vuelve a intentarlo.",
        "guard.error.share": "Guard no pudo cambiar el interruptor de compartir. Vuelve a intentarlo.",
        "guard.error.stop": "Guard no pudo detener la función de compartir. Vuelve a intentarlo.",
        "guard.unavailable.title": "Radient Guard no está disponible para esta organización.",
        "guard.unavailable.body": "Es posible que Guard esté desactivado o que esta cuenta no tenga acceso. Un propietario o administrador de la organización puede comprobarlo en Radient Console.",
        "guard.orgOff.title": "Radient Guard está desactivado para {org}.",
        "guard.orgOff.body": "Un propietario o administrador de la organización puede activarlo en Radient Console.",
        "guard.lapsed.title": "Radient Guard necesita un plan Team activo para {org}.",
        "guard.lapsed.body": "El plan Team de la organización ha caducado. Pide a un propietario o administrador que lo renueve, o abre Radient Console para ver el plan.",
        "guard.membership.title": "Tu pertenencia a {org} ha terminado.",
        "guard.membership.body": "Compartir datos de Guard está detenido para esta cuenta. Si necesitas volver a tener acceso, pídeselo a un propietario o administrador de la organización.",
        "guard.stopped.title": "Dejaste de compartir estadísticas de Guard.",
        "guard.stopped.body": "No se está compartiendo nada desde esta computadora. Vuelve a comprobar el estado de Guard si quieres compartir.",
        "guard.stopped.serverTitle": "Se detuvo el envío de datos de Guard desde esta computadora.",
        "guard.stopped.serverBody": "DeepSeek Harness ya no está enviando telemetría de Guard desde esta computadora. Comprueba el estado para ver si se puede reanudar el envío.",
        "guard.unknown.title": "El estado de Guard aún no se ha cargado.",
        "guard.unknown.body": "Comprueba el estado para ver si tu organización usa Guard.",
        "guard.prompt.title": "¿Compartir estadísticas de Guard con {org}?",
        "guard.prompt.wouldSend": "Desde esta computadora, para los turnos nuevos que inicies en DeepSeek Harness después de activar compartir, Guard enviaría:",
        "guard.prompt.never": "Nunca se envían: rutas de archivo, comandos, prompts, código, salidas de modelos ni argumentos de herramientas.",
        "guard.prompt.inProgress": "Un turno que ya esté en curso cuando se activa compartir nunca se incluye.",
        "guard.prompt.onlyTrace": "Esta versión de DeepSeek Harness solo envía tiempos paso a paso de las tareas (trace_detail). No recopila las otras familias mencionadas arriba.",
        "guard.prompt.v1": "Esta versión aún no tiene selector de sesiones ni comprobación local de contenido. Mientras compartir esté activado, se incluye cada turno nuevo en esta computadora, incluido un turno nuevo en una sesión que ya esté abierta. Un turno que ya esté en curso cuando se activa compartir nunca se incluye.",
        "guard.prompt.whoSees": "Quién ve qué",
        "guard.prompt.whoSeesBody": "El mínimo de 5 personas para los gráficos agregados de eventos e informes no se aplica a los diagnósticos de seguridad. Si compartes los tiempos con los administradores, pueden ver cuánto tardó cada paso, junto con tu nombre y correo electrónico, pero no el contenido de los pasos. Si también compartes señales de seguridad en esa computadora, los administradores y los asistentes que ellos autoricen para leer diagnósticos pueden ver el recuento de aprobaciones elegibles y los tiempos de espera del espacio de trabajo, y también los tuyos asociados a tu nombre. Ni los administradores ni los asistentes pueden ver tu revisión privada de IA.",
        "guard.prompt.dontShare": "No compartir",
        "guard.prompt.keepCurrent": "Mantener lo actual",
        "guard.prompt.decideLater": "Decidir más tarde",
        "guard.prompt.share": "Compartir",
        "guard.prompt.shareNew": "Compartir los elementos nuevos",
        "guard.prompt.dismissed": "No se comparte nada. Puedes revisar la propuesta de nuevo o comprobar el estado más tarde.",
        "guard.prompt.dismissedWidened": "Sigues compartiendo solo lo que ya habías aceptado. Puedes revisar la propuesta de nuevo o comprobar el estado más tarde.",
        "guard.prompt.reviewAgain": "Revisar la propuesta de Guard",
        "guard.scope.new": "Nuevo",
        "guard.scope.decisions": "Resultados de controles de seguridad: si cada comprobación permitió, preguntó o bloqueó y el tipo de regla",
        "guard.scope.taskTime": "Tiempo de tarea, en rangos como 5–15 min",
        "guard.scope.reviewCycles": "Rondas de revisión por cambio y si se hizo merge o se cerró",
        "guard.scope.reports": "Informes que eliges enviar desde ajustes, como una posible clave expuesta, demasiados bloqueos u otro problema. En los gráficos agregados, los administradores de {org} solo ven recuentos de los tipos de informe que al menos 5 personas enviaron ese día. Nadie en {org} puede abrir tu informe. El personal de Radient solo abre un informe cuando nos pides ayuda con él o la ley lo exige.",
        "guard.scope.traceDetail": "Tiempos relativos paso a paso de tus tareas, sin contenido (se conservan 14 días)",
        "guard.scope.adminShare": "Permitir que los administradores de {org} vean los tiempos paso a paso de tus tareas con tu nombre y correo electrónico, pero sin el ID de tu computadora ni la hora exacta en que se registró la traza",
        "guard.scopeShort.decisions": "resultados de controles de seguridad",
        "guard.scopeShort.taskTime": "tiempo de tarea",
        "guard.scopeShort.reviewCycles": "rondas de revisión",
        "guard.scopeShort.reports": "informes",
        "guard.scopeShort.traceDetail": "tiempos paso a paso",
        "guard.scopeShort.adminShare": "compartir con administradores",
        "guard.reason.newOrg": "{org} activó Radient Guard.",
        "guard.reason.widened": "{org} quiere recopilar más: {scopes}. Hasta que elijas, Guard sigue compartiendo solo lo que ya habías aceptado.",
        "guard.reason.reactivated": "{org} volvió a activar Radient Guard. No se comparte nada hasta que vuelvas a elegir.",
        "guard.reason.planGap": "El plan Team de {org} caducó y se reinició, por lo que Guard necesita tu respuesta de nuevo. No se comparte nada hasta que elijas.",
        "guard.reason.newDevice": "Esta computadora es nueva para tu cuenta de Radient. Eliges por computadora, así que elige para esta.",
        "guard.reason.rejoined": "Has vuelto a unirte a {org}. Tu respuesta anterior terminó cuando saliste, así que elige de nuevo.",
        "guard.reason.unknown": "Revisa lo que {org} pide compartir a través de Guard.",
        "guard.sharing.titleOn": "DeepSeek Harness está compartiendo telemetría de Guard con {org}",
        "guard.sharing.titleOff": "Has permitido que Guard comparta con {org}",
        "guard.sharing.sub": "DeepSeek Harness comparte telemetría de Guard desde esta computadora solo después de que actives el interruptor de abajo.",
        "guard.sharing.on": "Compartir está activado para los turnos nuevos de DeepSeek Harness.",
        "guard.sharing.off": "Compartir está desactivado para los turnos nuevos de DeepSeek Harness.",
        "guard.sharing.switchLabel": "Compartir turnos nuevos de DeepSeek Harness",
        "guard.sharing.switchDesc": "Incluye los turnos nuevos que empiecen mientras este interruptor esté activado. Un turno que ya esté en curso nunca se incluye.",
        "guard.sharing.v1": "Esta versión no tiene selector de sesiones ni comprobación local de contenido. Mientras el interruptor esté activado, se incluye cada turno nuevo, incluido un turno nuevo en una sesión que ya esté abierta. Un turno que ya esté en curso cuando se activa compartir nunca se incluye.",
        "guard.sharing.scopeNote": "El interruptor se aplica a los turnos nuevos de esta computadora. Dejar de compartir pone fin a tu consentimiento para todas tus computadoras.",
        "guard.sharing.onlyTrace": "Esta versión recopila solo tiempos paso a paso de las tareas (trace_detail), no las otras familias de ámbitos.",
        "guard.sharing.scopes": "Ámbitos que permitiste: {scopes}.",
        "guard.sharing.pendingNone": "No hay trazas pendientes de envío.",
        "guard.sharing.pending.one": "{n} traza pendiente de envío",
        "guard.sharing.pending.many": "{n} trazas pendientes de envío",
        "guard.sharing.pending.other": "{n} trazas pendientes de envío",
        "guard.sharing.stop": "Dejar de compartir",
        "guard.sharing.noTrace": "Este consentimiento no incluye tiempos paso a paso (trace_detail), por lo que DeepSeek Harness no puede enviar trazas de Guard. Un propietario o administrador de la organización puede ampliar la propuesta de Guard en Radient Console; comprueba el estado aquí después para responderla.",
        "guard.stop.title": "¿Dejar de compartir con {org}?",
        "guard.stop.body": "Esto también detiene el envío desde otras computadoras. Guard deja de enviar desde todas tus computadoras ahora y elimina tus tiempos paso a paso. Las copias en respaldos se eliminan en un plazo máximo de 31 días. Los demás registros que ya enviaste se conservan hasta que caduquen: estadísticas sin procesar a los 90 días, totales publicados e informes a los 180 días. Los totales anteriores que te incluían siguen publicados. Nunca te muestran de forma individual.",
        "guard.stop.bodyNoTrace": "Esto también detiene el envío desde otras computadoras. Guard deja de enviar desde todas tus computadoras ahora. Los demás registros que ya enviaste se conservan hasta que caduquen: estadísticas sin procesar a los 90 días, totales publicados e informes a los 180 días. Los totales anteriores que te incluían siguen publicados. Nunca te muestran de forma individual.",
        "guard.stop.confirm": "Dejar de compartir",
        "guard.stop.keep": "Seguir compartiendo",
        "guard.announce.shared": "Consentimiento de Guard registrado para {org}.",
        "guard.announce.sharingOn": "Compartir está activado para los turnos nuevos de DeepSeek Harness.",
        "guard.announce.sharingOff": "Compartir está desactivado para los turnos nuevos de DeepSeek Harness.",
        "guard.announce.stopped": "Se detuvo el envío de Guard. No se está compartiendo nada desde esta computadora.",
        "tools.saveAndAuthorize": "Guardar y autorizar",
        "tools.scopeChangeWarning": "Cambiar los grupos de herramientas requiere volver a autorizar OAuth de Radient (incluido Google Maps si Maps está seleccionado) y reconecta brevemente Team Bridge y Agent Hub además de Maps. Puedes revertir los permisos para restaurar tu selección anterior sin aviso del navegador.",
        "tools.revertPermissions": "Revertir permisos",
        "tools.revertedPermissions": "Permisos de herramientas anteriores restaurados.",
        "tools.status.mapsGrantMismatch": "Discordancia de permisos de Maps",
        "tools.status.mapsGrantMismatchBody": "Las herramientas de Google Maps siguen en tu autorización de Radient mientras Maps está desactivado. Están bloqueadas en DeepSeek Harness; desconecta las herramientas de Radient para borrar la autorización guardada de inmediato o vuelve a autorizar sin Maps.",
        "tools.reason.mapsGrantMismatch": "Las herramientas de Maps están bloqueadas hasta que desconectes o vuelvas a autorizar."
      },
      "zh-CN": {
        "a11y.opensInConsole": "（在Radient Console中打开）",
        "a11y.opensInNewTab": "（在新标签页中打开）",
        "a11y.progress": "进度",
        "a11y.recordingProgress": "录音进度",
        "a11y.tabs": "Radient选项卡",
        "common.cancel": "取消",
        "common.delete": "删除",
        "common.refreshing": "正在刷新……",
        "common.tryAgain": "重试",
        "common.language": "语言",
        "common.languageAuto": "自动（跟随应用语言）",
        "common.working": "正在处理……",
        "header.console": "打开Radient Console",
        "header.reload": "刷新",
        "header.reloadAria": "刷新Radient账户详情",
        "nav": "Radient",
        "signIn.after.more": "从Agent Hub安装技能并设置Voice Lock。",
        "signIn.after.plan": "查看方案、额度和最近用量。",
        "signIn.after.tools": "为智能体连接工具：Team Bridge、Vault、Guard和Agent Hub。",
        "signIn.afterTitle": "登录后",
        "signIn.button": "使用Radient登录",
        "signIn.cancel": "取消",
        "signIn.cancelled": "登录已取消。",
        "signIn.expired": "此登录请求已过期。请重新开始登录。",
        "signIn.failed": "登录未完成。请重试。",
        "signIn.helper": "将打开浏览器。你返回后，DeepSeek Harness会完成登录。",
        "signIn.lead": "在DeepSeek Harness中使用Radient账户、方案、额度和工具。",
        "signIn.openAgain": "重新打开登录页面",
        "signIn.starting": "正在打开浏览器……",
        "signIn.stateFailed": "无法检查你的Radient登录状态。",
        "signIn.stateLoading": "正在读取Radient会话……",
        "signIn.success": "已登录Radient。",
        "signIn.title": "登录Radient",
        "signIn.tryAgain": "重试",
        "signIn.waiting": "正在等待你完成登录……",
        "signIn.waitingBody": "请在浏览器中完成操作。完成后此页面会更新。",
        "errors.badResponse": "Radient返回了意外响应。请重试。",
        "errors.generic": "无法读取你的Radient会话。请重试。",
        "errors.network": "无法连接到Radient。请检查网络连接后重试。",
        "errors.signInRequired": "请重新登录Radient以继续。",
        "errors.forbidden": "Radient不允许执行此操作。",
        "errors.quotaExceeded": "此Radient账户的额度已用完。",
        "errors.rateLimited": "Radient正在限制请求频率。请稍候再试。",
        "errors.timeout": "Radient响应超时。",
        "errors.serviceUnavailable": "Radient暂时不可用。请重试。",
        "errors.methodNotAllowed": "此处不支持该操作。请刷新后重试。",
        "errors.internalError": "Radient未能完成该请求。请重试。",
        "errors.requestFailed": "Radient未能完成该请求。请重试。",
        "errors.invalidRequest": "Radient拒绝了该请求。请检查输入内容后重试。",
        "account.account.signOut": "退出登录",
        "account.account.signedInAs": "当前登录账户：{email}",
        "account.account.title": "账户",
        "account.chip.credits": "额度{amount}",
        "account.chip.creditsUnavailable": "额度不可用",
        "account.chip.paymentIssue": "Team方案 · 支付问题",
        "account.chip.planEnded": "Team方案已结束",
        "account.chip.trial": "Team试用",
        "account.chip.trialEnded": "Team试用已结束",
        "account.chip.trialEndsToday": "Team试用 · 今天结束",
        "account.credits.add": "充值额度",
        "account.credits.balance": "余额",
        "account.credits.empty": "余额为0。请充值额度以继续使用付费模型和工具。",
        "account.credits.failed": "无法加载你的额度余额。",
        "account.credits.held": "已冻结{amount}",
        "account.credits.last30": "最近30天",
        "account.credits.loading": "正在加载额度和用量",
        "account.credits.noUsage": "最近30天没有用量。",
        "account.credits.shared": "额度在你的组织内共享。",
        "account.credits.title": "额度和用量",
        "account.credits.unavailable": "—",
        "account.credits.usageFailed": "无法加载最近用量。",
        "account.credits.viewUsage": "查看用量",
        "account.credits.yourUsage": "你的用量 · 最近30天",
        "account.emailUnavailable": "邮箱不可用",
        "account.loadFailed": "无法加载你的账户详情。",
        "account.local.body": "退出登录后，从Agent Hub拉取的项目和你的DeepSeek Harness偏好设置会保留在此配置中。Voice Lock声纹档案会保留在你的Radient账户中，直到你将其删除。",
        "account.local.title": "保留在本地的内容",
        "account.org.label": "组织",
        "account.org.personal": "个人账户",
        "account.org.switchFailed": "无法切换组织。请重试。",
        "account.org.switched": "当前显示{organization}。",
        "account.plan.activeBody": "你的组织当前使用Team方案。可在Radient Console中管理席位和账单。",
        "account.plan.eligibleBody": "免费试用Team方案30天。无需信用卡，也不会自动扣费。",
        "account.plan.endedBody": "Team功能已暂停。订阅Team即可恢复。",
        "account.plan.endsToday": "今天结束",
        "account.plan.failed": "无法加载你的方案。",
        "account.plan.loading": "正在加载方案详情",
        "account.plan.manage": "管理方案",
        "account.plan.memberBilling": "组织所有者或管理员可以更新账单。",
        "account.plan.memberSubscribe": "组织所有者或管理员可以订阅。",
        "account.plan.memberTrial": "只有组织所有者或管理员才能开始试用。",
        "account.plan.noOrgBody": "Team方案面向组织。你的Radient账户尚未加入组织。",
        "account.plan.noTeamBody": "订阅Team即可使用Team Bridge、Vault、Guard和私有Agent Hub。",
        "account.plan.none": "无Team方案",
        "account.plan.openBilling": "打开账单",
        "account.plan.openConsole": "打开Radient Console",
        "account.plan.paymentIssue": "Team方案付款出现问题。请更新账单信息以保留Team功能。",
        "account.plan.periodEnd": "当前周期于{date}结束",
        "account.plan.startTrial": "免费试用Team方案30天",
        "account.plan.statusActive": "生效中",
        "account.plan.statusEnded": "已结束",
        "account.plan.statusPayment": "支付问题",
        "account.plan.statusTrial": "试用中",
        "account.plan.statusUnknown": "状态不可用",
        "account.plan.subscribe": "订阅Team",
        "account.plan.team": "Team方案",
        "account.plan.title": "方案",
        "account.plan.trial": "Team试用",
        "account.plan.trialBody": "将于{date}结束。试用结束后Team功能会暂停，不会自动扣费。",
        "account.plan.trialBodyNoDate": "试用结束后Team功能会暂停，不会自动扣费。",
        "account.plan.trialEnded": "Team试用已于{date}结束。Team功能已暂停。",
        "account.plan.trialEndedBody": "你的成员、共享项目和Vault会保留。订阅Team即可恢复使用。",
        "account.plan.trialEndedNoDate": "Team试用已结束。Team功能已暂停。",
        "account.plan.trialUsed": "此组织已使用过免费试用。",
        "account.plan.unknown": "方案状态不可用",
        "account.plan.unknownBody": "请在Radient Console中查看你的方案。",
        "account.plan.view": "查看方案",
        "account.plan.whatAfterTrial": "试用结束后会怎样",
        "account.role.admin": "管理员",
        "account.role.member": "成员",
        "account.role.owner": "所有者",
        "account.signOut.body": "退出登录会结束此设备上的Radient登录状态。在重新登录之前，Agent Hub和语音转文字设置将不可用。Radient工具是独立的：除非你勾选下方复选框，否则它们会保持连接。",
        "account.signOut.body2": "从Agent Hub拉取的项目和DSH偏好设置会保留在此设备上。Voice Lock声纹档案会保留在你的Radient账户中。",
        "account.signOut.cancel": "取消",
        "account.signOut.confirm": "退出登录",
        "account.signOut.disconnect": "同时断开Radient工具",
        "account.signOut.done": "已退出Radient登录。",
        "account.signOut.failed": "无法退出Radient登录。请重试。",
        "account.signOut.title": "退出Radient登录？",
        "account.signOut.toolsNote": "Radient工具使用单独的权限。请选择是否同时断开连接。",
        "account.signOut.toolsStill": "已退出Radient登录。Radient工具仍保持连接。",
        "account.summary.unnamed": "Radient账户",
        "account.tab": "账户",
        "account.signInAgain": "重新登录",
        "account.signOut.residual": "当前访问令牌在到期前仍然有效。断开工具连接只会结束此DeepSeek Harness中的连接；请在Radient Console中撤销访问权限，以终止其他地方的访问。",
        "tools.applyAfter": "更改会在你授权后生效。",
        "tools.authorize": "授权Radient工具",
        "tools.browserHelper": "你将在浏览器中批准权限。",
        "tools.cancel": "取消",
        "tools.cancelled": "授权已取消。",
        "tools.cancelling": "正在取消……",
        "tools.chooseTool": "选择要连接的工具",
        "tools.connected": "Radient工具已连接。",
        "tools.consoleMcp": "打开MCP设置",
        "tools.disconnect": "断开连接",
        "tools.disconnectBody": "在重新连接之前，你的智能体将无法使用DeepSeek Harness中的任何Radient工具。你的Radient登录状态、Voice Lock和Agent Hub项目会保留。",
        "tools.disconnectConfirm": "断开工具连接",
        "tools.disconnectFailed": "无法断开Radient工具连接。请重试。",
        "tools.disconnectTitle": "断开Radient工具连接？",
        "tools.disconnected": "Radient工具已断开连接。",
        "tools.lead": "连接你的智能体可使用的工具。这些工具通过Radient托管MCP提供，在DeepSeek Harness中显示为mcp__radient__*工具。",
        "tools.openAuthAgain": "重新打开授权页面",
        "tools.openingBrowser": "正在打开浏览器……",
        "tools.permissions.base": "Radient始终会请求mcp:read权限，以便你的智能体能查看你的账户可使用哪些工具。",
        "tools.permissions.next": "将在下次授权时请求",
        "tools.permissions.none": "未请求任何权限——未选择任何工具。",
        "tools.permissions.summary": "请求的权限",
        "tools.policy": "工具可用性还取决于组织的MCP策略和你的角色。",
        "tools.reason.binding": "授权绑定已更改。",
        "tools.reason.expired": "授权已过期。",
        "tools.reason.generic": "工具连接需要处理。",
        "tools.reason.missing": "尚未获得工具授权。",
        "tools.reason.rejected": "授权被拒绝。",
        "tools.reason.scope": "请求的权限已更改。",
        "tools.reauthorise": "重新授权",
        "tools.save": "保存工具",
        "tools.saveFailed": "无法保存你的工具选择。请重试。",
        "tools.saving": "正在保存……",
        "tools.scope.bridge.manage": "管理频道和成员",
        "tools.scope.bridge.read": "读取智能体消息和房间",
        "tools.scope.bridge.write": "发送智能体消息",
        "tools.scope.guard.read": "读取Guard洞察",
        "tools.scope.hub.read": "搜索Agent Hub",
        "tools.scope.hub.write": "发布到Agent Hub",
        "tools.scope.maps.read": "在Google Maps上查找地点和路线（按次计费）",
        "tools.scope.mcp.read": "查看你的账户可使用的Radient工具",
        "tools.scope.pass.read": "读取你的Radient用量和模型",
        "tools.scope.unknown": "Radient权限",
        "tools.scope.vault.read": "查看团队凭据元数据",
        "tools.selectionChanged": "选择已更改——请重新授权以应用更改。",
        "tools.selectionChangedBody": "你的Radient登录状态保持不变。",
        "tools.separateGrants": "你的Radient登录与工具授权是相互独立的权限。组织策略和你的角色可以进一步限制工具。",
        "tools.status.connected": "已连接",
        "tools.status.connectedBody": "你的智能体可以使用Radient工具。",
        "tools.status.connecting": "正在连接……",
        "tools.status.connectingBody": "正在完成与Radient的连接。",
        "tools.status.disabled": "已停用",
        "tools.status.disabledBody": "Radient工具已关闭。",
        "tools.status.failed": "连接失败",
        "tools.status.failedBody": "无法连接到Radient工具。",
        "tools.status.needsAuth": "需要授权",
        "tools.status.needsAuthBody": "请授权Radient工具，以便你的智能体获得访问权限。",
        "tools.status.noTools": "未开启任何工具。",
        "tools.status.noToolsBody": "请在上方开启所需工具并保存选择。",
        "tools.status.notConnected": "未连接",
        "tools.status.notConnectedBody": "你的智能体尚无法使用Radient工具。",
        "tools.status.reauth": "权限已更改——请重新授权",
        "tools.status.reauthBody": "请授权新权限以应用更改。你的Radient登录状态保持不变。",
        "tools.status.reconnecting": "正在重新连接……",
        "tools.status.reconnectingBody": "正在重新连接Radient工具。",
        "tools.status.waiting": "正在等待授权",
        "tools.status.waitingBody": "请在浏览器中完成操作。完成后此页面会更新。",
        "tools.tab": "工具",
        "tools.teamPlan": "Team方案",
        "tools.tool.bridge.desc": "在你所在组织的频道和群聊中发送和读取智能体消息。",
        "tools.tool.bridge.name": "Team Bridge",
        "tools.tool.guard.desc": "读取关于你或你所在组织的Guard护栏、用量和诊断洞察。",
        "tools.tool.guard.name": "Guard",
        "tools.tool.hub.desc": "让你的智能体搜索、拉取和发布智能体、技能和团队。",
        "tools.tool.hub.name": "Agent Hub",
        "tools.tool.maps.desc": "让你的智能体在Google Maps上查找地点、路线和地图。按次从你的Radient信用余额按Google费率计费。结果显示在屏幕上，并标记为不朗读。",
        "tools.tool.maps.name": "Radient Maps",
        "tools.tool.pass.desc": "让你的智能体读取你的Radient用量和可用模型。",
        "tools.tool.pass.name": "账户用量",
        "tools.tool.vault.desc": "查看团队凭据并在Radient Console中打开。机密值绝不会进入对话。",
        "tools.tool.vault.name": "Vault",
        "tools.unavailable": "Radient工具在此DeepSeek Harness会话中不可用。",
        "guard.tab": "Guard",
        "guard.intro": "Radient Guard是DeepSeek Harness的一项可选遥测计划，按组织分别适用。此选项卡与你在“工具”选项卡中为智能体连接的Guard工具相互独立。数据共享需要你在此同意，并在同意生效后单独开启共享开关。",
        "guard.loading": "正在检查Radient Guard状态……",
        "guard.loadingAction": "正在检查……",
        "guard.refresh": "检查状态",
        "guard.openConsole": "在Radient Console中打开Guard",
        "guard.unknownOrg": "你的组织",
        "guard.error.loadTitle": "无法检查Radient Guard。",
        "guard.error.loadBody": "无法加载Guard状态。请检查网络连接后重试。",
        "guard.error.load": "无法检查Radient Guard状态。",
        "guard.error.consent": "Guard未能记录你的选择。请重试。",
        "guard.error.share": "Guard未能更改共享开关。请重试。",
        "guard.error.stop": "Guard未能停止共享。请重试。",
        "guard.unavailable.title": "此组织无法使用Radient Guard。",
        "guard.unavailable.body": "Guard可能已关闭，或者此账户没有访问权限。组织所有者或管理员可以在Radient Console中检查。",
        "guard.orgOff.title": "Radient Guard未在{org}开启。",
        "guard.orgOff.body": "组织所有者或管理员可以在Radient Console中开启。",
        "guard.lapsed.title": "{org}需要有效的Team方案才能使用Radient Guard。",
        "guard.lapsed.body": "该组织的Team方案已失效。请让所有者或管理员续订，或打开Radient Console查看方案。",
        "guard.membership.title": "你已不是{org}的成员。",
        "guard.membership.body": "此账户的Guard共享已停止。如需重新获得访问权限，请联系组织所有者或管理员。",
        "guard.stopped.title": "你已停止共享Guard统计数据。",
        "guard.stopped.body": "当前未共享此电脑的任何数据。如需共享，请重新检查Guard状态。",
        "guard.stopped.serverTitle": "此电脑的Guard共享已停止。",
        "guard.stopped.serverBody": "DeepSeek Harness已不再从此电脑发送Guard遥测数据。请检查状态以确认是否可以恢复共享。",
        "guard.unknown.title": "尚未加载Guard状态。",
        "guard.unknown.body": "请检查状态以确认你的组织是否使用Guard。",
        "guard.prompt.title": "与{org}共享Guard统计数据？",
        "guard.prompt.wouldSend": "开启共享后，对于你在DeepSeek Harness中新发起的轮次，Guard会从这台电脑发送以下项目：",
        "guard.prompt.never": "绝不发送：文件路径、命令、提示词、代码、模型输出或工具参数。",
        "guard.prompt.inProgress": "开启共享时已在进行中的轮次绝不包含在内。",
        "guard.prompt.onlyTrace": "此版本的DeepSeek Harness仅发送任务各步骤的耗时数据（trace_detail），不会收集上面列出的其他类别。",
        "guard.prompt.v1": "此版本尚无按会话选择的功能，也没有设备端内容检查。共享开启期间，此电脑上的每个新轮次都会被包含，包括已打开会话中的新轮次。开启共享时已在进行中的轮次绝不包含在内。",
        "guard.prompt.whoSees": "谁能看到什么",
        "guard.prompt.whoSeesBody": "聚合事件和报告图表的5人最低人数限制不适用于安全诊断。如果你与管理员共享耗时数据，他们可以看到每个步骤的耗时以及你的姓名和邮箱，但看不到步骤内容。如果你还在那台电脑上共享安全信号，管理员及他们授权读取诊断数据的助手可以看到符合条件的审批次数和等待时长，既包括工作区层面的，也包括按姓名对应到你个人的。这两类人均无法查看你的私密AI审阅。",
        "guard.prompt.dontShare": "不共享",
        "guard.prompt.keepCurrent": "保持当前设置",
        "guard.prompt.decideLater": "稍后决定",
        "guard.prompt.share": "共享",
        "guard.prompt.shareNew": "共享新增项目",
        "guard.prompt.dismissed": "当前未共享任何数据。你可以稍后重新查看共享提议或检查状态。",
        "guard.prompt.dismissedWidened": "你仍只共享此前已同意的数据。你可以稍后重新查看共享提议或检查状态。",
        "guard.prompt.reviewAgain": "重新查看Guard共享提议",
        "guard.scope.new": "新增",
        "guard.scope.decisions": "护栏检查结果：每项检查是允许、询问还是拦截，以及规则类型",
        "guard.scope.taskTime": "任务时长，以区间表示（如5–15分钟）",
        "guard.scope.reviewCycles": "每次更改的评审轮次，以及该更改是否已合并或关闭",
        "guard.scope.reports": "你选择从设置中发送的报告，例如疑似泄露的密钥、拦截过多或其他问题。只有当天至少有5人发送的报告类型，{org}管理员才能在聚合图表中看到数量。{org}内没有任何人能打开你的报告。只有当你要求我们就该报告提供帮助，或法律要求时，Radient工作人员才会打开报告。",
        "guard.scope.traceDetail": "你的任务各步骤的相对耗时，不含内容（保留14天）",
        "guard.scope.adminShare": "允许{org}管理员查看你的任务各步骤耗时以及你的姓名和邮箱，但不包括你的电脑ID或轨迹记录的确切时间",
        "guard.scopeShort.decisions": "护栏结果",
        "guard.scopeShort.taskTime": "任务时长",
        "guard.scopeShort.reviewCycles": "评审轮次",
        "guard.scopeShort.reports": "报告",
        "guard.scopeShort.traceDetail": "各步骤耗时",
        "guard.scopeShort.adminShare": "管理员共享",
        "guard.reason.newOrg": "{org}开启了Radient Guard。",
        "guard.reason.widened": "{org}希望收集更多数据：{scopes}。在你做出选择之前，Guard只会继续共享你已同意的数据。",
        "guard.reason.reactivated": "{org}重新开启了Radient Guard。在你重新选择之前，不会共享任何数据。",
        "guard.reason.planGap": "{org}的Team方案失效后已重新生效，因此Guard需要你的再次选择。在你做出选择之前，不会共享任何数据。",
        "guard.reason.newDevice": "这是你的Radient账户使用的一台新电脑。Guard共享按电脑分别选择。请为这台电脑做出选择。",
        "guard.reason.rejoined": "你已重新加入{org}。此前的选择在你离开时已经终止。请重新选择。",
        "guard.reason.unknown": "请查看{org}请求通过Guard共享的范围。",
        "guard.sharing.titleOn": "DeepSeek Harness正在与{org}共享Guard遥测数据",
        "guard.sharing.titleOff": "你已允许Guard向{org}共享数据",
        "guard.sharing.sub": "只有在你开启下方开关后，DeepSeek Harness才会从此电脑共享Guard遥测数据。",
        "guard.sharing.on": "DeepSeek Harness新轮次的共享已开启。",
        "guard.sharing.off": "DeepSeek Harness新轮次的共享已关闭。",
        "guard.sharing.switchLabel": "共享DeepSeek Harness新轮次",
        "guard.sharing.switchDesc": "包含在此开关开启期间启动的新轮次。已在进行中的轮次绝不包含在内。",
        "guard.sharing.v1": "此版本没有按会话选择的功能，也没有设备端内容检查。开关开启期间，每个新轮次都会被包含，包括已打开会话中的新轮次。开启共享时已在进行中的轮次绝不包含在内。",
        "guard.sharing.scopeNote": "此开关只适用于这台电脑上的新轮次。停止共享会终止你在所有电脑上的同意。",
        "guard.sharing.onlyTrace": "此版本仅收集任务各步骤的耗时数据（trace_detail），不收集其他范围类别。",
        "guard.sharing.scopes": "你允许的范围：{scopes}。",
        "guard.sharing.pendingNone": "没有待发送的轨迹。",
        "guard.sharing.stop": "停止共享",
        "guard.sharing.noTrace": "此同意不包含各步骤耗时（trace_detail），因此DeepSeek Harness无法发送Guard轨迹。组织所有者或管理员可以在Radient Console中扩大Guard提议的范围；之后请在此检查状态并作出选择。",
        "guard.stop.title": "停止与{org}共享？",
        "guard.stop.body": "这也会停止其他电脑上的共享。Guard会立即停止从你的所有电脑发送数据，并删除你的各步骤耗时数据。备份中的副本会在31天内删除。你已经发送的其他记录会保留到到期：原始统计数据在90天后过期，已发布的汇总数据和报告在180天后过期。包含你的既往汇总数据仍会保持发布状态。它们绝不会单独显示你的个人数据。",
        "guard.stop.bodyNoTrace": "这也会停止其他电脑上的共享。Guard会立即停止从你的所有电脑发送数据。你已经发送的其他记录会保留到到期：原始统计数据在90天后过期，已发布的汇总数据和报告在180天后过期。包含你的既往汇总数据仍会保持发布状态。它们绝不会单独显示你的个人数据。",
        "guard.stop.confirm": "停止共享",
        "guard.stop.keep": "继续共享",
        "guard.announce.shared": "已记录你向{org}共享Guard数据的同意。",
        "guard.announce.sharingOn": "DeepSeek Harness新轮次的共享已开启。",
        "guard.announce.sharingOff": "DeepSeek Harness新轮次的共享已关闭。",
        "guard.announce.stopped": "Guard共享已停止。当前未共享此电脑的任何数据。",
        "hub.availableFalse": "Agent Hub在此DeepSeek Harness会话中不可用。",
        "hub.browse": "浏览",
        "hub.browseButton": "浏览Agent Hub",
        "hub.bundleUnsupported": "DeepSeek Harness尚不支持组合包。",
        "hub.caution": "Agent Hub内容由Radient用户编写。使用前请审阅。",
        "hub.cautionSkill": "Agent Hub技能由Radient用户编写。技能的指令可被你的智能体自动调用，并可要求它使用工具或读取文件。自动更新可在未经再次审阅的情况下更改这些指令。安装前请审阅。",
        "hub.clearFilters": "清除筛选",
        "hub.detail.back": "返回Agent Hub",
        "hub.detail.by": "作者：{authors}",
        "hub.detail.failed": "无法加载此项目。",
        "hub.detail.files": "文件（{n}）",
        "hub.detail.hide": "隐藏内容",
        "hub.detail.installHint": "技能会安装到此DeepSeek Harness配置中。",
        "hub.detail.installedNote": "已安装到此DeepSeek Harness配置中。请在“已安装”中管理更新。",
        "hub.detail.loading": "正在加载项目……",
        "hub.detail.noDescription": "暂无描述。",
        "hub.detail.noFiles": "未列出任何文件。",
        "hub.detail.removed": "此项目已不再可用。",
        "hub.detail.revision": "修订版本{revision}",
        "hub.detail.show": "显示内容",
        "hub.detail.untitledFile": "未命名文件",
        "hub.detail.updated": "更新于{date}",
        "hub.detail.version": "版本{version}",
        "hub.detail.visibility.org": "组织",
        "hub.detail.visibility.public": "公开",
        "hub.empty": "没有符合搜索条件的项目。",
        "hub.emptyHint": "请尝试其他关键词搜索，或清除筛选条件。",
        "hub.error.insufficient_role": "你的组织角色不允许执行此操作。",
        "hub.error.not_a_member": "你不是该组织的成员。",
        "hub.error.team_plan_required": "使用私有Agent Hub需要Team方案。",
        "hub.install": "安装",
        "hub.installFailed": "安装失败。请重试。",
        "hub.installSkillOnly": "在DeepSeek Harness中只能安装技能。",
        "hub.installSuccess": "已安装{name}。",
        "hub.installUnavailable": "目前无法在DeepSeek Harness中安装。",
        "hub.installed": "已安装",
        "hub.installedBadge": "已安装",
        "hub.installedView.autoSaved": "自动更新设置已更改。",
        "hub.installedView.autoUpdate": "自动更新",
        "hub.installedView.autoUpdateHelp": "自动更新仅在你的本地文件与已安装基线匹配时，才会下载匹配的Agent Hub修订版本。它绝不会覆盖本地修改。",
        "hub.installedView.checkAll": "检查更新",
        "hub.installedView.checking": "正在检查……",
        "hub.installedView.empty": "尚未安装任何Agent Hub项目。",
        "hub.installedView.emptyHint": "请浏览Agent Hub并安装技能。",
        "hub.installedView.lastChecked": "上次检查：{time}",
        "hub.installedView.linkChecked": "已于{time}检查",
        "hub.installedView.linkFailed": "无法更新此项目。请重试。",
        "hub.installedView.neverChecked": "尚未检查",
        "hub.installedView.remove": "移除",
        "hub.installedView.removeBody": "这会移除此DeepSeek Harness配置中的副本。Agent Hub上的条目会保留。",
        "hub.installedView.removeConfirm": "移除",
        "hub.installedView.removeTitle": "移除{name}？",
        "hub.installedView.removed": "已移除{name}。",
        "hub.installedView.revision": "修订版本{revision}",
        "hub.installedView.stateConflict": "与Agent Hub存在冲突。自动更新已暂停。请移除并重新安装该技能，以用Agent Hub版本替换你的副本。",
        "hub.installedView.stateFailed": "更新失败",
        "hub.installedView.stateInstalled": "已安装",
        "hub.installedView.stateLocalModified": "检测到本地修改。自动更新已暂停。请移除并重新安装该技能，以用Agent Hub版本替换你的副本。",
        "hub.installedView.stateNever": "尚未检查",
        "hub.installedView.stateRemoved": "已不在Agent Hub中。你的安装副本会保留。",
        "hub.installedView.stateUpdate": "有可用更新",
        "hub.installedView.stateUpdating": "正在更新……",
        "hub.installedView.syncDone": "已检查{checked}项并更新了{updated}项。",
        "hub.installedView.syncFailed": "无法检查更新。请重试。",
        "hub.installedView.tagConflict": "冲突",
        "hub.installedView.tagLocal": "本地修改",
        "hub.installedView.tagRemoved": "不在Agent Hub中",
        "hub.installedView.upToDate": "已是最新",
        "hub.installedView.update": "更新",
        "hub.installedView.updateAvailable": "有可用更新",
        "hub.installing": "正在安装……",
        "hub.kind.agent": "智能体",
        "hub.kind.agent.one": "智能体",
        "hub.kind.all": "全部",
        "hub.kind.skill": "技能",
        "hub.kind.skill.one": "技能",
        "hub.kind.team": "团队",
        "hub.kind.team.one": "团队",
        "hub.kind.unknown.one": "项目",
        "hub.kindFilterAria": "项目类型",
        "hub.loadFailed": "无法加载Agent Hub。请检查网络连接后重试。",
        "hub.loading": "正在加载Agent Hub",
        "hub.mcpNote": "当Agent Hub在“工具”中连接后，助手可以执行Agent Hub操作（搜索、获取、发布、重新发布、删除）。",
        "hub.modeAria": "Agent Hub视图",
        "hub.openDetails": "查看{name}的详情",
        "hub.org.noOrg": "请选择一个组织以查看其私有Agent Hub。",
        "hub.orgName": "组织",
        "hub.public": "公开",
        "hub.searchButton": "搜索",
        "hub.searchFailed": "搜索失败。请重试。",
        "hub.searchLabel": "搜索Agent Hub",
        "hub.searchPlaceholder": "搜索智能体、技能和团队",
        "hub.searching": "正在搜索……",
        "hub.tab": "Agent Hub",
        "hub.untitled": "未命名项目",
        "hub.visibilityAria": "可见性",
        "hub.org.teamPlanTitle": "{org}的私有Agent Hub属于Team方案。",
        "hub.org.teamPlanBody": "在你的组织内私密共享智能体、技能和团队。",
        "hub.org.viewTeamPlan": "查看Team方案",
        "hub.org.noAccess": "你无权访问{org}的私有Agent Hub。",
        "hub.org.askAdmin": "请让组织所有者或管理员升级方案。",
        "voice.about": "关于Radient语音转文字和Voice Lock",
        "voice.aboutBody": "Radient语音转文字会将你听写的音频发送至Radient语音服务。录入音频在内存中处理并丢弃；Radient会为每个声纹档案存储加密的声纹。开启Voice Lock后，音频仍会发送至Radient，但仅转写你录入的声音。",
        "voice.sttTitle": "Radient语音转文字",
        "voice.sttLead": "在DeepSeek Harness中通过Radient语音转文字进行听写。你录制的音频会发送至Radient语音服务进行转写。",
        "voice.sttBackground": "标准语音识别可能会把录音中其他人的说话声和背景语音一并转写。下方的Voice Lock可以将转写限制为你录入的声音。",
        "voice.sttToggle": "使用Radient语音转文字进行听写",
        "voice.sttOn": "已开启——听写使用Radient语音转文字。",
        "voice.sttOff": "已关闭——听写使用{provider}。",
        "voice.useStt": "使用Radient语音转文字",
        "voice.lockTitle": "Voice Lock",
        "voice.lockLead": "Voice Lock为可选功能。它会过滤Radient语音转文字，仅转写你录入的声音。音频仍会发送至Radient进行处理。",
        "voice.lockToggle": "听写时使用Voice Lock",
        "voice.lockOn": "已开启——听写仅转写你录入的声音。",
        "voice.lockOff": "已关闭——Radient语音转文字将正常转写录音。",
        "voice.lockNeedsStt": "请先开启上方的Radient语音转文字。",
        "voice.lockNeedsProfile": "请先设置声纹档案以开启Voice Lock。",
        "voice.lockOnDone": "听写已启用Voice Lock。",
        "voice.lockOffDone": "Voice Lock已关闭。Radient语音转文字保持开启。",
        "voice.consent.agree": "同意并开始录音",
        "voice.consent.checkbox": "我已了解并同意录入我的声纹（v{version}）。",
        "voice.consent.fieldsLabel": "完整隐私说明",
        "voice.consent.heading.batch": "批量转写",
        "voice.consent.heading.enrollment": "录入音频如何处理",
        "voice.consent.heading.live": "实时转写",
        "voice.consent.heading.retention": "保留与删除",
        "voice.consent.heading.storage": "声纹如何存储",
        "voice.consent.heading.vendor": "转写服务提供商条款",
        "voice.consent.lead": "请大声朗读两段短句，让听写只转写你的声音。",
        "voice.consent.limitExpiry": "声纹档案在连续{n}个月未使用后过期。",
        "voice.consent.limitProfiles": "最多{n}个声纹档案。",
        "voice.consent.limitSamples": "每个声纹档案最多{n}个样本。",
        "voice.consent.loadFailed": "无法加载隐私说明。请检查网络连接后重试。",
        "voice.consent.loading": "正在加载隐私说明……",
        "voice.consent.noDetails": "暂无其他隐私详情。",
        "voice.consent.stale": "隐私说明已更改。请查看并确认更新后的条款以继续。",
        "voice.consent.title": "设置Voice Lock",
        "voice.consent.version": "同意版本{version}",
        "voice.consent.zeroRetention": "零数据保留模式",
        "voice.currentOther": "Radient语音转文字已开启，但DeepSeek Harness正在使用{provider}进行听写。",
        "voice.defaultChanged": "默认声纹档案已更改。",
        "voice.defaultFailed": "无法更改默认声纹档案。请重试。",
        "voice.error.clipped": "刚才的声音对麦克风来说太大了。请稍微远离麦克风后重试。",
        "voice.error.consentStale": "隐私说明已更改。请查看并确认更新后的条款以继续。",
        "voice.error.generic": "声纹校准失败。请检查你的麦克风后重试。",
        "voice.error.invalidAudio": "无法读取该录音。请检查你的麦克风后重试。",
        "voice.error.limit": "已达到声纹档案数量上限。请删除一个后再添加新的。",
        "voice.error.lowSnr": "背景噪音过大。请靠近麦克风或移至更安静的环境后重试。",
        "voice.error.multiSpeaker": "检测到不止一个人的声音。请在安静的地方独自录音后重试。",
        "voice.error.personalAuth": "Radient语音转文字需要使用个人Radient账户登录。请重新登录以继续。",
        "voice.error.plan": "你的方案不包含Voice Lock。",
        "voice.error.sampleLimit": "此声纹档案已达到样本数量上限。",
        "voice.error.tooLarge": "录音过大，无法上传。请换一句更短的话。",
        "voice.error.tooLong": "刚才的录音太长。请用自然语速朗读这句话，然后停止。",
        "voice.error.tooShort": "刚才的录音有点短。请大声完整朗读这句话后重试。",
        "voice.errors.network": "无法连接到Radient。请检查网络连接后重试。",
        "voice.mic.back": "返回",
        "voice.mic.deniedBody": "请在浏览器中允许此网站使用麦克风，然后重试。",
        "voice.mic.deniedBodyDesktop": "请在系统设置中允许DeepSeek Harness访问麦克风，然后重试。",
        "voice.mic.deniedTitle": "麦克风访问已被阻止。",
        "voice.mic.insecureBody": "请通过安全连接打开DeepSeek Harness以设置Voice Lock。",
        "voice.mic.insecureTitle": "此页面无法使用麦克风。",
        "voice.mic.noneBody": "请连接麦克风，然后重试。",
        "voice.mic.noneTitle": "未找到麦克风。",
        "voice.mic.permissionHint": "浏览器会请求麦克风权限。",
        "voice.mic.processingErrorBody": "请再次尝试录音。",
        "voice.mic.processingErrorTitle": "无法处理该录音。",
        "voice.mic.recordingErrorBody": "请再次尝试录音。",
        "voice.mic.recordingErrorTitle": "录音意外停止。",
        "voice.mic.unavailableBody": "请关闭所有正在使用麦克风的应用，然后重试。",
        "voice.mic.unavailableTitle": "麦克风当前不可用。",
        "voice.mic.unsupportedBody": "请使用DeepSeek Harness桌面版或最新版浏览器设置Voice Lock。",
        "voice.mic.unsupportedTitle": "此浏览器无法录音。",
        "voice.notAuth": "Voice Lock是语音过滤器，绝非身份验证因子。",
        "voice.offDone": "Radient语音转文字已关闭。听写会重新使用{provider}。",
        "voice.onDone": "听写已启用Radient语音转文字。",
        "voice.profiles.add": "添加声纹档案",
        "voice.profiles.addSample": "添加麦克风样本",
        "voice.profiles.created": "声纹档案已保存。",
        "voice.profiles.default": "默认",
        "voice.profiles.deleteBody": "这会从你的Radient账户中删除{label}及其语音数据。此操作无法撤销。",
        "voice.profiles.deleteBodyOnly": "这是你唯一的声纹档案。如果Voice Lock已开启，它将被关闭；你的Radient语音转文字设置不会改变。",
        "voice.profiles.deleteConfirm": "删除声纹档案",
        "voice.profiles.deleteTitle": "删除此声纹档案？",
        "voice.profiles.deleted": "声纹档案已删除。",
        "voice.profiles.editLabel": "编辑标签",
        "voice.profiles.empty": "尚未设置声纹档案",
        "voice.profiles.emptyBody": "请设置声纹档案以开启Voice Lock。需要朗读两段短句。",
        "voice.profiles.expires": "{date}到期",
        "voice.profiles.fallbackLabel": "声纹档案{n}",
        "voice.profiles.labelLabel": "声纹档案标签",
        "voice.profiles.lastUsed": "上次使用：{date}",
        "voice.profiles.limit": "已达到{n}个声纹档案的上限。请删除一个后再添加新的。",
        "voice.profiles.loadFailed": "无法加载你的声纹档案。",
        "voice.profiles.loading": "正在加载声纹档案",
        "voice.profiles.neverUsed": "从未使用",
        "voice.profiles.renameSave": "保存标签",
        "voice.profiles.renamed": "声纹档案标签已更新。",
        "voice.profiles.sampleLimit": "此声纹档案的样本数已达上限（{n}）。",
        "voice.profiles.sensitivityTitle": "{label}的灵敏度",
        "voice.profiles.setup": "设置Voice Lock",
        "voice.profiles.setupTime": "大约需要30秒。",
        "voice.profiles.test": "测试麦克风",
        "voice.profiles.titleMany": "声纹档案",
        "voice.profiles.titleOne": "声纹档案",
        "voice.profiles.useForDictation": "使用{label}进行听写",
        "voice.providerFailed": "无法切换听写提供商。请重试。",
        "voice.providerFallback": "你之前的听写提供商",
        "voice.providerName": "Radient语音转文字",
        "voice.providerUnknown": "DeepSeek Harness未报告所选提供商。",
        "voice.record.canStop": "现在可以停止录音了。",
        "voice.record.cancel": "取消",
        "voice.record.checking": "正在检查音频……",
        "voice.record.elapsed": "{s}秒",
        "voice.record.gotIt": "知道了",
        "voice.record.keepGoing": "请继续朗读……",
        "voice.record.label": "声纹档案标签",
        "voice.record.labelDefault": "我的声音",
        "voice.record.listening": "正在聆听……",
        "voice.record.max": "最长30秒",
        "voice.record.minHelp": "请自然地朗读约5–8秒，然后停止。",
        "voice.record.normalInstruction": "请用平时的声音朗读这句话。",
        "voice.record.notAuth": "Voice Lock是语音过滤器，绝非身份验证因子。",
        "voice.record.overview": "请设置Voice Lock并录制两段短音频。",
        "voice.record.phraseNormal": "看一下这个工作区，告诉我哪些更改还需要评审。",
        "voice.record.phraseQuiet": "总结一下今天下午的笔记，告诉我明天早上之前有哪些事需要处理。",
        "voice.record.phraseSample": "显示这个工作区最近的更新，并指出还需要做决定的事项。",
        "voice.record.quietInstruction": "请稍微往后靠一点，把声音放轻一些朗读这句话。",
        "voice.record.quietOptional": "请接着录制这段较轻的音频，以完成你的声纹档案。",
        "voice.record.recordQuiet": "录制轻声片段",
        "voice.record.requesting": "正在等待麦克风权限……",
        "voice.record.retakeQuiet": "重新录制轻声片段",
        "voice.record.retry": "重试",
        "voice.record.save": "保存声纹",
        "voice.record.saveFailed": "Radient未能保存你的声纹档案。请重试。",
        "voice.record.savedBoth": "两段录音均已就绪。",
        "voice.record.savedBothBody": "你可以重新录制轻声片段，也可以现在保存声纹档案。",
        "voice.record.savedNormal": "你的正常音量录音已保存在内存中。",
        "voice.record.saving": "正在保存你的声纹档案……",
        "voice.record.secondsReadout": "已录音{s}秒。目标时长为5到8秒。",
        "voice.record.start": "开始录音",
        "voice.record.step.consent": "第1步（共3步） · 同意",
        "voice.record.step.normal": "第2步（共3步） · 正常声音",
        "voice.record.step.quiet": "第3步（共3步） · 轻声",
        "voice.record.stop": "完成录音",
        "voice.record.tooShort": "刚才的录音有点短。请大声完整朗读这句话后重试。",
        "voice.sample.added": "已添加麦克风样本。",
        "voice.sample.failed": "无法添加此麦克风样本。请重试。",
        "voice.sample.lead": "请使用你希望此声纹档案识别的麦克风进行录音。",
        "voice.sample.title": "添加麦克风样本",
        "voice.sensitivity.failed": "无法保存灵敏度设置。请重试。",
        "voice.sensitivity.help.relaxed": "在嘈杂环境中更容易匹配成功。",
        "voice.sensitivity.help.standard": "适合日常桌面和室内环境的均衡匹配。",
        "voice.sensitivity.help.strict": "匹配更严格。你自己的声音也可能更频繁地被拒绝。",
        "voice.sensitivity.relaxed": "宽松",
        "voice.sensitivity.standard": "标准",
        "voice.sensitivity.strict": "严格",
        "voice.speechUnavailable": "DeepSeek Harness的听写功能未开启。",
        "voice.speechUnavailableHelp": "请在Plugins中启用Voice Input（语音输入），然后返回此处。",
        "voice.tab": "语音转文字",
        "voice.test.again": "再次测试",
        "voice.test.cancel": "取消",
        "voice.test.checking": "正在检查你的声音……",
        "voice.test.details": "详情",
        "voice.test.done": "完成",
        "voice.test.effectiveThreshold": "生效阈值{threshold}",
        "voice.test.failClosedNote": "在当前设置下，这次听写会被拦截。",
        "voice.test.failed": "无法测试你的麦克风。请重试。",
        "voice.test.lead": "请简短地说一句话。Voice Lock会检查是否与{label}匹配。",
        "voice.test.matched": "已匹配你的声音",
        "voice.test.matchedBody": "Voice Lock会放行这次听写。",
        "voice.test.notMatched": "未匹配你的声音",
        "voice.test.notMatchedBody": "Voice Lock不会放行这次听写。请在安静的地方重试。如果更换了麦克风，请添加麦克风样本。",
        "voice.test.score": "匹配得分{score}",
        "voice.test.snr": "信噪比（SNR）：{snr} dB",
        "voice.test.start": "开始测试",
        "voice.test.threshold": "阈值{threshold}",
        "voice.test.title": "测试你的麦克风",
        "voice.test.voiced": "发声时长{seconds}秒",
        "voice.record.maxSeconds": "最长{s}秒",
        "voice.test.hint": "请录音2到5秒，然后停止。",
        "voice.test.readout": "已录音{s}秒。",
        "voice.failClosed": "如果Voice Lock无法匹配你的声音，听写将被拦截。",
        "voice.currentProviderLine": "当前DSH听写提供商：{provider}",
        "voice.record.discardTitle": "停止设置Voice Lock？",
        "voice.record.discardBody": "你的录音不会被保存。",
        "voice.record.keepRecording": "继续录音",
        "voice.record.discard": "丢弃录音",
        "voice.record.back": "返回",
        "voice.record.retakeNormal": "重新录制正常声音片段",
        "account.chip.trialDays.other": "Team试用 · 剩余{n}天",
        "account.credits.requests.other": "{n}次请求",
        "account.credits.tokens.other": "{n}个token",
        "account.plan.daysLeft.other": "剩余{n}天",
        "account.plan.seats.other": "{n}个席位",
        "guard.sharing.pending.other": "{n}条待发送的轨迹",
        "tools.permissionsCount.other": "已请求{n}个工具的权限",
        "tools.status.connectedCount.other": "你的智能体可以使用{n}个Radient工具。",
        "hub.results.other": "{n}个项目",
        "voice.profiles.count.other": "{n}个声纹档案",
        "tools.saveAndAuthorize": "保存并授权",
        "tools.scopeChangeWarning": "更改工具组权限需要重新进行 Radient OAuth 授权（选择 Maps 时包括 Google Maps），并会短暂重新连接 Team Bridge、Agent Hub 以及 Maps。你可以恢复权限以还原之前的选择，而无需浏览器提示。",
        "tools.revertPermissions": "恢复权限",
        "tools.revertedPermissions": "已恢复之前的工具权限。",
        "tools.status.mapsGrantMismatch": "Maps 授权不一致",
        "tools.status.mapsGrantMismatchBody": "在 Maps 关闭的情况下，你的 Radient 授权中仍包含 Google Maps 工具。这些工具已在 DeepSeek Harness 中被拦截；请断开 Radient 工具连接以立即清除已保存的授权，或不勾选 Maps 重新授权。",
        "tools.reason.mapsGrantMismatch": "在断开连接或重新授权之前，Maps 工具一直处于拦截状态。"
      },
      "ru": {
        "a11y.opensInConsole": "(открывается в приложении Radient Console)",
        "a11y.opensInNewTab": "(открывается в новой вкладке)",
        "a11y.progress": "Прогресс",
        "a11y.recordingProgress": "Прогресс записи",
        "a11y.tabs": "Разделы Radient",
        "account.account.signOut": "Выйти",
        "account.account.signedInAs": "Выполнен вход как {email}",
        "account.account.title": "Аккаунт",
        "account.chip.credits": "Кредиты: {amount}",
        "account.chip.creditsUnavailable": "Кредиты недоступны",
        "account.chip.paymentIssue": "Тариф Team · проблема с оплатой",
        "account.chip.planEnded": "Тариф Team завершён",
        "account.chip.trial": "Пробный период Team",
        "account.chip.trialDays.one": "Пробный период Team · остался {n} день",
        "account.chip.trialDays.few": "Пробный период Team · осталось {n} дня",
        "account.chip.trialDays.many": "Пробный период Team · осталось {n} дней",
        "account.chip.trialDays.other": "Пробный период Team · осталось {n} дня",
        "account.chip.trialEnded": "Пробный период Team завершён",
        "account.chip.trialEndsToday": "Пробный период Team · заканчивается сегодня",
        "account.credits.add": "Добавить кредиты",
        "account.credits.balance": "Баланс кредитов",
        "account.credits.empty": "Ваш баланс пуст. Добавьте кредиты, чтобы продолжить работу с платными моделями и инструментами.",
        "account.credits.failed": "Не удалось загрузить баланс кредитов.",
        "account.credits.held": "Зарезервировано: {amount}",
        "account.credits.last30": "Последние 30 дней",
        "account.credits.loading": "Загрузка кредитов и использования",
        "account.credits.noUsage": "Использование за последние 30 дней отсутствует.",
        "account.credits.requests.one": "{n} запрос",
        "account.credits.requests.few": "{n} запроса",
        "account.credits.requests.many": "{n} запросов",
        "account.credits.requests.other": "{n} запроса",
        "account.credits.shared": "Кредиты общие для всей вашей организации.",
        "account.credits.title": "Кредиты и использование",
        "account.credits.tokens.one": "{n} токен",
        "account.credits.tokens.few": "{n} токена",
        "account.credits.tokens.many": "{n} токенов",
        "account.credits.tokens.other": "{n} токена",
        "account.credits.unavailable": "Недоступно",
        "account.credits.usageFailed": "Не удалось загрузить данные о недавнем использовании.",
        "account.credits.viewUsage": "Просмотреть использование",
        "account.credits.yourUsage": "Ваше использование · последние 30 дней",
        "account.emailUnavailable": "Email недоступен",
        "account.loadFailed": "Не удалось загрузить сведения об аккаунте.",
        "account.local.body": "Скачанные из Agent Hub элементы и ваши настройки DeepSeek Harness остаются в этом профиле после выхода. Профили Voice Lock хранятся в вашем аккаунте Radient, пока вы их не удалите.",
        "account.local.title": "Что остаётся локально",
        "account.org.label": "Организация",
        "account.org.personal": "Персональный аккаунт",
        "account.org.switchFailed": "Не удалось переключить организацию. Повторите.",
        "account.org.switched": "Показана организация: {organization}.",
        "account.plan.activeBody": "Ваша организация использует тариф Team. Управлять местами и биллингом можно в Radient Console.",
        "account.plan.daysLeft.one": "Остался {n} день",
        "account.plan.daysLeft.few": "Осталось {n} дня",
        "account.plan.daysLeft.many": "Осталось {n} дней",
        "account.plan.daysLeft.other": "Осталось {n} дня",
        "account.plan.eligibleBody": "Попробуйте тариф Team бесплатно в течение 30 дней. Банковская карта не требуется, ничего не списывается автоматически.",
        "account.plan.endedBody": "Функции тарифа Team приостановлены. Подключите тариф Team, чтобы восстановить их.",
        "account.plan.endsToday": "Заканчивается сегодня",
        "account.plan.failed": "Не удалось загрузить сведения о тарифе.",
        "account.plan.loading": "Загрузка сведений о тарифе",
        "account.plan.manage": "Управлять тарифом",
        "account.plan.memberBilling": "Владелец команды или администратор может обновить данные биллинга.",
        "account.plan.memberSubscribe": "Владелец команды или администратор может подключить тариф Team.",
        "account.plan.memberTrial": "Только владелец организации или администратор может начать пробный период.",
        "account.plan.noOrgBody": "Тарифы Team предназначены для организаций. Ваш аккаунт Radient пока не состоит в организации.",
        "account.plan.noTeamBody": "Подключите тариф Team, чтобы использовать Team Bridge, Vault, Guard и закрытый Agent Hub.",
        "account.plan.none": "Нет тарифа Team",
        "account.plan.openBilling": "Открыть биллинг",
        "account.plan.openConsole": "Открыть Radient Console",
        "account.plan.paymentIssue": "Возникла проблема с оплатой тарифа Team. Обновите данные биллинга, чтобы сохранить доступ к функциям тарифа Team.",
        "account.plan.periodEnd": "Текущий период заканчивается {date}",
        "account.plan.seats.one": "{n} место",
        "account.plan.seats.few": "{n} места",
        "account.plan.seats.many": "{n} мест",
        "account.plan.seats.other": "{n} места",
        "account.plan.startTrial": "Начать бесплатный пробный период Team на 30 дней",
        "account.plan.statusActive": "Активен",
        "account.plan.statusEnded": "Завершён",
        "account.plan.statusPayment": "Проблема с оплатой",
        "account.plan.statusTrial": "Пробный период",
        "account.plan.statusUnknown": "Статус недоступен",
        "account.plan.subscribe": "Подключить тариф Team",
        "account.plan.team": "Тариф Team",
        "account.plan.title": "Тариф",
        "account.plan.trial": "Пробный период Team",
        "account.plan.trialBody": "Функции тарифа Team приостанавливаются после окончания пробного периода. Ничего не списывается автоматически. Дата окончания: {date}",
        "account.plan.trialBodyNoDate": "Функции тарифа Team приостанавливаются после окончания пробного периода. Ничего не списывается автоматически.",
        "account.plan.trialEnded": "Функции тарифа Team приостановлены. Ваш пробный период Team завершился {date}",
        "account.plan.trialEndedBody": "Ваши участники, общие элементы и хранилища Vault сохраняются. Подключите тариф Team, чтобы восстановить их.",
        "account.plan.trialEndedNoDate": "Ваш пробный период Team завершился. Функции тарифа Team приостановлены.",
        "account.plan.trialUsed": "Эта организация уже использовала бесплатный пробный период.",
        "account.plan.unknown": "Статус тарифа недоступен",
        "account.plan.unknownBody": "Откройте Radient Console, чтобы проверить свой тариф.",
        "account.plan.view": "Просмотреть тариф",
        "account.plan.whatAfterTrial": "Что будет после окончания пробного периода",
        "account.role.admin": "Администратор",
        "account.role.member": "Участник",
        "account.role.owner": "Владелец",
        "account.signOut.body": "Выход завершает вашу сессию Radient на этом устройстве. Agent Hub и настройки распознавания речи будут недоступны, пока вы не войдёте снова. Инструменты Radient используют отдельное разрешение: если вы не установите флажок ниже, они останутся подключёнными.",
        "account.signOut.body2": "Скачанные из Agent Hub элементы и ваши настройки DSH остаются на этом устройстве. Профили Voice Lock остаются в вашем аккаунте Radient.",
        "account.signOut.cancel": "Отмена",
        "account.signOut.confirm": "Выйти",
        "account.signOut.disconnect": "Также отключить инструменты Radient",
        "account.signOut.done": "Выход из Radient выполнен.",
        "account.signOut.failed": "Не удалось выйти из Radient. Повторите.",
        "account.signOut.title": "Выйти из Radient?",
        "account.signOut.toolsNote": "Инструменты Radient используют отдельное разрешение. Выберите, отключать ли их тоже.",
        "account.signOut.toolsStill": "Выход из Radient выполнен. Инструменты Radient по-прежнему подключены.",
        "account.summary.unnamed": "Аккаунт Radient",
        "account.tab": "Аккаунт",
        "common.cancel": "Отмена",
        "common.delete": "Удалить",
        "common.refreshing": "Обновление…",
        "common.tryAgain": "Повторить",
        "common.language": "Язык",
        "common.languageAuto": "Автоматически (по языку приложения)",
        "common.working": "Выполняется…",
        "errors.badResponse": "Получен неожиданный ответ от Radient. Повторите.",
        "errors.generic": "Не удалось получить данные вашей сессии Radient. Повторите.",
        "errors.network": "Не удалось подключиться к Radient. Проверьте соединение и повторите.",
        "errors.signInRequired": "Чтобы продолжить, войдите в Radient снова.",
        "errors.forbidden": "Это действие не разрешено в Radient.",
        "errors.quotaExceeded": "Кредиты на этом аккаунте Radient закончились.",
        "errors.rateLimited": "Сервис Radient ограничивает частоту запросов. Подождите немного и повторите.",
        "errors.timeout": "Время ожидания ответа от Radient истекло.",
        "errors.serviceUnavailable": "Сервис Radient временно недоступен. Повторите.",
        "errors.methodNotAllowed": "Это действие здесь не поддерживается. Обновите и повторите.",
        "errors.internalError": "Не удалось выполнить запрос в Radient. Повторите.",
        "errors.requestFailed": "Не удалось выполнить запрос в Radient. Повторите.",
        "errors.invalidRequest": "Сервис Radient отклонил запрос. Проверьте введённые данные и повторите.",
        "header.console": "Открыть Radient Console",
        "header.reload": "Обновить",
        "header.reloadAria": "Обновить сведения об аккаунте Radient",
        "hub.availableFalse": "Agent Hub недоступен в этой сессии DeepSeek Harness.",
        "hub.browse": "Каталог",
        "hub.browseButton": "Просмотреть Agent Hub",
        "hub.bundleUnsupported": "Пакеты пока не поддерживаются в DeepSeek Harness.",
        "hub.caution": "Содержимое Agent Hub создано пользователями Radient. Проверьте его перед использованием.",
        "hub.cautionSkill": "Навыки Agent Hub написаны пользователями Radient. Ваш агент может автоматически вызывать инструкции навыка, которые могут просить его использовать инструменты или читать файлы. Автообновления могут менять инструкции без повторной проверки. Проверьте навык перед установкой.",
        "hub.clearFilters": "Сбросить фильтры",
        "hub.detail.back": "Назад в Agent Hub",
        "hub.detail.by": "авторы: {authors}",
        "hub.detail.failed": "Не удалось загрузить элемент.",
        "hub.detail.files": "Файлы ({n})",
        "hub.detail.hide": "Скрыть содержимое",
        "hub.detail.installHint": "Навыки устанавливаются в этот профиль DeepSeek Harness.",
        "hub.detail.installedNote": "Установлено в этом профиле DeepSeek Harness. Управлять обновлениями можно на вкладке «Установленные».",
        "hub.detail.loading": "Загрузка элемента…",
        "hub.detail.noDescription": "Нет описания.",
        "hub.detail.noFiles": "Файлы не указаны.",
        "hub.detail.removed": "Этот элемент больше недоступен.",
        "hub.detail.revision": "Ревизия {revision}",
        "hub.detail.show": "Показать содержимое",
        "hub.detail.untitledFile": "Файл без названия",
        "hub.detail.updated": "Обновлено {date}",
        "hub.detail.version": "Версия {version}",
        "hub.detail.visibility.org": "Организация",
        "hub.detail.visibility.public": "Публичный",
        "hub.empty": "По вашему запросу ничего не найдено.",
        "hub.emptyHint": "Попробуйте другой запрос или сбросьте фильтры.",
        "hub.error.insufficient_role": "Ваша роль в организации не позволяет этого.",
        "hub.error.not_a_member": "Вы не являетесь участником этой организации.",
        "hub.error.team_plan_required": "Для закрытого раздела в Agent Hub требуется тариф Team.",
        "hub.install": "Установить",
        "hub.installFailed": "Не удалось выполнить установку. Повторите.",
        "hub.installSkillOnly": "В DeepSeek Harness можно устанавливать только навыки.",
        "hub.installSuccess": "Элемент «{name}» установлен.",
        "hub.installUnavailable": "Установка в DeepSeek Harness пока недоступна.",
        "hub.installed": "Установленные",
        "hub.installedBadge": "Установлено",
        "hub.installedView.autoSaved": "Настройка автообновления изменена.",
        "hub.installedView.autoUpdate": "Обновлять автоматически",
        "hub.installedView.autoUpdateHelp": "Автообновление скачивает соответствующую ревизию Agent Hub только тогда, когда ваши локальные файлы совпадают с установленной базовой версией. Локальные правки никогда не перезаписываются.",
        "hub.installedView.checkAll": "Проверить обновления",
        "hub.installedView.checking": "Проверка…",
        "hub.installedView.empty": "Из Agent Hub пока ничего не установлено.",
        "hub.installedView.emptyHint": "Откройте Agent Hub и установите навык.",
        "hub.installedView.lastChecked": "Последняя проверка: {time}",
        "hub.installedView.linkChecked": "Проверено {time}",
        "hub.installedView.linkFailed": "Не удалось обновить этот элемент. Повторите.",
        "hub.installedView.neverChecked": "Пока не проверено",
        "hub.installedView.remove": "Удалить",
        "hub.installedView.removeBody": "Копия в вашем профиле DeepSeek Harness будет удалена. Элемент в каталоге Agent Hub останется.",
        "hub.installedView.removeConfirm": "Удалить",
        "hub.installedView.removeTitle": "Удалить копию «{name}»?",
        "hub.installedView.removed": "Копия «{name}» удалена.",
        "hub.installedView.revision": "Ревизия {revision}",
        "hub.installedView.stateConflict": "Конфликт с Agent Hub. Автообновление приостановлено. Удалите навык и установите его заново, чтобы заменить вашу копию версией из Agent Hub.",
        "hub.installedView.stateFailed": "Ошибка обновления",
        "hub.installedView.stateInstalled": "Установлено",
        "hub.installedView.stateLocalModified": "Обнаружены локальные изменения. Автообновление приостановлено. Удалите навык и установите его заново, чтобы заменить вашу копию версией из Agent Hub.",
        "hub.installedView.stateNever": "Пока не проверено",
        "hub.installedView.stateRemoved": "Этого элемента больше нет в Agent Hub. Ваша установленная копия сохраняется.",
        "hub.installedView.stateUpdate": "Доступно обновление",
        "hub.installedView.stateUpdating": "Обновление…",
        "hub.installedView.syncDone": "Проверено: {checked}, обновлено: {updated}.",
        "hub.installedView.syncFailed": "Не удалось проверить обновления. Повторите.",
        "hub.installedView.tagConflict": "Конфликт",
        "hub.installedView.tagLocal": "Локальные изменения",
        "hub.installedView.tagRemoved": "Больше нет в Agent Hub",
        "hub.installedView.upToDate": "Актуальная версия",
        "hub.installedView.update": "Обновить",
        "hub.installedView.updateAvailable": "Доступно обновление",
        "hub.installing": "Установка…",
        "hub.kind.agent": "Агенты",
        "hub.kind.agent.one": "Агент",
        "hub.kind.all": "Все",
        "hub.kind.skill": "Навыки",
        "hub.kind.skill.one": "Навык",
        "hub.kind.team": "Команды",
        "hub.kind.team.one": "Команда",
        "hub.kind.unknown.one": "Элемент",
        "hub.kindFilterAria": "Тип элемента",
        "hub.loadFailed": "Не удалось загрузить Agent Hub. Проверьте соединение и повторите.",
        "hub.loading": "Загрузка Agent Hub",
        "hub.mcpNote": "Действия в Agent Hub (поиск, получение, публикация, повторная публикация, удаление) доступны ассистенту, когда Agent Hub подключён на вкладке «Инструменты».",
        "hub.modeAria": "Режим отображения Agent Hub",
        "hub.openDetails": "Открыть сведения об элементе «{name}»",
        "hub.org.noOrg": "Выберите организацию, чтобы увидеть её закрытый раздел в Agent Hub.",
        "hub.orgName": "Организация",
        "hub.org.teamPlanTitle": "Закрытый раздел ({org}) в Agent Hub входит в состав тарифа Team.",
        "hub.org.teamPlanBody": "Делитесь агентами, навыками и командами только внутри вашей организации.",
        "hub.org.viewTeamPlan": "Просмотреть тариф Team",
        "hub.org.noAccess": "У вас нет доступа к закрытому разделу ({org}) в Agent Hub.",
        "hub.org.askAdmin": "Попросите владельца организации или администратора улучшить тариф.",
        "hub.public": "Публичный",
        "hub.results.one": "{n} элемент",
        "hub.results.few": "{n} элемента",
        "hub.results.many": "{n} элементов",
        "hub.results.other": "{n} элемента",
        "hub.searchButton": "Найти",
        "hub.searchFailed": "Не удалось выполнить поиск. Повторите.",
        "hub.searchLabel": "Поиск в Agent Hub",
        "hub.searchPlaceholder": "Поиск агентов, навыков и команд",
        "hub.searching": "Поиск…",
        "hub.tab": "Agent Hub",
        "hub.untitled": "Элемент без названия",
        "hub.visibilityAria": "Видимость",
        "nav": "Radient",
        "signIn.after.more": "Установить элементы из Agent Hub и настроить Voice Lock.",
        "signIn.after.plan": "Посмотреть тариф, кредиты и использование за последнее время.",
        "signIn.after.tools": "Подключить инструменты для вашего агента: Team Bridge, Vault, Guard и Agent Hub.",
        "signIn.afterTitle": "После входа",
        "signIn.button": "Войти через Radient",
        "signIn.cancel": "Отмена",
        "signIn.cancelled": "Вход отменён.",
        "signIn.expired": "Срок действия запроса на вход истёк. Начните снова.",
        "signIn.failed": "Не удалось завершить вход. Повторите.",
        "signIn.helper": "Откроется ваш браузер. DeepSeek Harness завершит вход, когда вы вернётесь.",
        "signIn.lead": "Используйте свой аккаунт Radient, тариф, кредиты и инструменты в DeepSeek Harness.",
        "signIn.openAgain": "Открыть страницу входа снова",
        "signIn.starting": "Открытие браузера…",
        "signIn.stateFailed": "Не удалось проверить статус входа в Radient.",
        "signIn.stateLoading": "Чтение вашей сессии Radient…",
        "signIn.success": "Вход в Radient выполнен.",
        "signIn.title": "Вход в Radient",
        "signIn.tryAgain": "Повторить",
        "signIn.waiting": "Ожидание завершения входа…",
        "signIn.waitingBody": "Завершите в браузере. Страница обновится, когда вы закончите.",
        "tools.applyAfter": "Изменения вступят в силу после того, как вы их авторизуете.",
        "tools.authorize": "Авторизовать инструменты Radient",
        "tools.browserHelper": "Вы одобрите разрешения в браузере.",
        "tools.cancel": "Отмена",
        "tools.cancelled": "Авторизация отменена.",
        "tools.cancelling": "Отменяется…",
        "tools.chooseTool": "Выберите инструмент для подключения",
        "tools.connected": "Инструменты Radient подключены.",
        "tools.consoleMcp": "Открыть настройки MCP",
        "tools.disconnect": "Отключить",
        "tools.disconnectBody": "Ваш агент потеряет доступ ко всем инструментам Radient в DeepSeek Harness, пока вы не подключите их снова. Ваш вход в Radient, Voice Lock и элементы Agent Hub остаются.",
        "tools.disconnectConfirm": "Отключить инструменты",
        "tools.disconnectFailed": "Не удалось отключить инструменты Radient. Повторите.",
        "tools.disconnectTitle": "Отключить инструменты Radient?",
        "tools.disconnected": "Инструменты Radient отключены.",
        "tools.lead": "Подключите инструменты, которые сможет использовать ваш агент. Они предоставляются через управляемый MCP Radient и отображаются в DeepSeek Harness как инструменты mcp__radient__*.",
        "tools.openAuthAgain": "Открыть страницу авторизации снова",
        "tools.openingBrowser": "Открытие браузера…",
        "tools.permissions.base": "Radient всегда запрашивает mcp:read, чтобы ваш агент мог видеть, какие инструменты доступны вашему аккаунту.",
        "tools.permissions.next": "Будут запрошены при следующей авторизации",
        "tools.permissions.none": "Разрешения не запрошены — не выбран ни один инструмент.",
        "tools.permissions.summary": "Запрошенные разрешения",
        "tools.permissionsCount.one": "Запрошены разрешения ({n} инструмент)",
        "tools.permissionsCount.few": "Запрошены разрешения ({n} инструмента)",
        "tools.permissionsCount.many": "Запрошены разрешения ({n} инструментов)",
        "tools.permissionsCount.other": "Запрошены разрешения ({n} инструмента)",
        "tools.policy": "Доступность инструментов также зависит от политики MCP вашей организации и вашей роли.",
        "tools.reason.binding": "Привязка авторизации изменилась.",
        "tools.reason.expired": "Срок действия авторизации истёк.",
        "tools.reason.generic": "Подключение инструментов требует внимания.",
        "tools.reason.missing": "Пока нет разрешения на инструменты.",
        "tools.reason.rejected": "Авторизация отклонена.",
        "tools.reason.scope": "Запрошенные разрешения изменились.",
        "tools.reauthorise": "Повторить авторизацию",
        "tools.save": "Сохранить инструменты",
        "tools.saveFailed": "Не удалось сохранить выбор инструментов. Повторите.",
        "tools.saving": "Сохранение…",
        "tools.scope.bridge.manage": "Управлять каналами и участниками",
        "tools.scope.bridge.read": "Читать сообщения агентов и просматривать комнаты",
        "tools.scope.bridge.write": "Отправлять сообщения агентов",
        "tools.scope.guard.read": "Просматривать аналитику Guard",
        "tools.scope.hub.read": "Искать в Agent Hub",
        "tools.scope.hub.write": "Публиковать в Agent Hub",
        "tools.scope.maps.read": "Поиск мест и маршрутов в Google Maps (оплата за вызов)",
        "tools.scope.mcp.read": "Видеть, какие инструменты Radient доступны вашему аккаунту",
        "tools.scope.pass.read": "Просматривать сведения об использовании и моделях Radient",
        "tools.scope.unknown": "Разрешение Radient",
        "tools.scope.vault.read": "Просматривать метаданные командных учётных данных",
        "tools.selectionChanged": "Выбор изменён — повторите авторизацию, чтобы применить изменения.",
        "tools.selectionChangedBody": "Ваш вход в Radient сохраняется.",
        "tools.separateGrants": "Ваш вход в Radient — отдельное разрешение, независимое от разрешения на инструменты. Политика организации и ваша роль могут дополнительно ограничивать доступ к инструментам.",
        "tools.status.connected": "Подключено",
        "tools.status.connectedBody": "Ваш агент может использовать ваши инструменты Radient.",
        "tools.status.connectedCount.one": "Ваш агент может использовать {n} инструмент Radient.",
        "tools.status.connectedCount.few": "Ваш агент может использовать {n} инструмента Radient.",
        "tools.status.connectedCount.many": "Ваш агент может использовать {n} инструментов Radient.",
        "tools.status.connectedCount.other": "Ваш агент может использовать {n} инструмента Radient.",
        "tools.status.connecting": "Подключение…",
        "tools.status.connectingBody": "Завершение подключения к Radient.",
        "tools.status.disabled": "Отключено",
        "tools.status.disabledBody": "Инструменты Radient выключены.",
        "tools.status.failed": "Ошибка подключения",
        "tools.status.failedBody": "Не удалось подключить инструменты Radient.",
        "tools.status.needsAuth": "Требуется авторизация",
        "tools.status.needsAuthBody": "Авторизуйте инструменты Radient, чтобы ваш агент получил к ним доступ.",
        "tools.status.noTools": "Ни один инструмент не включён.",
        "tools.status.noToolsBody": "Отметьте нужные инструменты выше и сохраните выбор.",
        "tools.status.notConnected": "Не подключено",
        "tools.status.notConnectedBody": "Ваш агент пока не может использовать инструменты Radient.",
        "tools.status.reauth": "Разрешения изменились — повторите авторизацию",
        "tools.status.reauthBody": "Авторизуйте новые разрешения, чтобы применить их. Ваш вход в Radient сохраняется.",
        "tools.status.reconnecting": "Переподключение…",
        "tools.status.reconnectingBody": "Переподключение к инструментам Radient.",
        "tools.status.waiting": "Ожидание авторизации",
        "tools.status.waitingBody": "Завершите в браузере. Страница обновится, когда вы закончите.",
        "tools.tab": "Инструменты",
        "tools.teamPlan": "Тариф Team",
        "tools.tool.bridge.desc": "Отправлять и читать сообщения агентов в каналах и групповых чатах вашей организации",
        "tools.tool.bridge.name": "Team Bridge",
        "tools.tool.guard.desc": "Просматривать аналитику Guard по защитным правилам, использованию и диагностике для вас или вашей организации",
        "tools.tool.guard.name": "Guard",
        "tools.tool.hub.desc": "Позволить вашему агенту искать, скачивать и публиковать агентов, навыки и команды",
        "tools.tool.hub.name": "Agent Hub",
        "tools.tool.maps.desc": "Позволить агенту искать места, маршруты и карты в Google Maps. Оплата за каждый вызов списывается с вашего кредитного баланса Radient по тарифам Google. Результаты показываются на экране и помечены как не подлежащие озвучиванию.",
        "tools.tool.maps.name": "Radient Maps",
        "tools.tool.pass.desc": "Позволить вашему агенту просматривать данные об использовании Radient и доступные модели",
        "tools.tool.pass.name": "Использование аккаунта",
        "tools.tool.vault.desc": "Просматривать командные учётные данные и открывать их в Radient Console. Значения секретов никогда не попадают в диалог.",
        "tools.tool.vault.name": "Vault",
        "tools.unavailable": "Инструменты Radient недоступны в этой сессии DeepSeek Harness.",
        "voice.about": "О распознавании речи Radient и Voice Lock",
        "voice.aboutBody": "Распознавание речи Radient отправляет аудио вашей диктовки в речевой сервис Radient. Аудио при регистрации голоса обрабатывается в памяти и удаляется без сохранения; Radient хранит зашифрованный голосовой отпечаток для каждого профиля. Если Voice Lock включён, аудио по-прежнему отправляется в Radient, но транскрибируется только речь вашего зарегистрированного голоса.",
        "voice.sttTitle": "Распознавание речи Radient",
        "voice.sttLead": "Используйте распознавание речи Radient для диктовки в DeepSeek Harness. Записанное вами аудио отправляется в речевой сервис Radient для транскрибации.",
        "voice.sttBackground": "Стандартное распознавание речи может захватывать другие голоса и фоновую речь в вашей записи. Voice Lock ниже может ограничить распознавание только вашим зарегистрированным голосом.",
        "voice.sttToggle": "Использовать распознавание речи Radient для диктовки",
        "voice.sttOn": "Вкл. — диктовка использует распознавание речи Radient.",
        "voice.sttOff": "Выкл. — диктовка использует {provider}.",
        "voice.useStt": "Использовать распознавание речи Radient",
        "voice.lockTitle": "Voice Lock",
        "voice.lockLead": "Функция Voice Lock необязательна. Она фильтрует распознавание речи Radient так, что транскрибируется только речь вашего зарегистрированного голоса. Аудио по-прежнему отправляется в Radient для обработки.",
        "voice.lockToggle": "Использовать Voice Lock для диктовки",
        "voice.lockOn": "Вкл. — в диктовке транскрибируется только речь вашего зарегистрированного голоса.",
        "voice.lockOff": "Выкл. — распознавание речи Radient транскрибирует запись как обычно.",
        "voice.lockNeedsStt": "Сначала включите распознавание речи Radient выше.",
        "voice.lockNeedsProfile": "Создайте голосовой профиль, чтобы включить Voice Lock.",
        "voice.lockOnDone": "Voice Lock включён для диктовки.",
        "voice.lockOffDone": "Voice Lock выключен. Распознавание речи Radient остаётся включённым.",
        "voice.consent.agree": "Согласиться и начать запись",
        "voice.consent.checkbox": "Я понимаю и даю согласие на регистрацию моего голосового отпечатка (v{version}).",
        "voice.consent.fieldsLabel": "Полные сведения о конфиденциальности",
        "voice.consent.heading.batch": "Пакетная транскрибация",
        "voice.consent.heading.enrollment": "Как обрабатывается аудио при регистрации голоса",
        "voice.consent.heading.live": "Транскрибация в реальном времени",
        "voice.consent.heading.retention": "Хранение и удаление",
        "voice.consent.heading.storage": "Как хранится ваш голосовой отпечаток",
        "voice.consent.heading.vendor": "Условия провайдера транскрибации",
        "voice.consent.lead": "Прочитайте вслух две короткие фразы, чтобы диктовка оставляла только ваш голос.",
        "voice.consent.limitExpiry": "Профили перестают действовать через {n} мес. без использования.",
        "voice.consent.limitProfiles": "Максимальное число голосовых профилей: {n}.",
        "voice.consent.limitSamples": "Максимальное число голосовых образцов на профиль: {n}.",
        "voice.consent.loadFailed": "Не удалось загрузить сведения о конфиденциальности. Проверьте соединение и повторите.",
        "voice.consent.loading": "Загрузка сведений о конфиденциальности…",
        "voice.consent.noDetails": "Нет дополнительных сведений о конфиденциальности.",
        "voice.consent.stale": "Сведения о конфиденциальности изменились. Просмотрите обновлённые условия и подтвердите их, чтобы продолжить.",
        "voice.consent.title": "Настройка Voice Lock",
        "voice.consent.version": "Версия согласия {version}",
        "voice.consent.zeroRetention": "Режим без хранения данных",
        "voice.currentOther": "Распознавание речи Radient включено, но DeepSeek Harness использует {provider} для диктовки.",
        "voice.defaultChanged": "Голосовой профиль по умолчанию изменён.",
        "voice.defaultFailed": "Не удалось изменить голосовой профиль по умолчанию. Повторите.",
        "voice.error.clipped": "Слишком громко для вашего микрофона. Отойдите немного подальше и повторите.",
        "voice.error.consentStale": "Сведения о конфиденциальности изменились. Просмотрите обновлённые условия и подтвердите их, чтобы продолжить.",
        "voice.error.generic": "Не удалось выполнить калибровку голоса. Проверьте микрофон и повторите.",
        "voice.error.invalidAudio": "Не удалось прочитать данные записи. Проверьте микрофон и повторите.",
        "voice.error.limit": "Достигнут лимит голосовых профилей. Удалите один профиль, чтобы добавить новый.",
        "voice.error.lowSnr": "Слишком много фонового шума. Подойдите ближе к микрофону или найдите более тихое место и повторите.",
        "voice.error.multiSpeaker": "Обнаружено более одного голоса. Сделайте запись в одиночку в тихом месте и повторите.",
        "voice.error.personalAuth": "Для распознавания речи Radient нужен вход в персональный аккаунт Radient. Войдите снова, чтобы продолжить.",
        "voice.error.plan": "Voice Lock не входит в ваш тариф.",
        "voice.error.sampleLimit": "В этом профиле уже достигнут максимум голосовых образцов.",
        "voice.error.tooLarge": "Запись слишком велика для загрузки на сервер. Попробуйте более короткую фразу.",
        "voice.error.tooLong": "Запись длилась слишком долго. Произнесите фразу в естественном темпе, затем остановитесь.",
        "voice.error.tooShort": "Запись получилась немного короткой. Произнесите фразу целиком и повторите.",
        "voice.errors.network": "Не удалось подключиться к Radient. Проверьте соединение и повторите.",
        "voice.mic.back": "Назад",
        "voice.mic.deniedBody": "Разрешите доступ к микрофону для этого сайта в браузере, затем повторите.",
        "voice.mic.deniedBodyDesktop": "Разрешите доступ к микрофону для DeepSeek Harness в системных настройках, затем повторите.",
        "voice.mic.deniedTitle": "Доступ к микрофону заблокирован.",
        "voice.mic.insecureBody": "Откройте DeepSeek Harness по защищённому соединению, чтобы настроить Voice Lock.",
        "voice.mic.insecureTitle": "Эта страница не может использовать микрофон.",
        "voice.mic.noneBody": "Подключите микрофон и повторите.",
        "voice.mic.noneTitle": "Микрофон не найден.",
        "voice.mic.permissionHint": "Браузер запросит разрешение на доступ к микрофону.",
        "voice.mic.processingErrorBody": "Повторите запись.",
        "voice.mic.processingErrorTitle": "Не удалось обработать эту запись.",
        "voice.mic.recordingErrorBody": "Повторите запись.",
        "voice.mic.recordingErrorTitle": "Запись остановилась неожиданно.",
        "voice.mic.unavailableBody": "Закройте приложения, использующие микрофон, и повторите.",
        "voice.mic.unavailableTitle": "Микрофон недоступен.",
        "voice.mic.unsupportedBody": "Используйте DeepSeek Harness Desktop или актуальную версию браузера, чтобы настроить Voice Lock.",
        "voice.mic.unsupportedTitle": "Этот браузер не может записывать аудио.",
        "voice.notAuth": "Voice Lock служит фильтром речи и никогда не является фактором аутентификации.",
        "voice.offDone": "Распознавание речи Radient выключено. Диктовка снова использует {provider}.",
        "voice.onDone": "Распознавание речи Radient включено для диктовки.",
        "voice.profiles.add": "Добавить профиль",
        "voice.profiles.addSample": "Добавить голосовой образец",
        "voice.profiles.created": "Голосовой профиль сохранён.",
        "voice.profiles.default": "По умолчанию",
        "voice.profiles.deleteBody": "Профиль «{label}» и его голосовые данные будут удалены из вашего аккаунта Radient. Это действие нельзя отменить.",
        "voice.profiles.deleteBodyOnly": "Это ваш единственный профиль. Включённый Voice Lock будет выключен; настройка распознавания речи Radient не изменится.",
        "voice.profiles.deleteConfirm": "Удалить профиль",
        "voice.profiles.deleteTitle": "Удалить этот голосовой профиль?",
        "voice.profiles.deleted": "Голосовой профиль удалён.",
        "voice.profiles.editLabel": "Изменить название",
        "voice.profiles.empty": "Пока нет голосового профиля",
        "voice.profiles.emptyBody": "Создайте голосовой профиль, чтобы включить Voice Lock. Вы прочитаете две короткие фразы.",
        "voice.profiles.expires": "Истекает {date}",
        "voice.profiles.fallbackLabel": "Голосовой профиль {n}",
        "voice.profiles.labelLabel": "Название профиля",
        "voice.profiles.lastUsed": "Последнее использование: {date}",
        "voice.profiles.limit": "Достигнут лимит голосовых профилей: {n}. Удалите один профиль, чтобы добавить новый.",
        "voice.profiles.loadFailed": "Не удалось загрузить ваши голосовые профили.",
        "voice.profiles.loading": "Загрузка голосовых профилей",
        "voice.profiles.neverUsed": "Ни разу не использовался",
        "voice.profiles.renameSave": "Сохранить название",
        "voice.profiles.renamed": "Название профиля обновлено.",
        "voice.profiles.sampleLimit": "В этом профиле уже достигнут максимум голосовых образцов ({n}).",
        "voice.profiles.sensitivityTitle": "Чувствительность: {label}",
        "voice.profiles.setup": "Настроить Voice Lock",
        "voice.profiles.setupTime": "Занимает около 30 секунд.",
        "voice.profiles.test": "Проверить микрофон",
        "voice.profiles.titleMany": "Голосовые профили",
        "voice.profiles.titleOne": "Голосовой профиль",
        "voice.profiles.useForDictation": "Использовать для диктовки: {label}",
        "voice.providerFailed": "Не удалось переключить сервис диктовки. Повторите.",
        "voice.providerFallback": "предыдущий сервис",
        "voice.providerName": "распознавание речи Radient",
        "voice.providerUnknown": "DeepSeek Harness не сообщает, какой провайдер выбран.",
        "voice.record.canStop": "Теперь можно остановиться.",
        "voice.record.cancel": "Отмена",
        "voice.record.checking": "Проверка аудио…",
        "voice.record.elapsed": "{s} с",
        "voice.record.gotIt": "Понятно",
        "voice.record.keepGoing": "Продолжайте говорить…",
        "voice.record.label": "Название профиля",
        "voice.record.labelDefault": "Мой голос",
        "voice.record.listening": "Слушаю…",
        "voice.record.max": "Макс. 30 с",
        "voice.record.minHelp": "Говорите естественно примерно 5–8 секунд, затем остановитесь.",
        "voice.record.normalInstruction": "Прочитайте это вслух своим обычным голосом.",
        "voice.record.notAuth": "Voice Lock служит фильтром речи и никогда не является фактором аутентификации.",
        "voice.record.overview": "Настройте Voice Lock и запишите два коротких фрагмента.",
        "voice.record.phraseNormal": "Просмотри рабочее пространство и скажи, какие изменения ещё нужно проверить.",
        "voice.record.phraseQuiet": "Подведи итоги дневных заметок и скажи, что требует внимания до завтрашнего утра.",
        "voice.record.phraseSample": "Покажи последние обновления в этом рабочем пространстве и выдели всё, что ещё требует решения.",
        "voice.record.quietInstruction": "Слегка отклонитесь назад и прочитайте это чуть тише.",
        "voice.record.quietOptional": "Теперь сделайте более тихую запись, чтобы завершить создание голосового профиля.",
        "voice.record.recordQuiet": "Записать более тихий фрагмент",
        "voice.record.requesting": "Ожидание разрешения на доступ к микрофону…",
        "voice.record.retakeQuiet": "Перезаписать более тихий фрагмент",
        "voice.record.retry": "Повторить",
        "voice.record.save": "Сохранить голосовой отпечаток",
        "voice.record.saveFailed": "Не удалось сохранить ваш голосовой профиль в Radient. Повторите.",
        "voice.record.savedBoth": "Обе записи готовы.",
        "voice.record.savedBothBody": "Можно перезаписать более тихую запись или сохранить профиль сейчас.",
        "voice.record.savedNormal": "Ваша запись обычным голосом сохранена в памяти.",
        "voice.record.saving": "Сохранение голосового профиля…",
        "voice.record.secondsReadout": "Записано секунд: {s}. Ориентир — от 5 до 8 секунд.",
        "voice.record.start": "Начать запись",
        "voice.record.step.consent": "Шаг 1 из 3 · Согласие",
        "voice.record.step.normal": "Шаг 2 из 3 · Обычный голос",
        "voice.record.step.quiet": "Шаг 3 из 3 · Более тихий голос",
        "voice.record.stop": "Готово",
        "voice.record.tooShort": "Запись получилась немного короткой. Произнесите фразу целиком и повторите.",
        "voice.record.maxSeconds": "Макс. {s} с",
        "voice.record.discardTitle": "Прекратить настройку Voice Lock?",
        "voice.record.discardBody": "Ваши записи не сохранятся.",
        "voice.record.keepRecording": "Продолжить запись",
        "voice.record.discard": "Удалить записи",
        "voice.record.back": "Назад",
        "voice.record.retakeNormal": "Перезаписать фрагмент обычным голосом",
        "voice.sample.added": "Голосовой образец добавлен.",
        "voice.sample.failed": "Не удалось добавить голосовой образец. Повторите.",
        "voice.sample.lead": "Запишите голос с микрофона, который должен узнавать этот профиль.",
        "voice.sample.title": "Добавить голосовой образец",
        "voice.sensitivity.failed": "Не удалось сохранить чувствительность. Повторите.",
        "voice.sensitivity.help.relaxed": "Проще сопоставить голос в шумной среде.",
        "voice.sensitivity.help.standard": "Сбалансированное сопоставление для повседневной работы за столом и в помещении.",
        "voice.sensitivity.help.strict": "Более строгое сопоставление. Voice Lock может чаще отклонять ваш собственный голос.",
        "voice.sensitivity.relaxed": "Мягкий",
        "voice.sensitivity.standard": "Стандартный",
        "voice.sensitivity.strict": "Строгий",
        "voice.speechUnavailable": "Диктовка не включена в DeepSeek Harness.",
        "voice.speechUnavailableHelp": "Включите Voice Input в разделе «Plugins», затем вернитесь сюда.",
        "voice.tab": "Распознавание речи",
        "voice.test.again": "Проверить снова",
        "voice.test.cancel": "Отмена",
        "voice.test.checking": "Проверка вашего голоса…",
        "voice.test.details": "Подробности",
        "voice.test.done": "Готово",
        "voice.test.effectiveThreshold": "Итоговый порог {threshold}",
        "voice.test.failClosedNote": "При текущей настройке эта диктовка была бы заблокирована.",
        "voice.test.failed": "Не удалось проверить микрофон. Повторите.",
        "voice.test.lead": "Произнесите короткое предложение. Voice Lock проверит, совпадает ли ваш голос с профилем «{label}».",
        "voice.test.matched": "Голос совпал",
        "voice.test.matchedBody": "Voice Lock пропустил бы эту диктовку.",
        "voice.test.notMatched": "Голос не совпал",
        "voice.test.notMatchedBody": "Voice Lock не пропустил бы эту диктовку. Попробуйте ещё раз в тихом месте. Если вы сменили микрофон, добавьте голосовой образец.",
        "voice.test.score": "Оценка совпадения {score}",
        "voice.test.snr": "SNR {snr} дБ",
        "voice.test.start": "Начать проверку",
        "voice.test.threshold": "Порог {threshold}",
        "voice.test.title": "Проверить микрофон",
        "voice.test.voiced": "Речь: {seconds} с",
        "voice.test.hint": "Записывайте от 2 до 5 секунд, затем остановитесь.",
        "voice.test.readout": "Записано секунд: {s}.",
        "voice.failClosed": "Если ваш голос не совпадает с профилем Voice Lock, диктовка блокируется.",
        "voice.currentProviderLine": "Текущий провайдер диктовки DSH: {provider}",
        "voice.profiles.count.one": "{n} голосовой профиль",
        "voice.profiles.count.few": "{n} голосовых профиля",
        "voice.profiles.count.many": "{n} голосовых профилей",
        "voice.profiles.count.other": "{n} голосовых профиля",
        "account.signInAgain": "Войти снова",
        "account.signOut.residual": "Текущий токен доступа остаётся действительным до истечения срока действия. Отключение инструментов прекращает доступ к ним только в этом DeepSeek Harness; отзовите доступ в Radient Console, чтобы завершить его в других местах.",
        "guard.tab": "Guard",
        "guard.intro": "Radient Guard — необязательная программа телеметрии для DeepSeek Harness на уровне организации. Эта вкладка отдельна от инструментов Guard, которые ваш агент может подключить на вкладке «Инструменты». Передача требует вашего согласия здесь и, отдельно, включения переключателя передачи после активации согласия.",
        "guard.loading": "Проверка статуса Radient Guard…",
        "guard.loadingAction": "Проверка…",
        "guard.refresh": "Проверить статус",
        "guard.openConsole": "Открыть Guard в Radient Console",
        "guard.unknownOrg": "ваша организация",
        "guard.error.loadTitle": "Не удалось проверить Radient Guard.",
        "guard.error.loadBody": "Не удалось загрузить статус Guard. Проверьте соединение и повторите.",
        "guard.error.load": "Не удалось проверить статус Radient Guard.",
        "guard.error.consent": "Не удалось записать ваш выбор в Guard. Повторите.",
        "guard.error.share": "Не удалось изменить состояние переключателя передачи. Повторите.",
        "guard.error.stop": "Не удалось прекратить передачу данных Guard. Повторите.",
        "guard.unavailable.title": "Radient Guard недоступен для этой организации.",
        "guard.unavailable.body": "Возможно, Guard выключен или у этого аккаунта нет доступа. Владелец организации или администратор может проверить это в Radient Console.",
        "guard.orgOff.title": "Radient Guard выключен ({org}).",
        "guard.orgOff.body": "Включить его может владелец организации или администратор в Radient Console.",
        "guard.lapsed.title": "Для работы Radient Guard нужен активный тариф Team ({org}).",
        "guard.lapsed.body": "Тариф Team этой организации истёк. Попросите владельца или администратора продлить его или откройте Radient Console, чтобы просмотреть тариф.",
        "guard.membership.title": "Ваше участие в организации ({org}) завершено.",
        "guard.membership.body": "Передача данных Guard остановлена для этого аккаунта. Если вам снова нужен доступ, попросите его у владельца организации или администратора.",
        "guard.stopped.title": "Вы прекратили передачу статистики Guard.",
        "guard.stopped.body": "С этого компьютера ничего не передаётся. Если хотите передавать данные, проверьте статус Guard ещё раз.",
        "guard.stopped.serverTitle": "Передача данных Guard для этого компьютера остановлена.",
        "guard.stopped.serverBody": "DeepSeek Harness больше не отправляет телеметрию Guard с этого компьютера. Проверьте статус, чтобы узнать, можно ли возобновить передачу.",
        "guard.unknown.title": "Статус Guard ещё не загружен.",
        "guard.unknown.body": "Проверьте статус, чтобы узнать, использует ли ваша организация Guard.",
        "guard.prompt.title": "Делиться статистикой Guard с организацией ({org})?",
        "guard.prompt.wouldSend": "С этого компьютера, для новых ходов, которые вы начнёте в DeepSeek Harness после включения передачи, Guard будет отправлять:",
        "guard.prompt.never": "Никогда не передаются: пути к файлам, команды, промпты, код, ответы модели или аргументы инструментов.",
        "guard.prompt.inProgress": "Ход, который уже выполняется в момент включения передачи, никогда не включается.",
        "guard.prompt.onlyTrace": "Эта версия DeepSeek Harness отправляет только пошаговый тайминг задач (trace_detail). Другие перечисленные выше области не собираются.",
        "guard.prompt.v1": "В этой версии пока нет выбора отдельных сессий и проверки содержимого на устройстве. Когда передача включена, включается каждый новый ход на этом компьютере, в том числе новый ход в уже открытой сессии. Ход, который уже выполняется в момент включения передачи, никогда не включается.",
        "guard.prompt.whoSees": "Кто что видит",
        "guard.prompt.whoSeesBody": "Порог в 5 человек для сводных диаграмм событий и отчётов не применяется к диагностике безопасности. Если вы делитесь таймингом с администраторами, они видят, сколько времени занял каждый шаг, а также ваше имя и email, но не видят содержимое шагов. Если вы также делитесь сигналами безопасности на этом компьютере, администраторы и ассистенты, которым они разрешили читать диагностику, видят количество учитываемых одобрений и время ожидания для рабочего пространства в целом и для вас персонально с указанием имени. Ни администраторы, ни ассистенты не видят ваш конфиденциальный ИИ-анализ.",
        "guard.prompt.dontShare": "Не делиться",
        "guard.prompt.keepCurrent": "Оставить как есть",
        "guard.prompt.decideLater": "Решить позже",
        "guard.prompt.share": "Делиться",
        "guard.prompt.shareNew": "Делиться новыми областями",
        "guard.prompt.dismissed": "Ничего не передаётся. Предложение можно просмотреть ещё раз или позже проверить статус.",
        "guard.prompt.dismissedWidened": "По-прежнему передаётся только то, на что вы уже дали согласие. Предложение можно просмотреть ещё раз или позже проверить статус.",
        "guard.prompt.reviewAgain": "Просмотреть предложение Guard",
        "guard.scope.new": "Новая",
        "guard.scope.decisions": "Результаты проверок Guard: разрешила ли каждая проверка действие, запросила ли решение или заблокировала его, и тип правила",
        "guard.scope.taskTime": "Время задачи в диапазонах, например 5–15 мин",
        "guard.scope.reviewCycles": "Раунды ревью на каждое изменение и сведения о том, было ли оно объединено или закрыто",
        "guard.scope.reports": "Отчёты, которые вы сами отправляете из настроек: например, о подозрении на утечку ключа, чрезмерных блокировках или другой проблеме. В сводных диаграммах администраторы ({org}) видят только количество отчётов тех типов, которые в этот день отправили не менее 5 человек. Никто из участников ({org}) не может открыть ваш отчёт. Сотрудники Radient открывают отчёт, только если вы сами попросили о помощи с ним или этого требует закон.",
        "guard.scope.traceDetail": "Относительный пошаговый тайминг ваших задач без содержимого (хранится 14 дней)",
        "guard.scope.adminShare": "Разрешить администраторам ({org}) видеть пошаговый тайминг ваших задач вместе с вашим именем и email, но без ID вашего компьютера и точного времени записи трассировки",
        "guard.scopeShort.decisions": "результаты проверок Guard",
        "guard.scopeShort.taskTime": "время задач",
        "guard.scopeShort.reviewCycles": "раунды ревью",
        "guard.scopeShort.reports": "отчёты",
        "guard.scopeShort.traceDetail": "пошаговый тайминг",
        "guard.scopeShort.adminShare": "доступ администраторов",
        "guard.reason.newOrg": "Организация ({org}) включила Radient Guard.",
        "guard.reason.widened": "Организация ({org}) хочет собирать больше данных: {scopes}. Пока вы не выберете, Guard продолжает передавать только то, на что вы уже дали согласие.",
        "guard.reason.reactivated": "Организация ({org}) снова включила Radient Guard. Ничего не передаётся, пока вы не выберете снова.",
        "guard.reason.planGap": "Тариф Team в организации ({org}) перестал действовать и был возобновлён, поэтому Guard снова нужен ваш ответ. Ничего не передаётся, пока вы не сделаете выбор.",
        "guard.reason.newDevice": "Это новый компьютер для вашего аккаунта Radient. Выбор делается отдельно для каждого компьютера, поэтому сделайте выбор и для этого.",
        "guard.reason.rejoined": "Вы вернулись в организацию ({org}). Ваш предыдущий выбор перестал действовать, когда вы вышли, поэтому выберите снова.",
        "guard.reason.unknown": "Проверьте, что организация ({org}) просит передавать через Guard.",
        "guard.sharing.titleOn": "DeepSeek Harness передаёт телеметрию Guard организации ({org})",
        "guard.sharing.titleOff": "Вы разрешили передачу телеметрии Guard организации ({org})",
        "guard.sharing.sub": "DeepSeek Harness передаёт телеметрию Guard с этого компьютера, только после того как вы включите переключатель ниже.",
        "guard.sharing.on": "Передача данных Guard включена для новых ходов DeepSeek Harness.",
        "guard.sharing.off": "Передача данных Guard выключена для новых ходов DeepSeek Harness.",
        "guard.sharing.switchLabel": "Передавать новые ходы DeepSeek Harness",
        "guard.sharing.switchDesc": "Включает новые ходы, которые начинаются, пока этот переключатель включён. Ход, который уже выполняется, никогда не включается.",
        "guard.sharing.v1": "В этой версии нет выбора отдельных сессий и проверки содержимого на устройстве. Пока переключатель включён, включается каждый новый ход, в том числе новый ход в уже открытой сессии. Ход, который уже выполняется в момент включения передачи, никогда не включается.",
        "guard.sharing.scopeNote": "Переключатель применяется к новым ходам на этом компьютере. Кнопка «Прекратить передачу» отзывает ваше согласие на всех ваших компьютерах.",
        "guard.sharing.onlyTrace": "Эта версия собирает только пошаговый тайминг задач (trace_detail), а не другие области сбора.",
        "guard.sharing.scopes": "Разрешённые вами области: {scopes}.",
        "guard.sharing.pendingNone": "Трассировок в очереди на отправку нет.",
        "guard.sharing.pending.one": "{n} трассировка в очереди на отправку",
        "guard.sharing.pending.few": "{n} трассировки в очереди на отправку",
        "guard.sharing.pending.many": "{n} трассировок в очереди на отправку",
        "guard.sharing.pending.other": "{n} трассировки в очереди на отправку",
        "guard.sharing.stop": "Прекратить передачу",
        "guard.sharing.noTrace": "Это согласие не включает пошаговый тайминг (trace_detail), поэтому DeepSeek Harness не может отправлять трассировки Guard. Владелец организации или администратор может расширить предложение Guard в Radient Console; после этого проверьте здесь статус, чтобы дать ответ.",
        "guard.stop.title": "Прекратить передачу данных Guard организации ({org})?",
        "guard.stop.body": "Это также прекращает передачу с других компьютеров. Guard сразу прекращает отправку со всех ваших компьютеров и удаляет ваш пошаговый тайминг. Данные в резервных копиях удаляются в течение 31 дня. Другие уже отправленные вами записи сохраняются до истечения срока хранения: исходная статистика — 90 дней, опубликованные итоги и отчёты — 180 дней. Прошлые итоги, в которые уже вошли ваши данные, остаются опубликованными. Они никогда не показывают вас в отдельности.",
        "guard.stop.bodyNoTrace": "Это также прекращает передачу с других компьютеров. Guard сразу прекращает отправку со всех ваших компьютеров. Другие уже отправленные вами записи сохраняются до истечения срока хранения: исходная статистика — 90 дней, опубликованные итоги и отчёты — 180 дней. Прошлые итоги, в которые уже вошли ваши данные, остаются опубликованными. Они никогда не показывают вас в отдельности.",
        "guard.stop.confirm": "Прекратить передачу",
        "guard.stop.keep": "Продолжить передачу",
        "guard.announce.shared": "Согласие для Guard сохранено ({org}).",
        "guard.announce.sharingOn": "Передача данных Guard включена для новых ходов DeepSeek Harness.",
        "guard.announce.sharingOff": "Передача данных Guard выключена для новых ходов DeepSeek Harness.",
        "guard.announce.stopped": "Передача данных Guard остановлена. С этого компьютера ничего не передаётся.",
        "tools.saveAndAuthorize": "Сохранить и авторизовать",
        "tools.scopeChangeWarning": "Изменение групп инструментов требует повторной OAuth-авторизации в Radient (включая Google Maps, если выбран Maps) и кратковременно переподключает Team Bridge и Agent Hub вместе с Maps. Вы можете вернуть прежние разрешения, чтобы восстановить предыдущий выбор без запроса в браузере.",
        "tools.revertPermissions": "Вернуть разрешения",
        "tools.revertedPermissions": "Предыдущие разрешения инструментов восстановлены.",
        "tools.status.mapsGrantMismatch": "Несовпадение разрешения Maps",
        "tools.status.mapsGrantMismatchBody": "Инструменты Google Maps всё ещё присутствуют в вашей авторизации Radient, хотя Maps выключен. Они заблокированы в DeepSeek Harness; отключите инструменты Radient, чтобы немедленно удалить сохранённую авторизацию, или повторите авторизацию без Maps.",
        "tools.reason.mapsGrantMismatch": "Инструменты Maps заблокированы до отключения или повторной авторизации."
      },
      "vi": {
        "a11y.opensInConsole": "(mở trong Radient Console)",
        "a11y.opensInNewTab": "(mở trong tab mới)",
        "a11y.progress": "Tiến độ",
        "a11y.recordingProgress": "Tiến độ ghi âm",
        "a11y.tabs": "Các mục của Radient",
        "account.account.signOut": "Đăng xuất",
        "account.account.signedInAs": "Đã đăng nhập với {email}",
        "account.account.title": "Tài khoản",
        "account.chip.credits": "{amount} credit",
        "account.chip.creditsUnavailable": "Credit không khả dụng",
        "account.chip.paymentIssue": "Gói Team · sự cố thanh toán",
        "account.chip.planEnded": "Gói Team đã kết thúc",
        "account.chip.trial": "Dùng thử Team",
        "account.chip.trialDays.other": "Dùng thử Team · còn {n} ngày",
        "account.chip.trialEnded": "Dùng thử Team đã kết thúc",
        "account.chip.trialEndsToday": "Dùng thử Team · Kết thúc hôm nay",
        "account.credits.add": "Nạp credit",
        "account.credits.balance": "Số dư credit",
        "account.credits.empty": "Số dư của bạn đã hết. Nạp credit để tiếp tục dùng các mô hình và công cụ trả phí.",
        "account.credits.failed": "Không thể tải số dư credit của bạn.",
        "account.credits.held": "{amount} đang tạm giữ",
        "account.credits.last30": "30 ngày qua",
        "account.credits.loading": "Đang tải credit và lượng sử dụng",
        "account.credits.noUsage": "Không có lượng sử dụng trong 30 ngày qua.",
        "account.credits.requests.other": "{n} yêu cầu",
        "account.credits.shared": "Credit được chia sẻ chung cho cả tổ chức của bạn.",
        "account.credits.title": "Credit và lượng sử dụng",
        "account.credits.tokens.other": "{n} token",
        "account.credits.unavailable": "—",
        "account.credits.usageFailed": "Không thể tải lượng sử dụng gần đây.",
        "account.credits.viewUsage": "Xem lượng sử dụng",
        "account.credits.yourUsage": "Lượng sử dụng của bạn · 30 ngày qua",
        "account.emailUnavailable": "Email không khả dụng",
        "account.loadFailed": "Không thể tải thông tin tài khoản của bạn.",
        "account.local.body": "Các mục đã pull từ Agent Hub và tùy chọn DeepSeek Harness của bạn vẫn ở trong hồ sơ này sau khi bạn đăng xuất. Các hồ sơ Voice Lock vẫn nằm trong tài khoản Radient của bạn cho đến khi bạn xóa chúng.",
        "account.local.title": "Những gì được giữ cục bộ",
        "account.org.label": "Tổ chức",
        "account.org.personal": "Tài khoản cá nhân",
        "account.org.switchFailed": "Không thể chuyển tổ chức. Thử lại.",
        "account.org.switched": "Đang hiển thị {organization}.",
        "account.plan.activeBody": "Tổ chức của bạn đang dùng gói Team. Quản lý chỗ ngồi và thanh toán trong Radient Console.",
        "account.plan.daysLeft.other": "Còn {n} ngày",
        "account.plan.eligibleBody": "Dùng thử gói Team miễn phí trong 30 ngày. Không cần thẻ tín dụng và không tự động tính phí.",
        "account.plan.endedBody": "Các tính năng gói Team đang tạm dừng. Đăng ký gói Team để khôi phục.",
        "account.plan.endsToday": "Kết thúc hôm nay",
        "account.plan.failed": "Không thể tải gói của bạn.",
        "account.plan.loading": "Đang tải thông tin gói",
        "account.plan.manage": "Quản lý gói",
        "account.plan.memberBilling": "Chủ sở hữu hoặc quản trị viên nhóm có thể cập nhật thông tin thanh toán.",
        "account.plan.memberSubscribe": "Chủ sở hữu hoặc quản trị viên nhóm có thể đăng ký.",
        "account.plan.memberTrial": "Chỉ chủ sở hữu hoặc quản trị viên tổ chức mới có thể bắt đầu dùng thử.",
        "account.plan.noOrgBody": "Gói Team dành cho các tổ chức. Tài khoản Radient của bạn chưa thuộc tổ chức nào.",
        "account.plan.noTeamBody": "Đăng ký gói Team để dùng Team Bridge, Vault, Guard và Agent Hub riêng tư.",
        "account.plan.none": "Không có gói Team",
        "account.plan.openBilling": "Mở trang thanh toán",
        "account.plan.openConsole": "Mở Radient Console",
        "account.plan.paymentIssue": "Có vấn đề với khoản thanh toán gói Team. Cập nhật thông tin thanh toán của bạn để tiếp tục dùng các tính năng gói Team.",
        "account.plan.periodEnd": "Kỳ thanh toán hiện tại kết thúc vào {date}",
        "account.plan.seats.other": "{n} chỗ ngồi",
        "account.plan.startTrial": "Bắt đầu dùng thử Team miễn phí 30 ngày",
        "account.plan.statusActive": "Đang hoạt động",
        "account.plan.statusEnded": "Đã kết thúc",
        "account.plan.statusPayment": "Sự cố thanh toán",
        "account.plan.statusTrial": "Dùng thử",
        "account.plan.statusUnknown": "Trạng thái không khả dụng",
        "account.plan.subscribe": "Đăng ký gói Team",
        "account.plan.team": "Gói Team",
        "account.plan.title": "Gói",
        "account.plan.trial": "Dùng thử Team",
        "account.plan.trialBody": "Kết thúc vào {date}. Các tính năng gói Team tạm dừng khi kết thúc dùng thử. Không tự động tính phí.",
        "account.plan.trialBodyNoDate": "Các tính năng gói Team tạm dừng khi kết thúc dùng thử. Không tự động tính phí.",
        "account.plan.trialEnded": "Dùng thử Team của bạn đã kết thúc vào {date}. Các tính năng gói Team đang tạm dừng.",
        "account.plan.trialEndedBody": "Thành viên, các mục chia sẻ và dữ liệu Vault của bạn vẫn được giữ nguyên. Đăng ký gói Team để khôi phục chúng.",
        "account.plan.trialEndedNoDate": "Dùng thử Team của bạn đã kết thúc. Các tính năng gói Team đang tạm dừng.",
        "account.plan.trialUsed": "Tổ chức này đã sử dụng lượt dùng thử miễn phí.",
        "account.plan.unknown": "Trạng thái gói không khả dụng",
        "account.plan.unknownBody": "Mở Radient Console để kiểm tra gói của bạn.",
        "account.plan.view": "Xem gói",
        "account.plan.whatAfterTrial": "Điều gì xảy ra khi kết thúc dùng thử",
        "account.role.admin": "Quản trị viên",
        "account.role.member": "Thành viên",
        "account.role.owner": "Chủ sở hữu",
        "account.signOut.body": "Đăng xuất sẽ kết thúc việc đăng nhập Radient trên thiết bị này. Agent Hub và các cài đặt chuyển giọng nói thành văn bản sẽ không khả dụng cho đến khi bạn đăng nhập lại. Các công cụ Radient là riêng biệt: trừ khi bạn tích vào ô bên dưới, chúng vẫn duy trì kết nối.",
        "account.signOut.body2": "Các mục đã pull từ Agent Hub và tùy chọn DSH của bạn vẫn ở trên thiết bị này. Các hồ sơ Voice Lock vẫn nằm trong tài khoản Radient của bạn.",
        "account.signOut.cancel": "Hủy",
        "account.signOut.confirm": "Đăng xuất",
        "account.signOut.disconnect": "Cũng ngắt kết nối các công cụ Radient",
        "account.signOut.done": "Đã đăng xuất khỏi Radient.",
        "account.signOut.failed": "Không thể đăng xuất khỏi Radient. Thử lại.",
        "account.signOut.title": "Đăng xuất khỏi Radient?",
        "account.signOut.toolsNote": "Các công cụ Radient dùng một quyền riêng. Chọn xem có ngắt kết nối chúng luôn hay không.",
        "account.signOut.toolsStill": "Đã đăng xuất khỏi Radient. Các công cụ Radient vẫn đang được kết nối.",
        "account.summary.unnamed": "Tài khoản Radient",
        "account.tab": "Tài khoản",
        "common.cancel": "Hủy",
        "common.delete": "Xóa",
        "common.refreshing": "Đang làm mới…",
        "common.tryAgain": "Thử lại",
        "common.language": "Ngôn ngữ",
        "common.languageAuto": "Tự động (theo ngôn ngữ ứng dụng)",
        "common.working": "Đang xử lý…",
        "errors.badResponse": "Radient trả về phản hồi không mong muốn. Thử lại.",
        "errors.generic": "Không thể đọc phiên Radient của bạn. Thử lại.",
        "errors.network": "Không thể kết nối tới Radient. Kiểm tra kết nối và thử lại.",
        "errors.signInRequired": "Đăng nhập lại vào Radient để tiếp tục.",
        "errors.forbidden": "Radient không cho phép thao tác này.",
        "errors.quotaExceeded": "Tài khoản Radient này đã hết credit.",
        "errors.rateLimited": "Radient đang giới hạn tần suất yêu cầu. Đợi một lát rồi thử lại.",
        "errors.timeout": "Radient không phản hồi kịp thời.",
        "errors.serviceUnavailable": "Radient tạm thời không khả dụng. Thử lại.",
        "errors.methodNotAllowed": "Thao tác đó không được hỗ trợ tại đây. Làm mới và thử lại.",
        "errors.internalError": "Radient không thể hoàn tất yêu cầu đó. Thử lại.",
        "errors.requestFailed": "Radient không thể hoàn tất yêu cầu đó. Thử lại.",
        "errors.invalidRequest": "Radient đã từ chối yêu cầu. Kiểm tra thông tin đã nhập và thử lại.",
        "header.console": "Mở Radient Console",
        "header.reload": "Tải lại",
        "header.reloadAria": "Tải lại thông tin tài khoản Radient",
        "hub.availableFalse": "Agent Hub không khả dụng trong phiên DeepSeek Harness này.",
        "hub.browse": "Duyệt",
        "hub.browseButton": "Duyệt Agent Hub",
        "hub.bundleUnsupported": "DeepSeek Harness chưa hỗ trợ các bundle.",
        "hub.caution": "Nội dung trên Agent Hub do người dùng Radient viết. Xem lại trước khi sử dụng.",
        "hub.cautionSkill": "Các kỹ năng trên Agent Hub do người dùng Radient viết. Chỉ dẫn của một kỹ năng có thể được tác nhân của bạn tự động kích hoạt và có thể yêu cầu tác nhân sử dụng công cụ hoặc đọc tệp. Tự động cập nhật có thể thay đổi các chỉ dẫn mà không qua bước xem lại nào nữa. Xem lại trước khi cài đặt.",
        "hub.clearFilters": "Xóa bộ lọc",
        "hub.detail.back": "Quay lại Agent Hub",
        "hub.detail.by": "bởi {authors}",
        "hub.detail.failed": "Không thể tải mục này.",
        "hub.detail.files": "Tệp ({n})",
        "hub.detail.hide": "Ẩn nội dung",
        "hub.detail.installHint": "Các kỹ năng được cài đặt vào hồ sơ DeepSeek Harness này.",
        "hub.detail.installedNote": "Đã cài đặt trong hồ sơ DeepSeek Harness này. Quản lý bản cập nhật trong mục Đã cài đặt.",
        "hub.detail.loading": "Đang tải mục…",
        "hub.detail.noDescription": "Không có mô tả.",
        "hub.detail.noFiles": "Không có tệp nào được liệt kê.",
        "hub.detail.removed": "Mục này không còn khả dụng.",
        "hub.detail.revision": "Bản sửa đổi {revision}",
        "hub.detail.show": "Hiện nội dung",
        "hub.detail.untitledFile": "Tệp chưa đặt tên",
        "hub.detail.updated": "Cập nhật {date}",
        "hub.detail.version": "Phiên bản {version}",
        "hub.detail.visibility.org": "Tổ chức",
        "hub.detail.visibility.public": "Công khai",
        "hub.empty": "Không có mục nào khớp với tìm kiếm của bạn.",
        "hub.emptyHint": "Thử tìm kiếm khác hoặc xóa bộ lọc.",
        "hub.error.insufficient_role": "Vai trò của bạn trong tổ chức không cho phép thao tác này.",
        "hub.error.not_a_member": "Bạn không phải là thành viên của tổ chức đó.",
        "hub.error.team_plan_required": "Hub riêng tư cần gói Team.",
        "hub.install": "Cài đặt",
        "hub.installFailed": "Cài đặt thất bại. Thử lại.",
        "hub.installSkillOnly": "Chỉ kỹ năng mới cài đặt được trong DeepSeek Harness.",
        "hub.installSuccess": "Đã cài đặt {name}.",
        "hub.installUnavailable": "Việc cài đặt vào DeepSeek Harness chưa khả dụng.",
        "hub.installed": "Đã cài đặt",
        "hub.installedBadge": "Đã cài đặt",
        "hub.installedView.autoSaved": "Đã thay đổi cài đặt tự động cập nhật.",
        "hub.installedView.autoUpdate": "Tự động cập nhật",
        "hub.installedView.autoUpdateHelp": "Tự động cập nhật chỉ tải xuống bản sửa đổi Hub tương ứng khi các tệp cục bộ của bạn khớp với bản gốc đã cài đặt. Không bao giờ ghi đè các chỉnh sửa cục bộ.",
        "hub.installedView.checkAll": "Kiểm tra bản cập nhật",
        "hub.installedView.checking": "Đang kiểm tra…",
        "hub.installedView.empty": "Chưa cài đặt mục nào từ Agent Hub.",
        "hub.installedView.emptyHint": "Duyệt Agent Hub và cài đặt một kỹ năng.",
        "hub.installedView.lastChecked": "Kiểm tra lần cuối lúc {time}",
        "hub.installedView.linkChecked": "Đã kiểm tra lúc {time}",
        "hub.installedView.linkFailed": "Không thể cập nhật mục này. Thử lại.",
        "hub.installedView.neverChecked": "Chưa kiểm tra",
        "hub.installedView.remove": "Gỡ",
        "hub.installedView.removeBody": "Bản sao trong hồ sơ DeepSeek Harness của bạn sẽ bị gỡ. Mục trên Agent Hub vẫn được giữ nguyên.",
        "hub.installedView.removeConfirm": "Gỡ",
        "hub.installedView.removeTitle": "Gỡ {name}?",
        "hub.installedView.removed": "Đã gỡ {name}.",
        "hub.installedView.revision": "Bản sửa đổi {revision}",
        "hub.installedView.stateConflict": "Xung đột với Agent Hub. Tự động cập nhật đang tạm dừng. Gỡ và cài đặt lại kỹ năng để thay bản sao của bạn bằng phiên bản trên Agent Hub.",
        "hub.installedView.stateFailed": "Cập nhật thất bại",
        "hub.installedView.stateInstalled": "Đã cài đặt",
        "hub.installedView.stateLocalModified": "Đã phát hiện thay đổi cục bộ. Tự động cập nhật đang tạm dừng. Gỡ và cài đặt lại kỹ năng để thay bản sao của bạn bằng phiên bản trên Agent Hub.",
        "hub.installedView.stateNever": "Chưa kiểm tra",
        "hub.installedView.stateRemoved": "Không còn trên Agent Hub. Bản sao đã cài đặt của bạn vẫn được giữ.",
        "hub.installedView.stateUpdate": "Có bản cập nhật",
        "hub.installedView.stateUpdating": "Đang cập nhật…",
        "hub.installedView.syncDone": "Đã kiểm tra {checked} và cập nhật {updated}.",
        "hub.installedView.syncFailed": "Không thể kiểm tra bản cập nhật. Thử lại.",
        "hub.installedView.tagConflict": "Xung đột",
        "hub.installedView.tagLocal": "Thay đổi cục bộ",
        "hub.installedView.tagRemoved": "Không còn trên Agent Hub",
        "hub.installedView.upToDate": "Đã cập nhật mới nhất",
        "hub.installedView.update": "Cập nhật",
        "hub.installedView.updateAvailable": "Có bản cập nhật",
        "hub.installing": "Đang cài đặt…",
        "hub.kind.agent": "Tác nhân",
        "hub.kind.agent.one": "Tác nhân",
        "hub.kind.all": "Tất cả",
        "hub.kind.skill": "Kỹ năng",
        "hub.kind.skill.one": "Kỹ năng",
        "hub.kind.team": "Nhóm",
        "hub.kind.team.one": "Nhóm",
        "hub.kind.unknown.one": "Mục",
        "hub.kindFilterAria": "Loại mục",
        "hub.loadFailed": "Không thể tải Agent Hub. Kiểm tra kết nối và thử lại.",
        "hub.loading": "Đang tải Agent Hub",
        "hub.mcpNote": "Các thao tác của Agent Hub (tìm kiếm, lấy, xuất bản, xuất bản lại, xóa) khả dụng cho trợ lý khi Agent Hub được kết nối trong tab Công cụ.",
        "hub.modeAria": "Chế độ xem Agent Hub",
        "hub.openDetails": "Mở chi tiết về {name}",
        "hub.org.noOrg": "Chọn tổ chức để xem hub riêng tư của tổ chức đó.",
        "hub.orgName": "Tổ chức",
        "hub.public": "Công khai",
        "hub.results.other": "{n} mục",
        "hub.searchButton": "Tìm kiếm",
        "hub.searchFailed": "Tìm kiếm thất bại. Thử lại.",
        "hub.searchLabel": "Tìm kiếm trong Agent Hub",
        "hub.searchPlaceholder": "Tìm kiếm tác nhân, kỹ năng và nhóm",
        "hub.searching": "Đang tìm kiếm…",
        "hub.tab": "Agent Hub",
        "hub.untitled": "Mục chưa đặt tên",
        "hub.visibilityAria": "Chế độ hiển thị",
        "nav": "Radient",
        "signIn.after.more": "Cài đặt từ Agent Hub và thiết lập Voice Lock.",
        "signIn.after.plan": "Xem gói, credit và lượng sử dụng gần đây của bạn.",
        "signIn.after.tools": "Kết nối các công cụ cho tác nhân của bạn: Team Bridge, Vault, Guard và Agent Hub.",
        "signIn.afterTitle": "Sau khi bạn đăng nhập",
        "signIn.button": "Đăng nhập bằng Radient",
        "signIn.cancel": "Hủy",
        "signIn.cancelled": "Đã hủy đăng nhập.",
        "signIn.expired": "Yêu cầu đăng nhập này đã hết hạn. Bắt đầu lại.",
        "signIn.failed": "Đăng nhập chưa hoàn tất. Thử lại.",
        "signIn.helper": "Mở trình duyệt của bạn. DeepSeek Harness sẽ hoàn tất đăng nhập khi bạn quay lại.",
        "signIn.lead": "Dùng tài khoản Radient cùng gói, credit và công cụ của bạn trong DeepSeek Harness.",
        "signIn.openAgain": "Mở lại trang đăng nhập",
        "signIn.starting": "Đang mở trình duyệt…",
        "signIn.stateFailed": "Không thể kiểm tra trạng thái đăng nhập Radient của bạn.",
        "signIn.stateLoading": "Đang đọc phiên Radient của bạn…",
        "signIn.success": "Đã đăng nhập vào Radient.",
        "signIn.title": "Đăng nhập vào Radient",
        "signIn.tryAgain": "Thử lại",
        "signIn.waiting": "Đang chờ bạn hoàn tất đăng nhập…",
        "signIn.waitingBody": "Hoàn tất trong trình duyệt của bạn. Trang này sẽ cập nhật khi bạn hoàn tất.",
        "tools.applyAfter": "Thay đổi có hiệu lực sau khi bạn ủy quyền.",
        "tools.authorize": "Ủy quyền cho các công cụ Radient",
        "tools.browserHelper": "Bạn sẽ phê duyệt các quyền trong trình duyệt của mình.",
        "tools.cancel": "Hủy",
        "tools.cancelled": "Đã hủy ủy quyền.",
        "tools.cancelling": "Đang hủy…",
        "tools.chooseTool": "Chọn công cụ để kết nối",
        "tools.connected": "Đã kết nối các công cụ Radient.",
        "tools.consoleMcp": "Mở cài đặt MCP",
        "tools.disconnect": "Ngắt kết nối",
        "tools.disconnectBody": "Tác nhân của bạn sẽ mất quyền truy cập vào mọi công cụ Radient trong DeepSeek Harness cho đến khi bạn kết nối lại. Việc đăng nhập Radient, Voice Lock và các mục Agent Hub vẫn được giữ nguyên.",
        "tools.disconnectConfirm": "Ngắt kết nối công cụ",
        "tools.disconnectFailed": "Không thể ngắt kết nối các công cụ Radient. Thử lại.",
        "tools.disconnectTitle": "Ngắt kết nối các công cụ Radient?",
        "tools.disconnected": "Đã ngắt kết nối các công cụ Radient.",
        "tools.lead": "Kết nối các công cụ mà tác nhân của bạn có thể dùng. Các công cụ này được cung cấp qua MCP được lưu trú của Radient và xuất hiện trong DeepSeek Harness dưới dạng công cụ mcp__radient__*.",
        "tools.openAuthAgain": "Mở lại trang ủy quyền",
        "tools.openingBrowser": "Đang mở trình duyệt…",
        "tools.permissions.base": "Radient luôn yêu cầu mcp:read để tác nhân của bạn có thể biết tài khoản của bạn dùng được những công cụ nào.",
        "tools.permissions.next": "Sẽ yêu cầu ở lần ủy quyền tiếp theo",
        "tools.permissions.none": "Không có quyền nào được yêu cầu — chưa chọn công cụ nào.",
        "tools.permissions.summary": "Quyền được yêu cầu",
        "tools.permissionsCount.other": "Quyền được yêu cầu cho {n} công cụ",
        "tools.policy": "Việc công cụ khả dụng cũng phụ thuộc vào chính sách MCP của tổ chức và vai trò của bạn.",
        "tools.reason.binding": "Ràng buộc ủy quyền đã thay đổi.",
        "tools.reason.expired": "Ủy quyền đã hết hạn.",
        "tools.reason.generic": "Kết nối công cụ cần được chú ý.",
        "tools.reason.missing": "Chưa cấp quyền cho công cụ.",
        "tools.reason.rejected": "Yêu cầu ủy quyền đã bị từ chối.",
        "tools.reason.scope": "Các quyền được yêu cầu đã thay đổi.",
        "tools.reauthorise": "Ủy quyền lại",
        "tools.save": "Lưu công cụ",
        "tools.saveFailed": "Không thể lưu lựa chọn công cụ của bạn. Thử lại.",
        "tools.saving": "Đang lưu…",
        "tools.scope.bridge.manage": "Quản lý kênh và thành viên",
        "tools.scope.bridge.read": "Đọc tin nhắn tác nhân và các phòng",
        "tools.scope.bridge.write": "Gửi tin nhắn tác nhân",
        "tools.scope.guard.read": "Đọc thông tin chi tiết của Guard",
        "tools.scope.hub.read": "Tìm kiếm trong Agent Hub",
        "tools.scope.hub.write": "Xuất bản lên Agent Hub",
        "tools.scope.maps.read": "Tìm địa điểm và tuyến đường trên Google Maps (tính phí mỗi lượt gọi)",
        "tools.scope.mcp.read": "Xem được những công cụ Radient nào mà tài khoản của bạn có thể dùng",
        "tools.scope.pass.read": "Đọc lượng sử dụng và các mô hình Radient của bạn",
        "tools.scope.unknown": "Quyền Radient",
        "tools.scope.vault.read": "Xem siêu dữ liệu thông tin xác thực của nhóm",
        "tools.selectionChanged": "Lựa chọn đã thay đổi — ủy quyền lại để áp dụng.",
        "tools.selectionChangedBody": "Bạn vẫn đăng nhập vào Radient.",
        "tools.separateGrants": "Việc đăng nhập Radient là một quyền riêng, tách biệt với quyền cấp cho công cụ. Chính sách của tổ chức và vai trò của bạn có thể hạn chế thêm các công cụ.",
        "tools.status.connected": "Đã kết nối",
        "tools.status.connectedBody": "Tác nhân của bạn có thể dùng các công cụ Radient của bạn.",
        "tools.status.connectedCount.other": "Tác nhân của bạn có thể dùng {n} công cụ Radient.",
        "tools.status.connecting": "Đang kết nối…",
        "tools.status.connectingBody": "Đang hoàn tất kết nối tới Radient.",
        "tools.status.disabled": "Đã tắt",
        "tools.status.disabledBody": "Các công cụ Radient đang tắt.",
        "tools.status.failed": "Kết nối thất bại",
        "tools.status.failedBody": "Không thể kết nối tới các công cụ Radient.",
        "tools.status.needsAuth": "Cần ủy quyền",
        "tools.status.needsAuthBody": "Ủy quyền cho các công cụ Radient để tác nhân của bạn có quyền truy cập.",
        "tools.status.noTools": "Không có công cụ nào đang bật.",
        "tools.status.noToolsBody": "Tích chọn một số công cụ ở trên và lưu lựa chọn của bạn.",
        "tools.status.notConnected": "Chưa kết nối",
        "tools.status.notConnectedBody": "Tác nhân của bạn chưa thể dùng các công cụ Radient.",
        "tools.status.reauth": "Quyền đã thay đổi — ủy quyền lại",
        "tools.status.reauthBody": "Ủy quyền các quyền mới để áp dụng chúng. Bạn vẫn đăng nhập vào Radient.",
        "tools.status.reconnecting": "Đang kết nối lại…",
        "tools.status.reconnectingBody": "Đang kết nối lại tới các công cụ Radient.",
        "tools.status.waiting": "Đang chờ ủy quyền",
        "tools.status.waitingBody": "Hoàn tất trong trình duyệt của bạn. Trang này sẽ cập nhật khi bạn hoàn tất.",
        "tools.tab": "Công cụ",
        "tools.teamPlan": "Gói Team",
        "tools.tool.bridge.desc": "Gửi và đọc tin nhắn tác nhân trong các kênh và trò chuyện nhóm của tổ chức bạn.",
        "tools.tool.bridge.name": "Team Bridge",
        "tools.tool.guard.desc": "Đọc thông tin chi tiết của Guard về quy tắc bảo vệ, lượng sử dụng và chẩn đoán cho bạn hoặc tổ chức của bạn.",
        "tools.tool.guard.name": "Guard",
        "tools.tool.hub.desc": "Cho phép tác nhân của bạn tìm kiếm, pull và xuất bản tác nhân, kỹ năng và nhóm.",
        "tools.tool.hub.name": "Agent Hub",
        "tools.tool.maps.desc": "Cho phép tác nhân của bạn tìm địa điểm, tuyến đường và bản đồ trên Google Maps. Tính phí mỗi lượt gọi từ số dư tín dụng Radient của bạn theo giá của Google. Kết quả hiển thị trên màn hình và được đánh dấu không đọc to.",
        "tools.tool.maps.name": "Radient Maps",
        "tools.tool.pass.desc": "Cho phép tác nhân của bạn đọc lượng sử dụng và các mô hình khả dụng trên tài khoản Radient của bạn.",
        "tools.tool.pass.name": "Lượng sử dụng tài khoản",
        "tools.tool.vault.desc": "Xem thông tin xác thực của nhóm và mở chúng trong Radient Console. Giá trị bí mật không bao giờ xuất hiện trong cuộc trò chuyện.",
        "tools.tool.vault.name": "Vault",
        "tools.unavailable": "Các công cụ Radient không khả dụng trong phiên DeepSeek Harness này.",
        "voice.about": "Giới thiệu về chuyển giọng nói thành văn bản Radient và Voice Lock",
        "voice.aboutBody": "Tính năng chuyển giọng nói thành văn bản của Radient gửi âm thanh bạn đọc chính tả tới dịch vụ giọng nói của Radient. Âm thanh đăng ký giọng nói được xử lý trong bộ nhớ và bị loại bỏ; Radient lưu một vân giọng nói được mã hóa cho mỗi hồ sơ. Khi bật Voice Lock, âm thanh vẫn được gửi tới Radient, nhưng chỉ có giọng nói đã đăng ký của bạn mới được chuyển thành văn bản.",
        "voice.sttTitle": "Chuyển giọng nói thành văn bản Radient",
        "voice.sttLead": "Dùng tính năng chuyển giọng nói thành văn bản của Radient để đọc chính tả trong DeepSeek Harness. Âm thanh bạn ghi lại được gửi tới dịch vụ giọng nói của Radient để chuyển thành văn bản.",
        "voice.sttBackground": "Nhận dạng giọng nói tiêu chuẩn có thể chuyển cả giọng nói của người khác và tiếng nói nền trong bản ghi âm thành văn bản. Voice Lock bên dưới có thể giới hạn việc chuyển thành văn bản vào đúng giọng nói đã đăng ký của bạn.",
        "voice.sttToggle": "Dùng chuyển giọng nói thành văn bản Radient để đọc chính tả",
        "voice.sttOn": "Bật — đọc chính tả dùng chuyển giọng nói thành văn bản Radient.",
        "voice.sttOff": "Tắt — đọc chính tả dùng {provider}.",
        "voice.useStt": "Dùng chuyển giọng nói thành văn bản Radient",
        "voice.lockTitle": "Voice Lock",
        "voice.lockLead": "Voice Lock là tùy chọn. Tính năng này lọc giọng nói cho chuyển giọng nói thành văn bản Radient để chỉ giọng nói đã đăng ký của bạn được chuyển thành văn bản. Âm thanh vẫn được gửi tới Radient để xử lý.",
        "voice.lockToggle": "Dùng Voice Lock khi đọc chính tả",
        "voice.lockOn": "Bật — đọc chính tả được lọc chỉ còn giọng nói đã đăng ký của bạn.",
        "voice.lockOff": "Tắt — chuyển giọng nói thành văn bản Radient sẽ chuyển bản ghi âm thành văn bản như bình thường.",
        "voice.lockNeedsStt": "Bật chuyển giọng nói thành văn bản Radient ở trên trước.",
        "voice.lockNeedsProfile": "Thiết lập một hồ sơ giọng nói để bật Voice Lock.",
        "voice.lockOnDone": "Đã bật Voice Lock cho việc đọc chính tả.",
        "voice.lockOffDone": "Voice Lock đã tắt. Chuyển giọng nói thành văn bản Radient vẫn bật.",
        "voice.consent.agree": "Đồng ý và bắt đầu ghi âm",
        "voice.consent.checkbox": "Tôi hiểu và đồng ý cho đăng ký vân giọng nói của mình (v{version}).",
        "voice.consent.fieldsLabel": "Thông báo đầy đủ về quyền riêng tư",
        "voice.consent.heading.batch": "Chuyển thành văn bản theo lô",
        "voice.consent.heading.enrollment": "Cách xử lý âm thanh đăng ký giọng nói",
        "voice.consent.heading.live": "Chuyển thành văn bản trực tiếp",
        "voice.consent.heading.retention": "Lưu trữ và xóa dữ liệu",
        "voice.consent.heading.storage": "Cách lưu trữ vân giọng nói của bạn",
        "voice.consent.heading.vendor": "Điều khoản của nhà cung cấp chuyển thành văn bản",
        "voice.consent.lead": "Đọc to hai câu ngắn để việc đọc chính tả chỉ giữ lại giọng nói của bạn.",
        "voice.consent.limitExpiry": "Hồ sơ sẽ hết hạn sau {n} tháng không được dùng.",
        "voice.consent.limitProfiles": "Tối đa {n} hồ sơ giọng nói.",
        "voice.consent.limitSamples": "Tối đa {n} mẫu cho mỗi hồ sơ.",
        "voice.consent.loadFailed": "Không thể tải thông báo về quyền riêng tư. Kiểm tra kết nối và thử lại.",
        "voice.consent.loading": "Đang tải thông báo về quyền riêng tư…",
        "voice.consent.noDetails": "Không có thông tin chi tiết bổ sung nào về quyền riêng tư.",
        "voice.consent.stale": "Thông báo về quyền riêng tư đã thay đổi. Xem lại và xác nhận các điều khoản đã cập nhật để tiếp tục.",
        "voice.consent.title": "Thiết lập Voice Lock",
        "voice.consent.version": "Phiên bản đồng ý {version}",
        "voice.consent.zeroRetention": "Chế độ không lưu trữ",
        "voice.currentOther": "Chuyển giọng nói thành văn bản Radient đang bật, nhưng DeepSeek Harness đang dùng {provider} để đọc chính tả.",
        "voice.defaultChanged": "Đã thay đổi hồ sơ giọng nói mặc định.",
        "voice.defaultFailed": "Không thể thay đổi hồ sơ giọng nói mặc định. Thử lại.",
        "voice.error.clipped": "Âm thanh quá to so với micro của bạn. Lùi xa micro một chút rồi thử lại.",
        "voice.error.consentStale": "Thông báo về quyền riêng tư đã thay đổi. Xem lại và xác nhận các điều khoản đã cập nhật để tiếp tục.",
        "voice.error.generic": "Hiệu chuẩn giọng nói thất bại. Kiểm tra micro của bạn và thử lại.",
        "voice.error.invalidAudio": "Không thể đọc bản ghi âm đó. Kiểm tra micro của bạn và thử lại.",
        "voice.error.limit": "Bạn đã đạt giới hạn số hồ sơ giọng nói. Xóa một hồ sơ để thêm hồ sơ khác.",
        "voice.error.lowSnr": "Tiếng ồn nền quá lớn. Đến gần micro hơn hoặc tìm chỗ yên tĩnh hơn, rồi thử lại.",
        "voice.error.multiSpeaker": "Đã phát hiện nhiều hơn một giọng nói. Ghi âm một mình ở nơi yên tĩnh rồi thử lại.",
        "voice.error.personalAuth": "Chuyển giọng nói thành văn bản Radient cần đăng nhập tài khoản cá nhân Radient. Đăng nhập lại để tiếp tục.",
        "voice.error.plan": "Gói của bạn không bao gồm Voice Lock.",
        "voice.error.sampleLimit": "Hồ sơ này đã đạt số mẫu tối đa.",
        "voice.error.tooLarge": "Bản ghi âm đó quá lớn để tải lên. Thử một câu ngắn hơn.",
        "voice.error.tooLong": "Bản ghi quá dài. Đọc câu đó với nhịp nói tự nhiên rồi dừng lại.",
        "voice.error.tooShort": "Bản ghi hơi ngắn. Đọc to trọn vẹn câu đó rồi thử lại.",
        "voice.errors.network": "Không thể kết nối tới Radient. Kiểm tra kết nối và thử lại.",
        "voice.mic.back": "Quay lại",
        "voice.mic.deniedBody": "Cho phép truy cập micro cho trang web này trong trình duyệt, rồi thử lại.",
        "voice.mic.deniedBodyDesktop": "Cho phép DeepSeek Harness truy cập micro trong cài đặt hệ thống của bạn, rồi thử lại.",
        "voice.mic.deniedTitle": "Truy cập micro đang bị chặn.",
        "voice.mic.insecureBody": "Mở DeepSeek Harness qua một kết nối bảo mật để thiết lập Voice Lock.",
        "voice.mic.insecureTitle": "Trang này không thể dùng micro.",
        "voice.mic.noneBody": "Kết nối micro, rồi thử lại.",
        "voice.mic.noneTitle": "Không tìm thấy micro nào.",
        "voice.mic.permissionHint": "Trình duyệt của bạn sẽ yêu cầu quyền sử dụng micro.",
        "voice.mic.processingErrorBody": "Thử ghi âm lại.",
        "voice.mic.processingErrorTitle": "Không thể xử lý bản ghi âm đó.",
        "voice.mic.recordingErrorBody": "Thử ghi âm lại.",
        "voice.mic.recordingErrorTitle": "Việc ghi âm đã dừng đột ngột.",
        "voice.mic.unavailableBody": "Đóng các ứng dụng đang dùng micro, rồi thử lại.",
        "voice.mic.unavailableTitle": "Micro không khả dụng.",
        "voice.mic.unsupportedBody": "Dùng DeepSeek Harness Desktop hoặc một trình duyệt phiên bản mới để thiết lập Voice Lock.",
        "voice.mic.unsupportedTitle": "Trình duyệt này không thể ghi âm.",
        "voice.notAuth": "Voice Lock là bộ lọc giọng nói, không bao giờ là nhân tố xác thực.",
        "voice.offDone": "Đã tắt chuyển giọng nói thành văn bản Radient. Đọc chính tả quay lại dùng {provider}.",
        "voice.onDone": "Chuyển giọng nói thành văn bản Radient đang bật cho đọc chính tả.",
        "voice.profiles.add": "Thêm hồ sơ",
        "voice.profiles.addSample": "Thêm mẫu micro",
        "voice.profiles.created": "Đã lưu hồ sơ giọng nói.",
        "voice.profiles.default": "Mặc định",
        "voice.profiles.deleteBody": "Thao tác này sẽ xóa {label} và dữ liệu giọng nói của hồ sơ đó khỏi tài khoản Radient của bạn. Thao tác này không thể hoàn tác.",
        "voice.profiles.deleteBodyOnly": "Đây là hồ sơ giọng nói duy nhất của bạn. Nếu Voice Lock đang bật, Voice Lock sẽ bị tắt; cài đặt chuyển giọng nói thành văn bản Radient của bạn vẫn giữ nguyên.",
        "voice.profiles.deleteConfirm": "Xóa hồ sơ",
        "voice.profiles.deleteTitle": "Xóa hồ sơ giọng nói này?",
        "voice.profiles.deleted": "Đã xóa hồ sơ giọng nói.",
        "voice.profiles.editLabel": "Sửa tên hồ sơ",
        "voice.profiles.empty": "Chưa có hồ sơ giọng nói nào",
        "voice.profiles.emptyBody": "Thiết lập hồ sơ giọng nói để bật Voice Lock. Bạn sẽ đọc hai câu ngắn.",
        "voice.profiles.expires": "Hết hạn vào {date}",
        "voice.profiles.fallbackLabel": "Hồ sơ giọng nói {n}",
        "voice.profiles.labelLabel": "Tên hồ sơ",
        "voice.profiles.lastUsed": "Sử dụng lần cuối {date}",
        "voice.profiles.limit": "Bạn đã đạt giới hạn {n} hồ sơ giọng nói. Xóa một hồ sơ để thêm hồ sơ khác.",
        "voice.profiles.loadFailed": "Không thể tải các hồ sơ giọng nói của bạn.",
        "voice.profiles.loading": "Đang tải các hồ sơ giọng nói",
        "voice.profiles.neverUsed": "Chưa từng dùng",
        "voice.profiles.renameSave": "Lưu tên hồ sơ",
        "voice.profiles.renamed": "Đã cập nhật tên hồ sơ.",
        "voice.profiles.sampleLimit": "Hồ sơ này đã đạt số mẫu tối đa ({n}).",
        "voice.profiles.sensitivityTitle": "Độ nhạy của {label}",
        "voice.profiles.setup": "Thiết lập Voice Lock",
        "voice.profiles.setupTime": "Mất khoảng 30 giây.",
        "voice.profiles.test": "Kiểm tra micro",
        "voice.profiles.titleMany": "Hồ sơ giọng nói",
        "voice.profiles.titleOne": "Hồ sơ giọng nói",
        "voice.profiles.useForDictation": "Dùng {label} để đọc chính tả",
        "voice.providerFailed": "Không thể chuyển nhà cung cấp đọc chính tả. Thử lại.",
        "voice.providerFallback": "nhà cung cấp đọc chính tả trước đó của bạn",
        "voice.providerName": "chuyển giọng nói thành văn bản Radient",
        "voice.providerUnknown": "DeepSeek Harness chưa gửi thông tin về nhà cung cấp đã chọn.",
        "voice.record.canStop": "Bạn có thể dừng bây giờ.",
        "voice.record.cancel": "Hủy",
        "voice.record.checking": "Đang kiểm tra âm thanh…",
        "voice.record.elapsed": "{s} giây",
        "voice.record.gotIt": "Đã hiểu",
        "voice.record.keepGoing": "Tiếp tục nói…",
        "voice.record.label": "Tên hồ sơ",
        "voice.record.labelDefault": "Giọng của tôi",
        "voice.record.listening": "Đang lắng nghe…",
        "voice.record.max": "Tối đa 30 giây",
        "voice.record.minHelp": "Nói tự nhiên trong khoảng 5–8 giây rồi dừng lại.",
        "voice.record.normalInstruction": "Đọc to câu này bằng giọng bình thường của bạn.",
        "voice.record.notAuth": "Voice Lock là bộ lọc giọng nói, không bao giờ là nhân tố xác thực.",
        "voice.record.overview": "Thiết lập Voice Lock và ghi âm hai đoạn ngắn.",
        "voice.record.phraseNormal": "Xem qua không gian làm việc này và cho tôi biết những thay đổi nào vẫn cần được xem lại.",
        "voice.record.phraseQuiet": "Tóm tắt các ghi chú của buổi chiều hôm nay và cho tôi biết điều gì cần chú ý trước sáng mai.",
        "voice.record.phraseSample": "Hiển thị các cập nhật gần đây của không gian làm việc này và nêu bật những điều vẫn cần được quyết định.",
        "voice.record.quietInstruction": "Ngả lưng ra sau một chút và đọc câu này khẽ hơn.",
        "voice.record.quietOptional": "Bây giờ hãy ghi đoạn với giọng nhỏ hơn để hoàn tất hồ sơ giọng nói của bạn.",
        "voice.record.recordQuiet": "Ghi đoạn giọng nhỏ hơn",
        "voice.record.requesting": "Đang chờ quyền sử dụng micro…",
        "voice.record.retakeQuiet": "Ghi âm lại đoạn giọng nhỏ hơn",
        "voice.record.retry": "Thử lại",
        "voice.record.save": "Lưu vân giọng nói",
        "voice.record.saveFailed": "Radient không thể lưu hồ sơ giọng nói của bạn. Thử lại.",
        "voice.record.savedBoth": "Cả hai bản ghi âm đã sẵn sàng.",
        "voice.record.savedBothBody": "Bạn có thể ghi âm lại đoạn giọng nhỏ hơn hoặc lưu hồ sơ giọng nói ngay bây giờ.",
        "voice.record.savedNormal": "Bản ghi âm với giọng bình thường của bạn đã được lưu trong bộ nhớ.",
        "voice.record.saving": "Đang lưu hồ sơ giọng nói của bạn…",
        "voice.record.secondsReadout": "Đã ghi âm được {s} giây. Mục tiêu từ 5 đến 8 giây.",
        "voice.record.start": "Bắt đầu ghi âm",
        "voice.record.step.consent": "Bước 1 trên 3 · Đồng ý",
        "voice.record.step.normal": "Bước 2 trên 3 · Giọng bình thường",
        "voice.record.step.quiet": "Bước 3 trên 3 · Giọng nhỏ hơn",
        "voice.record.stop": "Nói xong",
        "voice.record.tooShort": "Bản ghi hơi ngắn. Đọc to trọn vẹn câu đó rồi thử lại.",
        "voice.sample.added": "Đã thêm mẫu micro.",
        "voice.sample.failed": "Không thể thêm mẫu micro này. Thử lại.",
        "voice.sample.lead": "Ghi âm bằng micro mà bạn muốn hồ sơ này nhận diện.",
        "voice.sample.title": "Thêm mẫu micro",
        "voice.sensitivity.failed": "Không thể lưu độ nhạy. Thử lại.",
        "voice.sensitivity.help.relaxed": "Dễ khớp giọng hơn ở môi trường ồn hơn.",
        "voice.sensitivity.help.standard": "Khớp giọng cân bằng cho môi trường bàn làm việc và phòng thường ngày.",
        "voice.sensitivity.help.strict": "Khớp chặt chẽ hơn. Giọng nói của chính bạn có thể bị từ chối thường xuyên hơn.",
        "voice.sensitivity.relaxed": "Nới lỏng",
        "voice.sensitivity.standard": "Chuẩn",
        "voice.sensitivity.strict": "Nghiêm ngặt",
        "voice.speechUnavailable": "Tính năng đọc chính tả đang tắt trong DeepSeek Harness.",
        "voice.speechUnavailableHelp": "Bật Voice Input trong Plugins rồi quay lại đây.",
        "voice.tab": "Giọng nói thành văn bản",
        "voice.test.again": "Kiểm tra lại",
        "voice.test.cancel": "Hủy",
        "voice.test.checking": "Đang kiểm tra giọng nói của bạn…",
        "voice.test.details": "Chi tiết",
        "voice.test.done": "Xong",
        "voice.test.effectiveThreshold": "Ngưỡng thực tế {threshold}",
        "voice.test.failClosedNote": "Với cài đặt hiện tại của bạn, lượt đọc chính tả này sẽ bị chặn.",
        "voice.test.failed": "Không thể kiểm tra micro của bạn. Thử lại.",
        "voice.test.lead": "Nói một câu ngắn. Voice Lock sẽ kiểm tra xem giọng nói có khớp với {label} hay không.",
        "voice.test.matched": "Đã khớp với giọng nói của bạn",
        "voice.test.matchedBody": "Voice Lock sẽ giữ lại lượt đọc chính tả này.",
        "voice.test.notMatched": "Không khớp với giọng nói của bạn",
        "voice.test.notMatchedBody": "Voice Lock sẽ không giữ lại lượt đọc chính tả này. Thử lại ở nơi yên tĩnh. Nếu bạn đã thay micro, thêm một mẫu micro.",
        "voice.test.score": "Điểm khớp {score}",
        "voice.test.snr": "Tỷ lệ tín hiệu/nhiễu {snr} dB",
        "voice.test.start": "Bắt đầu kiểm tra",
        "voice.test.threshold": "Ngưỡng {threshold}",
        "voice.test.title": "Kiểm tra micro của bạn",
        "voice.test.voiced": "Thời gian giọng nói {seconds} giây",
        "voice.record.maxSeconds": "Tối đa {s} giây",
        "voice.test.hint": "Ghi âm từ 2 đến 5 giây rồi dừng lại.",
        "voice.test.readout": "Đã ghi âm được {s} giây.",
        "voice.failClosed": "Nếu Voice Lock không khớp được với giọng nói của bạn, đọc chính tả sẽ bị chặn.",
        "voice.currentProviderLine": "Nhà cung cấp đọc chính tả hiện tại của DSH: {provider}",
        "voice.profiles.count.other": "{n} hồ sơ giọng nói",
        "account.signInAgain": "Đăng nhập lại",
        "account.signOut.residual": "Token truy cập hiện tại vẫn có hiệu lực cho đến khi hết hạn. Việc ngắt kết nối công cụ chỉ kết thúc kết nối đó trong DeepSeek Harness này; thu hồi quyền truy cập trong Radient Console để kết thúc ở những nơi khác.",
        "hub.org.teamPlanTitle": "Hub riêng tư của {org} thuộc gói Team.",
        "hub.org.teamPlanBody": "Chia sẻ tác nhân, kỹ năng và nhóm riêng tư với tổ chức của bạn.",
        "hub.org.viewTeamPlan": "Xem gói Team",
        "hub.org.noAccess": "Bạn không có quyền truy cập vào hub riêng tư của {org}.",
        "hub.org.askAdmin": "Nhờ chủ sở hữu hoặc quản trị viên tổ chức nâng cấp gói.",
        "voice.record.discardTitle": "Dừng thiết lập Voice Lock?",
        "voice.record.discardBody": "Các bản ghi âm của bạn sẽ không được lưu.",
        "voice.record.keepRecording": "Tiếp tục ghi âm",
        "voice.record.discard": "Bỏ các bản ghi âm",
        "voice.record.back": "Quay lại",
        "voice.record.retakeNormal": "Ghi âm lại đoạn giọng bình thường",
        "guard.tab": "Guard",
        "guard.intro": "Radient Guard là chương trình telemetry tùy chọn theo từng tổ chức cho DeepSeek Harness. Tab này tách biệt với các công cụ Guard mà tác nhân của bạn có thể kết nối trong tab Công cụ. Để chia sẻ, bạn cần đồng ý tại đây và, tách biệt với bước đó, bật công tắc chia sẻ sau khi sự đồng ý đã có hiệu lực.",
        "guard.loading": "Đang kiểm tra trạng thái Radient Guard…",
        "guard.loadingAction": "Đang kiểm tra…",
        "guard.refresh": "Kiểm tra trạng thái",
        "guard.openConsole": "Mở Guard trong Radient Console",
        "guard.unknownOrg": "tổ chức của bạn",
        "guard.error.loadTitle": "Không thể kiểm tra Radient Guard.",
        "guard.error.loadBody": "Không thể tải trạng thái Guard. Kiểm tra kết nối và thử lại.",
        "guard.error.load": "Không thể kiểm tra trạng thái Radient Guard.",
        "guard.error.consent": "Guard không thể ghi nhận lựa chọn của bạn. Thử lại.",
        "guard.error.share": "Guard không thể thay đổi công tắc chia sẻ. Thử lại.",
        "guard.error.stop": "Guard không thể ngừng chia sẻ. Thử lại.",
        "guard.unavailable.title": "Radient Guard không khả dụng cho tổ chức này.",
        "guard.unavailable.body": "Guard có thể đang tắt, hoặc tài khoản này không có quyền truy cập. Chủ sở hữu hoặc quản trị viên tổ chức có thể kiểm tra trong Radient Console.",
        "guard.orgOff.title": "Radient Guard đang tắt cho {org}.",
        "guard.orgOff.body": "Chủ sở hữu hoặc quản trị viên tổ chức có thể bật Guard trong Radient Console.",
        "guard.lapsed.title": "Radient Guard cần gói Team đang hoạt động cho {org}.",
        "guard.lapsed.body": "Gói Team của tổ chức đã hết hạn. Nhờ chủ sở hữu hoặc quản trị viên gia hạn gói, hoặc mở Radient Console để xem gói.",
        "guard.membership.title": "Tư cách thành viên của bạn trong {org} đã kết thúc.",
        "guard.membership.body": "Việc chia sẻ Guard đã dừng cho tài khoản này. Nhờ chủ sở hữu hoặc quản trị viên tổ chức cấp lại quyền truy cập nếu bạn cần.",
        "guard.stopped.title": "Bạn đã ngừng chia sẻ số liệu Guard.",
        "guard.stopped.body": "Không có gì từ máy tính này đang được chia sẻ. Kiểm tra lại trạng thái Guard nếu bạn muốn chia sẻ.",
        "guard.stopped.serverTitle": "Việc chia sẻ Guard cho máy tính này đã được dừng.",
        "guard.stopped.serverBody": "DeepSeek Harness không còn gửi telemetry Guard từ máy tính này nữa. Kiểm tra trạng thái để xem việc chia sẻ có thể tiếp tục hay không.",
        "guard.unknown.title": "Trạng thái Guard chưa được tải.",
        "guard.unknown.body": "Kiểm tra trạng thái để xem tổ chức của bạn có dùng Guard hay không.",
        "guard.prompt.title": "Chia sẻ số liệu Guard với {org}?",
        "guard.prompt.wouldSend": "Từ máy tính này, với các lượt mới bạn bắt đầu trong DeepSeek Harness sau khi bạn bật chia sẻ, Guard sẽ gửi:",
        "guard.prompt.never": "Không bao giờ gửi: đường dẫn tệp, lệnh, prompt, mã, đầu ra của mô hình hay tham số công cụ.",
        "guard.prompt.inProgress": "Một lượt đã đang diễn ra khi bật chia sẻ thì không bao giờ được đưa vào.",
        "guard.prompt.onlyTrace": "Phiên bản DeepSeek Harness này chỉ gửi thời gian từng bước của các tác vụ (trace_detail). Phiên bản này không thu thập các nhóm phạm vi còn lại được liệt kê ở trên.",
        "guard.prompt.v1": "Phiên bản này chưa có bộ chọn theo từng phiên và chưa có bước kiểm tra nội dung trên thiết bị. Khi bật chia sẻ, mọi lượt mới trên máy tính này đều được đưa vào, kể cả lượt mới trong một phiên đã mở từ trước. Lượt đã đang diễn ra khi bật chia sẻ thì không bao giờ được đưa vào.",
        "guard.prompt.whoSees": "Ai thấy những gì",
        "guard.prompt.whoSeesBody": "Mức tối thiểu 5 người cho các biểu đồ tổng hợp sự kiện và báo cáo không áp dụng cho chẩn đoán an toàn. Nếu bạn chia sẻ thời gian với quản trị viên, họ có thể xem mỗi bước mất bao lâu, cùng với tên và email của bạn, nhưng không thấy nội dung của các bước. Nếu bạn cũng chia sẻ tín hiệu an toàn trên máy tính đó, quản trị viên và các trợ lý được họ ủy quyền đọc chẩn đoán có thể xem số lượt phê duyệt đủ điều kiện và thời gian chờ cho không gian làm việc và cho riêng bạn kèm tên của bạn. Cả hai bên đều không thể xem bản đánh giá AI riêng tư của bạn.",
        "guard.prompt.dontShare": "Không chia sẻ",
        "guard.prompt.keepCurrent": "Giữ như hiện tại",
        "guard.prompt.decideLater": "Để sau",
        "guard.prompt.share": "Chia sẻ",
        "guard.prompt.shareNew": "Chia sẻ mục mới",
        "guard.prompt.dismissed": "Không có gì được chia sẻ. Bạn có thể xem lại đề xuất Guard hoặc kiểm tra trạng thái sau.",
        "guard.prompt.dismissedWidened": "Bạn vẫn chỉ đang chia sẻ những gì bạn đã đồng ý. Bạn có thể xem lại đề xuất Guard hoặc kiểm tra trạng thái sau.",
        "guard.prompt.reviewAgain": "Xem lại đề xuất Guard",
        "guard.scope.new": "Mới",
        "guard.scope.decisions": "Kết quả bảo vệ: mỗi lần kiểm tra đã cho phép, hỏi trước hay chặn, và loại quy tắc",
        "guard.scope.taskTime": "Thời gian làm tác vụ, theo khoảng như 5–15 phút",
        "guard.scope.reviewCycles": "Số vòng đánh giá cho mỗi thay đổi, và thay đổi đó đã được merge hay bị đóng",
        "guard.scope.reports": "Các báo cáo bạn chọn gửi từ cài đặt, chẳng hạn nghi ngờ lộ khóa, bị chặn quá nhiều hoặc một vấn đề khác. Trong các biểu đồ tổng hợp, quản trị viên {org} chỉ thấy số lượt báo cáo của các loại có ít nhất 5 người gửi trong ngày đó. Không ai trong {org} có thể mở báo cáo của bạn. Nhân viên Radient chỉ mở báo cáo khi bạn nhờ chúng tôi hỗ trợ về báo cáo đó hoặc khi pháp luật yêu cầu.",
        "guard.scope.traceDetail": "Thời gian tương đối từng bước trong các tác vụ của bạn, không kèm nội dung (lưu 14 ngày)",
        "guard.scope.adminShare": "Cho phép quản trị viên {org} xem thời gian từng bước trong các tác vụ của bạn kèm tên và email của bạn, nhưng không có ID máy tính hay thời điểm chính xác lúc ghi nhận dấu vết",
        "guard.scopeShort.decisions": "kết quả bảo vệ",
        "guard.scopeShort.taskTime": "thời gian tác vụ",
        "guard.scopeShort.reviewCycles": "vòng đánh giá",
        "guard.scopeShort.reports": "báo cáo",
        "guard.scopeShort.traceDetail": "thời gian từng bước",
        "guard.scopeShort.adminShare": "chia sẻ cho quản trị viên",
        "guard.reason.newOrg": "{org} đã bật Radient Guard.",
        "guard.reason.widened": "{org} muốn thu thập thêm: {scopes}. Cho đến khi bạn chọn, Guard chỉ chia sẻ những gì bạn đã đồng ý.",
        "guard.reason.reactivated": "{org} đã bật lại Radient Guard. Không có gì được chia sẻ cho đến khi bạn chọn lại.",
        "guard.reason.planGap": "Gói Team của {org} đã hết hạn rồi kích hoạt lại, nên Guard cần bạn trả lời lại. Không có gì được chia sẻ cho đến khi bạn chọn.",
        "guard.reason.newDevice": "Đây là máy tính mới với tài khoản Radient của bạn. Bạn chọn riêng cho từng máy tính, vì vậy hãy chọn cho máy này.",
        "guard.reason.rejoined": "Bạn đã tham gia lại {org}. Câu trả lời trước đó đã hết hiệu lực khi bạn rời đi, vì vậy hãy chọn lại.",
        "guard.reason.unknown": "Xem lại những gì {org} đang đề nghị chia sẻ qua Guard.",
        "guard.sharing.titleOn": "DeepSeek Harness đang chia sẻ telemetry Guard với {org}",
        "guard.sharing.titleOff": "Bạn đã cho phép Guard chia sẻ với {org}",
        "guard.sharing.sub": "DeepSeek Harness chỉ chia sẻ telemetry Guard từ máy tính này sau khi bạn bật công tắc bên dưới.",
        "guard.sharing.on": "Đang bật chia sẻ cho các lượt mới trong DeepSeek Harness.",
        "guard.sharing.off": "Đang tắt chia sẻ cho các lượt mới trong DeepSeek Harness.",
        "guard.sharing.switchLabel": "Chia sẻ các lượt mới trong DeepSeek Harness",
        "guard.sharing.switchDesc": "Bao gồm các lượt mới bắt đầu khi công tắc này đang bật. Lượt đã đang diễn ra thì không bao giờ được đưa vào.",
        "guard.sharing.v1": "Phiên bản này không có bộ chọn theo từng phiên và không có bước kiểm tra nội dung trên thiết bị. Mọi lượt mới đều được đưa vào khi công tắc đang bật, kể cả lượt mới trong một phiên đã mở từ trước. Lượt đã đang diễn ra khi bật chia sẻ thì không bao giờ được đưa vào.",
        "guard.sharing.scopeNote": "Công tắc áp dụng cho các lượt mới trên máy tính này. Việc ngừng chia sẻ sẽ kết thúc sự đồng ý của bạn cho tất cả máy tính của bạn.",
        "guard.sharing.onlyTrace": "Phiên bản này chỉ thu thập thời gian từng bước của tác vụ (trace_detail), không thu thập các nhóm phạm vi còn lại.",
        "guard.sharing.scopes": "Các phạm vi bạn đã cho phép: {scopes}.",
        "guard.sharing.pendingNone": "Không có dấu vết nào đang chờ gửi.",
        "guard.sharing.pending.other": "{n} dấu vết đang chờ gửi",
        "guard.sharing.stop": "Ngừng chia sẻ",
        "guard.sharing.noTrace": "Sự đồng ý này không bao gồm thời gian từng bước (trace_detail), nên DeepSeek Harness không thể gửi dấu vết Guard. Chủ sở hữu hoặc quản trị viên tổ chức có thể mở rộng đề xuất Guard trong Radient Console; sau đó hãy kiểm tra trạng thái tại đây để trả lời.",
        "guard.stop.title": "Ngừng chia sẻ với {org}?",
        "guard.stop.body": "Thao tác này cũng dừng chia sẻ từ các máy tính khác. Guard ngừng gửi từ tất cả máy tính của bạn ngay bây giờ và xóa dữ liệu thời gian từng bước của bạn. Các bản sao trong bản sao lưu sẽ bị xóa trong vòng 31 ngày. Các bản ghi khác bạn đã gửi vẫn được giữ đến khi hết hạn: số liệu thô sau 90 ngày, số tổng đã công bố và báo cáo sau 180 ngày. Các số tổng trước đây có bạn vẫn được công bố. Chúng không bao giờ hiển thị riêng bạn.",
        "guard.stop.bodyNoTrace": "Thao tác này cũng dừng chia sẻ từ các máy tính khác. Guard ngừng gửi từ tất cả máy tính của bạn ngay bây giờ. Các bản ghi khác bạn đã gửi vẫn được giữ đến khi hết hạn: số liệu thô sau 90 ngày, số tổng đã công bố và báo cáo sau 180 ngày. Các số tổng trước đây có bạn vẫn được công bố. Chúng không bao giờ hiển thị riêng bạn.",
        "guard.stop.confirm": "Ngừng chia sẻ",
        "guard.stop.keep": "Tiếp tục chia sẻ",
        "guard.announce.shared": "Đã ghi nhận sự đồng ý với Guard cho {org}.",
        "guard.announce.sharingOn": "Đang bật chia sẻ cho các lượt mới trong DeepSeek Harness.",
        "guard.announce.sharingOff": "Đang tắt chia sẻ cho các lượt mới trong DeepSeek Harness.",
        "guard.announce.stopped": "Đã ngừng chia sẻ Guard. Không có gì từ máy tính này đang được chia sẻ.",
        "tools.saveAndAuthorize": "Lưu và cấp quyền",
        "tools.scopeChangeWarning": "Thay đổi nhóm công cụ yêu cầu cấp quyền lại OAuth của Radient (bao gồm Google Maps khi chọn Maps) và kết nối lại trong giây lát Team Bridge và Agent Hub cùng với Maps. Bạn có thể hoàn tác quyền để khôi phục lựa chọn trước đó mà không cần hộp thoại trình duyệt.",
        "tools.revertPermissions": "Hoàn tác quyền",
        "tools.revertedPermissions": "Đã khôi phục quyền công cụ trước đó.",
        "tools.status.mapsGrantMismatch": "Quyền Maps không khớp",
        "tools.status.mapsGrantMismatchBody": "Các công cụ Google Maps vẫn còn trong quyền cấp của Radient khi Maps đang tắt. Chúng bị chặn trong DeepSeek Harness; hãy ngắt kết nối công cụ Radient để xóa ngay quyền đã lưu hoặc cấp quyền lại mà không chọn Maps.",
        "tools.reason.mapsGrantMismatch": "Các công cụ Maps bị chặn cho đến khi ngắt kết nối hoặc cấp quyền lại."
      },
      "ur": {
        "a11y.opensInConsole": "(Radient Console میں کھلتا ہے)",
        "a11y.opensInNewTab": "(نئے ٹیب میں کھلتا ہے)",
        "a11y.progress": "پیش رفت",
        "a11y.recordingProgress": "ریکارڈنگ کی پیش رفت",
        "a11y.tabs": "Radient کے حصے",
        "account.account.signOut": "سائن آؤٹ کریں",
        "account.account.signedInAs": "{email} کے طور پر سائن ان ہیں",
        "account.account.title": "اکاؤنٹ",
        "account.chip.credits": "{amount} کریڈٹس",
        "account.chip.creditsUnavailable": "کریڈٹس دستیاب نہیں",
        "account.chip.paymentIssue": "Team پلان · ادائیگی کا مسئلہ",
        "account.chip.planEnded": "Team پلان ختم ہو گیا",
        "account.chip.trial": "Team ٹرائل",
        "account.chip.trialDays.one": "Team ٹرائل · {n} دن باقی",
        "account.chip.trialDays.other": "Team ٹرائل · {n} دن باقی",
        "account.chip.trialEnded": "Team ٹرائل ختم ہو گیا",
        "account.chip.trialEndsToday": "Team ٹرائل · آج ختم ہوگا",
        "account.credits.add": "کریڈٹس شامل کریں",
        "account.credits.balance": "کریڈٹ بیلنس",
        "account.credits.empty": "آپ کا بیلنس خالی ہے۔ ادائیگی والے ماڈلز اور ٹولز استعمال جاری رکھنے کے لیے کریڈٹس شامل کریں۔",
        "account.credits.failed": "ہم آپ کا کریڈٹ بیلنس لوڈ نہیں کر سکے۔",
        "account.credits.held": "{amount} ہولڈ پر",
        "account.credits.last30": "گزشتہ 30 دن",
        "account.credits.loading": "کریڈٹس اور استعمال لوڈ ہو رہا ہے",
        "account.credits.noUsage": "گزشتہ 30 دنوں میں کوئی استعمال نہیں۔",
        "account.credits.requests.one": "{n} درخواست",
        "account.credits.requests.other": "{n} درخواستیں",
        "account.credits.shared": "کریڈٹس آپ کی تنظیم میں مشترکہ طور پر استعمال ہوتے ہیں۔",
        "account.credits.title": "کریڈٹس اور استعمال",
        "account.credits.tokens.one": "{n} ٹوکن",
        "account.credits.tokens.other": "{n} ٹوکنز",
        "account.credits.unavailable": "دستیاب نہیں",
        "account.credits.usageFailed": "ہم حالیہ استعمال لوڈ نہیں کر سکے۔",
        "account.credits.viewUsage": "استعمال دیکھیں",
        "account.credits.yourUsage": "آپ کا استعمال · گزشتہ 30 دن",
        "account.emailUnavailable": "ای میل دستیاب نہیں",
        "account.loadFailed": "ہم آپ کے اکاؤنٹ کی تفصیلات لوڈ نہیں کر سکے۔",
        "account.local.body": "Agent Hub سے حاصل کردہ آئٹمز اور آپ کی DeepSeek Harness ترجیحات سائن آؤٹ کرنے کے بعد بھی اسی پروفائل میں رہتے ہیں۔ Voice Lock پروفائلز آپ کے Radient اکاؤنٹ میں تب تک رہتے ہیں جب تک آپ انہیں حذف نہ کریں۔",
        "account.local.title": "مقامی طور پر کیا رہتا ہے",
        "account.org.label": "تنظیم",
        "account.org.personal": "ذاتی اکاؤنٹ",
        "account.org.switchFailed": "تنظیم تبدیل نہیں ہو سکی۔ دوبارہ کوشش کریں۔",
        "account.org.switched": "{organization} منتخب کر لیا گیا ہے۔",
        "account.plan.activeBody": "آپ کی تنظیم Team پلان پر ہے۔ Radient Console میں سیٹوں اور بلنگ کا انتظام کریں۔",
        "account.plan.daysLeft.one": "{n} دن باقی",
        "account.plan.daysLeft.other": "{n} دن باقی",
        "account.plan.eligibleBody": "30 دن کے لیے Team پلان مفت آزمائیں۔ کوئی کریڈٹ کارڈ درکار نہیں، اور کچھ بھی خودکار طور پر چارج نہیں کیا جاتا۔",
        "account.plan.endedBody": "Team کی خصوصیات معطل ہیں۔ انہیں بحال کرنے کے لیے Team پلان کی سبسکرپشن لیں۔",
        "account.plan.endsToday": "آج ختم ہوگا",
        "account.plan.failed": "ہم آپ کا پلان لوڈ نہیں کر سکے۔",
        "account.plan.loading": "پلان کی تفصیلات لوڈ ہو رہی ہیں",
        "account.plan.manage": "پلان کا انتظام کریں",
        "account.plan.memberBilling": "ٹیم کا مالک یا ایڈمن بلنگ اپ ڈیٹ کر سکتے ہیں۔",
        "account.plan.memberSubscribe": "ٹیم کا مالک یا ایڈمن سبسکرپشن لے سکتے ہیں۔",
        "account.plan.memberTrial": "صرف تنظیم کا مالک یا ایڈمن ٹرائل شروع کر سکتا ہے۔",
        "account.plan.noOrgBody": "Team پلانز تنظیموں کے لیے ہیں۔ آپ کا Radient اکاؤنٹ ابھی کسی تنظیم میں نہیں ہے۔",
        "account.plan.noTeamBody": "Team Bridge، Vault، Guard اور نجی Agent Hub استعمال کرنے کے لیے Team پلان کی سبسکرپشن لیں۔",
        "account.plan.none": "کوئی Team پلان نہیں",
        "account.plan.openBilling": "بلنگ کھولیں",
        "account.plan.openConsole": "Radient Console کھولیں",
        "account.plan.paymentIssue": "Team پلان کی ادائیگی میں مسئلہ ہے۔ Team کی خصوصیات برقرار رکھنے کے لیے اپنی بلنگ کی تفصیلات اپ ڈیٹ کریں۔",
        "account.plan.periodEnd": "موجودہ مدت {date} کو ختم ہوتی ہے",
        "account.plan.seats.one": "{n} سیٹ",
        "account.plan.seats.other": "{n} سیٹیں",
        "account.plan.startTrial": "مفت 30 دن کا Team ٹرائل شروع کریں",
        "account.plan.statusActive": "فعال",
        "account.plan.statusEnded": "ختم شدہ",
        "account.plan.statusPayment": "ادائیگی کا مسئلہ",
        "account.plan.statusTrial": "ٹرائل",
        "account.plan.statusUnknown": "اسٹیٹس دستیاب نہیں",
        "account.plan.subscribe": "Team پلان کی سبسکرپشن لیں",
        "account.plan.team": "Team پلان",
        "account.plan.title": "پلان",
        "account.plan.trial": "Team ٹرائل",
        "account.plan.trialBody": "{date} کو ختم ہوتا ہے۔ Team کی خصوصیات ٹرائل ختم ہونے پر معطل ہو جاتی ہیں۔ کچھ بھی خودکار طور پر چارج نہیں کیا جاتا۔",
        "account.plan.trialBodyNoDate": "Team کی خصوصیات ٹرائل ختم ہونے پر معطل ہو جاتی ہیں۔ کچھ بھی خودکار طور پر چارج نہیں کیا جاتا۔",
        "account.plan.trialEnded": "آپ کا Team ٹرائل {date} کو ختم ہوا۔ Team کی خصوصیات معطل ہیں۔",
        "account.plan.trialEndedBody": "آپ کے ارکان، مشترکہ آئٹمز اور Vaults محفوظ رہتے ہیں۔ انہیں بحال کرنے کے لیے Team پلان کی سبسکرپشن لیں۔",
        "account.plan.trialEndedNoDate": "آپ کا Team ٹرائل ختم ہو چکا ہے۔ Team کی خصوصیات معطل ہیں۔",
        "account.plan.trialUsed": "یہ تنظیم اپنا مفت ٹرائل پہلے ہی استعمال کر چکی ہے۔",
        "account.plan.unknown": "پلان کا اسٹیٹس دستیاب نہیں",
        "account.plan.unknownBody": "اپنا پلان چیک کرنے کے لیے Radient Console کھولیں۔",
        "account.plan.view": "پلان دیکھیں",
        "account.plan.whatAfterTrial": "ٹرائل ختم ہونے پر کیا ہوتا ہے",
        "account.role.admin": "ایڈمن",
        "account.role.member": "رکن",
        "account.role.owner": "مالک",
        "account.signOut.body": "سائن آؤٹ کرنے سے اس ڈیوائس پر آپ کا Radient سائن ان ختم ہو جاتا ہے۔ آپ کے دوبارہ سائن ان کرنے تک Agent Hub اور اسپیچ ٹو ٹیکسٹ کی ترتیبات دستیاب نہیں رہیں گی۔ Radient ٹولز الگ ہیں: جب تک آپ نیچے دیا گیا باکس چیک نہیں کرتے، وہ منسلک رہتے ہیں۔",
        "account.signOut.body2": "Agent Hub سے حاصل کردہ آئٹمز اور آپ کی DSH ترجیحات اسی ڈیوائس پر رہتی ہیں۔ Voice Lock پروفائلز آپ کے Radient اکاؤنٹ میں رہتے ہیں۔",
        "account.signOut.cancel": "منسوخ کریں",
        "account.signOut.confirm": "سائن آؤٹ کریں",
        "account.signOut.disconnect": "Radient ٹولز بھی منقطع کریں",
        "account.signOut.done": "Radient سے سائن آؤٹ ہو گیا۔",
        "account.signOut.failed": "Radient سے سائن آؤٹ نہیں ہو سکا۔ دوبارہ کوشش کریں۔",
        "account.signOut.title": "Radient سے سائن آؤٹ کریں؟",
        "account.signOut.toolsNote": "Radient ٹولز ایک الگ اجازت استعمال کرتے ہیں۔ انتخاب کریں کہ انہیں بھی منقطع کرنا ہے یا نہیں۔",
        "account.signOut.toolsStill": "Radient سے سائن آؤٹ ہو گیا۔ Radient ٹولز اب بھی منسلک ہیں۔",
        "account.summary.unnamed": "Radient اکاؤنٹ",
        "account.tab": "اکاؤنٹ",
        "common.cancel": "منسوخ کریں",
        "common.delete": "حذف کریں",
        "common.refreshing": "تازہ کیا جا رہا ہے…",
        "common.tryAgain": "دوبارہ کوشش کریں",
        "common.language": "زبان",
        "common.languageAuto": "خودکار (ایپ کی زبان کے مطابق)",
        "common.working": "کام جاری ہے…",
        "errors.badResponse": "Radient سے غیر متوقع جواب آیا۔ دوبارہ کوشش کریں۔",
        "errors.generic": "ہم آپ کا Radient سیشن پڑھ نہیں سکے۔ دوبارہ کوشش کریں۔",
        "errors.network": "ہم Radient تک نہیں پہنچ سکے۔ اپنا کنکشن چیک کریں اور دوبارہ کوشش کریں۔",
        "errors.signInRequired": "جاری رکھنے کے لیے Radient میں دوبارہ سائن ان کریں۔",
        "errors.forbidden": "Radient نے یہ کارروائی کی اجازت نہیں دی۔",
        "errors.quotaExceeded": "اس Radient اکاؤنٹ کے کریڈٹس ختم ہیں۔",
        "errors.rateLimited": "Radient درخواستوں کی رفتار محدود کر رہا ہے۔ تھوڑا انتظار کریں اور دوبارہ کوشش کریں۔",
        "errors.timeout": "Radient نے مقررہ وقت میں جواب نہیں دیا۔",
        "errors.serviceUnavailable": "Radient عارضی طور پر دستیاب نہیں ہے۔ دوبارہ کوشش کریں۔",
        "errors.methodNotAllowed": "وہ کارروائی یہاں سپورٹ نہیں کی جاتی۔ صفحہ تازہ کریں اور دوبارہ کوشش کریں۔",
        "errors.internalError": "Radient وہ درخواست مکمل نہیں کر سکا۔ دوبارہ کوشش کریں۔",
        "errors.requestFailed": "Radient وہ درخواست مکمل نہیں کر سکا۔ دوبارہ کوشش کریں۔",
        "errors.invalidRequest": "Radient نے درخواست مسترد کر دی۔ اپنا ان پٹ چیک کریں اور دوبارہ کوشش کریں۔",
        "header.console": "Radient Console کھولیں",
        "header.reload": "دوبارہ لوڈ کریں",
        "header.reloadAria": "Radient اکاؤنٹ کی تفصیلات دوبارہ لوڈ کریں",
        "hub.availableFalse": "اس DeepSeek Harness سیشن میں Agent Hub دستیاب نہیں ہے۔",
        "hub.browse": "براؤز کریں",
        "hub.browseButton": "Agent Hub براؤز کریں",
        "hub.bundleUnsupported": "DeepSeek Harness میں ابھی بنڈلز سپورٹ نہیں کیے جاتے۔",
        "hub.caution": "Agent Hub کا مواد Radient کے صارفین لکھتے ہیں۔ استعمال کرنے سے پہلے اس کا جائزہ ضرور لیں۔",
        "hub.cautionSkill": "Agent Hub کی مہارتیں Radient کے صارفین لکھتے ہیں۔ آپ کا ایجنٹ کسی مہارت کی ہدایات کو خودکار طور پر چلا سکتا ہے اور یہ ہدایات اس سے ٹولز استعمال کرنے یا فائلیں پڑھنے کے لیے کہہ سکتی ہیں۔ خودکار اپ ڈیٹس بغیر کسی مزید جائزے کے ہدایات تبدیل کر سکتی ہیں۔ انہیں انسٹال کرنے سے پہلے جائزہ ضرور لیں۔",
        "hub.clearFilters": "فلٹرز صاف کریں",
        "hub.detail.back": "Agent Hub پر واپس جائیں",
        "hub.detail.by": "{authors} کی جانب سے",
        "hub.detail.failed": "ہم یہ آئٹم لوڈ نہیں کر سکے۔",
        "hub.detail.files": "فائلیں ({n})",
        "hub.detail.hide": "مندرجات چھپائیں",
        "hub.detail.installHint": "مہارتیں اسی DeepSeek Harness پروفائل میں انسٹال ہوتی ہیں۔",
        "hub.detail.installedNote": "اس DeepSeek Harness پروفائل میں انسٹال شدہ۔ اپ ڈیٹس کا انتظام “انسٹال شدہ” میں کریں۔",
        "hub.detail.loading": "آئٹم لوڈ ہو رہا ہے…",
        "hub.detail.noDescription": "کوئی تفصیل نہیں۔",
        "hub.detail.noFiles": "کوئی فائل درج نہیں ہے۔",
        "hub.detail.removed": "یہ آئٹم اب دستیاب نہیں ہے۔",
        "hub.detail.revision": "ریوژن {revision}",
        "hub.detail.show": "مندرجات دکھائیں",
        "hub.detail.untitledFile": "بے عنوان فائل",
        "hub.detail.updated": "اپ ڈیٹ شدہ {date}",
        "hub.detail.version": "ورژن {version}",
        "hub.detail.visibility.org": "تنظیم",
        "hub.detail.visibility.public": "عوامی",
        "hub.empty": "آپ کی تلاش سے مماثل کوئی آئٹم نہیں ملا۔",
        "hub.emptyHint": "کوئی اور تلاش آزمائیں، یا فلٹرز صاف کریں۔",
        "hub.error.insufficient_role": "آپ کا تنظیمی کردار یہ کرنے کی اجازت نہیں دیتا۔",
        "hub.error.not_a_member": "آپ اس تنظیم کے رکن نہیں ہیں۔",
        "hub.error.team_plan_required": "نجی ہب کے لیے Team پلان درکار ہے۔",
        "hub.install": "انسٹال کریں",
        "hub.installFailed": "انسٹال نہیں ہو سکا۔ دوبارہ کوشش کریں۔",
        "hub.installSkillOnly": "DeepSeek Harness میں صرف مہارتیں ہی انسٹال کی جا سکتی ہیں۔",
        "hub.installSuccess": "{name} انسٹال ہو گیا۔",
        "hub.installUnavailable": "DeepSeek Harness میں انسٹال کرنے کی سہولت ابھی دستیاب نہیں ہے۔",
        "hub.installed": "انسٹال شدہ",
        "hub.installedBadge": "انسٹال شدہ",
        "hub.installedView.autoSaved": "خودکار اپ ڈیٹ کی ترتیب تبدیل ہو گئی۔",
        "hub.installedView.autoUpdate": "خودکار طور پر اپ ڈیٹ کریں",
        "hub.installedView.autoUpdateHelp": "خودکار اپ ڈیٹ صرف اس وقت Agent Hub کی مماثل ریوژن ڈاؤن لوڈ کرتا ہے جب آپ کی مقامی فائلیں انسٹال شدہ بنیادی ورژن سے ملتی ہوں۔ یہ مقامی تبدیلیوں کو کبھی بھی اووررائیٹ نہیں کرتا۔",
        "hub.installedView.checkAll": "اپ ڈیٹس چیک کریں",
        "hub.installedView.checking": "چیک ہو رہا ہے…",
        "hub.installedView.empty": "ابھی تک کوئی Agent Hub آئٹم انسٹال نہیں کیا گیا۔",
        "hub.installedView.emptyHint": "Agent Hub براؤز کریں اور کوئی مہارت انسٹال کریں۔",
        "hub.installedView.lastChecked": "آخری چیک {time}",
        "hub.installedView.linkChecked": "چیک کیا گیا {time}",
        "hub.installedView.linkFailed": "اس آئٹم کو اپ ڈیٹ نہیں کیا جا سکا۔ دوبارہ کوشش کریں۔",
        "hub.installedView.neverChecked": "ابھی چیک نہیں کیا گیا",
        "hub.installedView.remove": "ہٹائیں",
        "hub.installedView.removeBody": "اس سے آپ کے DeepSeek Harness پروفائل میں موجود کاپی ہٹ جائے گی۔ Agent Hub پر اس کی لسٹنگ برقرار رہتی ہے۔",
        "hub.installedView.removeConfirm": "ہٹائیں",
        "hub.installedView.removeTitle": "{name} کو ہٹائیں؟",
        "hub.installedView.removed": "{name} ہٹا دیا گیا۔",
        "hub.installedView.revision": "ریوژن {revision}",
        "hub.installedView.stateConflict": "Agent Hub سے تنازعہ ہے۔ خودکار اپ ڈیٹ روک دیا گیا ہے۔ اپنی کاپی کو Agent Hub کے ورژن سے بدلنے کے لیے مہارت ہٹا کر دوبارہ انسٹال کریں۔",
        "hub.installedView.stateFailed": "اپ ڈیٹ ناکام ہوا",
        "hub.installedView.stateInstalled": "انسٹال شدہ",
        "hub.installedView.stateLocalModified": "مقامی تبدیلیاں ملیں۔ خودکار اپ ڈیٹ روک دیا گیا ہے۔ اپنی کاپی کو Agent Hub کے ورژن سے بدلنے کے لیے مہارت ہٹا کر دوبارہ انسٹال کریں۔",
        "hub.installedView.stateNever": "ابھی چیک نہیں کیا گیا",
        "hub.installedView.stateRemoved": "Agent Hub میں اب موجود نہیں۔ آپ کی انسٹال شدہ کاپی محفوظ ہے۔",
        "hub.installedView.stateUpdate": "اپ ڈیٹ دستیاب ہے",
        "hub.installedView.stateUpdating": "اپ ڈیٹ ہو رہا ہے…",
        "hub.installedView.syncDone": "{checked} چیک کیے اور {updated} اپ ڈیٹ کیے۔",
        "hub.installedView.syncFailed": "اپ ڈیٹس چیک نہیں کی جا سکیں۔ دوبارہ کوشش کریں۔",
        "hub.installedView.tagConflict": "تنازعہ",
        "hub.installedView.tagLocal": "مقامی تبدیلیاں",
        "hub.installedView.tagRemoved": "Agent Hub میں اب موجود نہیں",
        "hub.installedView.upToDate": "تازہ ترین",
        "hub.installedView.update": "اپ ڈیٹ کریں",
        "hub.installedView.updateAvailable": "اپ ڈیٹ دستیاب ہے",
        "hub.installing": "انسٹال ہو رہا ہے…",
        "hub.kind.agent": "ایجنٹس",
        "hub.kind.agent.one": "ایجنٹ",
        "hub.kind.all": "سب",
        "hub.kind.skill": "مہارتیں",
        "hub.kind.skill.one": "مہارت",
        "hub.kind.team": "ٹیمیں",
        "hub.kind.team.one": "ٹیم",
        "hub.kind.unknown.one": "آئٹم",
        "hub.kindFilterAria": "آئٹم کی قسم",
        "hub.loadFailed": "ہم Agent Hub لوڈ نہیں کر سکے۔ اپنا کنکشن چیک کریں اور دوبارہ کوشش کریں۔",
        "hub.loading": "Agent Hub لوڈ ہو رہا ہے",
        "hub.mcpNote": "جب ٹولز میں Agent Hub منسلک ہو تو اسسٹنٹ کو Agent Hub کی کارروائیاں (تلاش، حاصل کرنا، شائع کرنا، دوبارہ شائع کرنا، حذف کرنا) دستیاب ہوتی ہیں۔",
        "hub.modeAria": "Agent Hub منظر",
        "hub.openDetails": "{name} کی تفصیلات کھولیں",
        "hub.org.noOrg": "اس کا نجی ہب دیکھنے کے لیے ایک تنظیم منتخب کریں۔",
        "hub.orgName": "تنظیم",
        "hub.public": "عوامی",
        "hub.results.one": "{n} آئٹم",
        "hub.results.other": "{n} آئٹمز",
        "hub.searchButton": "تلاش کریں",
        "hub.searchFailed": "تلاش ناکام ہو گئی۔ دوبارہ کوشش کریں۔",
        "hub.searchLabel": "Agent Hub تلاش کریں",
        "hub.searchPlaceholder": "ایجنٹس، مہارتیں اور ٹیمیں تلاش کریں",
        "hub.searching": "تلاش ہو رہی ہے…",
        "hub.tab": "Agent Hub",
        "hub.untitled": "بے عنوان آئٹم",
        "hub.visibilityAria": "مرئیت",
        "nav": "Radient",
        "signIn.after.more": "Agent Hub سے انسٹال کریں اور Voice Lock ترتیب دیں۔",
        "signIn.after.plan": "اپنا پلان، کریڈٹس اور حالیہ استعمال دیکھیں۔",
        "signIn.after.tools": "اپنے ایجنٹ کے لیے ٹولز منسلک کریں: Team Bridge، Vault، Guard اور Agent Hub۔",
        "signIn.afterTitle": "سائن ان کرنے کے بعد",
        "signIn.button": "Radient کے ذریعے سائن ان کریں",
        "signIn.cancel": "منسوخ کریں",
        "signIn.cancelled": "سائن ان منسوخ ہو گیا۔",
        "signIn.expired": "سائن ان کی اس درخواست کی مدت ختم ہو گئی ہے۔ دوبارہ شروع کریں۔",
        "signIn.failed": "سائن ان مکمل نہیں ہوا۔ دوبارہ کوشش کریں۔",
        "signIn.helper": "یہ آپ کا براؤزر کھولتا ہے۔ آپ کے واپس آنے پر DeepSeek Harness سائن ان مکمل کرتا ہے۔",
        "signIn.lead": "DeepSeek Harness میں اپنے Radient اکاؤنٹ، پلان، کریڈٹس اور ٹولز استعمال کریں۔",
        "signIn.openAgain": "سائن ان کا صفحہ دوبارہ کھولیں",
        "signIn.starting": "براؤزر کھل رہا ہے…",
        "signIn.stateFailed": "ہم آپ کا Radient سائن ان چیک نہیں کر سکے۔",
        "signIn.stateLoading": "آپ کا Radient سیشن پڑھا جا رہا ہے…",
        "signIn.success": "Radient میں سائن ان ہو گیا۔",
        "signIn.title": "Radient میں سائن ان کریں",
        "signIn.tryAgain": "دوبارہ کوشش کریں",
        "signIn.waiting": "آپ کے سائن ان مکمل کرنے کا انتظار ہے…",
        "signIn.waitingBody": "براؤزر میں مکمل کریں۔ آپ کے مکمل کرنے پر یہ صفحہ اپ ڈیٹ ہو جاتا ہے۔",
        "tools.applyAfter": "تبدیلیاں آپ کی اجازت دینے کے بعد نافذ ہوتی ہیں۔",
        "tools.authorize": "Radient ٹولز کو اجازت دیں",
        "tools.browserHelper": "آپ اپنے براؤزر میں اجازتوں کی منظوری دیں گے۔",
        "tools.cancel": "منسوخ کریں",
        "tools.cancelled": "اجازت دینا منسوخ کر دیا گیا۔",
        "tools.cancelling": "منسوخ کیا جا رہا ہے…",
        "tools.chooseTool": "منسلک کرنے کے لیے ایک ٹول منتخب کریں",
        "tools.connected": "Radient ٹولز منسلک ہو گئے۔",
        "tools.consoleMcp": "MCP ترتیبات کھولیں",
        "tools.disconnect": "منقطع کریں",
        "tools.disconnectBody": "دوبارہ منسلک کرنے تک آپ کا ایجنٹ DeepSeek Harness میں ہر Radient ٹول تک کی رسائی کھو دے گا۔ آپ کا Radient سائن ان، Voice Lock اور Agent Hub کے آئٹمز برقرار رہتے ہیں۔",
        "tools.disconnectConfirm": "ٹولز منقطع کریں",
        "tools.disconnectFailed": "Radient ٹولز منقطع نہیں ہو سکے۔ دوبارہ کوشش کریں۔",
        "tools.disconnectTitle": "Radient ٹولز منقطع کریں؟",
        "tools.disconnected": "Radient ٹولز منقطع ہو گئے۔",
        "tools.lead": "وہ ٹولز منسلک کریں جنہیں آپ کا ایجنٹ استعمال کر سکتا ہے۔ وہ Radient ہوسٹ شدہ MCP کے ذریعے فراہم کیے جاتے ہیں اور DeepSeek Harness میں mcp__radient__* ٹولز کے نام سے ظاہر ہوتے ہیں۔",
        "tools.openAuthAgain": "اجازت کا صفحہ دوبارہ کھولیں",
        "tools.openingBrowser": "براؤزر کھل رہا ہے…",
        "tools.permissions.base": "Radient ہمیشہ mcp:read طلب کرتا ہے تاکہ آپ کا ایجنٹ یہ دیکھ سکے کہ آپ کا اکاؤنٹ کن ٹولز استعمال کر سکتا ہے۔",
        "tools.permissions.next": "اگلی بار اجازت دیتے وقت طلب کیا جائے گا",
        "tools.permissions.none": "کوئی اجازت طلب نہیں کی گئی — کوئی ٹول منتخب نہیں ہے۔",
        "tools.permissions.summary": "طلب کی گئی اجازتیں",
        "tools.permissionsCount.one": "{n} ٹول کے لیے اجازتیں طلب کی گئی ہیں",
        "tools.permissionsCount.other": "{n} ٹولز کے لیے اجازتیں طلب کی گئی ہیں",
        "tools.policy": "ٹولز کی دستیابی آپ کی تنظیم کی MCP پالیسی اور آپ کے کردار پر بھی منحصر ہے۔",
        "tools.reason.binding": "اجازت کا ربط تبدیل ہو گیا ہے۔",
        "tools.reason.expired": "اجازت کی مدت ختم ہو گئی ہے۔",
        "tools.reason.generic": "ٹولز کے کنکشن پر توجہ درکار ہے۔",
        "tools.reason.missing": "ٹولز کے لیے ابھی کوئی اجازت نہیں دی گئی۔",
        "tools.reason.rejected": "اجازت کی درخواست مسترد کر دی گئی۔",
        "tools.reason.scope": "طلب کی گئی اجازتیں تبدیل ہو گئی ہیں۔",
        "tools.reauthorise": "دوبارہ اجازت دیں",
        "tools.save": "ٹولز محفوظ کریں",
        "tools.saveFailed": "آپ کے ٹولز کے انتخاب کو محفوظ نہیں کیا جا سکا۔ دوبارہ کوشش کریں۔",
        "tools.saving": "محفوظ ہو رہا ہے…",
        "tools.scope.bridge.manage": "چینلز اور ارکان کا انتظام کریں",
        "tools.scope.bridge.read": "ایجنٹ کے پیغامات اور رومز پڑھیں",
        "tools.scope.bridge.write": "ایجنٹ کے پیغامات بھیجیں",
        "tools.scope.guard.read": "Guard کے تجزیات پڑھیں",
        "tools.scope.hub.read": "Agent Hub پر تلاش کریں",
        "tools.scope.hub.write": "Agent Hub پر شائع کریں",
        "tools.scope.maps.read": "Google Maps پر مقامات اور راستے تلاش کریں (فی کال چارج)",
        "tools.scope.mcp.read": "یہ دیکھیں کہ آپ کا اکاؤنٹ کن Radient ٹولز استعمال کر سکتا ہے",
        "tools.scope.pass.read": "آپ کا Radient استعمال اور ماڈلز پڑھیں",
        "tools.scope.unknown": "Radient کی اجازت",
        "tools.scope.vault.read": "ٹیم کی اسنادوں کا میٹا ڈیٹا دیکھیں",
        "tools.selectionChanged": "انتخاب تبدیل ہو گیا ہے — نافذ کرنے کے لیے دوبارہ اجازت دیں۔",
        "tools.selectionChangedBody": "آپ کا Radient سائن ان برقرار رہتا ہے۔",
        "tools.separateGrants": "آپ کا Radient سائن ان ٹولز کو دی جانے والی اجازت سے الگ ہے۔ تنظیم کی پالیسی اور آپ کا کردار مزید ٹولز کو محدود کر سکتے ہیں۔",
        "tools.status.connected": "منسلک",
        "tools.status.connectedBody": "آپ کا ایجنٹ آپ کے Radient ٹولز استعمال کر سکتا ہے۔",
        "tools.status.connectedCount.one": "آپ کا ایجنٹ {n} Radient ٹول استعمال کر سکتا ہے۔",
        "tools.status.connectedCount.other": "آپ کا ایجنٹ {n} Radient ٹولز استعمال کر سکتا ہے۔",
        "tools.status.connecting": "منسلک ہو رہا ہے…",
        "tools.status.connectingBody": "Radient سے کنکشن مکمل کیا جا رہا ہے۔",
        "tools.status.disabled": "غیر فعال",
        "tools.status.disabledBody": "Radient ٹولز بند ہیں۔",
        "tools.status.failed": "کنکشن ناکام ہوا",
        "tools.status.failedBody": "ہم Radient ٹولز سے منسلک نہیں ہو سکے۔",
        "tools.status.needsAuth": "اجازت درکار ہے",
        "tools.status.needsAuthBody": "اپنے ایجنٹ کو رسائی دینے کے لیے Radient ٹولز کو اجازت دیں۔",
        "tools.status.noTools": "کوئی بھی ٹول آن نہیں ہے۔",
        "tools.status.noToolsBody": "اوپر کچھ ٹولز چیک کریں اور اپنا انتخاب محفوظ کریں۔",
        "tools.status.notConnected": "منسلک نہیں ہے",
        "tools.status.notConnectedBody": "آپ کا ایجنٹ ابھی Radient ٹولز استعمال نہیں کر سکتا۔",
        "tools.status.reauth": "اجازتیں تبدیل ہو گئی ہیں — دوبارہ اجازت دیں",
        "tools.status.reauthBody": "نئی اجازتیں منظور کریں۔ آپ کا Radient سائن ان برقرار رہتا ہے۔",
        "tools.status.reconnecting": "دوبارہ منسلک ہو رہا ہے…",
        "tools.status.reconnectingBody": "Radient ٹولز سے دوبارہ منسلک ہو رہا ہے۔",
        "tools.status.waiting": "اجازت کا انتظار ہے",
        "tools.status.waitingBody": "براؤزر میں مکمل کریں۔ آپ کے مکمل کرنے پر یہ صفحہ اپ ڈیٹ ہو جاتا ہے۔",
        "tools.tab": "ٹولز",
        "tools.teamPlan": "Team پلان",
        "tools.tool.bridge.desc": "اپنی تنظیم کے چینلز اور گروپ چیٹس میں ایجنٹ کے پیغامات بھیجیں اور پڑھیں۔",
        "tools.tool.bridge.name": "Team Bridge",
        "tools.tool.guard.desc": "آپ یا اپنی تنظیم کے لیے Guard کے گارڈ ریل، استعمال اور تشخیصی تجزیات پڑھیں۔",
        "tools.tool.guard.name": "Guard",
        "tools.tool.hub.desc": "اپنے ایجنٹ کو ایجنٹس، مہارتیں اور ٹیمیں تلاش کرنے، حاصل کرنے اور شائع کرنے دیں۔",
        "tools.tool.hub.name": "Agent Hub",
        "tools.tool.maps.desc": "اپنے ایجنٹ کو Google Maps پر مقامات، راستے اور نقشے تلاش کرنے دیں۔ آپ کے Radient کریڈٹ بیلنس سے فی کال Google کی شرحوں پر چارج کیا جاتا ہے۔ نتائج اسکرین پر دکھائے جاتے ہیں اور آواز میں نہ پڑھنے کے لیے نشان زد کیے جاتے ہیں۔",
        "tools.tool.maps.name": "Radient Maps",
        "tools.tool.pass.desc": "اپنے ایجنٹ کو آپ کا Radient استعمال اور دستیاب ماڈلز پڑھنے دیں۔",
        "tools.tool.pass.name": "اکاؤنٹ کا استعمال",
        "tools.tool.vault.desc": "ٹیم کی اسنادیں دیکھیں اور انہیں Radient Console میں کھولیں۔ خفیہ قدریں کبھی بھی گفتگو میں داخل نہیں ہوتیں۔",
        "tools.tool.vault.name": "Vault",
        "tools.unavailable": "اس DeepSeek Harness سیشن میں Radient ٹولز دستیاب نہیں ہیں۔",
        "voice.about": "Radient اسپیچ ٹو ٹیکسٹ اور Voice Lock کے بارے میں",
        "voice.aboutBody": "Radient اسپیچ ٹو ٹیکسٹ آپ کی آواز سے لکھائی کے آڈیو کو Radient کی اسپیچ سروس کو بھیجتا ہے۔ انرولمنٹ کی آڈیو میموری میں پروسس کی جاتی ہے اور ضائع کر دی جاتی ہے؛ Radient ہر پروفائل کے لیے ایک رمز شدہ وائس پرنٹ محفوظ کرتا ہے۔ Voice Lock آن ہونے پر آڈیو پھر بھی Radient کو بھیجی جاتی ہے، لیکن صرف آپ کی انرول شدہ آواز ہی ٹرانسکرائب ہوتی ہے۔",
        "voice.sttTitle": "Radient اسپیچ ٹو ٹیکسٹ",
        "voice.sttLead": "DeepSeek Harness میں آواز سے لکھائی کے لیے Radient کا اسپیچ ٹو ٹیکسٹ استعمال کریں۔ آپ کی ریکارڈ کردہ آڈیو ٹرانسکرپشن کے لیے Radient کی اسپیچ سروس کو بھیجی جاتی ہے۔",
        "voice.sttBackground": "معیاری اسپیچ ریکگنیشن آپ کی ریکارڈنگ میں دوسری آوازوں اور پس منظر کی گفتگو کو بھی شامل کر سکتا ہے۔ نیچے دیا گیا Voice Lock ٹرانسکرپشن کو صرف آپ کی انرول شدہ آواز تک محدود کر سکتا ہے۔",
        "voice.sttToggle": "آواز سے لکھائی کے لیے Radient اسپیچ ٹو ٹیکسٹ استعمال کریں",
        "voice.sttOn": "آن — آواز سے لکھائی کے لیے Radient اسپیچ ٹو ٹیکسٹ استعمال ہو رہا ہے۔",
        "voice.sttOff": "بند — آواز سے لکھائی کے لیے {provider} استعمال ہو رہا ہے۔",
        "voice.useStt": "Radient اسپیچ ٹو ٹیکسٹ استعمال کریں",
        "voice.lockTitle": "Voice Lock",
        "voice.lockLead": "Voice Lock اختیاری ہے۔ یہ Radient اسپیچ ٹو ٹیکسٹ کو اس طرح فلٹر کرتا ہے کہ صرف آپ کی انرول شدہ آواز ہی ٹرانسکرائب ہو۔ آڈیو پھر بھی پروسسنگ کے لیے Radient کو بھیجی جاتی ہے۔",
        "voice.lockToggle": "آواز سے لکھائی کے لیے Voice Lock استعمال کریں",
        "voice.lockOn": "آن — آواز سے لکھائی کو صرف آپ کی انرول شدہ آواز تک فلٹر کر دیا گیا ہے۔",
        "voice.lockOff": "بند — Radient اسپیچ ٹو ٹیکسٹ ریکارڈنگ کو معمول کے مطابق ٹرانسکرائب کرے گا۔",
        "voice.lockNeedsStt": "پہلے اوپر Radient اسپیچ ٹو ٹیکسٹ آن کریں۔",
        "voice.lockNeedsProfile": "Voice Lock آن کرنے کے لیے آواز کا پروفائل ترتیب دیں۔",
        "voice.lockOnDone": "آواز سے لکھائی کے لیے Voice Lock آن ہے۔",
        "voice.lockOffDone": "Voice Lock بند ہے۔ Radient اسپیچ ٹو ٹیکسٹ آن ہی رہتا ہے۔",
        "voice.consent.agree": "رضامندی دیں اور ریکارڈنگ شروع کریں",
        "voice.consent.checkbox": "مجھے اپنے وائس پرنٹ کے انرولمنٹ (v{version}) کے بارے میں مکمل معلوم ہے اور میری رضامندی ہے۔",
        "voice.consent.fieldsLabel": "پرائیویسی کی مکمل تفصیل",
        "voice.consent.heading.batch": "بیچ ٹرانسکرپشن",
        "voice.consent.heading.enrollment": "انرولمنٹ کی آڈیو کو کیسے پروسس کیا جاتا ہے",
        "voice.consent.heading.live": "براہ راست ٹرانسکرپشن",
        "voice.consent.heading.retention": "محفوظ رکھنا اور حذف کرنا",
        "voice.consent.heading.storage": "آپ کا وائس پرنٹ کیسے محفوظ کیا جاتا ہے",
        "voice.consent.heading.vendor": "ٹرانسکرپشن فراہم کنندہ کی شرائط",
        "voice.consent.lead": "دو چھوٹی عبارتیں بلند آواز سے پڑھیں تاکہ آواز سے لکھائی صرف آپ کی آواز ہی شامل رکھے۔",
        "voice.consent.limitExpiry": "پروفائلز کی مدت بنا استعمال کے {n} مہینے گزرنے کے بعد ختم ہو جاتی ہے۔",
        "voice.consent.limitProfiles": "زیادہ سے زیادہ {n} آواز کے پروفائلز۔",
        "voice.consent.limitSamples": "فی پروفائل زیادہ سے زیادہ {n} نمونے۔",
        "voice.consent.loadFailed": "ہم پرائیویسی کی تفصیل لوڈ نہیں کر سکے۔ اپنا کنکشن چیک کریں اور دوبارہ کوشش کریں۔",
        "voice.consent.loading": "پرائیویسی کی تفصیل لوڈ ہو رہی ہے…",
        "voice.consent.noDetails": "پرائیویسی کے بارے میں کوئی اضافی تفصیل دستیاب نہیں ہے۔",
        "voice.consent.stale": "پرائیویسی کی تفصیل تبدیل ہو گئی ہے۔ جاری رکھنے کے لیے اپ ڈیٹ شدہ شرائط کا جائزہ لیں اور ان کی تصدیق کریں۔",
        "voice.consent.title": "Voice Lock ترتیب دیں",
        "voice.consent.version": "رضامندی کا ورژن {version}",
        "voice.consent.zeroRetention": "بغیر ڈیٹا محفوظ رکھنے کا موڈ",
        "voice.currentOther": "Radient اسپیچ ٹو ٹیکسٹ آن ہے، لیکن DeepSeek Harness آواز سے لکھائی کے لیے {provider} استعمال کر رہا ہے۔",
        "voice.defaultChanged": "آواز کا ڈیفالٹ پروفائل تبدیل ہو گیا۔",
        "voice.defaultFailed": "آواز کا ڈیفالٹ پروفائل تبدیل نہیں ہو سکا۔ دوبارہ کوشش کریں۔",
        "voice.error.clipped": "مائیکروفون کے لیے آواز بہت بلند تھی۔ تھوڑا پیچھے ہٹ کر دوبارہ کوشش کریں۔",
        "voice.error.consentStale": "پرائیویسی کی تفصیل تبدیل ہو گئی ہے۔ جاری رکھنے کے لیے اپ ڈیٹ شدہ شرائط کا جائزہ لیں اور ان کی تصدیق کریں۔",
        "voice.error.generic": "آواز کا کیلیبریشن ناکام ہو گیا۔ اپنا مائیکروفون چیک کریں اور دوبارہ کوشش کریں۔",
        "voice.error.invalidAudio": "وہ ریکارڈنگ پڑھی نہیں جا سکی۔ اپنا مائیکروفون چیک کریں اور دوبارہ کوشش کریں۔",
        "voice.error.limit": "آپ آواز کے پروفائلز کی حد تک پہنچ چکے ہیں۔ کوئی اور شامل کرنے کے لیے ایک پروفائل حذف کریں۔",
        "voice.error.lowSnr": "پس منظر میں بہت زیادہ شور ہے۔ اپنے مائیکروفون کے قریب جائیں یا کسی خاموش جگہ تلاش کریں، پھر دوبارہ کوشش کریں۔",
        "voice.error.multiSpeaker": "ایک سے زیادہ آوازیں سنی گئیں۔ کسی خاموش جگہ پر اکیلے ریکارڈ کریں اور دوبارہ کوشش کریں۔",
        "voice.error.personalAuth": "Radient اسپیچ ٹو ٹیکسٹ کے لیے ذاتی Radient سائن ان درکار ہے۔ جاری رکھنے کے لیے دوبارہ سائن ان کریں۔",
        "voice.error.plan": "آپ کے پلان میں Voice Lock شامل نہیں ہے۔",
        "voice.error.sampleLimit": "اس پروفائل کے نمونوں کی تعداد پہلے ہی زیادہ سے زیادہ حد پر پہنچ چکی ہے۔",
        "voice.error.tooLarge": "وہ ریکارڈنگ اپ لوڈ کے لیے بہت بڑی تھی۔ کوئی مختصر عبارت آزمائیں۔",
        "voice.error.tooLong": "وہ بہت لمبا ہو گیا۔ عبارت کو معمول کی رفتار سے بولیں، پھر بولنا بند کر دیں۔",
        "voice.error.tooShort": "وہ تھوڑا مختصر تھا۔ مکمل عبارت بلند آواز سے بولیں اور دوبارہ کوشش کریں۔",
        "voice.errors.network": "ہم Radient تک نہیں پہنچ سکے۔ اپنا کنکشن چیک کریں اور دوبارہ کوشش کریں۔",
        "voice.mic.back": "واپس",
        "voice.mic.deniedBody": "براؤزر میں اس سائٹ کے لیے مائیکروفون تک رسائی کی اجازت دیں، پھر دوبارہ کوشش کریں۔",
        "voice.mic.deniedBodyDesktop": "سسٹم ترتیبات میں DeepSeek Harness کے لیے مائیکروفون تک رسائی کی اجازت دیں، پھر دوبارہ کوشش کریں۔",
        "voice.mic.deniedTitle": "مائیکروفون تک رسائی بلاک ہے۔",
        "voice.mic.insecureBody": "Voice Lock ترتیب دینے کے لیے محفوظ کنکشن کے ذریعے DeepSeek Harness کھولیں۔",
        "voice.mic.insecureTitle": "یہ صفحہ مائیکروفون استعمال نہیں کر سکتا۔",
        "voice.mic.noneBody": "مائیکروفون منسلک کریں، پھر دوبارہ کوشش کریں۔",
        "voice.mic.noneTitle": "کوئی مائیکروفون نہیں ملا۔",
        "voice.mic.permissionHint": "براؤزر مائیکروفون کی اجازت طلب کرے گا۔",
        "voice.mic.processingErrorBody": "دوبارہ ریکارڈ کرنے کی کوشش کریں۔",
        "voice.mic.processingErrorTitle": "ہم وہ ریکارڈنگ پروسس نہیں کر سکے۔",
        "voice.mic.recordingErrorBody": "دوبارہ ریکارڈ کرنے کی کوشش کریں۔",
        "voice.mic.recordingErrorTitle": "ریکارڈنگ غیر متوقع طور پر بند ہو گئی۔",
        "voice.mic.unavailableBody": "مائیکروفون استعمال کرنے والی کوئی بھی ایپ بند کریں، پھر دوبارہ کوشش کریں۔",
        "voice.mic.unavailableTitle": "مائیکروفون دستیاب نہیں ہے۔",
        "voice.mic.unsupportedBody": "Voice Lock ترتیب دینے کے لیے DeepSeek Harness Desktop یا کسی اپ ڈیٹ شدہ براؤزر استعمال کریں۔",
        "voice.mic.unsupportedTitle": "یہ براؤزر آڈیو ریکارڈ نہیں کر سکتا۔",
        "voice.notAuth": "Voice Lock ایک اسپیچ فلٹر ہے، کبھی بھی شناخت کی تصدیق کا عنصر نہیں۔",
        "voice.offDone": "Radient اسپیچ ٹو ٹیکسٹ بند ہے۔ آواز سے لکھائی اب دوبارہ {provider} کے ذریعے ہوتی ہے۔",
        "voice.onDone": "آواز سے لکھائی کے لیے Radient اسپیچ ٹو ٹیکسٹ آن ہے۔",
        "voice.profiles.add": "پروفائل شامل کریں",
        "voice.profiles.addSample": "مائیکروفون نمونہ شامل کریں",
        "voice.profiles.created": "آواز کا پروفائل محفوظ ہو گیا۔",
        "voice.profiles.default": "ڈیفالٹ",
        "voice.profiles.deleteBody": "اس سے آپ کے Radient اکاؤنٹ سے {label} اور اس کی آواز کا ڈیٹا حذف ہو جائے گا۔ یہ عمل واپس نہیں لیا جا سکتا۔",
        "voice.profiles.deleteBodyOnly": "یہ آپ کا واحد پروفائل ہے۔ اگر Voice Lock آن ہے تو وہ بند ہو جائے گا؛ آپ کی Radient اسپیچ ٹو ٹیکسٹ ترتیب تبدیل نہیں ہوگی۔",
        "voice.profiles.deleteConfirm": "پروفائل حذف کریں",
        "voice.profiles.deleteTitle": "یہ آواز کا پروفائل حذف کریں؟",
        "voice.profiles.deleted": "آواز کا پروفائل حذف ہو گیا۔",
        "voice.profiles.editLabel": "لیبل میں ترمیم کریں",
        "voice.profiles.empty": "ابھی کوئی آواز کا پروفائل نہیں",
        "voice.profiles.emptyBody": "Voice Lock آن کرنے کے لیے آواز کا پروفائل ترتیب دیں۔ آپ کو دو چھوٹی عبارتیں پڑھنی ہوں گی۔",
        "voice.profiles.expires": "{date} کو مدت ختم ہوتی ہے",
        "voice.profiles.fallbackLabel": "آواز کا پروفائل {n}",
        "voice.profiles.labelLabel": "پروفائل لیبل",
        "voice.profiles.lastUsed": "آخری استعمال {date}",
        "voice.profiles.limit": "آپ {n} آواز کے پروفائلز کی حد پر پہنچ چکے ہیں۔ کوئی اور شامل کرنے کے لیے ایک پروفائل حذف کریں۔",
        "voice.profiles.loadFailed": "ہم آواز کے پروفائلز لوڈ نہیں کر سکے۔",
        "voice.profiles.loading": "آواز کے پروفائلز لوڈ ہو رہے ہیں",
        "voice.profiles.neverUsed": "کبھی استعمال نہیں ہوا",
        "voice.profiles.renameSave": "لیبل محفوظ کریں",
        "voice.profiles.renamed": "پروفائل لیبل اپ ڈیٹ ہو گیا۔",
        "voice.profiles.sampleLimit": "اس پروفائل میں پہلے ہی زیادہ سے زیادہ نمونے ({n}) موجود ہیں۔",
        "voice.profiles.sensitivityTitle": "{label} کے لیے حساسیت",
        "voice.profiles.setup": "Voice Lock ترتیب دیں",
        "voice.profiles.setupTime": "اس میں تقریباً 30 سیکنڈ لگتے ہیں۔",
        "voice.profiles.test": "مائیکروفون ٹیسٹ کریں",
        "voice.profiles.titleMany": "آواز کے پروفائلز",
        "voice.profiles.titleOne": "آواز کا پروفائل",
        "voice.profiles.useForDictation": "آواز سے لکھائی کے لیے {label} استعمال کریں",
        "voice.providerFailed": "آواز سے لکھائی کا فراہم کنندہ تبدیل نہیں ہو سکا۔ دوبارہ کوشش کریں۔",
        "voice.providerFallback": "پچھلا فراہم کنندہ",
        "voice.providerName": "Radient اسپیچ ٹو ٹیکسٹ",
        "voice.providerUnknown": "DeepSeek Harness منتخب فراہم کنندہ کی اطلاع نہیں دے رہا۔",
        "voice.record.canStop": "آپ اب بولنا بند کر سکتے ہیں۔",
        "voice.record.cancel": "منسوخ کریں",
        "voice.record.checking": "آڈیو چیک ہو رہی ہے…",
        "voice.record.elapsed": "{s} سیکنڈ",
        "voice.record.gotIt": "ٹھیک ہے",
        "voice.record.keepGoing": "بولتے رہیں…",
        "voice.record.label": "پروفائل لیبل",
        "voice.record.labelDefault": "میری آواز",
        "voice.record.listening": "سن رہے ہیں…",
        "voice.record.max": "زیادہ سے زیادہ 30 سیکنڈ",
        "voice.record.minHelp": "تقریباً 5–8 سیکنڈ قدرتی انداز میں بولیں، پھر بولنا بند کر دیں۔",
        "voice.record.normalInstruction": "اسے اپنے معمول کی آواز میں بلند ہو کر بولیں۔",
        "voice.record.notAuth": "Voice Lock ایک اسپیچ فلٹر ہے، کبھی بھی شناخت کی تصدیق کا عنصر نہیں۔",
        "voice.record.overview": "Voice Lock ترتیب دیں اور دو مختصر آڈیو کلپس ریکارڈ کریں۔",
        "voice.record.phraseNormal": "اس ورک اسپیس کو دیکھیں اور مجھے بتائیں کہ کن تبدیلیوں کو ابھی بھی جائزے کی ضرورت ہے۔",
        "voice.record.phraseQuiet": "آج دوپہر کے نوٹسز کا خلاصہ کریں اور مجھے بتائیں کہ کل صبح سے پہلے کن چیزوں پر توجہ درکار ہے۔",
        "voice.record.phraseSample": "اس ورک اسپیس کی حالیہ اپ ڈیٹس دکھائیں اور ہر وہ چیز نمایاں کریں جس پر فیصلہ ابھی باقی ہے۔",
        "voice.record.quietInstruction": "تھوڑا پیچھے جھکیں اور یہ عبارت کچھ دھیمی آواز میں بولیں۔",
        "voice.record.quietOptional": "اب اپنی آواز کا پروفائل مکمل کرنے کے لیے دھیمی آواز کا کلپ ریکارڈ کریں۔",
        "voice.record.recordQuiet": "دھیمی آواز کا کلپ ریکارڈ کریں",
        "voice.record.requesting": "مائیکروفون کی اجازت کا انتظار ہے…",
        "voice.record.retakeQuiet": "دھیمی آواز کا کلپ دوبارہ ریکارڈ کریں",
        "voice.record.retry": "دوبارہ کوشش کریں",
        "voice.record.save": "وائس پرنٹ محفوظ کریں",
        "voice.record.saveFailed": "Radient آواز کا پروفائل محفوظ نہیں کر سکا۔ دوبارہ کوشش کریں۔",
        "voice.record.savedBoth": "دونوں ریکارڈنگز تیار ہیں۔",
        "voice.record.savedBothBody": "آپ دھیمی آواز والی ریکارڈنگ دوبارہ لے سکتے ہیں یا ابھی اپنا پروفائل محفوظ کر سکتے ہیں۔",
        "voice.record.savedNormal": "آپ کی معمول کی آواز والی ریکارڈنگ میموری میں محفوظ ہے۔",
        "voice.record.saving": "آواز کا پروفائل محفوظ کیا جا رہا ہے…",
        "voice.record.secondsReadout": "{s} سیکنڈ ریکارڈ ہو گئے۔ 5 سے 8 سیکنڈ کا ہدف رکھیں۔",
        "voice.record.start": "ریکارڈنگ شروع کریں",
        "voice.record.step.consent": "مرحلہ 1 از 3 · رضامندی",
        "voice.record.step.normal": "مرحلہ 2 از 3 · معمول کی آواز",
        "voice.record.step.quiet": "مرحلہ 3 از 3 · دھیمی آواز",
        "voice.record.stop": "بولنا ختم کریں",
        "voice.record.tooShort": "وہ تھوڑا مختصر تھا۔ مکمل عبارت بلند آواز سے بولیں اور دوبارہ کوشش کریں۔",
        "voice.sample.added": "مائیکروفون نمونہ شامل ہو گیا۔",
        "voice.sample.failed": "یہ مائیکروفون نمونہ شامل نہیں ہو سکا۔ دوبارہ کوشش کریں۔",
        "voice.sample.lead": "اس مائیکروفون سے ریکارڈ کریں جس کے ذریعے پروفائل کو آپ کی آواز پہچاننی ہے۔",
        "voice.sample.title": "مائیکروفون نمونہ شامل کریں",
        "voice.sensitivity.failed": "حساسیت محفوظ نہیں ہو سکی۔ دوبارہ کوشش کریں۔",
        "voice.sensitivity.help.relaxed": "زیادہ شور والے ماحول میں مماثلت کا ہونا آسان ہوتا ہے۔",
        "voice.sensitivity.help.standard": "روزمرہ کے ڈیسک اور کمرے کے ماحول کے لیے متوازن مماثلت۔",
        "voice.sensitivity.help.strict": "زیادہ سخت مماثلت۔ آپ کی اپنی آواز زیادہ بار مسترد ہو سکتی ہے۔",
        "voice.sensitivity.relaxed": "نرم",
        "voice.sensitivity.standard": "معیاری",
        "voice.sensitivity.strict": "سخت",
        "voice.speechUnavailable": "DeepSeek Harness میں آواز سے لکھائی آن نہیں ہے۔",
        "voice.speechUnavailableHelp": "پلگ انز میں Voice Input فعال کریں، پھر یہاں واپس آئیں۔",
        "voice.tab": "اسپیچ ٹو ٹیکسٹ",
        "voice.test.again": "دوبارہ ٹیسٹ کریں",
        "voice.test.cancel": "منسوخ کریں",
        "voice.test.checking": "آپ کی آواز چیک ہو رہی ہے…",
        "voice.test.details": "تفصیلات",
        "voice.test.done": "مکمل",
        "voice.test.effectiveThreshold": "مؤثر حد {threshold}",
        "voice.test.failClosedNote": "آپ کی موجودہ ترتیب کے مطابق، یہ آواز سے لکھائی روک دی جائے گی۔",
        "voice.test.failed": "آپ کے مائیکروفون کا ٹیسٹ نہیں ہو سکا۔ دوبارہ کوشش کریں۔",
        "voice.test.lead": "ایک مختصر جملہ بولیں۔ Voice Lock چیک کرے گا کہ یہ {label} سے ملتی ہے یا نہیں۔",
        "voice.test.matched": "آپ کی آواز سے مماثل ہو گیا",
        "voice.test.matchedBody": "Voice Lock اس آواز سے لکھائی کو قبول کرتا۔",
        "voice.test.notMatched": "آپ کی آواز سے مماثل نہیں ہوا",
        "voice.test.notMatchedBody": "Voice Lock اس آواز سے لکھائی کو قبول نہیں کرتا۔ کسی خاموش جگہ پر دوبارہ کوشش کریں۔ اگر آپ نے مائیکروفون بدل لیا ہے تو مائیکروفون کا نمونہ شامل کریں۔",
        "voice.test.score": "مماثلت سکور {score}",
        "voice.test.snr": "SNR: {snr} dB",
        "voice.test.start": "ٹیسٹ شروع کریں",
        "voice.test.threshold": "حد {threshold}",
        "voice.test.title": "اپنا مائیکروفون ٹیسٹ کریں",
        "voice.test.voiced": "آواز {seconds} سیکنڈ",
        "voice.record.maxSeconds": "زیادہ سے زیادہ {s} سیکنڈ",
        "voice.test.hint": "2 سے 5 سیکنڈ ریکارڈ کریں، پھر ریکارڈنگ بند کر دیں۔",
        "voice.test.readout": "{s} سیکنڈ ریکارڈ ہو چکے ہیں۔",
        "voice.failClosed": "اگر Voice Lock آپ کی آواز سے مماثلت نہیں کر سکتا، تو آواز سے لکھائی روک دی جاتی ہے۔",
        "voice.currentProviderLine": "موجودہ DSH آواز سے لکھائی فراہم کنندہ: {provider}",
        "voice.profiles.count.one": "{n} آواز کا پروفائل",
        "voice.profiles.count.other": "{n} آواز کے پروفائلز",
        "account.signInAgain": "دوبارہ سائن ان کریں",
        "account.signOut.residual": "موجودہ ایکسیس ٹوکن اپنی مدت ختم ہونے تک درست رہتا ہے۔ ٹولز منقطع کرنے سے ان کا کنکشن صرف اسی DeepSeek Harness میں ختم ہوتا ہے؛ دوسری جگہ ختم کرنے کے لیے Radient Console میں رسائی منسوخ کریں۔",
        "hub.org.teamPlanTitle": "{org} کا نجی ہب Team پلان کا حصہ ہے۔",
        "hub.org.teamPlanBody": "اپنی تنظیم کے ساتھ نجی طور پر ایجنٹس، مہارتیں اور ٹیمیں شیئر کریں۔",
        "hub.org.viewTeamPlan": "Team پلان دیکھیں",
        "hub.org.noAccess": "آپ کو {org} کے نجی ہب تک رسائی نہیں ہے۔",
        "hub.org.askAdmin": "تنظیم کے مالک یا ایڈمن سے اپ گریڈ کرنے کی درخواست کریں۔",
        "voice.record.discardTitle": "Voice Lock ترتیب دینا بند کریں؟",
        "voice.record.discardBody": "آپ کی ریکارڈنگز محفوظ نہیں کی جائیں گی۔",
        "voice.record.keepRecording": "ریکارڈنگ جاری رکھیں",
        "voice.record.discard": "ریکارڈنگز حذف کریں",
        "voice.record.back": "واپس",
        "voice.record.retakeNormal": "معمول کی آواز کا کلپ دوبارہ ریکارڈ کریں",
        "guard.tab": "Guard",
        "guard.intro": "Radient Guard، DeepSeek Harness کے لیے ایک اختیاری، فی تنظیم ٹیلی میٹری پروگرام ہے۔ یہ ٹیب ان Guard ٹولز سے الگ ہے جنہیں آپ کا ایجنٹ ٹولز ٹیب میں منسلک کر سکتا ہے۔ شیئرنگ کے لیے یہاں آپ کی رضامندی بھی درکار ہے اور، رضامندی کے فعال ہونے کے بعد، الگ سے شیئرنگ کا سوئچ بھی درکار ہے۔",
        "guard.loading": "Radient Guard کی اسٹیٹس چیک ہو رہی ہے…",
        "guard.loadingAction": "چیک ہو رہا ہے…",
        "guard.refresh": "اسٹیٹس چیک کریں",
        "guard.openConsole": "Radient Console میں Guard کھولیں",
        "guard.unknownOrg": "آپ کی تنظیم",
        "guard.error.loadTitle": "Radient Guard چیک نہیں ہو سکا۔",
        "guard.error.loadBody": "Guard کی اسٹیٹس لوڈ نہیں ہو سکی۔ اپنا کنکشن چیک کریں اور دوبارہ کوشش کریں۔",
        "guard.error.load": "Radient Guard کی اسٹیٹس چیک نہیں ہو سکی۔",
        "guard.error.consent": "Guard آپ کا انتخاب ریکارڈ نہیں کر سکا۔ دوبارہ کوشش کریں۔",
        "guard.error.share": "Guard شیئرنگ کا سوئچ تبدیل نہیں کر سکا۔ دوبارہ کوشش کریں۔",
        "guard.error.stop": "Guard شیئرنگ بند نہیں کر سکا۔ دوبارہ کوشش کریں۔",
        "guard.unavailable.title": "اس تنظیم کے لیے Radient Guard دستیاب نہیں ہے۔",
        "guard.unavailable.body": "ہو سکتا ہے Guard بند ہو یا اس اکاؤنٹ کو رسائی نہ ہو۔ تنظیم کا مالک یا ایڈمن Radient Console میں چیک کر سکتا ہے۔",
        "guard.orgOff.title": "{org} کے لیے Radient Guard بند ہے۔",
        "guard.orgOff.body": "تنظیم کا مالک یا ایڈمن اسے Radient Console میں آن کر سکتا ہے۔",
        "guard.lapsed.title": "{org} کے لیے Radient Guard کو ایک فعال Team پلان درکار ہے۔",
        "guard.lapsed.body": "تنظیم کا Team پلان ختم ہو گیا ہے۔ اس کی تجدید کے لیے مالک یا ایڈمن سے درخواست کریں، یا پلان دیکھنے کے لیے Radient Console کھولیں۔",
        "guard.membership.title": "{org} میں آپ کی رکنیت ختم ہو گئی ہے۔",
        "guard.membership.body": "اس اکاؤنٹ کے لیے Guard شیئرنگ بند کر دی گئی ہے۔ اگر آپ کو دوبارہ رسائی درکار ہو تو تنظیم کے مالک یا ایڈمن سے درخواست کریں۔",
        "guard.stopped.title": "آپ نے Guard کے اعداد و شمار شیئر کرنا بند کر دیا ہے۔",
        "guard.stopped.body": "اس کمپیوٹر سے کچھ بھی شیئر نہیں کیا جا رہا۔ اگر آپ شیئر کرنا چاہتے ہیں تو Guard کی اسٹیٹس دوبارہ چیک کریں۔",
        "guard.stopped.serverTitle": "اس کمپیوٹر کے لیے Guard شیئرنگ بند کر دی گئی ہے۔",
        "guard.stopped.serverBody": "DeepSeek Harness اب اس کمپیوٹر سے Guard ٹیلی میٹری نہیں بھیج رہا۔ شیئرنگ دوبارہ شروع ہو سکتی ہے یا نہیں، یہ دیکھنے کے لیے اسٹیٹس چیک کریں۔",
        "guard.unknown.title": "Guard کی اسٹیٹس ابھی لوڈ نہیں ہوئی ہے۔",
        "guard.unknown.body": "دیکھنے کے لیے کہ آپ کی تنظیم Guard استعمال کرتی ہے یا نہیں، اسٹیٹس چیک کریں۔",
        "guard.prompt.title": "{org} کے ساتھ Guard کے اعداد و شمار شیئر کریں؟",
        "guard.prompt.wouldSend": "اس کمپیوٹر سے، آپ کے شیئرنگ آن کرنے کے بعد DeepSeek Harness میں شروع کرنے والے نئے ٹرنز کے لیے، Guard بھیجے گا:",
        "guard.prompt.never": "کبھی بھی نہیں بھیجے جاتے: فائل کے راستے، کمانڈز، پرامپٹس، کوڈ، ماڈل کا آؤٹ پٹ یا ٹول کے آرگیومنٹس۔",
        "guard.prompt.inProgress": "جب شیئرنگ آن کی جائے تو اس وقت جاری ٹرن کبھی بھی شامل نہیں کیا جاتا۔",
        "guard.prompt.onlyTrace": "DeepSeek Harness کا یہ ورژن صرف ٹاسکس کی مرحلہ وار ٹائمنگ (trace_detail) بھیجتا ہے۔ یہ اوپر فہرست کی گئی دیگر اقسام جمع نہیں کرتا۔",
        "guard.prompt.v1": "اس ورژن میں ابھی فی سیشن انتخاب کرنے کا آپشن نہیں اور ڈیوائس پر مواد کی جانچ بھی نہیں ہے۔ جب تک شیئرنگ آن ہے، اس کمپیوٹر پر شروع ہونے والا ہر نیا ٹرن شامل کیا جاتا ہے، بشمول پہلے سے کھلے ہوئے سیشن میں شروع ہونے والا نیا ٹرن۔ جب شیئرنگ آن کی جائے تو اس وقت جاری ٹرن کبھی بھی شامل نہیں کیا جاتا۔",
        "guard.prompt.whoSees": "کون کیا دیکھتا ہے",
        "guard.prompt.whoSeesBody": "ایونٹ اور رپورٹس کے مجموعی چارٹس کے لیے کم از کم 5 افراد کی شرط حفاظتی تشخیصات پر لاگو نہیں ہوتی۔ اگر آپ ایڈمنز کے ساتھ ٹائمنگ شیئر کرتے ہیں، تو وہ یہ دیکھ سکتے ہیں کہ ہر مرحلے میں کتنا وقت لگا، اور آپ کا نام اور ای میل بھی دیکھ سکتے ہیں، لیکن مراحل کا مواد نہیں دیکھ سکتے۔ اگر آپ اس کمپیوٹر پر حفاظتی سگنلز بھی شیئر کرتے ہیں، تو ایڈمنز اور وہ اسسٹنٹس جنہیں انہوں نے تشخیصات پڑھنے کی اجازت دی ہو، وہ ورک اسپیس کے لیے اور آپ کے نام کے حوالے سے آپ کے لیے اہل منظوریوں کی تعداد اور انتظار کے اوقات دیکھ سکتے ہیں۔ ان میں سے کوئی بھی آپ کا نجی AI جائزہ نہیں دیکھ سکتا۔",
        "guard.prompt.dontShare": "شیئر نہ کریں",
        "guard.prompt.keepCurrent": "موجودہ برقرار رکھیں",
        "guard.prompt.decideLater": "بعد میں فیصلہ کریں",
        "guard.prompt.share": "شیئر کریں",
        "guard.prompt.shareNew": "نئے آئٹمز شیئر کریں",
        "guard.prompt.dismissed": "کچھ بھی شیئر نہیں کیا جا رہا۔ آپ پیشکش کا دوبارہ جائزہ لے سکتے ہیں یا بعد میں اسٹیٹس چیک کر سکتے ہیں۔",
        "guard.prompt.dismissedWidened": "آپ اب بھی صرف وہی شیئر کر رہے ہیں جس پر آپ پہلے ہی رضامندی دے چکے ہیں۔ آپ پیشکش کا دوبارہ جائزہ لے سکتے ہیں یا بعد میں اسٹیٹس چیک کر سکتے ہیں۔",
        "guard.prompt.reviewAgain": "Guard کی پیشکش کا دوبارہ جائزہ لیں",
        "guard.scope.new": "نیا",
        "guard.scope.decisions": "گارڈ ریل نتائج: ہر جانچ نے اجازت دی، تصدیق کے لیے پوچھا یا بلاک کیا، اور اصول کی قسم",
        "guard.scope.taskTime": "ٹاسک کا وقت، مثلاً 5–15 منٹ کی رینج میں",
        "guard.scope.reviewCycles": "فی تبدیلی جائزہ راؤنڈز، اور یہ کہ وہ مرج ہوا یا بند ہوا",
        "guard.scope.reports": "وہ رپورٹس جو آپ ترتیبات سے بھیجنے کا انتخاب کرتے ہیں، جیسے کسی کلید کے انکشاف کا شبہ، بہت زیادہ بلاکنگ، یا کوئی اور مسئلہ۔ مجموعی چارٹس میں {org} کے ایڈمنز کو گنتی صرف ان قسم کی رپورٹس کے لیے نظر آتی ہے جنہیں اس دن کم از کم 5 افراد نے بھیجا ہو۔ {org} میں کوئی بھی آپ کی رپورٹ نہیں کھول سکتا۔ Radient کا عملہ کسی رپورٹ کو صرف اس وقت کھولتا ہے جب آپ اس رپورٹ کے معاملے میں ہم سے مدد طلب کریں یا قانون اس کا تقاضا کرے۔",
        "guard.scope.traceDetail": "آپ کے ٹاسکس کی مرحلہ وار نسبتی ٹائمنگ، بغیر مواد کے (14 دن محفوظ رکھی جاتی ہے)",
        "guard.scope.adminShare": "{org} کے ایڈمنز کو آپ کے ٹاسکس کی مرحلہ وار ٹائمنگ آپ کے نام اور ای میل کے ساتھ دیکھنے دیں، لیکن آپ کے کمپیوٹر کی ID یا اس ٹریس کے ریکارڈ کیے جانے کا اصل وقت شامل نہ ہو",
        "guard.scopeShort.decisions": "گارڈ ریل نتائج",
        "guard.scopeShort.taskTime": "ٹاسک کا وقت",
        "guard.scopeShort.reviewCycles": "جائزہ راؤنڈز",
        "guard.scopeShort.reports": "رپورٹس",
        "guard.scopeShort.traceDetail": "مرحلہ وار ٹائمنگ",
        "guard.scopeShort.adminShare": "ایڈمن کے ساتھ شیئرنگ",
        "guard.reason.newOrg": "{org} نے Radient Guard آن کیا۔",
        "guard.reason.widened": "{org} نے مزید ڈیٹا جمع کرنے کی درخواست کی ہے: {scopes}۔ جب تک آپ انتخاب نہیں کرتے، Guard صرف وہی شیئر کرتا رہتا ہے جس پر آپ پہلے ہی رضامندی دے چکے ہیں۔",
        "guard.reason.reactivated": "{org} نے Radient Guard دوبارہ آن کیا۔ جب تک آپ دوبارہ انتخاب نہیں کرتے، کچھ بھی شیئر نہیں کیا جاتا۔",
        "guard.reason.planGap": "{org} کا Team پلان ختم ہو کر دوبارہ شروع ہوا، اس لیے Guard کو آپ کا جواب دوبارہ درکار ہے۔ جب تک آپ انتخاب نہیں کرتے، کچھ بھی شیئر نہیں کیا جاتا۔",
        "guard.reason.newDevice": "آپ کے Radient اکاؤنٹ کے لیے یہ ایک نیا کمپیوٹر ہے۔ آپ ہر کمپیوٹر کے لیے الگ انتخاب کرتے ہیں، اس لیے اس کمپیوٹر کے لیے انتخاب کریں۔",
        "guard.reason.rejoined": "آپ دوبارہ {org} میں شامل ہوئے۔ تنظیم چھوڑنے پر آپ کا پچھلا جواب ختم ہو گیا تھا، اس لیے دوبارہ انتخاب کریں۔",
        "guard.reason.unknown": "جائزہ لیں کہ {org} نے Guard کے ذریعے کیا شیئر کرنے کا کہا ہے۔",
        "guard.sharing.titleOn": "DeepSeek Harness اس وقت {org} کے ساتھ Guard ٹیلی میٹری شیئر کر رہا ہے",
        "guard.sharing.titleOff": "آپ نے {org} کے ساتھ شیئر کرنے کے لیے Guard کو اجازت دی ہے",
        "guard.sharing.sub": "DeepSeek Harness اس کمپیوٹر سے Guard ٹیلی میٹری صرف اس کے بعد شیئر کرتا ہے جب آپ نیچے دیا گیا سوئچ آن کریں۔",
        "guard.sharing.on": "DeepSeek Harness کے نئے ٹرنز کے لیے شیئرنگ آن ہے۔",
        "guard.sharing.off": "DeepSeek Harness کے نئے ٹرنز کے لیے شیئرنگ بند ہے۔",
        "guard.sharing.switchLabel": "DeepSeek Harness کے نئے ٹرنز شیئر کریں",
        "guard.sharing.switchDesc": "ان نئے ٹرنز کو شامل کرتا ہے جو اس سوئچ کے آن رہتے ہوئے شروع ہوں۔ پہلے سے جاری ٹرن کبھی بھی شامل نہیں کیا جاتا۔",
        "guard.sharing.v1": "اس ورژن میں فی سیشن انتخاب کرنے کا آپشن نہیں اور ڈیوائس پر مواد کی جانچ بھی نہیں ہے۔ سوئچ آن رہنے کے دوران ہر نیا ٹرن شامل کیا جاتا ہے، بشمول پہلے سے کھلے ہوئے سیشن میں شروع ہونے والا نیا ٹرن۔ جب شیئرنگ آن کی جائے تو اس وقت جاری ٹرن کبھی بھی شامل نہیں کیا جاتا۔",
        "guard.sharing.scopeNote": "سوئچ اس کمپیوٹر پر ہونے والے نئے ٹرنز پر لاگو ہوتا ہے۔ شیئرنگ بند کرنا آپ کے تمام کمپیوٹرز کے لیے آپ کی رضامندی ختم کر دیتا ہے۔",
        "guard.sharing.onlyTrace": "یہ ورژن صرف ٹاسکس کی مرحلہ وار ٹائمنگ (trace_detail) جمع کرتا ہے، دیگر اسکوپ اقسام نہیں۔",
        "guard.sharing.scopes": "آپ کے اجازت دیے ہوئے اسکوپس: {scopes}۔",
        "guard.sharing.pendingNone": "بھیجنے کے لیے کوئی ٹریس انتظار میں نہیں ہے۔",
        "guard.sharing.pending.one": "{n} ٹریس بھیجنے کے لیے انتظار میں ہے",
        "guard.sharing.pending.other": "{n} ٹریسز بھیجنے کے لیے انتظار میں ہیں",
        "guard.sharing.stop": "شیئرنگ بند کریں",
        "guard.sharing.noTrace": "اس رضامندی میں مرحلہ وار ٹائمنگ (trace_detail) شامل نہیں ہے، اس لیے DeepSeek Harness Guard ٹریسز نہیں بھیج سکتا۔ تنظیم کا مالک یا ایڈمن Radient Console میں Guard کی پیشکش کو وسیع کر سکتا ہے؛ اس کا جواب دینے کے لیے اس کے بعد یہاں اسٹیٹس چیک کریں۔",
        "guard.stop.title": "{org} کے ساتھ شیئرنگ بند کریں؟",
        "guard.stop.body": "اس سے دوسرے کمپیوٹرز سے شیئرنگ بھی بند ہو جائے گی۔ Guard اب آپ کے تمام کمپیوٹرز سے بھیجنا بند کر دیتا ہے اور آپ کا مرحلہ وار ٹائمنگ ریکارڈ حذف کر دیتا ہے۔ بیک اپ میں موجود کاپیاں 31 دنوں کے اندر ختم ہو جائیں گی۔ آپ کے پہلے سے بھیجے گئے دیگر ریکارڈ اپنی مدت ختم ہونے تک محفوظ رہتے ہیں: خام اعداد و شمار 90 دن کے بعد، اور جاری کردہ مجموعی ٹوٹلز اور رپورٹس 180 دن کے بعد ختم ہوتے ہیں۔ ماضی کے وہ مجموعی ٹوٹلز جن میں آپ شامل تھے شائع شدہ رہتے ہیں۔ وہ آپ کو کبھی بھی الگ سے نہیں دکھاتے۔",
        "guard.stop.bodyNoTrace": "اس سے دوسرے کمپیوٹرز سے شیئرنگ بھی بند ہو جائے گی۔ Guard اب آپ کے تمام کمپیوٹرز سے بھیجنا بند کر دیتا ہے۔ آپ کے پہلے سے بھیجے گئے دیگر ریکارڈ اپنی مدت ختم ہونے تک محفوظ رہتے ہیں: خام اعداد و شمار 90 دن کے بعد، اور جاری کردہ مجموعی ٹوٹلز اور رپورٹس 180 دن کے بعد ختم ہوتے ہیں۔ ماضی کے وہ مجموعی ٹوٹلز جن میں آپ شامل تھے شائع شدہ رہتے ہیں۔ وہ آپ کو کبھی بھی الگ سے نہیں دکھاتے۔",
        "guard.stop.confirm": "شیئرنگ بند کریں",
        "guard.stop.keep": "شیئرنگ جاری رکھیں",
        "guard.announce.shared": "{org} کے لیے Guard کی رضامندی ریکارڈ کر لی گئی۔",
        "guard.announce.sharingOn": "DeepSeek Harness کے نئے ٹرنز کے لیے شیئرنگ آن ہے۔",
        "guard.announce.sharingOff": "DeepSeek Harness کے نئے ٹرنز کے لیے شیئرنگ بند ہے۔",
        "guard.announce.stopped": "Guard شیئرنگ بند ہو گئی۔ اس کمپیوٹر سے کچھ بھی شیئر نہیں کیا جا رہا۔",
        "tools.saveAndAuthorize": "محفوظ کریں اور اجازت دیں",
        "tools.scopeChangeWarning": "ٹول گروپ کی اجازتیں بدلنے کے لیے Radient OAuth کی دوبارہ اجازت درکار ہے (Maps منتخب ہونے پر Google Maps سمیت) اور اس سے Team Bridge اور Agent Hub کے ساتھ Maps بھی مختصر وقت کے لیے دوبارہ منسلک ہوتے ہیں۔ براؤزر کے پیغام کے بغیر پچھلی اجازتیں بحال کرنے کے لیے اجازتیں واپس کریں دبائیں۔",
        "tools.revertPermissions": "اجازتیں واپس کریں",
        "tools.revertedPermissions": "پچھلی ٹول اجازتیں بحال کر دی گئیں۔",
        "tools.status.mapsGrantMismatch": "Maps اجازت میں عدم مطابقت",
        "tools.status.mapsGrantMismatchBody": "Maps بند ہونے کے باوجود آپ کے Radient گرانٹ میں Google Maps ٹولز ابھی بھی موجود ہیں۔ وہ DeepSeek Harness میں بلاک ہیں؛ محفوظ گرانٹ فوراً صاف کرنے کے لیے Radient ٹولز منقطع کریں یا Maps کے بغیر دوبارہ اجازت دیں۔",
        "tools.reason.mapsGrantMismatch": "منقطع ہونے یا دوبارہ اجازت دینے تک Maps ٹولز بلاک رہیں گے۔"
      },
      "hi": {
        "a11y.opensInConsole": "(Radient Console में खुलता है)",
        "a11y.opensInNewTab": "(नए टैब में खुलता है)",
        "a11y.progress": "प्रगति",
        "a11y.recordingProgress": "रिकॉर्डिंग की प्रगति",
        "a11y.tabs": "Radient अनुभाग",
        "account.account.signOut": "साइन आउट करें",
        "account.account.signedInAs": "{email} के रूप में साइन इन",
        "account.account.title": "खाता",
        "account.chip.credits": "{amount} क्रेडिट",
        "account.chip.creditsUnavailable": "क्रेडिट उपलब्ध नहीं",
        "account.chip.paymentIssue": "Team प्लान · भुगतान की समस्या",
        "account.chip.planEnded": "Team प्लान समाप्त",
        "account.chip.trial": "Team ट्रायल",
        "account.chip.trialDays.one": "Team ट्रायल · {n} दिन बाकी",
        "account.chip.trialDays.other": "Team ट्रायल · {n} दिन बाकी",
        "account.chip.trialEnded": "Team ट्रायल समाप्त",
        "account.chip.trialEndsToday": "Team ट्रायल · आज समाप्त",
        "account.credits.add": "क्रेडिट जोड़ें",
        "account.credits.balance": "क्रेडिट बैलेंस",
        "account.credits.empty": "आपका बैलेंस खाली है। सशुल्क मॉडल और टूल इस्तेमाल करते रहने के लिए क्रेडिट जोड़ें।",
        "account.credits.failed": "आपका क्रेडिट बैलेंस लोड नहीं हो सका।",
        "account.credits.held": "{amount} आरक्षित",
        "account.credits.last30": "पिछले 30 दिन",
        "account.credits.loading": "क्रेडिट और उपयोग लोड हो रहा है",
        "account.credits.noUsage": "पिछले 30 दिनों में कोई उपयोग नहीं।",
        "account.credits.requests.one": "{n} अनुरोध",
        "account.credits.requests.other": "{n} अनुरोध",
        "account.credits.shared": "क्रेडिट आपके संगठन के भीतर साझा होते हैं।",
        "account.credits.title": "क्रेडिट और उपयोग",
        "account.credits.tokens.one": "{n} टोकन",
        "account.credits.tokens.other": "{n} टोकन",
        "account.credits.unavailable": "—",
        "account.credits.usageFailed": "हालिया उपयोग लोड नहीं हो सका।",
        "account.credits.viewUsage": "उपयोग देखें",
        "account.credits.yourUsage": "आपका उपयोग · पिछले 30 दिन",
        "account.emailUnavailable": "ईमेल उपलब्ध नहीं",
        "account.loadFailed": "आपके खाते का विवरण लोड नहीं हो सका।",
        "account.local.body": "साइन आउट करने के बाद भी पुल किए गए Agent Hub आइटम और आपकी DeepSeek Harness पसंदें इस प्रोफ़ाइल में रहती हैं। Voice Lock प्रोफ़ाइल आपके Radient खाते में तब तक रहती हैं जब तक आप उन्हें हटा नहीं देते।",
        "account.local.title": "स्थानीय रूप से क्या रहता है",
        "account.org.label": "संगठन",
        "account.org.personal": "व्यक्तिगत खाता",
        "account.org.switchFailed": "संगठन नहीं बदला जा सका। फिर से कोशिश करें।",
        "account.org.switched": "{organization} दिखाया जा रहा है।",
        "account.plan.activeBody": "आपका संगठन Team प्लान पर है। Radient Console में सीटें और बिलिंग प्रबंधित करें।",
        "account.plan.daysLeft.one": "{n} दिन बाकी",
        "account.plan.daysLeft.other": "{n} दिन बाकी",
        "account.plan.eligibleBody": "Team प्लान को 30 दिन मुफ़्त आज़माएँ। क्रेडिट कार्ड की ज़रूरत नहीं है, और कुछ भी अपने आप चार्ज नहीं किया जाता।",
        "account.plan.endedBody": "Team सुविधाएँ रोक दी गई हैं। उन्हें फिर से सक्रिय करने के लिए Team की सदस्यता लें।",
        "account.plan.endsToday": "आज समाप्त",
        "account.plan.failed": "आपका प्लान लोड नहीं हो सका।",
        "account.plan.loading": "प्लान का विवरण लोड हो रहा है",
        "account.plan.manage": "प्लान प्रबंधित करें",
        "account.plan.memberBilling": "टीम के मालिक या एडमिन बिलिंग अपडेट कर सकते हैं।",
        "account.plan.memberSubscribe": "टीम के मालिक या एडमिन सदस्यता ले सकते हैं।",
        "account.plan.memberTrial": "केवल संगठन के मालिक या एडमिन ही ट्रायल शुरू कर सकते हैं।",
        "account.plan.noOrgBody": "Team प्लान संगठनों के लिए होते हैं। आपका Radient खाता अभी किसी संगठन में नहीं है।",
        "account.plan.noTeamBody": "Team Bridge, Vault, Guard और निजी Agent Hub इस्तेमाल करने के लिए Team की सदस्यता लें।",
        "account.plan.none": "कोई Team प्लान नहीं",
        "account.plan.openBilling": "बिलिंग खोलें",
        "account.plan.openConsole": "Radient Console खोलें",
        "account.plan.paymentIssue": "Team प्लान के भुगतान में समस्या है। Team सुविधाएँ बनाए रखने के लिए अपना बिलिंग विवरण अपडेट करें।",
        "account.plan.periodEnd": "मौजूदा अवधि {date} को समाप्त होगी",
        "account.plan.seats.one": "{n} सीट",
        "account.plan.seats.other": "{n} सीट",
        "account.plan.startTrial": "30 दिन का मुफ़्त Team ट्रायल शुरू करें",
        "account.plan.statusActive": "सक्रिय",
        "account.plan.statusEnded": "समाप्त",
        "account.plan.statusPayment": "भुगतान की समस्या",
        "account.plan.statusTrial": "ट्रायल",
        "account.plan.statusUnknown": "स्थिति उपलब्ध नहीं",
        "account.plan.subscribe": "Team की सदस्यता लें",
        "account.plan.team": "Team प्लान",
        "account.plan.title": "प्लान",
        "account.plan.trial": "Team ट्रायल",
        "account.plan.trialBody": "ट्रायल {date} को समाप्त होगा। ट्रायल समाप्त होने पर Team सुविधाएँ रोक दी जाती हैं। कुछ भी अपने आप चार्ज नहीं किया जाता।",
        "account.plan.trialBodyNoDate": "ट्रायल समाप्त होने पर Team सुविधाएँ रोक दी जाती हैं। कुछ भी अपने आप चार्ज नहीं किया जाता।",
        "account.plan.trialEnded": "आपका Team ट्रायल {date} को समाप्त हो गया। Team सुविधाएँ रोक दी गई हैं।",
        "account.plan.trialEndedBody": "आपके सदस्य, साझा किए गए आइटम और Vault सुरक्षित रखे जाते हैं। उन तक पहुँच फिर से पाने के लिए Team की सदस्यता लें।",
        "account.plan.trialEndedNoDate": "आपका Team ट्रायल समाप्त हो गया है। Team सुविधाएँ रोक दी गई हैं।",
        "account.plan.trialUsed": "इस संगठन ने अपना मुफ़्त ट्रायल पहले ही इस्तेमाल कर लिया है।",
        "account.plan.unknown": "प्लान की स्थिति उपलब्ध नहीं",
        "account.plan.unknownBody": "अपना प्लान जाँचने के लिए Radient Console खोलें।",
        "account.plan.view": "प्लान देखें",
        "account.plan.whatAfterTrial": "ट्रायल समाप्त होने पर क्या होता है",
        "account.role.admin": "एडमिन",
        "account.role.member": "सदस्य",
        "account.role.owner": "मालिक",
        "account.signOut.body": "साइन आउट करने से इस डिवाइस पर आपका Radient साइन-इन समाप्त हो जाता है। जब तक आप फिर से साइन इन नहीं करते, Agent Hub और स्पीच टू टेक्स्ट सेटिंग्स उपलब्ध नहीं रहेंगी। Radient टूल अलग हैं: जब तक आप नीचे दिए गए बॉक्स पर टिक नहीं करते, वे कनेक्टेड ही रहते हैं।",
        "account.signOut.body2": "पुल किए गए Agent Hub आइटम और आपकी DSH पसंदें इसी डिवाइस पर रहती हैं। Voice Lock प्रोफ़ाइल आपके Radient खाते में ही रहती हैं।",
        "account.signOut.cancel": "रद्द करें",
        "account.signOut.confirm": "साइन आउट करें",
        "account.signOut.disconnect": "Radient टूल भी डिस्कनेक्ट करें",
        "account.signOut.done": "Radient से साइन आउट हो गया।",
        "account.signOut.failed": "Radient से साइन आउट नहीं हो सका। फिर से कोशिश करें।",
        "account.signOut.title": "Radient से साइन आउट करें?",
        "account.signOut.toolsNote": "Radient टूल एक अलग अनुमति का उपयोग करते हैं। चुनें कि उन्हें भी डिस्कनेक्ट करना है या नहीं।",
        "account.signOut.toolsStill": "Radient से साइन आउट हो गया। Radient टूल अब भी कनेक्टेड हैं।",
        "account.summary.unnamed": "Radient खाता",
        "account.tab": "खाता",
        "common.cancel": "रद्द करें",
        "common.delete": "हटाएँ",
        "common.refreshing": "रीफ़्रेश हो रहा है…",
        "common.tryAgain": "फिर से कोशिश करें",
        "common.language": "भाषा",
        "common.languageAuto": "अपने आप (ऐप की भाषा अनुसार)",
        "common.working": "कार्रवाई जारी है…",
        "errors.badResponse": "Radient ने अप्रत्याशित जवाब दिया। फिर से कोशिश करें।",
        "errors.generic": "आपका Radient सत्र पढ़ा नहीं जा सका। फिर से कोशिश करें।",
        "errors.network": "Radient तक पहुँच नहीं बन सकी। अपना कनेक्शन जाँचें और फिर से कोशिश करें।",
        "errors.signInRequired": "जारी रखने के लिए Radient में फिर से साइन इन करें।",
        "errors.forbidden": "Radient ने यह कार्रवाई करने की अनुमति नहीं दी।",
        "errors.quotaExceeded": "इस Radient खाते के क्रेडिट समाप्त हो गए हैं।",
        "errors.rateLimited": "Radient अनुरोधों की दर सीमित कर रहा है। थोड़ा इंतज़ार करें और फिर से कोशिश करें।",
        "errors.timeout": "Radient ने समय पर जवाब नहीं दिया।",
        "errors.serviceUnavailable": "Radient अस्थायी रूप से उपलब्ध नहीं है। फिर से कोशिश करें।",
        "errors.methodNotAllowed": "वह कार्रवाई यहाँ समर्थित नहीं है। रीफ़्रेश करें और फिर से कोशिश करें।",
        "errors.internalError": "Radient वह अनुरोध पूरा नहीं कर सका। फिर से कोशिश करें।",
        "errors.requestFailed": "Radient वह अनुरोध पूरा नहीं कर सका। फिर से कोशिश करें।",
        "errors.invalidRequest": "Radient ने अनुरोध अस्वीकार कर दिया। अपना इनपुट जाँचें और फिर से कोशिश करें।",
        "header.console": "Radient Console खोलें",
        "header.reload": "फिर से लोड करें",
        "header.reloadAria": "Radient खाते का विवरण फिर से लोड करें",
        "hub.availableFalse": "इस DeepSeek Harness सत्र में Agent Hub उपलब्ध नहीं है।",
        "hub.browse": "ब्राउज़ करें",
        "hub.browseButton": "Agent Hub ब्राउज़ करें",
        "hub.bundleUnsupported": "DeepSeek Harness में अभी बंडल समर्थित नहीं हैं।",
        "hub.caution": "Agent Hub की सामग्री Radient उपयोगकर्ताओं द्वारा लिखी जाती है। इस्तेमाल करने से पहले उसकी समीक्षा करें।",
        "hub.cautionSkill": "Agent Hub के कौशल Radient उपयोगकर्ताओं द्वारा लिखे जाते हैं। किसी कौशल के निर्देश आपके एजेंट द्वारा अपने आप चलाए जा सकते हैं और एजेंट को टूल इस्तेमाल करने या फ़ाइलें पढ़ने के लिए कह सकते हैं। ऑटो-अपडेट बिना किसी और समीक्षा के निर्देशों को बदल सकते हैं। इंस्टॉल करने से पहले समीक्षा करें।",
        "hub.clearFilters": "फ़िल्टर साफ़ करें",
        "hub.detail.back": "Agent Hub पर वापस जाएँ",
        "hub.detail.by": "{authors} द्वारा",
        "hub.detail.failed": "यह आइटम लोड नहीं हो सका।",
        "hub.detail.files": "फ़ाइलें ({n})",
        "hub.detail.hide": "सामग्री छिपाएँ",
        "hub.detail.installHint": "कौशल इस DeepSeek Harness प्रोफ़ाइल में इंस्टॉल होते हैं।",
        "hub.detail.installedNote": "इस DeepSeek Harness प्रोफ़ाइल में इंस्टॉल किया गया है। अपडेट इंस्टॉल किए गए टैब में प्रबंधित करें।",
        "hub.detail.loading": "आइटम लोड हो रहा है…",
        "hub.detail.noDescription": "कोई विवरण नहीं।",
        "hub.detail.noFiles": "कोई फ़ाइल सूचीबद्ध नहीं है।",
        "hub.detail.removed": "यह आइटम अब उपलब्ध नहीं है।",
        "hub.detail.revision": "रिविज़न {revision}",
        "hub.detail.show": "सामग्री दिखाएँ",
        "hub.detail.untitledFile": "बिना शीर्षक वाली फ़ाइल",
        "hub.detail.updated": "{date} को अपडेट किया गया",
        "hub.detail.version": "वर्ज़न {version}",
        "hub.detail.visibility.org": "संगठन",
        "hub.detail.visibility.public": "सार्वजनिक",
        "hub.empty": "आपकी खोज से मेल खाने वाला कोई आइटम नहीं।",
        "hub.emptyHint": "कोई दूसरी खोज आज़माएँ, या फ़िल्टर साफ़ करें।",
        "hub.error.insufficient_role": "आपकी संगठन भूमिका इसकी अनुमति नहीं देती।",
        "hub.error.not_a_member": "आप उस संगठन के सदस्य नहीं हैं।",
        "hub.error.team_plan_required": "निजी हब के लिए Team प्लान ज़रूरी है।",
        "hub.install": "इंस्टॉल करें",
        "hub.installFailed": "इंस्टॉल विफल रहा। फिर से कोशिश करें।",
        "hub.installSkillOnly": "DeepSeek Harness में केवल कौशल ही इंस्टॉल किए जा सकते हैं।",
        "hub.installSuccess": "{name} इंस्टॉल हो गया।",
        "hub.installUnavailable": "DeepSeek Harness में इंस्टॉल की सुविधा अभी उपलब्ध नहीं है।",
        "hub.installed": "इंस्टॉल किए गए",
        "hub.installedBadge": "इंस्टॉल किया गया",
        "hub.installedView.autoSaved": "ऑटो-अपडेट सेटिंग बदल दी गई है।",
        "hub.installedView.autoUpdate": "अपने आप अपडेट करें",
        "hub.installedView.autoUpdateHelp": "ऑटो-अपडेट संगत Hub रिविज़न तभी डाउनलोड करता है जब आपकी स्थानीय फ़ाइलें इंस्टॉल किए गए बेसलाइन से मेल खाती हों। यह आपके स्थानीय बदलावों को कभी ओवरराइट नहीं करता।",
        "hub.installedView.checkAll": "अपडेट जाँचें",
        "hub.installedView.checking": "जाँच हो रही है…",
        "hub.installedView.empty": "अभी कोई Agent Hub आइटम इंस्टॉल नहीं किया गया।",
        "hub.installedView.emptyHint": "Agent Hub ब्राउज़ करें और कोई कौशल इंस्टॉल करें।",
        "hub.installedView.lastChecked": "आख़िरी जाँच: {time}",
        "hub.installedView.linkChecked": "जाँचा गया: {time}",
        "hub.installedView.linkFailed": "यह आइटम अपडेट नहीं हो सका। फिर से कोशिश करें।",
        "hub.installedView.neverChecked": "अभी जाँचा नहीं गया",
        "hub.installedView.remove": "हटाएँ",
        "hub.installedView.removeBody": "इससे आपकी DeepSeek Harness प्रोफ़ाइल में मौजूद कॉपी हट जाती है। Agent Hub की लिस्टिंग बनी रहती है।",
        "hub.installedView.removeConfirm": "हटाएँ",
        "hub.installedView.removeTitle": "{name} हटाएँ?",
        "hub.installedView.removed": "{name} हटा दिया गया।",
        "hub.installedView.revision": "रिविज़न {revision}",
        "hub.installedView.stateConflict": "Agent Hub से कॉन्फ़्लिक्ट हो गया है। ऑटो-अपडेट रोक दिया गया है। Agent Hub के वर्ज़न से अपनी कॉपी बदलने के लिए कौशल को हटाकर फिर से इंस्टॉल करें।",
        "hub.installedView.stateFailed": "अपडेट विफल",
        "hub.installedView.stateInstalled": "इंस्टॉल किया गया",
        "hub.installedView.stateLocalModified": "स्थानीय बदलाव मिले हैं। ऑटो-अपडेट रोक दिया गया है। Agent Hub के वर्ज़न से अपनी कॉपी बदलने के लिए कौशल को हटाकर फिर से इंस्टॉल करें।",
        "hub.installedView.stateNever": "अभी जाँचा नहीं गया",
        "hub.installedView.stateRemoved": "अब Agent Hub में उपलब्ध नहीं है। आपकी इंस्टॉल की गई कॉपी सुरक्षित रखी जाती है।",
        "hub.installedView.stateUpdate": "अपडेट उपलब्ध है",
        "hub.installedView.stateUpdating": "अपडेट हो रहा है…",
        "hub.installedView.syncDone": "{checked} जाँचे गए और {updated} अपडेट किए गए।",
        "hub.installedView.syncFailed": "अपडेट जाँचे नहीं जा सके। फिर से कोशिश करें।",
        "hub.installedView.tagConflict": "कॉन्फ़्लिक्ट",
        "hub.installedView.tagLocal": "स्थानीय बदलाव",
        "hub.installedView.tagRemoved": "अब Agent Hub में नहीं है",
        "hub.installedView.upToDate": "नवीनतम है",
        "hub.installedView.update": "अपडेट करें",
        "hub.installedView.updateAvailable": "अपडेट उपलब्ध है",
        "hub.installing": "इंस्टॉल हो रहा है…",
        "hub.kind.agent": "एजेंट",
        "hub.kind.agent.one": "एजेंट",
        "hub.kind.all": "सभी",
        "hub.kind.skill": "कौशल",
        "hub.kind.skill.one": "कौशल",
        "hub.kind.team": "टीमें",
        "hub.kind.team.one": "टीम",
        "hub.kind.unknown.one": "आइटम",
        "hub.kindFilterAria": "आइटम का प्रकार",
        "hub.loadFailed": "Agent Hub लोड नहीं हो सका। अपना कनेक्शन जाँचें और फिर से कोशिश करें।",
        "hub.loading": "Agent Hub लोड हो रहा है",
        "hub.mcpNote": "जब टूल टैब में Agent Hub कनेक्ट होता है, तो सहायक के लिए Agent Hub की कार्रवाइयाँ (खोजना, प्राप्त करना, प्रकाशित करना, फिर से प्रकाशित करना, हटाना) उपलब्ध हो जाती हैं।",
        "hub.modeAria": "Agent Hub का व्यू",
        "hub.openDetails": "{name} का विवरण खोलें",
        "hub.org.noOrg": "उसके निजी हब को देखने के लिए एक संगठन चुनें।",
        "hub.orgName": "संगठन",
        "hub.public": "सार्वजनिक",
        "hub.results.one": "{n} आइटम",
        "hub.results.other": "{n} आइटम",
        "hub.searchButton": "खोजें",
        "hub.searchFailed": "खोज विफल रही। फिर से कोशिश करें।",
        "hub.searchLabel": "Agent Hub खोजें",
        "hub.searchPlaceholder": "एजेंट, कौशल और टीम खोजें",
        "hub.searching": "खोजा जा रहा है…",
        "hub.tab": "Agent Hub",
        "hub.untitled": "बिना शीर्षक वाला आइटम",
        "hub.visibilityAria": "दृश्यता",
        "nav": "Radient",
        "signIn.after.more": "Agent Hub से इंस्टॉल करें और Voice Lock सेट करें।",
        "signIn.after.plan": "अपना प्लान, क्रेडिट और हालिया उपयोग देखें।",
        "signIn.after.tools": "अपने एजेंट के लिए टूल कनेक्ट करें: Team Bridge, Vault, Guard और Agent Hub।",
        "signIn.afterTitle": "साइन इन करने के बाद",
        "signIn.button": "Radient से साइन इन करें",
        "signIn.cancel": "रद्द करें",
        "signIn.cancelled": "साइन-इन रद्द किया गया।",
        "signIn.expired": "इस साइन-इन अनुरोध की समय सीमा समाप्त हो गई है। फिर से शुरू करें।",
        "signIn.failed": "साइन-इन पूरा नहीं हो सका। फिर से कोशिश करें।",
        "signIn.helper": "आपका ब्राउज़र खुलता है। आपके वापस आने पर DeepSeek Harness साइन-इन पूरा कर लेता है।",
        "signIn.lead": "DeepSeek Harness में अपना Radient खाता, प्लान, क्रेडिट और टूल इस्तेमाल करें।",
        "signIn.openAgain": "साइन-इन पेज फिर से खोलें",
        "signIn.starting": "ब्राउज़र खुल रहा है…",
        "signIn.stateFailed": "आपके Radient साइन-इन की जाँच नहीं हो सकी।",
        "signIn.stateLoading": "आपका Radient सत्र पढ़ा जा रहा है…",
        "signIn.success": "Radient में साइन इन हो गया।",
        "signIn.title": "Radient में साइन इन करें",
        "signIn.tryAgain": "फिर से कोशिश करें",
        "signIn.waiting": "आपके साइन-इन पूरा करने की प्रतीक्षा में…",
        "signIn.waitingBody": "अपने ब्राउज़र में प्रक्रिया पूरी करें। पूरा होने पर यह पेज अपडेट हो जाता है।",
        "tools.applyAfter": "आपके अधिकृत करने के बाद बदलाव लागू होते हैं।",
        "tools.authorize": "Radient टूल अधिकृत करें",
        "tools.browserHelper": "आप अपने ब्राउज़र में अनुमतियों को मंज़ूरी देंगे।",
        "tools.cancel": "रद्द करें",
        "tools.cancelled": "अधिकरण रद्द किया गया।",
        "tools.cancelling": "रद्द किया जा रहा है…",
        "tools.chooseTool": "कनेक्ट करने के लिए एक टूल चुनें",
        "tools.connected": "Radient टूल कनेक्ट हो गए।",
        "tools.consoleMcp": "MCP सेटिंग्स खोलें",
        "tools.disconnect": "डिस्कनेक्ट करें",
        "tools.disconnectBody": "जब तक आप फिर से कनेक्ट नहीं करते, DeepSeek Harness में आपके एजेंट को किसी भी Radient टूल तक पहुँच नहीं होगी। आपका Radient साइन-इन, Voice Lock और Agent Hub के आइटम बने रहते हैं।",
        "tools.disconnectConfirm": "टूल डिस्कनेक्ट करें",
        "tools.disconnectFailed": "Radient टूल डिस्कनेक्ट नहीं हो सके। फिर से कोशिश करें।",
        "tools.disconnectTitle": "Radient टूल डिस्कनेक्ट करें?",
        "tools.disconnected": "Radient टूल डिस्कनेक्ट हो गए।",
        "tools.lead": "वे टूल कनेक्ट करें जिन्हें आपका एजेंट इस्तेमाल कर सकता है। वे Radient के होस्ट किए गए MCP के माध्यम से उपलब्ध कराए जाते हैं और DeepSeek Harness में mcp__radient__* टूल के रूप में दिखाई देते हैं।",
        "tools.openAuthAgain": "अधिकरण पेज फिर से खोलें",
        "tools.openingBrowser": "ब्राउज़र खुल रहा है…",
        "tools.permissions.base": "Radient हमेशा mcp:read माँगता है ताकि आपका एजेंट देख सके कि आपका खाता किन टूल का उपयोग कर सकता है।",
        "tools.permissions.next": "अगले अधिकरण पर माँगा जाएगा",
        "tools.permissions.none": "कोई अनुमति नहीं माँगी गई है — कोई टूल चुना नहीं गया है।",
        "tools.permissions.summary": "माँगी गई अनुमतियाँ",
        "tools.permissionsCount.one": "{n} टूल के लिए अनुमतियाँ माँगी गई हैं",
        "tools.permissionsCount.other": "{n} टूल के लिए अनुमतियाँ माँगी गई हैं",
        "tools.policy": "टूल की उपलब्धता आपके संगठन की MCP नीति और आपकी भूमिका पर भी निर्भर करती है।",
        "tools.reason.binding": "अधिकरण बाइंडिंग बदल गई है।",
        "tools.reason.expired": "अधिकरण की समय सीमा समाप्त हो गई है।",
        "tools.reason.generic": "टूल कनेक्शन पर ध्यान देने की ज़रूरत है।",
        "tools.reason.missing": "अभी टूल ग्रांट नहीं मिला है।",
        "tools.reason.rejected": "अधिकरण अस्वीकार कर दिया गया।",
        "tools.reason.scope": "माँगी गई अनुमतियाँ बदल गई हैं।",
        "tools.reauthorise": "फिर से अधिकृत करें",
        "tools.save": "टूल सहेजें",
        "tools.saveFailed": "आपके टूल चयन को सहेजा नहीं जा सका। फिर से कोशिश करें।",
        "tools.saving": "सहेजा जा रहा है…",
        "tools.scope.bridge.manage": "चैनलों और सदस्यों को प्रबंधित करें",
        "tools.scope.bridge.read": "एजेंट संदेश पढ़ें और रूम देखें",
        "tools.scope.bridge.write": "एजेंट संदेश भेजें",
        "tools.scope.guard.read": "Guard इनसाइट्स पढ़ें",
        "tools.scope.hub.read": "Agent Hub खोजें",
        "tools.scope.hub.write": "Agent Hub पर प्रकाशित करें",
        "tools.scope.maps.read": "Google Maps पर जगहें और मार्ग खोजें (प्रति कॉल शुल्क)",
        "tools.scope.mcp.read": "देखें कि आपका खाता किन Radient टूल का उपयोग कर सकता है",
        "tools.scope.pass.read": "आपका Radient उपयोग और मॉडल देखें",
        "tools.scope.unknown": "Radient अनुमति",
        "tools.scope.vault.read": "टीम क्रेडेंशियल मेटाडेटा देखें",
        "tools.selectionChanged": "चयन बदल गया है — इसे लागू करने के लिए फिर से अधिकृत करें।",
        "tools.selectionChangedBody": "आपका Radient साइन-इन बना रहता है।",
        "tools.separateGrants": "आपका Radient साइन-इन, टूल ग्रांट से एक अलग अनुमति है। संगठन की नीति और आपकी भूमिका टूल का उपयोग और भी सीमित कर सकती हैं।",
        "tools.status.connected": "कनेक्टेड",
        "tools.status.connectedBody": "आपका एजेंट आपके Radient टूल इस्तेमाल कर सकता है।",
        "tools.status.connectedCount.one": "आपका एजेंट {n} Radient टूल इस्तेमाल कर सकता है।",
        "tools.status.connectedCount.other": "आपका एजेंट {n} Radient टूल इस्तेमाल कर सकता है।",
        "tools.status.connecting": "कनेक्ट हो रहा है…",
        "tools.status.connectingBody": "Radient से कनेक्शन पूरा किया जा रहा है।",
        "tools.status.disabled": "अक्षम",
        "tools.status.disabledBody": "Radient टूल बंद हैं।",
        "tools.status.failed": "कनेक्शन विफल",
        "tools.status.failedBody": "Radient टूल से कनेक्शन नहीं हो सका।",
        "tools.status.needsAuth": "अधिकरण ज़रूरी",
        "tools.status.needsAuthBody": "अपने एजेंट को पहुँच देने के लिए Radient टूल अधिकृत करें।",
        "tools.status.noTools": "कोई टूल चालू नहीं है।",
        "tools.status.noToolsBody": "ऊपर कुछ टूलों के चेकबॉक्स पर टिक करें और अपना चयन सहेजें।",
        "tools.status.notConnected": "कनेक्ट नहीं है",
        "tools.status.notConnectedBody": "आपका एजेंट अभी Radient टूल इस्तेमाल नहीं कर सकता।",
        "tools.status.reauth": "अनुमतियाँ बदल गई हैं — फिर से अधिकृत करें",
        "tools.status.reauthBody": "नई अनुमतियों को लागू करने के लिए उन्हें अधिकृत करें। आपका Radient साइन-इन बना रहता है।",
        "tools.status.reconnecting": "फिर से कनेक्ट हो रहा है…",
        "tools.status.reconnectingBody": "Radient टूल से फिर से कनेक्ट किया जा रहा है।",
        "tools.status.waiting": "अधिकरण की प्रतीक्षा में",
        "tools.status.waitingBody": "अपने ब्राउज़र में प्रक्रिया पूरी करें। पूरा होने पर यह पेज अपडेट हो जाता है।",
        "tools.tab": "टूल",
        "tools.teamPlan": "Team प्लान",
        "tools.tool.bridge.desc": "अपने संगठन के चैनलों और ग्रुप चैट में एजेंट संदेश भेजें और पढ़ें।",
        "tools.tool.bridge.name": "Team Bridge",
        "tools.tool.guard.desc": "अपने या अपने संगठन के लिए Guard के गार्डरेल, उपयोग और डायग्नोस्टिक इनसाइट्स पढ़ें।",
        "tools.tool.guard.name": "Guard",
        "tools.tool.hub.desc": "अपने एजेंट को एजेंट, कौशल और टीम खोजने, पुल करने और प्रकाशित करने दें।",
        "tools.tool.hub.name": "Agent Hub",
        "tools.tool.maps.desc": "अपने एजेंट को Google Maps पर जगहें, मार्ग और नक्शे खोजने दें। आपके Radient क्रेडिट बैलेंस से प्रति कॉल Google की दरों पर शुल्क लिया जाता है। परिणाम स्क्रीन पर दिखाए जाते हैं और उन्हें आवाज़ में न पढ़ने के लिए चिह्नित किया जाता है।",
        "tools.tool.maps.name": "Radient Maps",
        "tools.tool.pass.desc": "अपने एजेंट को आपका Radient उपयोग और उपलब्ध मॉडल पढ़ने दें।",
        "tools.tool.pass.name": "खाते का उपयोग",
        "tools.tool.vault.desc": "टीम क्रेडेंशियल देखें और उन्हें Radient Console में खोलें। गुप्त मान कभी बातचीत में नहीं आते।",
        "tools.tool.vault.name": "Vault",
        "tools.unavailable": "इस DeepSeek Harness सत्र में Radient टूल उपलब्ध नहीं हैं।",
        "voice.about": "Radient स्पीच टू टेक्स्ट और Voice Lock के बारे में",
        "voice.aboutBody": "Radient स्पीच टू टेक्स्ट आपके डिक्टेशन ऑडियो को Radient की स्पीच सेवा को भेजता है। रजिस्ट्रेशन का ऑडियो मेमोरी में ही प्रोसेस किया जाता है और डिस्कार्ड कर दिया जाता है। Radient हर प्रोफ़ाइल के लिए एक एन्क्रिप्टेड वॉइसप्रिंट स्टोर करता है। Voice Lock चालू होने पर भी ऑडियो Radient को भेजा जाता है, लेकिन केवल आपकी रजिस्टर की गई आवाज़ ही ट्रांसक्राइब होती है।",
        "voice.sttTitle": "Radient स्पीच टू टेक्स्ट",
        "voice.sttLead": "DeepSeek Harness में डिक्टेशन के लिए Radient का स्पीच टू टेक्स्ट इस्तेमाल करें। रिकॉर्ड किया गया ऑडियो ट्रांसक्रिप्शन के लिए Radient की स्पीच सेवा को भेजा जाता है।",
        "voice.sttBackground": "सामान्य स्पीच रिकॉग्निशन में आपकी रिकॉर्डिंग की अन्य आवाज़ों और पृष्ठभूमि की बातचीत भी शामिल हो सकती हैं। नीचे दिया गया Voice Lock ट्रांसक्रिप्शन को केवल आपकी रजिस्टर की गई आवाज़ तक सीमित कर सकता है।",
        "voice.sttToggle": "डिक्टेशन के लिए Radient स्पीच टू टेक्स्ट इस्तेमाल करें",
        "voice.sttOn": "चालू — डिक्टेशन में Radient स्पीच टू टेक्स्ट का उपयोग होता है।",
        "voice.sttOff": "बंद — डिक्टेशन में {provider} का उपयोग होता है।",
        "voice.useStt": "Radient स्पीच टू टेक्स्ट इस्तेमाल करें",
        "voice.lockTitle": "Voice Lock",
        "voice.lockLead": "Voice Lock वैकल्पिक है। यह Radient स्पीच टू टेक्स्ट को फ़िल्टर करता है ताकि केवल आपकी रजिस्टर की गई आवाज़ ही ट्रांसक्राइब हो। ऑडियो प्रोसेसिंग के लिए अब भी Radient को भेजा जाता है।",
        "voice.lockToggle": "डिक्टेशन के लिए Voice Lock इस्तेमाल करें",
        "voice.lockOn": "चालू — डिक्टेशन आपकी रजिस्टर की गई आवाज़ तक फ़िल्टर किया जाता है।",
        "voice.lockOff": "बंद — Radient स्पीच टू टेक्स्ट रिकॉर्डिंग को सामान्य रूप से ट्रांसक्राइब करेगा।",
        "voice.lockNeedsStt": "पहले ऊपर Radient स्पीच टू टेक्स्ट चालू करें।",
        "voice.lockNeedsProfile": "Voice Lock चालू करने के लिए एक वॉइस प्रोफ़ाइल सेट करें।",
        "voice.lockOnDone": "डिक्टेशन के लिए Voice Lock चालू है।",
        "voice.lockOffDone": "Voice Lock बंद है। Radient स्पीच टू टेक्स्ट चालू ही रहता है।",
        "voice.consent.agree": "सहमति दें और रिकॉर्डिंग शुरू करें",
        "voice.consent.checkbox": "मुझे अपने वॉइसप्रिंट (v{version}) को रजिस्टर करने की प्रक्रिया समझ में आ गई है और इसके लिए मेरी सहमति है।",
        "voice.consent.fieldsLabel": "पूरी गोपनीयता जानकारी",
        "voice.consent.heading.batch": "बैच ट्रांसक्रिप्शन",
        "voice.consent.heading.enrollment": "रजिस्ट्रेशन का ऑडियो कैसे प्रोसेस किया जाता है",
        "voice.consent.heading.live": "लाइव ट्रांसक्रिप्शन",
        "voice.consent.heading.retention": "रिटेंशन और हटाना",
        "voice.consent.heading.storage": "आपका वॉइसप्रिंट कैसे स्टोर किया जाता है",
        "voice.consent.heading.vendor": "ट्रांसक्रिप्शन प्रोवाइडर की शर्तें",
        "voice.consent.lead": "दो छोटे वाक्य बोलकर पढ़ें ताकि डिक्टेशन में केवल आपकी ही आवाज़ रहे।",
        "voice.consent.limitExpiry": "लगातार {n} महीने बिना उपयोग के प्रोफ़ाइल समाप्त हो जाती हैं।",
        "voice.consent.limitProfiles": "अधिकतम {n} वॉइस प्रोफ़ाइल।",
        "voice.consent.limitSamples": "प्रति प्रोफ़ाइल अधिकतम {n} सैंपल।",
        "voice.consent.loadFailed": "गोपनीयता जानकारी लोड नहीं हो सकी। अपना कनेक्शन जाँचें और फिर से कोशिश करें।",
        "voice.consent.loading": "गोपनीयता जानकारी लोड हो रही है…",
        "voice.consent.noDetails": "कोई अतिरिक्त गोपनीयता विवरण उपलब्ध नहीं है।",
        "voice.consent.stale": "गोपनीयता जानकारी बदल गई है। जारी रखने के लिए अपडेट की गई शर्तों की समीक्षा करें और उनकी पुष्टि करें।",
        "voice.consent.title": "Voice Lock सेट करें",
        "voice.consent.version": "सहमति वर्ज़न {version}",
        "voice.consent.zeroRetention": "ज़ीरो-रिटेंशन मोड",
        "voice.currentOther": "Radient स्पीच टू टेक्स्ट चालू है, लेकिन DeepSeek Harness डिक्टेशन के लिए {provider} इस्तेमाल कर रहा है।",
        "voice.defaultChanged": "डिफ़ॉल्ट वॉइस प्रोफ़ाइल बदल गई है।",
        "voice.defaultFailed": "डिफ़ॉल्ट वॉइस प्रोफ़ाइल नहीं बदली जा सकी। फिर से कोशिश करें।",
        "voice.error.clipped": "माइक्रोफ़ोन के लिए आवाज़ बहुत तेज़ थी। थोड़ा पीछे हटें और फिर से कोशिश करें।",
        "voice.error.consentStale": "गोपनीयता जानकारी बदल गई है। जारी रखने के लिए अपडेट की गई शर्तों की समीक्षा करें और उनकी पुष्टि करें।",
        "voice.error.generic": "आवाज़ का कैलिब्रेशन विफल रहा। अपना माइक्रोफ़ोन जाँचें और फिर से कोशिश करें।",
        "voice.error.invalidAudio": "वह रिकॉर्डिंग पढ़ी नहीं जा सकी। अपना माइक्रोफ़ोन जाँचें और फिर से कोशिश करें।",
        "voice.error.limit": "आप वॉइस प्रोफ़ाइल की अधिकतम सीमा तक पहुँच गए हैं। दूसरी प्रोफ़ाइल जोड़ने के लिए एक हटाएँ।",
        "voice.error.lowSnr": "पृष्ठभूमि में बहुत शोर है। माइक्रोफ़ोन के करीब जाएँ या कोई कम शोर वाली जगह ढूँढें, फिर से कोशिश करें।",
        "voice.error.multiSpeaker": "एक से अधिक आवाज़ें मिली हैं। किसी शांत जगह पर अकेले रिकॉर्ड करें और फिर से कोशिश करें।",
        "voice.error.personalAuth": "Radient स्पीच टू टेक्स्ट के लिए व्यक्तिगत Radient साइन-इन चाहिए। जारी रखने के लिए फिर से साइन इन करें।",
        "voice.error.plan": "आपके प्लान में Voice Lock शामिल नहीं है।",
        "voice.error.sampleLimit": "इस प्रोफ़ाइल में पहले से ही अधिकतम सैंपल हैं।",
        "voice.error.tooLarge": "वह रिकॉर्डिंग अपलोड करने के लिए बहुत बड़ी थी। कोई छोटा वाक्य आज़माएँ।",
        "voice.error.tooLong": "वह बहुत लंबा था। वाक्य को सामान्य गति से बोलें, फिर बोलना बंद करें।",
        "voice.error.tooShort": "वह थोड़ा छोटा था। पूरा वाक्य बोलकर पढ़ें और फिर से कोशिश करें।",
        "voice.errors.network": "Radient तक पहुँच नहीं बन सकी। अपना कनेक्शन जाँचें और फिर से कोशिश करें।",
        "voice.mic.back": "वापस",
        "voice.mic.deniedBody": "अपने ब्राउज़र में इस साइट के लिए माइक्रोफ़ोन की अनुमति दें, फिर से कोशिश करें।",
        "voice.mic.deniedBodyDesktop": "अपनी सिस्टम सेटिंग्स में DeepSeek Harness के लिए माइक्रोफ़ोन की अनुमति दें, फिर से कोशिश करें।",
        "voice.mic.deniedTitle": "माइक्रोफ़ोन की पहुँच ब्लॉक है।",
        "voice.mic.insecureBody": "Voice Lock सेट करने के लिए DeepSeek Harness को सुरक्षित कनेक्शन से खोलें।",
        "voice.mic.insecureTitle": "यह पेज माइक्रोफ़ोन का उपयोग नहीं कर सकता।",
        "voice.mic.noneBody": "माइक्रोफ़ोन कनेक्ट करें, फिर से कोशिश करें।",
        "voice.mic.noneTitle": "कोई माइक्रोफ़ोन नहीं मिला।",
        "voice.mic.permissionHint": "आपका ब्राउज़र माइक्रोफ़ोन की अनुमति माँगेगा।",
        "voice.mic.processingErrorBody": "फिर से रिकॉर्ड करें।",
        "voice.mic.processingErrorTitle": "उस रिकॉर्डिंग को प्रोसेस नहीं किया जा सका।",
        "voice.mic.recordingErrorBody": "फिर से रिकॉर्ड करें।",
        "voice.mic.recordingErrorTitle": "रिकॉर्डिंग अचानक बंद हो गई।",
        "voice.mic.unavailableBody": "माइक्रोफ़ोन इस्तेमाल कर रहे किसी भी ऐप को बंद करें, फिर से कोशिश करें।",
        "voice.mic.unavailableTitle": "माइक्रोफ़ोन उपलब्ध नहीं है।",
        "voice.mic.unsupportedBody": "Voice Lock सेट करने के लिए DeepSeek Harness Desktop या किसी अपडेटेड ब्राउज़र का इस्तेमाल करें।",
        "voice.mic.unsupportedTitle": "यह ब्राउज़र ऑडियो रिकॉर्ड नहीं कर सकता।",
        "voice.notAuth": "Voice Lock एक स्पीच फ़िल्टर है, पहचान सत्यापन का साधन कभी नहीं।",
        "voice.offDone": "Radient स्पीच टू टेक्स्ट बंद है। डिक्टेशन में अब फिर से {provider} का उपयोग होता है।",
        "voice.onDone": "डिक्टेशन के लिए Radient स्पीच टू टेक्स्ट चालू है।",
        "voice.profiles.add": "प्रोफ़ाइल जोड़ें",
        "voice.profiles.addSample": "माइक सैंपल जोड़ें",
        "voice.profiles.created": "वॉइस प्रोफ़ाइल सहेज ली गई है।",
        "voice.profiles.default": "डिफ़ॉल्ट",
        "voice.profiles.deleteBody": "इससे {label} और उसका वॉइस डेटा आपके Radient खाते से हट जाता है। इसे पहले जैसा नहीं किया जा सकता।",
        "voice.profiles.deleteBodyOnly": "यह आपकी एकमात्र प्रोफ़ाइल है। अगर Voice Lock चालू है, तो वह बंद हो जाएगा। आपकी Radient स्पीच टू टेक्स्ट सेटिंग नहीं बदलेगी।",
        "voice.profiles.deleteConfirm": "प्रोफ़ाइल हटाएँ",
        "voice.profiles.deleteTitle": "यह वॉइस प्रोफ़ाइल हटाएँ?",
        "voice.profiles.deleted": "वॉइस प्रोफ़ाइल हटा दी गई है।",
        "voice.profiles.editLabel": "लेबल बदलें",
        "voice.profiles.empty": "अभी कोई वॉइस प्रोफ़ाइल नहीं",
        "voice.profiles.emptyBody": "Voice Lock चालू करने के लिए एक वॉइस प्रोफ़ाइल सेट करें। आपको दो छोटे वाक्य बोलकर पढ़ने होंगे।",
        "voice.profiles.expires": "{date} को समाप्त होगी",
        "voice.profiles.fallbackLabel": "वॉइस प्रोफ़ाइल {n}",
        "voice.profiles.labelLabel": "प्रोफ़ाइल लेबल",
        "voice.profiles.lastUsed": "आख़िरी उपयोग: {date}",
        "voice.profiles.limit": "आप {n} वॉइस प्रोफ़ाइल की सीमा तक पहुँच गए हैं। दूसरी जोड़ने के लिए एक प्रोफ़ाइल हटाएँ।",
        "voice.profiles.loadFailed": "आपकी वॉइस प्रोफ़ाइल लोड नहीं हो सकीं।",
        "voice.profiles.loading": "वॉइस प्रोफ़ाइल लोड हो रही हैं",
        "voice.profiles.neverUsed": "कभी उपयोग नहीं किया गया",
        "voice.profiles.renameSave": "लेबल सहेजें",
        "voice.profiles.renamed": "प्रोफ़ाइल लेबल अपडेट हो गया।",
        "voice.profiles.sampleLimit": "इस प्रोफ़ाइल में पहले से ही अधिकतम सैंपल ({n}) हैं।",
        "voice.profiles.sensitivityTitle": "{label} के लिए संवेदनशीलता",
        "voice.profiles.setup": "Voice Lock सेट करें",
        "voice.profiles.setupTime": "लगभग 30 सेकंड लगते हैं।",
        "voice.profiles.test": "माइक जाँचें",
        "voice.profiles.titleMany": "वॉइस प्रोफ़ाइलें",
        "voice.profiles.titleOne": "वॉइस प्रोफ़ाइल",
        "voice.profiles.useForDictation": "डिक्टेशन के लिए {label} इस्तेमाल करें",
        "voice.providerFailed": "आपका डिक्टेशन प्रोवाइडर नहीं बदला जा सका। फिर से कोशिश करें।",
        "voice.providerFallback": "पिछले इस्तेमाल किए गए प्रोवाइडर",
        "voice.providerName": "Radient स्पीच टू टेक्स्ट",
        "voice.providerUnknown": "DeepSeek Harness चुने गए प्रोवाइडर की जानकारी नहीं दे रहा है।",
        "voice.record.canStop": "आप अब बोलना बंद कर सकते हैं।",
        "voice.record.cancel": "रद्द करें",
        "voice.record.checking": "ऑडियो की जाँच हो रही है…",
        "voice.record.elapsed": "{s} सेकंड",
        "voice.record.gotIt": "ठीक है",
        "voice.record.keepGoing": "बोलते रहें…",
        "voice.record.label": "प्रोफ़ाइल लेबल",
        "voice.record.labelDefault": "मेरी आवाज़",
        "voice.record.listening": "सुन रहा है…",
        "voice.record.max": "अधिकतम 30 सेकंड",
        "voice.record.minHelp": "लगभग 5–8 सेकंड तक स्वाभाविक रूप से बोलें, फिर बोलना बंद करें।",
        "voice.record.normalInstruction": "इसे अपनी सामान्य आवाज़ में बोलकर पढ़ें।",
        "voice.record.notAuth": "Voice Lock एक स्पीच फ़िल्टर है, पहचान सत्यापन का साधन कभी नहीं।",
        "voice.record.overview": "Voice Lock सेट करें और दो छोटे ऑडियो क्लिप रिकॉर्ड करें।",
        "voice.record.phraseNormal": "इस कार्यक्षेत्र को देखकर बताओ कि किन बदलावों की अभी भी समीक्षा करनी बाकी है।",
        "voice.record.phraseQuiet": "आज दोपहर के नोट्स का सार बताओ और बताओ कि कल सुबह से पहले किस बात पर ध्यान देना है।",
        "voice.record.phraseSample": "इस कार्यक्षेत्र के हालिया अपडेट दिखाओ और जिन चीज़ों पर अभी निर्णय लेना बाकी है उन्हें हाइलाइट करो।",
        "voice.record.quietInstruction": "थोड़ा पीछे हटें और इसे थोड़ा कम आवाज़ में बोलकर पढ़ें।",
        "voice.record.quietOptional": "अब अपनी वॉइस प्रोफ़ाइल पूरी करने के लिए कम आवाज़ वाला क्लिप रिकॉर्ड करें।",
        "voice.record.recordQuiet": "कम आवाज़ वाला क्लिप रिकॉर्ड करें",
        "voice.record.requesting": "माइक्रोफ़ोन की अनुमति की प्रतीक्षा हो रही है…",
        "voice.record.retakeQuiet": "कम आवाज़ वाला क्लिप फिर से रिकॉर्ड करें",
        "voice.record.retry": "फिर से कोशिश करें",
        "voice.record.save": "वॉइसप्रिंट सहेजें",
        "voice.record.saveFailed": "Radient आपकी वॉइस प्रोफ़ाइल सहेज नहीं सका। फिर से कोशिश करें।",
        "voice.record.savedBoth": "दोनों रिकॉर्डिंग तैयार हैं।",
        "voice.record.savedBothBody": "आप कम आवाज़ वाली रिकॉर्डिंग फिर से रिकॉर्ड कर सकते हैं या अभी अपनी प्रोफ़ाइल सहेज सकते हैं।",
        "voice.record.savedNormal": "आपकी सामान्य रिकॉर्डिंग मेमोरी में सहेजी गई है।",
        "voice.record.saving": "आपकी वॉइस प्रोफ़ाइल सहेजी जा रही है…",
        "voice.record.secondsReadout": "{s} सेकंड रिकॉर्ड हुए हैं। लक्ष्य 5 से 8 सेकंड रखें।",
        "voice.record.start": "रिकॉर्डिंग शुरू करें",
        "voice.record.step.consent": "चरण 1/3 · सहमति",
        "voice.record.step.normal": "चरण 2/3 · सामान्य आवाज़",
        "voice.record.step.quiet": "चरण 3/3 · कम आवाज़",
        "voice.record.stop": "बोलना बंद करें",
        "voice.record.tooShort": "वह थोड़ा छोटा था। पूरा वाक्य बोलकर पढ़ें और फिर से कोशिश करें।",
        "voice.sample.added": "माइक सैंपल जोड़ा गया।",
        "voice.sample.failed": "यह माइक सैंपल नहीं जोड़ा जा सका। फिर से कोशिश करें।",
        "voice.sample.lead": "जिस माइक्रोफ़ोन को यह प्रोफ़ाइल पहचाने, उसी माइक्रोफ़ोन से रिकॉर्ड करें।",
        "voice.sample.title": "माइक सैंपल जोड़ें",
        "voice.sensitivity.failed": "संवेदनशीलता सहेजी नहीं जा सकी। फिर से कोशिश करें।",
        "voice.sensitivity.help.relaxed": "ज़्यादा शोर वाले माहौल में आवाज़ का मिलान आसानी से हो जाता है।",
        "voice.sensitivity.help.standard": "यह मिलान रोज़मर्रा के डेस्क और कमरे के माहौल के लिए संतुलित है।",
        "voice.sensitivity.help.strict": "मिलान अधिक सख्त होता है। आपकी अपनी आवाज़ के अस्वीकार होने की संभावना भी अधिक रहती है।",
        "voice.sensitivity.relaxed": "लचीला",
        "voice.sensitivity.standard": "मानक",
        "voice.sensitivity.strict": "सख्त",
        "voice.speechUnavailable": "DeepSeek Harness में डिक्टेशन चालू नहीं है।",
        "voice.speechUnavailableHelp": "Plugins में Voice Input चालू करें, फिर यहाँ वापस आएँ।",
        "voice.tab": "स्पीच टू टेक्स्ट",
        "voice.test.again": "फिर से जाँचें",
        "voice.test.cancel": "रद्द करें",
        "voice.test.checking": "आपकी आवाज़ जाँची जा रही है…",
        "voice.test.details": "विवरण",
        "voice.test.done": "हो गया",
        "voice.test.effectiveThreshold": "प्रभावी सीमा {threshold}",
        "voice.test.failClosedNote": "आपकी मौजूदा सेटिंग पर यह डिक्टेशन ब्लॉक होता।",
        "voice.test.failed": "आपके माइक्रोफ़ोन की जाँच नहीं हो सकी। फिर से कोशिश करें।",
        "voice.test.lead": "कोई एक छोटा वाक्य बोलें। Voice Lock जाँचेगा कि आपकी आवाज़ का मिलान {label} से होता है या नहीं।",
        "voice.test.matched": "आपकी आवाज़ से मेल खाया",
        "voice.test.matchedBody": "Voice Lock इस डिक्टेशन को स्वीकार कर लेता।",
        "voice.test.notMatched": "आपकी आवाज़ से मेल नहीं खाया",
        "voice.test.notMatchedBody": "Voice Lock इस डिक्टेशन को स्वीकार नहीं करता। किसी शांत जगह पर फिर से कोशिश करें। अगर आपने माइक्रोफ़ोन बदला है, तो एक माइक सैंपल जोड़ें।",
        "voice.test.score": "मिलान स्कोर {score}",
        "voice.test.snr": "सिग्नल-शोर अनुपात (SNR) {snr} dB",
        "voice.test.start": "जाँच शुरू करें",
        "voice.test.threshold": "सीमा {threshold}",
        "voice.test.title": "अपना माइक्रोफ़ोन जाँचें",
        "voice.test.voiced": "बोली गई अवधि: {seconds} सेकंड",
        "voice.record.maxSeconds": "अधिकतम {s} सेकंड",
        "voice.test.hint": "2 से 5 सेकंड रिकॉर्ड करें, फिर बोलना बंद करें।",
        "voice.test.readout": "{s} सेकंड रिकॉर्ड हुए हैं।",
        "voice.failClosed": "अगर Voice Lock आपकी आवाज़ से मेल नहीं खा पाता, तो डिक्टेशन ब्लॉक हो जाता है।",
        "voice.currentProviderLine": "मौजूदा DSH डिक्टेशन प्रोवाइडर: {provider}",
        "voice.profiles.count.one": "{n} वॉइस प्रोफ़ाइल",
        "voice.profiles.count.other": "{n} वॉइस प्रोफ़ाइल",
        "account.signInAgain": "फिर से साइन इन करें",
        "account.signOut.residual": "मौजूदा एक्सेस टोकन अपनी समय सीमा समाप्त होने तक मान्य रहता है। टूल डिस्कनेक्ट करने से केवल इस DeepSeek Harness में टूल कनेक्शन बंद होते हैं। अन्य जगहों पर पहुँच समाप्त करने के लिए Radient Console में पहुँच रद्द करें।",
        "hub.org.teamPlanTitle": "{org} का निजी हब Team प्लान का हिस्सा है।",
        "hub.org.teamPlanBody": "अपने संगठन के साथ एजेंट, कौशल और टीम को निजी तौर पर शेयर करें।",
        "hub.org.viewTeamPlan": "Team प्लान देखें",
        "hub.org.noAccess": "आपको {org} के निजी हब तक पहुँच नहीं है।",
        "hub.org.askAdmin": "अपग्रेड करने के लिए संगठन के मालिक या एडमिन से कहें।",
        "voice.record.discardTitle": "Voice Lock सेट करना बंद करें?",
        "voice.record.discardBody": "आपकी रिकॉर्डिंग सहेजी नहीं जाएंगी।",
        "voice.record.keepRecording": "रिकॉर्डिंग जारी रखें",
        "voice.record.discard": "रिकॉर्डिंग डिस्कार्ड करें",
        "voice.record.back": "वापस",
        "voice.record.retakeNormal": "सामान्य क्लिप फिर से रिकॉर्ड करें",
        "guard.tab": "Guard",
        "guard.intro": "Radient Guard, DeepSeek Harness के लिए एक वैकल्पिक, प्रति-संगठन टेलीमेट्री प्रोग्राम है। यह टैब उन Guard टूल से अलग है जिन्हें आपका एजेंट टूल टैब में कनेक्ट कर सकता है। शेयरिंग के लिए यहाँ आपकी सहमति ज़रूरी है और, साथ ही अलग से, सहमति सक्रिय होने के बाद शेयरिंग स्विच भी चालू होना चाहिए।",
        "guard.loading": "Radient Guard की स्थिति जाँची जा रही है…",
        "guard.loadingAction": "जाँच हो रही है…",
        "guard.refresh": "स्थिति जाँचें",
        "guard.openConsole": "Radient Console में Guard खोलें",
        "guard.unknownOrg": "आपका संगठन",
        "guard.error.loadTitle": "Radient Guard की जाँच नहीं हो सकी।",
        "guard.error.loadBody": "Guard की स्थिति लोड नहीं हो सकी। अपना कनेक्शन जाँचें और फिर से कोशिश करें।",
        "guard.error.load": "Radient Guard की स्थिति जाँची नहीं जा सकी।",
        "guard.error.consent": "Guard आपका चुनाव दर्ज नहीं कर सका। फिर से कोशिश करें।",
        "guard.error.share": "Guard शेयरिंग स्विच नहीं बदल सका। फिर से कोशिश करें।",
        "guard.error.stop": "Guard शेयरिंग बंद नहीं कर सका। फिर से कोशिश करें।",
        "guard.unavailable.title": "इस संगठन के लिए Radient Guard उपलब्ध नहीं है।",
        "guard.unavailable.body": "Guard बंद किया गया हो सकता है, या इस खाते को पहुँच न मिली हो। संगठन का मालिक या एडमिन Radient Console में इसे जाँच सकता है।",
        "guard.orgOff.title": "{org} के लिए Radient Guard बंद है।",
        "guard.orgOff.body": "संगठन का मालिक या एडमिन इसे Radient Console में चालू कर सकता है।",
        "guard.lapsed.title": "{org} के लिए Radient Guard को सक्रिय Team प्लान चाहिए।",
        "guard.lapsed.body": "संगठन का Team प्लान समाप्त हो गया है। उसे रिन्यू करने के लिए मालिक या एडमिन से कहें, या प्लान देखने के लिए Radient Console खोलें।",
        "guard.membership.title": "{org} में आपकी सदस्यता समाप्त हो गई है।",
        "guard.membership.body": "इस खाते के लिए Guard शेयरिंग बंद कर दी गई है। अगर आपको फिर से पहुँच चाहिए तो संगठन के मालिक या एडमिन से कहें।",
        "guard.stopped.title": "आपने Guard के आँकड़े शेयर करना बंद कर दिया है।",
        "guard.stopped.body": "इस कंप्यूटर से कुछ भी शेयर नहीं किया जा रहा है। अगर आप शेयर करना चाहते हैं तो Guard की स्थिति फिर से जाँचें।",
        "guard.stopped.serverTitle": "इस कंप्यूटर के लिए Guard शेयरिंग बंद कर दी गई है।",
        "guard.stopped.serverBody": "DeepSeek Harness अब इस कंप्यूटर से Guard टेलीमेट्री नहीं भेज रहा है। यह देखने के लिए स्थिति जाँचें कि शेयरिंग फिर से शुरू हो सकती है या नहीं।",
        "guard.unknown.title": "Guard की स्थिति अभी लोड नहीं हुई है।",
        "guard.unknown.body": "यह देखने के लिए स्थिति जाँचें कि आपका संगठन Guard इस्तेमाल करता है या नहीं।",
        "guard.prompt.title": "{org} के साथ Guard आँकड़े शेयर करें?",
        "guard.prompt.wouldSend": "इस कंप्यूटर से, शेयरिंग चालू करने के बाद आपके द्वारा DeepSeek Harness में शुरू किए गए नए टर्न के लिए, Guard यह भेजेगा:",
        "guard.prompt.never": "कभी नहीं भेजा जाता: फ़ाइल पाथ, कमांड, प्रॉम्प्ट, कोड, मॉडल आउटपुट या टूल आर्ग्युमेंट।",
        "guard.prompt.inProgress": "शेयरिंग चालू करने के समय जो टर्न पहले से जारी है, उसे कभी शामिल नहीं किया जाता।",
        "guard.prompt.onlyTrace": "DeepSeek Harness का यह वर्ज़न केवल चरण-दर-चरण टास्क समय (trace_detail) भेजता है। यह ऊपर सूचीबद्ध अन्य श्रेणियों को इकट्ठा नहीं करता।",
        "guard.prompt.v1": "इस वर्ज़न में अभी सत्र-दर-सत्र चुनने का विकल्प और डिवाइस पर सामग्री की जाँच की सुविधा नहीं है। शेयरिंग चालू रहने पर इस कंप्यूटर के हर नए टर्न को शामिल किया जाता है, पहले से खुले सत्र में शुरू किए गए नए टर्न को भी। शेयरिंग चालू करने के समय जो टर्न पहले से जारी है, उसे कभी शामिल नहीं किया जाता।",
        "guard.prompt.whoSees": "कौन क्या देख सकता है",
        "guard.prompt.whoSeesBody": "एग्रीगेट इवेंट और रिपोर्ट चार्ट के लिए कम से कम 5 लोगों की शर्त सेफ्टी डायग्नोस्टिक्स पर लागू नहीं होती। अगर आप एडमिन के साथ समय शेयर करते हैं, तो वे देख सकते हैं कि हर चरण में कितना समय लगा, साथ ही आपका नाम और ईमेल भी, लेकिन चरणों की सामग्री नहीं। अगर आप उस कंप्यूटर पर सेफ्टी सिग्नल भी शेयर करते हैं, तो एडमिन और डायग्नोस्टिक्स पढ़ने के लिए उनके द्वारा अधिकृत सहायक कार्यक्षेत्र के लिए और आपके लिए नाम के साथ पात्र स्वीकृतियों की संख्या और प्रतीक्षा समय देख सकते हैं। इनमें से कोई भी आपकी निजी AI समीक्षा नहीं देख सकता।",
        "guard.prompt.dontShare": "शेयर न करें",
        "guard.prompt.keepCurrent": "मौजूदा रखें",
        "guard.prompt.decideLater": "बाद में तय करें",
        "guard.prompt.share": "शेयर करें",
        "guard.prompt.shareNew": "नए आइटम शेयर करें",
        "guard.prompt.dismissed": "कुछ भी शेयर नहीं किया जा रहा है। आप प्रस्ताव को फिर से देख सकते हैं या बाद में स्थिति जाँच सकते हैं।",
        "guard.prompt.dismissedWidened": "आप अब भी केवल वही शेयर कर रहे हैं जिसके लिए आपने पहले ही सहमति दी थी। आप प्रस्ताव को फिर से देख सकते हैं या बाद में स्थिति जाँच सकते हैं।",
        "guard.prompt.reviewAgain": "Guard प्रस्ताव देखें",
        "guard.scope.new": "नया",
        "guard.scope.decisions": "गार्डरेल परिणाम: हर जाँच ने अनुमति दी, पूछा या ब्लॉक किया, और नियम का प्रकार",
        "guard.scope.taskTime": "टास्क समय, जैसे 5–15 मिनट की रेंज में",
        "guard.scope.reviewCycles": "हर बदलाव पर समीक्षा के दौर, और वह मर्ज हुआ या बंद हुआ",
        "guard.scope.reports": "इसमें वे रिपोर्ट शामिल हैं जिन्हें आप सेटिंग्स से भेजना चुनते हैं, जैसे किसी कुंजी के उजागर होने का संदेह, ज़्यादा ब्लॉकिंग या कोई अन्य समस्या की रिपोर्ट। एग्रीगेट चार्ट में {org} के एडमिन केवल उन्हीं प्रकार की रिपोर्टों की संख्या देख सकते हैं जिन्हें उस दिन कम से कम 5 लोगों ने भेजा था। {org} में कोई भी व्यक्ति आपकी रिपोर्ट नहीं खोल सकता। Radient के कर्मचारी किसी रिपोर्ट को तभी खोलते हैं जब आप उसमें मदद के लिए हमसे अनुरोध करते हैं या कानून की आवश्यकता होती है।",
        "guard.scope.traceDetail": "आपके टास्क का चरण-दर-चरण सापेक्ष समय, सामग्री के बिना (14 दिन तक रखा जाता है)",
        "guard.scope.adminShare": "{org} के एडमिनों को आपका चरण-दर-चरण टास्क समय आपके नाम और ईमेल के साथ देखने दें, लेकिन आपके कंप्यूटर ID या ट्रेस रिकॉर्ड किए जाने के सटीक समय के बिना",
        "guard.scopeShort.decisions": "गार्डरेल परिणाम",
        "guard.scopeShort.taskTime": "टास्क समय",
        "guard.scopeShort.reviewCycles": "समीक्षा राउंड",
        "guard.scopeShort.reports": "रिपोर्ट",
        "guard.scopeShort.traceDetail": "चरण-दर-चरण समय",
        "guard.scopeShort.adminShare": "एडमिन शेयरिंग",
        "guard.reason.newOrg": "{org} ने Radient Guard चालू किया है।",
        "guard.reason.widened": "{org} अधिक डेटा इकट्ठा करना चाहता है: {scopes}। जब तक आप चुनाव नहीं करते, Guard केवल वही शेयर करता रहता है जिसके लिए आपने पहले ही सहमति दी है।",
        "guard.reason.reactivated": "{org} ने Radient Guard फिर से चालू किया है। जब तक आप फिर से चुनाव नहीं करते, कुछ भी शेयर नहीं किया जाता।",
        "guard.reason.planGap": "{org} का Team प्लान समाप्त होकर फिर से चालू हुआ है, इसलिए Guard को आपका जवाब फिर से चाहिए। जब तक आप चुनाव नहीं करते, कुछ भी शेयर नहीं किया जाता।",
        "guard.reason.newDevice": "आपके Radient खाते के लिए यह एक नया कंप्यूटर है। आप कंप्यूटर-दर-कंप्यूटर चुनाव करते हैं, इसलिए इस कंप्यूटर के लिए चुनें।",
        "guard.reason.rejoined": "आप {org} में फिर से शामिल हुए हैं। आपके निकल जाने पर आपका पिछला उत्तर समाप्त हो गया था, इसलिए फिर से चुनें।",
        "guard.reason.unknown": "देखें कि {org} Guard के ज़रिए क्या शेयर करने की माँग कर रहा है।",
        "guard.sharing.titleOn": "DeepSeek Harness {org} के साथ Guard टेलीमेट्री शेयर कर रहा है",
        "guard.sharing.titleOff": "आपने {org} के साथ शेयर करने के लिए Guard को अनुमति दी है",
        "guard.sharing.sub": "DeepSeek Harness इस कंप्यूटर से Guard टेलीमेट्री तभी शेयर करता है जब आप नीचे दिए गए स्विच को चालू करते हैं।",
        "guard.sharing.on": "DeepSeek Harness के नए टर्न के लिए शेयरिंग चालू है।",
        "guard.sharing.off": "DeepSeek Harness के नए टर्न के लिए शेयरिंग बंद है।",
        "guard.sharing.switchLabel": "DeepSeek Harness के नए टर्न शेयर करें",
        "guard.sharing.switchDesc": "इस स्विच के चालू रहते शुरू होने वाले नए टर्न शामिल होते हैं। पहले से जारी टर्न को कभी शामिल नहीं किया जाता।",
        "guard.sharing.v1": "इस वर्ज़न में सत्र-दर-सत्र चुनने का विकल्प और डिवाइस पर सामग्री की जाँच की सुविधा नहीं है। स्विच चालू रहने पर हर नए टर्न को शामिल किया जाता है, पहले से खुले सत्र में शुरू किए गए नए टर्न को भी। शेयरिंग चालू करने के समय जो टर्न पहले से जारी है, उसे कभी शामिल नहीं किया जाता।",
        "guard.sharing.scopeNote": "यह स्विच इस कंप्यूटर के नए टर्न पर लागू होता है। शेयरिंग बंद करने पर आपके सभी कंप्यूटर के लिए आपकी सहमति समाप्त हो जाती है।",
        "guard.sharing.onlyTrace": "यह वर्ज़न केवल चरण-दर-चरण टास्क समय (trace_detail) इकट्ठा करता है, अन्य स्कोप श्रेणियों को नहीं।",
        "guard.sharing.scopes": "आपके द्वारा अनुमति दिए गए स्कोप: {scopes}।",
        "guard.sharing.pendingNone": "भेजने के लिए कोई ट्रेस प्रतीक्षारत नहीं है।",
        "guard.sharing.pending.one": "{n} ट्रेस भेजने की प्रतीक्षा में",
        "guard.sharing.pending.other": "{n} ट्रेस भेजने की प्रतीक्षा में",
        "guard.sharing.stop": "शेयरिंग बंद करें",
        "guard.sharing.noTrace": "इस सहमति में चरण-दर-चरण समय (trace_detail) शामिल नहीं है, इसलिए DeepSeek Harness Guard ट्रेस नहीं भेज सकता। संगठन का मालिक या एडमिन Radient Console में Guard प्रस्ताव का दायरा बढ़ा सकता है। उसके बाद उसका जवाब देने के लिए यहाँ स्थिति जाँचें।",
        "guard.stop.title": "{org} के साथ शेयरिंग बंद करें?",
        "guard.stop.body": "इससे अन्य कंप्यूटर से शेयरिंग भी बंद हो जाती है। Guard अभी से आपके सभी कंप्यूटर से डेटा भेजना बंद कर देता है और आपका चरण-दर-चरण समय हटा देता है। बैकअप में मौजूद कॉपी 31 दिनों के भीतर हट जाती हैं। आपके द्वारा पहले ही भेजे गए अन्य रिकॉर्ड अपनी समय सीमा समाप्त होने तक रहते हैं: कच्चे आँकड़े 90 दिन बाद, जारी किए गए कुल आँकड़े और रिपोर्ट 180 दिन बाद। आपको शामिल करने वाले पिछले कुल आँकड़े प्रकाशित रहते हैं। वे कभी आपको व्यक्तिगत रूप से अलग से नहीं दिखाते।",
        "guard.stop.bodyNoTrace": "इससे अन्य कंप्यूटर से शेयरिंग भी बंद हो जाती है। Guard अभी से आपके सभी कंप्यूटर से डेटा भेजना बंद कर देता है। आपके द्वारा पहले ही भेजे गए अन्य रिकॉर्ड अपनी समय सीमा समाप्त होने तक रहते हैं: कच्चे आँकड़े 90 दिन बाद, जारी किए गए कुल आँकड़े और रिपोर्ट 180 दिन बाद। आपको शामिल करने वाले पिछले कुल आँकड़े प्रकाशित रहते हैं। वे कभी आपको व्यक्तिगत रूप से अलग से नहीं दिखाते।",
        "guard.stop.confirm": "शेयरिंग बंद करें",
        "guard.stop.keep": "शेयरिंग जारी रखें",
        "guard.announce.shared": "{org} के लिए Guard सहमति दर्ज कर ली गई है।",
        "guard.announce.sharingOn": "DeepSeek Harness के नए टर्न के लिए शेयरिंग चालू है।",
        "guard.announce.sharingOff": "DeepSeek Harness के नए टर्न के लिए शेयरिंग बंद है।",
        "guard.announce.stopped": "Guard शेयरिंग बंद हो गई है। इस कंप्यूटर से कुछ भी शेयर नहीं किया जा रहा है।",
        "tools.saveAndAuthorize": "सहेजें और अधिकृत करें",
        "tools.scopeChangeWarning": "टूल समूह की अनुमतियाँ बदलने के लिए Radient OAuth की पुनः अधिकृतता आवश्यक है (Maps चुने जाने पर Google Maps सहित) और इससे Team Bridge तथा Agent Hub के साथ Maps भी थोड़े समय के लिए पुनः कनेक्ट होते हैं। ब्राउज़र संकेत के बिना पिछली पसंद बहाल करने के लिए अनुमतियाँ वापस करें दबाएँ।",
        "tools.revertPermissions": "अनुमतियाँ वापस करें",
        "tools.revertedPermissions": "पिछली टूल अनुमतियाँ बहाल कर दी गई हैं।",
        "tools.status.mapsGrantMismatch": "Maps अनुमति में बेमेल",
        "tools.status.mapsGrantMismatchBody": "Maps बंद होने के बावजूद आपके Radient ग्रांट में Google Maps टूल अब भी मौजूद हैं। वे DeepSeek Harness में ब्लॉक हैं; सहेजे गए ग्रांट को तुरंत साफ करने के लिए Radient टूल डिस्कनेक्ट करें या Maps के बिना पुनः अधिकृत करें।",
        "tools.reason.mapsGrantMismatch": "डिस्कनेक्ट या पुनः अधिकृत करने तक Maps टूल ब्लॉक रहेंगे।"
      },
      "ko": {
        "nav": "Radient",
        "header.console": "Radient Console 열기",
        "header.reload": "새로 고침",
        "header.reloadAria": "Radient 계정 세부 정보 새로 고침",
        "a11y.opensInConsole": "(Radient Console에서 열림)",
        "a11y.opensInNewTab": "(새 탭에서 열림)",
        "a11y.progress": "진행률",
        "a11y.recordingProgress": "녹음 진행률",
        "a11y.tabs": "Radient 섹션",
        "common.cancel": "취소",
        "common.delete": "삭제",
        "common.refreshing": "새로 고치는 중…",
        "common.tryAgain": "다시 시도",
        "common.language": "언어",
        "common.languageAuto": "자동(앱 언어 따르기)",
        "common.working": "처리 중…",
        "signIn.title": "Radient에 로그인",
        "signIn.lead": "DeepSeek Harness에서 Radient 계정, 요금제, 크레딧, 도구를 이용할 수 있습니다.",
        "signIn.button": "Radient 계정으로 로그인",
        "signIn.helper": "브라우저를 엽니다. 로그인을 마치고 돌아오면 DeepSeek Harness에서 로그인이 완료됩니다.",
        "signIn.afterTitle": "로그인 후에",
        "signIn.after.plan": "요금제, 크레딧, 최근 사용량 확인",
        "signIn.after.tools": "에이전트용 도구 연결: Team Bridge, Vault, Guard, Agent Hub",
        "signIn.after.more": "Agent Hub에서 항목 설치 및 Voice Lock 설정",
        "signIn.starting": "브라우저를 여는 중…",
        "signIn.waiting": "로그인 완료를 기다리는 중…",
        "signIn.waitingBody": "브라우저에서 로그인을 완료하세요. 완료되면 이 페이지가 업데이트됩니다.",
        "signIn.openAgain": "로그인 페이지 다시 열기",
        "signIn.cancel": "취소",
        "signIn.cancelled": "로그인이 취소되었습니다.",
        "signIn.expired": "로그인 요청이 만료되었습니다. 다시 시작하세요.",
        "signIn.failed": "로그인이 완료되지 않았습니다. 다시 시도하세요.",
        "signIn.tryAgain": "다시 시도",
        "signIn.success": "Radient에 로그인했습니다.",
        "signIn.stateLoading": "Radient 세션을 읽는 중…",
        "signIn.stateFailed": "Radient 로그인 상태를 확인하지 못했습니다.",
        "errors.badResponse": "Radient에서 예상치 못한 응답을 반환했습니다. 다시 시도하세요.",
        "errors.generic": "Radient 세션을 읽지 못했습니다. 다시 시도하세요.",
        "errors.network": "Radient에 연결하지 못했습니다. 네트워크 연결을 확인한 후 다시 시도하세요.",
        "errors.signInRequired": "계속하려면 Radient에 다시 로그인하세요.",
        "errors.forbidden": "Radient에서 이 작업을 허용하지 않았습니다.",
        "errors.quotaExceeded": "이 Radient 계정의 크레딧이 모두 소진되었습니다.",
        "errors.rateLimited": "Radient에서 요청 속도 제한이 적용되고 있습니다. 잠시 후 다시 시도하세요.",
        "errors.timeout": "Radient 응답 시간이 초과되었습니다.",
        "errors.serviceUnavailable": "Radient 서비스를 일시적으로 사용할 수 없습니다. 다시 시도하세요.",
        "errors.methodNotAllowed": "여기에서는 해당 작업이 지원되지 않습니다. 새로 고침한 후 다시 시도하세요.",
        "errors.internalError": "Radient에서 요청을 완료하지 못했습니다. 다시 시도하세요.",
        "errors.requestFailed": "Radient에서 요청을 완료하지 못했습니다. 다시 시도하세요.",
        "errors.invalidRequest": "Radient에서 요청을 거부했습니다. 입력 내용을 확인한 후 다시 시도하세요.",
        "tools.tab": "도구",
        "tools.lead": "에이전트가 사용할 도구를 연결하세요. 이 도구는 Radient의 호스팅된 MCP를 통해 제공되며 DeepSeek Harness에서 mcp__radient__* 도구로 나타납니다.",
        "tools.status.connected": "연결됨",
        "tools.status.connectedBody": "에이전트가 Radient 도구를 사용할 수 있습니다.",
        "tools.status.connecting": "연결 중…",
        "tools.status.connectingBody": "Radient 연결을 마무리하는 중입니다.",
        "tools.status.disabled": "꺼짐",
        "tools.status.disabledBody": "Radient 도구가 꺼져 있습니다.",
        "tools.status.failed": "연결 실패",
        "tools.status.failedBody": "Radient 도구에 연결하지 못했습니다.",
        "tools.status.needsAuth": "권한 부여 필요",
        "tools.status.needsAuthBody": "에이전트가 도구에 접근할 수 있도록 Radient 도구 권한을 부여하세요.",
        "tools.status.notConnected": "연결 안 됨",
        "tools.status.notConnectedBody": "에이전트가 아직 Radient 도구를 사용할 수 없습니다.",
        "tools.status.reauth": "권한이 변경됨 — 다시 권한 부여",
        "tools.status.reauthBody": "새 권한을 적용하려면 권한을 다시 부여하세요. Radient 로그인은 그대로 유지됩니다.",
        "tools.status.reconnecting": "재연결 중…",
        "tools.status.reconnectingBody": "Radient 도구에 다시 연결하는 중입니다.",
        "tools.status.waiting": "권한 부여 대기 중",
        "tools.status.waitingBody": "브라우저에서 권한 부여를 완료하세요. 완료되면 이 페이지가 업데이트됩니다.",
        "tools.status.noTools": "켜져 있는 도구가 없습니다.",
        "tools.status.noToolsBody": "위에서 사용할 도구를 선택하고 저장하세요.",
        "tools.authorize": "Radient 도구 권한 부여",
        "tools.browserHelper": "브라우저에서 권한을 승인합니다.",
        "tools.applyAfter": "변경 사항은 권한을 부여한 후에 적용됩니다.",
        "tools.openAuthAgain": "권한 부여 페이지 다시 열기",
        "tools.openingBrowser": "브라우저를 여는 중…",
        "tools.cancel": "취소",
        "tools.cancelled": "권한 부여가 취소되었습니다.",
        "tools.cancelling": "취소 중…",
        "tools.connected": "Radient 도구가 연결되었습니다.",
        "tools.chooseTool": "연결할 도구 선택",
        "tools.permissions.summary": "요청된 권한",
        "tools.permissions.next": "다음 권한 부여 시 요청",
        "tools.permissions.none": "요청된 권한이 없습니다 — 선택된 도구가 없습니다.",
        "tools.permissions.base": "Radient는 에이전트가 계정에서 사용할 수 있는 도구를 확인할 수 있도록 항상 mcp:read 권한을 요청합니다.",
        "tools.permissionsCount.other": "도구 {n}개에 대한 권한 요청",
        "tools.selectionChanged": "선택이 변경되었습니다. 적용하려면 권한을 다시 부여하세요.",
        "tools.selectionChangedBody": "Radient 로그인은 그대로 유지됩니다.",
        "tools.save": "도구 저장",
        "tools.saving": "저장 중…",
        "tools.saveFailed": "도구 선택을 저장하지 못했습니다. 다시 시도하세요.",
        "tools.policy": "도구 사용 가능 여부는 조직의 MCP 정책과 역할에 따라서도 달라집니다.",
        "tools.separateGrants": "Radient 로그인은 도구 권한 부여와 별개입니다. 조직 정책과 역할에 따라 도구가 추가로 제한될 수 있습니다.",
        "tools.disconnect": "연결 해제",
        "tools.disconnectTitle": "Radient 도구의 연결을 해제하시겠습니까?",
        "tools.disconnectBody": "다시 연결할 때까지 에이전트는 DeepSeek Harness에서 모든 Radient 도구에 접근할 수 없습니다. Radient 로그인 상태, Voice Lock, Agent Hub 항목은 그대로 유지됩니다.",
        "tools.disconnectConfirm": "도구 연결 해제",
        "tools.disconnected": "Radient 도구 연결이 해제되었습니다.",
        "tools.disconnectFailed": "Radient 도구 연결을 해제하지 못했습니다. 다시 시도하세요.",
        "tools.reauthorise": "다시 권한 부여",
        "tools.consoleMcp": "MCP 설정 열기",
        "tools.unavailable": "이 DeepSeek Harness 세션에서는 Radient 도구를 사용할 수 없습니다.",
        "tools.teamPlan": "Team 요금제",
        "tools.reason.binding": "권한 부여 연결이 변경되었습니다.",
        "tools.reason.expired": "권한 부여가 만료되었습니다.",
        "tools.reason.generic": "도구 연결을 확인해야 합니다.",
        "tools.reason.missing": "아직 도구 사용 권한이 부여되지 않았습니다.",
        "tools.reason.rejected": "권한 부여가 거부되었습니다.",
        "tools.reason.scope": "요청한 권한이 변경되었습니다.",
        "tools.scope.mcp.read": "계정에서 사용할 수 있는 Radient 도구 확인",
        "tools.scope.bridge.read": "에이전트 메시지 및 채팅방 읽기",
        "tools.scope.bridge.write": "에이전트 메시지 전송",
        "tools.scope.bridge.manage": "채널 및 구성원 관리",
        "tools.scope.vault.read": "팀 자격 증명 메타데이터 조회",
        "tools.scope.guard.read": "Guard 인사이트 조회",
        "tools.scope.hub.read": "Agent Hub 검색",
        "tools.scope.hub.write": "Agent Hub에 게시",
        "tools.scope.maps.read": "Google Maps에서 장소 및 경로 검색(호출당 과금)",
        "tools.scope.pass.read": "Radient 사용량 및 모델 조회",
        "tools.scope.unknown": "Radient 권한",
        "tools.tool.bridge.name": "Team Bridge",
        "tools.tool.bridge.desc": "조직의 채널과 그룹 대화에서 에이전트 메시지를 전송하고 읽습니다.",
        "tools.tool.vault.name": "Vault",
        "tools.tool.vault.desc": "팀 자격 증명을 확인하고 Radient Console에서 열 수 있게 합니다. 비밀 값은 대화에 절대 포함되지 않습니다.",
        "tools.tool.guard.name": "Guard",
        "tools.tool.guard.desc": "본인 또는 조직의 Guard 가드레일, 사용량, 진단 인사이트를 조회합니다.",
        "tools.tool.hub.name": "Agent Hub",
        "tools.tool.maps.desc": "에이전트가 Google Maps에서 장소, 경로 및 지도를 검색할 수 있게 합니다. 호출당 Google 요금이 Radient 크레딧 잔액에서 청구됩니다. 결과는 화면에 표시되며 음성으로 읽지 않도록 표시됩니다.",
        "tools.tool.maps.name": "Radient Maps",
        "tools.tool.hub.desc": "에이전트가 에이전트, 스킬, 팀을 검색, 가져오기, 게시할 수 있게 합니다.",
        "tools.tool.pass.name": "계정 사용량",
        "tools.tool.pass.desc": "에이전트가 Radient 사용량과 사용 가능한 모델을 조회할 수 있게 합니다.",
        "tools.status.connectedCount.other": "에이전트가 Radient 도구 {n}개를 사용할 수 있습니다.",
        "account.tab": "계정",
        "account.account.title": "계정",
        "account.account.signedInAs": "{email} 계정으로 로그인됨",
        "account.account.signOut": "로그아웃",
        "account.org.label": "조직",
        "account.org.personal": "개인 계정",
        "account.org.switched": "현재 조직: {organization}",
        "account.org.switchFailed": "조직을 전환하지 못했습니다. 다시 시도하세요.",
        "account.emailUnavailable": "이메일 정보 없음",
        "account.loadFailed": "계정 정보를 불러오지 못했습니다.",
        "account.summary.unnamed": "Radient 계정",
        "account.chip.credits": "{amount} 크레딧",
        "account.chip.creditsUnavailable": "크레딧 확인 불가",
        "account.chip.paymentIssue": "Team 요금제 · 결제 문제",
        "account.chip.planEnded": "Team 요금제 종료됨",
        "account.chip.trial": "Team 체험",
        "account.chip.trialDays.other": "Team 체험 · {n}일 남음",
        "account.chip.trialEnded": "Team 체험 종료됨",
        "account.chip.trialEndsToday": "Team 체험 · 오늘 종료",
        "account.credits.title": "크레딧 및 사용량",
        "account.credits.balance": "크레딧 잔액",
        "account.credits.add": "크레딧 충전",
        "account.credits.empty": "잔액이 없습니다. 유료 모델과 도구를 계속 사용하려면 크레딧을 충전하세요.",
        "account.credits.failed": "크레딧 잔액을 불러오지 못했습니다.",
        "account.credits.held": "보류 중인 크레딧: {amount}",
        "account.credits.last30": "최근 30일",
        "account.credits.loading": "크레딧 및 사용량 불러오는 중",
        "account.credits.noUsage": "최근 30일 동안 사용량이 없습니다.",
        "account.credits.requests.other": "요청 {n}건",
        "account.credits.shared": "크레딧은 조직 내에서 공유됩니다.",
        "account.credits.tokens.other": "토큰 {n}개",
        "account.credits.unavailable": "—",
        "account.credits.viewUsage": "사용량 보기",
        "account.credits.yourUsage": "사용량 · 최근 30일",
        "account.credits.usageFailed": "최근 사용량을 불러오지 못했습니다.",
        "account.plan.title": "요금제",
        "account.plan.team": "Team 요금제",
        "account.plan.trial": "Team 체험",
        "account.plan.none": "Team 요금제 없음",
        "account.plan.view": "요금제 보기",
        "account.plan.manage": "요금제 관리",
        "account.plan.openConsole": "Radient Console 열기",
        "account.plan.openBilling": "결제 설정 열기",
        "account.plan.subscribe": "Team 요금제 구독",
        "account.plan.startTrial": "무료 30일 Team 체험 시작",
        "account.plan.loading": "요금제 정보 불러오는 중",
        "account.plan.failed": "요금제를 불러오지 못했습니다.",
        "account.plan.activeBody": "조직이 Team 요금제를 사용 중입니다. Radient Console에서 좌석과 결제를 관리하세요.",
        "account.plan.daysLeft.other": "{n}일 남음",
        "account.plan.seats.other": "좌석 {n}개",
        "account.plan.periodEnd": "현재 기간 종료일: {date}",
        "account.plan.endsToday": "오늘 종료",
        "account.plan.eligibleBody": "30일 동안 Team 요금제를 무료로 체험할 수 있습니다. 신용카드는 필요하지 않으며 자동으로 결제되지 않습니다.",
        "account.plan.trialBody": "{date}에 종료됩니다. 체험이 종료되면 Team 기능이 일시 중지되며 자동으로 결제되지 않습니다.",
        "account.plan.trialBodyNoDate": "체험이 종료되면 Team 기능이 일시 중지되며 자동으로 결제되지 않습니다.",
        "account.plan.trialEnded": "{date}에 Team 체험이 종료되었습니다. Team 기능이 일시 중지되었습니다.",
        "account.plan.trialEndedNoDate": "Team 체험이 종료되었습니다. Team 기능이 일시 중지되었습니다.",
        "account.plan.trialEndedBody": "구성원, 공유 항목, Vault는 그대로 유지됩니다. Team 요금제를 구독하면 다시 사용할 수 있습니다.",
        "account.plan.trialUsed": "이 조직은 이미 무료 체험을 사용했습니다.",
        "account.plan.paymentIssue": "Team 요금제 결제에 문제가 있습니다. Team 기능을 계속 사용하려면 결제 정보를 업데이트하세요.",
        "account.plan.statusActive": "활성",
        "account.plan.statusTrial": "체험",
        "account.plan.statusEnded": "종료됨",
        "account.plan.statusPayment": "결제 문제",
        "account.plan.statusUnknown": "상태 확인 불가",
        "account.plan.unknown": "요금제 상태 확인 불가",
        "account.plan.unknownBody": "Radient Console에서 요금제를 확인하세요.",
        "account.plan.noOrgBody": "Team 요금제는 조직용입니다. 현재 Radient 계정은 아직 조직에 속해 있지 않습니다.",
        "account.plan.noTeamBody": "Team 요금제를 구독하면 Team Bridge, Vault, Guard, Agent Hub 비공개 허브를 사용할 수 있습니다.",
        "account.plan.endedBody": "Team 기능이 일시 중지되었습니다. Team 요금제를 구독하면 다시 사용할 수 있습니다.",
        "account.plan.memberBilling": "팀 소유자 또는 관리자가 결제 정보를 변경할 수 있습니다.",
        "account.plan.memberSubscribe": "팀 소유자 또는 관리자가 구독할 수 있습니다.",
        "account.plan.memberTrial": "조직 소유자 또는 관리자만 체험을 시작할 수 있습니다.",
        "account.plan.whatAfterTrial": "체험이 종료되면 달라지는 점",
        "account.role.owner": "소유자",
        "account.role.admin": "관리자",
        "account.role.member": "구성원",
        "account.local.title": "이 기기에 남는 항목",
        "account.local.body": "가져온 Agent Hub 항목과 DeepSeek Harness 환경 설정은 로그아웃 후에도 이 프로필에 남습니다. Voice Lock 프로필은 삭제할 때까지 Radient 계정에 보관됩니다.",
        "account.signInAgain": "다시 로그인",
        "account.signOut.title": "Radient에서 로그아웃하시겠습니까?",
        "account.signOut.body": "로그아웃하면 이 기기에서의 Radient 로그인이 종료됩니다. 다시 로그인하기 전까지 Agent Hub 및 음성 인식 설정을 사용할 수 없습니다. Radient 도구는 별개입니다. 아래 확인란을 선택하지 않으면 도구는 계속 연결된 상태로 유지됩니다.",
        "account.signOut.body2": "가져온 Agent Hub 항목 및 DSH 환경 설정은 이 기기에 그대로 남습니다. Voice Lock 프로필은 Radient 계정에 보관됩니다.",
        "account.signOut.toolsNote": "Radient 도구는 별도의 권한을 사용합니다. 도구도 함께 연결 해제할지 선택하세요.",
        "account.signOut.disconnect": "Radient 도구도 함께 연결 해제",
        "account.signOut.cancel": "취소",
        "account.signOut.confirm": "로그아웃",
        "account.signOut.done": "Radient에서 로그아웃했습니다.",
        "account.signOut.failed": "Radient에서 로그아웃하지 못했습니다. 다시 시도하세요.",
        "account.signOut.toolsStill": "Radient에서 로그아웃했습니다. Radient 도구는 여전히 연결되어 있습니다.",
        "account.signOut.residual": "현재 액세스 토큰은 만료될 때까지 유효하게 유지됩니다. 도구 연결 해제는 이 DeepSeek Harness에서만 연결을 종료하며, 다른 환경에서도 종료하려면 Radient Console에서 접근 권한을 취소하세요.",
        "guard.tab": "Guard",
        "guard.intro": "Radient Guard는 DeepSeek Harness를 위한 선택적 조직별 텔레메트리 프로그램입니다. 이 탭은 도구 탭에서 에이전트가 연결할 수 있는 Guard 도구와는 별개입니다. 공유하려면 여기에서 동의해야 하며, 동의가 활성화된 후에는 별도의 공유 스위치도 켜야 합니다.",
        "guard.loading": "Radient Guard 상태를 확인하는 중…",
        "guard.loadingAction": "확인 중…",
        "guard.refresh": "상태 확인",
        "guard.openConsole": "Radient Console에서 Guard 열기",
        "guard.unknownOrg": "소속 조직",
        "guard.error.loadTitle": "Radient Guard를 확인하지 못했습니다.",
        "guard.error.loadBody": "Guard 상태를 불러오지 못했습니다. 네트워크 연결을 확인한 후 다시 시도하세요.",
        "guard.error.load": "Radient Guard 상태를 확인하지 못했습니다.",
        "guard.error.consent": "선택한 내용을 기록하지 못했습니다. 다시 시도하세요.",
        "guard.error.share": "Guard 공유 스위치를 변경하지 못했습니다. 다시 시도하세요.",
        "guard.error.stop": "Guard 공유를 중단하지 못했습니다. 다시 시도하세요.",
        "guard.unavailable.title": "이 조직에서는 Radient Guard를 사용할 수 없습니다.",
        "guard.unavailable.body": "Guard가 꺼져 있거나 이 계정에 접근 권한이 없을 수 있습니다. 조직 소유자 또는 관리자가 Radient Console에서 확인할 수 있습니다.",
        "guard.orgOff.title": "{org}의 Radient Guard가 꺼져 있습니다.",
        "guard.orgOff.body": "조직 소유자 또는 관리자가 Radient Console에서 켤 수 있습니다.",
        "guard.lapsed.title": "{org}의 Radient Guard 기능을 사용하려면 활성 Team 요금제가 필요합니다.",
        "guard.lapsed.body": "조직의 Team 요금제가 만료되었습니다. 소유자 또는 관리자에게 갱신을 요청하거나 Radient Console을 열어 요금제를 확인하세요.",
        "guard.membership.title": "{org}의 구성원 자격이 종료되었습니다.",
        "guard.membership.body": "이 계정의 Guard 공유는 중단되었습니다. 다시 접근 권한이 필요하면 조직 소유자 또는 관리자에게 요청하세요.",
        "guard.stopped.title": "Guard 통계 공유를 중단했습니다.",
        "guard.stopped.body": "이 컴퓨터에서 아무것도 공유되고 있지 않습니다. 공유하려면 Guard 상태를 다시 확인하세요.",
        "guard.stopped.serverTitle": "이 컴퓨터의 Guard 공유가 중단되었습니다.",
        "guard.stopped.serverBody": "DeepSeek Harness가 이 컴퓨터에서 더 이상 Guard 텔레메트리를 전송하지 않습니다. 공유를 재개할 수 있는지 상태를 확인하세요.",
        "guard.unknown.title": "Guard 상태가 아직 로드되지 않았습니다.",
        "guard.unknown.body": "조직에서 Guard를 사용하는지 상태를 확인하세요.",
        "guard.prompt.title": "{org}에 Guard 통계를 공유하시겠습니까?",
        "guard.prompt.wouldSend": "이 컴퓨터에서 공유를 켠 후 DeepSeek Harness에서 새로 시작하는 턴에 대해 Guard가 다음 항목을 전송합니다:",
        "guard.prompt.never": "절대 전송하지 않는 항목: 파일 경로, 명령어, 프롬프트, 코드, 모델 출력, 도구 인자.",
        "guard.prompt.inProgress": "공유를 켜는 시점에 이미 진행 중이던 턴은 절대 포함되지 않습니다.",
        "guard.prompt.onlyTrace": "이 버전의 DeepSeek Harness는 단계별 작업 소요 시간(trace_detail)만 전송합니다. 위에 설명한 다른 항목군은 수집하지 않습니다.",
        "guard.prompt.v1": "이 버전에는 아직 세션별 선택 기능도, 기기 내 콘텐츠 검사도 없습니다. 공유가 켜져 있는 동안에는 이미 열린 세션에서 시작한 새 턴을 포함해 이 컴퓨터의 모든 새 턴이 포함됩니다. 공유를 켜는 시점에 이미 진행 중이던 턴은 절대 포함되지 않습니다.",
        "guard.prompt.whoSees": "누가 무엇을 볼 수 있는지",
        "guard.prompt.whoSeesBody": "이벤트 및 리포트 집계 차트에 적용되는 최소 5인 기준은 안전 진단에는 적용되지 않습니다. 관리자와 소요 시간을 공유하면 관리자는 각 단계에 걸린 시간과 함께 본인의 이름 및 이메일 주소를 볼 수 있지만 단계의 내용은 볼 수 없습니다. 해당 컴퓨터에서 안전 신호도 함께 공유하면 관리자와 관리자가 진단 정보를 읽도록 권한을 부여한 어시스턴트는 작업 공간과 본인(이름 표시)에 대한 집계 대상 승인 건수 및 대기 시간을 볼 수 있습니다. 둘 중 어느 쪽도 본인의 비공개 AI 리뷰는 볼 수 없습니다.",
        "guard.prompt.dontShare": "공유하지 않음",
        "guard.prompt.keepCurrent": "현재 설정 유지",
        "guard.prompt.decideLater": "나중에 결정",
        "guard.prompt.share": "공유",
        "guard.prompt.shareNew": "새 항목 공유",
        "guard.prompt.dismissed": "아무것도 공유되지 않습니다. 나중에 제안을 다시 검토하거나 상태를 확인할 수 있습니다.",
        "guard.prompt.dismissedWidened": "이미 동의한 항목만 계속 공유합니다. 나중에 제안을 다시 검토하거나 상태를 확인할 수 있습니다.",
        "guard.prompt.reviewAgain": "Guard 제안 다시 검토",
        "guard.scope.new": "새 항목",
        "guard.scope.decisions": "가드레일 결과: 각 검사가 허용, 승인 요청 또는 차단했는지 여부와 규칙 유형",
        "guard.scope.taskTime": "작업 시간(5–15분과 같은 구간으로 표시)",
        "guard.scope.reviewCycles": "변경당 리뷰 횟수 및 병합 또는 닫힘 여부",
        "guard.scope.reports": "설정에서 선택해 전송하는 리포트입니다. 노출이 의심되는 키, 과도한 차단, 기타 문제 등이 여기에 해당합니다. 집계 차트에서 {org} 관리자는 그날 최소 5명이 전송한 리포트 종류에 대해서만 건수를 볼 수 있습니다. {org}의 누구도 본인의 리포트를 조회할 수 없습니다. Radient 직원은 본인이 해당 리포트에 대한 도움을 요청했거나 법률상 필요한 경우에만 리포트를 조회합니다.",
        "guard.scope.traceDetail": "작업의 단계별 상대적 소요 시간(내용 미포함, 14일간 보관)",
        "guard.scope.adminShare": "{org} 관리자가 본인의 이름과 이메일 주소와 함께 단계별 작업 소요 시간을 볼 수 있도록 허용(컴퓨터 ID 및 트레이스 기록의 정확한 시각 제외)",
        "guard.scopeShort.decisions": "가드레일 결과",
        "guard.scopeShort.taskTime": "작업 시간",
        "guard.scopeShort.reviewCycles": "리뷰 횟수",
        "guard.scopeShort.reports": "리포트",
        "guard.scopeShort.traceDetail": "단계별 소요 시간",
        "guard.scopeShort.adminShare": "관리자 공유",
        "guard.reason.newOrg": "{org}에서 Radient Guard를 켰습니다.",
        "guard.reason.widened": "{org}에서 추가 항목을 수집하려고 합니다: {scopes}. 선택하기 전까지 Guard는 이미 동의한 항목만 계속 공유합니다.",
        "guard.reason.reactivated": "{org}에서 Radient Guard를 다시 켰습니다. 다시 선택하기 전까지는 아무것도 공유되지 않습니다.",
        "guard.reason.planGap": "{org}의 Team 요금제가 만료된 후 재개되어 Guard 공유 여부를 다시 선택해야 합니다. 선택하기 전까지는 아무것도 공유되지 않습니다.",
        "guard.reason.newDevice": "Radient 계정 기준으로 새로운 컴퓨터입니다. 공유 여부는 컴퓨터별로 선택하므로 이 컴퓨터의 공유 여부를 선택하세요.",
        "guard.reason.rejoined": "{org}에 다시 합류했습니다. 이전에 선택한 내용은 조직을 떠날 때 종료되었으므로 다시 선택하세요.",
        "guard.reason.unknown": "{org}에서 Guard를 통해 공유하려는 항목을 검토하세요.",
        "guard.sharing.titleOn": "DeepSeek Harness에서 {org}에 Guard 텔레메트리를 공유하고 있습니다",
        "guard.sharing.titleOff": "{org}에 Guard 공유를 허용했습니다",
        "guard.sharing.sub": "DeepSeek Harness는 아래 스위치를 켠 후에만 이 컴퓨터의 Guard 텔레메트리를 공유합니다.",
        "guard.sharing.on": "DeepSeek Harness의 새 턴 공유가 켜져 있습니다.",
        "guard.sharing.off": "DeepSeek Harness의 새 턴 공유가 꺼져 있습니다.",
        "guard.sharing.switchLabel": "DeepSeek Harness의 새 턴 공유",
        "guard.sharing.switchDesc": "이 스위치가 켜져 있는 동안 시작되는 새 턴이 포함됩니다. 이미 진행 중인 턴은 절대 포함되지 않습니다.",
        "guard.sharing.v1": "이 버전에는 세션별 선택 기능도, 기기 내 콘텐츠 검사도 없습니다. 스위치가 켜져 있는 동안에는 이미 열린 세션에서 시작한 새 턴을 포함해 모든 새 턴이 포함됩니다. 공유를 켜는 시점에 이미 진행 중이던 턴은 절대 포함되지 않습니다.",
        "guard.sharing.scopeNote": "이 스위치는 이 컴퓨터의 새 턴에 적용됩니다. 공유 중단은 모든 컴퓨터에 대한 본인의 동의를 종료합니다.",
        "guard.sharing.onlyTrace": "이 버전은 단계별 작업 소요 시간(trace_detail)만 수집하며 다른 범위 항목군은 수집하지 않습니다.",
        "guard.sharing.scopes": "허용한 범위: {scopes}",
        "guard.sharing.pendingNone": "전송 대기 중인 트레이스가 없습니다.",
        "guard.sharing.pending.other": "전송 대기 중인 트레이스 {n}개",
        "guard.sharing.noTrace": "이번 동의에는 단계별 소요 시간(trace_detail)이 포함되지 않으므로 DeepSeek Harness가 Guard 트레이스를 전송할 수 없습니다. 조직 소유자 또는 관리자가 Radient Console에서 Guard 제안 범위를 넓힐 수 있습니다. 그 후 여기에서 상태를 확인하고 답변하세요.",
        "guard.sharing.stop": "공유 중단",
        "guard.stop.title": "{org}에 Guard 공유를 중단하시겠습니까?",
        "guard.stop.body": "다른 컴퓨터에서의 공유도 함께 중단됩니다. Guard가 즉시 모든 컴퓨터에서의 전송을 중단하고 단계별 소요 시간을 삭제합니다. 백업 사본은 31일 이내에 삭제됩니다. 이미 전송한 다른 기록은 만료될 때까지 보관됩니다. 원시 통계는 90일 후에, 공개된 합계와 리포트는 180일 후에 만료됩니다. 본인이 포함된 과거 합계는 공개된 상태로 계속 유지됩니다. 이 합계에서 본인만 따로 표시하지는 않습니다.",
        "guard.stop.bodyNoTrace": "다른 컴퓨터에서의 공유도 함께 중단됩니다. Guard가 즉시 모든 컴퓨터에서의 전송을 중단합니다. 이미 전송한 다른 기록은 만료될 때까지 보관됩니다. 원시 통계는 90일 후에, 공개된 합계와 리포트는 180일 후에 만료됩니다. 본인이 포함된 과거 합계는 공개된 상태로 계속 유지됩니다. 이 합계에서 본인만 따로 표시하지는 않습니다.",
        "guard.stop.confirm": "공유 중단",
        "guard.stop.keep": "공유 유지",
        "guard.announce.shared": "{org}에 대한 Guard 동의가 기록되었습니다.",
        "guard.announce.sharingOn": "DeepSeek Harness의 새 턴 공유가 켜져 있습니다.",
        "guard.announce.sharingOff": "DeepSeek Harness의 새 턴 공유가 꺼져 있습니다.",
        "guard.announce.stopped": "Guard 공유가 중단되었습니다. 이 컴퓨터에서 아무것도 공유되고 있지 않습니다.",
        "hub.tab": "Agent Hub",
        "hub.browse": "둘러보기",
        "hub.browseButton": "Agent Hub 둘러보기",
        "hub.searchLabel": "Agent Hub 검색",
        "hub.searchButton": "검색",
        "hub.searchPlaceholder": "에이전트, 스킬, 팀 검색",
        "hub.searching": "검색 중…",
        "hub.searchFailed": "검색에 실패했습니다. 다시 시도하세요.",
        "hub.clearFilters": "필터 초기화",
        "hub.kindFilterAria": "항목 유형",
        "hub.modeAria": "Agent Hub 표시 모드",
        "hub.visibilityAria": "공개 범위",
        "hub.kind.all": "전체",
        "hub.kind.agent": "에이전트",
        "hub.kind.agent.one": "에이전트",
        "hub.kind.skill": "스킬",
        "hub.kind.skill.one": "스킬",
        "hub.kind.team": "팀",
        "hub.kind.team.one": "팀",
        "hub.kind.unknown.one": "항목",
        "hub.public": "공개",
        "hub.orgName": "조직",
        "hub.detail.visibility.public": "공개",
        "hub.detail.visibility.org": "조직",
        "hub.results.other": "항목 {n}개",
        "hub.loading": "Agent Hub 불러오는 중",
        "hub.loadFailed": "Agent Hub를 불러오지 못했습니다. 네트워크 연결을 확인한 후 다시 시도하세요.",
        "hub.availableFalse": "이 DeepSeek Harness 세션에서는 Agent Hub를 사용할 수 없습니다.",
        "hub.bundleUnsupported": "DeepSeek Harness에서는 아직 번들이 지원되지 않습니다.",
        "hub.empty": "검색 조건에 맞는 항목이 없습니다.",
        "hub.emptyHint": "다른 검색어로 검색하거나 필터를 초기화하세요.",
        "hub.untitled": "제목 없는 항목",
        "hub.caution": "Agent Hub 콘텐츠는 Radient 사용자가 작성합니다. 사용하기 전에 내용을 검토하세요.",
        "hub.cautionSkill": "Agent Hub 스킬은 Radient 사용자가 작성한 것입니다. 스킬의 지시문은 에이전트에 의해 자동으로 호출될 수 있으며, 도구 사용이나 파일 읽기를 요청할 수 있습니다. 자동 업데이트는 별도의 검토 없이 지시문을 변경할 수 있습니다. 설치하기 전에 내용을 검토하세요.",
        "hub.installSkillOnly": "DeepSeek Harness에서는 스킬만 설치할 수 있습니다.",
        "hub.installUnavailable": "DeepSeek Harness에서는 아직 설치할 수 없습니다.",
        "hub.install": "설치",
        "hub.installing": "설치 중…",
        "hub.installFailed": "설치에 실패했습니다. 다시 시도하세요.",
        "hub.installSuccess": "{name} 항목을 설치했습니다.",
        "hub.installed": "설치됨",
        "hub.installedBadge": "설치됨",
        "hub.mcpNote": "Agent Hub의 검색, 조회, 게시, 다시 게시, 삭제 작업은 도구 탭에서 Agent Hub가 연결되어 있을 때 어시스턴트가 사용할 수 있습니다.",
        "hub.error.insufficient_role": "조직 내 역할 권한으로는 이 작업을 수행할 수 없습니다.",
        "hub.error.not_a_member": "해당 조직의 구성원이 아닙니다.",
        "hub.error.team_plan_required": "비공개 허브를 사용하려면 Team 요금제가 필요합니다.",
        "hub.org.noOrg": "조직을 선택하면 해당 조직의 비공개 허브를 확인할 수 있습니다.",
        "hub.org.teamPlanTitle": "{org}의 비공개 허브는 Team 요금제에 포함됩니다.",
        "hub.org.teamPlanBody": "에이전트, 스킬, 팀을 조직 구성원과 비공개로 공유할 수 있습니다.",
        "hub.org.viewTeamPlan": "Team 요금제 보기",
        "hub.org.noAccess": "{org}의 비공개 허브에 접근할 권한이 없습니다.",
        "hub.org.askAdmin": "조직 소유자 또는 관리자에게 요금제 업그레이드를 요청하세요.",
        "hub.detail.back": "Agent Hub로 돌아가기",
        "hub.detail.loading": "항목을 불러오는 중…",
        "hub.detail.failed": "항목을 불러오지 못했습니다.",
        "hub.detail.removed": "이 항목은 더 이상 제공되지 않습니다.",
        "hub.detail.by": "작성: {authors}",
        "hub.detail.noDescription": "설명이 없습니다.",
        "hub.detail.files": "파일({n})",
        "hub.detail.noFiles": "표시할 파일이 없습니다.",
        "hub.detail.untitledFile": "제목 없는 파일",
        "hub.detail.show": "내용 보기",
        "hub.detail.hide": "내용 숨기기",
        "hub.detail.version": "버전 {version}",
        "hub.detail.revision": "리비전 {revision}",
        "hub.detail.updated": "업데이트: {date}",
        "hub.detail.installHint": "스킬은 이 DeepSeek Harness 프로필에 설치됩니다.",
        "hub.detail.installedNote": "이 DeepSeek Harness 프로필에 설치되었습니다. 업데이트는 ‘설치됨’ 탭에서 관리하세요.",
        "hub.openDetails": "{name} 세부 정보 열기",
        "hub.installedView.empty": "아직 설치된 Agent Hub 항목이 없습니다.",
        "hub.installedView.emptyHint": "Agent Hub를 둘러보고 스킬을 설치하세요.",
        "hub.installedView.checkAll": "업데이트 확인",
        "hub.installedView.checking": "확인 중…",
        "hub.installedView.lastChecked": "마지막 확인: {time}",
        "hub.installedView.linkChecked": "확인: {time}",
        "hub.installedView.linkFailed": "이 항목을 업데이트하지 못했습니다. 다시 시도하세요.",
        "hub.installedView.neverChecked": "아직 확인되지 않음",
        "hub.installedView.autoUpdate": "자동 업데이트",
        "hub.installedView.autoSaved": "자동 업데이트 설정이 변경되었습니다.",
        "hub.installedView.autoUpdateHelp": "자동 업데이트는 로컬 파일이 설치된 기준 상태와 일치할 때만 허브의 해당 리비전을 다운로드합니다. 로컬에서 수정한 내용은 절대 덮어쓰지 않습니다.",
        "hub.installedView.update": "업데이트",
        "hub.installedView.updateAvailable": "업데이트 가능",
        "hub.installedView.stateInstalled": "설치됨",
        "hub.installedView.stateUpdating": "업데이트 중…",
        "hub.installedView.stateUpdate": "업데이트 가능",
        "hub.installedView.stateFailed": "업데이트 실패",
        "hub.installedView.stateNever": "아직 확인되지 않음",
        "hub.installedView.stateLocalModified": "로컬 변경 사항이 발견되었습니다. 자동 업데이트가 일시 중지되었습니다. Agent Hub 버전으로 교체하려면 스킬을 제거하고 다시 설치하세요.",
        "hub.installedView.stateConflict": "Agent Hub와 충돌합니다. 자동 업데이트가 일시 중지되었습니다. Agent Hub 버전으로 교체하려면 스킬을 제거하고 다시 설치하세요.",
        "hub.installedView.stateRemoved": "Agent Hub에 더 이상 등록되어 있지 않습니다. 설치된 사본은 그대로 유지됩니다.",
        "hub.installedView.tagLocal": "로컬 변경",
        "hub.installedView.tagConflict": "충돌",
        "hub.installedView.tagRemoved": "Agent Hub에 없음",
        "hub.installedView.upToDate": "최신 상태",
        "hub.installedView.revision": "리비전 {revision}",
        "hub.installedView.remove": "제거",
        "hub.installedView.removeTitle": "{name} 항목을 제거하시겠습니까?",
        "hub.installedView.removeBody": "이 DeepSeek Harness 프로필에 있는 사본을 제거합니다. Agent Hub에 등록된 항목은 그대로 유지됩니다.",
        "hub.installedView.removeConfirm": "제거",
        "hub.installedView.removed": "{name} 항목을 제거했습니다.",
        "hub.installedView.syncDone": "{checked}개를 확인하고 {updated}개를 업데이트했습니다.",
        "hub.installedView.syncFailed": "업데이트를 확인하지 못했습니다. 다시 시도하세요.",
        "voice.tab": "음성 인식",
        "voice.about": "Radient 음성 인식 및 Voice Lock에 대한 정보",
        "voice.aboutBody": "Radient 음성 인식은 받아쓰기한 오디오를 Radient의 음성 서비스로 전송합니다. 등록용 오디오는 메모리에서 처리된 후 폐기되며, Radient는 프로필별로 암호화된 음성 지문을 저장합니다. Voice Lock 기능이 켜져 있어도 오디오는 여전히 Radient로 전송되지만, 등록된 본인의 음성만 텍스트로 변환됩니다.",
        "voice.sttTitle": "Radient 음성 인식",
        "voice.sttLead": "DeepSeek Harness에서 받아쓰기에 Radient 음성 인식을 사용합니다. 녹음한 오디오는 텍스트로 변환하기 위해 Radient의 음성 서비스로 전송됩니다.",
        "voice.sttBackground": "일반 음성 인식은 녹음에 다른 사람의 음성이나 주변 대화가 함께 포함될 수 있습니다. 아래의 Voice Lock 기능을 사용하면 등록된 본인의 음성으로만 텍스트 변환을 제한할 수 있습니다.",
        "voice.sttToggle": "받아쓰기에 Radient 음성 인식 사용",
        "voice.sttOn": "켜짐 — 받아쓰기에 Radient 음성 인식을 사용합니다.",
        "voice.sttOff": "꺼짐 — {provider}에서 받아쓰기를 처리합니다.",
        "voice.useStt": "Radient 음성 인식 사용",
        "voice.currentOther": "Radient 음성 인식은 켜져 있지만 DeepSeek Harness의 받아쓰기는 현재 {provider}에서 처리합니다.",
        "voice.providerName": "Radient 음성 인식",
        "voice.providerFallback": "이전 받아쓰기 제공자",
        "voice.providerFailed": "받아쓰기 제공자를 변경하지 못했습니다. 다시 시도하세요.",
        "voice.providerUnknown": "DeepSeek Harness에서 선택된 받아쓰기 제공자를 알려 주지 않습니다.",
        "voice.currentProviderLine": "현재 DSH 받아쓰기 제공자: {provider}",
        "voice.speechUnavailable": "DeepSeek Harness에서 받아쓰기가 켜져 있지 않습니다.",
        "voice.speechUnavailableHelp": "Plugins 페이지에서 Voice Input 기능을 활성화한 후 이곳으로 돌아오세요.",
        "voice.onDone": "받아쓰기에 Radient 음성 인식이 켜져 있습니다.",
        "voice.offDone": "Radient 음성 인식이 꺼져 있습니다. 받아쓰기는 다시 {provider}에서 처리합니다.",
        "voice.lockTitle": "Voice Lock",
        "voice.lockLead": "Voice Lock 기능은 선택 사항입니다. Radient 음성 인식을 필터링하여 등록된 본인의 음성만 텍스트로 변환되도록 합니다. 오디오는 여전히 처리를 위해 Radient로 전송됩니다.",
        "voice.lockToggle": "받아쓰기에 Voice Lock 사용",
        "voice.lockOn": "켜짐 — 등록된 본인의 음성만 텍스트로 변환됩니다.",
        "voice.lockOff": "꺼짐 — Radient 음성 인식이 필터링 없이 녹음을 변환합니다.",
        "voice.lockNeedsStt": "위에서 Radient 음성 인식을 먼저 켜세요.",
        "voice.lockNeedsProfile": "Voice Lock 기능을 켜려면 음성 프로필을 설정하세요.",
        "voice.lockOnDone": "받아쓰기에 Voice Lock 기능이 켜져 있습니다.",
        "voice.lockOffDone": "Voice Lock 기능이 꺼져 있습니다. Radient 음성 인식은 계속 켜져 있습니다.",
        "voice.notAuth": "Voice Lock은 음성 필터이며 절대 인증 요소가 아닙니다.",
        "voice.failClosed": "Voice Lock이 음성을 일치시키지 못하면 받아쓰기가 차단됩니다.",
        "voice.consent.title": "Voice Lock 설정",
        "voice.consent.lead": "받아쓰기에 본인의 음성만 남도록 짧은 문구 2개를 소리 내어 읽으세요.",
        "voice.consent.checkbox": "음성 지문 등록에 대한 내용을 이해하고 동의합니다(v{version}).",
        "voice.consent.agree": "동의하고 녹음 시작",
        "voice.consent.fieldsLabel": "전체 개인정보 보호 고지",
        "voice.consent.loading": "개인정보 보호 고지 불러오는 중…",
        "voice.consent.loadFailed": "개인정보 보호 고지를 불러오지 못했습니다. 네트워크 연결을 확인한 후 다시 시도하세요.",
        "voice.consent.noDetails": "추가 개인정보 보호 고지 내용은 없습니다.",
        "voice.consent.stale": "개인정보 보호 고지가 변경되었습니다. 계속하려면 업데이트된 약관을 검토하고 확인하세요.",
        "voice.consent.version": "동의 버전 {version}",
        "voice.consent.zeroRetention": "데이터 미보관 모드",
        "voice.consent.heading.enrollment": "등록용 오디오 처리 방식",
        "voice.consent.heading.storage": "음성 지문 저장 방식",
        "voice.consent.heading.retention": "보관 기간 및 삭제",
        "voice.consent.heading.batch": "일괄 텍스트 변환",
        "voice.consent.heading.vendor": "텍스트 변환 제공자 약관",
        "voice.consent.heading.live": "실시간 텍스트 변환",
        "voice.consent.limitExpiry": "프로필은 {n}개월 동안 사용하지 않으면 만료됩니다.",
        "voice.consent.limitProfiles": "음성 프로필은 최대 {n}개까지 등록할 수 있습니다.",
        "voice.consent.limitSamples": "샘플은 프로필당 최대 {n}개까지 추가할 수 있습니다.",
        "voice.profiles.titleOne": "음성 프로필",
        "voice.profiles.titleMany": "음성 프로필",
        "voice.profiles.count.other": "음성 프로필 {n}개",
        "voice.profiles.add": "프로필 추가",
        "voice.profiles.empty": "아직 음성 프로필이 없습니다",
        "voice.profiles.emptyBody": "Voice Lock을 켜려면 음성 프로필을 설정하세요. 짧은 문구 2개를 소리 내어 읽게 됩니다.",
        "voice.profiles.setup": "Voice Lock 설정",
        "voice.profiles.setupTime": "약 30초 걸립니다.",
        "voice.profiles.default": "기본",
        "voice.defaultChanged": "기본 음성 프로필이 변경되었습니다.",
        "voice.defaultFailed": "기본 음성 프로필을 변경하지 못했습니다. 다시 시도하세요.",
        "voice.profiles.useForDictation": "{label} 프로필을 받아쓰기에 사용",
        "voice.profiles.test": "마이크 테스트",
        "voice.profiles.addSample": "마이크 샘플 추가",
        "voice.profiles.editLabel": "이름 변경",
        "voice.profiles.labelLabel": "프로필 이름",
        "voice.profiles.renameSave": "이름 저장",
        "voice.profiles.renamed": "프로필 이름이 변경되었습니다.",
        "voice.profiles.fallbackLabel": "음성 프로필 {n}",
        "voice.profiles.expires": "만료일: {date}",
        "voice.profiles.lastUsed": "마지막 사용: {date}",
        "voice.profiles.neverUsed": "사용한 적 없음",
        "voice.profiles.created": "음성 프로필이 저장되었습니다.",
        "voice.profiles.loadFailed": "음성 프로필을 불러오지 못했습니다.",
        "voice.profiles.loading": "음성 프로필 불러오는 중",
        "voice.profiles.limit": "음성 프로필이 최대 {n}개 한도에 도달했습니다. 하나를 삭제하면 추가할 수 있습니다.",
        "voice.profiles.sampleLimit": "이 프로필의 샘플 수가 이미 최대치({n}개)에 도달했습니다.",
        "voice.profiles.deleteTitle": "이 음성 프로필을 삭제하시겠습니까?",
        "voice.profiles.deleteBody": "{label} 및 해당 음성 데이터를 Radient 계정에서 삭제합니다. 이 작업은 되돌릴 수 없습니다.",
        "voice.profiles.deleteBodyOnly": "유일한 프로필입니다. Voice Lock이 켜져 있으면 꺼지며, Radient 음성 인식 설정은 변경되지 않습니다.",
        "voice.profiles.deleteConfirm": "프로필 삭제",
        "voice.profiles.deleted": "음성 프로필이 삭제되었습니다.",
        "voice.profiles.sensitivityTitle": "{label}의 민감도",
        "voice.sensitivity.relaxed": "느슨함",
        "voice.sensitivity.standard": "표준",
        "voice.sensitivity.strict": "엄격",
        "voice.sensitivity.help.relaxed": "시끄러운 환경에서도 더 쉽게 일치합니다.",
        "voice.sensitivity.help.standard": "일상적인 책상 및 실내 환경에 적합한 균형 잡힌 일치 판정입니다.",
        "voice.sensitivity.help.strict": "일치 기준이 더 엄격합니다. 본인의 목소리도 더 자주 거부될 수 있습니다.",
        "voice.sensitivity.failed": "민감도를 저장하지 못했습니다. 다시 시도하세요.",
        "voice.error.consentStale": "개인정보 보호 고지가 변경되었습니다. 계속하려면 업데이트된 약관을 검토하고 확인하세요.",
        "voice.error.generic": "음성 보정에 실패했습니다. 마이크를 확인한 후 다시 시도하세요.",
        "voice.error.invalidAudio": "녹음을 읽지 못했습니다. 마이크를 확인한 후 다시 시도하세요.",
        "voice.error.clipped": "마이크에 비해 소리가 너무 컸습니다. 조금 뒤로 물러나서 다시 시도하세요.",
        "voice.error.lowSnr": "주변 소음이 너무 큽니다. 마이크에 가까이 가거나 더 조용한 곳에서 다시 시도하세요.",
        "voice.error.multiSpeaker": "둘 이상의 음성이 감지되었습니다. 조용한 곳에서 혼자 녹음하고 다시 시도하세요.",
        "voice.error.tooShort": "조금 짧았습니다. 전체 문구를 소리 내어 말한 후 다시 시도하세요.",
        "voice.error.tooLong": "시간이 너무 길었습니다. 자연스러운 속도로 문구를 말하고 멈추세요.",
        "voice.error.tooLarge": "녹음 파일이 너무 커서 업로드할 수 없었습니다. 더 짧은 문구로 시도하세요.",
        "voice.error.personalAuth": "Radient 음성 인식에는 Radient 개인 계정 로그인이 필요합니다. 계속하려면 다시 로그인하세요.",
        "voice.error.plan": "현재 요금제에는 Voice Lock 기능이 포함되어 있지 않습니다.",
        "voice.error.limit": "음성 프로필 한도에 도달했습니다. 하나를 삭제하면 새 프로필을 추가할 수 있습니다.",
        "voice.error.sampleLimit": "이 프로필에는 이미 최대 개수의 샘플이 등록되어 있습니다.",
        "voice.errors.network": "Radient에 연결하지 못했습니다. 네트워크 연결을 확인한 후 다시 시도하세요.",
        "voice.mic.back": "뒤로",
        "voice.mic.deniedTitle": "마이크 접근이 차단되었습니다.",
        "voice.mic.deniedBody": "브라우저에서 이 사이트의 마이크 접근을 허용한 후 다시 시도하세요.",
        "voice.mic.deniedBodyDesktop": "시스템 설정에서 DeepSeek Harness의 마이크 접근을 허용한 후 다시 시도하세요.",
        "voice.mic.insecureTitle": "이 페이지에서는 마이크를 사용할 수 없습니다.",
        "voice.mic.insecureBody": "Voice Lock을 설정하려면 보안 연결을 통해 DeepSeek Harness를 여세요.",
        "voice.mic.noneTitle": "마이크를 찾지 못했습니다.",
        "voice.mic.noneBody": "마이크를 연결한 후 다시 시도하세요.",
        "voice.mic.permissionHint": "브라우저에서 마이크 사용 권한을 요청합니다.",
        "voice.mic.unavailableTitle": "마이크를 사용할 수 없습니다.",
        "voice.mic.unavailableBody": "마이크를 사용 중인 앱을 모두 닫은 후 다시 시도하세요.",
        "voice.mic.unsupportedTitle": "이 브라우저에서는 오디오를 녹음할 수 없습니다.",
        "voice.mic.unsupportedBody": "DeepSeek Harness Desktop 또는 최신 버전 브라우저에서 Voice Lock을 설정하세요.",
        "voice.mic.processingErrorTitle": "녹음을 처리하지 못했습니다.",
        "voice.mic.processingErrorBody": "다시 녹음해 주세요.",
        "voice.mic.recordingErrorTitle": "녹음이 예기치 않게 중단되었습니다.",
        "voice.mic.recordingErrorBody": "다시 녹음해 주세요.",
        "voice.record.discardTitle": "Voice Lock 설정을 중단하시겠습니까?",
        "voice.record.discardBody": "녹음한 내용은 저장되지 않습니다.",
        "voice.record.keepRecording": "계속 녹음",
        "voice.record.discard": "녹음 버리기",
        "voice.record.back": "뒤로",
        "voice.record.overview": "Voice Lock을 설정하고 짧은 클립 2개를 녹음하세요.",
        "voice.record.step.consent": "3단계 중 1단계 · 동의",
        "voice.record.step.normal": "3단계 중 2단계 · 보통 음성",
        "voice.record.step.quiet": "3단계 중 3단계 · 더 조용한 음성",
        "voice.record.normalInstruction": "평소 목소리로 이 문구를 소리 내어 말하세요.",
        "voice.record.quietInstruction": "몸을 살짝 뒤로 기대고 조금 더 작은 소리로 말하세요.",
        "voice.record.quietOptional": "이제 더 조용한 클립을 녹음하면 음성 프로필 설정이 완료됩니다.",
        "voice.record.phraseNormal": "이 작업 공간을 살펴 보고 아직 리뷰가 필요한 변경 사항을 알려 주세요.",
        "voice.record.phraseQuiet": "오늘 오후의 메모를 요약하고 내일 아침 전에 확인해야 할 사항을 알려 주세요.",
        "voice.record.phraseSample": "이 작업 공간의 최근 업데이트를 보여 주고 아직 결정이 필요한 항목은 강조해 주세요.",
        "voice.record.label": "프로필 이름",
        "voice.record.labelDefault": "내 음성",
        "voice.record.requesting": "마이크 권한 허용 대기 중…",
        "voice.record.listening": "듣고 있습니다…",
        "voice.record.keepGoing": "계속 말하세요…",
        "voice.record.canStop": "이제 멈춰도 됩니다.",
        "voice.record.start": "녹음 시작",
        "voice.record.stop": "말하기 완료",
        "voice.record.cancel": "취소",
        "voice.record.retry": "다시 시도",
        "voice.record.gotIt": "확인",
        "voice.record.checking": "오디오 확인 중…",
        "voice.record.elapsed": "{s}초",
        "voice.record.max": "최대 30초",
        "voice.record.maxSeconds": "최대 {s}초",
        "voice.record.minHelp": "5–8초 동안 자연스럽게 말한 후 멈추세요.",
        "voice.record.secondsReadout": "{s}초 녹음되었습니다. 5–8초를 목표로 하세요.",
        "voice.record.tooShort": "조금 짧았습니다. 전체 문구를 소리 내어 말한 후 다시 시도하세요.",
        "voice.record.save": "음성 지문 저장",
        "voice.record.saving": "음성 프로필을 저장하는 중…",
        "voice.record.saveFailed": "Radient에서 음성 프로필을 저장하지 못했습니다. 다시 시도하세요.",
        "voice.record.savedNormal": "보통 음성 녹음이 메모리에 저장되었습니다.",
        "voice.record.savedBoth": "두 녹음이 모두 준비되었습니다.",
        "voice.record.savedBothBody": "조용한 클립을 다시 녹음하거나 지금 프로필을 저장할 수 있습니다.",
        "voice.record.retakeNormal": "보통 클립 다시 녹음",
        "voice.record.recordQuiet": "조용한 클립 녹음",
        "voice.record.retakeQuiet": "조용한 클립 다시 녹음",
        "voice.record.notAuth": "Voice Lock은 음성 필터이며 절대 인증 요소가 아닙니다.",
        "voice.sample.title": "마이크 샘플 추가",
        "voice.sample.lead": "이 프로필이 인식할 마이크로 녹음하세요.",
        "voice.sample.added": "마이크 샘플이 추가되었습니다.",
        "voice.sample.failed": "마이크 샘플을 추가하지 못했습니다. 다시 시도하세요.",
        "voice.test.title": "마이크 테스트",
        "voice.test.lead": "짧은 문장 하나를 말하세요. Voice Lock이 {label} 프로필과 음성이 일치하는지 확인합니다.",
        "voice.test.start": "테스트 시작",
        "voice.test.cancel": "취소",
        "voice.test.done": "완료",
        "voice.test.again": "다시 테스트",
        "voice.test.details": "자세히 보기",
        "voice.test.hint": "2–5초 동안 녹음한 후 멈추세요.",
        "voice.test.checking": "음성 확인 중…",
        "voice.test.readout": "{s}초 녹음되었습니다.",
        "voice.test.matched": "음성이 일치합니다",
        "voice.test.matchedBody": "Voice Lock을 적용하면 이 받아쓰기는 유지됩니다.",
        "voice.test.notMatched": "음성이 일치하지 않습니다",
        "voice.test.notMatchedBody": "Voice Lock을 적용하면 이 받아쓰기는 유지되지 않습니다. 조용한 곳에서 다시 시도하세요. 마이크를 변경했다면 마이크 샘플을 추가하세요.",
        "voice.test.failClosedNote": "현재 설정에서는 이 받아쓰기가 차단됩니다.",
        "voice.test.score": "일치 점수 {score}",
        "voice.test.threshold": "임계값 {threshold}",
        "voice.test.effectiveThreshold": "적용 임계값 {threshold}",
        "voice.test.snr": "신호대잡음비(SNR) {snr} dB",
        "voice.test.voiced": "음성 길이 {seconds}초",
        "voice.test.failed": "마이크를 테스트하지 못했습니다. 다시 시도하세요.",
        "tools.saveAndAuthorize": "저장 및 권한 부여",
        "tools.scopeChangeWarning": "도구 그룹 권한을 변경하려면 Radient OAuth 재권한 부여(Maps 선택 시 Google Maps 포함)가 필요하며 Maps와 함께 Team Bridge와 Agent Hub도 잠시 다시 연결됩니다. 권한 되돌리기를 선택하면 브라우저 안내 없이 이전 선택으로 복원할 수 있습니다.",
        "tools.revertPermissions": "권한 되돌리기",
        "tools.revertedPermissions": "이전 도구 권한을 복원했습니다.",
        "tools.status.mapsGrantMismatch": "Maps 권한 불일치",
        "tools.status.mapsGrantMismatchBody": "Maps가 꺼져 있는데도 Radient 권한에 Google Maps 도구가 남아 있습니다. DeepSeek Harness에서는 차단되지만, 저장된 권한을 즉시 지우려면 Radient 도구 연결을 끊거나 Maps 없이 다시 권한을 부여하세요.",
        "tools.reason.mapsGrantMismatch": "연결을 끊거나 다시 권한을 부여할 때까지 Maps 도구가 차단됩니다."
      },
      "ar": {
        "a11y.opensInConsole": "(يفتح في Radient Console)",
        "a11y.opensInNewTab": "(يفتح في تبويب جديد)",
        "a11y.progress": "التقدّم",
        "a11y.recordingProgress": "تقدّم التسجيل",
        "a11y.tabs": "أقسام Radient",
        "account.account.signOut": "تسجيل الخروج",
        "account.account.signedInAs": "تم تسجيل الدخول باستخدام {email}",
        "account.account.title": "الحساب",
        "account.chip.credits": "{amount} من الأرصدة",
        "account.chip.creditsUnavailable": "الأرصدة غير متاحة",
        "account.chip.paymentIssue": "خطة Team · مشكلة في الدفع",
        "account.chip.planEnded": "انتهت خطة Team",
        "account.chip.trial": "تجربة Team",
        "account.chip.trialDays.zero": "تجربة Team · لا أيام متبقية",
        "account.chip.trialDays.one": "تجربة Team · يوم واحد متبق",
        "account.chip.trialDays.two": "تجربة Team · يومان متبقيان",
        "account.chip.trialDays.few": "تجربة Team · {n} أيام متبقية",
        "account.chip.trialDays.many": "تجربة Team · {n} يومًا متبقية",
        "account.chip.trialDays.other": "تجربة Team · {n} يوم متبقية",
        "account.chip.trialEnded": "انتهت تجربة Team",
        "account.chip.trialEndsToday": "تجربة Team · تنتهي اليوم",
        "account.credits.add": "إضافة أرصدة",
        "account.credits.balance": "الرصيد",
        "account.credits.empty": "رصيدك فارغ. أضف أرصدة لمواصلة استخدام النماذج والأدوات المدفوعة.",
        "account.credits.failed": "تعذّر تحميل رصيدك من الأرصدة.",
        "account.credits.held": "{amount} قيد الحجز",
        "account.credits.last30": "آخر 30 يومًا",
        "account.credits.loading": "جارٍ تحميل الأرصدة والاستخدام",
        "account.credits.noUsage": "لا يوجد استخدام خلال آخر 30 يومًا.",
        "account.credits.requests.zero": "لا طلبات",
        "account.credits.requests.one": "طلب واحد",
        "account.credits.requests.two": "طلبان",
        "account.credits.requests.few": "{n} طلبات",
        "account.credits.requests.many": "{n} طلبًا",
        "account.credits.requests.other": "{n} طلب",
        "account.credits.shared": "الأرصدة مشتركة عبر مؤسستك.",
        "account.credits.title": "الأرصدة والاستخدام",
        "account.credits.tokens.zero": "لا رموز",
        "account.credits.tokens.one": "رمز واحد",
        "account.credits.tokens.two": "رمزان",
        "account.credits.tokens.few": "{n} رموز",
        "account.credits.tokens.many": "{n} رمزًا",
        "account.credits.tokens.other": "{n} رمز",
        "account.credits.unavailable": "غير متاح",
        "account.credits.usageFailed": "تعذّر تحميل الاستخدام الأخير.",
        "account.credits.viewUsage": "عرض الاستخدام",
        "account.credits.yourUsage": "استخدامك · آخر 30 يومًا",
        "account.emailUnavailable": "البريد الإلكتروني غير متاح",
        "account.loadFailed": "تعذّر تحميل تفاصيل حسابك.",
        "account.local.body": "تبقى عناصر Agent Hub التي سحبتها وتفضيلات DeepSeek Harness في هذا الملف الشخصي بعد تسجيل الخروج. وتبقى ملفاتك الصوتية في Voice Lock في حسابك في Radient حتى تحذفها.",
        "account.local.title": "ما يبقى محليًا",
        "account.org.label": "المؤسسة",
        "account.org.personal": "حساب شخصي",
        "account.org.switchFailed": "تعذّر تبديل المؤسسة. حاول مرة أخرى.",
        "account.org.switched": "يتم الآن عرض {organization}.",
        "account.plan.activeBody": "مؤسستك مشتركة في خطة Team. أدر المقاعد والفوترة في Radient Console.",
        "account.plan.daysLeft.zero": "لا أيام متبقية",
        "account.plan.daysLeft.one": "يوم واحد متبق",
        "account.plan.daysLeft.two": "يومان متبقيان",
        "account.plan.daysLeft.few": "{n} أيام متبقية",
        "account.plan.daysLeft.many": "{n} يومًا متبقية",
        "account.plan.daysLeft.other": "{n} يوم متبقية",
        "account.plan.eligibleBody": "جرّب خطة Team مجانًا لمدة 30 يومًا. لا حاجة إلى بطاقة ائتمان، ولن يتم تحصيل أي رسوم تلقائيًا.",
        "account.plan.endedBody": "ميزات خطة Team متوقفة مؤقتًا. اشترك في خطة Team لاستعادتها.",
        "account.plan.endsToday": "تنتهي اليوم",
        "account.plan.failed": "تعذّر تحميل خطتك.",
        "account.plan.loading": "جارٍ تحميل تفاصيل الخطة",
        "account.plan.manage": "إدارة الخطة",
        "account.plan.memberBilling": "يمكن لمالك الفريق أو مسؤول الفريق تحديث الفوترة.",
        "account.plan.memberSubscribe": "يمكن لمالك الفريق أو مسؤول الفريق الاشتراك.",
        "account.plan.memberTrial": "لا يمكن بدء تجربة مجانية إلا بواسطة مالك المؤسسة أو مسؤولها.",
        "account.plan.noOrgBody": "خطط Team مخصصة للمؤسسات. حسابك في Radient غير منتسب إلى مؤسسة بعد.",
        "account.plan.noTeamBody": "اشترك في خطة Team لاستخدام Team Bridge وVault وGuard وAgent Hub الخاص.",
        "account.plan.none": "بدون خطة Team",
        "account.plan.openBilling": "فتح الفوترة",
        "account.plan.openConsole": "فتح Radient Console",
        "account.plan.paymentIssue": "هناك مشكلة في دفع خطة Team. حدّث بيانات الفوترة للاحتفاظ بميزات خطة Team.",
        "account.plan.periodEnd": "تنتهي الفترة الحالية في {date}",
        "account.plan.seats.zero": "لا مقاعد",
        "account.plan.seats.one": "مقعد واحد",
        "account.plan.seats.two": "مقعدان",
        "account.plan.seats.few": "{n} مقاعد",
        "account.plan.seats.many": "{n} مقعدًا",
        "account.plan.seats.other": "{n} مقعد",
        "account.plan.startTrial": "بدء التجربة المجانية لخطة Team لمدة 30 يومًا",
        "account.plan.statusActive": "نشطة",
        "account.plan.statusEnded": "منتهية",
        "account.plan.statusPayment": "مشكلة في الدفع",
        "account.plan.statusTrial": "تجربة",
        "account.plan.statusUnknown": "الحالة غير متاحة",
        "account.plan.subscribe": "الاشتراك في خطة Team",
        "account.plan.team": "خطة Team",
        "account.plan.title": "الخطة",
        "account.plan.trial": "تجربة Team",
        "account.plan.trialBody": "تنتهي في {date}. تتوقف ميزات خطة Team مؤقتًا عند انتهاء التجربة. لن يتم تحصيل أي رسوم تلقائيًا.",
        "account.plan.trialBodyNoDate": "تتوقف ميزات خطة Team مؤقتًا عند انتهاء التجربة. لن يتم تحصيل أي رسوم تلقائيًا.",
        "account.plan.trialEnded": "انتهت الفترة التجريبية لخطة Team بتاريخ {date}. ميزات خطة Team متوقفة مؤقتًا.",
        "account.plan.trialEndedBody": "يتم الاحتفاظ بأعضائك وعناصرك المشتركة وخزائن Vault. اشترك في خطة Team لاستعادتها.",
        "account.plan.trialEndedNoDate": "انتهت الفترة التجريبية لخطة Team. ميزات خطة Team متوقفة مؤقتًا.",
        "account.plan.trialUsed": "لقد استخدمت هذه المؤسسة تجربتها المجانية بالفعل.",
        "account.plan.unknown": "حالة الخطة غير متاحة",
        "account.plan.unknownBody": "افتح Radient Console للتحقّق من خطتك.",
        "account.plan.view": "عرض الخطة",
        "account.plan.whatAfterTrial": "ماذا يحدث عند انتهاء التجربة",
        "account.role.admin": "المسؤول",
        "account.role.member": "العضو",
        "account.role.owner": "المالك",
        "account.signOut.body": "يؤدي تسجيل الخروج إلى إنهاء تسجيل دخولك في Radient على هذا الجهاز. لن يكون بإمكانك استخدام Agent Hub أو الوصول إلى إعدادات تحويل الصوت إلى نص حتى تسجل الدخول مجددًا. أدوات Radient مستقلة: ما لم تحدد خانة الاختيار أدناه، فستبقى متصلة.",
        "account.signOut.body2": "تبقى عناصر Agent Hub التي سحبتها وتفضيلات DSH على هذا الجهاز. وتبقى ملفاتك الصوتية في Voice Lock في حسابك في Radient.",
        "account.signOut.cancel": "إلغاء",
        "account.signOut.confirm": "تسجيل الخروج",
        "account.signOut.disconnect": "فصل الاتصال بأدوات Radient أيضًا",
        "account.signOut.done": "تم تسجيل الخروج من Radient.",
        "account.signOut.failed": "تعذّر تسجيل الخروج من Radient. حاول مرة أخرى.",
        "account.signOut.title": "هل تريد تسجيل الخروج من Radient؟",
        "account.signOut.toolsNote": "تستخدم أدوات Radient إذنًا منفصلًا. حدّد ما إذا كنت تريد فصل اتصالها أيضًا.",
        "account.signOut.toolsStill": "تم تسجيل الخروج من Radient. أدوات Radient ما زالت متصلة.",
        "account.summary.unnamed": "حساب Radient",
        "account.tab": "الحساب",
        "common.cancel": "إلغاء",
        "common.delete": "حذف",
        "common.refreshing": "جارٍ تحديث البيانات…",
        "common.tryAgain": "حاول مرة أخرى",
        "common.language": "اللغة",
        "common.languageAuto": "تلقائي (حسب لغة التطبيق)",
        "common.working": "جارٍ التنفيذ…",
        "errors.badResponse": "أرجع Radient استجابة غير متوقعة. حاول مرة أخرى.",
        "errors.generic": "تعذّر قراءة جلستك في Radient. حاول مرة أخرى.",
        "errors.network": "تعذّر الوصول إلى Radient. تحقّق من اتصالك وحاول مرة أخرى.",
        "errors.signInRequired": "سجّل الدخول إلى Radient مجددًا للمتابعة.",
        "errors.forbidden": "لم يسمح Radient بهذا الإجراء.",
        "errors.quotaExceeded": "نفدت أرصدة هذا الحساب في Radient.",
        "errors.rateLimited": "يحدّ Radient من معدّل الطلبات. انتظر قليلًا ثم حاول مرة أخرى.",
        "errors.timeout": "لم يستجب Radient في الوقت المحدد.",
        "errors.serviceUnavailable": "Radient غير متاح مؤقتًا. حاول مرة أخرى.",
        "errors.methodNotAllowed": "هذا الإجراء غير مدعوم هنا. حدّث الصفحة وحاول مرة أخرى.",
        "errors.internalError": "تعذّر على Radient إكمال هذا الطلب. حاول مرة أخرى.",
        "errors.requestFailed": "تعذّر على Radient إكمال هذا الطلب. حاول مرة أخرى.",
        "errors.invalidRequest": "رفض Radient الطلب. تحقّق من المُدخلات وحاول مرة أخرى.",
        "header.console": "فتح Radient Console",
        "header.reload": "إعادة التحميل",
        "header.reloadAria": "إعادة تحميل بيانات حسابك في Radient",
        "hub.availableFalse": "Agent Hub غير متاح في هذه الجلسة من DeepSeek Harness.",
        "hub.browse": "تصفح",
        "hub.browseButton": "تصفح Agent Hub",
        "hub.bundleUnsupported": "الحزم غير مدعومة في DeepSeek Harness بعد.",
        "hub.caution": "المحتوى في Agent Hub من كتابة مستخدمي Radient. راجعه قبل استخدامه.",
        "hub.cautionSkill": "مهارات Agent Hub من كتابة مستخدمي Radient. يمكن لوكيلك استدعاء تعليمات المهارة تلقائيًا، وقد تطلب منه استخدام أدوات أو قراءة ملفات. وقد تغيّر التحديثات التلقائية هذه التعليمات دون مراجعة إضافية. راجع المهارة قبل تثبيتها.",
        "hub.clearFilters": "مسح عوامل التصفية",
        "hub.detail.back": "العودة إلى Agent Hub",
        "hub.detail.by": "بواسطة {authors}",
        "hub.detail.failed": "تعذّر تحميل هذا العنصر.",
        "hub.detail.files": "الملفات ({n})",
        "hub.detail.hide": "إخفاء المحتوى",
        "hub.detail.installHint": "يتم تثبيت المهارات في هذا الملف الشخصي في DeepSeek Harness.",
        "hub.detail.installedNote": "مثبّت في هذا الملف الشخصي في DeepSeek Harness. أدر التحديثات من «المثبّتة».",
        "hub.detail.loading": "جارٍ تحميل العنصر…",
        "hub.detail.noDescription": "لا يوجد وصف.",
        "hub.detail.noFiles": "لا توجد ملفات مدرجة.",
        "hub.detail.removed": "لم يعد هذا العنصر متاحًا.",
        "hub.detail.revision": "المراجعة {revision}",
        "hub.detail.show": "عرض المحتوى",
        "hub.detail.untitledFile": "ملف بلا عنوان",
        "hub.detail.updated": "تم التحديث في {date}",
        "hub.detail.version": "الإصدار {version}",
        "hub.detail.visibility.org": "المؤسسة",
        "hub.detail.visibility.public": "عام",
        "hub.empty": "لا توجد عناصر تطابق بحثك.",
        "hub.emptyHint": "جرّب بحثًا آخر أو امسح عوامل التصفية.",
        "hub.error.insufficient_role": "دورك في المؤسسة لا يسمح بهذا الإجراء.",
        "hub.error.not_a_member": "لست عضوًا في تلك المؤسسة.",
        "hub.error.team_plan_required": "يتطلب مساحة Agent Hub الخاصة خطة Team.",
        "hub.install": "تثبيت",
        "hub.installFailed": "فشل التثبيت. حاول مرة أخرى.",
        "hub.installSkillOnly": "لا يمكن تثبيت سوى المهارات في DeepSeek Harness.",
        "hub.installSuccess": "تم تثبيت {name}.",
        "hub.installUnavailable": "التثبيت في DeepSeek Harness غير متاح بعد.",
        "hub.installed": "المثبّتة",
        "hub.installedBadge": "مثبّت",
        "hub.installedView.autoSaved": "تم تغيير إعداد التحديث التلقائي.",
        "hub.installedView.autoUpdate": "التحديث التلقائي",
        "hub.installedView.autoUpdateHelp": "يحمّل التحديث التلقائي مراجعة مطابقة من Agent Hub فقط عندما تتطابق ملفاتك المحلية مع النسخة الأساسية المثبّتة. ولا يستبدل تعديلاتك المحلية مطلقًا.",
        "hub.installedView.checkAll": "التحقّق من التحديثات",
        "hub.installedView.checking": "جارٍ التحقّق…",
        "hub.installedView.empty": "لا توجد عناصر مثبّتة من Agent Hub بعد.",
        "hub.installedView.emptyHint": "تصفّح Agent Hub وثبّت مهارة.",
        "hub.installedView.lastChecked": "آخر تحقّق في {time}",
        "hub.installedView.linkChecked": "تم التحقّق في {time}",
        "hub.installedView.linkFailed": "تعذّر تحديث هذا العنصر. حاول مرة أخرى.",
        "hub.installedView.neverChecked": "لم يتم التحقّق بعد",
        "hub.installedView.remove": "إزالة",
        "hub.installedView.removeBody": "سيؤدي هذا إلى إزالة النسخة في ملفك الشخصي في DeepSeek Harness. ويبقى إدراج العنصر في Agent Hub.",
        "hub.installedView.removeConfirm": "إزالة",
        "hub.installedView.removeTitle": "هل تريد إزالة {name}؟",
        "hub.installedView.removed": "تمت إزالة {name}.",
        "hub.installedView.revision": "المراجعة {revision}",
        "hub.installedView.stateConflict": "تعارض مع Agent Hub. التحديث التلقائي متوقف مؤقتًا. أزل المهارة وأعد تثبيتها لاستبدال نسختك بإصدار Agent Hub.",
        "hub.installedView.stateFailed": "فشل التحديث",
        "hub.installedView.stateInstalled": "مثبّت",
        "hub.installedView.stateLocalModified": "تم العثور على تغييرات محلية. التحديث التلقائي متوقف مؤقتًا. أزل المهارة وأعد تثبيتها لاستبدال نسختك بإصدار Agent Hub.",
        "hub.installedView.stateNever": "لم يتم التحقّق بعد",
        "hub.installedView.stateRemoved": "لم يعد موجودًا في Agent Hub. يتم الاحتفاظ بنسختك المثبّتة.",
        "hub.installedView.stateUpdate": "تحديث متاح",
        "hub.installedView.stateUpdating": "جارٍ التحديث…",
        "hub.installedView.syncDone": "تم التحقّق من {checked} وتحديث {updated}.",
        "hub.installedView.syncFailed": "تعذّر التحقّق من التحديثات. حاول مرة أخرى.",
        "hub.installedView.tagConflict": "تعارض",
        "hub.installedView.tagLocal": "تغييرات محلية",
        "hub.installedView.tagRemoved": "لم يعد في Agent Hub",
        "hub.installedView.upToDate": "محدّث",
        "hub.installedView.update": "تحديث",
        "hub.installedView.updateAvailable": "تحديث متاح",
        "hub.installing": "جارٍ التثبيت…",
        "hub.kind.agent": "وكلاء",
        "hub.kind.agent.one": "وكيل",
        "hub.kind.all": "الكل",
        "hub.kind.skill": "مهارات",
        "hub.kind.skill.one": "مهارة",
        "hub.kind.team": "فرق",
        "hub.kind.team.one": "فريق",
        "hub.kind.unknown.one": "عنصر",
        "hub.kindFilterAria": "نوع العنصر",
        "hub.loadFailed": "تعذّر تحميل Agent Hub. تحقّق من اتصالك وحاول مرة أخرى.",
        "hub.loading": "جارٍ تحميل Agent Hub",
        "hub.mcpNote": "إجراءات Agent Hub (البحث والجلب والنشر وإعادة النشر والحذف) متاحة للمساعد عند توصيل Agent Hub في تبويب «الأدوات».",
        "hub.modeAria": "طريقة عرض Agent Hub",
        "hub.openDetails": "فتح تفاصيل {name}",
        "hub.org.noOrg": "اختر مؤسسة لعرض مساحتها الخاصة في Agent Hub.",
        "hub.orgName": "المؤسسة",
        "hub.public": "عام",
        "hub.results.zero": "لا عناصر",
        "hub.results.one": "عنصر واحد",
        "hub.results.two": "عنصران",
        "hub.results.few": "{n} عناصر",
        "hub.results.many": "{n} عنصرًا",
        "hub.results.other": "{n} عنصر",
        "hub.searchButton": "بحث",
        "hub.searchFailed": "فشل البحث. حاول مرة أخرى.",
        "hub.searchLabel": "البحث في Agent Hub",
        "hub.searchPlaceholder": "ابحث عن وكلاء ومهارات وفرق",
        "hub.searching": "جارٍ البحث…",
        "hub.tab": "Agent Hub",
        "hub.untitled": "عنصر بلا عنوان",
        "hub.visibilityAria": "نطاق الظهور",
        "nav": "Radient",
        "signIn.after.more": "تثبيت عناصر من Agent Hub وإعداد Voice Lock.",
        "signIn.after.plan": "عرض خطتك وأرصدتك واستخدامك الأخير.",
        "signIn.after.tools": "توصيل أدوات لوكيلك: Team Bridge وVault وGuard وAgent Hub.",
        "signIn.afterTitle": "بعد تسجيل الدخول",
        "signIn.button": "تسجيل الدخول عبر Radient",
        "signIn.cancel": "إلغاء",
        "signIn.cancelled": "تم إلغاء تسجيل الدخول.",
        "signIn.expired": "انتهت صلاحية طلب تسجيل الدخول. ابدأ من جديد.",
        "signIn.failed": "لم يكتمل تسجيل الدخول. حاول مرة أخرى.",
        "signIn.helper": "يفتح متصفحك. يستكمل DeepSeek Harness تسجيل الدخول عند عودتك من المتصفح.",
        "signIn.lead": "استخدم حسابك وخطتك وأرصدتك وأدواتك في Radient داخل DeepSeek Harness.",
        "signIn.openAgain": "إعادة فتح صفحة تسجيل الدخول",
        "signIn.starting": "جارٍ فتح المتصفح…",
        "signIn.stateFailed": "تعذّر التحقّق من تسجيل دخولك في Radient.",
        "signIn.stateLoading": "جارٍ قراءة جلستك في Radient…",
        "signIn.success": "تم تسجيل الدخول إلى Radient.",
        "signIn.title": "تسجيل الدخول إلى Radient",
        "signIn.tryAgain": "حاول مرة أخرى",
        "signIn.waiting": "بانتظار إكمالك تسجيل الدخول…",
        "signIn.waitingBody": "أكمل تسجيل الدخول في متصفحك. يتم تحديث هذه الصفحة عند انتهائك.",
        "tools.applyAfter": "يتم تطبيق التغييرات بعد تفويضها.",
        "tools.authorize": "تفويض أدوات Radient",
        "tools.browserHelper": "ستوافق على الأذونات في متصفحك.",
        "tools.cancel": "إلغاء",
        "tools.cancelled": "تم إلغاء التفويض.",
        "tools.cancelling": "جارٍ الإلغاء…",
        "tools.chooseTool": "اختر أداة لتوصيلها",
        "tools.connected": "تم توصيل أدوات Radient.",
        "tools.consoleMcp": "فتح إعدادات MCP في Radient Console",
        "tools.disconnect": "فصل الاتصال",
        "tools.disconnectBody": "سيفقد وكيلك الوصول إلى كل أدوات Radient في DeepSeek Harness حتى تعيد توصيلها. ويظل تسجيل دخولك في Radient وVoice Lock وعناصر Agent Hub دون تغيير.",
        "tools.disconnectConfirm": "فصل الاتصال بالأدوات",
        "tools.disconnectFailed": "تعذّر فصل الاتصال بأدوات Radient. حاول مرة أخرى.",
        "tools.disconnectTitle": "هل تريد فصل الاتصال بأدوات Radient؟",
        "tools.disconnected": "تم فصل الاتصال بأدوات Radient.",
        "tools.lead": "توصيل الأدوات التي يمكن لوكيلك استخدامها. تتوفر هذه الأدوات عبر MCP مستضاف من Radient وتظهر أسماء أدوات MCP (mcp__radient__*) في DeepSeek Harness.",
        "tools.openAuthAgain": "إعادة فتح صفحة التفويض",
        "tools.openingBrowser": "جارٍ فتح المتصفح…",
        "tools.permissions.base": "يطلب Radient دائمًا mcp:read حتى يتمكن وكيلك من معرفة الأدوات التي يمكن لحسابك استخدامها.",
        "tools.permissions.next": "مطلوبة عند التفويض التالي",
        "tools.permissions.none": "لا توجد أذونات مطلوبة — لم يتم تحديد أي أدوات.",
        "tools.permissions.summary": "الأذونات المطلوبة",
        "tools.permissionsCount.zero": "لا أذونات مطلوبة لأي أداة",
        "tools.permissionsCount.one": "أذونات مطلوبة لأداة واحدة",
        "tools.permissionsCount.two": "أذونات مطلوبة لأداتين",
        "tools.permissionsCount.few": "{n} أدوات لها أذونات مطلوبة",
        "tools.permissionsCount.many": "{n} أداةً لها أذونات مطلوبة",
        "tools.permissionsCount.other": "{n} أداة لها أذونات مطلوبة",
        "tools.policy": "يعتمد توفر الأدوات أيضًا على سياسة MCP في مؤسستك ودورك.",
        "tools.reason.binding": "تغيّر ربط التفويض.",
        "tools.reason.expired": "انتهت صلاحية التفويض.",
        "tools.reason.generic": "يحتاج اتصال الأدوات إلى مراجعة.",
        "tools.reason.missing": "لم يتم منح تفويض الأدوات بعد.",
        "tools.reason.rejected": "تم رفض التفويض.",
        "tools.reason.scope": "تغيّرت الأذونات المطلوبة.",
        "tools.reauthorise": "إعادة التفويض",
        "tools.save": "حفظ الأدوات",
        "tools.saveFailed": "تعذّر حفظ اختيارك للأدوات. حاول مرة أخرى.",
        "tools.saving": "جارٍ الحفظ…",
        "tools.scope.bridge.manage": "إدارة القنوات والأعضاء",
        "tools.scope.bridge.read": "قراءة رسائل الوكلاء والغرف",
        "tools.scope.bridge.write": "إرسال رسائل الوكلاء",
        "tools.scope.guard.read": "قراءة رؤى Guard",
        "tools.scope.hub.read": "البحث في Agent Hub",
        "tools.scope.hub.write": "النشر في Agent Hub",
        "tools.scope.maps.read": "البحث عن الأماكن والمسارات على Google Maps (يتم الدفع لكل استدعاء)",
        "tools.scope.mcp.read": "معرفة أدوات Radient التي يمكن لحسابك استخدامها",
        "tools.scope.pass.read": "قراءة استخدامك ونماذجك في Radient",
        "tools.scope.unknown": "إذن من Radient",
        "tools.scope.vault.read": "عرض البيانات الوصفية لبيانات اعتماد الفريق",
        "tools.selectionChanged": "تغيّر الاختيار — أعد التفويض لتطبيقه.",
        "tools.selectionChangedBody": "يبقى تسجيل دخولك في Radient كما هو.",
        "tools.separateGrants": "تسجيل دخولك في Radient يمنح إذنًا مستقلًا عن تفويض الأدوات. وقد تقيّد سياسة المؤسسة ودورك الأدوات بشكل أكبر.",
        "tools.status.connected": "متصلة",
        "tools.status.connectedBody": "يمكن لوكيلك استخدام أدوات Radient الخاصة بك.",
        "tools.status.connectedCount.zero": "لا يمكن لوكيلك استخدام أدوات من Radient.",
        "tools.status.connectedCount.one": "يمكن لوكيلك استخدام أداة واحدة من Radient.",
        "tools.status.connectedCount.two": "يمكن لوكيلك استخدام أداتين من Radient.",
        "tools.status.connectedCount.few": "يمكن لوكيلك استخدام {n} أدوات من Radient.",
        "tools.status.connectedCount.many": "يمكن لوكيلك استخدام {n} أداةً من Radient.",
        "tools.status.connectedCount.other": "يمكن لوكيلك استخدام {n} أداة من Radient.",
        "tools.status.connecting": "جارٍ الاتصال…",
        "tools.status.connectingBody": "جارٍ إكمال الاتصال مع Radient.",
        "tools.status.disabled": "معطّلة",
        "tools.status.disabledBody": "أدوات Radient متوقفة.",
        "tools.status.failed": "فشل الاتصال",
        "tools.status.failedBody": "تعذّر علينا الاتصال بأدوات Radient.",
        "tools.status.needsAuth": "يحتاج إلى تفويض",
        "tools.status.needsAuthBody": "فوّض أدوات Radient لمنح وكيلك الوصول إليها.",
        "tools.status.noTools": "لا توجد أدوات قيد التشغيل.",
        "tools.status.noToolsBody": "حدّد بعض الأدوات أعلاه واحفظ اختيارك.",
        "tools.status.notConnected": "غير متصلة",
        "tools.status.notConnectedBody": "لا يمكن لوكيلك استخدام أدوات Radient بعد.",
        "tools.status.reauth": "تغيّرت الأذونات — أعد التفويض",
        "tools.status.reauthBody": "فوّض الأذونات الجديدة لتطبيقها. يبقى تسجيل دخولك في Radient كما هو.",
        "tools.status.reconnecting": "جارٍ إعادة الاتصال…",
        "tools.status.reconnectingBody": "جارٍ إعادة الاتصال بأدوات Radient.",
        "tools.status.waiting": "بانتظار التفويض",
        "tools.status.waitingBody": "أكمل التفويض في متصفحك. يتم تحديث هذه الصفحة عند انتهائك.",
        "tools.tab": "الأدوات",
        "tools.teamPlan": "خطة Team",
        "tools.tool.bridge.desc": "إرسال رسائل الوكلاء وقراءتها في قنوات مؤسستك ومحادثاتها الجماعية.",
        "tools.tool.bridge.name": "Team Bridge",
        "tools.tool.guard.desc": "قراءة رؤى ضوابط الحماية والاستخدام والتشخيص من Guard لك أو لمؤسستك.",
        "tools.tool.guard.name": "Guard",
        "tools.tool.hub.desc": "اسمح لوكيلك بالبحث عن الوكلاء والمهارات والفرق وسحبها ونشرها.",
        "tools.tool.hub.name": "Agent Hub",
        "tools.tool.maps.desc": "اسمح لوكيلك بالبحث عن الأماكن والمسارات والخرائط على Google Maps. تُخصم رسوم كل استدعاء من رصيدك في Radient بأسعار Google. تُعرض النتائج على الشاشة وتوضع علامة عليها لعدم قراءتها بصوت عالٍ.",
        "tools.tool.maps.name": "Radient Maps",
        "tools.tool.pass.desc": "اسمح لوكيلك بقراءة استخدامك في Radient والنماذج المتاحة.",
        "tools.tool.pass.name": "استخدام الحساب",
        "tools.tool.vault.desc": "عرض بيانات اعتماد الفريق وفتحها في Radient Console. لا تدخل القيم السرية إلى المحادثة مطلقًا.",
        "tools.tool.vault.name": "Vault",
        "tools.unavailable": "أدوات Radient غير متاحة في هذه الجلسة من DeepSeek Harness.",
        "voice.about": "حول تحويل الصوت إلى نص من Radient وVoice Lock",
        "voice.aboutBody": "يرسل تحويل الصوت إلى نص من Radient تسجيلاتك الصوتية المنطوقة إلى خدمة الصوت لدى Radient. تتم معالجة صوت التسجيل التعريفي في الذاكرة ثم يتم التخلص منه، ويخزّن Radient بصمة صوتية مشفرة لكل ملف. وعند تشغيل Voice Lock، لا يزال الصوت يُرسل إلى Radient، لكن لا يتم تحويل غير صوتك المسجّل إلى نص.",
        "voice.sttTitle": "تحويل الصوت إلى نص من Radient",
        "voice.sttLead": "استخدم تحويل الصوت إلى نص من Radient للإملاء في DeepSeek Harness. يتم إرسال التسجيلات الصوتية التي تسجلها إلى خدمة الصوت لدى Radient لتحويلها إلى نص.",
        "voice.sttBackground": "قد يشمل التعرّف الصوتي القياسي أصواتًا أخرى وكلامًا في الخلفية ضمن تسجيلك. ويمكن لميزة Voice Lock أدناه تقييد التحويل إلى النص بصوتك المسجّل فقط.",
        "voice.sttToggle": "استخدام تحويل الصوت إلى نص من Radient للإملاء",
        "voice.sttOn": "مفعّل — يستخدم الإملاء تحويل الصوت إلى نص من Radient.",
        "voice.sttOff": "متوقف — يستخدم الإملاء {provider}.",
        "voice.useStt": "استخدام تحويل الصوت إلى نص من Radient",
        "voice.lockTitle": "Voice Lock",
        "voice.lockLead": "Voice Lock اختياري. يعمل على تصفية تحويل الصوت إلى نص بحيث لا يتم تحويل غير صوتك المسجّل إلى نص. ولا يزال الصوت يُرسل إلى Radient للمعالجة.",
        "voice.lockToggle": "استخدام Voice Lock للإملاء",
        "voice.lockOn": "مفعّل — تتم تصفية الإملاء ليشمل صوتك المسجّل فقط.",
        "voice.lockOff": "متوقف — سيقوم تحويل الصوت إلى نص من Radient بنسخ التسجيل بشكل طبيعي.",
        "voice.lockNeedsStt": "شغّل تحويل الصوت إلى نص من Radient أعلاه أولًا.",
        "voice.lockNeedsProfile": "أعدّ ملفًا صوتيًا لتشغيل Voice Lock.",
        "voice.lockOnDone": "Voice Lock مفعّل للإملاء.",
        "voice.lockOffDone": "Voice Lock متوقف. يظل تحويل الصوت إلى نص من Radient مفعّلًا.",
        "voice.consent.agree": "أوافق وأبدأ التسجيل",
        "voice.consent.checkbox": "أفهم وأمنح تفويضًا بتسجيل بصمتي الصوتية (v{version}).",
        "voice.consent.fieldsLabel": "بيان الخصوصية الكامل",
        "voice.consent.heading.batch": "التحويل إلى النص على دفعات",
        "voice.consent.heading.enrollment": "كيفية معالجة صوت التسجيل التعريفي",
        "voice.consent.heading.live": "التحويل المباشر إلى النص",
        "voice.consent.heading.retention": "الاحتفاظ بالبيانات وحذفها",
        "voice.consent.heading.storage": "كيفية تخزين بصمتك الصوتية",
        "voice.consent.heading.vendor": "شروط مزوّد التحويل إلى النص",
        "voice.consent.lead": "اقرأ عبارتين قصيرتين بصوت عالٍ حتى لا يحتفظ الإملاء إلا بصوتك.",
        "voice.consent.limitExpiry": "تنتهي صلاحية الملفات بعد {n} من الأشهر دون استخدام.",
        "voice.consent.limitProfiles": "يمكن إضافة ما يصل إلى {n} من ملفات الصوت.",
        "voice.consent.limitSamples": "يمكن تسجيل ما يصل إلى {n} من العينات لكل ملف.",
        "voice.consent.loadFailed": "تعذّر تحميل بيان الخصوصية. تحقّق من اتصالك وحاول مرة أخرى.",
        "voice.consent.loading": "جارٍ تحميل بيان الخصوصية…",
        "voice.consent.noDetails": "لا توجد تفاصيل إضافية عن الخصوصية.",
        "voice.consent.stale": "تغيّر بيان الخصوصية. راجع الشروط المحدّثة وأكّدها للمتابعة.",
        "voice.consent.title": "إعداد Voice Lock",
        "voice.consent.version": "إصدار التفويض {version}",
        "voice.consent.zeroRetention": "وضع عدم الاحتفاظ بالبيانات",
        "voice.currentOther": "تحويل الصوت إلى نص من Radient مفعّل، لكن DeepSeek Harness يستخدم {provider} للإملاء.",
        "voice.defaultChanged": "تم تغيير الملف الصوتي الافتراضي.",
        "voice.defaultFailed": "تعذّر تغيير الملف الصوتي الافتراضي. حاول مرة أخرى.",
        "voice.error.clipped": "كان الصوت مرتفعًا جدًا على الميكروفون. ابتعد قليلًا وحاول مرة أخرى.",
        "voice.error.consentStale": "تغيّر بيان الخصوصية. راجع الشروط المحدّثة وأكّدها للمتابعة.",
        "voice.error.generic": "فشل معايرة الصوت. تحقّق من الميكروفون وحاول مرة أخرى.",
        "voice.error.invalidAudio": "تعذّرت قراءة هذا التسجيل. تحقّق من الميكروفون وحاول مرة أخرى.",
        "voice.error.limit": "لقد بلغت الحد الأقصى لعدد الملفات الصوتية. احذف ملفًا لإضافة آخر.",
        "voice.error.lowSnr": "يوجد ضوضاء خلفية كثيرة. اقترب من الميكروفون أو انتقل إلى مكان أكثر هدوءًا، ثم حاول مرة أخرى.",
        "voice.error.multiSpeaker": "تم رصد أكثر من صوت واحد. سجّل بنفسك في مكان هادئ وحاول مرة أخرى.",
        "voice.error.personalAuth": "يتطلب تحويل الصوت إلى نص من Radient تسجيل دخول شخصي في Radient. سجّل الدخول مجددًا للمتابعة.",
        "voice.error.plan": "Voice Lock غير مشمول في خطتك.",
        "voice.error.sampleLimit": "يحتوي هذا الملف بالفعل على الحد الأقصى من العينات.",
        "voice.error.tooLarge": "كان حجم التسجيل كبيرًا جدًا لتحميله. جرّب عبارة أقصر.",
        "voice.error.tooLong": "كان التسجيل طويلًا جدًا. انطق العبارة بوتيرة طبيعية ثم توقف.",
        "voice.error.tooShort": "كان التسجيل قصيرًا بعض الشيء. انطق العبارة كاملة بصوت عالٍ وحاول مرة أخرى.",
        "voice.errors.network": "تعذّر الوصول إلى Radient. تحقّق من اتصالك وحاول مرة أخرى.",
        "voice.mic.back": "رجوع",
        "voice.mic.deniedBody": "اسمح بالوصول إلى الميكروفون لهذا الموقع في متصفحك، ثم حاول مرة أخرى.",
        "voice.mic.deniedBodyDesktop": "اسمح بالوصول إلى الميكروفون لتطبيق DeepSeek Harness في إعدادات النظام، ثم حاول مرة أخرى.",
        "voice.mic.deniedTitle": "الوصول إلى الميكروفون محظور.",
        "voice.mic.insecureBody": "افتح DeepSeek Harness عبر اتصال آمن لإعداد Voice Lock.",
        "voice.mic.insecureTitle": "لا يمكن لهذه الصفحة استخدام الميكروفون.",
        "voice.mic.noneBody": "وصّل ميكروفونًا، ثم حاول مرة أخرى.",
        "voice.mic.noneTitle": "لم يتم العثور على ميكروفون.",
        "voice.mic.permissionHint": "سيطلب متصفحك إذن الوصول إلى الميكروفون.",
        "voice.mic.processingErrorBody": "حاول التسجيل مرة أخرى.",
        "voice.mic.processingErrorTitle": "تعذّرت معالجة هذا التسجيل.",
        "voice.mic.recordingErrorBody": "حاول التسجيل مرة أخرى.",
        "voice.mic.recordingErrorTitle": "توقف التسجيل بشكل غير متوقع.",
        "voice.mic.unavailableBody": "أغلق أي تطبيق يستخدم الميكروفون، ثم حاول مرة أخرى.",
        "voice.mic.unavailableTitle": "الميكروفون غير متاح.",
        "voice.mic.unsupportedBody": "استخدم تطبيق سطح المكتب DeepSeek Harness Desktop أو متصفحًا حديثًا لإعداد Voice Lock.",
        "voice.mic.unsupportedTitle": "لا يمكن لهذا المتصفح تسجيل الصوت.",
        "voice.notAuth": "Voice Lock مرشّح صوتي فقط، وليس عامل مصادقة أبدًا.",
        "voice.offDone": "تم إيقاف تحويل الصوت إلى نص من Radient. يستخدم الإملاء {provider} مجددًا.",
        "voice.onDone": "تحويل الصوت إلى نص من Radient مفعّل للإملاء.",
        "voice.profiles.add": "إضافة ملف صوتي",
        "voice.profiles.addSample": "إضافة عينة ميكروفون",
        "voice.profiles.created": "تم حفظ الملف الصوتي.",
        "voice.profiles.default": "افتراضي",
        "voice.profiles.deleteBody": "سيؤدي هذا إلى حذف {label} وبياناته الصوتية من حسابك في Radient. لا يمكن التراجع عن هذا الإجراء.",
        "voice.profiles.deleteBodyOnly": "هذا هو ملفك الصوتي الوحيد. إذا كان Voice Lock مفعّلًا، فسيتم إيقافه؛ أما إعداد تحويل الصوت إلى نص من Radient فيظل دون تغيير.",
        "voice.profiles.deleteConfirm": "حذف الملف الصوتي",
        "voice.profiles.deleteTitle": "هل تريد حذف هذا الملف الصوتي؟",
        "voice.profiles.deleted": "تم حذف الملف الصوتي.",
        "voice.profiles.editLabel": "تعديل التسمية",
        "voice.profiles.empty": "لا يوجد ملف صوتي بعد",
        "voice.profiles.emptyBody": "أعدّ ملفًا صوتيًا لتشغيل Voice Lock. ستقرأ عبارتين قصيرتين.",
        "voice.profiles.expires": "تنتهي الصلاحية في {date}",
        "voice.profiles.fallbackLabel": "ملف صوتي {n}",
        "voice.profiles.labelLabel": "تسمية الملف",
        "voice.profiles.lastUsed": "آخر استخدام في {date}",
        "voice.profiles.limit": "لقد بلغت الحد الأقصى لعدد الملفات الصوتية ({n}). احذف ملفًا لإضافة ملف آخر.",
        "voice.profiles.loadFailed": "تعذّر تحميل ملفاتك الصوتية.",
        "voice.profiles.loading": "جارٍ تحميل الملفات الصوتية",
        "voice.profiles.neverUsed": "لم يتم استخدامه",
        "voice.profiles.renameSave": "حفظ التسمية",
        "voice.profiles.renamed": "تم تحديث تسمية الملف.",
        "voice.profiles.sampleLimit": "وصل هذا الملف بالفعل إلى الحد الأقصى من العينات ({n}).",
        "voice.profiles.sensitivityTitle": "الحساسية لملف {label}",
        "voice.profiles.setup": "إعداد Voice Lock",
        "voice.profiles.setupTime": "يستغرق حوالي 30 ثانية.",
        "voice.profiles.test": "اختبار الميكروفون",
        "voice.profiles.titleMany": "الملفات الصوتية",
        "voice.profiles.titleOne": "الملف الصوتي",
        "voice.profiles.useForDictation": "استخدام {label} للإملاء",
        "voice.providerFailed": "تعذّر تبديل مزوّد الإملاء. حاول مرة أخرى.",
        "voice.providerFallback": "المزوّد السابق",
        "voice.providerName": "تحويل الصوت إلى نص من Radient",
        "voice.providerUnknown": "لا يعرض DeepSeek Harness المزوّد المحدّد.",
        "voice.record.canStop": "يمكنك التوقف الآن.",
        "voice.record.cancel": "إلغاء",
        "voice.record.checking": "جارٍ فحص الصوت…",
        "voice.record.elapsed": "{s} s",
        "voice.record.gotIt": "تم",
        "voice.record.keepGoing": "تابع…",
        "voice.record.label": "تسمية الملف",
        "voice.record.labelDefault": "صوتي",
        "voice.record.listening": "جارٍ الاستماع…",
        "voice.record.max": "30 s كحد أقصى",
        "voice.record.minHelp": "تحدّث بشكل طبيعي لمدة 5 إلى 8 ثوانٍ تقريبًا، ثم توقف.",
        "voice.record.normalInstruction": "انطق هذا بصوتك المعتاد.",
        "voice.record.notAuth": "Voice Lock مرشّح صوتي فقط، وليس عامل مصادقة أبدًا.",
        "voice.record.overview": "أعدّ Voice Lock وسجّل مقطعين صوتيين قصيرين.",
        "voice.record.phraseNormal": "انظر في مساحة العمل هذه وأخبرني بالتغييرات التي ما زالت تحتاج إلى مراجعة.",
        "voice.record.phraseQuiet": "لخّص الملاحظات من بعد ظهر اليوم وأخبرني بما يحتاج إلى اهتمام قبل صباح الغد.",
        "voice.record.phraseSample": "اعرض التحديثات الأخيرة لمساحة العمل هذه ووضّح ما يحتاج إلى قرار.",
        "voice.record.quietInstruction": "أرجع إلى الوراء قليلًا وانطق هذا بصوت أهدأ قليلًا.",
        "voice.record.quietOptional": "سجّل الآن المقطع الأكثر هدوءًا لإكمال ملفك الصوتي.",
        "voice.record.recordQuiet": "تسجيل مقطع أكثر هدوءًا",
        "voice.record.requesting": "بانتظار إذن الوصول إلى الميكروفون…",
        "voice.record.retakeQuiet": "إعادة تسجيل المقطع الأكثر هدوءًا",
        "voice.record.retry": "حاول مرة أخرى",
        "voice.record.save": "حفظ البصمة الصوتية",
        "voice.record.saveFailed": "لم يتمكن Radient من حفظ ملفك الصوتي. حاول مرة أخرى.",
        "voice.record.savedBoth": "التسجيلان جاهزان.",
        "voice.record.savedBothBody": "يمكنك إعادة تسجيل المقطع الأكثر هدوءًا أو حفظ ملفك الآن.",
        "voice.record.savedNormal": "تم حفظ تسجيلك المعتاد في الذاكرة.",
        "voice.record.saving": "جارٍ حفظ ملفك الصوتي…",
        "voice.record.secondsReadout": "تم تسجيل {s} ثانية. استهدف من 5 إلى 8 ثوانٍ.",
        "voice.record.start": "بدء التسجيل",
        "voice.record.step.consent": "الخطوة 1 من 3 · التفويض",
        "voice.record.step.normal": "الخطوة 2 من 3 · الصوت المعتاد",
        "voice.record.step.quiet": "الخطوة 3 من 3 · صوت أهدأ",
        "voice.record.stop": "انتهيت من الكلام",
        "voice.record.tooShort": "كان التسجيل قصيرًا بعض الشيء. انطق العبارة كاملة بصوت عالٍ وحاول مرة أخرى.",
        "voice.sample.added": "تمت إضافة عينة الميكروفون.",
        "voice.sample.failed": "تعذّر إضافة عينة الميكروفون هذه. حاول مرة أخرى.",
        "voice.sample.lead": "سجّل باستخدام الميكروفون الذي تريد أن يتعرّف عليه هذا الملف.",
        "voice.sample.title": "إضافة عينة ميكروفون",
        "voice.sensitivity.failed": "تعذّر حفظ الحساسية. حاول مرة أخرى.",
        "voice.sensitivity.help.relaxed": "أسهل في التطابق في البيئات الأكثر ضوضاء.",
        "voice.sensitivity.help.standard": "تطابق متوازن لبيئات المكتب والغرف اليومية.",
        "voice.sensitivity.help.strict": "تطابق أكثر صرامة. قد يتم رفض صوتك أكثر من المعتاد.",
        "voice.sensitivity.relaxed": "متساهلة",
        "voice.sensitivity.standard": "قياسية",
        "voice.sensitivity.strict": "صارمة",
        "voice.speechUnavailable": "الإملاء غير مفعّل في DeepSeek Harness.",
        "voice.speechUnavailableHelp": "فعّل Voice Input في الإضافات، ثم عد إلى هنا.",
        "voice.tab": "تحويل الصوت إلى نص",
        "voice.test.again": "إعادة الاختبار",
        "voice.test.cancel": "إلغاء",
        "voice.test.checking": "جارٍ فحص صوتك…",
        "voice.test.details": "التفاصيل",
        "voice.test.done": "تم",
        "voice.test.effectiveThreshold": "العتبة الفعلية {threshold}",
        "voice.test.failClosedNote": "بالإعداد الحالي، سيتم حظر هذا الإملاء.",
        "voice.test.failed": "تعذّر اختبار الميكروفون. حاول مرة أخرى.",
        "voice.test.lead": "انطق جملة قصيرة. سيتحقّق Voice Lock من تطابقها مع {label}.",
        "voice.test.matched": "تطابق مع صوتك",
        "voice.test.matchedBody": "سيحتفظ Voice Lock بهذا الإملاء.",
        "voice.test.notMatched": "لم يتطابق مع صوتك",
        "voice.test.notMatchedBody": "لن يحتفظ Voice Lock بهذا الإملاء. حاول مرة أخرى في مكان هادئ. وإذا كنت قد غيّرت الميكروفون، فأضف عينة ميكروفون.",
        "voice.test.score": "درجة التطابق {score}",
        "voice.test.snr": "نسبة الإشارة إلى الضوضاء {snr} dB",
        "voice.test.start": "بدء الاختبار",
        "voice.test.threshold": "العتبة {threshold}",
        "voice.test.title": "اختبار الميكروفون",
        "voice.test.voiced": "مدة الكلام {seconds} s",
        "voice.record.maxSeconds": "{s} s كحد أقصى",
        "voice.test.hint": "سجّل من 2 إلى 5 ثوانٍ، ثم توقف.",
        "voice.test.readout": "تم تسجيل {s} ثانية.",
        "voice.failClosed": "إذا لم يتمكن Voice Lock من مطابقة صوتك، فسيتم حظر الإملاء.",
        "voice.currentProviderLine": "مزوّد الإملاء الحالي في DSH: {provider}",
        "voice.profiles.count.zero": "لا توجد ملفات صوتية",
        "voice.profiles.count.one": "ملف صوتي واحد",
        "voice.profiles.count.two": "ملفان صوتيان",
        "voice.profiles.count.few": "{n} ملفات صوتية",
        "voice.profiles.count.many": "{n} ملفًا صوتيًا",
        "voice.profiles.count.other": "{n} ملف صوتي",
        "account.signInAgain": "إعادة تسجيل الدخول",
        "account.signOut.residual": "يبقى رمز الوصول الحالي صالحًا حتى انتهاء صلاحيته. فصل الأدوات ينهي الاتصال بها في هذه النسخة من DeepSeek Harness فقط؛ ولإنهاء الوصول في الأماكن الأخرى، ألغِه من Radient Console.",
        "hub.org.teamPlanTitle": "مساحة {org} الخاصة في Agent Hub جزء من خطة Team.",
        "hub.org.teamPlanBody": "شارك الوكلاء والمهارات والفرق بخصوصية مع مؤسستك.",
        "hub.org.viewTeamPlan": "عرض خطة Team",
        "hub.org.noAccess": "ليس لديك إذن بالوصول إلى مساحة {org} الخاصة في Agent Hub.",
        "hub.org.askAdmin": "اطلب من مالك المؤسسة أو مسؤولها الترقية.",
        "voice.record.discardTitle": "هل تريد إيقاف إعداد Voice Lock؟",
        "voice.record.discardBody": "لن يتم حفظ تسجيلاتك.",
        "voice.record.keepRecording": "متابعة التسجيل",
        "voice.record.discard": "تجاهل التسجيلات",
        "voice.record.back": "رجوع",
        "voice.record.retakeNormal": "إعادة تسجيل المقطع المعتاد",
        "guard.tab": "Guard",
        "guard.intro": "Radient Guard برنامج اختياري للقياس عن بُعد خاص بكل مؤسسة في DeepSeek Harness. يختلف هذا التبويب عن أدوات Guard التي يمكن لوكيلك توصيلها في تبويب «الأدوات». تتطلب المشاركة تفويضك هنا، إلى جانب تشغيل مفتاح المشاركة بشكل مستقل بعد تفعيل التفويض.",
        "guard.loading": "جارٍ التحقّق من حالة Radient Guard…",
        "guard.loadingAction": "جارٍ التحقّق…",
        "guard.refresh": "التحقّق من الحالة",
        "guard.openConsole": "فتح Guard في Radient Console",
        "guard.unknownOrg": "مؤسستك",
        "guard.error.loadTitle": "تعذّر التحقّق من Radient Guard.",
        "guard.error.loadBody": "تعذّر تحميل حالة Guard. تحقّق من اتصالك وحاول مرة أخرى.",
        "guard.error.load": "تعذّر التحقّق من حالة Radient Guard.",
        "guard.error.consent": "لم يتمكن Guard من تسجيل اختيارك. حاول مرة أخرى.",
        "guard.error.share": "لم يتمكن Guard من تغيير مفتاح المشاركة. حاول مرة أخرى.",
        "guard.error.stop": "لم يتمكن Guard من إيقاف المشاركة. حاول مرة أخرى.",
        "guard.unavailable.title": "Radient Guard غير متاح لهذه المؤسسة.",
        "guard.unavailable.body": "قد يكون Guard متوقفًا، أو قد لا يملك هذا الحساب إذن الوصول. يمكن لمالك المؤسسة أو مسؤولها التحقّق من ذلك في Radient Console.",
        "guard.orgOff.title": "Radient Guard متوقف لدى {org}.",
        "guard.orgOff.body": "يمكن لمالك المؤسسة أو مسؤولها تشغيله في Radient Console.",
        "guard.lapsed.title": "يحتاج Radient Guard إلى خطة Team نشطة لدى {org}.",
        "guard.lapsed.body": "انتهت خطة Team الخاصة بالمؤسسة. اطلب من المالك أو مسؤول تجديدها، أو افتح Radient Console لعرض الخطة.",
        "guard.membership.title": "انتهت عضويتك في {org}.",
        "guard.membership.body": "تم إيقاف مشاركة Guard لهذا الحساب. اطلب من مالك المؤسسة أو مسؤولها المساعدة إذا كنت بحاجة إلى الوصول مجددًا.",
        "guard.stopped.title": "لقد أوقفت مشاركة إحصاءات Guard.",
        "guard.stopped.body": "لا يتم مشاركة أي شيء من هذا الجهاز. تحقّق من حالة Guard مجددًا إذا أردت المشاركة.",
        "guard.stopped.serverTitle": "تم إيقاف مشاركة Guard لهذا الجهاز.",
        "guard.stopped.serverBody": "لم يعد DeepSeek Harness يرسل قياسات Guard عن بُعد من هذا الجهاز. تحقّق من الحالة لمعرفة ما إذا كان يمكن استئناف المشاركة.",
        "guard.unknown.title": "لم يتم تحميل حالة Guard بعد.",
        "guard.unknown.body": "تحقّق من الحالة لمعرفة ما إذا كانت مؤسستك تستخدم Guard.",
        "guard.prompt.title": "مشاركة إحصاءات Guard مع {org}؟",
        "guard.prompt.wouldSend": "من هذا الجهاز، وعلى الأدوار الجديدة التي تبدأها في DeepSeek Harness بعد تشغيل المشاركة فقط، سيرسل Guard:",
        "guard.prompt.never": "لا يُرسل مطلقًا: مسارات الملفات، والأوامر، والموجّهات، والكود، ومخرجات النموذج، أو وسيطات الأدوات.",
        "guard.prompt.inProgress": "لا يتم تضمين أي دور كان قيد التنفيذ بالفعل عند تشغيل المشاركة مطلقًا.",
        "guard.prompt.onlyTrace": "ترسل هذه النسخة من DeepSeek Harness فقط توقيت المهام خطوة بخطوة (trace_detail). ولا تجمع نطاقات البيانات الأخرى المدرجة أعلاه.",
        "guard.prompt.v1": "لا تتوفر في هذه النسخة أداة لاختيار الجلسات ولا فحص للمحتوى على الجهاز بعد. وطالما كانت المشاركة مفعّلة، يتم تضمين كل دور جديد على هذا الجهاز، بما في ذلك الدور الجديد داخل جلسة مفتوحة بالفعل. ولا يتم تضمين أي دور كان قيد التنفيذ بالفعل عند تشغيل المشاركة مطلقًا.",
        "guard.prompt.whoSees": "من يرى ماذا",
        "guard.prompt.whoSeesBody": "لا ينطبق الحد الأدنى البالغ 5 أشخاص في الرسوم البيانية التجميعية للأحداث والتقارير على التشخيصات الأمنية. إذا شاركت التوقيت مع مسؤولي المؤسسة، فيمكنهم رؤية المدة التي استغرقتها كل خطوة، إلى جانب اسمك وبريدك الإلكتروني، لكن دون محتوى الخطوات. وإذا شاركت إشارات الأمان على ذلك الجهاز أيضًا، فيمكن لمسؤولي المؤسسة والمساعدين الذين يمنحونهم إذنًا بقراءة التشخيصات رؤية أعداد الموافقات المؤهلة وأوقات الانتظار لمساحة العمل ولك باسمك. ولا يمكن لأي منهما الاطلاع على مراجعة الذكاء الاصطناعي الخاصة بك.",
        "guard.prompt.dontShare": "عدم المشاركة",
        "guard.prompt.keepCurrent": "الإبقاء على الوضع الحالي",
        "guard.prompt.decideLater": "التقرير لاحقًا",
        "guard.prompt.share": "مشاركة",
        "guard.prompt.shareNew": "مشاركة العناصر الجديدة",
        "guard.prompt.dismissed": "لا يتم مشاركة أي شيء. يمكنك مراجعة العرض مجددًا أو التحقّق من الحالة لاحقًا.",
        "guard.prompt.dismissedWidened": "ما زلت تشارك فقط ما وافقت عليه من قبل. يمكنك مراجعة العرض مجددًا أو التحقّق من الحالة لاحقًا.",
        "guard.prompt.reviewAgain": "مراجعة عرض Guard",
        "guard.scope.new": "جديد",
        "guard.scope.decisions": "نتائج ضوابط الحماية: ما إذا كان كل فحص قد سمح أو سأل أو حظر، ونوع القاعدة",
        "guard.scope.taskTime": "وقت المهمة، في نطاقات مثل 5 إلى 15 دقيقة",
        "guard.scope.reviewCycles": "جولات المراجعة لكل تغيير، وما إذا تم دمجها أو إغلاقها",
        "guard.scope.reports": "التقارير التي تختار إرسالها من الإعدادات، مثل الاشتباه في مفتاح مكشوف، أو الحظر المفرط، أو مشكلة أخرى. لا يظهر لمسؤولي {org} في الرسوم البيانية التجميعية سوى أعداد أنواع التقارير التي أرسلها 5 أشخاص على الأقل في ذلك اليوم. لا يمكن لأي شخص في {org} فتح تقريرك. ولا يفتح موظفو Radient تقريرًا إلا عندما تطلب منا المساعدة بشأنه أو يقتضي القانون ذلك.",
        "guard.scope.traceDetail": "التوقيت النسبي لمهامك خطوة بخطوة، دون محتوى (يُحتفظ به 14 يومًا)",
        "guard.scope.adminShare": "السماح لمسؤولي {org} برؤية توقيت مهامك خطوة بخطوة مع اسمك وبريدك الإلكتروني، دون معرّف جهازك أو الوقت الدقيق لتسجيل التتبّع",
        "guard.scopeShort.decisions": "نتائج ضوابط الحماية",
        "guard.scopeShort.taskTime": "وقت المهمة",
        "guard.scopeShort.reviewCycles": "جولات المراجعة",
        "guard.scopeShort.reports": "التقارير",
        "guard.scopeShort.traceDetail": "التوقيت خطوة بخطوة",
        "guard.scopeShort.adminShare": "المشاركة مع المسؤولين",
        "guard.reason.newOrg": "شغّلت {org} ميزة Radient Guard.",
        "guard.reason.widened": "تريد {org} جمع المزيد: {scopes}. حتى تختار، يستمر Guard في مشاركة ما وافقت عليه من قبل فقط.",
        "guard.reason.reactivated": "أعادت {org} تشغيل Radient Guard. لا يتم مشاركة أي شيء حتى تختار مجددًا.",
        "guard.reason.planGap": "انتهت خطة Team لدى {org} ثم أُعيد تفعيلها، لذا يحتاج Guard إلى إجابتك مجددًا. لا يتم مشاركة أي شيء حتى تختار.",
        "guard.reason.newDevice": "هذا جهاز كمبيوتر جديد لحسابك في Radient. أنت تختار لكل جهاز كمبيوتر على حدة، لذا اختر لهذا الجهاز.",
        "guard.reason.rejoined": "لقد عدت إلى {org}. انتهى ردك السابق عند مغادرتك، لذا اختر مجددًا.",
        "guard.reason.unknown": "راجع ما تطلب {org} مشاركته عبر Guard.",
        "guard.sharing.titleOn": "يشارك DeepSeek Harness قياسات Guard عن بُعد مع {org}",
        "guard.sharing.titleOff": "لقد سمحت بمشاركة Guard مع {org}",
        "guard.sharing.sub": "لا يشارك DeepSeek Harness قياسات Guard عن بُعد من هذا الجهاز إلا بعد تشغيل المفتاح أدناه.",
        "guard.sharing.on": "المشاركة مفعّلة لأدوار DeepSeek Harness الجديدة.",
        "guard.sharing.off": "المشاركة متوقفة عن أدوار DeepSeek Harness الجديدة.",
        "guard.sharing.switchLabel": "مشاركة أدوار DeepSeek Harness الجديدة",
        "guard.sharing.switchDesc": "يشمل الأدوار الجديدة التي تبدأ أثناء تشغيل هذا المفتاح. لا يتم تضمين أي دور قيد التنفيذ بالفعل مطلقًا.",
        "guard.sharing.v1": "لا تتوفر في هذه النسخة أداة لاختيار الجلسات ولا فحص للمحتوى على الجهاز. يتم تضمين كل دور جديد أثناء تشغيل المفتاح، بما في ذلك الدور الجديد داخل جلسة مفتوحة بالفعل. ولا يتم تضمين أي دور كان قيد التنفيذ بالفعل عند تشغيل المشاركة مطلقًا.",
        "guard.sharing.scopeNote": "ينطبق المفتاح على الأدوار الجديدة على هذا الجهاز. يؤدي إيقاف المشاركة إلى إنهاء تفويضك على جميع أجهزة الكمبيوتر الخاصة بك.",
        "guard.sharing.onlyTrace": "تجمع هذه النسخة فقط توقيت المهام خطوة بخطوة (trace_detail)، وليس نطاقات البيانات الأخرى.",
        "guard.sharing.scopes": "نطاقات الجمع التي سمحت بها: {scopes}.",
        "guard.sharing.pendingNone": "لا توجد آثار في انتظار الإرسال.",
        "guard.sharing.pending.zero": "لا آثار في انتظار الإرسال",
        "guard.sharing.pending.one": "أثر واحد في انتظار الإرسال",
        "guard.sharing.pending.two": "أثران في انتظار الإرسال",
        "guard.sharing.pending.few": "{n} آثار في انتظار الإرسال",
        "guard.sharing.pending.many": "{n} أثرًا في انتظار الإرسال",
        "guard.sharing.pending.other": "{n} أثر في انتظار الإرسال",
        "guard.sharing.stop": "إيقاف المشاركة",
        "guard.sharing.noTrace": "لا يشمل هذا التفويض التوقيت خطوة بخطوة (trace_detail)، لذا يتعذّر على DeepSeek Harness إرسال آثار Guard. يستطيع مالك المؤسسة أو مسؤولها توسيع عرض Guard في Radient Console؛ تحقّق من الحالة هنا بعد ذلك للرد عليه.",
        "guard.stop.title": "إيقاف المشاركة مع {org}؟",
        "guard.stop.body": "يوقف هذا أيضًا المشاركة من أجهزة الكمبيوتر الأخرى. يتوقف Guard فورًا عن الإرسال من جميع أجهزة الكمبيوتر الخاصة بك ويحذف بيانات توقيتك خطوة بخطوة. تختفي النسخ المخزّنة احتياطيًا خلال 31 يومًا. تبقى السجلات الأخرى التي أرسلتها بالفعل حتى انتهاء مدتها: الإحصاءات الخام بعد 90 يومًا، والإجماليات والتقارير المنشورة بعد 180 يومًا. تبقى الإجماليات السابقة التي شملتك منشورة، لكنها لا تعرضك بشكل منفرد أبدًا.",
        "guard.stop.bodyNoTrace": "يوقف هذا أيضًا المشاركة من أجهزة الكمبيوتر الأخرى. يتوقف Guard فورًا عن الإرسال من جميع أجهزة الكمبيوتر الخاصة بك. تبقى السجلات الأخرى التي أرسلتها بالفعل حتى انتهاء مدتها: الإحصاءات الخام بعد 90 يومًا، والإجماليات والتقارير المنشورة بعد 180 يومًا. تبقى الإجماليات السابقة التي شملتك منشورة، لكنها لا تعرضك بشكل منفرد أبدًا.",
        "guard.stop.confirm": "إيقاف المشاركة",
        "guard.stop.keep": "الإبقاء على المشاركة",
        "guard.announce.shared": "تم تسجيل تفويض Guard: {org}.",
        "guard.announce.sharingOn": "المشاركة مفعّلة لأدوار DeepSeek Harness الجديدة.",
        "guard.announce.sharingOff": "المشاركة متوقفة عن أدوار DeepSeek Harness الجديدة.",
        "guard.announce.stopped": "توقفت مشاركة Guard. لا يتم مشاركة أي شيء من هذا الجهاز.",
        "tools.saveAndAuthorize": "حفظ ومنح الإذن",
        "tools.scopeChangeWarning": "يتطلب تغيير مجموعات الأدوات إعادة منح إذن OAuth في Radient (بما في ذلك Google Maps عند تحديد Maps) ويعيد اتصال Team Bridge وAgent Hub باختصار إلى جانب Maps. يمكنك استعادة الأذونات السابقة لإعادة اختيارك السابق دون مطالبة المتصفح.",
        "tools.revertPermissions": "استعادة الأذونات السابقة",
        "tools.revertedPermissions": "تمت استعادة أذونات الأدوات السابقة.",
        "tools.status.mapsGrantMismatch": "عدم تطابق في إذن Maps",
        "tools.status.mapsGrantMismatchBody": "لا تزال أدوات Google Maps موجودة في منح إذن Radient لديك بينما Maps متوقف. وهي محظورة في DeepSeek Harness؛ افصل أدوات Radient لمسح الإذن المحفوظ فورًا، أو أعد منح الإذن بدون Maps.",
        "tools.reason.mapsGrantMismatch": "أدوات Maps محظورة حتى تقطع الاتصال أو تعيد منح الإذن."
      },
      "pt": {
        "a11y.opensInConsole": "(abre em Radient Console)",
        "a11y.opensInNewTab": "(abre em uma nova aba)",
        "a11y.progress": "Progresso",
        "a11y.recordingProgress": "Progresso da gravação",
        "a11y.tabs": "Seções do Radient",
        "account.account.signOut": "Sair",
        "account.account.signedInAs": "Conectado como {email}",
        "account.account.title": "Conta",
        "account.chip.credits": "{amount} créditos",
        "account.chip.creditsUnavailable": "Créditos indisponíveis",
        "account.chip.paymentIssue": "Plano Team · problema de pagamento",
        "account.chip.planEnded": "Plano Team encerrado",
        "account.chip.trial": "Teste Team",
        "account.chip.trialEnded": "Teste Team encerrado",
        "account.chip.trialEndsToday": "Teste Team · termina hoje",
        "account.credits.add": "Adicionar créditos",
        "account.credits.balance": "Saldo de créditos",
        "account.credits.empty": "Seu saldo está zerado. Adicione créditos para continuar usando modelos e ferramentas pagos.",
        "account.credits.failed": "Não foi possível carregar seu saldo de créditos.",
        "account.credits.held": "{amount} reservados",
        "account.credits.last30": "Últimos 30 dias",
        "account.credits.loading": "Carregando créditos e uso",
        "account.credits.noUsage": "Nenhum uso nos últimos 30 dias.",
        "account.credits.shared": "Os créditos são compartilhados por toda a sua organização.",
        "account.credits.title": "Créditos e uso",
        "account.credits.unavailable": "—",
        "account.credits.usageFailed": "Não foi possível carregar o uso recente.",
        "account.credits.viewUsage": "Ver uso",
        "account.credits.yourUsage": "Seu uso · últimos 30 dias",
        "account.emailUnavailable": "E-mail indisponível",
        "account.loadFailed": "Não foi possível carregar os detalhes da sua conta.",
        "account.local.body": "Os itens baixados do Agent Hub e suas preferências do DeepSeek Harness permanecem neste perfil depois que você sair. Os perfis do Voice Lock permanecem na sua conta Radient até você os excluir.",
        "account.local.title": "O que permanece local",
        "account.org.label": "Organização",
        "account.org.personal": "Conta pessoal",
        "account.org.switchFailed": "Não foi possível trocar de organização. Tente novamente.",
        "account.org.switched": "Mostrando {organization}.",
        "account.plan.activeBody": "Sua organização está no plano Team. Gerencie assentos e cobrança em Radient Console.",
        "account.plan.eligibleBody": "Experimente o plano Team gratuitamente por 30 dias. Não exige cartão de crédito e nada é cobrado automaticamente.",
        "account.plan.endedBody": "Os recursos do plano Team estão pausados. Assine o plano Team para restaurar esses recursos.",
        "account.plan.endsToday": "Termina hoje",
        "account.plan.failed": "Não foi possível carregar seu plano.",
        "account.plan.loading": "Carregando detalhes do plano",
        "account.plan.manage": "Gerenciar plano",
        "account.plan.memberBilling": "Um proprietário ou administrador da equipe pode atualizar a cobrança.",
        "account.plan.memberSubscribe": "Um proprietário ou administrador da equipe pode assinar.",
        "account.plan.memberTrial": "Apenas um proprietário ou administrador da organização pode iniciar um teste.",
        "account.plan.noOrgBody": "Os planos Team são para organizações. Sua conta Radient ainda não está em uma organização.",
        "account.plan.noTeamBody": "Assine o plano Team para usar Team Bridge, Vault, Guard e o Agent Hub privado.",
        "account.plan.none": "Sem plano Team",
        "account.plan.openBilling": "Abrir cobrança",
        "account.plan.openConsole": "Abrir Radient Console",
        "account.plan.paymentIssue": "Há um problema com o pagamento do plano Team. Atualize seus dados de cobrança para manter os recursos do plano Team.",
        "account.plan.periodEnd": "O período atual termina em {date}",
        "account.plan.startTrial": "Iniciar teste grátis de 30 dias do plano Team",
        "account.plan.statusActive": "Ativo",
        "account.plan.statusEnded": "Encerrado",
        "account.plan.statusPayment": "Problema de pagamento",
        "account.plan.statusTrial": "Em teste",
        "account.plan.statusUnknown": "Status indisponível",
        "account.plan.subscribe": "Assinar o plano Team",
        "account.plan.team": "Plano Team",
        "account.plan.title": "Plano",
        "account.plan.trial": "Teste do plano Team",
        "account.plan.trialBody": "Termina em {date}. Os recursos do plano Team são pausados quando o teste termina. Nada é cobrado automaticamente.",
        "account.plan.trialBodyNoDate": "Os recursos do plano Team são pausados quando o teste termina. Nada é cobrado automaticamente.",
        "account.plan.trialEnded": "Seu teste do plano Team terminou em {date}. Os recursos do plano Team estão pausados.",
        "account.plan.trialEndedBody": "Seus membros, itens compartilhados e Vaults são mantidos. Assine o plano Team para restaurar todos eles.",
        "account.plan.trialEndedNoDate": "Seu teste do plano Team terminou. Os recursos do plano Team estão pausados.",
        "account.plan.trialUsed": "Esta organização já usou seu teste grátis.",
        "account.plan.unknown": "Status do plano indisponível",
        "account.plan.unknownBody": "Abra Radient Console para verificar seu plano.",
        "account.plan.view": "Ver plano",
        "account.plan.whatAfterTrial": "O que acontece quando o teste termina",
        "account.role.admin": "Administrador",
        "account.role.member": "Membro",
        "account.role.owner": "Proprietário",
        "account.signOut.body": "Sair encerra seu login no Radient neste dispositivo. As configurações do Agent Hub e da transcrição de voz ficam indisponíveis até você entrar novamente. As ferramentas Radient são separadas: a menos que você marque a caixa abaixo, elas continuam conectadas.",
        "account.signOut.body2": "Os itens baixados do Agent Hub e suas preferências do DSH permanecem neste dispositivo. Os perfis do Voice Lock permanecem na sua conta Radient.",
        "account.signOut.cancel": "Cancelar",
        "account.signOut.confirm": "Sair",
        "account.signOut.disconnect": "Também desconectar as ferramentas Radient",
        "account.signOut.done": "Login do Radient encerrado.",
        "account.signOut.failed": "Não foi possível sair do Radient. Tente novamente.",
        "account.signOut.title": "Sair do Radient?",
        "account.signOut.toolsNote": "As ferramentas Radient usam uma permissão separada. Escolha se também deseja desconectar as ferramentas.",
        "account.signOut.toolsStill": "Login do Radient encerrado. As ferramentas Radient continuam conectadas.",
        "account.summary.unnamed": "Conta Radient",
        "account.tab": "Conta",
        "common.cancel": "Cancelar",
        "common.delete": "Excluir",
        "common.refreshing": "Atualizando…",
        "common.tryAgain": "Tentar novamente",
        "common.language": "Idioma",
        "common.languageAuto": "Automático (seguir o idioma do app)",
        "common.working": "Aguarde…",
        "errors.badResponse": "Radient retornou uma resposta inesperada. Tente novamente.",
        "errors.generic": "Não foi possível ler sua sessão do Radient. Tente novamente.",
        "errors.network": "Não foi possível alcançar Radient. Verifique sua conexão e tente novamente.",
        "errors.signInRequired": "Entre no Radient novamente para continuar.",
        "errors.forbidden": "Radient não permitiu esta ação.",
        "errors.quotaExceeded": "Esta conta Radient está sem créditos.",
        "errors.rateLimited": "Radient está limitando a frequência de solicitações. Aguarde um momento e tente novamente.",
        "errors.timeout": "Radient não respondeu a tempo.",
        "errors.serviceUnavailable": "Radient está temporariamente indisponível. Tente novamente.",
        "errors.methodNotAllowed": "Essa ação não é suportada aqui. Recarregue e tente novamente.",
        "errors.internalError": "Radient não conseguiu concluir essa solicitação. Tente novamente.",
        "errors.requestFailed": "Radient não conseguiu concluir essa solicitação. Tente novamente.",
        "errors.invalidRequest": "Radient recusou a solicitação. Verifique os dados informados e tente novamente.",
        "header.console": "Abrir Radient Console",
        "header.reload": "Recarregar",
        "header.reloadAria": "Recarregar detalhes da conta Radient",
        "hub.availableFalse": "O Agent Hub não está disponível nesta sessão do DeepSeek Harness.",
        "hub.browse": "Explorar",
        "hub.browseButton": "Explorar o Agent Hub",
        "hub.bundleUnsupported": "Pacotes ainda não são suportados no DeepSeek Harness.",
        "hub.caution": "O conteúdo do Agent Hub é escrito por usuários do Radient. Revise antes de usar.",
        "hub.cautionSkill": "As habilidades do Agent Hub são escritas por usuários do Radient. As instruções de uma habilidade podem ser invocadas automaticamente pelo seu agente e podem pedir que ele use ferramentas ou leia arquivos. As atualizações automáticas podem mudar as instruções sem outra revisão. Revise antes de instalar.",
        "hub.clearFilters": "Limpar filtros",
        "hub.detail.back": "Voltar ao Agent Hub",
        "hub.detail.by": "por {authors}",
        "hub.detail.failed": "Não foi possível carregar este item.",
        "hub.detail.files": "Arquivos ({n})",
        "hub.detail.hide": "Ocultar conteúdo",
        "hub.detail.installHint": "As habilidades são instaladas neste perfil do DeepSeek Harness.",
        "hub.detail.installedNote": "Instalado neste perfil do DeepSeek Harness. Gerencie as atualizações em Instalados.",
        "hub.detail.loading": "Carregando item…",
        "hub.detail.noDescription": "Sem descrição.",
        "hub.detail.noFiles": "Nenhum arquivo listado.",
        "hub.detail.removed": "Este item não está mais disponível.",
        "hub.detail.revision": "Revisão {revision}",
        "hub.detail.show": "Mostrar conteúdo",
        "hub.detail.untitledFile": "Arquivo sem título",
        "hub.detail.updated": "Atualizado em {date}",
        "hub.detail.version": "Versão {version}",
        "hub.detail.visibility.org": "Organização",
        "hub.detail.visibility.public": "Público",
        "hub.empty": "Nenhum item corresponde à sua busca.",
        "hub.emptyHint": "Tente outra busca ou limpe os filtros.",
        "hub.error.insufficient_role": "Sua função na organização não permite isso.",
        "hub.error.not_a_member": "Você não é membro dessa organização.",
        "hub.error.team_plan_required": "O hub privado precisa de um plano Team.",
        "hub.install": "Instalar",
        "hub.installFailed": "Falha na instalação. Tente novamente.",
        "hub.installSkillOnly": "Apenas habilidades podem ser instaladas no DeepSeek Harness.",
        "hub.installSuccess": "{name} instalado.",
        "hub.installUnavailable": "A instalação no DeepSeek Harness ainda não está disponível.",
        "hub.installed": "Instalados",
        "hub.installedBadge": "Instalado",
        "hub.installedView.autoSaved": "Configuração de atualização automática alterada.",
        "hub.installedView.autoUpdate": "Atualizar automaticamente",
        "hub.installedView.autoUpdateHelp": "A atualização automática baixa uma revisão correspondente do Hub somente quando seus arquivos locais são iguais à versão base instalada. Ela nunca sobrescreve edições locais.",
        "hub.installedView.checkAll": "Verificar atualizações",
        "hub.installedView.checking": "Verificando…",
        "hub.installedView.empty": "Nenhum item do Agent Hub instalado ainda.",
        "hub.installedView.emptyHint": "Explore o Agent Hub e instale uma habilidade.",
        "hub.installedView.lastChecked": "Última verificação em {time}",
        "hub.installedView.linkChecked": "Verificado em {time}",
        "hub.installedView.linkFailed": "Não foi possível atualizar este item. Tente novamente.",
        "hub.installedView.neverChecked": "Ainda não verificado",
        "hub.installedView.remove": "Remover",
        "hub.installedView.removeBody": "Isso remove a cópia no seu perfil do DeepSeek Harness. A listagem no Agent Hub permanece.",
        "hub.installedView.removeConfirm": "Remover",
        "hub.installedView.removeTitle": "Remover {name}?",
        "hub.installedView.removed": "{name} removido.",
        "hub.installedView.revision": "Revisão {revision}",
        "hub.installedView.stateConflict": "Conflito com o Agent Hub. A atualização automática está pausada. Remova e reinstale a habilidade para substituir sua cópia pela versão do Agent Hub.",
        "hub.installedView.stateFailed": "Falha na atualização",
        "hub.installedView.stateInstalled": "Instalado",
        "hub.installedView.stateLocalModified": "Alterações locais encontradas. A atualização automática está pausada. Remova e reinstale a habilidade para substituir sua cópia pela versão do Agent Hub.",
        "hub.installedView.stateNever": "Ainda não verificado",
        "hub.installedView.stateRemoved": "Não está mais no Agent Hub. Sua cópia instalada é mantida.",
        "hub.installedView.stateUpdate": "Atualização disponível",
        "hub.installedView.stateUpdating": "Atualizando…",
        "hub.installedView.syncDone": "Itens verificados: {checked} · atualizados: {updated}",
        "hub.installedView.syncFailed": "Não foi possível verificar atualizações. Tente novamente.",
        "hub.installedView.tagConflict": "Conflito",
        "hub.installedView.tagLocal": "Alterações locais",
        "hub.installedView.tagRemoved": "Não está mais no Agent Hub",
        "hub.installedView.upToDate": "Atualizado",
        "hub.installedView.update": "Atualizar",
        "hub.installedView.updateAvailable": "Atualização disponível",
        "hub.installing": "Instalando…",
        "hub.kind.agent": "Agentes",
        "hub.kind.agent.one": "Agente",
        "hub.kind.all": "Todos",
        "hub.kind.skill": "Habilidades",
        "hub.kind.skill.one": "Habilidade",
        "hub.kind.team": "Equipes",
        "hub.kind.team.one": "Equipe",
        "hub.kind.unknown.one": "Item",
        "hub.kindFilterAria": "Tipo de item",
        "hub.loadFailed": "Não foi possível carregar o Agent Hub. Verifique sua conexão e tente novamente.",
        "hub.loading": "Carregando o Agent Hub",
        "hub.mcpNote": "As ações do Agent Hub (buscar, obter, publicar, republicar, excluir) ficam disponíveis ao assistente quando o Agent Hub está conectado em Ferramentas.",
        "hub.modeAria": "Visualização do Agent Hub",
        "hub.openDetails": "Abrir detalhes de {name}",
        "hub.org.noOrg": "Selecione uma organização para ver seu hub privado.",
        "hub.orgName": "Organização",
        "hub.public": "Público",
        "hub.searchButton": "Buscar",
        "hub.searchFailed": "A busca falhou. Tente novamente.",
        "hub.searchLabel": "Buscar no Agent Hub",
        "hub.searchPlaceholder": "Buscar agentes, habilidades e equipes",
        "hub.searching": "Buscando…",
        "hub.tab": "Agent Hub",
        "hub.untitled": "Item sem título",
        "hub.visibilityAria": "Visibilidade",
        "nav": "Radient",
        "signIn.after.more": "Instale do Agent Hub e configure o Voice Lock.",
        "signIn.after.plan": "Veja seu plano, créditos e uso recente.",
        "signIn.after.tools": "Conecte ferramentas para o seu agente: Team Bridge, Vault, Guard e Agent Hub.",
        "signIn.afterTitle": "Depois de entrar",
        "signIn.button": "Entrar com Radient",
        "signIn.cancel": "Cancelar",
        "signIn.cancelled": "Login cancelado.",
        "signIn.expired": "Esta solicitação de login expirou. Comece novamente.",
        "signIn.failed": "O login não foi concluído. Tente novamente.",
        "signIn.helper": "Abre seu navegador. O DeepSeek Harness conclui o login quando você volta.",
        "signIn.lead": "Use sua conta Radient, plano, créditos e ferramentas no DeepSeek Harness.",
        "signIn.openAgain": "Abrir a página de login novamente",
        "signIn.starting": "Abrindo navegador…",
        "signIn.stateFailed": "Não foi possível verificar seu login no Radient.",
        "signIn.stateLoading": "Lendo sua sessão do Radient…",
        "signIn.success": "Login realizado no Radient.",
        "signIn.title": "Entrar no Radient",
        "signIn.tryAgain": "Tentar novamente",
        "signIn.waiting": "Aguardando você concluir o login…",
        "signIn.waitingBody": "Conclua no seu navegador. Esta página é atualizada quando você termina.",
        "tools.applyAfter": "As mudanças entram em vigor depois que você as autorizar.",
        "tools.authorize": "Autorizar ferramentas Radient",
        "tools.browserHelper": "Você aprovará as permissões no seu navegador.",
        "tools.cancel": "Cancelar",
        "tools.cancelled": "Autorização cancelada.",
        "tools.cancelling": "Cancelando…",
        "tools.chooseTool": "Escolher uma ferramenta para conectar",
        "tools.connected": "Ferramentas Radient conectadas.",
        "tools.consoleMcp": "Abrir configurações de MCP",
        "tools.disconnect": "Desconectar",
        "tools.disconnectBody": "Seu agente perderá acesso a todas as ferramentas Radient no DeepSeek Harness até você conectar as ferramentas novamente. Seu login no Radient, o Voice Lock e os itens do Agent Hub permanecem.",
        "tools.disconnectConfirm": "Desconectar ferramentas",
        "tools.disconnectFailed": "Não foi possível desconectar as ferramentas Radient. Tente novamente.",
        "tools.disconnectTitle": "Desconectar as ferramentas Radient?",
        "tools.disconnected": "Ferramentas Radient desconectadas.",
        "tools.lead": "Conecte as ferramentas que seu agente pode usar. Elas são fornecidas por meio do MCP hospedado Radient e aparecem no DeepSeek Harness como ferramentas mcp__radient__*.",
        "tools.openAuthAgain": "Abrir a página de autorização novamente",
        "tools.openingBrowser": "Abrindo navegador…",
        "tools.permissions.base": "Radient sempre solicita mcp:read para que seu agente veja quais ferramentas sua conta pode usar.",
        "tools.permissions.next": "Solicitadas na próxima autorização",
        "tools.permissions.none": "Nenhuma permissão solicitada — nenhuma ferramenta está selecionada.",
        "tools.permissions.summary": "Permissões solicitadas",
        "tools.policy": "A disponibilidade das ferramentas também depende da política de MCP da sua organização e da sua função nela.",
        "tools.reason.binding": "A vinculação da autorização mudou.",
        "tools.reason.expired": "A autorização expirou.",
        "tools.reason.generic": "A conexão das ferramentas precisa de atenção.",
        "tools.reason.missing": "Ainda não há concessão de ferramentas.",
        "tools.reason.rejected": "A autorização foi rejeitada.",
        "tools.reason.scope": "As permissões solicitadas mudaram.",
        "tools.reauthorise": "Autorizar novamente",
        "tools.save": "Salvar ferramentas",
        "tools.saveFailed": "Não foi possível salvar sua seleção de ferramentas. Tente novamente.",
        "tools.saving": "Salvando…",
        "tools.scope.bridge.manage": "Gerenciar canais e membros",
        "tools.scope.bridge.read": "Ler mensagens e salas de agentes",
        "tools.scope.bridge.write": "Enviar mensagens de agentes",
        "tools.scope.guard.read": "Ler insights do Guard",
        "tools.scope.hub.read": "Buscar no Agent Hub",
        "tools.scope.hub.write": "Publicar no Agent Hub",
        "tools.scope.maps.read": "Buscar lugares e rotas no Google Maps (cobrado por chamada)",
        "tools.scope.mcp.read": "Ver quais ferramentas Radient sua conta pode usar",
        "tools.scope.pass.read": "Ler seu uso e modelos do Radient",
        "tools.scope.unknown": "Permissão do Radient",
        "tools.scope.vault.read": "Ver metadados de credenciais da equipe",
        "tools.selectionChanged": "Seleção alterada — autorize novamente para aplicar a seleção.",
        "tools.selectionChangedBody": "Seu login no Radient continua ativo.",
        "tools.separateGrants": "Seu login no Radient é uma permissão separada da concessão das ferramentas. A política da organização e sua função podem restringir ainda mais as ferramentas.",
        "tools.status.connected": "Conectado",
        "tools.status.connectedBody": "Seu agente pode usar suas ferramentas Radient.",
        "tools.status.connecting": "Conectando…",
        "tools.status.connectingBody": "Concluindo a conexão com Radient.",
        "tools.status.disabled": "Desativado",
        "tools.status.disabledBody": "As ferramentas Radient estão desativadas.",
        "tools.status.failed": "Falha na conexão",
        "tools.status.failedBody": "Não foi possível conectar às ferramentas Radient.",
        "tools.status.needsAuth": "Precisa de autorização",
        "tools.status.needsAuthBody": "Autorize as ferramentas Radient para dar acesso ao seu agente.",
        "tools.status.noTools": "Nenhuma ferramenta está ativada.",
        "tools.status.noToolsBody": "Marque algumas ferramentas acima e salve sua seleção.",
        "tools.status.notConnected": "Não conectado",
        "tools.status.notConnectedBody": "Seu agente ainda não pode usar as ferramentas Radient.",
        "tools.status.reauth": "Permissões alteradas — autorize novamente",
        "tools.status.reauthBody": "Autorize as novas permissões para aplicar as mudanças. Seu login no Radient continua ativo.",
        "tools.status.reconnecting": "Reconectando…",
        "tools.status.reconnectingBody": "Reconectando às ferramentas Radient.",
        "tools.status.waiting": "Aguardando autorização",
        "tools.status.waitingBody": "Conclua no seu navegador. Esta página é atualizada quando você termina.",
        "tools.tab": "Ferramentas",
        "tools.teamPlan": "Plano Team",
        "tools.tool.bridge.desc": "Envie e leia mensagens de agentes nos canais e conversas em grupo da sua organização.",
        "tools.tool.bridge.name": "Team Bridge",
        "tools.tool.guard.desc": "Leia insights de guardrails, uso e diagnóstico do Guard para você ou sua organização.",
        "tools.tool.guard.name": "Guard",
        "tools.tool.hub.desc": "Permita que seu agente busque, baixe e publique agentes, habilidades e equipes.",
        "tools.tool.hub.name": "Agent Hub",
        "tools.tool.maps.desc": "Permita que seu agente encontre lugares, rotas e mapas no Google Maps. Cobrado por chamada do seu saldo de créditos da Radient às taxas do Google. Os resultados são exibidos na tela e marcados para não serem lidos em voz alta.",
        "tools.tool.maps.name": "Radient Maps",
        "tools.tool.pass.desc": "Permita que seu agente leia seu uso do Radient e os modelos disponíveis.",
        "tools.tool.pass.name": "Uso da conta",
        "tools.tool.vault.desc": "Veja as credenciais da equipe e abra em Radient Console. Os valores secretos nunca entram na conversa.",
        "tools.tool.vault.name": "Vault",
        "tools.unavailable": "As ferramentas Radient não estão disponíveis nesta sessão do DeepSeek Harness.",
        "voice.about": "Sobre a transcrição de voz Radient e o Voice Lock",
        "voice.aboutBody": "A transcrição de voz Radient envia o áudio ditado para o serviço de voz da Radient. O áudio de cadastro é processado na memória e descartado; a Radient armazena uma impressão vocal criptografada para cada perfil. Com o Voice Lock ativado, o áudio ainda é enviado para a Radient, mas apenas a sua voz cadastrada é transcrita.",
        "voice.sttTitle": "Transcrição de voz Radient",
        "voice.sttLead": "Use a transcrição de voz Radient para ditar no DeepSeek Harness. O áudio que você grava é enviado ao serviço de voz da Radient para transcrição.",
        "voice.sttBackground": "O reconhecimento de voz padrão pode incluir outras vozes e falas de fundo na sua gravação. O Voice Lock abaixo pode restringir a transcrição à sua voz cadastrada.",
        "voice.sttToggle": "Usar a transcrição de voz Radient para o ditado",
        "voice.sttOn": "Ativado — o ditado usa a transcrição de voz Radient.",
        "voice.sttOff": "Desativado — o ditado usa {provider}.",
        "voice.useStt": "Usar a transcrição de voz Radient",
        "voice.lockTitle": "Voice Lock",
        "voice.lockLead": "O Voice Lock é opcional. Ele filtra a transcrição de voz Radient para que apenas a sua voz cadastrada seja transcrita. O áudio ainda é enviado para a Radient para processamento.",
        "voice.lockToggle": "Usar o Voice Lock para o ditado",
        "voice.lockOn": "Ativado — apenas a sua voz cadastrada é transcrita no ditado.",
        "voice.lockOff": "Desativado — a transcrição de voz Radient vai transcrever a gravação normalmente.",
        "voice.lockNeedsStt": "Ative a transcrição de voz Radient acima primeiro.",
        "voice.lockNeedsProfile": "Configure um perfil de voz para ativar o Voice Lock.",
        "voice.lockOnDone": "Voice Lock ativado para o ditado.",
        "voice.lockOffDone": "Voice Lock desativado. A transcrição de voz Radient continua ativada.",
        "voice.consent.agree": "Concordar e iniciar a gravação",
        "voice.consent.checkbox": "Eu entendo e consinto com o cadastro da minha impressão vocal (v{version}).",
        "voice.consent.fieldsLabel": "Aviso de privacidade completo",
        "voice.consent.heading.batch": "Transcrição em lote",
        "voice.consent.heading.enrollment": "Como o áudio de cadastro é processado",
        "voice.consent.heading.live": "Transcrição ao vivo",
        "voice.consent.heading.retention": "Retenção e exclusão",
        "voice.consent.heading.storage": "Como sua impressão vocal é armazenada",
        "voice.consent.heading.vendor": "Termos do provedor de transcrição",
        "voice.consent.lead": "Leia duas frases curtas em voz alta para que o ditado mantenha apenas a sua voz.",
        "voice.consent.limitExpiry": "Os perfis expiram após {n} meses sem uso.",
        "voice.consent.limitProfiles": "Até {n} perfis de voz.",
        "voice.consent.limitSamples": "Até {n} amostras por perfil.",
        "voice.consent.loadFailed": "Não foi possível carregar o aviso de privacidade. Verifique sua conexão e tente novamente.",
        "voice.consent.loading": "Carregando aviso de privacidade…",
        "voice.consent.noDetails": "Nenhum detalhe adicional de privacidade disponível.",
        "voice.consent.stale": "O aviso de privacidade mudou. Revise e confirme os termos atualizados para continuar.",
        "voice.consent.title": "Configurar o Voice Lock",
        "voice.consent.version": "Versão do consentimento {version}",
        "voice.consent.zeroRetention": "Modo de retenção zero",
        "voice.currentOther": "A transcrição de voz Radient está ativada, mas o DeepSeek Harness está usando {provider} para o ditado.",
        "voice.defaultChanged": "Perfil de voz padrão alterado.",
        "voice.defaultFailed": "Não foi possível alterar o perfil de voz padrão. Tente novamente.",
        "voice.error.clipped": "O volume ficou alto demais para o seu microfone. Afaste-se um pouco e tente novamente.",
        "voice.error.consentStale": "O aviso de privacidade mudou. Revise e confirme os termos atualizados para continuar.",
        "voice.error.generic": "A calibração de voz falhou. Verifique seu microfone e tente novamente.",
        "voice.error.invalidAudio": "Não foi possível ler essa gravação. Verifique seu microfone e tente novamente.",
        "voice.error.limit": "Você atingiu o limite de perfis de voz. Exclua um para adicionar outro.",
        "voice.error.lowSnr": "Há ruído de fundo demais. Aproxime-se do microfone ou vá para um local mais silencioso e tente novamente.",
        "voice.error.multiSpeaker": "Mais de uma voz foi detectada. Grave em um local silencioso, apenas com a sua voz, e tente novamente.",
        "voice.error.personalAuth": "A transcrição de voz Radient exige um login pessoal no Radient. Entre novamente para continuar.",
        "voice.error.plan": "O Voice Lock não está incluído no seu plano.",
        "voice.error.sampleLimit": "Este perfil já atingiu o número máximo de amostras.",
        "voice.error.tooLarge": "Essa gravação era grande demais para enviar. Tente uma frase mais curta.",
        "voice.error.tooLong": "Foi longo demais. Diga a frase em um ritmo natural e depois pare.",
        "voice.error.tooShort": "Foi um pouco curto. Diga a frase completa em voz alta e tente novamente.",
        "voice.errors.network": "Não foi possível alcançar Radient. Verifique sua conexão e tente novamente.",
        "voice.mic.back": "Voltar",
        "voice.mic.deniedBody": "Permita o acesso ao microfone para este site no seu navegador e tente novamente.",
        "voice.mic.deniedBodyDesktop": "Permita o acesso ao microfone para o DeepSeek Harness nas configurações do sistema e tente novamente.",
        "voice.mic.deniedTitle": "O acesso ao microfone está bloqueado.",
        "voice.mic.insecureBody": "Abra o DeepSeek Harness por uma conexão segura para configurar o Voice Lock.",
        "voice.mic.insecureTitle": "Esta página não pode usar o microfone.",
        "voice.mic.noneBody": "Conecte um microfone e tente novamente.",
        "voice.mic.noneTitle": "Nenhum microfone encontrado.",
        "voice.mic.permissionHint": "Seu navegador pedirá permissão para usar o microfone.",
        "voice.mic.processingErrorBody": "Tente gravar novamente.",
        "voice.mic.processingErrorTitle": "Não foi possível processar essa gravação.",
        "voice.mic.recordingErrorBody": "Tente gravar novamente.",
        "voice.mic.recordingErrorTitle": "A gravação parou de repente.",
        "voice.mic.unavailableBody": "Feche qualquer aplicativo que esteja usando o microfone e tente novamente.",
        "voice.mic.unavailableTitle": "O microfone não está disponível.",
        "voice.mic.unsupportedBody": "Use o DeepSeek Harness Desktop ou um navegador atualizado para configurar o Voice Lock.",
        "voice.mic.unsupportedTitle": "Este navegador não pode gravar áudio.",
        "voice.notAuth": "O Voice Lock é um filtro de voz, nunca um fator de autenticação.",
        "voice.offDone": "A transcrição de voz Radient está desativada. O ditado volta a usar {provider}.",
        "voice.onDone": "A transcrição de voz Radient está ativada para o ditado.",
        "voice.profiles.add": "Adicionar perfil",
        "voice.profiles.addSample": "Adicionar amostra de microfone",
        "voice.profiles.created": "Perfil de voz salvo.",
        "voice.profiles.default": "Padrão",
        "voice.profiles.deleteBody": "Isso exclui {label} e seus dados de voz da sua conta Radient. Isso não pode ser desfeito.",
        "voice.profiles.deleteBodyOnly": "É o seu único perfil. Se o Voice Lock estiver ativado, ele será desativado; sua configuração de transcrição de voz Radient não muda.",
        "voice.profiles.deleteConfirm": "Excluir perfil",
        "voice.profiles.deleteTitle": "Excluir este perfil de voz?",
        "voice.profiles.deleted": "Perfil de voz excluído.",
        "voice.profiles.editLabel": "Editar rótulo",
        "voice.profiles.empty": "Nenhum perfil de voz ainda",
        "voice.profiles.emptyBody": "Configure um perfil de voz para ativar o Voice Lock. Você vai ler duas frases curtas.",
        "voice.profiles.expires": "Expira em {date}",
        "voice.profiles.fallbackLabel": "Perfil de voz {n}",
        "voice.profiles.labelLabel": "Rótulo do perfil",
        "voice.profiles.lastUsed": "Último uso em {date}",
        "voice.profiles.limit": "Você atingiu o limite de {n} perfis de voz. Exclua um para adicionar outro.",
        "voice.profiles.loadFailed": "Não foi possível carregar seus perfis de voz.",
        "voice.profiles.loading": "Carregando perfis de voz",
        "voice.profiles.neverUsed": "Nunca usado",
        "voice.profiles.renameSave": "Salvar rótulo",
        "voice.profiles.renamed": "Rótulo do perfil atualizado.",
        "voice.profiles.sampleLimit": "Este perfil já atingiu o máximo de amostras ({n}).",
        "voice.profiles.sensitivityTitle": "Sensibilidade de {label}",
        "voice.profiles.setup": "Configurar o Voice Lock",
        "voice.profiles.setupTime": "Leva cerca de 30 segundos.",
        "voice.profiles.test": "Testar microfone",
        "voice.profiles.titleMany": "Perfis de voz",
        "voice.profiles.titleOne": "Perfil de voz",
        "voice.profiles.useForDictation": "Usar {label} para o ditado",
        "voice.providerFailed": "Não foi possível trocar seu provedor de ditado. Tente novamente.",
        "voice.providerFallback": "seu provedor de ditado anterior",
        "voice.providerName": "Transcrição de voz Radient",
        "voice.providerUnknown": "O DeepSeek Harness não está informando o provedor selecionado.",
        "voice.record.canStop": "Você já pode parar.",
        "voice.record.cancel": "Cancelar",
        "voice.record.checking": "Verificando áudio…",
        "voice.record.elapsed": "{s} s",
        "voice.record.gotIt": "Entendi",
        "voice.record.keepGoing": "Continue falando…",
        "voice.record.label": "Rótulo do perfil",
        "voice.record.labelDefault": "Minha voz",
        "voice.record.listening": "Ouvindo…",
        "voice.record.max": "Máx. 30 s",
        "voice.record.minHelp": "Fale naturalmente por cerca de 5–8 segundos e depois pare.",
        "voice.record.normalInstruction": "Diga isto em voz alta com a sua voz normal.",
        "voice.record.notAuth": "O Voice Lock é um filtro de voz, nunca um fator de autenticação.",
        "voice.record.overview": "Configure o Voice Lock e grave dois trechos curtos.",
        "voice.record.phraseNormal": "Analise este espaço de trabalho e me diga quais mudanças ainda precisam de revisão.",
        "voice.record.phraseQuiet": "Resuma as anotações desta tarde e me diga o que precisa de atenção antes de amanhã de manhã.",
        "voice.record.phraseSample": "Mostre as atualizações recentes deste espaço de trabalho e destaque tudo o que ainda precisa de uma decisão.",
        "voice.record.quietInstruction": "Incline-se um pouco para trás e fale um pouco mais baixo.",
        "voice.record.quietOptional": "Agora grave o trecho mais baixo para concluir seu perfil de voz.",
        "voice.record.recordQuiet": "Gravar trecho mais baixo",
        "voice.record.requesting": "Aguardando permissão do microfone…",
        "voice.record.retakeQuiet": "Regravar trecho mais baixo",
        "voice.record.retry": "Tentar novamente",
        "voice.record.save": "Salvar impressão vocal",
        "voice.record.saveFailed": "Radient não conseguiu salvar seu perfil de voz. Tente novamente.",
        "voice.record.savedBoth": "As duas gravações estão prontas.",
        "voice.record.savedBothBody": "Você pode regravar a gravação mais baixa ou salvar seu perfil agora.",
        "voice.record.savedNormal": "Sua gravação normal está salva na memória.",
        "voice.record.saving": "Salvando seu perfil de voz…",
        "voice.record.secondsReadout": "{s} segundos gravados. O ideal é de 5 a 8 segundos.",
        "voice.record.start": "Iniciar gravação",
        "voice.record.step.consent": "Etapa 1 de 3 · Consentimento",
        "voice.record.step.normal": "Etapa 2 de 3 · Voz normal",
        "voice.record.step.quiet": "Etapa 3 de 3 · Voz mais baixa",
        "voice.record.stop": "Terminar de falar",
        "voice.record.tooShort": "Foi um pouco curto. Diga a frase completa em voz alta e tente novamente.",
        "voice.sample.added": "Amostra de microfone adicionada.",
        "voice.sample.failed": "Não foi possível adicionar esta amostra de microfone. Tente novamente.",
        "voice.sample.lead": "Grave com o microfone que você quer que este perfil reconheça.",
        "voice.sample.title": "Adicionar amostra de microfone",
        "voice.sensitivity.failed": "Não foi possível salvar a sensibilidade. Tente novamente.",
        "voice.sensitivity.help.relaxed": "Correspondência mais fácil em ambientes mais ruidosos.",
        "voice.sensitivity.help.standard": "Correspondência equilibrada para o uso diário em escritório ou sala.",
        "voice.sensitivity.help.strict": "Correspondência mais rigorosa. A sua própria voz pode ser rejeitada com mais frequência.",
        "voice.sensitivity.relaxed": "Flexível",
        "voice.sensitivity.standard": "Padrão",
        "voice.sensitivity.strict": "Rigorosa",
        "voice.speechUnavailable": "O ditado não está ativado no DeepSeek Harness.",
        "voice.speechUnavailableHelp": "Ative a entrada de voz em Plugins e volte aqui.",
        "voice.tab": "Transcrição de voz",
        "voice.test.again": "Testar novamente",
        "voice.test.cancel": "Cancelar",
        "voice.test.checking": "Verificando sua voz…",
        "voice.test.details": "Detalhes",
        "voice.test.done": "Concluir",
        "voice.test.effectiveThreshold": "Limite efetivo: {threshold}",
        "voice.test.failClosedNote": "Com sua configuração atual, este ditado seria bloqueado.",
        "voice.test.failed": "Não foi possível testar seu microfone. Tente novamente.",
        "voice.test.lead": "Diga uma frase rápida. O Voice Lock vai verificar se ela corresponde a {label}.",
        "voice.test.matched": "Correspondeu à sua voz",
        "voice.test.matchedBody": "O Voice Lock manteria este ditado.",
        "voice.test.notMatched": "Não correspondeu à sua voz",
        "voice.test.notMatchedBody": "O Voice Lock não manteria este ditado. Tente novamente em um local silencioso. Se você mudou de microfone, adicione uma amostra de microfone.",
        "voice.test.score": "Pontuação de correspondência: {score}",
        "voice.test.snr": "SNR: {snr} dB",
        "voice.test.start": "Iniciar teste",
        "voice.test.threshold": "Limite: {threshold}",
        "voice.test.title": "Testar seu microfone",
        "voice.test.voiced": "{seconds} s de voz",
        "voice.record.maxSeconds": "Máx. {s} s",
        "voice.test.hint": "Grave de 2 a 5 segundos e depois pare.",
        "voice.test.readout": "{s} segundos gravados.",
        "voice.failClosed": "Se o Voice Lock não reconhecer a sua voz, o ditado é bloqueado.",
        "voice.currentProviderLine": "Provedor atual de ditado do DSH: {provider}",
        "account.signInAgain": "Entrar novamente",
        "account.signOut.residual": "O token de acesso atual continua válido até expirar. Desconectar as ferramentas termina apenas a conexão delas neste DeepSeek Harness; para encerrar o token em outros lugares, revogue o acesso em Radient Console.",
        "hub.org.teamPlanTitle": "O hub privado de {org} faz parte do plano Team.",
        "hub.org.teamPlanBody": "Compartilhe agentes, habilidades e equipes em particular com sua organização.",
        "hub.org.viewTeamPlan": "Ver plano Team",
        "hub.org.noAccess": "Você não tem acesso ao hub privado de {org}.",
        "hub.org.askAdmin": "Peça a um proprietário ou administrador da organização para fazer upgrade do plano.",
        "voice.record.discardTitle": "Parar de configurar o Voice Lock?",
        "voice.record.discardBody": "Suas gravações não serão salvas.",
        "voice.record.keepRecording": "Continuar gravando",
        "voice.record.discard": "Descartar gravações",
        "voice.record.back": "Voltar",
        "voice.record.retakeNormal": "Regravar trecho normal",
        "guard.tab": "Guard",
        "guard.intro": "O Radient Guard é um programa opcional de telemetria por organização para o DeepSeek Harness. Esta aba é separada das ferramentas do Guard que seu agente pode conectar em Ferramentas. O compartilhamento exige seu consentimento aqui e, separadamente, a chave de compartilhamento depois que o consentimento estiver ativo.",
        "guard.loading": "Verificando o status do Radient Guard…",
        "guard.loadingAction": "Verificando…",
        "guard.refresh": "Verificar status",
        "guard.openConsole": "Abrir o Guard em Radient Console",
        "guard.unknownOrg": "sua organização",
        "guard.error.loadTitle": "Não foi possível verificar o Radient Guard.",
        "guard.error.loadBody": "Não foi possível carregar o status do Guard. Verifique sua conexão e tente novamente.",
        "guard.error.load": "Não foi possível verificar o status do Radient Guard.",
        "guard.error.consent": "O Guard não conseguiu registrar sua escolha. Tente novamente.",
        "guard.error.share": "O Guard não conseguiu alterar a chave de compartilhamento. Tente novamente.",
        "guard.error.stop": "O Guard não conseguiu parar de compartilhar. Tente novamente.",
        "guard.unavailable.title": "O Radient Guard não está disponível para esta organização.",
        "guard.unavailable.body": "O Guard pode estar desativado, ou esta conta pode não ter acesso. Um proprietário ou administrador da organização pode verificar em Radient Console.",
        "guard.orgOff.title": "O Radient Guard está desativado para {org}.",
        "guard.orgOff.body": "Um proprietário ou administrador da organização pode ativar o Guard em Radient Console.",
        "guard.lapsed.title": "O Radient Guard precisa de um plano Team ativo para {org}.",
        "guard.lapsed.body": "O plano Team da organização expirou. Peça a um proprietário ou administrador para renovar a assinatura, ou abra Radient Console para ver o plano.",
        "guard.membership.title": "Sua participação em {org} terminou.",
        "guard.membership.body": "O compartilhamento do Guard está interrompido para esta conta. Peça a um proprietário ou administrador da organização se precisar de acesso novamente.",
        "guard.stopped.title": "Você parou de compartilhar estatísticas do Guard.",
        "guard.stopped.body": "Nada deste computador está sendo compartilhado. Verifique o status do Guard novamente se quiser compartilhar.",
        "guard.stopped.serverTitle": "O compartilhamento do Guard foi interrompido para este computador.",
        "guard.stopped.serverBody": "O DeepSeek Harness não está mais enviando telemetria do Guard deste computador. Verifique o status para ver se o compartilhamento pode ser retomado.",
        "guard.unknown.title": "O status do Guard ainda não foi carregado.",
        "guard.unknown.body": "Verifique o status para ver se sua organização usa o Guard.",
        "guard.prompt.title": "Compartilhar estatísticas do Guard com {org}?",
        "guard.prompt.wouldSend": "Deste computador, para os novos turnos que você iniciar no DeepSeek Harness depois de ativar o compartilhamento, o Guard enviaria:",
        "guard.prompt.never": "Nunca enviados: caminhos de arquivos, comandos, prompts, código, saída do modelo ou argumentos de ferramentas.",
        "guard.prompt.inProgress": "Um turno que já esteja em andamento quando o compartilhamento for ativado nunca é incluído.",
        "guard.prompt.onlyTrace": "Esta versão do DeepSeek Harness envia apenas a temporização passo a passo das tarefas (trace_detail). Ela não coleta as outras famílias listadas acima.",
        "guard.prompt.v1": "Esta versão ainda não tem seletor por sessão nem verificação de conteúdo no dispositivo. Enquanto o compartilhamento estiver ativado, todos os novos turnos neste computador são incluídos, incluindo um novo turno em uma sessão já aberta. Um turno que já esteja em andamento quando o compartilhamento for ativado nunca é incluído.",
        "guard.prompt.whoSees": "Quem vê o quê",
        "guard.prompt.whoSeesBody": "O mínimo de 5 pessoas para gráficos agregados de eventos e relatórios não se aplica aos diagnósticos de segurança. Se você compartilhar a temporização com administradores, eles poderão ver quanto tempo cada etapa levou, junto com seu nome e e-mail, mas não o conteúdo das etapas. Se você também compartilhar sinais de segurança nesse computador, os administradores e os assistentes que eles autorizarem a ler diagnósticos poderão ver contagens de aprovações elegíveis e tempos de espera do espaço de trabalho e de você, com o seu nome. Nenhum dos dois pode ver a sua revisão privada de IA.",
        "guard.prompt.dontShare": "Não compartilhar",
        "guard.prompt.keepCurrent": "Manter como está",
        "guard.prompt.decideLater": "Decidir depois",
        "guard.prompt.share": "Compartilhar",
        "guard.prompt.shareNew": "Compartilhar os novos itens",
        "guard.prompt.dismissed": "Nada está sendo compartilhado. Você pode revisar a oferta novamente ou verificar o status mais tarde.",
        "guard.prompt.dismissedWidened": "Você ainda compartilha apenas o que já aceitou. Você pode revisar a oferta novamente ou verificar o status mais tarde.",
        "guard.prompt.reviewAgain": "Revisar oferta do Guard",
        "guard.scope.new": "Novo",
        "guard.scope.decisions": "Resultados de guardrails: se cada verificação permitiu, pediu aprovação ou bloqueou, e o tipo de regra",
        "guard.scope.taskTime": "Tempo da tarefa, em faixas como 5–15 min",
        "guard.scope.reviewCycles": "Rodadas de revisão por mudança e se ela foi mesclada ou fechada",
        "guard.scope.reports": "Relatórios que você escolhe enviar nas configurações, como uma suspeita de chave exposta, bloqueios excessivos ou outro problema. Nos gráficos agregados, os administradores de {org} veem contagens apenas dos tipos de relatório que pelo menos 5 pessoas enviaram naquele dia. Ninguém de {org} pode abrir o seu relatório. Os funcionários da Radient só abrem um relatório quando você nos pede ajuda com ele ou quando a lei exige.",
        "guard.scope.traceDetail": "Temporização relativa passo a passo das suas tarefas, sem conteúdo (mantida por 14 dias)",
        "guard.scope.adminShare": "Permitir que administradores de {org} vejam a temporização passo a passo das suas tarefas com seu nome e e-mail, mas sem o ID do seu computador nem a hora exata em que o trace foi gravado",
        "guard.scopeShort.decisions": "resultados de guardrails",
        "guard.scopeShort.taskTime": "tempo da tarefa",
        "guard.scopeShort.reviewCycles": "rodadas de revisão",
        "guard.scopeShort.reports": "relatórios",
        "guard.scopeShort.traceDetail": "temporização passo a passo",
        "guard.scopeShort.adminShare": "compartilhamento com administradores",
        "guard.reason.newOrg": "{org} ativou o Radient Guard.",
        "guard.reason.widened": "{org} quer coletar mais: {scopes}. Até você escolher, o Guard continua compartilhando apenas o que você já aceitou.",
        "guard.reason.reactivated": "{org} ativou o Radient Guard novamente. Nada é compartilhado até você escolher de novo.",
        "guard.reason.planGap": "O plano Team de {org} expirou e foi reiniciado, por isso o Guard precisa da sua resposta novamente. Nada é compartilhado até você escolher.",
        "guard.reason.newDevice": "Este é um novo computador para a sua conta Radient. Você escolhe por computador, então escolha para este.",
        "guard.reason.rejoined": "Você voltou a participar de {org}. Sua resposta anterior terminou quando você saiu, então escolha novamente.",
        "guard.reason.unknown": "Revise o que {org} está pedindo para compartilhar pelo Guard.",
        "guard.sharing.titleOn": "O DeepSeek Harness está compartilhando telemetria do Guard com {org}",
        "guard.sharing.titleOff": "Você permitiu que o Guard compartilhe com {org}",
        "guard.sharing.sub": "O DeepSeek Harness compartilha a telemetria do Guard deste computador somente depois que você ativar a chave abaixo.",
        "guard.sharing.on": "O compartilhamento está ativado para novos turnos do DeepSeek Harness.",
        "guard.sharing.off": "O compartilhamento está desativado para novos turnos do DeepSeek Harness.",
        "guard.sharing.switchLabel": "Compartilhar novos turnos do DeepSeek Harness",
        "guard.sharing.switchDesc": "Inclui novos turnos que começam enquanto esta chave estiver ativada. Um turno já em andamento nunca é incluído.",
        "guard.sharing.v1": "Esta versão não tem seletor por sessão nem verificação de conteúdo no dispositivo. Todos os novos turnos são incluídos enquanto a chave estiver ativada, incluindo um novo turno em uma sessão já aberta. Um turno que já esteja em andamento quando o compartilhamento for ativado nunca é incluído.",
        "guard.sharing.scopeNote": "A chave se aplica aos novos turnos neste computador. Parar de compartilhar encerra seu consentimento em todos os seus computadores.",
        "guard.sharing.onlyTrace": "Esta versão coleta apenas a temporização passo a passo das tarefas (trace_detail), não as outras famílias de escopo.",
        "guard.sharing.scopes": "Escopos que você permitiu: {scopes}.",
        "guard.sharing.pendingNone": "Nenhum trace aguardando envio.",
        "guard.sharing.stop": "Parar de compartilhar",
        "guard.sharing.noTrace": "Este consentimento não inclui a temporização passo a passo (trace_detail), por isso o DeepSeek Harness não pode enviar traces do Guard. Um proprietário ou administrador da organização pode ampliar a oferta do Guard em Radient Console; verifique o status aqui depois para responder à oferta.",
        "guard.stop.title": "Parar de compartilhar com {org}?",
        "guard.stop.body": "Isso também interrompe o compartilhamento de outros computadores. O Guard para de enviar de todos os seus computadores agora e exclui a sua temporização passo a passo. As cópias nos backups são apagadas em até 31 dias. Outros registros que você já enviou permanecem até expirar: estatísticas brutas após 90 dias, totais divulgados e relatórios após 180 dias. Os totais anteriores que incluíram você continuam publicados. Eles nunca exibem você individualmente.",
        "guard.stop.bodyNoTrace": "Isso também interrompe o compartilhamento de outros computadores. O Guard para de enviar de todos os seus computadores agora. Outros registros que você já enviou permanecem até expirar: estatísticas brutas após 90 dias, totais divulgados e relatórios após 180 dias. Os totais anteriores que incluíram você continuam publicados. Eles nunca exibem você individualmente.",
        "guard.stop.confirm": "Parar de compartilhar",
        "guard.stop.keep": "Manter compartilhamento",
        "guard.announce.shared": "Consentimento do Guard registrado para {org}.",
        "guard.announce.sharingOn": "O compartilhamento está ativado para novos turnos do DeepSeek Harness.",
        "guard.announce.sharingOff": "O compartilhamento está desativado para novos turnos do DeepSeek Harness.",
        "guard.announce.stopped": "Compartilhamento do Guard interrompido. Nada deste computador está sendo compartilhado.",
        "account.chip.trialDays.one": "Teste Team · resta {n} dia",
        "account.chip.trialDays.many": "Teste Team · restam {n} dias",
        "account.chip.trialDays.other": "Teste Team · restam {n} dias",
        "account.credits.requests.one": "{n} solicitação",
        "account.credits.requests.many": "{n} solicitações",
        "account.credits.requests.other": "{n} solicitações",
        "account.credits.tokens.one": "{n} token",
        "account.credits.tokens.many": "{n} tokens",
        "account.credits.tokens.other": "{n} tokens",
        "account.plan.daysLeft.one": "{n} dia restante",
        "account.plan.daysLeft.many": "{n} dias restantes",
        "account.plan.daysLeft.other": "{n} dias restantes",
        "account.plan.seats.one": "{n} assento",
        "account.plan.seats.many": "{n} assentos",
        "account.plan.seats.other": "{n} assentos",
        "guard.sharing.pending.one": "{n} trace aguardando envio",
        "guard.sharing.pending.many": "{n} traces aguardando envio",
        "guard.sharing.pending.other": "{n} traces aguardando envio",
        "hub.results.one": "{n} item",
        "hub.results.many": "{n} itens",
        "hub.results.other": "{n} itens",
        "tools.permissionsCount.one": "Permissões solicitadas para {n} ferramenta",
        "tools.permissionsCount.many": "Permissões solicitadas para {n} ferramentas",
        "tools.permissionsCount.other": "Permissões solicitadas para {n} ferramentas",
        "tools.status.connectedCount.one": "Seu agente pode usar {n} ferramenta Radient.",
        "tools.status.connectedCount.many": "Seu agente pode usar {n} ferramentas Radient.",
        "tools.status.connectedCount.other": "Seu agente pode usar {n} ferramentas Radient.",
        "voice.profiles.count.one": "{n} perfil de voz",
        "voice.profiles.count.many": "{n} perfis de voz",
        "voice.profiles.count.other": "{n} perfis de voz",
        "tools.saveAndAuthorize": "Salvar e autorizar",
        "tools.scopeChangeWarning": "Alterar os grupos de ferramentas exige nova autorização OAuth do Radient (incluindo Google Maps quando Maps estiver selecionado) e reconecta brevemente Team Bridge e Agent Hub além do Maps. Você pode reverter permissões para restaurar a seleção anterior sem aviso do navegador.",
        "tools.revertPermissions": "Reverter permissões",
        "tools.revertedPermissions": "Permissões anteriores das ferramentas restauradas.",
        "tools.status.mapsGrantMismatch": "Divergência de permissão do Maps",
        "tools.status.mapsGrantMismatchBody": "As ferramentas do Google Maps ainda estão na sua autorização do Radient enquanto o Maps está desativado. Elas estão bloqueadas no DeepSeek Harness; desconecte as ferramentas do Radient para limpar a autorização salva imediatamente ou autorize novamente sem Maps.",
        "tools.reason.mapsGrantMismatch": "As ferramentas do Maps ficam bloqueadas até desconectar ou autorizar novamente."
      },
      "uk": {
        "a11y.opensInConsole": "(відкривається в Radient Console)",
        "a11y.opensInNewTab": "(відкривається в новій вкладці)",
        "a11y.progress": "Перебіг",
        "a11y.recordingProgress": "Перебіг запису",
        "a11y.tabs": "Розділи Radient",
        "account.account.signOut": "Вийти",
        "account.account.signedInAs": "Увійшли як {email}",
        "account.account.title": "Обліковий запис",
        "account.chip.credits": "Кредити: {amount}",
        "account.chip.creditsUnavailable": "Кредити недоступні",
        "account.chip.paymentIssue": "Тариф Team · проблема з оплатою",
        "account.chip.planEnded": "Тариф Team закінчився",
        "account.chip.trial": "Пробний період Team",
        "account.chip.trialEnded": "Пробний період Team завершився",
        "account.chip.trialEndsToday": "Пробний період Team · завершується сьогодні",
        "account.credits.add": "Додати кредити",
        "account.credits.balance": "Баланс кредитів",
        "account.credits.empty": "Баланс кредитів порожній. Додайте кредити, щоб і надалі використовувати платні моделі та інструменти.",
        "account.credits.failed": "Не вдалося завантажити баланс кредитів.",
        "account.credits.held": "Зарезервовано: {amount}",
        "account.credits.last30": "Останні 30 днів",
        "account.credits.loading": "Завантаження кредитів та використання",
        "account.credits.noUsage": "Немає використання за останні 30 днів.",
        "account.credits.shared": "Кредити спільні для вашої організації.",
        "account.credits.title": "Кредити та використання",
        "account.credits.unavailable": "—",
        "account.credits.usageFailed": "Не вдалося завантажити дані про недавнє використання.",
        "account.credits.viewUsage": "Переглянути використання",
        "account.credits.yourUsage": "Ваше використання · останні 30 днів",
        "account.emailUnavailable": "Електронна пошта недоступна",
        "account.loadFailed": "Не вдалося завантажити відомості про обліковий запис.",
        "account.local.body": "Елементи, отримані з Agent Hub, та налаштування DeepSeek Harness залишаються в цьому профілі після виходу. Профілі Voice Lock залишаються в обліковому записі Radient, доки ви їх не видалите.",
        "account.local.title": "Що залишається локально",
        "account.org.label": "Організація",
        "account.org.personal": "Особистий обліковий запис",
        "account.org.switchFailed": "Не вдалося змінити організацію. Спробуйте ще раз.",
        "account.org.switched": "Показано організацію: {organization}.",
        "account.plan.activeBody": "Ваша організація використовує тариф Team. Керуйте місцями та оплатою в Radient Console.",
        "account.plan.eligibleBody": "Спробуйте тариф Team безкоштовно протягом 30 днів. Кредитна картка не потрібна, і жодні кошти не списуються автоматично.",
        "account.plan.endedBody": "Функції тарифу Team призупинено. Підпишіться на тариф Team, щоб відновити ці функції.",
        "account.plan.endsToday": "Завершується сьогодні",
        "account.plan.failed": "Не вдалося завантажити дані про тариф.",
        "account.plan.loading": "Завантаження даних про тариф",
        "account.plan.manage": "Керувати тарифом",
        "account.plan.memberBilling": "Власник або адміністратор організації може оновити налаштування оплати.",
        "account.plan.memberSubscribe": "Власник або адміністратор організації може підписатися.",
        "account.plan.memberTrial": "Лише власник або адміністратор організації може розпочати пробний період.",
        "account.plan.noOrgBody": "Тарифи Team призначені для організацій. Ваш обліковий запис Radient ще не належить до організації.",
        "account.plan.noTeamBody": "Підпишіться на тариф Team, щоб користуватися Team Bridge, Vault, Guard та приватним Agent Hub.",
        "account.plan.none": "Немає тарифу Team",
        "account.plan.openBilling": "Відкрити оплату",
        "account.plan.openConsole": "Відкрити Radient Console",
        "account.plan.paymentIssue": "Проблема з оплатою тарифу Team. Оновіть платіжні дані, щоб функції тарифу Team залишалися доступними.",
        "account.plan.periodEnd": "Поточний період завершується {date}",
        "account.plan.startTrial": "Розпочати безкоштовний 30-денний пробний період Team",
        "account.plan.statusActive": "Активний",
        "account.plan.statusEnded": "Завершено",
        "account.plan.statusPayment": "Проблема з оплатою",
        "account.plan.statusTrial": "Пробний період",
        "account.plan.statusUnknown": "Стан недоступний",
        "account.plan.subscribe": "Підписатися на тариф Team",
        "account.plan.team": "Тариф Team",
        "account.plan.title": "Тариф",
        "account.plan.trial": "Пробний період Team",
        "account.plan.trialBody": "Завершується {date}. Після завершення пробного періоду функції тарифу Team призупиняються. Жодні кошти не списуються автоматично.",
        "account.plan.trialBodyNoDate": "Функції тарифу Team призупиняються після завершення пробного періоду. Жодні кошти не списуються автоматично.",
        "account.plan.trialEnded": "Пробний період Team завершився {date}. Функції тарифу Team призупинено.",
        "account.plan.trialEndedBody": "Ваші учасники, спільні елементи та сховища Vault залишаються. Підпишіться на тариф Team, щоб відновити доступ до них.",
        "account.plan.trialEndedNoDate": "Пробний період Team завершився. Функції тарифу Team призупинено.",
        "account.plan.trialUsed": "Ця організація вже скористалася безкоштовним пробним періодом.",
        "account.plan.unknown": "Стан тарифу недоступний",
        "account.plan.unknownBody": "Відкрийте Radient Console, щоб перевірити тариф.",
        "account.plan.view": "Переглянути тариф",
        "account.plan.whatAfterTrial": "Що відбудеться після завершення пробного періоду",
        "account.role.admin": "Адміністратор",
        "account.role.member": "Учасник",
        "account.role.owner": "Власник",
        "account.signOut.body": "Вихід завершує вхід у Radient на цьому пристрої. Agent Hub та налаштування розпізнавання мовлення будуть недоступні, доки ви знову не ввійдете. Інструменти Radient працюють незалежно: якщо ви не встановите прапорець нижче, вони залишаються підключеними.",
        "account.signOut.body2": "Елементи, отримані з Agent Hub, та налаштування DSH залишаються на цьому пристрої. Профілі Voice Lock залишаються в обліковому записі Radient.",
        "account.signOut.cancel": "Скасувати",
        "account.signOut.confirm": "Вийти",
        "account.signOut.disconnect": "Також відключити інструменти Radient",
        "account.signOut.done": "Вихід з облікового запису Radient виконано.",
        "account.signOut.failed": "Не вдалося вийти з облікового запису Radient. Спробуйте ще раз.",
        "account.signOut.title": "Вийти з облікового запису Radient?",
        "account.signOut.toolsNote": "Інструменти Radient використовують окремий дозвіл. Виберіть, чи відключати їх також.",
        "account.signOut.toolsStill": "Вихід з облікового запису Radient виконано. Інструменти Radient досі підключені.",
        "account.summary.unnamed": "Обліковий запис Radient",
        "account.tab": "Обліковий запис",
        "common.cancel": "Скасувати",
        "common.delete": "Видалити",
        "common.refreshing": "Оновлення…",
        "common.tryAgain": "Спробувати ще раз",
        "common.language": "Мова",
        "common.languageAuto": "Автоматично (мова застосунку)",
        "common.working": "Виконання…",
        "errors.badResponse": "Radient повернув неочікувану відповідь. Спробуйте ще раз.",
        "errors.generic": "Не вдалося прочитати сесію Radient. Спробуйте ще раз.",
        "errors.network": "Не вдалося підключитися до Radient. Перевірте підключення та спробуйте ще раз.",
        "errors.signInRequired": "Увійдіть у Radient ще раз, щоб продовжити.",
        "errors.forbidden": "Radient не дозволив цю дію.",
        "errors.quotaExceeded": "Кредити облікового запису Radient вичерпано.",
        "errors.rateLimited": "Radient обмежує частоту запитів. Зачекайте трохи та спробуйте ще раз.",
        "errors.timeout": "Radient не відповів вчасно.",
        "errors.serviceUnavailable": "Radient тимчасово недоступний. Спробуйте ще раз.",
        "errors.methodNotAllowed": "Ця дія тут не підтримується. Оновіть сторінку та спробуйте ще раз.",
        "errors.internalError": "Radient не зміг виконати цей запит. Спробуйте ще раз.",
        "errors.requestFailed": "Radient не зміг виконати цей запит. Спробуйте ще раз.",
        "errors.invalidRequest": "Radient відхилив запит. Перевірте введені дані та спробуйте ще раз.",
        "header.console": "Відкрити Radient Console",
        "header.reload": "Перезавантажити",
        "header.reloadAria": "Перезавантажити дані облікового запису Radient",
        "hub.availableFalse": "Agent Hub недоступний у цій сесії DeepSeek Harness.",
        "hub.browse": "Переглянути",
        "hub.browseButton": "Переглянути Agent Hub",
        "hub.bundleUnsupported": "Пакети ще не підтримуються в DeepSeek Harness.",
        "hub.caution": "Вміст Agent Hub створений користувачами Radient. Перегляньте його перед використанням.",
        "hub.cautionSkill": "Навички в Agent Hub створені користувачами Radient. Ваш агент може автоматично викликати інструкції навички, які можуть спонукати його використовувати інструменти або читати файли. Автооновлення можуть змінити ці інструкції без повторного перегляду. Перегляньте навичку перед установленням.",
        "hub.clearFilters": "Очистити фільтри",
        "hub.detail.back": "Назад до Agent Hub",
        "hub.detail.by": "автори: {authors}",
        "hub.detail.failed": "Не вдалося завантажити цей елемент.",
        "hub.detail.files": "Файли ({n})",
        "hub.detail.hide": "Приховати вміст",
        "hub.detail.installHint": "Навички установлюються в цей профіль DeepSeek Harness.",
        "hub.detail.installedNote": "Установлено в цьому профілі DeepSeek Harness. Керуйте оновленнями в розділі «Установлені».",
        "hub.detail.loading": "Завантаження елемента…",
        "hub.detail.noDescription": "Немає опису.",
        "hub.detail.noFiles": "Список файлів порожній.",
        "hub.detail.removed": "Цей елемент більше недоступний.",
        "hub.detail.revision": "Ревізія {revision}",
        "hub.detail.show": "Показати вміст",
        "hub.detail.untitledFile": "Файл без назви",
        "hub.detail.updated": "Оновлено {date}",
        "hub.detail.version": "Версія {version}",
        "hub.detail.visibility.org": "Організація",
        "hub.detail.visibility.public": "Публічний",
        "hub.empty": "Жоден елемент не відповідає вашому пошуку.",
        "hub.emptyHint": "Спробуйте змінити запит або очистити фільтри.",
        "hub.error.insufficient_role": "Ваша роль в організації не дозволяє цього.",
        "hub.error.not_a_member": "Ви не учасник цієї організації.",
        "hub.error.team_plan_required": "Для приватного хаба потрібен тариф Team.",
        "hub.install": "Установити",
        "hub.installFailed": "Не вдалося установити. Спробуйте ще раз.",
        "hub.installSkillOnly": "У DeepSeek Harness можна установлювати лише навички.",
        "hub.installSuccess": "Установлено «{name}».",
        "hub.installUnavailable": "Установлення в DeepSeek Harness ще недоступне.",
        "hub.installed": "Установлені",
        "hub.installedBadge": "Установлено",
        "hub.installedView.autoSaved": "Налаштування автооновлення змінено.",
        "hub.installedView.autoUpdate": "Оновлювати автоматично",
        "hub.installedView.autoUpdateHelp": "Автооновлення завантажує відповідну ревізію хаба лише тоді, коли ваші локальні файли збігаються з установленою базовою версією. Воно ніколи не перезаписує локальні зміни.",
        "hub.installedView.checkAll": "Перевірити оновлення",
        "hub.installedView.checking": "Перевірка…",
        "hub.installedView.empty": "З Agent Hub ще нічого не установлено.",
        "hub.installedView.emptyHint": "Перегляньте Agent Hub та установіть навичку.",
        "hub.installedView.lastChecked": "Остання перевірка: {time}",
        "hub.installedView.linkChecked": "Перевірено: {time}",
        "hub.installedView.linkFailed": "Не вдалося оновити цей елемент. Спробуйте ще раз.",
        "hub.installedView.neverChecked": "Ще не перевірялося",
        "hub.installedView.remove": "Видалити",
        "hub.installedView.removeBody": "Це видаляє копію з вашого профілю DeepSeek Harness. Запис у Agent Hub залишається.",
        "hub.installedView.removeConfirm": "Видалити",
        "hub.installedView.removeTitle": "Видалити «{name}»?",
        "hub.installedView.removed": "Видалено «{name}».",
        "hub.installedView.revision": "Ревізія {revision}",
        "hub.installedView.stateConflict": "Конфлікт з Agent Hub. Автооновлення призупинено. Видаліть та повторно установіть навичку, щоб замінити вашу копію версією з Agent Hub.",
        "hub.installedView.stateFailed": "Не вдалося оновити",
        "hub.installedView.stateInstalled": "Установлено",
        "hub.installedView.stateLocalModified": "Знайдено локальні зміни. Автооновлення призупинено. Видаліть та повторно установіть навичку, щоб замінити вашу копію версією з Agent Hub.",
        "hub.installedView.stateNever": "Ще не перевірялося",
        "hub.installedView.stateRemoved": "Більше немає в Agent Hub. Установлена вами копія залишається.",
        "hub.installedView.stateUpdate": "Доступне оновлення",
        "hub.installedView.stateUpdating": "Оновлення…",
        "hub.installedView.syncDone": "Перевірено: {checked}. Оновлено: {updated}.",
        "hub.installedView.syncFailed": "Не вдалося перевірити оновлення. Спробуйте ще раз.",
        "hub.installedView.tagConflict": "Конфлікт",
        "hub.installedView.tagLocal": "Локальні зміни",
        "hub.installedView.tagRemoved": "Більше немає в Agent Hub",
        "hub.installedView.upToDate": "Актуальна версія",
        "hub.installedView.update": "Оновити",
        "hub.installedView.updateAvailable": "Доступне оновлення",
        "hub.installing": "Установлення…",
        "hub.kind.agent": "Агенти",
        "hub.kind.agent.one": "Агент",
        "hub.kind.all": "Усі",
        "hub.kind.skill": "Навички",
        "hub.kind.skill.one": "Навичка",
        "hub.kind.team": "Команди",
        "hub.kind.team.one": "Команда",
        "hub.kind.unknown.one": "Елемент",
        "hub.kindFilterAria": "Тип елемента",
        "hub.loadFailed": "Не вдалося завантажити Agent Hub. Перевірте підключення та спробуйте ще раз.",
        "hub.loading": "Завантаження Agent Hub",
        "hub.mcpNote": "Дії в Agent Hub (пошук, отримання, публікація, повторна публікація, видалення) доступні асистенту, коли Agent Hub підключений у розділі «Інструменти».",
        "hub.modeAria": "Режим перегляду Agent Hub",
        "hub.openDetails": "Відкрити відомості про «{name}»",
        "hub.org.noOrg": "Виберіть організацію, щоб переглянути її приватний хаб.",
        "hub.orgName": "Організація",
        "hub.public": "Публічний",
        "hub.searchButton": "Пошук",
        "hub.searchFailed": "Не вдалося виконати пошук. Спробуйте ще раз.",
        "hub.searchLabel": "Пошук в Agent Hub",
        "hub.searchPlaceholder": "Пошук агентів, навичок та команд",
        "hub.searching": "Пошук…",
        "hub.tab": "Agent Hub",
        "hub.untitled": "Елемент без назви",
        "hub.visibilityAria": "Видимість",
        "nav": "Radient",
        "signIn.after.more": "Установлювати навички з Agent Hub та налаштовувати Voice Lock.",
        "signIn.after.plan": "Переглядати тариф, кредити та недавнє використання.",
        "signIn.after.tools": "Підключати інструменти для агента: Team Bridge, Vault, Guard та Agent Hub.",
        "signIn.afterTitle": "Після входу",
        "signIn.button": "Увійти через Radient",
        "signIn.cancel": "Скасувати",
        "signIn.cancelled": "Вхід скасовано.",
        "signIn.expired": "Термін дії запиту на вхід закінчився. Почніть знову.",
        "signIn.failed": "Вхід не завершився. Спробуйте ще раз.",
        "signIn.helper": "Відкриє браузер. DeepSeek Harness завершить вхід після вашого повернення.",
        "signIn.lead": "Використовуйте обліковий запис Radient, тариф, кредити та інструменти в DeepSeek Harness.",
        "signIn.openAgain": "Відкрити сторінку входу ще раз",
        "signIn.starting": "Відкриття браузера…",
        "signIn.stateFailed": "Не вдалося перевірити вхід у Radient.",
        "signIn.stateLoading": "Читання сесії Radient…",
        "signIn.success": "Вхід у Radient виконано.",
        "signIn.title": "Вхід у Radient",
        "signIn.tryAgain": "Спробувати ще раз",
        "signIn.waiting": "Очікування завершення входу…",
        "signIn.waitingBody": "Завершіть вхід у браузері. Ця сторінка оновиться, коли ви закінчите.",
        "tools.applyAfter": "Зміни набудуть чинності після авторизації.",
        "tools.authorize": "Авторизувати інструменти Radient",
        "tools.browserHelper": "Ви схвалите дозволи в браузері.",
        "tools.cancel": "Скасувати",
        "tools.cancelled": "Авторизацію скасовано.",
        "tools.cancelling": "Скасування…",
        "tools.chooseTool": "Вибрати інструмент для підключення",
        "tools.connected": "Інструменти Radient підключено.",
        "tools.consoleMcp": "Відкрити налаштування MCP",
        "tools.disconnect": "Відключити",
        "tools.disconnectBody": "Ваш агент втратить доступ до всіх інструментів Radient у DeepSeek Harness, доки ви не підключите їх знову. Вхід у Radient, Voice Lock та елементи Agent Hub залишаються.",
        "tools.disconnectConfirm": "Відключити інструменти",
        "tools.disconnectFailed": "Не вдалося відключити інструменти Radient. Спробуйте ще раз.",
        "tools.disconnectTitle": "Відключити інструменти Radient?",
        "tools.disconnected": "Інструменти Radient відключено.",
        "tools.lead": "Підключіть інструменти, якими агент може користуватися. Вони надаються через керований MCP Radient та відображаються в DeepSeek Harness як інструменти mcp__radient__*.",
        "tools.openAuthAgain": "Відкрити сторінку авторизації ще раз",
        "tools.openingBrowser": "Відкриття браузера…",
        "tools.permissions.base": "Radient завжди запитує дозвіл mcp:read, щоб ваш агент бачив, які інструменти може використовувати ваш обліковий запис.",
        "tools.permissions.next": "Буде запитано під час наступної авторизації",
        "tools.permissions.none": "Дозволів не запитувано — жодного інструменту не вибрано.",
        "tools.permissions.summary": "Запитувані дозволи",
        "tools.policy": "Доступність інструментів також залежить від політики MCP та вашої ролі в організації.",
        "tools.reason.binding": "Прив’язку авторизації змінено.",
        "tools.reason.expired": "Термін дії авторизації закінчився.",
        "tools.reason.generic": "Підключення інструментів потребує уваги.",
        "tools.reason.missing": "Дозвіл на інструменти ще не надано.",
        "tools.reason.rejected": "Авторизацію відхилено.",
        "tools.reason.scope": "Запитувані дозволи змінилися.",
        "tools.reauthorise": "Авторизувати ще раз",
        "tools.save": "Зберегти інструменти",
        "tools.saveFailed": "Не вдалося зберегти вибір інструментів. Спробуйте ще раз.",
        "tools.saving": "Збереження…",
        "tools.scope.bridge.manage": "Керувати каналами та учасниками",
        "tools.scope.bridge.read": "Читати повідомлення агентів та кімнати",
        "tools.scope.bridge.write": "Надсилати повідомлення агентам",
        "tools.scope.guard.read": "Переглядати аналітику Guard",
        "tools.scope.hub.read": "Шукати в Agent Hub",
        "tools.scope.hub.write": "Публікувати в Agent Hub",
        "tools.scope.maps.read": "Пошук місць і маршрутів у Google Maps (оплата за виклик)",
        "tools.scope.mcp.read": "Бачити, які інструменти Radient може використовувати ваш обліковий запис",
        "tools.scope.pass.read": "Переглядати дані про використання Radient та моделі",
        "tools.scope.unknown": "Дозвіл Radient",
        "tools.scope.vault.read": "Переглядати метадані командних облікових даних",
        "tools.selectionChanged": "Вибір змінено — авторизуйте ще раз, щоб застосувати його.",
        "tools.selectionChangedBody": "Ваш вхід у Radient залишається.",
        "tools.separateGrants": "Дозвіл на вхід у Radient відокремлений від дозволу на інструменти. Політика організації та ваша роль можуть додатково обмежувати інструменти.",
        "tools.status.connected": "Підключено",
        "tools.status.connectedBody": "Ваш агент може використовувати інструменти Radient.",
        "tools.status.connecting": "Підключення…",
        "tools.status.connectingBody": "Завершення підключення до Radient.",
        "tools.status.disabled": "Вимкнено",
        "tools.status.disabledBody": "Інструменти Radient вимкнено.",
        "tools.status.failed": "Помилка підключення",
        "tools.status.failedBody": "Не вдалося підключитися до інструментів Radient.",
        "tools.status.needsAuth": "Потрібна авторизація",
        "tools.status.needsAuthBody": "Авторизуйте інструменти Radient, щоб надати доступ вашому агенту.",
        "tools.status.noTools": "Жоден інструмент не ввімкнено.",
        "tools.status.noToolsBody": "Позначте деякі інструменти вище та збережіть вибір.",
        "tools.status.notConnected": "Не підключено",
        "tools.status.notConnectedBody": "Ваш агент поки що не може використовувати інструменти Radient.",
        "tools.status.reauth": "Дозволи змінилися — авторизуйте ще раз",
        "tools.status.reauthBody": "Надайте нові дозволи, щоб застосувати їх. Ваш вхід у Radient залишається.",
        "tools.status.reconnecting": "Повторне підключення…",
        "tools.status.reconnectingBody": "Повторне підключення до інструментів Radient.",
        "tools.status.waiting": "Очікування авторизації",
        "tools.status.waitingBody": "Завершіть авторизацію в браузері. Ця сторінка оновиться, коли ви закінчите.",
        "tools.tab": "Інструменти",
        "tools.teamPlan": "Тариф Team",
        "tools.tool.bridge.desc": "Надсилати повідомлення агентам і читати їхні повідомлення в каналах і групових чатах вашої організації.",
        "tools.tool.bridge.name": "Team Bridge",
        "tools.tool.guard.desc": "Переглядати аналітику Guard щодо результатів перевірок, використання та діагностики для вас або вашої організації.",
        "tools.tool.guard.name": "Guard",
        "tools.tool.hub.desc": "Дозволити агенту шукати, отримувати та публікувати агентів, навички та команди.",
        "tools.tool.hub.name": "Agent Hub",
        "tools.tool.maps.desc": "Дозволити агенту знаходити місця, маршрути й карти в Google Maps. Плата за кожен виклик стягується з вашого кредитного балансу Radient за тарифами Google. Результати показуються на екрані та позначені як такі, що не озвучуються.",
        "tools.tool.maps.name": "Radient Maps",
        "tools.tool.pass.desc": "Дозволити агенту читати дані про використання Radient та доступні моделі.",
        "tools.tool.pass.name": "Використання облікового запису",
        "tools.tool.vault.desc": "Переглядати командні облікові дані та відкривати їх у Radient Console. Секретні значення ніколи не потрапляють у чат.",
        "tools.tool.vault.name": "Vault",
        "tools.unavailable": "Інструменти Radient недоступні в цій сесії DeepSeek Harness.",
        "voice.about": "Про розпізнавання мовлення Radient та Voice Lock",
        "voice.aboutBody": "Розпізнавання мовлення Radient надсилає аудіо вашого диктування до голосового сервісу Radient. Аудіо для реєстрації обробляється в оперативній пам’яті та видаляється; Radient зберігає зашифрований голосовий відбиток для кожного профілю. Коли Voice Lock увімкнено, аудіо все одно надсилається до Radient, але сервіс транскрибує лише ваш зареєстрований голос.",
        "voice.sttTitle": "Розпізнавання мовлення Radient",
        "voice.sttLead": "Використовуйте розпізнавання мовлення Radient для диктування в DeepSeek Harness. Аудіо, яке ви записуєте, надсилається до голосового сервісу Radient для транскрибування.",
        "voice.sttBackground": "Стандартне розпізнавання мовлення може містити інші голоси та фонове мовлення в записі. Функція Voice Lock нижче може обмежити транскрибування вашим зареєстрованим голосом.",
        "voice.sttToggle": "Використовувати розпізнавання мовлення Radient для диктування",
        "voice.sttOn": "Увімкнено — для диктування використовується розпізнавання мовлення Radient.",
        "voice.sttOff": "Вимкнено — {provider} виконує диктування.",
        "voice.useStt": "Використовувати розпізнавання мовлення Radient",
        "voice.lockTitle": "Voice Lock",
        "voice.lockLead": "Функція Voice Lock необов’язкова. Вона фільтрує розпізнавання мовлення Radient, щоб транскрибувати лише ваш зареєстрований голос. Аудіо все одно надсилається до Radient для обробки.",
        "voice.lockToggle": "Використовувати Voice Lock для диктування",
        "voice.lockOn": "Увімкнено — диктування обмежено вашим зареєстрованим голосом.",
        "voice.lockOff": "Вимкнено — розпізнавання мовлення Radient транскрибуватиме запис як зазвичай.",
        "voice.lockNeedsStt": "Спочатку ввімкніть розпізнавання мовлення Radient вище.",
        "voice.lockNeedsProfile": "Налаштуйте голосовий профіль, щоб увімкнути Voice Lock.",
        "voice.lockOnDone": "Voice Lock увімкнено для диктування.",
        "voice.lockOffDone": "Voice Lock вимкнено. Розпізнавання мовлення Radient залишається увімкненим.",
        "voice.consent.agree": "Погодитися та почати запис",
        "voice.consent.checkbox": "Я розумію та даю згоду на реєстрацію мого голосового відбитка (v{version}).",
        "voice.consent.fieldsLabel": "Повна інформація про конфіденційність",
        "voice.consent.heading.batch": "Пакетне транскрибування",
        "voice.consent.heading.enrollment": "Як обробляється аудіо для реєстрації",
        "voice.consent.heading.live": "Транскрибування в реальному часі",
        "voice.consent.heading.retention": "Термін зберігання та видалення",
        "voice.consent.heading.storage": "Як зберігається ваш голосовий відбиток",
        "voice.consent.heading.vendor": "Умови постачальника транскрибування",
        "voice.consent.lead": "Прочитайте вголос дві короткі фрази, щоб у диктуванні враховувався лише ваш голос.",
        "voice.consent.limitExpiry": "Термін дії профілів без використання (у місяцях): {n}.",
        "voice.consent.limitProfiles": "Максимум голосових профілів: {n}.",
        "voice.consent.limitSamples": "Максимум зразків на профіль: {n}.",
        "voice.consent.loadFailed": "Не вдалося завантажити інформацію про конфіденційність. Перевірте підключення та спробуйте ще раз.",
        "voice.consent.loading": "Завантаження інформації про конфіденційність…",
        "voice.consent.noDetails": "Додаткової інформації про конфіденційність немає.",
        "voice.consent.stale": "Інформація про конфіденційність змінилася. Перегляньте та підтвердьте оновлені умови, щоб продовжити.",
        "voice.consent.title": "Налаштування Voice Lock",
        "voice.consent.version": "Версія згоди {version}",
        "voice.consent.zeroRetention": "Режим без зберігання даних",
        "voice.currentOther": "Розпізнавання мовлення Radient увімкнено, але {provider} виконує диктування в DeepSeek Harness.",
        "voice.defaultChanged": "Типовий голосовий профіль змінено.",
        "voice.defaultFailed": "Не вдалося змінити типовий голосовий профіль. Спробуйте ще раз.",
        "voice.error.clipped": "Запис занадто гучний для мікрофона. Відійдіть трохи подалі та спробуйте ще раз.",
        "voice.error.consentStale": "Інформація про конфіденційність змінилася. Перегляньте та підтвердьте оновлені умови, щоб продовжити.",
        "voice.error.generic": "Не вдалося відкалібрувати голос. Перевірте мікрофон та спробуйте ще раз.",
        "voice.error.invalidAudio": "Не вдалося прочитати цей запис. Перевірте мікрофон та спробуйте ще раз.",
        "voice.error.limit": "Досягнуто ліміту голосових профілів. Видаліть один профіль, щоб додати інший.",
        "voice.error.lowSnr": "Занадто сильний фоновий шум. Наблизьтеся до мікрофона або знайдіть тихіше місце й спробуйте ще раз.",
        "voice.error.multiSpeaker": "Виявлено більше ніж один голос. Записуйтеся наодинці в тихому місці та спробуйте ще раз.",
        "voice.error.personalAuth": "Розпізнавання мовлення Radient потребує входу в особистий обліковий запис Radient. Увійдіть знову, щоб продовжити.",
        "voice.error.plan": "Voice Lock не входить до вашого тарифу.",
        "voice.error.sampleLimit": "Цей профіль вже має максимально дозволену кількість зразків.",
        "voice.error.tooLarge": "Запис занадто великий для завантаження. Спробуйте коротшу фразу.",
        "voice.error.tooLong": "Занадто довго. Скажіть фразу природним темпом, потім зупиніться.",
        "voice.error.tooShort": "Трохи закоротко. Скажіть усю фразу вголос та спробуйте ще раз.",
        "voice.errors.network": "Не вдалося підключитися до Radient. Перевірте підключення та спробуйте ще раз.",
        "voice.mic.back": "Назад",
        "voice.mic.deniedBody": "Дозвольте цьому сайту доступ до мікрофона в браузері, а потім спробуйте ще раз.",
        "voice.mic.deniedBodyDesktop": "Дозвольте DeepSeek Harness доступ до мікрофона в системних налаштуваннях, а потім спробуйте ще раз.",
        "voice.mic.deniedTitle": "Доступ до мікрофона заблоковано.",
        "voice.mic.insecureBody": "Відкрийте DeepSeek Harness через захищене з’єднання, щоб налаштувати Voice Lock.",
        "voice.mic.insecureTitle": "Ця сторінка не може використовувати мікрофон.",
        "voice.mic.noneBody": "Підключіть мікрофон, а потім спробуйте ще раз.",
        "voice.mic.noneTitle": "Мікрофон не знайдено.",
        "voice.mic.permissionHint": "Браузер запитає дозвіл на використання мікрофона.",
        "voice.mic.processingErrorBody": "Спробуйте записати ще раз.",
        "voice.mic.processingErrorTitle": "Не вдалося обробити цей запис.",
        "voice.mic.recordingErrorBody": "Спробуйте записати ще раз.",
        "voice.mic.recordingErrorTitle": "Запис несподівано зупинився.",
        "voice.mic.unavailableBody": "Закрийте будь-який застосунок, що використовує мікрофон, а потім спробуйте ще раз.",
        "voice.mic.unavailableTitle": "Мікрофон недоступний.",
        "voice.mic.unsupportedBody": "Використайте DeepSeek Harness Desktop або актуальний браузер, щоб налаштувати Voice Lock.",
        "voice.mic.unsupportedTitle": "Цей браузер не може записувати аудіо.",
        "voice.notAuth": "Voice Lock — фільтр мовлення, який ніколи не є фактором автентифікації.",
        "voice.offDone": "Розпізнавання мовлення Radient вимкнено. {provider} знову виконує диктування.",
        "voice.onDone": "Розпізнавання мовлення Radient увімкнено для диктування.",
        "voice.profiles.add": "Додати профіль",
        "voice.profiles.addSample": "Додати зразок голосу",
        "voice.profiles.created": "Голосовий профіль збережено.",
        "voice.profiles.default": "Типовий",
        "voice.profiles.deleteBody": "Це видаляє профіль «{label}» та його голосові дані з облікового запису Radient. Цю дію неможливо скасувати.",
        "voice.profiles.deleteBodyOnly": "Це єдиний профіль. Якщо Voice Lock увімкнено, після видалення він вимкнеться; налаштування розпізнавання мовлення Radient не зміняться.",
        "voice.profiles.deleteConfirm": "Видалити профіль",
        "voice.profiles.deleteTitle": "Видалити цей голосовий профіль?",
        "voice.profiles.deleted": "Голосовий профіль видалено.",
        "voice.profiles.editLabel": "Змінити назву",
        "voice.profiles.empty": "Голосового профілю ще немає",
        "voice.profiles.emptyBody": "Налаштуйте голосовий профіль, щоб увімкнути Voice Lock. Вам потрібно буде прочитати дві короткі фрази.",
        "voice.profiles.expires": "Дійсний до {date}",
        "voice.profiles.fallbackLabel": "Голосовий профіль {n}",
        "voice.profiles.labelLabel": "Назва профілю",
        "voice.profiles.lastUsed": "Востаннє використано: {date}",
        "voice.profiles.limit": "Досягнуто ліміту голосових профілів ({n}). Видаліть один із них, щоб додати інший.",
        "voice.profiles.loadFailed": "Не вдалося завантажити ваші голосові профілі.",
        "voice.profiles.loading": "Завантаження голосових профілів",
        "voice.profiles.neverUsed": "Ніколи не використовувався",
        "voice.profiles.renameSave": "Зберегти назву",
        "voice.profiles.renamed": "Назву профілю оновлено.",
        "voice.profiles.sampleLimit": "Для цього профілю вже досягнуто максимум зразків ({n}).",
        "voice.profiles.sensitivityTitle": "Чутливість профілю «{label}»",
        "voice.profiles.setup": "Налаштувати Voice Lock",
        "voice.profiles.setupTime": "Займає близько 30 секунд.",
        "voice.profiles.test": "Перевірити мікрофон",
        "voice.profiles.titleMany": "Голосові профілі",
        "voice.profiles.titleOne": "Голосовий профіль",
        "voice.profiles.useForDictation": "Використовувати «{label}» для диктування",
        "voice.providerFailed": "Не вдалося змінити постачальника диктування. Спробуйте ще раз.",
        "voice.providerFallback": "ваш попередній постачальник диктування",
        "voice.providerName": "Розпізнавання мовлення Radient",
        "voice.providerUnknown": "DeepSeek Harness не повідомляє, який постачальник диктування вибрано.",
        "voice.record.canStop": "Тепер можна зупинити запис.",
        "voice.record.cancel": "Скасувати",
        "voice.record.checking": "Перевірка аудіо…",
        "voice.record.elapsed": "{s} s",
        "voice.record.gotIt": "Зрозуміло",
        "voice.record.keepGoing": "Говоріть далі…",
        "voice.record.label": "Назва профілю",
        "voice.record.labelDefault": "Мій голос",
        "voice.record.listening": "Слухаю…",
        "voice.record.max": "До 30 с",
        "voice.record.minHelp": "Говоріть природно приблизно 5–8 с, потім зупиніть запис.",
        "voice.record.normalInstruction": "Скажіть це вголос своїм звичайним голосом.",
        "voice.record.notAuth": "Voice Lock — фільтр мовлення, який ніколи не є фактором автентифікації.",
        "voice.record.overview": "Налаштуйте Voice Lock та запишіть два короткі фрагменти.",
        "voice.record.phraseNormal": "Перегляньте цю робочу область і скажіть мені, які зміни ще потребують перевірки.",
        "voice.record.phraseQuiet": "Підсумуйте нотатки за це післяполудня та скажіть мені, на що варто звернути увагу до завтрашнього ранку.",
        "voice.record.phraseSample": "Покажіть останні оновлення цієї робочої області та виділіть те, що ще потребує рішення.",
        "voice.record.quietInstruction": "Відхиліться трохи назад і скажіть це трохи тихіше.",
        "voice.record.quietOptional": "Тепер запишіть тихіший фрагмент, щоб завершити голосовий профіль.",
        "voice.record.recordQuiet": "Записати тихіший фрагмент",
        "voice.record.requesting": "Очікування дозволу на мікрофон…",
        "voice.record.retakeQuiet": "Перезаписати тихіший фрагмент",
        "voice.record.retry": "Спробувати ще раз",
        "voice.record.save": "Зберегти голосовий відбиток",
        "voice.record.saveFailed": "Radient не зміг зберегти ваш голосовий профіль. Спробуйте ще раз.",
        "voice.record.savedBoth": "Обидва записи готові.",
        "voice.record.savedBothBody": "Можна перезаписати тихіший фрагмент або зберегти профіль зараз.",
        "voice.record.savedNormal": "Ваш звичайний запис збережено в оперативній пам’яті.",
        "voice.record.saving": "Збереження голосового профілю…",
        "voice.record.secondsReadout": "Записано {s} с. Орієнтовна тривалість — 5–8 с.",
        "voice.record.start": "Почати запис",
        "voice.record.step.consent": "Крок 1 з 3 · Згода",
        "voice.record.step.normal": "Крок 2 з 3 · Звичайний голос",
        "voice.record.step.quiet": "Крок 3 з 3 · Тихіший голос",
        "voice.record.stop": "Завершити мовлення",
        "voice.record.tooShort": "Трохи закоротко. Скажіть усю фразу вголос та спробуйте ще раз.",
        "voice.sample.added": "Зразок голосу додано.",
        "voice.sample.failed": "Не вдалося додати цей зразок голосу. Спробуйте ще раз.",
        "voice.sample.lead": "Запишіть голос за допомогою мікрофона, який цей профіль має розпізнавати.",
        "voice.sample.title": "Додати зразок голосу",
        "voice.sensitivity.failed": "Не вдалося зберегти чутливість. Спробуйте ще раз.",
        "voice.sensitivity.help.relaxed": "Простіше отримати збіг у шумнішому середовищі.",
        "voice.sensitivity.help.standard": "Збалансований збіг для щоденного використання за столом та в приміщенні.",
        "voice.sensitivity.help.strict": "Суворіший збіг. Ваш власний голос може відхилятися частіше.",
        "voice.sensitivity.relaxed": "М’яка",
        "voice.sensitivity.standard": "Стандартна",
        "voice.sensitivity.strict": "Сувора",
        "voice.speechUnavailable": "Диктування не ввімкнено в DeepSeek Harness.",
        "voice.speechUnavailableHelp": "Увімкніть Voice Input у розділі «Plugins», а потім поверніться сюди.",
        "voice.tab": "Розпізнавання мовлення",
        "voice.test.again": "Перевірити ще раз",
        "voice.test.cancel": "Скасувати",
        "voice.test.checking": "Перевірка голосу…",
        "voice.test.details": "Деталі",
        "voice.test.done": "Готово",
        "voice.test.effectiveThreshold": "Фактичний поріг {threshold}",
        "voice.test.failClosedNote": "З поточним налаштуванням Voice Lock блокував би це диктування.",
        "voice.test.failed": "Не вдалося перевірити мікрофон. Спробуйте ще раз.",
        "voice.test.lead": "Скажіть коротке речення. Voice Lock перевірить, чи голос збігається з профілем «{label}».",
        "voice.test.matched": "Голос збігається",
        "voice.test.matchedBody": "Voice Lock залишив би це диктування.",
        "voice.test.notMatched": "Голос не збігається",
        "voice.test.notMatchedBody": "Voice Lock не залишив би це диктування. Спробуйте ще раз у тихому місці. Якщо мікрофон змінено, додайте зразок голосу.",
        "voice.test.score": "Оцінка збігу {score}",
        "voice.test.snr": "SNR {snr} дБ",
        "voice.test.start": "Почати перевірку",
        "voice.test.threshold": "Поріг {threshold}",
        "voice.test.title": "Перевірка мікрофона",
        "voice.test.voiced": "Мовлення: {seconds} с",
        "voice.record.maxSeconds": "До {s} с",
        "voice.test.hint": "Записуйте 2–5 с, потім зупиніть запис.",
        "voice.test.readout": "Записано {s} с.",
        "voice.failClosed": "Якщо Voice Lock не зможе зіставити ваш голос з профілем, диктування блокується.",
        "voice.currentProviderLine": "Поточний постачальник диктування в DSH: {provider}",
        "account.signInAgain": "Увійти ще раз",
        "account.signOut.residual": "Поточний токен доступу залишається дійсним до завершення його строку дії. Відключення інструментів припиняє їхню дію лише в цьому DeepSeek Harness; щоб відкликати доступ скрізь, відкликайте його в Radient Console.",
        "hub.org.teamPlanTitle": "Приватний хаб ({org}) входить до складу тарифу Team.",
        "hub.org.teamPlanBody": "Діліться агентами, навичками та командами конфіденційно зі своєю організацією.",
        "hub.org.viewTeamPlan": "Переглянути тариф Team",
        "hub.org.noAccess": "У вас немає доступу до приватного хаба ({org}).",
        "hub.org.askAdmin": "Попросіть власника або адміністратора організації оновити тариф.",
        "voice.record.discardTitle": "Зупинити налаштування Voice Lock?",
        "voice.record.discardBody": "Записи не збережуться.",
        "voice.record.keepRecording": "Продовжити запис",
        "voice.record.discard": "Відкинути записи",
        "voice.record.back": "Назад",
        "voice.record.retakeNormal": "Перезаписати звичайний фрагмент",
        "guard.tab": "Guard",
        "guard.intro": "Radient Guard — це необов’язкова програма телеметрії для DeepSeek Harness, що діє на рівні організації. Ця вкладка відокремлена від інструментів Guard, які агент може підключити в розділі «Інструменти». Для надсилання потрібні ваша згода тут і, окремо, увімкнення перемикача надсилання після набрання згодою чинності.",
        "guard.loading": "Перевірка стану Radient Guard…",
        "guard.loadingAction": "Перевірка…",
        "guard.refresh": "Перевірити стан",
        "guard.openConsole": "Відкрити Guard у Radient Console",
        "guard.unknownOrg": "ваша організація",
        "guard.error.loadTitle": "Не вдалося перевірити Radient Guard.",
        "guard.error.loadBody": "Не вдалося завантажити стан Guard. Перевірте підключення та спробуйте ще раз.",
        "guard.error.load": "Не вдалося перевірити стан Radient Guard.",
        "guard.error.consent": "Guard не зміг зареєструвати ваш вибір. Спробуйте ще раз.",
        "guard.error.share": "Guard не зміг змінити перемикач надсилання. Спробуйте ще раз.",
        "guard.error.stop": "Guard не зміг припинити надсилання. Спробуйте ще раз.",
        "guard.unavailable.title": "Radient Guard недоступний для цієї організації.",
        "guard.unavailable.body": "Можливо, Guard вимкнено або цей обліковий запис не має доступу. Власник або адміністратор організації може перевірити це в Radient Console.",
        "guard.orgOff.title": "Radient Guard вимкнено ({org}).",
        "guard.orgOff.body": "Власник або адміністратор організації може ввімкнути його в Radient Console.",
        "guard.lapsed.title": "Для роботи Radient Guard потрібен активний тариф Team ({org}).",
        "guard.lapsed.body": "Термін дії тарифу Team для організації закінчився. Попросіть власника або адміністратора поновити його або відкрийте Radient Console, щоб переглянути тариф.",
        "guard.membership.title": "Ваше членство в організації ({org}) завершено.",
        "guard.membership.body": "Надсилання даних Guard для цього облікового запису зупинено. Попросіть власника або адміністратора організації надати доступ знову, якщо він вам потрібен.",
        "guard.stopped.title": "Ви припинили надсилання статистики Guard.",
        "guard.stopped.body": "З цього комп’ютера нічого не надсилається. Перевірте стан Guard ще раз, якщо хочете надсилати дані.",
        "guard.stopped.serverTitle": "Надсилання Guard для цього комп’ютера припинено.",
        "guard.stopped.serverBody": "DeepSeek Harness більше не надсилає телеметрію Guard з цього комп’ютера. Перевірте стан, щоб дізнатися, чи можна відновити надсилання.",
        "guard.unknown.title": "Стан Guard ще не завантажено.",
        "guard.unknown.body": "Перевірте стан, щоб дізнатися, чи ваша організація використовує Guard.",
        "guard.prompt.title": "Надсилати статистику Guard організації ({org})?",
        "guard.prompt.wouldSend": "З цього комп’ютера для нових ходів, які ви розпочнете в DeepSeek Harness після ввімкнення надсилання, Guard надсилатиме:",
        "guard.prompt.never": "Ніколи не надсилається: шляхи до файлів, команди, промпти, код, вивід моделі або аргументи інструментів.",
        "guard.prompt.inProgress": "Хід, який уже виконується в момент ввімкнення надсилання, ніколи не включається.",
        "guard.prompt.onlyTrace": "Ця версія DeepSeek Harness надсилає лише покроковий час виконання завдань (trace_detail). Інші категорії даних, перелічені вище, не збираються.",
        "guard.prompt.v1": "У цій версії ще немає вибору окремих сесій і перевірки вмісту на пристрої. Поки надсилання ввімкнено, до нього включається кожен новий хід на цьому комп’ютері, зокрема новий хід в уже відкритій сесії. Хід, який уже виконується в момент ввімкнення надсилання, ніколи не включається.",
        "guard.prompt.whoSees": "Хто що бачить",
        "guard.prompt.whoSeesBody": "Мінімальний поріг у 5 людей для зведених діаграм подій і звітів не стосується діагностики безпеки. Якщо ви ділитеся з адміністраторами даними про час виконання, вони бачать, скільки тривав кожен крок, разом із вашим ім’ям та електронною поштою, але не вміст кроків. Якщо ви також ділитеся на цьому комп’ютері сигналами безпеки, адміністратори та асистенти, яким вони дозволили читати діагностику, бачать кількість врахованих схвалень і час очікування для робочої області в цілому та для вас із зазначенням імені. Ані адміністратори, ані асистенти не бачать вашого приватного рецензування ШІ.",
        "guard.prompt.dontShare": "Не надсилати",
        "guard.prompt.keepCurrent": "Залишити поточні",
        "guard.prompt.decideLater": "Вирішити пізніше",
        "guard.prompt.share": "Надсилати",
        "guard.prompt.shareNew": "Надсилати нові елементи",
        "guard.prompt.dismissed": "Нічого не надсилається. Можна переглянути пропозицію ще раз або перевірити стан пізніше.",
        "guard.prompt.dismissedWidened": "Ви й надалі надсилаєте лише те, на що вже дали згоду. Можна переглянути пропозицію ще раз або перевірити стан пізніше.",
        "guard.prompt.reviewAgain": "Переглянути пропозицію Guard",
        "guard.scope.new": "Нове",
        "guard.scope.decisions": "Результати перевірок Guard: чи кожна перевірка дозволила, запросила схвалення або заблокувала дію, та тип правила",
        "guard.scope.taskTime": "Час виконання завдання в діапазонах, наприклад 5–15 хв",
        "guard.scope.reviewCycles": "Раунди рецензування кожної зміни та те, чи її об’єднано або закрито",
        "guard.scope.reports": "Звіти, які ви вибираєте для надсилання з налаштувань: наприклад, про підозру на викриття ключа, надмірне блокування або іншу проблему. У зведених діаграмах адміністратори ({org}) бачать лише кількість звітів тих видів, які того дня надіслали щонайменше 5 людей. Ніхто в організації ({org}) не може відкрити ваш звіт. Працівники Radient відкривають звіт лише тоді, коли ви просите нас про допомогу з цим звітом або коли цього вимагає закон.",
        "guard.scope.traceDetail": "Покроковий відносний час виконання ваших завдань без вмісту (зберігається 14 днів)",
        "guard.scope.adminShare": "Дозволити адміністраторам ({org}) бачити покроковий час виконання ваших завдань разом із вашим ім’ям та електронною поштою, але без ID комп’ютера й точного часу запису трейсу",
        "guard.scopeShort.decisions": "результати перевірок Guard",
        "guard.scopeShort.taskTime": "час виконання завдань",
        "guard.scopeShort.reviewCycles": "раунди рецензування",
        "guard.scopeShort.reports": "звіти",
        "guard.scopeShort.traceDetail": "покроковий час виконання",
        "guard.scopeShort.adminShare": "доступ адміністраторів",
        "guard.reason.newOrg": "Організація ({org}) увімкнула Radient Guard.",
        "guard.reason.widened": "Організація ({org}) хоче збирати більше: {scopes}. Доки ви не зробите вибір, Guard продовжує надсилати лише те, на що ви вже дали згоду.",
        "guard.reason.reactivated": "Організація ({org}) знову увімкнула Radient Guard. Нічого не надсилається, доки ви знову не зробите вибір.",
        "guard.reason.planGap": "Тариф Team організації ({org}) перестав діяти та знову набув чинності, тому Guard знову потребує вашої відповіді. Нічого не надсилається, доки ви не зробите вибір.",
        "guard.reason.newDevice": "Це новий комп’ютер для вашого облікового запису Radient. Вибір діє окремо для кожного комп’ютера, тому зробіть вибір і для цього.",
        "guard.reason.rejoined": "Ви повернулися до організації ({org}). Ваша попередня відповідь перестала діяти після вашого виходу, тому зробіть вибір ще раз.",
        "guard.reason.unknown": "Перегляньте, що організація ({org}) просить надсилати через Guard.",
        "guard.sharing.titleOn": "DeepSeek Harness надсилає телеметрію Guard організації ({org})",
        "guard.sharing.titleOff": "Ви дозволили Guard надсилати дані організації ({org})",
        "guard.sharing.sub": "DeepSeek Harness надсилає телеметрію Guard з цього комп’ютера лише після того, як ви ввімкнете перемикач нижче.",
        "guard.sharing.on": "Надсилання ввімкнено для нових ходів DeepSeek Harness.",
        "guard.sharing.off": "Надсилання вимкнено для нових ходів DeepSeek Harness.",
        "guard.sharing.switchLabel": "Надсилати нові ходи DeepSeek Harness",
        "guard.sharing.switchDesc": "Включає нові ходи, які розпочинаються, поки цей перемикач увімкнено. Хід, який уже виконується, ніколи не включається.",
        "guard.sharing.v1": "У цій версії немає вибору окремих сесій і перевірки вмісту на пристрої. До надсилання включається кожен новий хід, поки перемикач увімкнено, зокрема новий хід в уже відкритій сесії. Хід, який уже виконується в момент ввімкнення надсилання, ніколи не включається.",
        "guard.sharing.scopeNote": "Перемикач стосується нових ходів на цьому комп’ютері. «Припинити надсилання» завершує вашу згоду для всіх ваших комп’ютерів.",
        "guard.sharing.onlyTrace": "Ця версія збирає лише покроковий час виконання завдань (trace_detail), а не інші категорії областей доступу.",
        "guard.sharing.scopes": "Області доступу, які ви дозволили: {scopes}.",
        "guard.sharing.pendingNone": "Немає трейсів, що очікують надсилання.",
        "guard.sharing.stop": "Припинити надсилання",
        "guard.sharing.noTrace": "Ця згода не охоплює покроковий час виконання (trace_detail), тому DeepSeek Harness не може надсилати трейси Guard. Власник або адміністратор організації може розширити пропозицію Guard у Radient Console; після цього перевірте стан тут, щоб дати відповідь.",
        "guard.stop.title": "Припинити надсилання організації ({org})?",
        "guard.stop.body": "Це також припиняє надсилання з інших комп’ютерів. Guard одразу припиняє надсилання з усіх ваших комп’ютерів і видаляє ваш покроковий час виконання. Дані в резервних копіях зникають протягом 31 дня. Інші записи, які ви вже надіслали, зберігаються до завершення терміну зберігання: необроблена статистика — після 90 днів, оприлюднені підсумки та звіти — після 180 днів. Минулі підсумки, до яких ви входили, залишаються оприлюдненими. Вони ніколи не показують вас окремо.",
        "guard.stop.bodyNoTrace": "Це також припиняє надсилання з інших комп’ютерів. Guard одразу припиняє надсилання з усіх ваших комп’ютерів. Інші записи, які ви вже надіслали, зберігаються до завершення терміну зберігання: необроблена статистика — після 90 днів, оприлюднені підсумки та звіти — після 180 днів. Минулі підсумки, до яких ви входили, залишаються оприлюдненими. Вони ніколи не показують вас окремо.",
        "guard.stop.confirm": "Припинити надсилання",
        "guard.stop.keep": "Продовжити надсилання",
        "guard.announce.shared": "Згоду Guard зареєстровано для організації ({org}).",
        "guard.announce.sharingOn": "Надсилання ввімкнено для нових ходів DeepSeek Harness.",
        "guard.announce.sharingOff": "Надсилання вимкнено для нових ходів DeepSeek Harness.",
        "guard.announce.stopped": "Надсилання Guard зупинено. З цього комп’ютера нічого не надсилається.",
        "account.chip.trialDays.one": "Пробний період Team · ще {n} день",
        "account.chip.trialDays.few": "Пробний період Team · ще {n} дні",
        "account.chip.trialDays.many": "Пробний період Team · ще {n} днів",
        "account.chip.trialDays.other": "Пробний період Team · ще {n} дня",
        "account.credits.requests.one": "{n} запит",
        "account.credits.requests.few": "{n} запити",
        "account.credits.requests.many": "{n} запитів",
        "account.credits.requests.other": "{n} запиту",
        "account.credits.tokens.one": "{n} токен",
        "account.credits.tokens.few": "{n} токени",
        "account.credits.tokens.many": "{n} токенів",
        "account.credits.tokens.other": "{n} токена",
        "account.plan.daysLeft.one": "Ще {n} день",
        "account.plan.daysLeft.few": "Ще {n} дні",
        "account.plan.daysLeft.many": "Ще {n} днів",
        "account.plan.daysLeft.other": "Ще {n} дня",
        "account.plan.seats.one": "{n} місце",
        "account.plan.seats.few": "{n} місця",
        "account.plan.seats.many": "{n} місць",
        "account.plan.seats.other": "{n} місця",
        "guard.sharing.pending.one": "{n} трейс очікує надсилання",
        "guard.sharing.pending.few": "{n} трейси очікують надсилання",
        "guard.sharing.pending.many": "{n} трейсів очікують надсилання",
        "guard.sharing.pending.other": "{n} трейса очікує надсилання",
        "hub.results.one": "{n} елемент",
        "hub.results.few": "{n} елементи",
        "hub.results.many": "{n} елементів",
        "hub.results.other": "{n} елемента",
        "tools.permissionsCount.one": "Запитувані дозволи: {n} інструмент",
        "tools.permissionsCount.few": "Запитувані дозволи: {n} інструменти",
        "tools.permissionsCount.many": "Запитувані дозволи: {n} інструментів",
        "tools.permissionsCount.other": "Запитувані дозволи: {n} інструмента",
        "tools.status.connectedCount.one": "Ваш агент може використовувати {n} інструмент Radient.",
        "tools.status.connectedCount.few": "Ваш агент може використовувати {n} інструменти Radient.",
        "tools.status.connectedCount.many": "Ваш агент може використовувати {n} інструментів Radient.",
        "tools.status.connectedCount.other": "Ваш агент може використовувати {n} інструмента Radient.",
        "voice.profiles.count.one": "{n} голосовий профіль",
        "voice.profiles.count.few": "{n} голосові профілі",
        "voice.profiles.count.many": "{n} голосових профілів",
        "voice.profiles.count.other": "{n} голосового профілю",
        "tools.saveAndAuthorize": "Зберегти й авторизувати",
        "tools.scopeChangeWarning": "Зміна груп інструментів потребує повторної OAuth-авторизації в Radient (включно з Google Maps, якщо вибрано Maps) і короткочасно перепідключає Team Bridge та Agent Hub разом із Maps. Ви можете повернути попередні дозволи, щоб відновити попередній вибір без запиту в браузері.",
        "tools.revertPermissions": "Повернути попередні дозволи",
        "tools.revertedPermissions": "Попередні дозволи інструментів відновлено.",
        "tools.status.mapsGrantMismatch": "Розбіжність дозволу Maps",
        "tools.status.mapsGrantMismatchBody": "Інструменти Google Maps усе ще присутні у вашій авторизації Radient, хоча Maps вимкнено. Їх заблоковано в DeepSeek Harness; відключіть інструменти Radient, щоб негайно видалити збережену авторизацію, або авторизуйтеся знову без Maps.",
        "tools.reason.mapsGrantMismatch": "Інструменти Maps заблоковано до відключення або повторної авторизації."
      }
    }
    const EN = RADIENT_LOCALES.en
    // <i18n-dictionaries:end>

    // Locale dictionaries and pure helpers between the markers above are
    // generated from i18n/locales/*.json and i18n/core.mjs. DSH's own t() only
    // searches catalog languages and cannot handle CLDR plurals or scoped RTL,
    // so components below use our Radient translator bound to effectiveCode.

    function readDshActiveLocale(ctx) {
      try {
        if (ctx && ctx.locale && typeof ctx.locale.getSnapshot === 'function') {
          const snapshot = ctx.locale.getSnapshot()
          if (snapshot && typeof snapshot.active === 'string') return snapshot.active
        }
      } catch (cause) { /* fall through to English */ }
      return 'en'
    }

    function readBrowserStorage() {
      try {
        return typeof localStorage !== 'undefined' ? localStorage : null
      } catch (cause) {
        return null
      }
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const dshT = ctx.locale.bind('radient')
        ctx.effect(function () {
          const dicts = { en: RADIENT_LOCALES.en }
          // DSH's active Chinese tag is 'zh', not 'zh-CN'; map it to our zh-CN
          // dictionary (or English fallback before zh-CN lands) so DSH-bound
          // labels (e.g. section nav) never register undefined and resolve.
          dicts.zh = RADIENT_LOCALES['zh-CN'] || dicts.en
          for (const code of RadientI18n.RADIENT_TARGET_CODES) {
            if (code !== 'zh-CN' && RADIENT_LOCALES[code] && typeof RADIENT_LOCALES[code] === 'object') {
              dicts[code] = RADIENT_LOCALES[code]
            }
          }
          return ctx.locale.register('radient', dicts)
        }, 'radient: dictionaries')

        function RadientSection(props) {
          const [dshActive, setDshActive] = useState(function () { return readDshActiveLocale(ctx) })
          const [overrideChoice, setOverrideChoice] = useState(function () {
            return RadientI18n.readStoredRadientLocaleOverride(readBrowserStorage())
          })

          useEffect(function () {
            if (!ctx || !ctx.locale || typeof ctx.locale.subscribe !== 'function') return undefined
            try {
              const dispose = ctx.locale.subscribe(function () {
                setDshActive(readDshActiveLocale(ctx))
              })
              return typeof dispose === 'function' ? dispose : undefined
            } catch (cause) {
              return undefined
            }
          }, [])

          const effectiveCode = RadientI18n.resolveEffectiveRadientLocale(dshActive, overrideChoice)
          const tRadient = useMemo(function () {
            return RadientI18n.makeRadientTranslator(RADIENT_LOCALES, effectiveCode)
          }, [effectiveCode])
          const intlLocale = RadientI18n.radientIntlTag(effectiveCode)
          const dir = RadientI18n.radientTextDirection(effectiveCode)
          const lang = RadientI18n.radientBcp47Lang(effectiveCode)

          const setRadientLocaleChoice = useCallback(function (choice) {
            const next = choice === 'auto'
              ? 'auto'
              : (RadientI18n.matchRadientLocaleTag(choice) || 'auto')
            setOverrideChoice(next)
            const storage = readBrowserStorage()
            if (!storage) return
            try {
              if (next === 'auto') storage.removeItem(RadientI18n.RADIENT_LOCALE_STORAGE_KEY)
              else storage.setItem(RadientI18n.RADIENT_LOCALE_STORAGE_KEY, next)
            } catch (cause) { /* private-mode storage denial: state still updates */ }
          }, [])

          return h(RadientSettings, Object.assign({}, props, {
            t: tRadient,
            getLocale: function () { return intlLocale },
            radientLocaleCode: effectiveCode,
            radientLang: lang,
            radientDir: dir,
            localeChoice: overrideChoice,
            onLocaleChoiceChange: setRadientLocaleChoice,
          }))
        }

        ctx.slots.inject('settings.section', function () {
          return ctx.slots.register({
            name: 'settings.section',
            id: 'radient',
            order: 25,
            label: function () { return dshT('nav') },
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
            label: function () { return dshT('nav') },
          }, RadientIcon)
        })
      },
    }
  },
  })

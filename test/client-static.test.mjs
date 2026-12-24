// Static checks for the browser client. No DOM, no DSH install, no network:
// the module is evaluated in a vm sandbox with a minimal React/ctx stub so the
// loader shape, slot registrations, locale dictionary and CSS guardrails are
// exercised on every `node --test test/client-static.test.mjs` run.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.join(here, '..', 'client.js')
const source = fs.readFileSync(clientPath, 'utf8')

const ALLOWED_CSS_VARS = new Set([
  '--dsw-alias-bg-base',
  '--dsw-alias-bg-skeleton',
  '--dsw-alias-bg-layer-1',
  '--dsw-alias-bg-layer-2',
  '--dsw-alias-border-l1',
  '--dsw-alias-border-l2',
  '--dsw-alias-brand-primary',
  '--dsw-alias-label-primary',
  '--dsw-alias-label-secondary',
  '--dsw-alias-state-error-primary',
  '--dsw-alias-state-warn-primary',
  '--dsw-alias-state-success-primary',
  '--dsw-alias-state-idle-primary',
])

// A minimal React stub is enough to evaluate the factory and call apply():
// no component is rendered here (the lead verifies the live slot).
function loadPlugin() {
  let definition = null
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { definition = value } } },
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    URL,
    Date,
    Intl,
    Promise,
  }
  vm.createContext(sandbox)
  vm.runInContext(source, sandbox, { filename: clientPath })
  assert.ok(definition, 'window.__ModuleLoader__.load was not called')
  assert.equal(definition.id, '@radient-ml/dsh-radient')

  const React = {
    createElement() { return null },
    Fragment: Symbol('react.fragment'),
    useState() { return [] },
    useEffect() {},
    useRef() { return {} },
    useCallback(fn) { return fn },
    useMemo(fn) { return fn() },
    useId() { return 'id' },
  }
  const plugin = definition.factory(function requireStub(name) {
    assert.equal(name, 'react')
    return React
  })
  assert.equal(typeof plugin.apply, 'function')
  assert.deepEqual(Array.from(plugin.inject), ['slots', 'locale'])

  let dictionary = null
  let dictionaryNamespace = null
  const registrations = []
  let effects = 0
  const ctx = {
    effect(callback) { effects += 1; return callback() },
    locale: {
      bind() { return (key) => key },
      register(namespace, dictionaries) {
        dictionaryNamespace = namespace
        dictionary = dictionaries
        return () => {}
      },
      getSnapshot() { return { active: 'en' } },
    },
    slots: {
      inject(_name, factory) { return factory() },
      register(options, component) {
        registrations.push({ options, component })
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  return { definition, plugin, dictionary, dictionaryNamespace, registrations, effects }
}

test('client module uses the DSH loader shape and registers its slots', () => {
  const loaded = loadPlugin()
  assert.equal(loaded.effects, 1)
  assert.equal(loaded.dictionaryNamespace, 'radient')
  assert.equal(loaded.dictionary.en.nav, 'Radient')

  const section = loaded.registrations.find((entry) => entry.options.name === 'settings.section')
  assert.ok(section, 'settings.section registration missing')
  assert.equal(section.options.id, 'radient')
  assert.equal(section.options.order, 25)
  assert.equal(section.options.locale, 'radient')
  assert.equal(typeof section.options.label, 'function')
  assert.equal(section.options.label(), 'nav')
  assert.equal(typeof section.component, 'function')

  const icon = loaded.registrations.find((entry) => entry.options.name === 'settings.section.icon')
  assert.ok(icon, 'settings.section.icon registration missing')
  assert.equal(icon.options.id, 'radient')
  assert.equal(typeof icon.component, 'function')
})

test('English dictionary covers every literal key and plural family used in the source', () => {
  const { dictionary } = loadPlugin()
  const en = dictionary.en
  assert.ok(en && Object.keys(en).length > 300)

  const literalKeys = new Set()
  for (const match of source.matchAll(/(?<![\w$.])t\(\s*['"]([A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)+)['"]/g)) {
    literalKeys.add(match[1])
  }
  for (const match of source.matchAll(/(?<![\w$.])t\(\s*['"](nav)['"]/g)) literalKeys.add(match[1])
  assert.ok(literalKeys.size > 100)
  for (const key of literalKeys) {
    if (key.endsWith('.')) continue
    assert.ok(Object.hasOwn(en, key), `missing locale key: ${key}`)
  }

  for (const match of source.matchAll(/plural\(t,\s*['"]([A-Za-z0-9_.]+)['"]/g)) {
    assert.ok(Object.hasOwn(en, match[1] + '.one'), `missing locale plural: ${match[1]}.one`)
    assert.ok(Object.hasOwn(en, match[1] + '.other'), `missing locale plural: ${match[1]}.other`)
  }

  // Dotted literals also appear as helper-table return values (error mapping,
  // tool descriptions, scope glosses, consent headings) rather than as direct
  // t() arguments. They must resolve too.
  for (const match of source.matchAll(/'((?:voice|tools|guard|hub|account|signIn|a11y|errors|common|header)\.[A-Za-z0-9_.]+)'/g)) {
    const key = match[1]
    if (key.endsWith('.') || key.indexOf('/') >= 0) continue
    if (Object.hasOwn(en, key)) continue
    if (Object.hasOwn(en, key + '.one') && Object.hasOwn(en, key + '.other')) continue
    assert.fail(`missing locale key from helper table: ${key}`)
  }

  // Dynamically composed namespaces.
  for (const kind of ['all', 'agent', 'skill', 'team']) {
    assert.ok(Object.hasOwn(en, `hub.kind.${kind}`), `missing hub.kind.${kind}`)
  }
  for (const kind of ['agent', 'skill', 'team']) {
    assert.ok(Object.hasOwn(en, `hub.kind.${kind}.one`), `missing hub.kind.${kind}.one`)
  }
  for (const value of ['relaxed', 'standard', 'strict']) {
    assert.ok(Object.hasOwn(en, `voice.sensitivity.${value}`))
    assert.ok(Object.hasOwn(en, `voice.sensitivity.help.${value}`))
  }
  for (const role of ['owner', 'admin', 'member']) {
    assert.ok(Object.hasOwn(en, `account.role.${role}`))
  }
})

test('CSS uses only allowed DSH alias tokens, no literal colours or host DOM writes', () => {
  const cssMatch = source.match(/const CSS = `([\s\S]*?)`\n/)
  assert.ok(cssMatch, 'scoped CSS template missing')
  const css = cssMatch[1]
  assert.ok(css.includes('.rd-root'), 'root class missing')
  // D6: loading skeletons use the installed theme's own skeleton fill (verified in
  // theme `design-platform.css`), not a border/fill that is invisible in light mode.
  assert.ok(css.includes('background: var(--dsw-alias-bg-skeleton)'), 'skeleton token missing')
  assert.ok(!/#[0-9a-fA-F]{3,8}\b/.test(css), 'literal hex colour found in CSS')
  assert.ok(!/\brgba?\s*\(/.test(css), 'literal rgb colour found in CSS')
  assert.ok(!/\bhsla?\s*\(/.test(css), 'literal hsl colour found in CSS')

  const vars = new Set()
  for (const match of source.matchAll(/var\((--[A-Za-z0-9-]+)/g)) vars.add(match[1])
  for (const name of vars) {
    assert.ok(ALLOWED_CSS_VARS.has(name), `unexpected CSS variable: ${name}`)
  }

  assert.ok(!/dangerouslySetInnerHTML|innerHTML|document\.body|document\.head|appendChild\(/.test(source))
  assert.ok(!/^\s*(?:import|export)\s/m.test(source), 'client.js must stay a plain script, not an ES module')
  assert.ok(source.includes("window.open(safe, '_blank', 'noopener')"), 'browser opens must use noopener')
  assert.ok(source.includes("'/api/radient/'"), 'api prefix missing')
  assert.ok(source.includes('payload.ok === true'), 'envelope parsing missing')
})

test('the control reset cannot out-specify component colours (primary-button contrast regression)', () => {
  const css = source.match(/const CSS = `([\s\S]*?)`\n/)[1]
  // `.rd-root button` has class + element specificity and beat `.rd-btn-primary`,
  // restoring inherited white text on the light brand fill in dark theme. Keep
  // the reset at class-only specificity with :where, then let each class own
  // its foreground.
  assert.ok(css.includes('.rd-root :where(button, input, select, textarea) { font: inherit; color: inherit; }'))
  assert.ok(!/^\.rd-root (?:button|input|select|textarea)[^{]*\{[^}]*color:/m.test(css))
  assert.ok(css.includes('.rd-btn-primary { background: var(--dsw-alias-brand-primary); color: var(--dsw-alias-bg-base);'))
  assert.ok(css.includes('.rd-btn-danger { color: var(--dsw-alias-state-error-primary);'))
})

test('required user-facing states have keyed copy in the dictionary', () => {
  const { dictionary } = loadPlugin()
  const en = dictionary.en
  const required = [
    'nav',
    'signIn.title',
    'signIn.button',
    'signIn.waiting',
    'signIn.expired',
    'account.plan.subscribe',
    'account.plan.startTrial',
    'account.credits.balance',
    'account.signOut.title',
    'tools.status.waiting',
    'tools.permissions.base',
    'tools.disconnectTitle',
    'hub.caution',
    'hub.install',
    'hub.installUnavailable',
    'hub.bundleUnsupported',
    'hub.installedView.autoUpdate',
    'hub.installedView.stateLocalModified',
    'voice.sttTitle',
    'voice.sttToggle',
    'voice.sttOn',
    'voice.sttOff',
    'voice.lockTitle',
    'voice.lockToggle',
    'voice.lockOn',
    'voice.lockOff',
    'voice.notAuth',
    'voice.consent.checkbox',
    'voice.record.start',
    'voice.record.stop',
    'voice.record.save',
    'voice.test.matched',
    'voice.test.notMatched',
    'guard.tab',
    'guard.prompt.title',
    'guard.prompt.never',
    'guard.prompt.decideLater',
    'guard.prompt.dontShare',
    'guard.prompt.share',
    'guard.prompt.keepCurrent',
    'guard.prompt.shareNew',
    'guard.prompt.inProgress',
    'guard.prompt.dismissedWidened',
    'guard.sharing.titleOn',
    'guard.sharing.titleOff',
    'guard.sharing.switchLabel',
    'guard.sharing.onlyTrace',
    'guard.sharing.scopeNote',
    'guard.sharing.noTrace',
    'guard.sharing.stop',
    'guard.stopped.serverTitle',
    'guard.stopped.serverBody',
    'guard.stop.bodyNoTrace',
    'guard.stop.title',
    'guard.stop.confirm',
    'guard.stop.keep',
  ]
  for (const key of required) assert.ok(Object.hasOwn(en, key), `required locale key missing: ${key}`)
  assert.ok(!Object.hasOwn(en, 'hub.publish'), 'publish UI copy must not ship without a publish endpoint')
  // Sign-out leaves the separate tools grant connected unless the checkbox is
  // ticked. The dialog must not tell the user that tools stop by default.
  assert.match(en['account.signOut.body'], /unless you check the box below, they stay connected/i)
  assert.match(en['hub.cautionSkill'], /invoked by your agent automatically/i)
  assert.match(en['hub.cautionSkill'], /Auto-updates can change the instructions/i)
  assert.equal(en['guard.prompt.title'], 'Share Guard stats with {org}?')
  assert.equal(en['guard.prompt.never'], 'Never sent: file paths, commands, prompts, code, model output or tool arguments.')
  assert.equal(en['guard.prompt.decideLater'], 'Decide later')
  assert.equal(en['guard.prompt.share'], 'Share')
  assert.equal(en['guard.prompt.shareNew'], 'Share the new items')
  assert.equal(en['guard.sharing.titleOn'], 'DeepSeek Harness is sharing Guard telemetry with {org}')
  assert.equal(en['guard.sharing.titleOff'], "You've allowed Guard to share with {org}")
  assert.match(en['guard.sharing.v1'], /no per-session picker/i)
  assert.match(en['guard.sharing.v1'], /on-device content check/i)
  assert.match(en['guard.prompt.v1'], /new turn/i)
  assert.match(en['guard.prompt.v1'], /already in progress.*never included/i)
  assert.match(en['guard.prompt.inProgress'], /already in progress.*never included/i)
  assert.match(en['guard.prompt.wouldSend'], /new turns/i)
  assert.doesNotMatch(en['guard.prompt.wouldSend'], /new DeepSeek Harness sessions/i)
  assert.match(en['guard.prompt.dismissedWidened'], /still sharing only what you already agreed to/i)
  assert.match(en['guard.sharing.onlyTrace'], /trace_detail/i)
  assert.match(en['guard.sharing.scopeNote'], /all your computers/i)
  assert.match(en['guard.sharing.noTrace'], /owner or admin/i)
  assert.doesNotMatch(en['guard.sharing.noTrace'], /Update your answer in Radient Console/i)
  assert.match(en['guard.stop.title'], /^Stop sharing with \{org\}\?$/)
  assert.match(en['guard.stop.body'], /stops sharing from other computers/i)
  assert.match(en['guard.stop.body'], /Copies in backups are gone within 31 days/i)
  assert.match(en['guard.stop.bodyNoTrace'], /stops sharing from other computers/i)
  assert.doesNotMatch(en['guard.stop.bodyNoTrace'], /deletes your step-by-step timing|Copies in backups/i)
  assert.match(en['guard.stopped.serverTitle'], /Guard sharing was stopped/i)
  assert.match(en['guard.stopped.serverBody'], /Check status/i)
  const guardCopy = Object.entries(en).filter(([key]) => key.startsWith('guard.')).map(([, value]) => value).join('\n')
  assert.doesNotMatch(guardCopy, /local content check/i)
  assert.doesNotMatch(guardCopy, /new DeepSeek Harness sessions/i)

  // Desktop OAuth: the Host opens the default browser because window.open
  // loses user activation after the awaited host call. Both auth entry points
  // must opt in, and a Host-opened URL must not be opened a second time.
  assert.equal((source.match(/openExternal: isDesktopShell\(\)/g) || []).length, 2)
  assert.equal((source.match(/if \(value\.browserOpened !== true\) openBrowserUrl\(/g) || []).length, 2)
  assert.match(source, /function openBrowserPopup\(\)/)
  assert.match(source, /isDesktopShell\(\) \? null : openBrowserPopup\(\)/)
  // Radient STT and Voice Lock are independent, explicit switches.
  assert.match(source, /voice\.sttToggle/)
  assert.match(source, /voice\.lockToggle/)
  assert.match(source, /voiceLockEnabled: wantsLock/)
})

test('Guard remediation wires persisted declines, rearm, focus and pending refresh', () => {
  const needles = [
    'state.guard.checked === true',
    'data.promptDeclined === true',
    "apiRequest('guard/dismiss', 'POST'",
    'setArmTick(function (v) { return v + 1 })',
    'setTimeout(function () { if (mountedRef.current) setArmed(true) }, 500)',
    "data.stopReason !== 'revoked'",
    "guard.stop.bodyNoTrace",
    'setInterval(function () {',
    '15000',
    'focusTarget',
    'tabIndex: -1',
  ]
  for (const needle of needles) assert.ok(source.includes(needle), needle)
  assert.ok(source.includes('.rd-details > summary { min-height: 44px; padding-block: 11px; }'))
})

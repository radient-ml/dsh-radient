// Unit, counterfactual checker, and classic-script vm tests for 12-locale i18n.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

import {
  RADIENT_LOCALE_CODES,
  RADIENT_TARGET_CODES,
  RADIENT_ENDONYMS,
  RADIENT_LOCALE_STORAGE_KEY,
  matchRadientLocaleTag,
  normalizeRadientLocale,
  resolveEffectiveRadientLocale,
  radientTextDirection,
  radientIntlTag,
  radientBcp47Lang,
  interpolateTemplate,
  lookupRadientString,
  pluralCategoryFor,
  pluralCategoriesFor,
  lookupRadientPlural,
  makeRadientTranslator,
  pluralWithDicts,
  readStoredRadientLocaleOverride,
} from '../i18n/core.mjs'
import { collectI18nErrors, REQUIRE_ALL_LOCALES } from '../scripts/i18n-check.mjs'
import { runBuild, metaLocaleTargets } from '../scripts/i18n-build.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(repoRoot, rel), 'utf8'))

const en = readJson('i18n/locales/en.json')

// Helper builders for locale fixtures derived from runtime CLDR data.
function categoriesFor(code) {
  return new Intl.PluralRules(code).resolvedOptions().pluralCategories
}

function enPluralBasesOf(dict) {
  const bases = new Set()
  for (const key of Object.keys(dict)) {
    if (key.endsWith('.one') && Object.hasOwn(dict, key.slice(0, -4) + '.other')) bases.add(key.slice(0, -4))
  }
  return Array.from(bases)
}

function buildTargetDict(targetCode, enDict, translateNonPlural, pluralTemplate) {
  const bases = enPluralBasesOf(enDict)
  const out = {}
  const isPluralKey = (key) => bases.some((b) => key.startsWith(b + '.'))
  for (const [key, value] of Object.entries(enDict)) {
    if (isPluralKey(key)) continue
    out[key] = translateNonPlural(key, value)
  }
  for (const base of bases) {
    for (const cat of categoriesFor(targetCode)) {
      out[`${base}.${cat}`] = pluralTemplate(base, cat)
    }
  }
  return out
}

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }) })
  return dir
}

function writeFixtureJson(dir, rel, data) {
  const full = path.join(dir, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, JSON.stringify(data, null, 2) + '\n', 'utf8')
}

// ---------------------------------------------------------------------------
// 1. Pure locale matching, normalization, direction and override precedence
// ---------------------------------------------------------------------------

test('manifest order, endonyms and target code lists stay consistent', () => {
  assert.deepEqual(Array.from(RADIENT_LOCALE_CODES), ['en', 'fr', 'es', 'zh-CN', 'ru', 'vi', 'ur', 'hi', 'ko', 'ar', 'pt', 'uk'])
  assert.deepEqual(Array.from(RADIENT_TARGET_CODES), ['fr', 'es', 'zh-CN', 'ru', 'vi', 'ur', 'hi', 'ko', 'ar', 'pt', 'uk'])
  assert.equal(Object.keys(RADIENT_ENDONYMS).length, 12)
  for (const code of RADIENT_LOCALE_CODES) assert.equal(typeof RADIENT_ENDONYMS[code], 'string')
  assert.equal(typeof REQUIRE_ALL_LOCALES, 'boolean', 'release manager flips REQUIRE_ALL_LOCALES after translation wave')
})

test('matchRadientLocaleTag and normalizeRadientLocale handle zh variants, regions and unsupported tags', () => {
  const cases = [
    ['zh', 'zh-CN', 'zh-CN'],
    ['zh-CN', 'zh-CN', 'zh-CN'],
    ['ZH-cn', 'zh-CN', 'zh-CN'],
    ['zh-SG', 'zh-CN', 'zh-CN'],
    ['zh-Hans', 'zh-CN', 'zh-CN'],
    ['zh-Hans-CN', 'zh-CN', 'zh-CN'],
    ['zh-Hant', 'en', null],
    ['zh-Hant-TW', 'en', null],
    ['zh-TW', 'en', null],
    ['zh-HK', 'en', null],
    ['zh-MO', 'en', null],
    ['fr', 'fr', 'fr'],
    ['fr-CA', 'fr', 'fr'],
    ['pt-BR', 'pt', 'pt'],
    ['uk-UA', 'uk', 'uk'],
    ['uk_UA', 'uk', 'uk'],
    ['ar-EG', 'ar', 'ar'],
    ['ur-PK', 'ur', 'ur'],
    ['hi-IN', 'hi', 'hi'],
    ['vi-VN', 'vi', 'vi'],
    ['ko-KR', 'ko', 'ko'],
    ['es-419', 'es', 'es'],
    ['ru-RU', 'ru', 'ru'],
    ['en-US', 'en', 'en'],
    ['de', 'en', null],
    ['de-DE', 'en', null],
    ['ja', 'en', null],
    ['', 'en', null],
    ['   ', 'en', null],
    [null, 'en', null],
    [undefined, 'en', null],
    [42, 'en', null],
  ]
  for (const [input, expectedNorm, expectedMatch] of cases) {
    assert.equal(normalizeRadientLocale(input), expectedNorm, `normalize(${JSON.stringify(input)})`)
    assert.equal(matchRadientLocaleTag(input), expectedMatch, `match(${JSON.stringify(input)})`)
  }
})

test('resolveEffectiveRadientLocale honours supported overrides and ignores unsupported ones', () => {
  assert.equal(resolveEffectiveRadientLocale('ru', 'fr'), 'fr')
  assert.equal(resolveEffectiveRadientLocale('ru', 'auto'), 'ru')
  assert.equal(resolveEffectiveRadientLocale('ru', 'AUTO'), 'ru')
  assert.equal(resolveEffectiveRadientLocale('ru', ''), 'ru')
  assert.equal(resolveEffectiveRadientLocale('ru', null), 'ru')
  assert.equal(resolveEffectiveRadientLocale('ru', 'de'), 'ru', 'unsupported override de must not suppress DSH active ru')
  assert.equal(resolveEffectiveRadientLocale('zh', 'auto'), 'zh-CN')
  assert.equal(resolveEffectiveRadientLocale('zh', undefined), 'zh-CN')
  assert.equal(resolveEffectiveRadientLocale('de', 'auto'), 'en')
  assert.equal(resolveEffectiveRadientLocale('fr', 'zh'), 'zh-CN')
  assert.equal(resolveEffectiveRadientLocale('en', 'ar-EG'), 'ar')
  assert.equal(resolveEffectiveRadientLocale('ar', 'zh-TW'), 'ar', 'unsupported Traditional Chinese override falls back to DSH active')
})

test('radientTextDirection, radientIntlTag and radientBcp47Lang reflect script and numeral rules', () => {
  assert.equal(radientTextDirection('ar'), 'rtl')
  assert.equal(radientTextDirection('ar-EG'), 'rtl')
  assert.equal(radientTextDirection('ur'), 'rtl')
  assert.equal(radientTextDirection('ur-PK'), 'rtl')
  for (const code of ['en', 'fr', 'es', 'zh-CN', 'ru', 'vi', 'hi', 'ko', 'pt', 'uk']) {
    assert.equal(radientTextDirection(code), 'ltr', `dir for ${code}`)
  }
  assert.equal(radientIntlTag('ar'), 'ar-u-nu-latn')
  assert.equal(radientIntlTag('zh'), 'zh-CN')
  assert.equal(radientIntlTag('fr-CA'), 'fr')
  assert.equal(radientBcp47Lang('zh'), 'zh-CN')
  assert.equal(radientBcp47Lang('ar'), 'ar')
})

test('readStoredRadientLocaleOverride validates stored values and survives storage errors', () => {
  const storageOf = (val) => ({ getItem: (k) => (k === RADIENT_LOCALE_STORAGE_KEY ? val : null) })
  assert.equal(readStoredRadientLocaleOverride(storageOf('fr')), 'fr')
  assert.equal(readStoredRadientLocaleOverride(storageOf('zh')), 'zh-CN')
  assert.equal(readStoredRadientLocaleOverride(storageOf('auto')), 'auto')
  assert.equal(readStoredRadientLocaleOverride(storageOf('de')), 'auto')
  assert.equal(readStoredRadientLocaleOverride(storageOf('')), 'auto')
  assert.equal(readStoredRadientLocaleOverride(storageOf(null)), 'auto')
  assert.equal(readStoredRadientLocaleOverride(null), 'auto')
  assert.equal(readStoredRadientLocaleOverride({ getItem() { throw new Error('denied') } }), 'auto')
})

// ---------------------------------------------------------------------------
// 2. Interpolation, string lookup and CLDR plural runtime resolution
// ---------------------------------------------------------------------------

test('interpolateTemplate matches DSH {word} replacement semantics without ICU', () => {
  assert.equal(interpolateTemplate('Hello {name}, you have {n}', { name: 'Ada', n: 5 }), 'Hello Ada, you have 5')
  assert.equal(interpolateTemplate('{missing} stays', {}), '{missing} stays')
  assert.equal(interpolateTemplate('{org} / {org}', { org: 'ACME' }), 'ACME / ACME')
  assert.equal(interpolateTemplate('{x} and {x_2}', { x: 'a', x_2: 'b' }), 'a and b')
  assert.equal(interpolateTemplate('{n, number}', { n: 5 }), '{n, number}', 'non-word brace contents are not interpolated')
  assert.equal(interpolateTemplate('plain', null), 'plain')
  assert.equal(interpolateTemplate('{a}', Object.create({ a: 'proto' })), 'proto', 'matches DSH `name in params` semantics')
})

test('lookupRadientString falls back target -> en -> key with interpolation', () => {
  const dicts = {
    en: { greet: 'Hello {org}', onlyEn: 'English {org}', literal: 'Braces {keep}' },
    fr: { greet: 'Bonjour {org}' },
  }
  assert.equal(lookupRadientString(dicts, 'fr', 'greet', { org: 'Acme' }), 'Bonjour Acme')
  assert.equal(lookupRadientString(dicts, 'fr', 'onlyEn', { org: 'Acme' }), 'English Acme')
  assert.equal(lookupRadientString(dicts, 'fr', 'absent.key', {}), 'absent.key')
  assert.equal(lookupRadientString(dicts, 'fr', 'literal'), 'Braces {keep}')
  assert.equal(lookupRadientString(dicts, 'zh', 'greet', { org: 'X' }), 'Hello X', 'unknown zh target falls back to en')
  assert.equal(lookupRadientString(dicts, 'zh-CN', 'greet', { org: 'X' }), 'Hello X')
})

test('makeRadientTranslator attaches localeCode and delegates with params', () => {
  const dicts = { en: { k: 'Hi {name}' }, fr: { k: 'Salut {name}' } }
  const tFr = makeRadientTranslator(dicts, 'fr-CA')
  assert.equal(tFr.localeCode, 'fr')
  assert.equal(tFr('k', { name: 'Sam' }), 'Salut Sam')
  const tZh = makeRadientTranslator(dicts, 'zh')
  assert.equal(tZh.localeCode, 'zh-CN')
  assert.equal(tZh('missing'), 'missing')
})

test('pluralWithDicts resolves English, Russian and Arabic CLDR branches (never n === 1 only)', () => {
  const dicts = {
    en: { 'items.one': '{n} item (en.one)', 'items.other': '{n} items (en.other)' },
    ru: {
      'items.one': '{n} предмет (ru.one)',
      'items.few': '{n} предмета (ru.few)',
      'items.many': '{n} предметов (ru.many)',
      'items.other': '{n} предмета-other (ru.other)',
    },
    ar: {
      'items.zero': '{n} عناصر (ar.zero)',
      'items.one': '{n} عنصر واحد (ar.one)',
      'items.two': '{n} عنصران (ar.two)',
      'items.few': '{n} عناصر (ar.few)',
      'items.many': '{n} عنصراً (ar.many)',
      'items.other': '{n} عنصر (ar.other)',
    },
    ko: { 'items.other': '{n}개 항목 (ko.other)' },
  }
  const tFor = (code) => ({ localeCode: code })

  assert.equal(pluralWithDicts(dicts, tFor('en'), 'items', 1), '1 item (en.one)')
  assert.equal(pluralWithDicts(dicts, tFor('en'), 'items', 5), '5 items (en.other)')
  assert.equal(pluralWithDicts(dicts, function plainT() {}, 'items', 1), '1 item (en.one)', 't without localeCode defaults to en')

  // Russian: proves one/few/many/other selection rather than binary one/other.
  const ruExpected = new Map([
    [1, '1 предмет (ru.one)'],
    [2, '2 предмета (ru.few)'],
    [5, '5 предметов (ru.many)'],
    [11, '11 предметов (ru.many)'],
    [21, '21 предмет (ru.one)'],
  ])
  for (const [n, expected] of ruExpected) {
    assert.equal(pluralCategoryFor('ru', n), new Intl.PluralRules('ru').select(n))
    assert.equal(pluralWithDicts(dicts, tFor('ru'), 'items', n), expected, `ru n=${n}`)
  }

  // Arabic: proves all six branches including zero and dual two (old n===1 bug returned .other for both).
  const arExpected = new Map([
    [0, '0 عناصر (ar.zero)'],
    [1, '1 عنصر واحد (ar.one)'],
    [2, '2 عنصران (ar.two)'],
    [3, '3 عناصر (ar.few)'],
    [5, '5 عناصر (ar.few)'],
    [11, '11 عنصراً (ar.many)'],
    [100, '100 عنصر (ar.other)'],
  ])
  for (const [n, expected] of arExpected) {
    assert.equal(pluralWithDicts(dicts, tFor('ar'), 'items', n), expected, `ar n=${n}`)
  }

  // Korean: only .other exists in CLDR and in the dictionary.
  assert.equal(pluralWithDicts(dicts, tFor('ko'), 'items', 1), '1개 항목 (ko.other)')
  assert.equal(pluralWithDicts(dicts, tFor('ko'), 'items', 5), '5개 항목 (ko.other)')

  // Partial target fallback: missing target branch never leaks a raw dotted key.
  const partialAr = { en: dicts.en, ar: { 'items.zero': 'ZERO', 'items.one': 'ONE' } } // .few and .other absent
  const arFewFallback = lookupRadientPlural(partialAr, 'ar', 'items', 5)
  assert.equal(arFewFallback, '5 items (en.other)', 'missing ar few + other falls back to English .other for n=5')
  assert.notEqual(arFewFallback, 'items.few')
  const arOneFallback = lookupRadientPlural({ en: dicts.en, ar: {} }, 'ar', 'items', 1)
  assert.equal(arOneFallback, '1 item (en.one)', 'n=1 English fallback uses .one, never .one for n!=1')

  // Target has .other only: Russian few falls back to target .other before English.
  const ruPartial = { en: dicts.en, ru: { 'items.other': 'RU_OTHER {n}' } }
  assert.equal(lookupRadientPlural(ruPartial, 'ru', 'items', 2), 'RU_OTHER 2')
})

test('every target locale CLDR categories match Intl.PluralRules at runtime', () => {
  for (const code of RADIENT_TARGET_CODES) {
    const expected = categoriesFor(code)
    assert.deepEqual(Array.from(pluralCategoriesFor(code)), expected, `pluralCategoriesFor(${code})`)
    assert.ok(expected.includes('other'), `${code} CLDR categories always include other`)
    // Categories never present in a locale's CLDR set are not emitted by select().
    for (const n of [0, 1, 2, 3, 5, 11, 21, 100]) {
      assert.ok(expected.includes(new Intl.PluralRules(code).select(n)), `${code} select(${n}) in declared categories`)
    }
  }
})

test('ar-u-nu-latn number/date formatting uses Latin digits and Gregorian calendar', () => {
  const date = new Date(Date.UTC(2026, 2, 15, 12, 30, 0))
  const dateStr = new Intl.DateTimeFormat('ar-u-nu-latn', {
    timeZone: 'UTC', calendar: 'gregory', year: 'numeric', month: 'long', day: 'numeric',
  }).format(date)
  assert.match(dateStr, /2026/, `Gregorian year present in ${dateStr}`)
  assert.doesNotMatch(dateStr, /[\u0660-\u0669\u06F0-\u06F9]/, 'no Arabic-Indic digits in date')
  const moneyStr = new Intl.NumberFormat('ar-u-nu-latn', { style: 'currency', currency: 'USD' }).format(1234.5)
  assert.doesNotMatch(moneyStr, /[\u0660-\u0669\u06F0-\u06F9]/, `no Arabic-Indic digits in ${moneyStr}`)
  assert.match(moneyStr, /1.?234\.5|1.?234,5/, `amount digits present in ${moneyStr}`)
})

// ---------------------------------------------------------------------------
// 3. Canonical English files, generator --check and real repo i18n state
// ---------------------------------------------------------------------------

test('canonical en.json, en.context.json and i18n/meta/en.json stay in sync', () => {
  assert.equal(en.nav, 'Radient')
  assert.ok(Object.keys(en).length >= 598, 'original EN keys plus new language/error keys')
  const ctx = readJson('i18n/locales/en.context.json')
  assert.deepEqual(Object.keys(ctx).sort(), Object.keys(en).sort(), 'context key set equals en key set')
  for (const [key, entry] of Object.entries(ctx)) {
    assert.equal(typeof entry.role, 'string', `role string for ${key}`)
    assert.ok(entry.role.length > 0)
    if (entry.placeholders) assert.ok(Array.isArray(entry.placeholders))
  }
  for (const key of ['common.language', 'common.languageAuto', 'errors.rateLimited', 'errors.quotaExceeded', 'errors.serviceUnavailable']) {
    assert.ok(Object.hasOwn(en, key), `en has ${key}`)
  }

  const metaEnBytes = fs.readFileSync(path.join(repoRoot, 'i18n/meta/en.json'), 'utf8')
  const localeEnBytes = fs.readFileSync(path.join(repoRoot, 'locale/en.json'), 'utf8')
  assert.equal(localeEnBytes, metaEnBytes, 'locale/en.json byte-identical to i18n/meta/en.json')
})

test('i18n-build --check passes on repo and requireAll=false checker reports zero errors', () => {
  execFileSync(process.execPath, [path.join(repoRoot, 'scripts/i18n-build.mjs'), '--check'], { stdio: 'pipe' })
  assert.deepEqual(collectI18nErrors({ requireAll: false }), [])
})

test('every target locale file present on disk passes full per-locale validation now', () => {
  // When translators have not yet landed files this loop is a no-op; when they
  // land files it validates every one on plain `node --test` too.
  const presentCodes = RADIENT_TARGET_CODES.filter((code) => fs.existsSync(path.join(repoRoot, 'i18n/locales', `${code}.json`)))
  for (const code of presentCodes) {
    const dict = readJson(`i18n/locales/${code}.json`)
    assert.ok(dict && typeof dict === 'object')
    assert.equal(dict.nav, 'Radient')
  }
  // If present locales exist on disk and build is current, requireAll:false must pass with them too.
  assert.deepEqual(collectI18nErrors({ requireAll: false }), [])
})

test('metaLocaleTargets mapping is exact for en, zh-CN and other codes', () => {
  assert.deepEqual(metaLocaleTargets('en'), ['locale/en.json'])
  assert.deepEqual(metaLocaleTargets('zh-CN'), ['locale/zh.json', 'locale/zh-CN.json'])
  assert.deepEqual(metaLocaleTargets('fr'), ['locale/fr.json'])
  assert.deepEqual(metaLocaleTargets('ar'), ['locale/ar.json'])
})

test('i18n-build runBuild/check works on an isolated root and detects stale client.js blocks', (t) => {
  const dir = makeTempDir(t, 'dsh-i18n-build-')
  fs.mkdirSync(path.join(dir, 'i18n/locales'), { recursive: true })
  fs.mkdirSync(path.join(dir, 'i18n/meta'), { recursive: true })
  fs.copyFileSync(path.join(repoRoot, 'i18n/core.mjs'), path.join(dir, 'i18n/core.mjs'))
  fs.writeFileSync(path.join(dir, 'i18n/locales/en.json'), JSON.stringify({ nav: 'Radient', k: 'Value' }), 'utf8')
  fs.writeFileSync(path.join(dir, 'i18n/locales/fr.json'), JSON.stringify({ nav: 'Radient', k: 'Valeur' }), 'utf8')
  fs.writeFileSync(path.join(dir, 'i18n/meta/fr.json'), JSON.stringify({ meta: { title: 'Radient', description: 'Description française suffisamment longue' }, nav: 'Radient' }), 'utf8')
  const templateClient = "window.__ModuleLoader__.load({ id: 'x', factory(require) {\n  function plural(t, base, n) { return n }\n  const EN = {\n    k: 'Value'\n  }\n\n    // v1 ships placeholder\n} })\n"
  fs.writeFileSync(path.join(dir, 'client.js'), templateClient, 'utf8')

  // First --check before generation reports stale client.js and locale/fr.json.
  assert.throws(() => runBuild({ rootDir: dir, check: true }), (err) => {
    assert.ok(Array.isArray(err.staleFiles))
    assert.ok(err.staleFiles.includes('client.js'))
    assert.ok(err.staleFiles.includes('locale/fr.json'))
    return true
  })
  assert.equal(fs.readFileSync(path.join(dir, 'client.js'), 'utf8'), templateClient, '--check writes nothing')

  runBuild({ rootDir: dir, check: false })
  runBuild({ rootDir: dir, check: true }) // now clean
  const builtClient = fs.readFileSync(path.join(dir, 'client.js'), 'utf8')
  assert.ok(builtClient.includes('const RadientI18n = (function () {'))
  assert.ok(!/^\s*(?:import|export)\s/m.test(builtClient), 'generated client.js has no import/export lines')
  assert.ok(builtClient.includes('"k": "Valeur"'), 'present fr locale inlined')
  assert.equal(fs.readFileSync(path.join(dir, 'locale/fr.json'), 'utf8'), fs.readFileSync(path.join(dir, 'i18n/meta/fr.json'), 'utf8'))

  // Adding zh-CN meta writes both locale/zh.json and locale/zh-CN.json; removing meta leaves zh alone.
  fs.writeFileSync(path.join(dir, 'i18n/meta/zh-CN.json'), JSON.stringify({ meta: { title: 'Radient', description: '简体中文插件描述，长度超过二十个字符' }, nav: 'Radient' }), 'utf8')
  runBuild({ rootDir: dir, check: false })
  assert.equal(fs.readFileSync(path.join(dir, 'locale/zh.json'), 'utf8'), fs.readFileSync(path.join(dir, 'i18n/meta/zh-CN.json'), 'utf8'))
  assert.equal(fs.readFileSync(path.join(dir, 'locale/zh-CN.json'), 'utf8'), fs.readFileSync(path.join(dir, 'i18n/meta/zh-CN.json'), 'utf8'))
  fs.rmSync(path.join(dir, 'i18n/meta/zh-CN.json'))
  fs.writeFileSync(path.join(dir, 'locale/zh.json'), 'KEEP_EXISTING_ZH')
  runBuild({ rootDir: dir, check: true }) // zh absent meta => not in expected set, not flagged stale
  assert.equal(fs.readFileSync(path.join(dir, 'locale/zh.json'), 'utf8'), 'KEEP_EXISTING_ZH')
})

// ---------------------------------------------------------------------------
// 4. Checker counterfactual fixtures (temp dirs, skipBuildCheck: true)
// ---------------------------------------------------------------------------

const FIXTURE_EN = {
  nav: 'Radient',
  'common.language': 'Language',
  'tools.countLabel': 'Tools for {org}',
  'tools.code': 'MCP',
  'tools.ok': 'OK',
  'tools.brandPhrase': 'Radient Console',
  'hub.results.one': '1 item',
  'hub.results.other': '{n} items',
  'hub.orgItems.one': '1 item for {org}',
  'hub.orgItems.other': '{n} items for {org}',
}

const FIXTURE_EN_META = {
  meta: { title: 'Radient', description: 'English description of the Radient DSH plugin used for fixture tests.' },
  nav: 'Radient',
}

function fixtureContextFor(enObj) {
  const ctx = {}
  for (const [k, v] of Object.entries(enObj)) {
    const ph = Array.from(new Set(Array.from(v.matchAll(/\{(\w+)\}/g)).map((m) => m[1])))
    ctx[k] = ph.length ? { role: 'test role', placeholders: ph } : { role: 'test role' }
  }
  return ctx
}

function makeCheckerFixture(t, { withFr = true } = {}) {
  const dir = makeTempDir(t, 'dsh-i18n-check-')
  writeFixtureJson(dir, 'i18n/locales/en.json', FIXTURE_EN)
  writeFixtureJson(dir, 'i18n/locales/en.context.json', fixtureContextFor(FIXTURE_EN))
  writeFixtureJson(dir, 'i18n/meta/en.json', FIXTURE_EN_META)
  writeFixtureJson(dir, 'i18n/allowlist-identical.json', { schema: 1, entries: [] })
  if (withFr) writeFixtureJson(dir, 'i18n/locales/fr.json', validFrFixture())
  const run = (extra = {}) => collectI18nErrors({ rootDir: dir, requireAll: false, skipBuildCheck: true, ...extra })
  const writeLocale = (code, dict) => writeFixtureJson(dir, `i18n/locales/${code}.json`, dict)
  return { dir, run, writeLocale }
}

function validFrFixture() {
  return buildTargetDict(
    'fr',
    FIXTURE_EN,
    (key, value) => ({
      nav: 'Radient',
      'common.language': 'Langue',
      'tools.countLabel': 'Outils pour {org}',
      'tools.code': 'MCP',
      'tools.ok': 'OK',
      'tools.brandPhrase': 'Console Radient',
    })[key] || value,
    (base, cat) => `${base} [${cat}] {n}${base === 'hub.orgItems' ? ' pour {org}' : ''}`,
  )
}

function assertFailsWith(errors, pattern, label) {
  assert.ok(errors.length > 0, `expected failure for ${label}, got zero errors`)
  assert.ok(errors.some((e) => pattern.test(e)), `expected error matching ${pattern} for ${label}, got:\n${errors.join('\n')}`)
}

test('checker accepts valid fr baseline with requireAll=false (partial locale set allowed)', (t) => {
  const { run } = makeCheckerFixture(t)
  assert.deepEqual(run(), [])
})

test('checker enforces non-plural key parity (missing and extra keys)', (t) => {
  const missing = makeCheckerFixture(t)
  const frMissing = validFrFixture()
  delete frMissing['tools.countLabel']
  missing.writeLocale('fr', frMissing)
  assertFailsWith(missing.run(), /missing-key.*tools\.countLabel/, 'missing non-plural key')

  const extra = makeCheckerFixture(t)
  extra.writeLocale('fr', { ...validFrFixture(), 'tools.invented': 'Inventé' })
  assertFailsWith(extra.run(), /extra-key.*tools\.invented/, 'extra unknown key')
})

test('checker enforces exact runtime CLDR categories for ar, ru, ko, zh-CN and fr many', (t) => {
  // Arabic missing few fails; complete six-category Arabic passes.
  const arMissing = makeCheckerFixture(t, { withFr: false })
  const arAll = {}
  for (const cat of ['zero', 'one', 'two', 'few', 'many', 'other']) {
    arAll[`hub.results.${cat}`] = `${cat} {n} عنصر`
    arAll[`hub.orgItems.${cat}`] = `${cat} {n} عنصر لـ {org}`
  }
  Object.assign(arAll, {
    nav: 'Radient',
    'common.language': 'اللغة',
    'tools.countLabel': 'الأدوات لـ {org}',
    'tools.code': 'MCP',
    'tools.ok': 'حسناً',
    'tools.brandPhrase': 'وحدة تحكم Radient',
  })
  const arMissingFew = { ...arAll }
  delete arMissingFew['hub.results.few']
  arMissing.writeLocale('ar', arMissingFew)
  assertFailsWith(arMissing.run(), /missing-plural-category.*hub\.results\.few/, 'ar missing few')
  arMissing.writeLocale('ar', arAll)
  assert.deepEqual(arMissing.run(), [], 'complete 6-category ar passes')

  // Russian missing many fails; complete one/few/many/other passes.
  const ru = makeCheckerFixture(t, { withFr: false })
  const ruBase = {
    nav: 'Radient',
    'common.language': 'Язык',
    'tools.countLabel': 'Инструменты для {org}',
    'tools.code': 'MCP',
    'tools.ok': 'ОК',
    'tools.brandPhrase': 'Консоль Radient',
  }
  const ruFull = { ...ruBase }
  for (const base of ['hub.results', 'hub.orgItems']) {
    for (const cat of ['one', 'few', 'many', 'other']) ruFull[`${base}.${cat}`] = `${base} ${cat} {n}${base === 'hub.orgItems' ? ' {org}' : ''}`
  }
  const ruNoMany = { ...ruFull }
  delete ruNoMany['hub.results.many']
  ru.writeLocale('ru', ruNoMany)
  assertFailsWith(ru.run(), /missing-plural-category.*hub\.results\.many/, 'ru missing many')
  ru.writeLocale('ru', ruFull)
  assert.deepEqual(ru.run(), [], 'complete ru plural set passes')

  // Korean must NOT invent .one (CLDR ko has only other); zh-CN likewise rejects .few.
  const ko = makeCheckerFixture(t, { withFr: false })
  const koBase = {
    nav: 'Radient',
    'common.language': '언어',
    'tools.countLabel': '{org} 도구',
    'tools.code': 'MCP',
    'tools.ok': '확인',
    'tools.brandPhrase': 'Radient 콘솔',
    'hub.results.other': '{n}개 항목',
    'hub.orgItems.other': '{org}의 항목 {n}개',
  }
  ko.writeLocale('ko', koBase)
  assert.deepEqual(ko.run(), [], 'ko with only .other passes')
  ko.writeLocale('ko', { ...koBase, 'hub.results.one': '항목 하나' })
  assertFailsWith(ko.run(), /invalid-plural-category.*hub\.results\.one/, 'fake ko .one rejected')

  const zh = makeCheckerFixture(t, { withFr: false })
  const zhBase = {
    nav: 'Radient',
    'common.language': '语言',
    'tools.countLabel': '{org} 的工具',
    'tools.code': 'MCP',
    'tools.ok': '确定',
    'tools.brandPhrase': 'Radient 控制台',
    'hub.results.other': '{n} 个项目',
    'hub.orgItems.other': '{org} 的 {n} 个项目',
  }
  zh.writeLocale('zh-CN', zhBase)
  assert.deepEqual(zh.run(), [], 'zh-CN with only .other passes')
  zh.writeLocale('zh-CN', { ...zhBase, 'hub.results.few': '{n} 些项目' })
  assertFailsWith(zh.run(), /invalid-plural-category.*hub\.results\.few/, 'zh-CN .few rejected')

  // fr CLDR includes 'many' on this runtime — assert checker requires exactly what Intl reports.
  const frMany = makeCheckerFixture(t)
  const frNoMany = validFrFixture()
  if (categoriesFor('fr').includes('many')) {
    delete frNoMany['hub.results.many']
    frMany.writeLocale('fr', frNoMany)
    assertFailsWith(frMany.run(), /missing-plural-category.*hub\.results\.many/, 'fr many required by runtime CLDR')
  }
})

test('checker rejects ICU plural/select syntax and bidi controls and non-NFC strings', (t) => {
  const icu = makeCheckerFixture(t)
  icu.writeLocale('fr', { ...validFrFixture(), 'hub.results.other': '{n, plural, one {un élément} other {# éléments}}' })
  assertFailsWith(icu.run(), /icu-syntax/, 'ICU braces')

  const icuSelect = makeCheckerFixture(t)
  icuSelect.writeLocale('fr', { ...validFrFixture(), 'tools.countLabel': '{org, select, other {Outils}}' })
  assertFailsWith(icuSelect.run(), /icu-syntax/, 'ICU select')

  const bidi = makeCheckerFixture(t)
  bidi.writeLocale('fr', { ...validFrFixture(), 'tools.countLabel': 'Outils \u2066pour\u2069 {org}' })
  assertFailsWith(bidi.run(), /bidi-control/, 'bidi isolate chars')

  const rlo = makeCheckerFixture(t)
  rlo.writeLocale('fr', { ...validFrFixture(), 'tools.countLabel': 'Outils \u202Epour {org}' })
  assertFailsWith(rlo.run(), /bidi-control/, 'RLO override char')

  const nfc = makeCheckerFixture(t)
  nfc.writeLocale('fr', { ...validFrFixture(), 'common.language': 'Langue de\u0301test' })
  assertFailsWith(nfc.run(), /non-nfc/, 'decomposed accent non-NFC')
  const nfcOk = makeCheckerFixture(t)
  nfcOk.writeLocale('fr', { ...validFrFixture(), 'common.language': 'Langue détest' })
  assert.deepEqual(nfcOk.run(), [], 'NFC form passes')

  const empty = makeCheckerFixture(t)
  empty.writeLocale('fr', { ...validFrFixture(), 'common.language': '   ' })
  assertFailsWith(empty.run(), /empty-value/, 'whitespace-only value rejected')
})

test('checker placeholder parity: exact non-plural, {n} omission only on plural zero/one/two', (t) => {
  const missingOrg = makeCheckerFixture(t)
  missingOrg.writeLocale('fr', { ...validFrFixture(), 'tools.countLabel': 'Outils' })
  assertFailsWith(missingOrg.run(), /placeholder-mismatch.*tools\.countLabel/, 'missing {org} on non-plural')

  const inventedPh = makeCheckerFixture(t)
  inventedPh.writeLocale('fr', { ...validFrFixture(), 'tools.countLabel': 'Outils {org} {extra}' })
  assertFailsWith(inventedPh.run(), /placeholder-mismatch/, 'invented placeholder')

  // Russian few/many/other MUST include {n}.
  const ruFewNoN = makeCheckerFixture(t, { withFr: false })
  const ruDict = {
    nav: 'Radient',
    'common.language': 'Язык',
    'tools.countLabel': 'Инструменты {org}',
    'tools.code': 'MCP',
    'tools.ok': 'ОК',
    'tools.brandPhrase': 'Консоль Radient',
  }
  for (const base of ['hub.results', 'hub.orgItems']) {
    for (const cat of ['one', 'few', 'many', 'other']) {
      ruDict[`${base}.${cat}`] = `${base}-${cat}-{n}${base === 'hub.orgItems' ? '-{org}' : ''}`
    }
  }
  const ruOmitFew = { ...ruDict, 'hub.results.few': 'несколько предметов' }
  ruFewNoN.writeLocale('ru', ruOmitFew)
  assertFailsWith(ruFewNoN.run(), /placeholder-mismatch.*hub\.results\.few/, '{n} required on ru few')

  // Arabic zero/one/two may omit {n} naturally, but never omit {org}.
  const ar = makeCheckerFixture(t, { withFr: false })
  const arBase = {
    nav: 'Radient',
    'common.language': 'اللغة',
    'tools.countLabel': 'أدوات {org}',
    'tools.code': 'MCP',
    'tools.ok': 'حسناً',
    'tools.brandPhrase': 'وحدة تحكم Radient',
  }
  const arNatural = { ...arBase }
  const arPhrases = {
    'hub.results': { zero: 'لا عناصر', one: 'عنصر واحد', two: 'عنصران', few: '{n} عناصر', many: '{n} عنصراً', other: '{n} عنصر' },
    'hub.orgItems': { zero: 'لا عناصر لـ {org}', one: 'عنصر واحد لـ {org}', two: 'عنصران لـ {org}', few: '{n} عناصر لـ {org}', many: '{n} عنصراً لـ {org}', other: '{n} عنصر لـ {org}' },
  }
  for (const [base, branches] of Object.entries(arPhrases)) {
    for (const [cat, text] of Object.entries(branches)) arNatural[`${base}.${cat}`] = text
  }
  ar.writeLocale('ar', arNatural)
  assert.deepEqual(ar.run(), [], 'natural Arabic omitting {n} on zero/one/two passes')

  ar.writeLocale('ar', { ...arNatural, 'hub.orgItems.one': 'عنصر واحد' })
  assertFailsWith(ar.run(), /placeholder-mismatch.*hub\.orgItems\.one/, '{org} still required on ar one')

  // .one on ar also must not omit {org}, and {n} omitted on other fails.
  ar.writeLocale('ar', { ...arNatural, 'hub.results.other': 'عناصر' })
  assertFailsWith(ar.run(), /placeholder-mismatch.*hub\.results\.other/, '{n} required on other')
})

test('checker enforces Urdu orthography (ک U+06A9 and ی U+06CC, never ك U+0643 or ي U+064A)', (t) => {
  const urClean = {
    nav: 'Radient',
    'common.language': 'زبان',
    'tools.countLabel': '{org} کے ٹولز', // uses proper ک U+06A9
    'tools.code': 'MCP',
    'tools.ok': 'ٹھیک ہے',
    'tools.brandPhrase': 'Radient کنسول',
  }
  const makeUr = (dict) => ({
    ...dict,
    'hub.results.one': '{n} شے',
    'hub.results.other': '{n} اشیاء',
    'hub.orgItems.one': '{org} کی {n} شے',
    'hub.orgItems.other': '{org} کے {n} اشیاء',
  })

  const good = makeCheckerFixture(t, { withFr: false })
  good.writeLocale('ur', makeUr(urClean))
  assert.deepEqual(good.run(), [], 'Urdu with ک (U+06A9) and proper ی passes')

  const arabicKaf = makeCheckerFixture(t, { withFr: false })
  arabicKaf.writeLocale('ur', makeUr({ ...urClean, 'tools.countLabel': '{org} کے ٹولز'.replace(/ک/g, 'ك') }))
  assertFailsWith(arabicKaf.run(), /ur-arabic-orthography/, 'Arabic ك U+0643 rejected in ur')

  const arabicYeh = makeCheckerFixture(t, { withFr: false })
  arabicYeh.writeLocale('ur', makeUr({ ...urClean, 'tools.ok': 'ٹھیک ہے'.replace(/ی/g, 'ي') }))
  assertFailsWith(arabicYeh.run(), /ur-arabic-orthography/, 'Arabic ي U+064A rejected in ur')

  // Confirm our own fixture used U+06CC (ی) and replacing with U+064A triggers rejection.
  const farsiYeh = makeUr({ ...urClean, 'tools.countLabel': '{org} کی زبان' })
  assert.ok(farsiYeh['tools.countLabel'].includes('ی'), 'fixture contains U+06CC')
  arabicYeh.writeLocale('ur', { ...makeUr(urClean), 'tools.countLabel': farsiYeh['tools.countLabel'].replace('ی', 'ي') })
  assertFailsWith(arabicYeh.run(), /ur-arabic-orthography/, 'U+06CC replaced by U+064A rejected')
})

test('checker untranslated-identical guard, single-token exemptions and allowlist reasons', (t) => {
  const identical = makeCheckerFixture(t)
  identical.writeLocale('fr', { ...validFrFixture(), 'tools.countLabel': 'Tools for {org}' })
  assertFailsWith(identical.run(), /untranslated-identical.*tools\.countLabel/, 'English sentence identical to en fails')

  const brands = makeCheckerFixture(t)
  brands.writeLocale('fr', validFrFixture()) // already has Radient, MCP, OK identical
  assert.deepEqual(brands.run(), [], 'Radient, MCP, OK allowed unchanged')

  const phrase = makeCheckerFixture(t)
  phrase.writeLocale('fr', { ...validFrFixture(), 'tools.brandPhrase': 'Radient Console' })
  assertFailsWith(phrase.run(), /untranslated-identical.*tools\.brandPhrase/, 'multi-word phrase identical fails without allowlist')
  writeFixtureJson(phrase.dir, 'i18n/allowlist-identical.json', {
    schema: 1,
    entries: [{ key: 'tools.brandPhrase', locale: 'fr', reason: 'Product surface name kept in English per brand guide' }],
  })
  assert.deepEqual(phrase.run(), [], 'allowlist entry with reason permits identical phrase')

  // Missing reason on an allowlist entry is itself a checker error.
  writeFixtureJson(phrase.dir, 'i18n/allowlist-identical.json', {
    schema: 1,
    entries: [{ key: 'tools.brandPhrase', locale: 'fr', reason: '   ' }],
  })
  assertFailsWith(phrase.run(), /allowlist.*reason/, 'allowlist entry missing reason fails')
  assertFailsWith(phrase.run(), /untranslated-identical/, 'unreasoned entry does not exempt key')

  // Ordinary capitalized English verbs (Cancel, Reload) are NOT technical tokens.
  const verbEn = { ...FIXTURE_EN, 'common.cancel': 'Cancel' }
  const verbDir = makeTempDir(t, 'dsh-i18n-verb-')
  writeFixtureJson(verbDir, 'i18n/locales/en.json', verbEn)
  writeFixtureJson(verbDir, 'i18n/locales/en.context.json', fixtureContextFor(verbEn))
  writeFixtureJson(verbDir, 'i18n/meta/en.json', FIXTURE_EN_META)
  writeFixtureJson(verbDir, 'i18n/allowlist-identical.json', { schema: 1, entries: [] })
  writeFixtureJson(verbDir, 'i18n/locales/fr.json', { ...validFrFixture(), 'common.cancel': 'Cancel' })
  const verbErrors = collectI18nErrors({ rootDir: verbDir, requireAll: false, skipBuildCheck: true })
  assertFailsWith(verbErrors, /untranslated-identical.*common\.cancel/, 'untranslated Cancel is rejected despite single-token regex')
})

test('checker enforces en.context.json key parity and non-empty role', (t) => {
  const missingKey = makeCheckerFixture(t)
  const ctx1 = fixtureContextFor(FIXTURE_EN)
  delete ctx1['nav']
  writeFixtureJson(missingKey.dir, 'i18n/locales/en.context.json', ctx1)
  assertFailsWith(missingKey.run(), /context-missing.*nav/, 'context missing key')

  const extraKey = makeCheckerFixture(t)
  writeFixtureJson(extraKey.dir, 'i18n/locales/en.context.json', { ...fixtureContextFor(FIXTURE_EN), 'extra.key': { role: 'x' } })
  assertFailsWith(extraKey.run(), /context-extra.*extra\.key/, 'context extra key')

  const emptyRole = makeCheckerFixture(t)
  const ctx3 = fixtureContextFor(FIXTURE_EN)
  ctx3['nav'] = { role: '' }
  writeFixtureJson(emptyRole.dir, 'i18n/locales/en.context.json', ctx3)
  assertFailsWith(emptyRole.run(), /context-role/, 'context empty role')

  const enNav = makeCheckerFixture(t)
  writeFixtureJson(enNav.dir, 'i18n/locales/en.json', { ...FIXTURE_EN, nav: 'Other' })
  assertFailsWith(enNav.run(), /en-nav/, 'en nav must be Radient')

  const stalePh = makeCheckerFixture(t)
  writeFixtureJson(stalePh.dir, 'i18n/locales/en.context.json', {
    ...fixtureContextFor(FIXTURE_EN),
    'tools.countLabel': { role: 'test role', placeholders: ['wrong'] },
  })
  assertFailsWith(stalePh.run(), /context-placeholders-mismatch.*tools\.countLabel/, 'context placeholders must match en placeholders')
})

test('checker meta validation and requireAll=true gating of locales, metas and generated files', (t) => {
  const meta = makeCheckerFixture(t)
  const writeMeta = (m) => writeFixtureJson(meta.dir, 'i18n/meta/fr.json', m)

  writeMeta({ meta: { title: 'NotRadient', description: 'Description française suffisamment longue' }, nav: 'Radient' })
  assertFailsWith(meta.run(), /meta-title/, 'meta title wrong')

  writeMeta({ meta: { title: 'Radient', description: 'trop court' }, nav: 'Radient' })
  assertFailsWith(meta.run(), /meta-description/, 'meta description too short')

  writeMeta({ meta: { title: 'Radient', description: FIXTURE_EN_META.meta.description }, nav: 'Radient' })
  assertFailsWith(meta.run(), /meta-untranslated/, 'meta description identical to English fails')

  writeMeta({ meta: { title: 'Radient', description: 'Description française suffisamment longue' } })
  assertFailsWith(meta.run(), /meta-nav/, 'meta missing nav fails')

  const validMeta = { meta: { title: 'Radient', description: 'Description française suffisamment longue pour le plugin Radient.' }, nav: 'Radient' }
  writeMeta(validMeta)
  assert.deepEqual(meta.run(), [], 'valid translated meta passes')

  // requireAll: true fails on partial fixture (missing 9 locales + 10 metas + generated locale files).
  const reqAllErrors = meta.run({ requireAll: true })
  assertFailsWith(reqAllErrors, /missing-file: i18n\/locales\/es\.json/, 'requireAll missing es.json')
  assertFailsWith(reqAllErrors, /missing-file: i18n\/meta\/ar\.json/, 'requireAll missing meta ar.json')
  assertFailsWith(reqAllErrors, /missing-generated-locale/, 'requireAll missing generated locale files')

  // With generated fr locale written on disk matching meta, fr generated-locale error disappears.
  fs.mkdirSync(path.join(meta.dir, 'locale'), { recursive: true })
  fs.copyFileSync(path.join(meta.dir, 'i18n/meta/fr.json'), path.join(meta.dir, 'locale/fr.json'))
  assert.ok(!meta.run({ requireAll: true }).some((e) => e.includes('missing-generated-locale') && e.includes('locale/fr.json')))
})

test('checker collects build-freshness failures into error list without throwing', (t) => {
  const { dir, run } = makeCheckerFixture(t)
  // No scripts/i18n-build.mjs in this temp fixture and skipBuildCheck defaults false -> captured error.
  const errors = collectI18nErrors({ rootDir: dir, requireAll: false })
  assertFailsWith(errors, /i18n-build-stale/, 'missing build script captured as i18n-build-stale error')
  assert.deepEqual(run(), [], 'same fixture with skipBuildCheck:true has no errors')
})

test('checker rejects non-plural hub.kind.*.one keys that are ordinary labels (not plural bases)', (t) => {
  // Regression guard on real EN shape: hub.kind.agent.one has no .other sibling in en.json.
  assert.ok(Object.hasOwn(en, 'hub.kind.agent.one'))
  assert.ok(!Object.hasOwn(en, 'hub.kind.agent.other'))
  // So fr missing hub.kind.agent.one must be reported as missing-key (non-plural parity).
  const realEn = readJson('i18n/locales/en.json')
  const dir = makeTempDir(t, 'dsh-i18n-hubkind-')
  writeFixtureJson(dir, 'i18n/locales/en.json', realEn)
  writeFixtureJson(dir, 'i18n/locales/en.context.json', fixtureContextFor(realEn))
  writeFixtureJson(dir, 'i18n/meta/en.json', FIXTURE_EN_META)
  writeFixtureJson(dir, 'i18n/allowlist-identical.json', { schema: 1, entries: [] })
  // Build a synthetic fr dict with generic strings + {org}/placeholders preserved.
  const phOf = (s) => Array.from(new Set(Array.from(s.matchAll(/\{(\w+)\}/g)).map((m) => m[1])))
  const fr = buildTargetDict('fr', realEn,
    (key, value) => (value === 'Radient' || value === 'MCP' || value === 'OK' ? value : `FR[${key}] ${phOf(value).map((p) => `{${p}}`).join(' ')}`),
    (base, cat) => `FR_${base}_${cat}_{n}`)
  // Fix keys where en .other has extra placeholders beyond {n} (none today besides {n}, but keep general):
  for (const b of enPluralBasesOf(realEn)) {
    for (const cat of Object.keys(fr).filter((k) => k.startsWith(b + '.'))) {
      fr[cat] = `FR_${b}_${cat.split('.').pop()}_${phOf(realEn[b + '.other']).map((p) => `{${p}}`).join(' ')}`
    }
  }
  const check = () => collectI18nErrors({ rootDir: dir, requireAll: false, skipBuildCheck: true })
  writeFixtureJson(dir, 'i18n/locales/fr.json', fr)
  assert.deepEqual(check(), [], 'complete synthetic fr for real en.json passes every checker rule')

  delete fr['hub.kind.agent.one']
  writeFixtureJson(dir, 'i18n/locales/fr.json', fr)
  assertFailsWith(check(), /missing-key.*hub\.kind\.agent\.one/, 'hub.kind.agent.one treated as non-plural required key')
})

// ---------------------------------------------------------------------------
// 5. client.js classic-script vm execution, registration, state and RTL/lang wiring
// ---------------------------------------------------------------------------

function loadClientVm({ localStorageMock, getActiveTag = () => 'en', onSubscribe, clientPath } = {}) {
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
  if (localStorageMock) sandbox.localStorage = localStorageMock
  vm.createContext(sandbox)
  const resolvedClientPath = clientPath || path.join(repoRoot, 'client.js')
  vm.runInContext(fs.readFileSync(resolvedClientPath, 'utf8'), sandbox, { filename: resolvedClientPath })
  assert.ok(definition, 'window.__ModuleLoader__.load called')
  return { definition, sandbox }
}

function createReactHookHarness() {
  let slots = []
  let cursor = 0
  let active = null

  function depsChanged(prev, next) {
    if (!prev || !next) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true
    return false
  }

  const React = {
    Fragment: Symbol('react.fragment'),
    createElement(type, props, ...children) {
      return { type, props: Object.assign({}, props || {}, { children }) }
    },
    useState(init) {
      const i = cursor++
      if (!slots[i]) slots[i] = { kind: 'state', value: typeof init === 'function' ? init() : init }
      const setState = (next) => {
        slots[i].value = typeof next === 'function' ? next(slots[i].value) : next
      }
      return [slots[i].value, setState]
    },
    useRef(init) {
      const i = cursor++
      if (!slots[i]) slots[i] = { kind: 'ref', value: { current: init } }
      return slots[i].value
    },
    useEffect(effect, deps) {
      const i = cursor++
      const prev = slots[i]
      if (!prev || prev.kind !== 'effect' || depsChanged(prev.deps, deps)) {
        slots[i] = { kind: 'effect', deps, effect, cleanup: prev && prev.cleanup, pending: true }
      }
    },
    useMemo(fn, deps) {
      const i = cursor++
      const prev = slots[i]
      if (!prev || prev.kind !== 'memo' || depsChanged(prev.deps, deps)) {
        slots[i] = { kind: 'memo', deps, value: fn() }
      }
      return slots[i].value
    },
    useCallback(fn, deps) {
      return React.useMemo(() => fn, deps)
    },
    useId() {
      const i = cursor++
      if (!slots[i]) slots[i] = { kind: 'id', value: `hook-id-${i}` }
      return slots[i].value
    },
  }

  // Methods delegate through `active` at call time so destructured hooks in
  // client.js always bind to whichever component instance is rendering.
  const delegatingReact = {
    Fragment: React.Fragment,
    createElement: (...args) => active.React.createElement(...args),
    useState: (...args) => active.React.useState(...args),
    useRef: (...args) => active.React.useRef(...args),
    useEffect: (...args) => active.React.useEffect(...args),
    useMemo: (...args) => active.React.useMemo(...args),
    useCallback: (...args) => active.React.useCallback(...args),
    useId: (...args) => active.React.useId(...args),
  }

  const api = {
    React: delegatingReact,
    render(fn, props) {
      active = api
      cursor = 0
      try {
        return fn(props)
      } finally {
        active = null
      }
    },
    seedState(index, value) {
      slots[index] = { kind: 'state', value }
    },
    flushEffects() {
      for (const slot of slots) {
        if (slot && slot.kind === 'effect' && slot.pending) {
          slot.pending = false
          if (typeof slot.cleanup === 'function') slot.cleanup()
          const dispose = slot.effect()
          slot.cleanup = typeof dispose === 'function' ? dispose : null
        }
      }
    },
    unmount() {
      for (const slot of slots) {
        if (slot && slot.kind === 'effect' && typeof slot.cleanup === 'function') {
          slot.cleanup()
          slot.cleanup = null
          slot.pending = false
        }
      }
    },
  }
  return api
}

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null },
    setItem(k, v) { map.set(k, String(v)) },
    removeItem(k) { map.delete(k) },
  }
}

function setupAppliedClient(options = {}) {
  const { definition } = loadClientVm(options)
  let activeRuntime = null
  const baseReact = createReactHookHarness()
  const React = Object.assign({}, baseReact.React, {
    useState: (...a) => activeRuntime.useState(...a),
    useEffect: (...a) => activeRuntime.useEffect(...a),
    useRef: (...a) => activeRuntime.useRef(...a),
    useMemo: (...a) => activeRuntime.useMemo(...a),
    useCallback: (...a) => activeRuntime.useCallback(...a),
    useId: (...a) => activeRuntime.useId(...a),
    createElement: (...a) => activeRuntime.createElement(...a),
  })
  const plugin = definition.factory((name) => {
    assert.equal(name, 'react')
    return React
  })

  const registrations = []
  let dictionary = null
  let effects = 0
  let subscribedListener = null
  let unsubscribeCount = 0
  const ctx = {
    effect(cb) { effects += 1; return cb() },
    locale: {
      bind() { return (key) => key },
      register(ns, dicts) { dictionary = { ns, dicts }; return () => {} },
      getSnapshot() { return { active: options.getActiveTag ? options.getActiveTag() : 'en' } },
      subscribe(fn) {
        subscribedListener = fn
        return () => { unsubscribeCount += 1; subscribedListener = null }
      },
    },
    slots: {
      inject(_name, factory) { return factory() },
      register(opts, component) { registrations.push({ options: opts, component }); return () => {} },
    },
  }
  plugin.apply(ctx)
  const section = registrations.find((r) => r.options.name === 'settings.section')
  assert.ok(section)

  // Wrap each fresh runtime in an active-proxy shape understood by hooks above.
  const makeRuntime = () => {
    const harness = createReactHookHarness()
    const wrapper = {
      useState: (...a) => harness.useStateVia(() => null, ...a),
    }
    return { harness, wrapper }
  }

  // Simpler: hook state/dispatch helpers bound to a specific runtime instance.
  function instanceRuntime() {
    const slots = []
    let cursor = 0
    let pendingEffects = []
    const depsChanged = (prev, next) => {
      if (!prev || !next || prev.length !== next.length) return true
      for (let i = 0; i < prev.length; i += 1) if (!Object.is(prev[i], next[i])) return true
      return false
    }
    const instanceHooks = {
      useState(init) {
        const i = cursor++
        if (!slots[i]) slots[i] = { kind: 'state', value: typeof init === 'function' ? init() : init }
        return [slots[i].value, (next) => { slots[i].value = typeof next === 'function' ? next(slots[i].value) : next }]
      },
      useRef(init) {
        const i = cursor++
        if (!slots[i]) slots[i] = { kind: 'ref', value: { current: init } }
        return slots[i].value
      },
      useEffect(effect, deps) {
        const i = cursor++
        const prev = slots[i]
        if (!prev || prev.kind !== 'effect' || depsChanged(prev.deps, deps)) {
          slots[i] = { kind: 'effect', deps, effect, cleanup: prev && prev.cleanup, pending: true }
          pendingEffects.push(slots[i])
        }
      },
      useMemo(fn, deps) {
        const i = cursor++
        const prev = slots[i]
        if (!prev || prev.kind !== 'memo' || depsChanged(prev.deps, deps)) {
          slots[i] = { kind: 'memo', deps, value: fn() }
        }
        return slots[i].value
      },
      useCallback(fn, deps) { return instanceHooks.useMemo(() => fn, deps) },
      useId() {
        const i = cursor++
        if (!slots[i]) slots[i] = { kind: 'id', value: `id-${i}` }
        return slots[i].value
      },
      createElement(type, props, ...children) {
        return { type, props: Object.assign({}, props || {}, { children }) }
      },
    }
    return {
      hooks: instanceHooks,
      seedState(i, value) { slots[i] = { kind: 'state', value } },
      flushEffects() {
        for (const slot of pendingEffects) {
          if (!slot.pending) continue
          slot.pending = false
          if (typeof slot.cleanup === 'function') slot.cleanup()
          const dispose = slot.effect()
          slot.cleanup = typeof dispose === 'function' ? dispose : null
        }
        pendingEffects = []
      },
      unmount() {
        for (const slot of slots) {
          if (slot && slot.kind === 'effect' && typeof slot.cleanup === 'function') {
            slot.cleanup()
            slot.cleanup = null
            slot.pending = false
          }
        }
      },
      run(fn, props) {
        activeRuntime = instanceHooks
        cursor = 0
        pendingEffects = []
        try { return fn(props) } finally { activeRuntime = null }
      },
    }
  }

  return {
    plugin, dictionary, effects, registrations, section,
    instanceRuntime,
    getSubscribedListener: () => subscribedListener,
    getUnsubscribeCount: () => unsubscribeCount,
  }
}

function walkElements(node, visit) {
  if (node === null || node === undefined || typeof node === 'boolean') return
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visit)
    return
  }
  if (typeof node === 'object' && 'type' in node) {
    visit(node)
    if (node.props && 'children' in node.props) walkElements(node.props.children, visit)
  }
}

function collectAllStrings(node, out = []) {
  if (typeof node === 'string') { out.push(node); return out }
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectAllStrings(item, out)
    return out
  }
  if (node.props && 'children' in node.props) collectAllStrings(node.props.children, out)
  return out
}

test('client.js registers radient en and zh dictionaries and renders localized t + options.label in vm', () => {
  const app = setupAppliedClient()
  assert.equal(app.effects, 1)
  assert.ok(app.dictionary && app.dictionary.ns === 'radient')
  assert.equal(app.dictionary.dicts.en.nav, 'Radient')
  assert.equal(typeof app.dictionary.dicts.zh, 'object')
  assert.ok(app.dictionary.dicts.zh)
  assert.equal(app.section.options.label(), 'nav', 'label uses DSH bind stub returning key')

  // Render RadientSection under DSH active 'zh' with no localStorage -> effective zh-CN.
  let activeTag = 'zh'
  const appZh = setupAppliedClient({ getActiveTag: () => activeTag })
  const rt = appZh.instanceRuntime()
  const sectionEl = rt.run(appZh.section.component, { t: (key) => key })
  const props = sectionEl.props
  assert.equal(props.t.localeCode, 'zh-CN')
  assert.equal(typeof props.t('nav'), 'string')
  assert.ok(props.t('nav').length > 0)
  assert.equal(props.getLocale(), 'zh-CN')
  assert.equal(props.radientLang, 'zh-CN')
  assert.equal(props.radientDir, 'ltr')
  assert.equal(props.localeChoice, 'auto')

  // DSH locale subscription updates dshActive state when no override is set, and unmount disposes subscription.
  rt.flushEffects()
  assert.equal(typeof appZh.getSubscribedListener(), 'function')
  activeTag = 'ru'
  appZh.getSubscribedListener()()
  const sectionElAfter = rt.run(appZh.section.component, { t: (key) => key })
  assert.equal(sectionElAfter.props.t.localeCode, 'ru', 'DSH language change re-renders section with new effective code')
  assert.equal(sectionElAfter.props.getLocale(), 'ru')
  rt.unmount()
  assert.equal(appZh.getUnsubscribeCount(), 1, 'effect cleanup unsubscribes from DSH locale changes')
})

test('client.js override persistence and RadientSettings lang/dir/select render in vm (RTL Arabic)', () => {
  const arDict = readJson('i18n/locales/ar.json')
  const urDict = readJson('i18n/locales/ur.json')
  const locVal = (d, k) => (typeof d[k] === 'string' ? d[k] : en[k])
  const storage = makeMemoryStorage({ [RADIENT_LOCALE_STORAGE_KEY]: 'ar' })
  let activeTag = 'fr'
  const app = setupAppliedClient({ localStorageMock: storage, getActiveTag: () => activeTag })

  const sectionRt = app.instanceRuntime()
  let sectionEl = sectionRt.run(app.section.component, { t: (key) => key })
  let props = sectionEl.props
  assert.equal(props.t.localeCode, 'ar', 'stored override ar beats DSH active fr')
  assert.equal(props.getLocale(), 'ar-u-nu-latn')
  assert.equal(props.radientDir, 'rtl')
  assert.equal(props.radientLang, 'ar')
  assert.equal(props.localeChoice, 'ar')

  // Render RadientSettings with overridden snap error to exercise client.js errorText too.
  const settingsRt = app.instanceRuntime()
  settingsRt.seedState(0, { loading: false, state: null, error: { code: 'rate_limited', serverMessage: 'English rate limit server message' } })
  const rootTree = settingsRt.run(sectionEl.type, props)
  assert.equal(rootTree.type, 'div')
  assert.equal(rootTree.props.dir, 'rtl')
  assert.equal(rootTree.props.lang, 'ar')

  const strings = collectAllStrings(rootTree)
  assert.ok(strings.includes(arDict['errors.rateLimited']), `errorText maps rate_limited to localized ar errors.rateLimited, got strings sample: ${strings.slice(0, 20).join(' | ')}`)
  assert.ok(!strings.includes(en['errors.rateLimited']), 'ar locale renders Arabic errors.rateLimited rather than en fallback')
  assert.ok(!strings.includes('English rate limit server message'), 'known error code uses localized copy before serverMessage')

  // Language selector <select> has auto + all 12 endonyms, accessible aria-label, and persists changes.
  const selects = []
  walkElements(rootTree, (node) => { if (node.type === 'select') selects.push(node) })
  assert.equal(selects.length, 1, 'language <select> rendered in header')
  const selectEl = selects[0]
  assert.equal(selectEl.props['aria-label'], locVal(arDict, 'common.language'))
  assert.equal(selectEl.props.value, 'ar')
  const options = []
  walkElements(selectEl.props.children, (node) => { if (node.type === 'option') options.push(node) })
  assert.equal(options.length, 13, 'auto + 12 locale options')
  assert.deepEqual(options.map((o) => o.props.value), ['auto', ...RADIENT_LOCALE_CODES])
  assert.equal(options[0].props.children[0], locVal(arDict, 'common.languageAuto'))
  const arOption = options.find((o) => o.props.value === 'ar')
  assert.equal(arOption.props.children[0], 'العربية')
  assert.equal(arOption.props.dir, 'rtl')

  // Choose Urdu -> stored in localStorage and effectiveCode switches to ur (rtl).
  selectEl.props.onChange({ target: { value: 'ur' } })
  assert.equal(storage.getItem(RADIENT_LOCALE_STORAGE_KEY), 'ur')
  sectionEl = sectionRt.run(app.section.component, { t: (key) => key })
  assert.equal(sectionEl.props.t.localeCode, 'ur')
  assert.equal(sectionEl.props.radientDir, 'rtl')

  // Switch back to auto -> removes localStorage key and follows DSH active ('fr').
  sectionEl.props.onLocaleChoiceChange('auto')
  assert.equal(storage.getItem(RADIENT_LOCALE_STORAGE_KEY), null)
  sectionEl = sectionRt.run(app.section.component, { t: (key) => key })
  assert.equal(sectionEl.props.localeChoice, 'auto')
  assert.equal(sectionEl.props.t.localeCode, 'fr')
  assert.equal(sectionEl.props.radientDir, 'ltr')
  assert.equal(sectionEl.props.getLocale(), 'fr')

  // Unsupported override 'de' normalizes to auto and never overrides DSH active.
  sectionEl.props.onLocaleChoiceChange('de')
  assert.equal(storage.getItem(RADIENT_LOCALE_STORAGE_KEY), null)
  sectionEl = sectionRt.run(app.section.component, { t: (key) => key })
  assert.equal(sectionEl.props.t.localeCode, 'fr')

  // Unknown error code still uses serverMessage when provided (verified via fresh settings render).
  const settingsRt2 = app.instanceRuntime()
  settingsRt2.seedState(0, { loading: false, state: null, error: { code: 'unknown_vendor_thing', serverMessage: 'Vendor said no' } })
  const tree2 = settingsRt2.run(sectionEl.type, sectionEl.props)
  assert.ok(collectAllStrings(tree2).includes('Vendor said no'), 'unknown codes fall back to serverMessage')
})
test('client.js evaluates cleanly in vm when localStorage is undefined (guarded access)', () => {
  // client-static.test.mjs sandbox has no localStorage and no document; verify
  // rendering RadientSection still works without throwing ReferenceError.
  const app = setupAppliedClient({ localStorageMock: undefined, getActiveTag: () => 'es' })
  const rt = app.instanceRuntime()
  const el = rt.run(app.section.component, { t: (key) => key })
  assert.equal(el.props.t.localeCode, 'es')
  el.props.onLocaleChoiceChange('es') // storage absent -> state still updates without throwing
  const el2 = rt.run(app.section.component, { t: (key) => key })
  assert.equal(el2.props.t.localeCode, 'es')
  el2.props.onLocaleChoiceChange('auto')
  const el3 = rt.run(app.section.component, { t: (key) => key })
  assert.equal(el3.props.t.localeCode, 'es')
})

test('simulated complete 11-locale delivery passes requireAll=true, check.mjs, client-static and localized runtime rendering', (t) => {
  const tmp = makeTempDir(t, 'dsh-i18n-full-delivery-')
  for (const file of ['client.js', 'package.json', 'index.js', 'icon.svg', 'cordis.patch.yml', 'README.md', 'LICENSE']) {
    fs.copyFileSync(path.join(repoRoot, file), path.join(tmp, file))
  }
  for (const dir of ['src', 'scripts', 'test', 'locale', 'i18n']) {
    fs.cpSync(path.join(repoRoot, dir), path.join(tmp, dir), { recursive: true })
  }

  const enMeta = readJson('i18n/meta/en.json')
  for (const code of RADIENT_TARGET_CODES) {
    // Synthetic deterministic stand-ins prove plumbing (not real translations).
    const dict = buildTargetDict(
      code,
      en,
      (key, value) => (value === 'Radient' || value === 'OK' || value === 'MCP' || key === 'nav' ? value : `[${code}] ${value}`),
      (base, cat) => `${code}::${cat}:: ${en[`${base}.other`]}`,
    )
    writeFixtureJson(tmp, `i18n/locales/${code}.json`, dict)
    writeFixtureJson(tmp, `i18n/meta/${code}.json`, {
      meta: { title: 'Radient', description: `${code} — ${enMeta.meta.description}` },
      nav: 'Radient',
    })
  }

  // Simulate the release manager flipping REQUIRE_ALL_LOCALES = true in the temp copy.
  const checkerPath = path.join(tmp, 'scripts/i18n-check.mjs')
  const checkerSrc = fs.readFileSync(checkerPath, 'utf8')
  assert.ok(/export const REQUIRE_ALL_LOCALES = (?:false|true)/.test(checkerSrc))
  fs.writeFileSync(checkerPath, checkerSrc.replace(/export const REQUIRE_ALL_LOCALES = (?:false|true)/, 'export const REQUIRE_ALL_LOCALES = true'))

  runBuild({ rootDir: tmp, check: false })
  runBuild({ rootDir: tmp, check: true })
  assert.deepEqual(collectI18nErrors({ rootDir: tmp, requireAll: true }), [], 'requireAll=true passes complete 11-locale fixture')

  // CLI gates run against the simulated repo (REQUIRE_ALL_LOCALES = true on disk).
  execFileSync(process.execPath, ['scripts/i18n-check.mjs'], { cwd: tmp, stdio: 'pipe' })
  execFileSync(process.execPath, ['scripts/i18n-check.mjs', '--require-all'], { cwd: tmp, stdio: 'pipe' })
  execFileSync(process.execPath, ['scripts/check.mjs'], { cwd: tmp, stdio: 'pipe' })
  execFileSync(process.execPath, ['test/client-static.test.mjs'], { cwd: tmp, stdio: 'pipe' })

  // Verify all generated locale metadata files exist and match sources byte-for-byte.
  const expectedLocaleFiles = ['en.json', 'zh.json', 'zh-CN.json', ...RADIENT_TARGET_CODES.filter((c) => c !== 'zh-CN').map((c) => `${c}.json`)]
  assert.deepEqual(fs.readdirSync(path.join(tmp, 'locale')).sort(), expectedLocaleFiles.sort())
  assert.equal(fs.readFileSync(path.join(tmp, 'locale/zh.json'), 'utf8'), fs.readFileSync(path.join(tmp, 'i18n/meta/zh-CN.json'), 'utf8'))
  assert.equal(fs.readFileSync(path.join(tmp, 'locale/zh-CN.json'), 'utf8'), fs.readFileSync(path.join(tmp, 'i18n/meta/zh-CN.json'), 'utf8'))

  // Real client.js loaded from simulated build renders non-English copy and CLDR plurals.
  const clientPath = path.join(tmp, 'client.js')
  const zhApp = setupAppliedClient({ clientPath, localStorageMock: makeMemoryStorage(), getActiveTag: () => 'zh' })
  const zhRt = zhApp.instanceRuntime()
  const zhEl = zhRt.run(zhApp.section.component, { t: (k) => k })
  assert.equal(zhEl.props.t.localeCode, 'zh-CN')
  assert.equal(zhEl.props.t('common.language'), `[zh-CN] ${en['common.language']}`)
  assert.equal(zhApp.dictionary.dicts.zh['common.language'], `[zh-CN] ${en['common.language']}`)

  // Russian plural families through client.js's own internal plural() during ToolsTab render.
  for (const [count, expectedCat] of [[1, 'one'], [2, 'few'], [5, 'many'], [21, 'one']]) {
    const storage = makeMemoryStorage({ [RADIENT_LOCALE_STORAGE_KEY]: 'ru' })
    const app = setupAppliedClient({ clientPath, localStorageMock: storage, getActiveTag: () => 'en' })
    const secRt = app.instanceRuntime()
    const secEl = secRt.run(app.section.component, { t: (k) => k })
    assert.equal(secEl.props.t.localeCode, 'ru')
    assert.equal(secEl.props.t('common.language'), `[ru] ${en['common.language']}`)

    const settingsRt = app.instanceRuntime()
    settingsRt.seedState(0, {
      loading: false,
      error: null,
      state: {
        account: { signedIn: true },
        selectedTenantId: null,
        tools: { status: 'connected', available: true, toolCount: count, enabledTools: ['bridge', 'hub'] },
      },
    })
    settingsRt.seedState(4, 'tools')
    const settingsTree = settingsRt.run(secEl.type, secEl.props)
    let toolsEl = null
    walkElements(settingsTree, (n) => { if (typeof n.type === 'function' && n.type.name === 'ToolsTab') toolsEl = n })
    assert.ok(toolsEl, 'ToolsTab rendered for signed-in tools tab')

    const toolsRt = app.instanceRuntime()
    const toolsTree = toolsRt.run(toolsEl.type, toolsEl.props)
    const strings = collectAllStrings(toolsTree)
    const expectedBody = `ru::${expectedCat}:: ${en['tools.status.connectedCount.other'].replace('{n}', String(count))}`
    assert.ok(strings.includes(expectedBody), `ru count=${count} renders ${expectedCat} branch "${expectedBody}", got: ${strings.filter((s) => s.includes('::')).join(' | ')}`)
  }

  // Arabic end-to-end: dir=rtl, lang=ar, ar-u-nu-latn and Arabic strings.
  const arStorage = makeMemoryStorage({ [RADIENT_LOCALE_STORAGE_KEY]: 'ar' })
  const arApp = setupAppliedClient({ clientPath, localStorageMock: arStorage, getActiveTag: () => 'fr' })
  const arSecRt = arApp.instanceRuntime()
  const arSecEl = arSecRt.run(arApp.section.component, { t: (k) => k })
  assert.equal(arSecEl.props.t.localeCode, 'ar')
  assert.equal(arSecEl.props.getLocale(), 'ar-u-nu-latn')
  assert.equal(arSecEl.props.radientDir, 'rtl')
  assert.equal(arSecEl.props.radientLang, 'ar')
  assert.equal(arSecEl.props.t('common.language'), `[ar] ${en['common.language']}`)
  const arSettingsRt = arApp.instanceRuntime()
  const arTree = arSettingsRt.run(arSecEl.type, arSecEl.props)
  assert.equal(arTree.props.dir, 'rtl')
  assert.equal(arTree.props.lang, 'ar')
})

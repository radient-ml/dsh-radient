// Canonical pure i18n helpers for the Radient DSH client.
//
// Everything between <pure-start> and <pure-end> is inlined verbatim (wrapped in
// a local IIFE) into client.js by scripts/i18n-build.mjs so browser runtime and
// unit tests execute byte-identical logic without a build-time module loader.
// Constraints for the pure block: no imports/exports, no DOM or storage globals
// (pass storage/tag values in), no ICU syntax — DSH and this runtime interpolate
// simple {word} placeholders only.

// <pure-start>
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
// <pure-end>

export {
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
}

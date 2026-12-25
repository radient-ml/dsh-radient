#!/usr/bin/env node
/**
 * Locale parity, CLDR plural, orthography and placeholder checker for DSH i18n.
 *
 * DSH's t() performs plain /\{(\w+)\}/g substitution and cannot evaluate ICU
 * MessageFormat, so plural families ship as flat <base>.<category> keys and the
 * checker derives each locale's required categories from runtime CLDR data
 * (Intl.PluralRules) rather than a hardcoded table that drifts across Node builds.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { RADIENT_TARGET_CODES } from '../i18n/core.mjs'
import { metaLocaleTargets } from './i18n-build.mjs'

// Flipped to true by the release manager once all 10 translated locale + meta
// files are merged, so `npm run check` enforces full 11-locale parity on main
// while still allowing incremental translator waves during development.
export const REQUIRE_ALL_LOCALES = true

const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BIDI_CONTROL_RE = /[؜‎‏‪-‮⁦-⁩]/
const ICU_RE = /\{[A-Za-z0-9_]+\s*,\s*(?:plural|select|selectordinal|number|date|time)\b/
const PLACEHOLDER_RE = /\{(\w+)\}/g
const N_OMITTABLE_CATEGORIES = new Set(['zero', 'one', 'two'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function placeholderNames(value) {
  const names = new Set()
  if (typeof value !== 'string') return names
  for (const match of value.matchAll(PLACEHOLDER_RE)) names.add(match[1])
  return names
}

function isBrandOrSingleToken(value) {
  if (value === 'Radient') return true
  // Single tokens without spaces are exempt only when they are technical tokens
  // (scope strings like bridge:read, model ids like deepseek-chat) or uppercase
  // acronyms (MCP, OK) — not ordinary capitalized words like Cancel or Reload.
  if (!/^[A-Za-z0-9_.:\/-]+$/.test(value)) return false
  return /[^A-Za-z]/.test(value) || /^[A-Z]{2,}$/.test(value)
}

function listNames(items, limit = 25) {
  const arr = Array.from(items)
  const head = arr.slice(0, limit).join(', ')
  return arr.length > limit ? `${head} … (+${arr.length - limit} more)` : head
}

export function collectI18nErrors(options = {}) {
  const rootDir = options.rootDir ? path.resolve(options.rootDir) : defaultRoot
  const requireAll = options.requireAll === undefined ? REQUIRE_ALL_LOCALES : Boolean(options.requireAll)
  const skipBuildCheck = Boolean(options.skipBuildCheck)
  const errors = []

  const readJson = (rel, required) => {
    const full = path.join(rootDir, rel)
    if (!existsSync(full)) {
      if (required) errors.push(`missing-file: ${rel} does not exist`)
      return undefined
    }
    try {
      return JSON.parse(readFileSync(full, 'utf8'))
    } catch (error) {
      errors.push(`invalid-json: ${rel} is not valid JSON (${error.message})`)
      return undefined
    }
  }

  // 1. Canonical English dictionary + context sidecar.
  const en = readJson('i18n/locales/en.json', true)
  const enMeta = readJson('i18n/meta/en.json', true)
  const context = readJson('i18n/locales/en.context.json', true)
  const allowlistDoc = readJson('i18n/allowlist-identical.json', true)

  if (en !== undefined) {
    if (!isPlainObject(en) || Object.keys(en).length === 0) {
      errors.push('en-empty: i18n/locales/en.json must be a non-empty JSON object')
    } else {
      if (en.nav !== 'Radient') errors.push('en-nav: i18n/locales/en.json must contain "nav": "Radient"')
      for (const [k, v] of Object.entries(en)) {
        if (typeof v !== 'string' || v.trim().length === 0) {
          errors.push(`en-value: en key "${k}" must have a non-empty string value`)
        }
      }
    }
  }

  if (context !== undefined && isPlainObject(en) && Object.keys(en).length > 0) {
    if (!isPlainObject(context)) {
      errors.push('context-shape: i18n/locales/en.context.json must be a JSON object')
    } else {
      const enKeys = new Set(Object.keys(en))
      const ctxKeys = new Set(Object.keys(context))
      const missingCtx = Object.keys(en).filter((k) => !ctxKeys.has(k))
      const extraCtx = Object.keys(context).filter((k) => !enKeys.has(k))
      if (missingCtx.length) errors.push(`context-missing: en.context.json missing ${missingCtx.length} key(s): ${listNames(missingCtx)}`)
      if (extraCtx.length) errors.push(`context-extra: en.context.json has ${extraCtx.length} unknown key(s): ${listNames(extraCtx)}`)
      for (const [k, entry] of Object.entries(context)) {
        if (!enKeys.has(k)) continue
        if (!isPlainObject(entry) || typeof entry.role !== 'string' || !entry.role.trim()) {
          errors.push(`context-role: en.context.json key "${k}" must be an object with a non-empty string role`)
        } else {
          if (entry.note !== undefined && typeof entry.note !== 'string') {
            errors.push(`context-note: en.context.json key "${k}" note must be a string when present`)
          }
          if (entry.placeholders !== undefined &&
              (!Array.isArray(entry.placeholders) || entry.placeholders.some((p) => typeof p !== 'string'))) {
            errors.push(`context-placeholders: en.context.json key "${k}" placeholders must be an array of strings`)
          } else if (Array.isArray(entry.placeholders) && typeof en[k] === 'string') {
            const expected = placeholderNames(en[k])
            const actual = new Set(entry.placeholders)
            const missingPh = Array.from(expected).filter((p) => !actual.has(p))
            const extraPh = Array.from(actual).filter((p) => !expected.has(p))
            if (missingPh.length || extraPh.length) {
              errors.push(`context-placeholders-mismatch: en.context.json key "${k}" placeholders [${entry.placeholders.join(', ')}] do not match en value placeholders [${Array.from(expected).join(', ')}]`)
            }
          }
        }
      }
    }
  }

  const allowEntries = []
  if (allowlistDoc !== undefined) {
    if (!isPlainObject(allowlistDoc) || allowlistDoc.schema !== 1 || !Array.isArray(allowlistDoc.entries)) {
      errors.push('allowlist-schema: i18n/allowlist-identical.json must have { "schema": 1, "entries": [] }')
    } else {
      allowlistDoc.entries.forEach((entry, index) => {
        if (!isPlainObject(entry) || typeof entry.key !== 'string' || !entry.key.trim()) {
          errors.push(`allowlist-entry: i18n/allowlist-identical.json entry #${index} must specify a non-empty key`)
          return
        }
        if (entry.locale !== undefined && (typeof entry.locale !== 'string' || !entry.locale.trim())) {
          errors.push(`allowlist-entry: i18n/allowlist-identical.json entry #${index} locale must be a non-empty string when present`)
        }
        if (typeof entry.reason !== 'string' || !entry.reason.trim()) {
          errors.push(`allowlist-reason: i18n/allowlist-identical.json entry #${index} (key "${entry.key}") is missing a non-empty reason`)
          return
        }
        allowEntries.push(entry)
      })
    }
  }

  const enValid = isPlainObject(en) && Object.keys(en).length > 0
  const enKeys = enValid ? Object.keys(en) : []
  const enPluralBases = enKeys
    .filter((k) => k.endsWith('.one') && typeof en[`${k.slice(0, -4)}.other`] === 'string')
    .map((k) => k.slice(0, -4))
    .sort()

  function pluralInfoFor(key) {
    for (const base of enPluralBases) {
      if (key.startsWith(`${base}.`)) {
        const cat = key.slice(base.length + 1)
        if (cat && cat.indexOf('.') === -1) return { base, cat }
      }
    }
    return null
  }

  const enNonPluralKeys = enKeys.filter((k) => !pluralInfoFor(k))
  const enNonPluralSet = new Set(enNonPluralKeys)
  const enDescription = enMeta && isPlainObject(enMeta.meta) && typeof enMeta.meta.description === 'string'
    ? enMeta.meta.description.trim()
    : null

  // 2. Per-locale dictionary and metadata checks (validates every locale file
  // present on disk so incremental translator waves are checked immediately).
  for (const code of RADIENT_TARGET_CODES) {
    const dictRel = path.join('i18n', 'locales', `${code}.json`)
    const dict = readJson(dictRel, requireAll)

    let categories = ['one', 'other']
    try {
      categories = new Intl.PluralRules(code).resolvedOptions().pluralCategories
    } catch (error) {
      errors.push(`intl-plural-rules: unable to resolve Intl.PluralRules("${code}"): ${error.message}`)
    }
    const allowedCats = new Set(categories)
    const requiredCats = new Set([...categories, 'other'])

    if (dict !== undefined) {
      if (!isPlainObject(dict) || Object.keys(dict).length === 0) {
        errors.push(`locale-empty: ${dictRel} must be a non-empty JSON object`)
      } else if (enValid) {
        const dictKeys = Object.keys(dict)
        const dictKeySet = new Set(dictKeys)

        const missingNonPlural = enNonPluralKeys.filter((k) => !dictKeySet.has(k))
        if (missingNonPlural.length) {
          errors.push(`missing-key [${code}]: ${missingNonPlural.length} non-plural key(s) missing: ${listNames(missingNonPlural)}`)
        }

        const extraKeys = dictKeys.filter((k) => !enNonPluralSet.has(k) && !pluralInfoFor(k))
        if (extraKeys.length) {
          errors.push(`extra-key [${code}]: ${extraKeys.length} key(s) not in en.json and not a plural branch: ${listNames(extraKeys)}`)
        }

        for (const k of dictKeys) {
          const info = pluralInfoFor(k)
          if (info && !allowedCats.has(info.cat)) {
            errors.push(`invalid-plural-category [${code}]: "${k}" uses category "${info.cat}" not in Intl.PluralRules("${code}") categories [${categories.join(', ')}]`)
          }
        }

        for (const base of enPluralBases) {
          const missingCats = Array.from(requiredCats).filter((cat) => !Object.hasOwn(dict, `${base}.${cat}`))
          if (missingCats.length) {
            errors.push(`missing-plural-category [${code}]: missing key(s) [${missingCats.map((cat) => `${base}.${cat}`).join(', ')}] for family "${base}" required by Intl.PluralRules("${code}") [${Array.from(requiredCats).join(', ')}]`)
          }
        }

        for (const [k, value] of Object.entries(dict)) {
          if (typeof value !== 'string' || value.trim().length === 0) {
            errors.push(`empty-value [${code}]: key "${k}" must be a non-empty string`)
            continue
          }
          if (value !== value.normalize('NFC')) {
            errors.push(`non-nfc [${code}]: key "${k}" is not NFC-normalized`)
          }
          if (BIDI_CONTROL_RE.test(value)) {
            errors.push(`bidi-control [${code}]: key "${k}" contains bidi control/format characters`)
          }
          if (ICU_RE.test(value)) {
            errors.push(`icu-syntax [${code}]: key "${k}" contains ICU MessageFormat syntax; DSH t() only replaces {word} placeholders — use flat keys instead`)
          }

          const info = pluralInfoFor(k)
          if (enNonPluralSet.has(k)) {
            const expected = placeholderNames(en[k])
            const found = placeholderNames(value)
            const missing = Array.from(expected).filter((p) => !found.has(p))
            const invented = Array.from(found).filter((p) => !expected.has(p))
            if (missing.length || invented.length) {
              errors.push(`placeholder-mismatch [${code}]: key "${k}" expected {${Array.from(expected).join('}, {')}}` +
                (missing.length ? ` missing [${missing.map((p) => `{${p}}`).join(', ')}]` : '') +
                (invented.length ? ` unexpected [${invented.map((p) => `{${p}}`).join(', ')}]` : ''))
            }
          } else if (info) {
            // Compare plural branches against en <base>.other: it carries the
            // numeric {n} form. Only {n} may be omitted on zero/one/two branches.
            const expected = placeholderNames(en[`${info.base}.other`])
            const found = placeholderNames(value)
            const invented = Array.from(found).filter((p) => !expected.has(p))
            const missing = Array.from(expected).filter((p) => {
              if (found.has(p)) return false
              if (p === 'n' && N_OMITTABLE_CATEGORIES.has(info.cat)) return false
              return true
            })
            if (missing.length || invented.length) {
              errors.push(`placeholder-mismatch [${code}]: plural key "${k}" mismatches ${info.base}.other placeholders` +
                (missing.length ? ` missing [${missing.map((p) => `{${p}}`).join(', ')}] (only {n} is optional on zero/one/two)` : '') +
                (invented.length ? ` unexpected [${invented.map((p) => `{${p}}`).join(', ')}]` : ''))
            }
          }

          if (code === 'ur' && /[كي]/.test(value)) {
            errors.push(`ur-arabic-orthography [ur]: key "${k}" uses Arabic ك (\\u0643) or ي (\\u064A); use Urdu ک (\\u06A9) and ی (\\u06CC)`)
          }

          if (!extraKeys.includes(k)) {
            let enCompare
            if (enNonPluralSet.has(k)) enCompare = en[k]
            else if (info) enCompare = typeof en[k] === 'string' ? en[k] : en[`${info.base}.other`]
            if (typeof enCompare === 'string' && value === enCompare && !isBrandOrSingleToken(value)) {
              const allowlisted = allowEntries.some((entry) =>
                entry.key === k &&
                (entry.locale === undefined || entry.locale === '*' || entry.locale === code))
              if (!allowlisted) {
                errors.push(`untranslated-identical [${code}]: key "${k}" equals the English string; translate it (single-token brands/codes are exempt) or add { "key": "${k}", "locale": "${code}", "reason": "..." } to i18n/allowlist-identical.json`)
              }
            }
          }
        }
      }
    }

    // Metadata sidecars: locale/<tag>.json display text for the DSH plugin card.
    const metaRel = path.join('i18n', 'meta', `${code}.json`)
    const meta = readJson(metaRel, requireAll)
    if (meta !== undefined) {
      if (!isPlainObject(meta) || !isPlainObject(meta.meta)) {
        errors.push(`meta-shape: ${metaRel} must contain an object with a meta object`)
      } else {
        if (meta.meta.title !== 'Radient') errors.push(`meta-title: ${metaRel} meta.title must be "Radient"`)
        if (typeof meta.meta.description !== 'string' || meta.meta.description.trim().length <= 20) {
          errors.push(`meta-description: ${metaRel} meta.description must be a string longer than 20 characters`)
        } else if (enDescription !== null && meta.meta.description.trim() === enDescription) {
          errors.push(`meta-untranslated: ${metaRel} meta.description is identical to the English description — translate it`)
        }
        if (typeof meta.nav !== 'string' || !meta.nav.trim()) {
          errors.push(`meta-nav: ${metaRel} must contain a non-empty string nav`)
        }
      }
    }

    if (requireAll && meta !== undefined) {
      // Also verify the generator's locale/*.json projections exist on disk.
      for (const targetRel of metaLocaleTargets(code)) {
        if (!existsSync(path.join(rootDir, targetRel))) {
          errors.push(`missing-generated-locale: ${targetRel} is missing (run node scripts/i18n-build.mjs)`)
        }
      }
    }
  }

  if (requireAll) {
    for (const requiredRel of ['locale/en.json', 'locale/zh.json']) {
      if (!existsSync(path.join(rootDir, requiredRel))) errors.push(`missing-generated-locale: ${requiredRel} is missing`)
    }
  }

  // 3. Freshness of inlined client.js core/dictionary blocks and locale/*.json.
  if (!skipBuildCheck) {
    const buildScript = path.join(rootDir, 'scripts', 'i18n-build.mjs')
    try {
      execFileSync(process.execPath, [buildScript, '--check', '--root', rootDir], {
        cwd: rootDir,
        stdio: 'pipe',
        encoding: 'utf8',
      })
    } catch (error) {
      const stderr = error && error.stderr ? String(error.stderr).trim() : String(error && error.message || error)
      errors.push(`i18n-build-stale: i18n-build.mjs --check failed:\n${stderr}`)
    }
  }

  return errors
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (invokedDirectly) {
  const args = process.argv.slice(2)
  const rootIdx = args.indexOf('--root')
  const rootDir = rootIdx !== -1 && args[rootIdx + 1] ? path.resolve(args[rootIdx + 1]) : defaultRoot
  const requireAll = args.includes('--require-all') || REQUIRE_ALL_LOCALES
  const errors = collectI18nErrors({ requireAll, rootDir })
  if (errors.length) {
    console.error(`i18n-check failed (${errors.length} error(s)):`)
    for (const message of errors) console.error(`  - ${message}`)
    process.exit(1)
  }
  console.log(`i18n-check passed (requireAll=${requireAll}): en parity, CLDR plurals, placeholders, orthography and build freshness OK`)
}

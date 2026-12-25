# Radient DSH localization (11 locales)

This directory is the source of truth for the Radient settings client (`client.js`)
and plugin card metadata (`locale/*.json`). `client.js` is a **zero-dependency classic
script** loaded via `window.__ModuleLoader__.load` with **no build step at load time**,
so `scripts/i18n-build.mjs` deterministically inlines the pure helpers and present
locale dictionaries into marked blocks of `client.js`.

## Locales and exact file names

Canonical manifest order (`RADIENT_LOCALE_CODES` in `i18n/core.mjs`):

`en`, `fr`, `es`, `zh-CN`, `ru`, `vi`, `ur`, `hi`, `ko`, `ar`, `pt`

For each of the **10 target locales** (`fr`, `es`, `zh-CN`, `ru`, `vi`, `ur`, `hi`, `ko`, `ar`, `pt`),
author exactly two files (note exact casing: `zh-CN`, never `zh` for these source files):

1. `i18n/locales/<code>.json` — UI strings dictionary (flat object of string values).
   - `zh-CN` → `i18n/locales/zh-CN.json`
   - others → `i18n/locales/fr.json`, `es.json`, `ru.json`, `vi.json`, `ur.json`, `hi.json`, `ko.json`, `ar.json`, `pt.json`
2. `i18n/meta/<code>.json` — DSH plugin card metadata:
   ```json
   {
     "meta": {
       "title": "Radient",
       "description": "<translated description, longer than 20 characters>"
     },
     "nav": "Radient"
   }
   ```
   - `meta.title` must be `"Radient"`.
   - `meta.description` must be a real translation (never identical to `en`'s description), non-empty, > 20 characters, NFC-normalized, with no bidi control characters.
   - `nav` must be a non-empty string (`"Radient"`).

Reference files (read-only for translators — never edit these):

- `i18n/locales/en.json` — canonical English source (610 keys, includes `nav: "Radient"`).
- `i18n/locales/en.context.json` — maps **every** `en.json` key to
  `{ "role": string, "note"?: string, "placeholders"?: string[] }`. Read `note` before
  translating consent, billing, scope and permission strings: flags mark meaning that
  must never be weakened. Key set is exact parity with `en.json`.
- `i18n/glossary.md` and `i18n/style-guides/<locale>.md` — shared glossary and per-locale
  style guides supplied with the release (brand names, tone, script conventions).

## Generated outputs (`scripts/i18n-build.mjs`)

Run `node scripts/i18n-build.mjs` after editing `i18n/core.mjs`, adding/updating any
`i18n/locales/<code>.json`, or adding/updating any `i18n/meta/<code>.json`. Never edit
generated blocks in `client.js` by hand.

`i18n/meta/<code>.json` → `locale/*.json` mapping (exact filenames written):

| Source meta file | Generated `locale/` file(s) | Notes |
| --- | --- | --- |
| `i18n/meta/en.json` | `locale/en.json` | Byte-identical copy |
| `i18n/meta/zh-CN.json` | `locale/zh.json` **and** `locale/zh-CN.json` | DSH active tag is `zh`; detail lookup also probes `zh-CN`. Distinct lowercased ids (`zh`, `zh-cn`) so `dsh-app-boot` duplicate check passes |
| `i18n/meta/fr.json` | `locale/fr.json` | Same pattern for `es`, `ru`, `vi`, `ur`, `hi`, `ko`, `ar`, `pt` |

When `i18n/meta/zh-CN.json` does not yet exist, `locale/zh.json` is left untouched (not
deleted and not overwritten). All written `locale/*.json` files are byte-identical to
their source `i18n/meta/<code>.json` (exact source bytes).

`client.js` blocks managed by the generator:

- `// <i18n-core:start>` … `// <i18n-core:end>`: exact `i18n/core.mjs` `<pure-start>`…`<pure-end>`
  slice wrapped in `const RadientI18n = (function () { … })()`. Never edit outside
  `i18n/core.mjs`; pure block code cannot use `import`/`export` or DOM/storage globals.
- `// <i18n-dictionaries:start>` … `// <i18n-dictionaries:end>`:
  `const RADIENT_LOCALES = { … }` containing `en` plus every target locale whose
  `i18n/locales/<code>.json` currently exists on disk, in `RADIENT_LOCALE_CODES` order.

## Placeholder syntax — NO ICU

DSH's `t()` and our runtime both interpolate **only** `/\{(\w+)\}/g`:

- Use simple `{word}` placeholders (`{n}`, `{org}`, `{provider}`, `{date}`, `{scopes}`, …).
- **Never** write ICU MessageFormat (`{count, plural, …}`, `{n, number}`, `{x, select, …}`):
  `scripts/i18n-check.mjs` rejects ICU syntax outright because DSH `t()` would render
  the raw braces literally to users.
- Non-plural keys: `{placeholder}` name set must **exactly** equal `en.json`'s set for that key.
  Do not rename, translate or drop `{org}` etc.
- Plural keys: placeholders are compared against **`en`'s `<base>.other`** value:
  - No invented placeholders beyond those in `en` `<base>.other`.
  - Every placeholder other than `n` (e.g. `{org}`) is required in **every** branch.
  - `{n}` is **required** on `few`, `many` and `other` branches (numeric ranges/counts).
  - `{n}` **may be omitted only** on `zero`, `one`, `two` branches where natural wording
    expresses the number without repeating digits (e.g. Arabic dual `وكيلان`, Russian `один …`,
    zero-word phrases). Omitting `{n}` never permits omitting `{org}` or other placeholders.

## Plural convention — flat `<base>.<cat>` keys

In `en.json` and every target `i18n/locales/<code>.json`, plurals are flat keys
`<base>.<category>` — never nested objects, never ICU braces.

`en` has **10 plural bases** (each has `.one` and `.other` in `en.json`):

1. `account.chip.trialDays`
2. `account.credits.requests`
3. `account.credits.tokens`
4. `account.plan.daysLeft`
5. `account.plan.seats`
6. `guard.sharing.pending`
7. `hub.results`
8. `tools.permissionsCount`
9. `tools.status.connectedCount`
10. `voice.profiles.count`

Note: `hub.kind.agent`, `hub.kind.skill`, `hub.kind.team` and `hub.kind.unknown` are **not**
plural bases — `hub.kind.agent` is the `"Agents"` label itself and `hub.kind.agent.one` is
the singular `"Agent"` filter label. They are ordinary non-plural keys and must appear in
target dictionaries with exact parity. Do not invent new plural bases and do not drop any
of the 10 bases.

For each target locale `code`:

- Required categories = `new Intl.PluralRules(code).resolvedOptions().pluralCategories`
  (queried live by the checker at runtime — always include **every** category it reports,
  plus `.other` which is always in that set).
- Allowed categories = **only** categories in that runtime `pluralCategories` list. A
  category outside the list (such as `.one` on `ko`/`zh-CN`/`vi`, or `.few` on `fr`) is
  rejected (`invalid-plural-category`). Never invent extra bases or suffixed keys.
- Categories measured on this repo's Node 24 runtime (checker still queries runtime live):

| Locale | `Intl.PluralRules(code).resolvedOptions().pluralCategories` |
| --- | --- |
| `fr` | `["one","many","other"]` (note `many` from CLDR; `0` selects `one`) |
| `es` | `["one","many","other"]` (`0` selects `other`) |
| `zh-CN` | `["other"]` (only `<base>.other` — never add `.one`) |
| `ru` | `["one","few","many","other"]` |
| `vi` | `["other"]` (only `<base>.other`) |
| `ur` | `["one","other"]` |
| `hi` | `["one","other"]` (`0` selects `one`) |
| `ko` | `["other"]` (only `<base>.other`) |
| `ar` | `["zero","one","two","few","many","other"]` (all 6 required) |
| `pt` | `["one","many","other"]` (`0` selects `one`) |

Runtime plural lookup chain (`lookupRadientPlural`) for count `n` and target `code`:
`cat = Intl.PluralRules(radientIntlTag(code)).select(n)`, `enCat = Intl.PluralRules('en').select(n)`:
1. target `<base>.<cat>`
2. target `<base>.<enCat>`
3. target `<base>.other`
4. `en` `<base>.<enCat>`
5. `en` `<base>.other`

Because the target dictionary always has `<base>.other` (required by the checker), a
branch you omit would never happen in a complete translation — include every CLDR
category above so speakers get grammatically correct forms (e.g. Russian `few`/`many`,
Arabic `zero`/`two`/`few`/`many`), not an English or generic `.other` fallback.

## Value hygiene rules enforced by `scripts/i18n-check.mjs`

Every present target locale is checked for:

- **Non-plural key parity**: exact set match with `en` non-plural keys (`missing-key` / `extra-key`).
- **Plural rules**: every base has `.other` and all runtime CLDR categories; no invented categories/bases.
- **Non-empty strings**: trimmed length > 0.
- **Unicode NFC**: `value === value.normalize('NFC')` — avoid decomposed combining marks
  (type precomposed `é`, Devanagari, Arabic/Urdu, Vietnamese characters).
- **No bidi control characters**: U+061C, U+200E, U+200F, U+202A–U+202E, U+2066–U+2069 must
  never be embedded in strings (use native word order and placeholders instead of invisible marks).
- **`ur` orthography**: reject Arabic kaf U+0643 (`ك`) and Arabic yeh U+064A (`ي`); use Urdu
  keheh U+06A9 (`ک`) and Farsi/Urdu yeh U+06CC (`ی`) everywhere in Urdu values.
- **Untranslated-identical guard**: a translated value identical to its `en` reference
  (for plural branches, compared to `en` `<base>.<cat>` if present else `<base>.other`)
  is rejected unless:
  - it is `"Radient"`, an uppercase acronym (`MCP`, `OK`), or a technical token
    containing non-letter characters (`bridge:read`, model ids like `deepseek-chat`)
    — ordinary capitalized words like `Cancel` or `Reload` are NOT exempt — **or**
  - it has an entry in `i18n/allowlist-identical.json` with a non-empty `reason`:
    ```json
    { "schema": 1, "entries": [ { "key": "tools.someKey", "locale": "fr", "reason": "Why this phrase stays identical" } ] }
    ```
    Omit `"locale"` (or use `"*"`) to allow a key across all locales. Entries missing
    `key` or `reason` fail the check. Prefer translating around brand names; use
    `allowlist-identical.json` sparingly and coordinate concurrent edits to it.

## Brand, scope and consent rules

- Keep `"Radient"` unchanged. Follow `i18n/glossary.md` and `i18n/style-guides/<locale>.md`
  for `DeepSeek Harness`, `Agent Hub`, `Voice Lock`, `Guard`, `Team Bridge`, `Radient Console`,
  `Radient Pass` and other product terms.
- Never translate technical tokens and identifiers inside strings: OAuth/MCP scope tokens
  (`bridge:read`, `mcp:read`, `hub:write`, …), `trace_detail`, `SKILL.md`, file paths and URLs.
- Guard (`guard.*`) and Voice Lock (`voice.consent.*`, `voice.lock*`, `voice.stt*`) strings
  are **consent and security contracts**: never widen, narrow or soften what is shared,
  stored, matched or deleted, retention windows, or opt-out behaviour. `en` copy is pinned
  verbatim by `test/client-static.test.mjs`; translations must preserve its exact meaning.

## Runtime behaviour and `zh` / `zh-CN` mapping

- `client.js` computes `effectiveCode = resolveEffectiveRadientLocale(dshActive, overrideChoice)`:
  - `overrideChoice` comes from `localStorage['dsh-radient.locale']` (`'auto'` or absent = follow DSH).
  - Supported explicit overrides win over DSH active language; unsupported tags (`'de'`, `'ja'`)
    are ignored and fall back to DSH active language (which itself normalizes unsupported tags to `'en'`).
  - Chinese mapping: DSH active `'zh'`, `'zh-CN'`, `'zh-SG'`, `'zh-Hans*'` → `'zh-CN'`.
    Traditional Chinese (`zh-Hant*`, `zh-TW`, `zh-HK`, `zh-MO`) is not shipped and maps to `'en'`
    rather than showing Simplified Chinese to Traditional readers.
  - `ctx.locale.register('radient', dicts)` registers `en`, `zh` (mapped to our `zh-CN` dict)
    and each present target dictionary so DSH's slot-bound label also resolves when possible.
  - `ctx.locale.addLanguage` is **never** called (it mutates DSH's global picker and throws on duplicates).
- Scoped layout: only our settings subtree root gets `lang` (`zh-CN` for Chinese, else `code`)
  and `dir` (`rtl` for `ar`/`ur`, else `ltr`). Host document `lang`/`dir` are never touched.
  Modals render in-tree and inherit `dir`/`lang`. Monospace/code/scope classes (`.rd-code`,
  `.rd-pre`) force `direction: ltr; unicode-bidi: isolate` so scope tokens and code stay LTR.
- Arabic formatting: `radientIntlTag('ar')` is `'ar-u-nu-latn'` (Latin digits `0-9`); all
  `formatDate` / `formatDateTime` calls merge `calendar: 'gregory'` so dates never switch
  to a non-Gregorian calendar.

## Commands and release gate

```sh
node scripts/i18n-build.mjs          # regenerate client.js blocks + locale/*.json
node scripts/i18n-build.mjs --check  # fail if any generated output is stale (writes nothing)
node scripts/i18n-check.mjs          # locale/meta/context parity & hygiene (respects REQUIRE_ALL_LOCALES)
node scripts/i18n-check.mjs --require-all  # require all 10 target locales + meta + generated files
node scripts/check.mjs               # repo gate; calls collectI18nErrors({ requireAll: REQUIRE_ALL_LOCALES })
node --test test/*.test.js test/*.test.mjs  # full unit/static/i18n suite
```

`REQUIRE_ALL_LOCALES` lives at the top of `scripts/i18n-check.mjs` (`export const REQUIRE_ALL_LOCALES = false`).
During the translation wave it stays `false` so `npm run check` passes while only a subset of
target files exists (every file that **is** present is still strictly checked). Once all 10
`i18n/locales/<code>.json` and all 10 `i18n/meta/<code>.json` files are delivered and
`node scripts/i18n-build.mjs` has been run, the release manager sets `REQUIRE_ALL_LOCALES = true`
before PR merge so `npm run check` and CI enforce complete 11-locale parity permanently.

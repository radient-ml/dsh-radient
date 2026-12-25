# Style guide — Hindi (`hi`)

Read with `i18n/glossary.md` and `docs/I18N.md`. Everything here is binding for `hi` translators and auditors. Runtime locale code: `hi` (`dir: "ltr"`).

## Formality

- Address: **`आप`** — standard polite register; **`तुम` / `तू` NEVER appear** in product copy. Prefer reflexive `अपने` over repeating `आपका` (`अपने कंप्यूटर पर`).
- Terse everyday standard Hindi: prefer common Hindi words over heavy Sanskritisation; where an English loan is the living term (`टोकन`, `कैश`, `फ़ाइल`), keep the loan in Devanagari rather than inventing stilted Sanskrit.
- Commands use polite imperative infinitives: `सहेजें`, `फिर से शुरू करें`, `हटाएँ`, `रद्द करें`, `डाउनलोड करें`. `कृपया` only where English says `please`; no `!`; no `माननीय उपयोगकर्ता` honorific padding.

## Product-name policy

- Keep byte-identical in every locale, never inflected, shortened, or transliterated:
  **`Radient`**, **`Radient Console`** (exact capital `R` and `C`, one ASCII space
  `U+0020`, never shortened to `Console` as brand and never `le Radient Console` —
  restructure the sentence without a French-style article around the brand), **`Radient Pass`**,
  and **`Local Operator`** (see `i18n/glossary.md` §1).
- Feature product names **`Team Bridge`**, **`Agent Hub`**, **`Guard`**, **`Vault`/`Vaults`**,
  **`Vault Cards`**, **`Crossing`**, and **`Voice Lock`** stay **Latin product names in nav,
  tabs, and labels** while surrounding prose translates. Never transliterate them.
- **`Team` plan tier name stays Latin `Team`** (`Team plan`, `Team trial`, `Radient Team`),
  never inflected or translated (`équipe`/`equipo` are only for the generic `team` noun).
- Command names, flags, paths, config keys, file names, URLs, model IDs, API keys, scope
  tokens (`mcp:read`), enum/status codes, and code spans/backticked literals stay
  byte-identical and untranslated.
- Keep brands, feature names, and `Team` plan tier **Latin** — never transliterate `Radient`, `Team Bridge`, etc. into Devanagari (`रेडिएंट` forbidden). Tool names stay Latin.

## Kept-English technical list

- Shared technical/acronym set (kept Latin): `MCP`, `API`, `OAuth`, `SSO`, `SAML`, `SCIM`, `MFA`, `2FA`, `URL`, `JSON`, `SDK`, `CLI`, `JWT`, `CSV`, `PDF`, `Stripe`, `Google`, `Microsoft`, `GitHub`, `Slack`, `OpenAI`, `Anthropic` (plus `TUI`, `YAML`, `HTTP`, `GPU` where used).
- Also kept Latin: model IDs (`openai/gpt-…`), scope tokens (`mcp:read`, `openid`), header
  names (`Authorization`, `Bearer` scheme token), git/CLI subcommands, and environment
  variable names.
- **`Hosted MCP` (pinned ONE rule everywhere):** `MCP` stays Latin; `Hosted` translates
  naturally per locale (see glossary `Hosted MCP` row).
- **`API key` (pinned rule):** `API` always stays Latin; `key` translates per the glossary
  `API key` row (`clé API`, `clave de API`, `API密钥`, …).
- Kept Latin per core hi guide: `API`, `CLI`, `TUI`, `JSON`, `YAML`, `HTTP`, `URL` (plus shared tech acronyms `MCP`, `OAuth`, `SSO`, `MFA`, `2FA`).
- Settled loans in Devanagari: `टोकन` (token), `कैश` (cache), `फ़ाइल` (file), `फ़ोल्डर` (folder), `प्रॉम्प्ट` (prompt), `डिवाइस` (device), `नेटवर्क` (network), `मॉडल` (model), `एजेंट` (agent — core glossary pins `एजेंट`, NOT अभिकर्ता), `सत्र` (session — `सेशन` rejected as colloquial inconsistency), `कार्यक्षेत्र` (workspace — core glossary pinned term), `टीम` (generic team), `कौशल` (skill), `उपयोग` (usage), `लागत` (cost), `स्वीकृति` (approval — plural `स्वीकृतियाँ`), `उप-एजेंट` (subagent / child agent consistently — never split spellings), `सर्वर` (server), `रनटाइम` (runtime), `जॉब` (job), `क्रेडेंशियल` (credential — plural `क्रेडेंशियल्स`), `शेड्यूल` (schedule), `रिले` (relay), `संपीडन` (compaction).
- Monitor register split: stored monitor object → `मॉनिटर`; watching/monitoring activity → `निगरानी`; Latin tool name `monitor` stays Latin.

## Digits

- **Latin digits `0-9` in EVERY locale** (`hi` and `ur` included — Devanagari `०१२`, Urdu
  `۱۲۳`, and Arabic-Indic `٠١٢` digits are forbidden in strings). Never hardcode digits into
  prose that belong in `{count}`/`{n, number}` placeholders.
- Never hand-format numbers, currencies, or dates in strings. Call the formatter layer
  (`formatNumber`, `formatMoney`, `formatDate`, `formatTime`, `formatDateTime` from
  `@/i18n/format` or `useI18n()`): `ar` uses `localeForIntl("ar")` = `ar-u-nu-latn` so even
  `#` inside ICU plurals renders Latin `0-9` digits.
- - Latin digits `0-9` (Devanagari digits `०१२` deferred and forbidden in v1). `Intl` renders Indian grouping `12,34,567.5` and dates like `10 अक्टू॰ 2026`; am/pm suffix per formatter. `AI` stays Latin `AI` (higher recognition than `एआई`).

## Plurals

- `one` (0 and 1 per `Intl.PluralRules("hi")` — "0 फ़ाइल" is singular) and `other` (2+). Example: `{count, plural, one {# फ़ाइल} other {# फ़ाइलें}}`. Use natural plural/oblique forms (`सत्र` → `सत्रों` in oblique cases).

- Every `plural` ICU message MUST include `other` AND every category in
  `Intl.PluralRules(code).resolvedOptions().pluralCategories` (`check.mjs`
  enforces this mechanically and reports `invalid-plural-categories`).
- `#` renders the locale-formatted number (`Intl.NumberFormat(localeForIntl(code))`) —
  never pre-format or hand-write numbers inside branches.
- NEVER write `count === 1 ? ... : ...` ternaries in TSX/TS (banned by `docs/I18N.md`).

## RTL

- This locale is `dir="ltr"` (`I18nProvider` sets `<html dir="ltr">`).
- **Never insert manual bidi control characters** into translations: ALM `\u061C`,
  LRM `\u200E`, RLM `\u200F`, or isolates LRI/RLI/FSI/PDI `\u2066`–`\u2069`
  (storage stays logical order; `check.mjs` rejects them with `bidi-control`).
- Direction is applied by the platform, never inside string content:
  `<html lang dir>` from `I18nProvider` / server layout, `<bdi>` around interpolated
  user names/emails, `<code dir="ltr">` or `dir="ltr"` islands for commands, flags, paths,
  URLs, model IDs, scope tokens, and API keys, and CSS `unicode-bidi` where needed.
  Write placeholders as simple `{arg}` slots or `<tag>...</tag>` rich tags so inline LTR
  tokens can sit inside `<code>`/`<bdi>` islands.

## Width rules

- Web console budgets come from `width` in `src/i18n/catalogues/en/<ns>.context.json`
  plus the component's CSS budget — not terminal `maxCells` (core TUI cell budgets below
  are historical context only, never a reason to shorten web copy cryptically).
- Prefer a shorter idiomatic synonym over truncation, never truncation of the string in
  copy itself. Do NOT drop the noun that names what is loading/saving (keep the meaning
  complete and grammatical).
- Accessible names (`aria-label`, `sr-only` text) are announced by screen readers, not laid
  out visually — never shorten an `aria-label` to fit a visual box; completeness wins.
- - Devanagari conjuncts measure narrower in pixels than naive codepoint counts (e.g. conjunct clusters stack vertically); never cut a conjunct cluster in half with CSS `max-width` on individual characters — use normal ellipsis on the whole line plus generous line-height (`leading-relaxed` or `line-height >= 1.6`, never `leading-none`/`leading-tight` on multi-script text, so matras above/below the baseline like `ै`, `ी`, `ु` never clip).

## Punctuation & typography

- Quotes, dashes, ellipses: follow this guide's locale conventions inside prose; keep code spans/flags/paths byte-identical to English. Never change non-breaking spaces inside technical strings.
- - **Danda `।` (U+0964)** for full stops in prose sentences (never on short labels/buttons — short labels take no full stop); **Latin comma `,`**, `?` and `!` as-is; quotes **`“ ”`**; **NO space before danda `।` or comma `,`**. `hi` does not use Urdu `۔`/`،`.
  - Keep **nukta `़` (U+093C)** consistently in loan spellings (`फ़ाइल`, `ज़रूर`, `मुफ़्त`, `प्रोफ़ाइल`) — part of spelling, not decoration. Use standard conjunct spellings (`स्वीकृतियाँ`, `क्रेडेंशियल्स`, `त्र`); do NOT insert ZWJ/ZWNJ (`\u200D`/`\u200C`) where Devanagari orthography does not require them. Code spans, flags, paths stay byte-identical Latin half-width.

## Plural & placeholder validation (enforced by `scripts/i18n/check.mjs`)

- Argument names (`{name}`, `{count}`) must match English as a SET — reorder freely
  for target grammar, never rename, drop, or invent placeholders. `#` is ICU pound,
  not an argument.
- Rich `<tag>...</tag>` names must match English tag names and wrap non-empty content.
- `select` blocks must include every option key present in English (including `other`).
- Strings must be valid NFC Unicode with no manual bidi control characters.
- Identical-to-English values longer than 3 chars with spaces fail `untranslated-identical`
  unless explicitly reasoned in the validator's allowlist.

## Appendix — verbatim Local Operator core style guide (carried over)

> Source: `local-operator/i18n/style-guides/hi.md`. Every linguistic, formality,
> kept-English, orthography, punctuation, and plural rule above and below applies.
> Where the core text mentions TUI `maxCells` / `PERSIST_HINT` / `/help` cell budgets or
> CLI-only flags, the **web Width rules** section above governs console layout instead;
> the linguistic terms, kept-English decisions, and punctuation rules remain binding.
> Core `glossary.md` §1 names (`Local Operator`, `lop`) are kept when cited as upstream
> names, but this product's console brand is `Radient Console` per §1 of our glossary.

# Style guide — Hindi (`hi`)

Read with `i18n/glossary.md`; everything here is hi-specific and binding for
translators and the auditor.

## Formality & tone

- Address: **आप** — the standard polite register; तुम / तू never appear in
  product copy.
- Terse; everyday standard Hindi. Prefer common Hindi words over heavy
  Sanskritisation; where an English loan is the living term (टोकन, कैश,
  फ़ाइल), keep it rather than inventing a stilted native form.
- Commands use the polite imperative: "सहेजें", "फिर से शुरू करें",
  "हटाएँ", "रद्द करें".
- "कृपया" only where the English says "please"; no "!"; no padding
  honorifics ("माननीय उपयोगकर्ता" never).
- Keep nukta consistently (फ़, ज़, ड़) — it is part of the spelling, not
  decoration.

## Product-name policy

- Keep Latin as-is: `lop`, commands, `--flags`, paths, config keys, product
  names, tool names (glossary §1) — never transliterated into Devanagari.
- Kept-Latin: API, CLI, TUI, JSON, YAML, HTTP, URL.
- Settled loans in Devanagari: टोकन, कैश, फ़ाइल, फ़ोल्डर, प्रॉम्प्ट,
  डिवाइस, नेटवर्क.
- Prefer the settled Hindi term where one exists: सर्वर, उपयोग (usage),
  लागत (cost), कार्यक्षेत्र (workspace), टीम (team), कौशल (skill).

## Locale calls (hi)

- session → सत्र (standard; "सेशन" rejected as colloquial inconsistency)
- wake → जागृति for the noun label; verb forms inside sentences ("10 बजे
  जागेगा"). The wave that first translates `wake` strings records the final
  call here if it diverges.
- tool trace → ट्रेस · transcript → ट्रांसक्रिप्ट
- approvals → स्वीकृतियाँ (singular स्वीकृति) · schedule → शेड्यूल
- relay → रिले · compaction → संपीडन (संदर्भ संपीडन)
- Wave-3 endorsed calls: runtime → रनटाइम · catch-up → कैच-अप · job → जॉब
- credentials → क्रेडेंशियल (plural क्रेडेंशियल्स) · embedded → अंतर्निहित
- mesh → मेश · surface → सरफ़ेस · manager → मैनेजर · hints → संकेत ·
  hotkeys → हॉटकीज़
- child (agent) and subagent → उप-एजेंट consistently; the earlier child-only
  transliteration was abandoned during settings polish, not kept as an exception.
- monitor as a stored object → मॉनिटर; watching/monitoring as an activity →
  निगरानी. This deliberate noun/activity register split does not change the
  Latin tool name `monitor` (glossary §1).

## Plurals

- Categories: `one` / `other` — and `one` covers **0 and 1**: "0 फ़ाइल" is
  singular. Example: `{count, plural, one {# फ़ाइल} other {# फ़ाइलें}}`
- Use the natural plural (फ़ाइल → फ़ाइलें, सत्र → सत्रों in oblique cases).

## Numbers, dates, digits

- Latin digits in v1 (§2.8) — Devanagari digits (०१२…) are deferred and
  recorded here as revisitable without code.
- Never hand-written — the formatter renders "12,34,567.5" (Indian grouping)
  and dates "10 अक्टू॰ 2026"; am/pm suffix per the formatter.

## Width rules

- Devanagari measures optimistically (conjuncts: क्षत्रिय 8→5 cells); budget
  with `cell_len`, not code points, and stay within `maxCells`.
- Budgets: `maxCells` from the en sidecar; pinned: PERSIST_HINT 42/43 cells,
  tip pool 59, `/help` ≈ 55.
- Prefer a shorter idiomatic wording over truncation.

## Punctuation & typography

- Danda । for full stops in prose; ? and ! as-is; comma ,; quotes “ ”.
- Code spans, flags, paths stay byte-identical — Latin, half-width.
- Use standard conjunct spellings; do not insert ZWJ/ZWNJ where the
  orthography does not require them.

# Style guide — Urdu (`ur`) — RTL locale

Read with `i18n/glossary.md` and `docs/I18N.md`. Everything here is binding for `ur` translators and auditors. Runtime locale code: `ur` (`dir: "rtl"`).

## Formality

- Address: **`آپ`** — standard polite address in Urdu software. `تم` (intimate) and `تو` (blunt) NEVER appear in product copy.
- Terse natural Urdu: not Hindi-ised (use `ترتیبات` settings, `استعمال` usage, `محفوظ کریں` save) and not over-Persianised/archaic (`انتحاب فرمائیں` avoided; use `منتخب کریں`).
- Respectful imperatives: `محفوظ کریں`, `دوبارہ کوشش کریں`, `منسوخ کریں`. `براہ کرم` only where English says "please"; no `!`; no honorific padding. Urdu drops possessive pronouns naturally (`آپ کا` used sparingly).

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
- Keep brands, feature names, `Team` tier, `lop`, commands, flags, paths, config keys, identifiers **Latin, untransliterated** — never wrap them in Urdu punctuation or reorder them (`I18nProvider` and `<bdi>`/`<code dir="ltr">` handle isolation).
- macOS UI labels stay English verbatim (macOS ships no Urdu UI: `System Settings`, `Privacy & Security`, `Allow`, `Always Allow`, `Keychain Access`) with an optional Urdu gloss in brackets, never replacing the label. `ترتیبات` rule is for Radient's own settings.

## Kept-English technical list

- Shared technical/acronym set (kept Latin): `MCP`, `API`, `OAuth`, `SSO`, `SAML`, `SCIM`, `MFA`, `2FA`, `URL`, `JSON`, `SDK`, `CLI`, `JWT`, `CSV`, `PDF`, `Stripe`, `Google`, `Microsoft`, `GitHub`, `Slack`, `OpenAI`, `Anthropic` (plus `TUI`, `YAML`, `HTTP`, `GPU` where used).
- Also kept Latin: model IDs (`openai/gpt-…`), scope tokens (`mcp:read`, `openid`), header
  names (`Authorization`, `Bearer` scheme token), git/CLI subcommands, and environment
  variable names.
- **`Hosted MCP` (pinned ONE rule everywhere):** `MCP` stays Latin; `Hosted` translates
  naturally per locale (see glossary `Hosted MCP` row).
- **`API key` (pinned rule):** `API` always stays Latin; `key` translates per the glossary
  `API key` row (`clé API`, `clave de API`, `API密钥`, …).
- Kept-Latin acronyms half-width and undeclined: `API`, `CLI`, `TUI`, `JSON`, `YAML`, `HTTP`, `URL`, plus `MCP`, `OAuth`, `SSO`.
- Settled loanwords take **Urdu script**: `سیشن` (session — NEVER `نشست`, which means a meeting), `ٹوکن` (token), `فائل` (file), `ریموٹ` (remote), `ورک اسپیس` (workspace), `ٹرانسکرپٹ`, `ٹریس` (tool trace), `ڈیوائس`, `ایجنٹ` (agent), `ٹول` (tool), `ماڈل` (model), `اسکوپ` (scope), `ایپ` (application). Prefer settled Urdu where it exists: `ترتیبات` (settings), `محفوظ کریں` (save), `استعمال` (usage), `منظوری` (approval — plural `منظوریاں`, approvals `منظوریاں`), `کردار` (role), `ٹیم` (generic team), `ٹنل` (tunnel), `روٹنگ` (routing), `مہارت` (skill), `پروفائل` (profile), `ڈومین` (domain), `ڈاؤن لوڈ کریں` (download — Pakistani Urdu UI standard).

## Digits

- **Latin digits `0-9` in EVERY locale** (`hi` and `ur` included — Devanagari `०१२`, Urdu
  `۱۲۳`, and Arabic-Indic `٠١٢` digits are forbidden in strings). Never hardcode digits into
  prose that belong in `{count}`/`{n, number}` placeholders.
- Never hand-format numbers, currencies, or dates in strings. Call the formatter layer
  (`formatNumber`, `formatMoney`, `formatDate`, `formatTime`, `formatDateTime` from
  `@/i18n/format` or `useI18n()`): `ar` uses `localeForIntl("ar")` = `ar-u-nu-latn` so even
  `#` inside ICU plurals renders Latin `0-9` digits.
- - Latin digits `0-9` only (Urdu digits `۱۲۳` forbidden). `Intl` renders `1,234.5` and dates with Latin digits; am/pm suffix per formatter.

## Plurals

- `one` (1 only) and `other` (0 and 2+ per `Intl.PluralRules("ur")` — `0` selects `other`). Example: `{count, plural, one {# فائل} other {# فائلیں}}`. Some English loanwords stay invariant in plural (`سیشن`), inflect native nouns where natural (`فائل` → `فائلیں`).

- Every `plural` ICU message MUST include `other` AND every category in
  `Intl.PluralRules(code).resolvedOptions().pluralCategories` (`check.mjs`
  enforces this mechanically and reports `invalid-plural-categories`).
- `#` renders the locale-formatted number (`Intl.NumberFormat(localeForIntl(code))`) —
  never pre-format or hand-write numbers inside branches.
- NEVER write `count === 1 ? ... : ...` ternaries in TSX/TS (banned by `docs/I18N.md`).

## RTL

- **`dir="rtl"` on `<html>` and mirrored layout.** Full web mirroring — core TUI "layout stays LTR, best-effort" stance is for terminals ONLY and is **superseded on web**: flex/grid direction, `start`/`end` alignment, and borders mirror.
- Use **CSS logical properties/utilities** (`ms-*`/`me-*`, `ps-*`/`pe-*`, `start-*`/`end-*`, `text-start`/`text-end`) — never hardcode physical `ml`/`mr`/`left`/`right` for layout that must mirror. Directional icons (back/forward chevrons) mirror (`rtl:rotate-180` or logical equivalents); universal media/play icons do not.
- `I18nProvider` sets `document.documentElement.lang` and `dir="rtl"` from the manifest; `LanguageSwitcher` items carry `lang="ur" dir="rtl"` spans so اردو renders RTL inside the dropdown regardless of surrounding page language.
- **Fonts & line-height:** Urdu is rendered in **Nastaliq** (Noto Nastaliq Urdu / DecoType Nastaliq) where loaded or in the user's system Arabic-script UI font. Nastaliq flows diagonally with tall ascenders and deep descenders: **use generous line-height (`line-height` `1.9`–`2.2`, e.g. `leading-loose` or custom `[line-height:2]` on Urdu prose, never `leading-none` or `leading-tight`)** and avoid fixed single-line heights with `overflow-hidden` that clip Nastaliq baselines. Prefer clean Naskh-friendly sizing for dense table cells and give rows extra vertical padding.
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
- - Arabic-script words are compact horizontally (~1 unit per character visually, but Nastaliq spreads diagonally and stacks vertically) — keep labels short for mirrored nav items and budget extra vertical room for descenders.

## Punctuation & typography

- Quotes, dashes, ellipses: follow this guide's locale conventions inside prose; keep code spans/flags/paths byte-identical to English. Never change non-breaking spaces inside technical strings.
- - **Orthography — CRITICAL (lint-enforced by `check.mjs` `ur-arabic-orthography`):**
    - Urdu kaf **`ک` (`U+06A9`)** and gaf `گ` (`U+06AF`) — NEVER Arabic kaf **`ك` (`U+0643`)** (`ک` U+06A9 in `اکاؤنٹ`, `کنکشن`, `کلید`).
    - Urdu yeh **`ی` (`U+06CC`)** in ALL positions and **`ے` (`U+06D2`)** for final `-e` sound — NEVER Arabic yeh **`ي` (`U+064A`)** (`ی` U+06CC in `ایجنٹ`, `بیلنس`, `ادائیگی`). Use `ہ` (`U+06C1`) for he and `ھ` (`U+06BE`) for do-chashmi he, `ہ` not Arabic `ه` (`U+0647`), and retroflex `ٹ ڈ ڑ ں` never replaced by `ت د ر ن`. Normalize NFC.
  - Urdu punctuation: `۔` full stop (U+06D4, never Hindi `।`), `،` comma, `؟` question mark, `؛` semicolon; quotes `“ ”`. Do not use Arabic-only sign shapes that break Urdu reading. Latin punctuation stays inside code spans, flags, and numbers (`1,234.5`).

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

> Source: `local-operator/i18n/style-guides/ur.md`. Every linguistic, formality,
> kept-English, orthography, punctuation, and plural rule above and below applies.
> Where the core text mentions TUI `maxCells` / `PERSIST_HINT` / `/help` cell budgets or
> CLI-only flags, the **web Width rules** section above governs console layout instead;
> the linguistic terms, kept-English decisions, and punctuation rules remain binding.
> Core `glossary.md` §1 names (`Local Operator`, `lop`) are kept when cited as upstream
> names, but this product's console brand is `Radient Console` per §1 of our glossary.

# Style guide — Urdu (`ur`) — the RTL locale

Read with `i18n/glossary.md`; everything here is ur-specific and binding for
translators and the auditor. This locale carries the RTL pass — read the
RTL & bidi section before translating a single string.

## Formality & tone

- Address: **آپ** — recorded decision: the standard polite address in Urdu
  software; "تم" (intimate) and "تو" (blunt) never appear in product copy,
  however terse the string.
- Terse; natural Urdu — not Hindi-ised (use Urdu vocabulary: ترتیبات،
  استعمال، محفوظ کریں) and not over-Persianised (everyday educated register).
- Commands use the respectful imperative: "محفوظ کریں", "دوبارہ کوشش کریں",
  "منسوخ کریں".
- "براہ کرم" only where the English says "please"; no "!"; no padding
  honorifics.

## Product-name policy

- Keep Latin as-is, untransliterated: `lop`, commands, `--flags`, paths,
  config keys, product names, tool names (glossary §1). Never wrap them in
  Urdu punctuation or reorder them.
- Kept-Latin acronyms stay half-width and undeclined: API, CLI, TUI, JSON,
  YAML, HTTP, URL.
- Settled loanwords take Urdu script: سیشن، ٹوکن، فائل، ریموٹ، ورک اسپیس.
- Prefer the settled Urdu term where one exists: ترتیبات (settings), محفوظ
  کریں (save), استعمال (usage).
- macOS UI labels stay in English, verbatim: macOS ships no Urdu UI, so the
  user sees English labels on screen (System Settings, Privacy & Security,
  Screen & System Audio Recording, "Allow", "Always Allow", Keychain Access).
  An Urdu gloss may follow in brackets, never replace the label. (Recorded
  from the `cli.permissions` round-1 audit, finding U3.) The ترتیبات rule
  above is for Local Operator's own settings, not the macOS app.

## Locale calls (ur)

- session → سیشن (software loanword; نشست means a meeting — do not use it)
- wake → بیداری for the noun label; verb forms inside sentences ("10 بجے
  جاگے گا"). The wave that first translates `wake` strings records the final
  call here if it diverges.
- tool trace → ٹریس · transcript → ٹرانسکرپٹ
- approvals → منظوریاں (singular منظوری) · schedule → شیڈول
- relay → ریلے · workspace → ورک اسپیس

## Plurals

- Categories: `one` / `other`. Example: `{count, plural, one {# فائل} other {# فائلیں}}`
- Some English loanwords stay invariant in the plural (سیشن) — acceptable
  where it reads naturally; otherwise inflect (فائل → فائلیں).

## Numbers, dates, digits

- Latin digits in v1 (§2.8) — Urdu digits (۱۲۳) are deferred and recorded
  here as revisitable without code.
- Never hand-written — the formatter renders "1,234.5" and dates
  "10 اکتوبر، 2026"; am/pm suffix per the formatter.

## RTL & bidi

- Storage is logical order. The render layer wraps each translated string in
  FSI/PDI isolation (zero width) — **do not insert manual bidi control
  characters (RLM/LRM/FSI/PDI) into translations**; they are double-applied.
- LTR islands: code spans, paths, commands, diffs and terminal output stay
  byte-identical Latin; a string that is mostly an LTR token keeps the
  source's order.
- TUI stance: layout stays LTR, `ur` ships best-effort — correct on
  bidi-capable terminals (iTerm2 3.7+), legible-but-unordered elsewhere;
  documented on the locale picker row. This is a known degraded stance, not a
  translation defect — never "fix" a string to compensate.
- Web/Electron/RN mirror fully (`dir=rtl`, logical properties); the strings
  are the same ones.
- Fonts: Nastaliq (Noto Nastaliq / DecoType) — the TUI inherits the user's
  terminal font; glyph shaping is the terminal's job, not the copy's.

## Width rules

- Arabic-script text measures ≈ one cell per character (measured: 14→14);
  FSI/PDI cost 0 cells. Keep within `maxCells`; prefer short.
- Budgets: `maxCells` from the en sidecar; pinned: PERSIST_HINT 42/43 cells,
  tip pool 59, `/help` ≈ 55.
- Recorded width exception: relay.health.reconnecting reads «پھر منسلک ہو رہا»
  — the consistent «دوبارہ منسلک ہو رہا» (relay.chrome.link.*) is 19 cells
  against the 16-cell cap; «پھر» before a verb reads "again", and dropping
  «ہے» matches the sibling «جواب نہیں دے رہا». Revisit only with a budget
  change.
- Recorded width exception: `cli.services_status` in this wave:
  `serve_linger_required` reads 89, `restart_supervision_limit` 81 and
  `unsupervised_unknown` 80 cells with `rich.cells.cell_len` against the 80/78
  status budget. Recorded rather than shortened: the LTR islands (`loginctl
  enable-linger`, `lop services restart`) stay byte-identical and cannot be
  abbreviated; the 80-cell break lands inside the interpolated install command,
  which is a renderer concern, not a wording one.

## Punctuation & typography

- Urdu punctuation: ۔ full stop, ، comma, ؟ question mark, ؛ semicolon,
  quotes “ ”. Do not use Hindi (।) or Arabic-only signs.
- Latin punctuation stays Latin inside code spans, flags and numbers
  ("1,234.5"); code spans/flags/paths stay byte-identical.

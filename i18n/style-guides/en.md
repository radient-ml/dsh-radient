# Style guide — English (`en`) — source locale

Read with `i18n/glossary.md` and `docs/I18N.md`. Everything here is binding for `en` translators and auditors. Runtime locale code: `en` (`dir: "ltr"`).

## Formality

- Address: second person sparingly ("you" only when the user must act; otherwise state the fact).
- Tone: terse, direct, problem-first. Sentence case for sentences and labels; deliberate lowercase fragments allowed where established ("save on request"). Never Title Case. No marketing adjectives ("seamless", "powerful"), no exclamation marks, no "please" outside genuinely blocking dialogs, no "successfully" ("Saved", not "Successfully saved").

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
- Source locale: `en` copy is the reference spelling for every term another guide translates or keeps in English.

## Kept-English technical list

- Shared technical/acronym set (kept Latin): `MCP`, `API`, `OAuth`, `SSO`, `SAML`, `SCIM`, `MFA`, `2FA`, `URL`, `JSON`, `SDK`, `CLI`, `JWT`, `CSV`, `PDF`, `Stripe`, `Google`, `Microsoft`, `GitHub`, `Slack`, `OpenAI`, `Anthropic` (plus `TUI`, `YAML`, `HTTP`, `GPU` where used).
- Also kept Latin: model IDs (`openai/gpt-…`), scope tokens (`mcp:read`, `openid`), header
  names (`Authorization`, `Bearer` scheme token), git/CLI subcommands, and environment
  variable names.
- **`Hosted MCP` (pinned ONE rule everywhere):** `MCP` stays Latin; `Hosted` translates
  naturally per locale (see glossary `Hosted MCP` row).
- **`API key` (pinned rule):** `API` always stays Latin; `key` translates per the glossary
  `API key` row (`clé API`, `clave de API`, `API密钥`, …).
- `en` is the source; write `Token`/`API key` per English conventions and glossary English references.

## Digits

- **Latin digits `0-9` in EVERY locale** (`hi` and `ur` included — Devanagari `०१२`, Urdu
  `۱۲۳`, and Arabic-Indic `٠١٢` digits are forbidden in strings). Never hardcode digits into
  prose that belong in `{count}`/`{n, number}` placeholders.
- Never hand-format numbers, currencies, or dates in strings. Call the formatter layer
  (`formatNumber`, `formatMoney`, `formatDate`, `formatTime`, `formatDateTime` from
  `@/i18n/format` or `useI18n()`): `ar` uses `localeForIntl("ar")` = `ar-u-nu-latn` so even
  `#` inside ICU plurals renders Latin `0-9` digits.
- - English grouping `1,234.5`, 12-hour clock AM/PM by `Intl` defaults (`en`). `…` (U+2026) for prose ellipsis (`...` only inside code-like enumerations); straight quotes `'`/`"` and apostrophes in `en` source (translators localize quotes per target guide); em dash `" — "` with spaces.

## Plurals

- `one` (1) and `other` (0, 2, …). Example: `{count, plural, one {# item} other {# items}}`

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
- - `en` is the width baseline for web buttons, badges, and table columns; keep labels 1–3 words where possible.

## Punctuation & typography

- Use straight quotes and apostrophes in `en` source strings (`'` / `"`), `…` for prose ellipsis (U+2026), and em dash ` — ` with spaces.
- - Full stops end complete sentences; no full stop on short labels, buttons, or fragments.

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

> Source: `local-operator/i18n/style-guides/en.md`. Every linguistic, formality,
> kept-English, orthography, punctuation, and plural rule above and below applies.
> Where the core text mentions TUI `maxCells` / `PERSIST_HINT` / `/help` cell budgets or
> CLI-only flags, the **web Width rules** section above governs console layout instead;
> the linguistic terms, kept-English decisions, and punctuation rules remain binding.
> Core `glossary.md` §1 names (`Local Operator`, `lop`) are kept when cited as upstream
> names, but this product's console brand is `Radient Console` per §1 of our glossary.

# Style guide — English (`en`) — the source locale

The `en` catalogue is the source every other locale renders from. This guide
fixes its voice and its mechanics so translations inherit intent, not
accidents. Translators: read this to understand what the English means — you
do not translate into `en`.

## Voice & tone

- Terse, direct, problem-first. A short sentence beats a smooth one.
- No marketing adjectives ("seamless", "powerful"), no exclamation marks, no
  "please" outside dialogs that genuinely block the user.
- Sentence case for sentences and labels; deliberate lowercase for fragments
  and status/choice text ("save on request", "show it", "auto"). Never Title
  Case. Do not "fix" a deliberate lowercase fragment into a sentence — the
  lowercase-leaning is a stylistic device translators are asked to *adapt*,
  not to copy literally into locales that capitalise sentences.
- Second person only when the user must act ("Edit it here"); otherwise state
  the fact ("A config write tightens every running session").
- Say what happened and what to do; no "successfully" ("Saved", not
  "Successfully saved").

## Mechanics (contract, not style)

- One message = one complete unit. Never concatenate fragments at a call site;
  if parts must join, make one message with placeholders.
- ICU subset only: `{name}`, `{n, plural, …}`, `{n, select, …}`, number/date
  formatting via the formatter layer — never hand-format numbers, dates or
  times into a string (glossary §3).
- Placeholders lower_snake (`{count}`, `{model}`). Editing a message without
  needing to? Don't — any edit changes the source hash and voids every
  locale's ledger freshness for that namespace. Queue copy edits; don't churn
  messages mid-wave.
- Width-sensitive strings record `maxCells` in the en context sidecar
  (`catalogues/en/<ns>.context.json`). The three pinned budgets (PERSIST_HINT
  42/43 cells, tip pool 59, `/help` ~55) are hard.
- Straight quotes and apostrophes in en copy; `…` for prose ellipsis (`...`
  only inside code-ish enumerations like `(a, b, ...)`); em dash " — " with
  spaces.

## Product-name policy

- Source locale: kept-English is everything, by definition — en copy is the
  reference spelling for every term another guide records as kept-English.
- The classes that never translate anywhere are glossary §1's ("Local
  Operator", `lop`, tool names, `--flags`, config keys, paths, identifiers).

## Plurals

- Categories: `one` (1) / `other` (0, 2, …). Example:
  `{count, plural, one {# session} other {# sessions}}`
- Never hand-roll `count == 1 else` at a call site — every count goes
  through a plural message; `#` renders the formatted number.

## Numbers, dates, digits

- Never hand-written — the formatter renders "1,234.5", and dates
  "Oct 10, 2026"; 12-hour clock with AM/PM ("2:30 PM").
- Digits: Latin.

## Punctuation

- Full stops end sentences; no full stop on labels or fragments.
- Backticked literals (commands, flags, keys, paths) stay byte-identical in
  every locale and are never translated.
- Keep terminology to this repo's glossary — a new concept needs a glossary
  row before it ships in copy.

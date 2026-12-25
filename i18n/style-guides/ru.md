# Style guide — Russian (`ru`)

Read with `i18n/glossary.md` and `docs/I18N.md`. Everything here is binding for `ru` translators and auditors. Runtime locale code: `ru` (`dir: "ltr"`).

## Formality

- Address: **`вы` lowercase mid-sentence** ("вы можете" — capital `Вы` is letter-writing register and forbidden; `ты` never).
- Prefer impersonal constructions where English allows (`Сессия сохранена`, `Не удалось подключиться` over `Мы сохранили вашу сессию`). Action labels use **infinitive** (`Сохранить`, `Продолжить`, `Отмена`); terse status fragments lowercase.
- No `Пожалуйста` unless English says "please", no `!`, sentence case, never Title Case, no `Уважаемый пользователь` padding.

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
- Brands never inflected and never transliterated (`в Radient Console` — restructure to keep Latin `Radient Console` after a preposition without case ending on the Latin token, e.g. `в приложении Radient Console`).

## Kept-English technical list

- Shared technical/acronym set (kept Latin): `MCP`, `API`, `OAuth`, `SSO`, `SAML`, `SCIM`, `MFA`, `2FA`, `URL`, `JSON`, `SDK`, `CLI`, `JWT`, `CSV`, `PDF`, `Stripe`, `Google`, `Microsoft`, `GitHub`, `Slack`, `OpenAI`, `Anthropic` (plus `TUI`, `YAML`, `HTTP`, `GPU` where used).
- Also kept Latin: model IDs (`openai/gpt-…`), scope tokens (`mcp:read`, `openid`), header
  names (`Authorization`, `Bearer` scheme token), git/CLI subcommands, and environment
  variable names.
- **`Hosted MCP` (pinned ONE rule everywhere):** `MCP` stays Latin; `Hosted` translates
  naturally per locale (see glossary `Hosted MCP` row).
- **`API key` (pinned rule):** `API` always stays Latin; `key` translates per the glossary
  `API key` row (`clé API`, `clave de API`, `API密钥`, …).
- Kept Latin undeclined per core ru guide: `API`, `CLI`, `TUI`, `JSON`, `YAML`, `HTTP`, `URL`, `GPU` plus wave-2 set `endpoint`, `extra` (pip extras), `merge`/`pull`/`push`/`commit` (git ops — inflect Russian verbs around them, never inside the Latin token), `shell`, `cmux`.
- Established Cyrillic loans: `промпт`, `токен` (`token` IS translated to Cyrillic `токен` — not kept Latin), `кэш`, `коммит`. Prefer Russian: `сервер`, `файл`, `папка`, `сеть`, `настройки`, `устройство`, `стоимость`, `команда` (generic team).
- Core locale calls: `session` → `сессия` (feminine — inflect `сессии`/`сессию`/`сессий`), `approvals` → `одобрения` (`approval` = `одобрение` — NEVER `подтверждения` which means confirmations), `schedule` → `расписание`, `member` → `участник` (`пиры` only for mesh peers), `credentials` → `учётные данные` (`секрет` reserved for stored secret), `job` → `задание` (`задача` kept free for todos), `runtime` → `рантайм` (inflected), `skill` → `навык`, `fork` noun → `Форк` / verb `ответвить`. Do not render "slice" as `срез` (use `часть`/`раздел`).

## Digits

- **Latin digits `0-9` in EVERY locale** (`hi` and `ur` included — Devanagari `०१२`, Urdu
  `۱۲۳`, and Arabic-Indic `٠١٢` digits are forbidden in strings). Never hardcode digits into
  prose that belong in `{count}`/`{n, number}` placeholders.
- Never hand-format numbers, currencies, or dates in strings. Call the formatter layer
  (`formatNumber`, `formatMoney`, `formatDate`, `formatTime`, `formatDateTime` from
  `@/i18n/format` or `useI18n()`): `ar` uses `localeForIntl("ar")` = `ar-u-nu-latn` so even
  `#` inside ICU plurals renders Latin `0-9` digits.
- - `Intl` renders grouping `1 234,5` (NBSP) and decimal comma, dates `10 окт. 2026 г.`, 24-hour times.

## Plurals

- `one` (1, 21, 31…), `few` (2–4, 22–24…), `many` (0, 5–20, 25–30…), `other` (fractions) — all four required by `check.mjs` (`other` always present). Numbers govern case: check every branch (`1 сессия`, `2 сессии`, `5 сессий`, `21 сессия`). Example: `{count, plural, one {# сессия} few {# сессии} many {# сессий} other {# сессии}}`.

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
- - Russian runs roughly **20–30% longer than English**. Standard abbreviations (`мин`, `сек`) beat truncation; never cut words mid-sentence or drop case agreement.

## Punctuation & typography

- Quotes, dashes, ellipses: follow this guide's locale conventions inside prose; keep code spans/flags/paths byte-identical to English. Never change non-breaking spaces inside technical strings.
- - Quotes: **`«ёлочки»`** in prose with **`„лапки“`** nested inside them. Em dash `" — "` with spaces; ellipsis `…`; **no extra typographic space before `: ; ! ?`** (unlike French). Code spans, flags, paths stay byte-identical Latin.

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

> Source: `local-operator/i18n/style-guides/ru.md`. Every linguistic, formality,
> kept-English, orthography, punctuation, and plural rule above and below applies.
> Where the core text mentions TUI `maxCells` / `PERSIST_HINT` / `/help` cell budgets or
> CLI-only flags, the **web Width rules** section above governs console layout instead;
> the linguistic terms, kept-English decisions, and punctuation rules remain binding.
> Core `glossary.md` §1 names (`Local Operator`, `lop`) are kept when cited as upstream
> names, but this product's console brand is `Radient Console` per §1 of our glossary.

# Style guide — Russian (`ru`)

Read with `i18n/glossary.md`; everything here is ru-specific and binding for
translators and the auditor.

## Formality & tone

- Address: **вы** — lowercase "вы" mid-sentence ("Вы" capitalised is
  letter-writing register; do not use it). Recorded decision: a professional
  tool for a mixed audience; "ты" reads over-familiar for work software.
- Prefer impersonal constructions where the English allows: "Сессия
  сохранена", "Не удалось подключиться" beat "Мы сохранили вашу сессию".
- Action labels: infinitive — "Сохранить", "Продолжить", "Отмена" (standard
  ru UI convention).
- Terse; no "Пожалуйста" unless the English says "please"; no "!"; sentence
  case. Never Title Case.
- Do not add politeness padding ("Уважаемый пользователь") — the source never
  has it.

## Product-name policy

- Keep exactly as in glossary §1: Local Operator, `lop`, tool names,
  `--flags`, config keys, paths, identifiers.
- Kept-Latin: API, CLI, TUI, JSON, YAML, HTTP, URL, GPU — as-is, undeclined.
- Established transliterations live in Cyrillic: промпт, токен, кэш, коммит.
- Prefer Russian where settled: сервер, файл, папка, сеть, настройки,
  устройство, стоимость, команда (team).

## Locale calls (ru)

- session → сессия (feminine; inflect: сессии / сессию / сессий)
- wake → пробуждение ("пробуждения по расписанию")
- tool trace → трассировка · transcript → транскрипт
- approvals → одобрения — do not confuse with подтверждения (confirmations).
- schedule → расписание; one scheduled item reads "запланированный промпт".
- relay → ретранслятор · usage → использование · cost → стоимость

## Plurals (critical — the category set is bigger here)

- Categories: `one` (1, 21, 31…), `few` (2-4, 22-24…), `many` (0, 5-20,
  25-30…), `other` (fractions). All four are allowed; `other` is required.
- Example: `{count, plural, one {# сессия} few {# сессии} many {# сессий} other {# сессии}}`
- Numbers govern case — check every branch: "1 сессия", "2 сессии", "5
  сессий". Get the genitive right in `few` and `many`.

## Numbers, dates, digits

- Never hand-written — the formatter renders "1 234,5" (NBSP grouping) and
  dates "10 окт. 2026 г."; 24-hour times.
- Digits: Latin (v1). Decimal comma.

## Width rules

- ru runs roughly 20-30% longer than en. Tighten; standard abbreviations
  ("мин", "сек" are conventional; "настр." only if a wave records it) beat
  truncation. Never truncate.
- Budgets: `maxCells` from the en sidecar; pinned: PERSIST_HINT 42/43 cells,
  tip pool 59, `/help` ≈ 55.
- Recorded width exception: `cli.services_status` in this wave:
  `serve_linger_required` measures 97 and `restart_supervision_limit` 84 cells
  with `rich.cells.cell_len` against the 80/78 status budget.
  `unsupervised_unknown` measures 74 and FITS, so it is not covered here.

## Punctuation & typography

- Quotes: «ёлочки» in prose, „лапки“ nested inside them.
- Em dash " — " with spaces; ellipsis …; no typographic spacing before
  : ; ! ? (unlike French).
- Code spans, flags, paths stay byte-identical — Latin, undeclined.

## Wave-2 recorded calls (2026-10-11)

Recorded after the ru wave passed audit; every call below was audited in the
catalogues before landing here.

- runtime → «рантайм» (Cyrillic transliteration — inflects: «до следующего
  рантайма»). catch-up → «наверстывание». job → «задание» (background job →
  «фоновое задание»; keeps «задача» free for todos, aligning with the
  wire.settings «Max background jobs» copy).
- credentials → «учётные данные» (settled over «идентификаторы»: those are
  *identifiers*; keep «секрет» for the stored secret itself).
- Kept Latin, undeclined: `endpoint`, `extra` (pip extras), `merge` / `pull` /
  `push` / `commit` (git/hub operations), `shell`, `cmux`.
- Fork vocabulary: «Форк» as the noun/UI entity (fork.title, welcome cites);
  «ответвить» / «ветка» for the action sense.
- Do not render "slice" as «срез» — use «часть» / «раздел» / «подсистема»
  (the calque was rejected in wave-2 review).
- Roll terminology (S3b, wave-2 delta): «раскатка» (noun) / «раскатывать»
  (verb) for the mesh rollout; «участник» for member (keep «пиры» for
  peers); «право `update`» for the grant; «в простой» for idle.
- Recorded width exception: `tui.welcome.tip.cmux` renders «пространство или
  поверхность» — «рабочее» is dropped because the full term cannot fit the
  57/59-cell tip pool alongside the cite; accepted by the wave-2 audit.
  Revisit only with a budget change.
- Recorded budget exception (notifications inbox, wave 3): `filter_unread`
  keeps «новые» and `seen_in_chat` keeps «было в чате». «непрочитанные» (13
  cells) and «видели в чате» (13) each exceed their slot, and no compliant
  synonym is both accurate and shorter. The two slots are not the same kind of
  thing: `filter_unread`'s 8 cells are the page header's read-filter segment,
  while `seen_in_chat`'s 12 are a row chip, which is absorbed by the title
  column and drops wholesale at 43/44 columns on its own — 48/49 when the
  priority chip is also painted. So the copy wins in both cases and the budgets
  are recorded here rather than silently widened.

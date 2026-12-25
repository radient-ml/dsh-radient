# Style guide — Spanish (`es`) — neutral Spanish

Read with `i18n/glossary.md` and `docs/I18N.md`. Everything here is binding for `es` translators and auditors. Runtime locale code: `es` (`dir: "ltr"`).

## Formality

- Address: **`tú`** ("tu sesión", "puedes") — NEVER `usted` (enterprise/customer-service register) and never `vosotros`.
- Neutral Spanish: `archivo` (not `fichero`), `computadora`/`PC` (broad across Spain and LatAm; avoid region-marked `ordenador`/`celular`/`móvil` splits).
- Action labels use the **infinitive**: `Guardar`, `Reanudar`, `Cancelar`, `Descargar`. Terse statuses (`Guardado`, not `La sesión se ha guardado correctamente`), no `!`, sentence case (fragments lowercase `guardado automático`), never Title Case.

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
- Brands and plan tier `Team` stay Latin per shared rules.

## Kept-English technical list

- Shared technical/acronym set (kept Latin): `MCP`, `API`, `OAuth`, `SSO`, `SAML`, `SCIM`, `MFA`, `2FA`, `URL`, `JSON`, `SDK`, `CLI`, `JWT`, `CSV`, `PDF`, `Stripe`, `Google`, `Microsoft`, `GitHub`, `Slack`, `OpenAI`, `Anthropic` (plus `TUI`, `YAML`, `HTTP`, `GPU` where used).
- Also kept Latin: model IDs (`openai/gpt-…`), scope tokens (`mcp:read`, `openid`), header
  names (`Authorization`, `Bearer` scheme token), git/CLI subcommands, and environment
  variable names.
- **`Hosted MCP` (pinned ONE rule everywhere):** `MCP` stays Latin; `Hosted` translates
  naturally per locale (see glossary `Hosted MCP` row).
- **`API key` (pinned rule):** `API` always stays Latin; `key` translates per the glossary
  `API key` row (`clé API`, `clave de API`, `API密钥`, …).
- Core es kept-English additions: `commit`, `push`, `pull`, `merge`, `rebase`, `token`, `endpoint`, `script`, `prompt`, `deploy`, `runtime`, `harness`, `hook(s)`, `handshake`, `backoff`, and **`daemon`/`daemons`** (never `demonio` — core W2 amendment pinned `daemon` kept English). `pull`/`push` action labels read `Hacer pull ahora` (never `extraer`/`traer`).
- Prefer Spanish where settled: `servidor`, `archivo`, `carpeta` (plain folder ONLY), `directorio de trabajo` (session cwd — NEVER `carpeta de trabajo`), `red`, `dispositivo`, `ajustes` (settings), `equipo` (generic team), `habilidad` (skill; `habil.` abbreviation only under a hard budget).
- Locale spellings: `cache` → **`caché`** (never English `cache`); `cost` → **`coste`** (never `costo` — pinned `coste` throughout); `link` → **`vínculo`** for a configured hub/agent/team link and **`enlace`** for a hyperlink or URL; `lease` → `concesión` (provider credential lease); `tenant` kept English lowercase (`tenant de la organización`); `starter` → `plantilla incluida`.
- Money objects distinction: **`cuota`** is quota/ceiling on usage; **`asignación`** is paid allowance/allocation — never conflate them.

## Digits

- **Latin digits `0-9` in EVERY locale** (`hi` and `ur` included — Devanagari `०१२`, Urdu
  `۱۲۳`, and Arabic-Indic `٠١٢` digits are forbidden in strings). Never hardcode digits into
  prose that belong in `{count}`/`{n, number}` placeholders.
- Never hand-format numbers, currencies, or dates in strings. Call the formatter layer
  (`formatNumber`, `formatMoney`, `formatDate`, `formatTime`, `formatDateTime` from
  `@/i18n/format` or `useI18n()`): `ar` uses `localeForIntl("ar")` = `ar-u-nu-latn` so even
  `#` inside ICU plurals renders Latin `0-9` digits.
- - Grouping `1.234,5` and dates `10 oct 2026` via `Intl`; 24-hour times.

## Plurals

- `one` (1 only), `many` (exact multiples of 10⁶ only: `1.000.000 de sesiones`), `other` (0, 2, … — 0 is `other`: "0 sesiones"). Never use `few`. Example: `{count, plural, one {# sesión} many {# de sesiones} other {# sesiones}}`.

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
- - Spanish runs roughly **15–25% longer than English**; tighten (`de forma automática` → `automáticamente` → `auto` as budgets demand); shorter synonyms over truncation, always.

## Punctuation & typography

- Quotes, dashes, ellipses: follow this guide's locale conventions inside prose; keep code spans/flags/paths byte-identical to English. Never change non-breaking spaces inside technical strings.
- - Quotes `“ ”` (angled `« »` only for editorial register); em dash `" — "` with spaces; ellipsis `…`. **No space before `: ; ? !`** (unlike French). Use opening `¿…?` / `¡…!` on complete questions/exclamations (questions end `?`, never omit `¿`), not on fragments. Code spans/flags/paths stay byte-identical.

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

> Source: `local-operator/i18n/style-guides/es.md`. Every linguistic, formality,
> kept-English, orthography, punctuation, and plural rule above and below applies.
> Where the core text mentions TUI `maxCells` / `PERSIST_HINT` / `/help` cell budgets or
> CLI-only flags, the **web Width rules** section above governs console layout instead;
> the linguistic terms, kept-English decisions, and punctuation rules remain binding.
> Core `glossary.md` §1 names (`Local Operator`, `lop`) are kept when cited as upstream
> names, but this product's console brand is `Radient Console` per §1 of our glossary.

# Style guide — Spanish (`es`) — neutral Spanish

Read with `i18n/glossary.md`; everything here is es-specific and binding for
translators and the auditor. Wave 1 locale.

## Formality & tone

- Address: **tú** — recorded decision: modern dev/consumer convention (Apple
  es, Google es both address as tú): "tu sesión", "puedes". "usted" reads
  enterprise/customer-service and is avoided; "vosotros" is never used.
- Neutral Spanish: avoid region-marked words — use "archivo" (not "fichero");
  for a phone, "teléfono" reads everywhere ("celular" and "móvil" each mark a
  region) — prefer wording that reads the same in Madrid and Mexico City.
- Action labels: infinitive — "Guardar", "Reanudar", "Cancelar" (standard es
  UI convention).
- Terse: "Guardado", not "La sesión se ha guardado correctamente". No "!".
- Sentence case; fragments may stay lowercase ("guardado automático"); never
  Title Case.

## Product-name policy

- Keep exactly as in glossary §1: "Local Operator", `lop`, tool names,
  `--flags`, config keys, paths, identifiers.
- Kept-English technical list: commit, push, pull, merge, rebase, token,
  endpoint, script, prompt, deploy · API, CLI, TUI, JSON, YAML, HTTP,
  URL, GPU. Wave-1 recorded additions: runtime, harness, hook(s), handshake,
  backoff. Reason: settled dev usage across Spain and LatAm.
- Prefer Spanish where settled: servidor, archivo, carpeta, red, dispositivo,
  ajustes (settings), equipo (team), habilidad (skill).
- **`carpeta` is a plain folder; `directorio de trabajo` is a session's cwd.**
  The two are different things on these surfaces, and the shipped settings copy
  already says `directorio de trabajo` for the composer's working directory
  (`wire.settings.display_composer_cwd.*`). Use `carpeta` only for a folder the
  user browses. (Rule recorded 2026-10-30 after the mobile relay lane's audit
  flagged `carpeta de trabajo` for a session's directory — its own wording, not
  ours, and the point stands regardless of which copy carries it.)
- **Amendment (es W1, 2026-10-29): `cache` → `caché`.** The kept-English list
  above named `cache` before this amendment removed it. The shipped catalogue
  already used `caché` in 19 keys (20 occurrences: `wire.settings` 15,
  `wire.settings.account_policy` 3, `wire.host_speed` 2), including the required
  `no garantiza un acierto de caché` in `wire.settings.account_policy` — a
  string this wave ships. The guide now agrees with the shipped state; follow
  `caché` rather than reopening the split.

## Locale calls (es)

- session → sesión (feminine: "las sesiones")
- wake → despertar ("despertares programados")
- tool trace → traza · transcript → transcripción
- approvals → aprobaciones
- schedule → programación; one scheduled item reads "prompt programado".
- usage → uso · cost → coste (LatAm "costo" is accepted; wave 1 standardised
  on **coste** throughout — recorded 2026-10-11).
- job → trabajo (a backgrounded shell job; "control de trabajos" register —
  recorded 2026-10-11).
- link → **vínculo** for a configured hub/agent/team link; **enlace** stays for
  a hyperlink or a URL. W1 recorded both words in the catalogue before this
  row existed; the rule is that a *configured link* is `vínculo`, so
  `wire.slash.links`' `enlace` is a hyperlink and correct, not a drift.
- lease → **concesión** (a provider credential lease; a DHCP-style grant, not a
  rental contract).
- skill → **habilidad**; the tight-form abbreviation `habil.` is acceptable only
  where a hard cell budget forces it (`wire.settings.hub_defaults.agents.label`
  is 29 cells and the full phrase does not fit).
- **Amendment (es W2, 2026-10-29): three more recorded decisions.**
  - `daemon` → **`daemon` / `daemons`, kept English.** The shipped catalogue
    already used it (`relay.asks`, `wire.settings`, `cli.browser_help`) and the
    borrowed form is standard in Spanish dev usage; W2 had introduced
    `demonio`/`demonios` in eleven cli.* keys and the independent audit rejected
    the split. Do not reopen it.
  - `tenant` → **`tenant`, kept English**, lowercase mid-sentence
    (`tenant de la organización`). It is a multi-tenancy term, and
    `<tenant_id>` is a machine token that never translates.
  - `starter` → **`plantilla incluida`** (shipped in
    `tui.authoring.seed_not_installed`); the plural is `plantillas incluidas`.
    W2 briefly used `perfiles iniciales`, which the audit flagged as a second
    rendering of one product term.
- **Amendment (es TUI wave, 2026-10-30): `cuota` is not `asignación`.** Two
  different money objects share this panel and must keep two names. `cuota` is
  the *quota* — a ceiling on usage (`wire.settings`, `wire.slash.usage`).
  `asignación` is the *allowance* — the paid allocation (`Asignación de pago
  ilimitada`, `Asignación incluida agotada`, shipped in `relay.shell.usage`).
  `tui.usage.paid.continue` had said `cuota incluida agotada` for the sentence
  `relay.shell` already ships as `Asignación incluida agotada`; the audit called
  it drift between two surfaces naming one object, and the shard moved to the
  shipped term. Where a new string needs "quota" in the ceiling sense, it is
  `cuota`; where it means the paid allocation, it is `asignación`.
- **Amendment (es TUI wave, 2026-10-30): `pull` / `push` stay English, and the
  action label is the infinitive form `Hacer pull ahora`** (en: `Pull now`). The
  shipped catalogues already settled this, outside this wave: `Hacer pull (descargar)
  de un agente desde Radient` (`cli.agents_help`), `Hacer pull de un equipo del hub
  por ID` (`cli.teams_help`) and `hace merge … de los que hiciste pull`
  (`wire.settings`). Do not render `pull` as `extraer` or `traer` — the user pairs the
  label with the subcommand they already type.

## Plurals

- Categories: `one` (1 only — 0 is `other`: "0 sesiones"), `many` (exact
  multiples of 10⁶ only — "1.000.000 de sesiones"; 1.500.000 → `other`),
  `other`. `few` is not a Spanish category — never use it.
- Example: `{count, plural, one {# sesión} many {# de sesiones} other {# sesiones}}`
- `#` renders the formatted number; never pre-format inside the branch.

## Numbers, dates, digits

- Never hand-written — the formatter renders "1.234,5" and dates "10 oct
  2026"; 24-hour times.
- Digits: Latin (v1, all locales).
- ¿…? / ¡…! when a whole string is a question or exclamation; not on
  fragments.

## Width rules

- es runs roughly 15-25% longer than en. Tighten ("de forma automática" →
  "automáticamente" → "auto" as budgets demand); shorter synonyms over
  truncation, always.
- Budgets: `maxCells` from the en sidecar; pinned: PERSIST_HINT 42/43 cells,
  tip pool 59, `/help` ≈ 55.
- Recorded width exception: `cli.services_status` in this wave:
  `serve_linger_required` measures 103 and `unsupervised_unknown` 87 cells with
  `rich.cells.cell_len` against the 80/78 status budget. Recorded rather than
  tightened to a shorter remedy, because the alternatives lose the logout-only
  qualification or the scope name.
- Recorded width exception: `tui.usage` paid annotations (es TUI wave,
  2026-10-30). `paid.family_caps` measures 53 cells against en's 29 and
  `paid.eligibility_unknown` 35 against en's 25; both are one-line annotations
  drawn as `TIER_INDENT + note` and truncated with an ellipsis, so at the
  40×24 floor (31-cell body) they clip where English does not. Kept long on
  purpose: both follow the shipped `relay.shell.usage` family, where the same
  allowance is described on the relay surface (wording adapted to this
  catalogue's sentence case and final-period rules), and shortening them here
  would name one money object two ways. `paid.continue` composes to 54 cells
  (en 44; the pre-alignment `cuota` wording was 49), so it needs a
  **63-column** terminal to show whole and fitted from 58 before.
  `family_caps` needs **64** columns and `eligibility_unknown` **46** (37 cells
  plus 9 of chrome), all measured with `rich.cells.cell_len` against
  `body = columns − 9`: in the 46–62 band `family_caps` and `paid.continue`
  clip, and all three fit only from 64 columns up.
- Recorded width exception: `tui.analytics.hint.expand.keys_bare` (es TUI wave,
  2026-10-30). es measures 14 cells against the declared `maxCells` of 12 — but
  **English measures 13 against the same 12**, so the cap is unattainable in the
  source itself. 14 is the floor once both keys stay named (`e` may not lose its
  action word); the footer crops with `overflow="crop"` rather than wrapping.

## Punctuation & typography

- Quotes: “ ” (angled « » only if an editorial register is ever needed);
  em dash " — " with spaces; ellipsis ….
- No space before : ; ? ! (unlike French).
- Code spans, flags, paths stay byte-identical; never apply es typography
  inside them.

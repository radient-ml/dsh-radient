# Style guide — French (`fr`)

Read with `i18n/glossary.md` and `docs/I18N.md`. Everything here is binding for `fr` translators and auditors. Runtime locale code: `fr` (`dir: "ltr"`).

## Formality

- Address: **`vous` lowercase mid-sentence** ("vous", never "Vous", never "tu"). Terseness lives in sentence length, not in pronouns.
- Imperative for actions: `Enregistrer`, `Reprendre`, `Ignorer`. No `Veuillez…` (bureaucratic); `Merci de…` only where English says "please".
- Terse statuses as past participles (`Enregistré`, `Repris` — never `Votre session a bien été enregistrée avec succès`). Sentence case; compact fragments/statuses may stay lowercase (`en cours`); never Title Case.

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
- Never put an article on the brand: `Radient Console` / `Radient`, not `le Radient Console`.

## Kept-English technical list

- Shared technical/acronym set (kept Latin): `MCP`, `API`, `OAuth`, `SSO`, `SAML`, `SCIM`, `MFA`, `2FA`, `URL`, `JSON`, `SDK`, `CLI`, `JWT`, `CSV`, `PDF`, `Stripe`, `Google`, `Microsoft`, `GitHub`, `Slack`, `OpenAI`, `Anthropic` (plus `TUI`, `YAML`, `HTTP`, `GPU` where used).
- Also kept Latin: model IDs (`openai/gpt-…`), scope tokens (`mcp:read`, `openid`), header
  names (`Authorization`, `Bearer` scheme token), git/CLI subcommands, and environment
  variable names.
- **`Hosted MCP` (pinned ONE rule everywhere):** `MCP` stays Latin; `Hosted` translates
  naturally per locale (see glossary `Hosted MCP` row).
- **`API key` (pinned rule):** `API` always stays Latin; `key` translates per the glossary
  `API key` row (`clé API`, `clave de API`, `API密钥`, …).
- Core fr kept-English technical additions (settled fr dev usage — translating them reads foreign): `commit`, `push`, `pull`, `merge`, `rebase`, `fetch`, `tag`, `token`, `cache`, `endpoint`, `script`, `prompt`, `bug`, `runtime`, `bearer` (HTTP `Authorization: Bearer …` scheme). `bearer` stays Latin beside `token d’accès` (note `token` stays English).
- Prefer French where settled: `serveur`, `fichier`, `dossier`, `réseau`, `stockage`, `paramètres` (settings), `appareil` (device), `équipe` (generic team), `compétence` (skill), `session` (feminine: `une session`).

## Digits

- **Latin digits `0-9` in EVERY locale** (`hi` and `ur` included — Devanagari `०१२`, Urdu
  `۱۲۳`, and Arabic-Indic `٠١٢` digits are forbidden in strings). Never hardcode digits into
  prose that belong in `{count}`/`{n, number}` placeholders.
- Never hand-format numbers, currencies, or dates in strings. Call the formatter layer
  (`formatNumber`, `formatMoney`, `formatDate`, `formatTime`, `formatDateTime` from
  `@/i18n/format` or `useI18n()`): `ar` uses `localeForIntl("ar")` = `ar-u-nu-latn` so even
  `#` inside ICU plurals renders Latin `0-9` digits.
- - Number grouping `1 234,5` with **espace fine insécable `U+202F`** (never a regular ASCII space that can wrap a number onto the next line); dates `10 oct. 2026`; 24-hour times. `#` renders via `Intl` (never pre-format `#`).

## Plurals

- `one` (0 and 1 — "0 session"), `many` (exact multiples of 10⁶ only, with preposition `de`: `1 000 000 de sessions`), `other` (2, 3, …, and 1 500 000). Never add `few`. Example: `{count, plural, one {# session} many {# de sessions} other {# sessions}}`.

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
- - French runs roughly **15–25% longer than English**. Tighten idiomatically (`Enregistrement auto` over `…automatique` when a budget is tight); shorter synonyms beat truncation. `U+202F` counts as one character of width.

## Punctuation & typography

- Quotes, dashes, ellipses: follow this guide's locale conventions inside prose; keep code spans/flags/paths byte-identical to English. Never change non-breaking spaces inside technical strings.
- - Quotes: `« … »` (U+00AB / U+00BB) with **espace fine insécable `U+202F` inside both quotes** (`«\u202F…\u202F»`). Apostrophe is curly **`’` (U+2019, never straight `'` )**: `d’audit`, `l’agent`. Ellipsis `…` (U+2026, never `...`). Em dash `" — "` with spaces.
  - **Espace fine insécable `U+202F` before `:` `;` `!` `?` in prose** — required (`Paramètres\u202F:`). NEVER inside code spans, flags, paths, URLs, or identifiers (those stay byte-identical).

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

> Source: `local-operator/i18n/style-guides/fr.md`. Every linguistic, formality,
> kept-English, orthography, punctuation, and plural rule above and below applies.
> Where the core text mentions TUI `maxCells` / `PERSIST_HINT` / `/help` cell budgets or
> CLI-only flags, the **web Width rules** section above governs console layout instead;
> the linguistic terms, kept-English decisions, and punctuation rules remain binding.
> Core `glossary.md` §1 names (`Local Operator`, `lop`) are kept when cited as upstream
> names, but this product's console brand is `Radient Console` per §1 of our glossary.

# Style guide — French (`fr`)

Read with `i18n/glossary.md`; everything here is fr-specific and binding for
translators and the auditor. Wave 1 locale. The guide supersedes the template
for `fr`; when this file and a habit disagree, this file wins.

## Formality & tone

- Address: **vous**, lowercase mid-sentence ("vous", not "Vous"). Recorded
  decision: a professional tool — "tu" would read over-familiar or juvenile,
  and the fr developer surfaces users already read (JetBrains, MDN fr, GitHub
  fr) address the user as vous. The terseness of the English lives in sentence
  *length*, not in pronouns.
- Imperative for actions: "Enregistrer", "Reprendre", "Ignorer". No
  "Veuillez…" (bureaucratic); "Merci de…" only where the English says
  "please".
- Terse: statuses are past participles ("Enregistré", "Repris") — never
  "Votre session a bien été enregistrée avec succès".
- Sentence case; compact fragments and statuses may stay lowercase ("en
  cours") per fr UI convention. Never Title Case.

## Product-name policy

- Keep exactly as in glossary §1: "Local Operator", `lop`, tool names,
  `--flags`, config keys, paths, identifiers. No article: "Local Operator",
  not "le Local Operator".
- Kept-English technical list (settled fr dev vocabulary that stays English):
  commit, push, pull, merge, rebase, fetch, tag · token, cache, endpoint,
  script, prompt · API, CLI, TUI, JSON, YAML, HTTP, URL, GPU · bug. Reason:
  translating them ("validation", "bogue") reads foreign to fr developers.
- Wave-1 recorded addition: runtime (kept English; mirrors the es guide).
- Wave-2 recorded addition (fr `wire.errors.files` backfill): bearer, as the
  HTTP authorization scheme named in a 401 (`Authorization: Bearer …`).
  "token d’accès" keeps "token" English by the list above; "bearer" is the
  scheme token beside it, and the shipped fr corpus uses no French rendering
  of it. Naming the scheme is what tells the caller what to send.
- Prefer French where settled: serveur, fichier, dossier, réseau, stockage,
  paramètres (settings), appareil (device), équipe, compétence (skill).

## Locale calls (fr)

- session → session (feminine: "une session")
- wake → réveil ("réveils programmés"); never the `wake` tool name in prose.
- tool trace → trace · transcript → transcription
- approvals → approbations; `/approvals` stays.
- schedule → planification (Windows fr precedent: "Planificateur de tâches");
  one scheduled item reads "prompt planifié".
- usage → utilisation · cost → coût
- job → tâche (a backgrounded shell job — recorded 2026-10-11).

## Plurals

- Categories: `one` (0 and 1 — "0 session"), `many` (exact multiples of 10⁶
  only — "1 000 000 de sessions"; 1 500 000 → `other`), `other`. `few` is
  not a French category — never use it.
- Example: `{count, plural, one {# session} many {# de sessions} other {# sessions}}`
- `#` renders the formatted number; never pre-format inside the branch.

## Numbers, dates, digits

- Never hand-written — the formatter renders "1 234,5" (espace fine insécable
  U+202F) and dates "10 oct. 2026"; 24-hour times.
- Digits: Latin (v1, all locales).

## Width rules

- fr runs roughly 15-25% longer than en. Tighten: prefer "Enregistrement
  auto" over "…automatique" when a budget is tight; shorter synonyms over
  truncation, always.
- Budgets: `maxCells` from the en sidecar; pinned: PERSIST_HINT 42/43 cells,
  tip pool 59, `/help` ≈ 55. French typographic spaces (U+202F) count one
  cell each — account for them.
- Recorded width exception: `relay.chrome`, five keys over their declared
  `maxCells`, all accepted because the French is the correct rendering and no
  shorter correct synonym exists: `list.search_close` 19/16 (an accessible
  name — announced, never laid out, so it cannot truncate; accessibility-only),
  `list.mark_all` 21/20, `row.unpin` 11/10, `row.saving` 15/12 and
  `session.loading` 30/28 cells with `rich.cells.cell_len`. The four visible
  overruns are 1–3 cells; shortening any of them (`Tout marquer lu`,
  `Sauvegarde…`, `Chargement…`) drops either the standard French form or the
  noun that names what is loading. Recorded rather than rewritten, per the
  shorter-synonym rule above.
- Recorded width exception: `cli.services_status` in this wave:
  `serve_linger_required` measures 102 and `unsupervised_unknown` 92 cells with
  `rich.cells.cell_len` against the 80/78 status budget. The durability clause
  and the scope name lengthen them; shortening either drops the logout-only
  qualification this copy exists to keep.

## Punctuation & typography

- Quotes: « … » (U+202F inside); apostrophe ’ (U+2019, not '); ellipsis …;
  em dash " — " with spaces.
- Espace fine insécable (U+202F) before : ; ! ? — required within prose;
  never inside code spans, flags or paths (those stay byte-identical).

# Style guide — Portuguese (`pt`) — Brazilian-neutral (Português do Brasil)

Read with `i18n/glossary.md` and `docs/I18N.md`. Everything here is binding for `pt` translators and auditors. Runtime locale code: `pt` (`dir: "ltr"`).

## Formality

- Variant pinned: **Brazilian-neutral Portuguese (`pt`)** — rationale: `pt` covers broad Portuguese developer intent and Brazil is the large majority of developer volume; `pt-PT` can be added later as a separate code if ever needed. Document this in code review whenever someone reaches for European spellings.
- Address: **`você`** or drop pronoun / impersonal (`seu computador` natural, or omit possessive); never `tu` / `vós` / `teu`, avoid stiff `o senhor` or `Vossa`.
- CTAs and buttons: **infinitive** standard in PT-BR software (`Salvar`, `Baixar`, `Cancelar`, `Continuar`, `Baixar gratuitamente` — never PT-PT infinitive with clitic `Baixá-lo` or gerund buttons like `Salvando` for labels). Terse, factual; no `!` in status copy.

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
- Brands, feature product names, and `Team` plan tier stay Latin (`Radient`, `Radient Console`, `Team Bridge`, `Guard`, `Vault`, `Team`). `open source` concept in PT-BR prose = **`código aberto`** (MUST be `código aberto`, NEVER Spanish `código abierto` — `open source` also natural in tech headings alongside `código aberto`).

## Kept-English technical list

- Shared technical/acronym set (kept Latin): `MCP`, `API`, `OAuth`, `SSO`, `SAML`, `SCIM`, `MFA`, `2FA`, `URL`, `JSON`, `SDK`, `CLI`, `JWT`, `CSV`, `PDF`, `Stripe`, `Google`, `Microsoft`, `GitHub`, `Slack`, `OpenAI`, `Anthropic` (plus `TUI`, `YAML`, `HTTP`, `GPU` where used).
- Also kept Latin: model IDs (`openai/gpt-…`), scope tokens (`mcp:read`, `openid`), header
  names (`Authorization`, `Bearer` scheme token), git/CLI subcommands, and environment
  variable names.
- **`Hosted MCP` (pinned ONE rule everywhere):** `MCP` stays Latin; `Hosted` translates
  naturally per locale (see glossary `Hosted MCP` row).
- **`API key` (pinned rule):** `API` always stays Latin; `key` translates per the glossary
  `API key` row (`clé API`, `clave de API`, `API密钥`, …).
- Kept Latin in PT-BR dev register: `prompt`, `token`, `webhook`, `trace`, `endpoint` (`webhook`/`token` also in shared/PT-BR lists), plus shared tech acronyms.
- Console terms (PT-BR orthography — NEVER PT-PT forms):
  - `team` → **`equipe`** (console term — never European `equipa`; marketing-only phrases like `time de agentes` belong on marketing surfaces, NOT console glossary strings).
  - `application` → **`aplicativo`** (or short `app` in space-constrained chips; never PT-PT `aplicação` when naming a software app — note `aplicação` in PT-BR means application of a rule, not an app).
  - `download` → **`baixar`** (never PT-PT `descarregar`); `screen` → `tela` (never `ecrã`); `browser` → `navegador`; `mouse click` → `clique`.
  - `agent` → `agente`, `subagent` → `subagente`, `session` → `sessão`, `tool` → `ferramenta`, `model` → `modelo`, `workspace` → `espaço de trabalho` (never `pasta` = folder), `skill` → **`habilidade`** (pinned console term), `approval` → `aprovação`, `permission` → `permissão`, `consent` → `consentimento`, `settings` → `configurações`, `context` → `contexto`, `memory` → `memória`, `terminal` → `terminal`.
  - **`billing` → `cobrança`** (pinned ONE term for the billing surface/flow — never mix `faturamento` for the menu label; `fatura` is specifically an **invoice**, `pagamento` is a **payment**). `balance` → `saldo`, `credits` → `créditos`, `usage` → `uso`, `cost` → `custo`, `plan` → `plano`, `subscription` → `assinatura`, `account` → `conta`, `organization` → `organização`, `member` → `membro`, `role` → `função`, `API key` → `chave de API`, `password` → `senha`, `security` → `segurança`, `two-step verification` → `verificação em duas etapas`, `verification code` → `código de verificação`, `profile` → `perfil`, `audit log` → `log de auditoria`, `Language` → `Idioma`.

## Digits

- **Latin digits `0-9` in EVERY locale** (`hi` and `ur` included — Devanagari `०१२`, Urdu
  `۱۲۳`, and Arabic-Indic `٠١٢` digits are forbidden in strings). Never hardcode digits into
  prose that belong in `{count}`/`{n, number}` placeholders.
- Never hand-format numbers, currencies, or dates in strings. Call the formatter layer
  (`formatNumber`, `formatMoney`, `formatDate`, `formatTime`, `formatDateTime` from
  `@/i18n/format` or `useI18n()`): `ar` uses `localeForIntl("ar")` = `ar-u-nu-latn` so even
  `#` inside ICU plurals renders Latin `0-9` digits.
- - Latin digits `0-9`; PT-BR number format via `Intl` (`pt`): grouping dot, decimal comma (`1.234,5`), currency BRL/USD rendered by `formatMoney` (`US$ 10,00` style per `Intl` `pt` — never hand-write `$` prefixes); dates `25/12/2026` or `25 de dez. de 2026` via `dateStyle` `medium`.

## Plurals

- `one` (0 and 1 in CLDR `pt` — `0` selects `one` per `Intl.PluralRules("pt")`), `many` (exact multiples of 10⁶ in CLDR `pt`), and `other` (2–999,999 etc.). ALL THREE categories `one`, `many`, `other` must be present (`many` may carry the plural noun form or `de` prepositional form when appropriate). Example: `{count, plural, one {# item} many {# itens} other {# itens}}` — verify natural rendering at 0 (`0 item` vs `0 itens`: prefer `{count, plural, one {# item} many {# itens} other {# itens}}` only when 0 singular reads naturally in context, otherwise write `one {# item}` with explicit `=0` ICU exact-match override `{count, plural, =0 {# itens} one {# item} many {# itens} other {# itens}}` — ICU `=0` explicit match is supported by `intl-messageformat` and `check.mjs` ignores `=0` as extra category).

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
- - Brazilian Portuguese runs ~15–25% longer than English (multi-word noun phrases like `método de pagamento`). Prefer idiomatic short nouns (`Salvar`, `Uso`, `Plano`, `Equipe`) on buttons/nav; never drop articles/prepositions where PT-BR grammar needs them just to save pixels (dropping the article where infinitive nouns allow is fine: `Excluir chave` reads naturally).

## Punctuation & typography

- Quotes, dashes, ellipses: follow this guide's locale conventions inside prose; keep code spans/flags/paths byte-identical to English. Never change non-breaking spaces inside technical strings.
- - Quotes: `“ ”` in prose (Brazilian convention — `« »` not used); ellipsis `…` (U+2026); em dash ` — ` with spaces; NO space before `:` `;` `?` `!` (unlike French); accents mandatory (`não`, `você`, `configurações`, `código`) — never strip diacritics for ASCII convenience. Code spans, flags, paths stay byte-identical.

## Plural & placeholder validation (enforced by `scripts/i18n/check.mjs`)

- Argument names (`{name}`, `{count}`) must match English as a SET — reorder freely
  for target grammar, never rename, drop, or invent placeholders. `#` is ICU pound,
  not an argument.
- Rich `<tag>...</tag>` names must match English tag names and wrap non-empty content.
- `select` blocks must include every option key present in English (including `other`).
- Strings must be valid NFC Unicode with no manual bidi control characters.
- Identical-to-English values longer than 3 chars with spaces fail `untranslated-identical`
  unless explicitly reasoned in the validator's allowlist.

## Provenance

`pt` decisions derive from native PT-BR research (2026-12-25): Brazilian-neutral Portuguese (`equipe`, `baixar`, `aplicativo`, `você`/impersonal, `código aberto`), `agente`/`sessão`/`espaço de trabalho`, `cobrança` pinned for billing, `habilidade` for skill, `prompt`/`token` kept Latin, and CLDR `one`/`many`/`other` plural coverage.

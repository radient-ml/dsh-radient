# Style guide — Korean (`ko`)

Read with `i18n/glossary.md` and `docs/I18N.md`. Everything here is binding for `ko` translators and auditors. Runtime locale code: `ko` (`dir: "ltr"`).

## Formality

- Address: **합니다체 (polite formal `-습니다` / `-세요`)** for descriptive sentences and help text. Drop `당신의` / `귀하의` possessive pronouns in most strings — Korean UI omits them (`컴퓨터에서` not `귀하의 컴퓨터에서`).
- Buttons and labels: concise noun forms or standard `-하기` / noun form used by Korean software (`다운로드`, `묻지 않고 실행` only when source allows terse phrasing — prefer `설치하기`, `자세히 보기`, `저장`, `취소` or noun labels `저장`/`설치` consistently per surface). Clean, consistent tone — never cutesy, no emoticons or `~` sentence endings.
- Free-of-charge word: exact codepoints **`U+BB34 U+B8CC`** (Hangul syllables MU `U+BB34` + RYO `U+B8CC`, string `"\uBB34\uB8CC"` = `무료`). Never write it by eyeballing glyphs or inserting a batchim (final consonant) onto the first syllable — first syllable is MU (`U+BB34`, no final consonant), second is RYO (`U+B8CC`). Example label: `무료 다운로드`.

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
- Brands and feature names (`Radient`, `Radient Console`, `Team Bridge`, `Agent Hub`, `Guard`, `Vault`, etc.) stay Latin in labels/nav. Korean dev blogs sometimes pair an English feature name with a Korean gloss on first mention (`Team Bridge` in nav stays `Team Bridge` only — never replace with transliteration). `worktree` (Git term) stays Latin `worktree`.

## Kept-English technical list

- Shared technical/acronym set (kept Latin): `MCP`, `API`, `OAuth`, `SSO`, `SAML`, `SCIM`, `MFA`, `2FA`, `URL`, `JSON`, `SDK`, `CLI`, `JWT`, `CSV`, `PDF`, `Stripe`, `Google`, `Microsoft`, `GitHub`, `Slack`, `OpenAI`, `Anthropic` (plus `TUI`, `YAML`, `HTTP`, `GPU` where used).
- Also kept Latin: model IDs (`openai/gpt-…`), scope tokens (`mcp:read`, `openid`), header
  names (`Authorization`, `Bearer` scheme token), git/CLI subcommands, and environment
  variable names.
- **`Hosted MCP` (pinned ONE rule everywhere):** `MCP` stays Latin; `Hosted` translates
  naturally per locale (see glossary `Hosted MCP` row).
- **`API key` (pinned rule):** `API` always stays Latin; `key` translates per the glossary
  `API key` row (`clé API`, `clave de API`, `API密钥`, …).
- Keep Latin: `AI` (standard in Korean tech search and UI — prefer `AI` over `에이아이`/`인공지능` where source says AI), `worktree`, `open source` only where natural (native `오픈소스` also standard for prose — `오픈소스` spacing accepted).
- Core Korean console terms: `에이전트` (agent), `하위 에이전트` (subagent), `도구` (tool), `세션` (session), `모델` (model), `작업 공간` (workspace — pinned with space between 작업 and 공간 per Korean spacing rules), `프롬프트` (prompt), `스킬` (skill), `승인` (approval), `권한` (permission), `설정` (settings), `계정` (account), `조직` (organization), `구성원` (member), `요금제` (plan), `결제` (billing), `청구서` (invoice), `사용량` (usage), `잔액` (balance), `언어` (Language), `자세히 보기` (learn more/details).

## Digits

- **Latin digits `0-9` in EVERY locale** (`hi` and `ur` included — Devanagari `०१२`, Urdu
  `۱۲۳`, and Arabic-Indic `٠١٢` digits are forbidden in strings). Never hardcode digits into
  prose that belong in `{count}`/`{n, number}` placeholders.
- Never hand-format numbers, currencies, or dates in strings. Call the formatter layer
  (`formatNumber`, `formatMoney`, `formatDate`, `formatTime`, `formatDateTime` from
  `@/i18n/format` or `useI18n()`): `ar` uses `localeForIntl("ar")` = `ar-u-nu-latn` so even
  `#` inside ICU plurals renders Latin `0-9` digits.
- - Latin digits `0-9`, `1,234.5` grouping, 24-hour or `오전/오후` clock per `Intl` formatter (`ko`). Do not convert counts to `만`/`억` units unless the English source does (`1,000` stays `1,000` via formatter, not `1천` or `0.1만`).

## Plurals

- `other` ONLY (`Intl.PluralRules("ko")` = `["other"]`). Korean has no grammatical noun-number agreement — NEVER spam `-들` (`에이전트들`, `세션들`) on every label; omit plural markers unless contrast genuinely requires it. Example: `{count, plural, other {#개 항목}}` or `{count, plural, other {#개}}`.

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
- - Hangul syllables are full-width (~2× Latin character width). Keep headings, tabs, and nav labels visually short — aim for compact noun phrases of ~4–10 Hangul syllables in tight nav items; prefer `설정` over longer descriptive clauses.

## Punctuation & typography

- Quotes, dashes, ellipses: follow this guide's locale conventions inside prose; keep code spans/flags/paths byte-identical to English. Never change non-breaking spaces inside technical strings.
- - Korean prose uses standard full-width/Hangul punctuation where native (`，` `.` — modern Korean digital UI uses ASCII `.` `,` `:` `(` `)` with NO space between Hangul and closing/opening brackets: `Team Bridge(팀 브리지)`). Quotes: `“ ”` or single `‘ ’` for nested; no exclamation marks in status copy; ellipsis `…` (`...` converted to `…` in prose, `……` only if matching emphatic source).
  - **Spacing around Latin runs:** Korean orthography uses a single space between Hangul words and Latin words/numbers (`새 API 키 생성`, `AI 에이전트`) — standard Korean `띄어쓰기` (unlike `zh-CN` which forbids CJK-Latin spaces — do NOT apply zh-CN's rule to `ko`).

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

`ko` decisions derive from native Korean research (2026-12-25): 합니다체, concise noun labels, dropped possessive pronouns, `에이전트`/`세션`/`작업 공간`/`프롬프트`/`승인`/`권한`/`설정`, `worktree` and `AI` Latin, `other`-only plurals without `-들` spam, free-of-charge codepoints `U+BB34 U+B8CC` (`\uBB34\uB8CC`), `언어` for Language.

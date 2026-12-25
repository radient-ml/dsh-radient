# Style guide — Simplified Chinese (`zh-CN`)

Read with `i18n/glossary.md` and `docs/I18N.md`. Everything here is binding for `zh-CN` translators and auditors. Runtime locale code: `zh-CN` (`dir: "ltr"`).

## Formality

- Address: **`你` (never `您`)** — and prefer dropping the pronoun / verb-forward phrasing entirely (`会话已保存` over `你的会话已被保存`). A directive to the reader never takes a pronoun: `请点击…`, never `请你点击…`.
- Terse: 4–8 character labels where possible; verbs for actions (`保存`, `继续`, `重试`, `取消`); no case issue but keep Latin acronyms uppercase.
- No sentence-final `。` on short labels/statuses (full sentences keep `。`); no `啦`/`哦`/`呀` particles, no `！` in status copy.
- **`请` directive rule (binding):** `请` marks the directive on the first next-step clause of a blocking dialog, refusal/error body telling the reader what to do next, or field validation prompt (not mere filter placeholders like `搜索对话……`), whether or not English says "please". Later chained verbs in that clause do not repeat `请`. Use `请`, never `请不要` and never bare `不要` in polite next-step bodies: prohibitions use **`请勿`** in prose bodies (`请勿重复发送`), and **bare `不要`** only in a blunt safety refusal (`不要重试…`); a plain `不要` clause may follow a `请` clause as the "do A, not B" half (`请先检查账户再重试，不要假定操作已回滚。`). **Lexical `请` ("ask someone to…")** with a third-party subject (`智能体读取前会请你批准`) or explicit ask instruction (`或请成员邀请你`) is a different word use — keep `请` (position/once-per-clause rules apply only to directive `请`; `请求` = request noun, different word).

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
- Brands and feature names stay Latin runs as in shared rules (`智能体` for generic agent, never `Agent` in generic nav labels).

## Kept-English technical list

- Shared technical/acronym set (kept Latin): `MCP`, `API`, `OAuth`, `SSO`, `SAML`, `SCIM`, `MFA`, `2FA`, `URL`, `JSON`, `SDK`, `CLI`, `JWT`, `CSV`, `PDF`, `Stripe`, `Google`, `Microsoft`, `GitHub`, `Slack`, `OpenAI`, `Anthropic` (plus `TUI`, `YAML`, `HTTP`, `GPU` where used).
- Also kept Latin: model IDs (`openai/gpt-…`), scope tokens (`mcp:read`, `openid`), header
  names (`Authorization`, `Bearer` scheme token), git/CLI subcommands, and environment
  variable names.
- **`Hosted MCP` (pinned ONE rule everywhere):** `MCP` stays Latin; `Hosted` translates
  naturally per locale (see glossary `Hosted MCP` row).
- **`API key` (pinned rule):** `API` always stays Latin; `key` translates per the glossary
  `API key` row (`clé API`, `clave de API`, `API密钥`, …).
- Core zh-CN kept-English additions: `API`, `CLI`, `TUI`, `JSON`, `YAML`, `HTTP`, `URL`, `GPU`, and **`token` for LLM tokens** (note split: LLM tokens = `token` Latin — never `词元`; **auth tokens** = `令牌`). Also kept Latin `webhook`.
- Prefer settled Chinese: `服务器` (server), `文件` (file), `文件夹` (folder), `网络` (network), `设置` (settings), `设备` (device), `缓存` (cache), `提交` (commit), `审批` (approvals), `用量` (usage), `费用` (cost), `浏览建议` (settings-editor suggestion dropdown hint — never `选建议`).

## Digits

- **Latin digits `0-9` in EVERY locale** (`hi` and `ur` included — Devanagari `०१२`, Urdu
  `۱۲۳`, and Arabic-Indic `٠١٢` digits are forbidden in strings). Never hardcode digits into
  prose that belong in `{count}`/`{n, number}` placeholders.
- Never hand-format numbers, currencies, or dates in strings. Call the formatter layer
  (`formatNumber`, `formatMoney`, `formatDate`, `formatTime`, `formatDateTime` from
  `@/i18n/format` or `useI18n()`): `ar` uses `localeForIntl("ar")` = `ar-u-nu-latn` so even
  `#` inside ICU plurals renders Latin `0-9` digits.
- - `Intl` renders `1,234.5` and `2026年10月10日`; 24-hour times (`14:30`). Never convert counts into `万`/`亿` units unless English source does.

## Plurals

- `other` ONLY (`Intl.PluralRules("zh-CN").resolvedOptions().pluralCategories` = `["other"]`). Never add `one` branches or plural suffixes. Use natural classifiers (`个` default, `条` for messages, `项` for items). Example: `{count, plural, other {# 个项目}}`.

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
- - Every CJK character and full-width punctuation mark is **2 width units** (ASCII is 1) — a string of half the character count can still match English pixel width. Prefer shorter idiomatic wording (`重试` over `重新尝试`).

## Punctuation & typography

- Quotes, dashes, ellipses: follow this guide's locale conventions inside prose; keep code spans/flags/paths byte-identical to English. Never change non-breaking spaces inside technical strings.
- - Full-width punctuation in prose: `，。：；！？、；“”（）`. Quotes **`“ ”`** (mainland convention, never `「」`). Ellipsis **`……`** (two U+2026 marks), never `...`.
  - **NO space between Chinese text and Latin/digit runs** (`API密钥`, `本地AI`, `3个会话`, `在Radient Console中` — never `API 密钥` or `3 个会话`). Latin half-width punctuation only inside Latin/code fragments. Code spans, flags, paths stay byte-identical half-width.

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

> Source: `local-operator/i18n/style-guides/zh-CN.md`. Every linguistic, formality,
> kept-English, orthography, punctuation, and plural rule above and below applies.
> Where the core text mentions TUI `maxCells` / `PERSIST_HINT` / `/help` cell budgets or
> CLI-only flags, the **web Width rules** section above governs console layout instead;
> the linguistic terms, kept-English decisions, and punctuation rules remain binding.
> Core `glossary.md` §1 names (`Local Operator`, `lop`) are kept when cited as upstream
> names, but this product's console brand is `Radient Console` per §1 of our glossary.

# Style guide — Simplified Chinese (`zh-CN`)

Read with `i18n/glossary.md`; everything here is zh-CN-specific and binding
for translators and the auditor.

## Formality & tone

- Address: **你** — recorded decision: modern product voice (messaging-class
  apps and developer tools overwhelmingly use 你). 您 reads customer-service
  or government and fights the terse dev tone; 您 is rejected for v1.
- No case to worry about; keep Latin acronyms uppercase (API, CLI, TUI).
- Terse: four-to-eight character lines where possible; verbs for actions
  (保存, 继续, 重试, 取消).
- No sentence-final 。 on short labels and statuses; full sentences keep it.
- No 啦 / 哦 / 呀 particles, no ！ in status copy.
- 请 marks the directive in zh-CN — a blocking dialog, a refusal or error body
  that tells the reader the next step, or a field prompt — whether or not the
  English says "please". English imperatives are unmarked, while a bare
  Chinese imperative in an error body reads curt next to the 请-led bodies
  that surround it (house practice, not a grammar rule); that is also why this
  guide does not carry `i18n/style-guides/en.md`'s ban on "please" outside
  blocking dialogs. Use 请, not a bare imperative, on the first next-step
  clause of such a body; later verbs chained in that clause do not repeat it
  (请在那台电脑上打开Local Operator，确认手机访问已开启，然后轻点“重试”。).
  Decide per value, not per surface — neighbouring values legitimately differ.
- Keep it at the head of the directive clause: value-, ICU-arm- or
  sentence-initial, or after ，；：—— or after a short lead-in (…前, …后,
  因此, 或) or a fronted topic noun (详情请…, 描述请控制在…以内) when a
  statement comes first — 接受前请审核更改内容。 / 恢复连接后请重试。 /
  会话未及时响应——请重试。 / 详情请运行`lop team-bridge receiver status`。 —
  never mid-predicate.
- At most once per clause: one 请 governs a chain of verbs, while a separate
  directive after ； or in a condition clause may carry its own
  (请重试；如果问题持续出现，请重新安装应用。 /
  请重试，若问题仍然存在，请联系支持团队。) — never two 请 in one clause.
- Not on buttons, menu items, bare state labels (已过期, 已连接) or
  single-sentence headings. A status line or a multi-sentence heading that
  carries a next step is an error body and takes it
  (你的Radient登录已过期。请登录以重新连接到{subject}。). A placeholder or
  filter hint inside an input takes no 请 at all (搜索对话……, 输入以筛选);
  "field prompt" means the label, instruction or validation sentence around a
  field (请输入整数。).
- Prohibitions: 请勿 in prose bodies (请勿重复发送); bare 不要 is fine in a
  safety refusal where blunt is intended (不要重试，并告知运行该智能体的人).
  Never write 请不要; a plain 不要 clause may follow a 请 clause when it is the
  "do A, not B" half of the same instruction (请先检查账户再重试，不要假定
  操作已回滚。).
- 请 introducing a request clause is often the verb "ask (someone) to…", not
  the directive 请 above: a third party is the subject and the value reports
  that party's request (都会在Chrome中请你点击Allow允许访问。 /
  智能体读取前会请你批准。 / 会请其他每个活跃成员也移到同一构建), or the
  reader is the subject and it is a plain instruction to ask someone
  (或请成员邀请你). English "Ask X to…" is rendered 请X… (lexical ask, exempt
  from the limits below) or 请让X… (directive 请 + 让: 请让组织所有者邀请你,
  请让手机重新发起配对, which stays under the head-of-clause and
  once-per-clause limits). Keep the 请 either way; do not replace it with a
  bare 让 or with 要求. For the lexical form the position, once-per-clause and
  no-button limits do not apply. A directive to the reader never takes a
  pronoun: 请点击……, not 请你点击……. 请求 (request, asks for) is a different
  word, out of scope for this rule.
- Existing values predate this rule: re-audit its 请 usage when you touch a
  namespace rather than sweeping the catalogues to comply.
- No 您/你 repetition: Chinese drops pronouns naturally — prefer verb-forward
  phrasing ("会话已保存" over "你的会话已被保存").

## Product-name policy

- Keep exactly as in glossary §1: Local Operator, `lop`, tool names,
  `--flags`, config keys, paths, identifiers — as Latin runs, never
  transliterated.
- Kept-English technical list: API, CLI, TUI, JSON, YAML, HTTP, URL, GPU, and
  **token** for LLM tokens (auth tokens are 令牌 — note the split).
- Prefer settled Chinese where it exists: 服务器 (server), 文件 (file), 文件夹
  (folder), 网络 (network), 设置 (settings), 设备 (device), 缓存 (cache),
  提交 (commit), 审批 (approvals), 用量 (usage), 费用 (cost).
- Avoid 词元 for LLM tokens (new, low recognition); keep the Latin "token".

## Locale calls (zh-CN)

- session → 会话 · wake → 唤醒 · agent → 智能体 · subagent → 子智能体
- tool trace → 轨迹 · transcript → 记录 (会话记录 when the noun stands alone)
- schedule → 定时 (定时任务 for an item) · monitor → 监控 · relay → 中继
- workspace → 工作区 · prompt → 提示词 · compaction → 压缩 (上下文压缩)
- suggestions (the ↑↓ hint of the settings editor's suggestion dropdown) → 浏览建议 — never 选建议: the arrows only move the highlight (tab completes, enter saves), and 选 reads as choose/select, which 选择 owns; bare 浏览 where a hint has only a verb slot

## Plurals

- `other` only — Chinese has no plural agreement; never add one/other
  branches. Example: `{count, plural, other {# 个会话}}`
- Use the noun's natural classifier (个 default; 条 for messages; 项 for
  items); when in doubt, 个.

## Numbers, dates, digits

- Never hand-written — the formatter renders "1,234.5" and dates
  "2026年10月10日"; 24-hour times ("14:30").
- Digits: Latin (v1). Do not convert counts to 万/亿 units unless the source
  does.

## Width rules

- Every CJK character and every full-width punctuation mark is **2 cells**;
  ASCII is 1. A `maxCells` budget is therefore roughly half the characters
  for Chinese text — count with the tooling, not by eye.
- Budgets: `maxCells` from the en sidecar; pinned: PERSIST_HINT 42/43 cells,
  tip pool 59, `/help` ≈ 55.
- Prefer a shorter idiomatic wording over truncation ("重试" over "重新尝试").

## Punctuation & typography

- Full-width punctuation for prose: ，。：；！？、；“”（）. Quotes are “ ”
  (mainland convention; 「」 is not used).
- Ellipsis is …… (two marks), not "...".
- No space inserted between Chinese text and Latin/digit runs (width
  discipline; matches mainland software convention); Latin punctuation only
  inside Latin or code fragments.
- Code spans, flags, paths stay byte-identical — half-width, untranslated.

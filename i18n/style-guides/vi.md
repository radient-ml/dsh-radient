# Style guide — Vietnamese (`vi`)

Read with `i18n/glossary.md` and `docs/I18N.md`. Everything here is binding for `vi` translators and auditors. Runtime locale code: `vi` (`dir: "ltr"`).

## Formality

- Address: **`bạn` sparingly or drop the pronoun entirely** — Vietnamese naturally drops pronouns (`Lưu lại`, `Thử lại`); never `Quý khách`, never stiff `anh/chị` assumptions, never `cỦA` formal padding.
- `Vui lòng` only where English says "please"; prefer direct phrasing. Terse; no `!`; unconjugated verbs for labels (`Lưu`, `Tiếp tục`, `Hủy`).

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
- Keep brands, feature names, and `Team` plan tier Latin.

## Kept-English technical list

- Shared technical/acronym set (kept Latin): `MCP`, `API`, `OAuth`, `SSO`, `SAML`, `SCIM`, `MFA`, `2FA`, `URL`, `JSON`, `SDK`, `CLI`, `JWT`, `CSV`, `PDF`, `Stripe`, `Google`, `Microsoft`, `GitHub`, `Slack`, `OpenAI`, `Anthropic` (plus `TUI`, `YAML`, `HTTP`, `GPU` where used).
- Also kept Latin: model IDs (`openai/gpt-…`), scope tokens (`mcp:read`, `openid`), header
  names (`Authorization`, `Bearer` scheme token), git/CLI subcommands, and environment
  variable names.
- **`Hosted MCP` (pinned ONE rule everywhere):** `MCP` stays Latin; `Hosted` translates
  naturally per locale (see glossary `Hosted MCP` row).
- **`API key` (pinned rule):** `API` always stays Latin; `key` translates per the glossary
  `API key` row (`clé API`, `clave de API`, `API密钥`, …).
- Keep Latin in dev register: **`tunnel`** (never `đường hầm` — core audit VI-01), **`runtime`** (`môi trường chạy` rejected as long/non-label), **`mesh`** for feature (`Mạng mesh` label), **`gateway`** (`đường hầm`/`cổng` collision rule: `cổng` reserved strictly for network port), **`node`** for mesh/cluster node (never `nút`), **`host`** in OpenRouter cluster contexts (`máy chủ` reserved for server), `token`, `webhook`, `credit` (credits).
- Locale calls: `session` → `phiên`, `agent` → `tác nhân` (never `đặc vụ`/`nhân viên`), `team` → `nhóm` (never `đội` when translating generic team), `member` → `thành viên`, `settings` → `cài đặt` (`thiết lập` = setup — keep distinct), `usage` → `lượng sử dụng`, `cost` → `chi phí`, `approvals` → `phê duyệt`, `workspace` → `không gian làm việc` (if width budget truly cannot fit, record `workspace` fallback per core rule rather than truncating), `profile` → `hồ sơ`, `routing` → `định tuyến` (`định tuyến cố định` = sticky routing), `skill` → `kỹ năng`.
- Config-token labels (`auto`, `manual`, `true`, `false`, `default`, `allow`, `deny`, `inherit`, `allowlist`, `chat_completions`, `responses`, etc.) stay Latin machine tokens; plain-word choice labels translate (`tắt`/`bật`/`hỏi trước`).

## Digits

- **Latin digits `0-9` in EVERY locale** (`hi` and `ur` included — Devanagari `०१२`, Urdu
  `۱۲۳`, and Arabic-Indic `٠١٢` digits are forbidden in strings). Never hardcode digits into
  prose that belong in `{count}`/`{n, number}` placeholders.
- Never hand-format numbers, currencies, or dates in strings. Call the formatter layer
  (`formatNumber`, `formatMoney`, `formatDate`, `formatTime`, `formatDateTime` from
  `@/i18n/format` or `useI18n()`): `ar` uses `localeForIntl("ar")` = `ar-u-nu-latn` so even
  `#` inside ICU plurals renders Latin `0-9` digits.
- - `Intl` renders `1.234,5` and `10 thg 10, 2026`; 24-hour times.

## Plurals

- `other` ONLY. Classifiers (`các`, `những`) only where the count meaning needs them. Example: `{count, plural, other {# phiên}}`.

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
- - Vietnamese runs long (`không gian làm việc` for workspace); tighten phrasing without dropping meaning; keep precomposed NFC so width measurement is accurate.

## Punctuation & typography

- Quotes, dashes, ellipses: follow this guide's locale conventions inside prose; keep code spans/flags/paths byte-identical to English. Never change non-breaking spaces inside technical strings.
- - Quotes `“ ”`; em dash `" — "` with spaces; ellipsis `…` (convert English `...` to `…`); no space before punctuation. **Always NFC precomposed Vietnamese characters** — never decomposed combining-mark sequences. **Open-syllable `oa`/`uy` tone mark on the FIRST vowel**: `khóa`, `hóa`, `hủy`, `xóa` (matching core wave files); closed syllables (`hoạt`, `thoại`, `toán`, `đoạn`, `khoảng`) stay standard. Code spans, flags, paths byte-identical.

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

> Source: `local-operator/i18n/style-guides/vi.md`. Every linguistic, formality,
> kept-English, orthography, punctuation, and plural rule above and below applies.
> Where the core text mentions TUI `maxCells` / `PERSIST_HINT` / `/help` cell budgets or
> CLI-only flags, the **web Width rules** section above governs console layout instead;
> the linguistic terms, kept-English decisions, and punctuation rules remain binding.
> Core `glossary.md` §1 names (`Local Operator`, `lop`) are kept when cited as upstream
> names, but this product's console brand is `Radient Console` per §1 of our glossary.

# Style guide — Vietnamese (`vi`)

Read with `i18n/glossary.md`; everything here is vi-specific and binding for
translators and the auditor.

## Formality & tone

- Address: **bạn** — recorded decision (the brief floated an anh/chị register,
  rejected): "bạn" is the standard in modern software (Google/Apple/Microsoft
  vi) and matches the terse dev voice; "anh/chị" is banking/customer-service
  register and reads stiff in a terminal tool. "Quý khách" never.
- Vietnamese drops pronouns: do not write "bạn" in every string — it can
  appear at first contact and on blocking decisions; elsewhere plain verbs
  carry the sentence ("Lưu lại", "Thử lại").
- "Vui lòng" only where the English says "please"; prefer direct phrasing.
- Terse; no "!"; verbs unconjugated for labels (Lưu, Tiếp tục, Hủy).
- Sentence case; no Title Case.

## Product-name policy

- Keep exactly as in glossary §1: Local Operator, `lop`, tool names,
  `--flags`, config keys, paths, identifiers — as Latin runs.
- Kept-English technical list: commit, push, pull, merge, token, cache,
  script, prompt, deploy · API, CLI, TUI, JSON, YAML, HTTP, URL — settled in
  vi developer usage.
- Prefer Vietnamese where settled: máy chủ (server), tệp (file), thư mục
  (folder), mạng (network), cài đặt (settings), thiết bị (device), nhóm
  (team), kỹ năng (skill).

## Locale calls (vi)

- session → phiên · wake → thức dậy (intransitive — the agent wakes itself;
  "đánh thức" would be waking someone else)
- tool trace → dấu vết · transcript → bản ghi
- approvals → phê duyệt · schedule → lịch (lên lịch for the verb)
- relay → chuyển tiếp · usage → lượng sử dụng · cost → chi phí
- workspace → không gian làm việc — long; if a width budget cannot take it,
  the wave records "workspace" as the fallback rather than truncating.

## Plurals

- `other` only — Vietnamese has no plural agreement; never add one/other
  branches. Classifiers ("những", "các") only where the count meaning needs
  them. Example: `{count, plural, other {# phiên}}`

## Numbers, dates, digits

- Never hand-written — the formatter renders "1.234,5" and dates
  "10 thg 10, 2026"; 24-hour times.
- Digits: Latin (v1).

## Width rules

- vi runs long; tighten. Budgets: `maxCells` from the en sidecar; pinned:
  PERSIST_HINT 42/43 cells, tip pool 59, `/help` ≈ 55.
- Always the precomposed (NFC) form of Vietnamese characters — never
  decomposed combining-mark sequences, which break width counting and
  rendering in the TUI.
- Recorded width exception: `cli.services_status` in this wave:
  `unsupervised_unknown` reads 84 cells with `rich.cells.cell_len` against the
  78-cell indented budget. `serve_linger_required` is exactly 80 and fits its
  80-cell budget.

## Punctuation & typography

- Quotes: “ ”; em dash " — " with spaces; ellipsis …; no space before
  punctuation.
- Code spans, flags, paths stay byte-identical.

## Wave-2 recorded calls (2026-10-11)

Recorded after the vi wave passed audit; every call below was audited in the
catalogues before landing here.

- runtime kept English (matches es/fr; «môi trường chạy» is long and not label
  register). job → «tác vụ»; setup → «thiết lập» («cài đặt» stays for
  settings); remote access → «truy cập từ xa».
- credentials → «thông tin xác thực». highlights → «điểm nhấn». chief of
  staff → «chánh văn phòng». sticky routing → «định tuyến cố định».
- `host` stays English in the OpenRouter cluster; «máy chủ» is reserved for
  server (MCP server, local API server contexts).
- Orthography for open-syllable oa/uy words: tone mark on the FIRST vowel —
  khóa, hóa, hủy, xóa (đồ họa, chuẩn hóa, lượng tử hóa) — matching the wave
  files; always NFC. Closed syllables (hoạt, thoại, toán, đoạn, khoảng) are
  standard and stay untouched.
- Choice labels: translate plain-word labels (off → «tắt», on → «bật», ask →
  «hỏi trước»); keep config-token labels (auto, manual, true, false, default,
  allow, deny, ordered, round_robin, stdlib, high, med, lo, low, medium,
  female, male, chat_completions, responses, inherit, allowlist, snapcompact,
  context-full, session).
- en ASCII "..." converts to "…".
- Roll terminology (S3b, wave-2 delta): «cuốn chiếu» for the roll (noun «đợt
  cuốn chiếu»); «thành viên» member; «cấp quyền» grant; «cục bộ» local (local
  server sense — «địa phương» stays reserved for timezone-local).
- `wire.slash.fork` is 81 cells by design (en 74): 46-col parity is unreachable
  while keeping «tách nhánh» + «cuộc trò chuyện» (minimum prefix 38 > the
  37-cell bound); `--window` renders whole from 53-col columns. Recorded
  deviation (review m1, option b), endorsed by the post-fix recheck.
- mesh: keep English «mesh» for the feature (settings «Mạng mesh»; the welcome
  tip now agrees). snapshot → «ảnh chụp» — keep it distinct from «ảnh chụp
  màn hình» (screenshots). The cmux qualifier: the welcome tip leads with the
  `cmux:` label; the help uses «Dưới cmux» — both accepted (recheck-verified).
- gateway: keep English «gateway» (relay gateway → «gateway chuyển tiếp»).
  «cổng» is reserved for a network port, so the tunnel.status diagnosis
  "another program holds the port, or the gateway is unhealthy" keeps its two
  suspects distinct (audit a1 VI-02, PR #3931). tunnel likewise stays English
  «tunnel», matching the shipped corpus (VI-01); «đường hầm» is not used.
- node (mesh/cluster node): keep English «node», like «mesh» — «node mesh»,
  «trình duyệt do node quản lý» (`cli.browser_node`, audited 2026-11-13).
  Do not introduce «nút»; it is uncommon for a cluster node in vi dev
  register. install record → «biên bản thiết lập» («hồ sơ» is profile).

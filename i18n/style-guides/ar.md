# Style guide — Arabic (`ar`) — Modern Standard Arabic (MSA)

Read with `i18n/glossary.md` and `docs/I18N.md`. Everything here is binding for `ar` translators and auditors. Runtime locale code: `ar` (`dir: "rtl"`).

## Formality

- Register: **Modern Standard Arabic (MSA, الفصحى) polite-neutral**. ZERO dialectal colloquialisms (`شغّال`, `بتاع`, `إزاي`, `دلوقتي` — none ever).
- Address user via impersonal / verb-forward constructions or `يمكنك` sparingly — like Apple/Microsoft MSA UI: prefer action nouns and imperatives on buttons (`تحميل`, `اختر`, `افتح`, `تأكد`, `تحقّق من`) rather than repeating `يمكنك` in every control. Never ultra-stiff classical legalese or bureaucratic `يرجى` on every line (`يرجى` only where English genuinely says "please" in a formal/blocking body — prefer direct polite imperative `اختر` / `تأكد من`). No `!` in status copy.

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
- Brands and feature names stay **Latin LTR islands** in markup: wrap inline Latin brands (`Radient`, `Radient Console`, `Team Bridge`, etc.) in JSX `<bdi>` or `<span dir="ltr">` (or `<code dir="ltr">` for technical tokens) in component markup — NEVER insert `\u2066`–`\u2069` or RLM/LRM characters into `.json` strings. Because brand names are Latin LTR inside RTL sentences, use `<Trans>`/`tRich` with a `{brand}` placeholder rendered as `<bdi dir="ltr">Radient Console</bdi>` when a colon, slash, or parenthesis sits right next to the brand and could flip visual order.

## Kept-English technical list

- Shared technical/acronym set (kept Latin): `MCP`, `API`, `OAuth`, `SSO`, `SAML`, `SCIM`, `MFA`, `2FA`, `URL`, `JSON`, `SDK`, `CLI`, `JWT`, `CSV`, `PDF`, `Stripe`, `Google`, `Microsoft`, `GitHub`, `Slack`, `OpenAI`, `Anthropic` (plus `TUI`, `YAML`, `HTTP`, `GPU` where used).
- Also kept Latin: model IDs (`openai/gpt-…`), scope tokens (`mcp:read`, `openid`), header
  names (`Authorization`, `Bearer` scheme token), git/CLI subcommands, and environment
  variable names.
- **`Hosted MCP` (pinned ONE rule everywhere):** `MCP` stays Latin; `Hosted` translates
  naturally per locale (see glossary `Hosted MCP` row).
- **`API key` (pinned rule):** `API` always stays Latin; `key` translates per the glossary
  `API key` row (`clé API`, `clave de API`, `API密钥`, …).
- Arabic MSA console terms (pinned — follow `i18n/glossary.md`):
  - `agent` → **`وكيل`** (plural `وكلاء`) — NEVER `عميل` (which means client/customer — confirmed dominant on Arabic dev pages `وكيل برمجة` / `وكيل ذكاء اصطناعي`).
  - `subagent` → `وكيل فرعي` (keep this exact compound, never `وكيل تابع` interchangeably).
  - `session` → `جلسة` (plural `جلسات`); `tool` → `أداة` (plural `أدوات`); `model` → `نموذج` (plural `نماذج`); `tool call` → `استدعاء أداة`.
  - `workspace` → `مساحة العمل` (never `مجلد` = folder).
  - `prompt` → **`موجّه`** (MSA technical standard with shadda on ج — `برومبت` colloquial loan not used in formal labels).
  - `skill` → `مهارة` (plural `مهارات`).
  - Three-way distinction never to blur: **`approval` → `موافقة`** (approval decision), **`permission` → `إذن`** (permission grant, plural `أذونات`), **`consent` (OAuth authorization grant) → `تفويض`**.
  - `settings` → `الإعدادات` on standalone labels (in compounds Arabic drops definite article naturally: `إعدادات الحساب`, `إعدادات الفوترة` — both `الإعدادات` label and compound `إعدادات …` are correct Arabic grammar).
  - `download` → **`تحميل`** (pinned everywhere — never mix `تنزيل` for download buttons).
  - `context` → `سياق`; `memory` → `ذاكرة`; `terminal` → `الطرفية`; generic non-brand console → `وحدة التحكم` (brand `Radient Console` stays Latin); `billing` → `فوترة` (label `الفوترة`); `balance` → `رصيد` (label `الرصيد`); `credits` → `أرصدة` (prepaid credit amounts — never `اعتمادات` which means credentials); `invoice` → `فاتورة`; `payment method` → `طريقة الدفع`; `API key` → `مفتاح API`; `error` → `خطأ`; `routing` → `توجيه`; `Language` → `اللغة`.
  - `AI` in Arabic labels: primary MSA term `الذكاء الاصطناعي` / `ذكاء اصطناعي` (`وكلاء ذكاء اصطناعي`, `وكيل ذكاء اصطناعي`); Latin `AI` is also natural in short tech labels — pick one form per surface consistently (glossary prose prefers MSA `الذكاء الاصطناعي`).

## Digits

- **Latin digits `0-9` in EVERY locale** (`hi` and `ur` included — Devanagari `०१२`, Urdu
  `۱۲۳`, and Arabic-Indic `٠١٢` digits are forbidden in strings). Never hardcode digits into
  prose that belong in `{count}`/`{n, number}` placeholders.
- Never hand-format numbers, currencies, or dates in strings. Call the formatter layer
  (`formatNumber`, `formatMoney`, `formatDate`, `formatTime`, `formatDateTime` from
  `@/i18n/format` or `useI18n()`): `ar` uses `localeForIntl("ar")` = `ar-u-nu-latn` so even
  `#` inside ICU plurals renders Latin `0-9` digits.
- - **Latin digits `0-9` everywhere** — formatter layer resolves `ar` to **`ar-u-nu-latn`** (`localeForIntl('ar')`) so `Intl.NumberFormat` and ICU `#` both emit `0-9` (`1,234.5`), NEVER Eastern Arabic-Indic `٠١٢` (U+0660–U+0669). Gregorian calendar (`calendar: 'gregory'` default in `formatDate`/`formatDateTime`) — never Hijri year on Gregorian billing dates. Currency USD rendered via `formatMoney` (`ar-u-nu-latn` formats USD symbol appropriately).

## Plurals

- ALL SIX CLDR categories from `Intl.PluralRules("ar")`: `zero` (0), `one` (1), `two` (2), `few` (3–10 mod 100), `many` (11–99 mod 100), `other` (100+, decimals) — `check.mjs` fails any missing category. Write TRUE Arabic forms, never copy English `one`/`other`:
  - `zero`: `لا توجد عناصر` or `# عنصر` — pin `لا توجد …` / `0 …` consistently per message
  - `one`: `# عنصر واحد` or `عنصر واحد`
  - `two`: TRUE dual noun — `عنصران` (nominative) / `عنصرين` (oblique), e.g. `{count, plural, ..., two {# عنصران} ...}` — NEVER `# عناصر` for 2!
  - `few` (3–10): number + PLURAL noun — `# عناصر` / `# وكلاء`
  - `many` (11–99) and `other` (100+, decimals): number + SINGULAR accusative noun (`تمييز`) — `# عنصرًا` / `# وكيلًا` (tanwin `ً` U+064B on accusative noun)
  Never pluralize by appending suffixes mechanically; write full native 6-branch templates.

- Every `plural` ICU message MUST include `other` AND every category in
  `Intl.PluralRules(code).resolvedOptions().pluralCategories` (`check.mjs`
  enforces this mechanically and reports `invalid-plural-categories`).
- `#` renders the locale-formatted number (`Intl.NumberFormat(localeForIntl(code))`) —
  never pre-format or hand-write numbers inside branches.
- NEVER write `count === 1 ? ... : ...` ternaries in TSX/TS (banned by `docs/I18N.md`).

## RTL

- **`dir="rtl"` on `<html>` and mirrored layout.** Full web mirroring for MSA (`dir` set from manifest by `I18nProvider` and server layout).
- Use **CSS logical properties/utilities** (`ms-*`/`me-*`, `ps-*`/`pe-*`, `start`/`end`, `text-start`/`text-end`) rather than physical left/right margins/padding. Directional navigation chevrons mirror in RTL; universal icons (play, external-link per icon set) follow house icon policy.
- `LanguageSwitcher` items carry `lang="ar" dir="rtl"` spans so العربية renders RTL inside an LTR dropdown and inside the RTL page.
- **LTR islands for Latin tokens:** model IDs (`openai/gpt-…`), URLs, flags, CLI commands (`npm install …`), scope tokens (`mcp:read`), version strings (`v0.80.22`), and API keys go in `<code dir="ltr">` or `<span dir="ltr">`/`<bdi>` so hyphens, slashes, dots, and colons never reorder visually around RTL parentheses or `:` punctuation. Never try to fix reordering by inserting invisible bidi characters into strings.
- **Fonts & line-height:** render in the platform/system Arabic UI font stack (and Noto Naskh Arabic / Noto Sans Arabic fallbacks — Nastaliq is Urdu style and not the default Arabic UI face, though system Arabic-script fonts all need diacritic headroom). Use comfortable **line-height `>= 1.6` (`leading-relaxed`)** on Arabic body/label text so shadda (`ّ`) and fatha/damma diacritics (e.g. in `موجّه`, `وكيلًا`) never clip in tight badges or headings; avoid `leading-none` on Arabic strings.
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
- - Arabic runs roughly comparable to or slightly longer than English in character count (connected script is compact horizontally but ascenders/dots extend vertically). Keep nav labels to 1–3 words; never elongate with tatweel `ـ` to "fill" space.

## Punctuation & typography

- Quotes, dashes, ellipses: follow this guide's locale conventions inside prose; keep code spans/flags/paths byte-identical to English. Never change non-breaking spaces inside technical strings.
- - Arabic punctuation: Arabic comma `،` (U+060C), Arabic semicolon `؛` (U+061B), Arabic question mark `؟` (U+061F), full stop `.` (MSA UI standard uses `.` — do NOT use Urdu `۔` in Arabic). Quotes: `«…»` or `”…“` — pin **`«…»`** (guillemets without added spaces, or standard `“…”` — use **`«…»`** consistently across `ar` strings; never mix styles within a namespace). Ellipsis `…` (U+2026).
  - **Tatweel / kashida `ـ` (U+0640) is FORBIDDEN** in UI strings (manual letter-stretching breaks shaping and truncation).
  - Definite article `الـ` follows Arabic grammar in prose; nouns in construct state (إضافة, e.g. `مساحة العمل`, `طريقة الدفع`, `كلمة المرور`) never carry `الـ` on the first noun — keep glossary compounds exact.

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

`ar` decisions derive from native MSA research (2026-12-25): MSA polite-neutral register, `وكيل` (never `عميل`), `جلسة`, `مساحة العمل`, `موجّه`, `مهارة`, `موافقة` vs `إذن` distinction, `تحميل` for download, `اللغة` for Language, and full 6-category CLDR plurals (section `## Plurals` above).

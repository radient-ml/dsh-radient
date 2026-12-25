# Glossary — Radient Console (`user-console` i18n)

One term, one decision, for every locale. Translators and auditors cite this file;
the per-locale style guides (`i18n/style-guides/<code>.md`) carry locale mechanics
and must never contradict this file. The 10 target locale columns appear in the
order `fr · es · zh-CN · ru · vi · ur · hi · ar · ko · pt`.

Two rules for reading a row:

- **Policy** is *translate* (preferred citation renderings given per locale) or
  *keep English* (brand, plan tier, or machine token — never translated).
- **Citation forms inflect naturally in sentences.** Russian case endings
  (`сессия` → `сессии` / `сессий`), Arabic dual/plural/definite-article forms
  (`وكيل` → `وكلاء`, `الوكيل`), Hindi/Urdu postpositions and oblique plurals
  (`सत्र` → `सत्रों`, `ایجنٹ` → `ایجنٹس`), and French/Spanish contractions (`d’agent`, `de API` → `de l’API`) are grammar,
  NOT a new term. A row is violated by a different *term* (or a synonym swap),
  never by a grammatically required inflection. Brand and plan-tier names in §1
  are the sole exception: they NEVER inflect, decline, or change case.

## 1. Brand and product-surface names (never translated)

| Name | Rule |
|---|---|
| `Radient` | keep as-is — exact capital `R`, never `Radient` inflected, never transliterated (`Радиент`, `رادیانت`, `ラジエント` all forbidden) |
| `Radient Console` | keep as-is — full product name in EVERY locale: exact capital `R` and `C`, one single ASCII space (`U+0020`), never shortened to `Console` as a brand substitute and never inflected. Restructure the surrounding sentence in target grammar around the Latin name. Its `R`/`C` capitalization overrides locale sentence-case rules. Generic word “console” meaning a non-brand terminal/console still translates. |
| `Radient Pass` | keep as-is — prepaid inference pass brand; never translate `Pass` or inflect |
| `Local Operator` | keep as-is — upstream harness product name |
| `lop`, `lo` | keep as-is (CLI commands) |

**Never inflect a brand.** Because Russian, Arabic, Urdu, and Hindi normally decline
nouns after prepositions, restructure the sentence or use an indeclinable construction
around the Latin name (e.g. ru `в приложении Radient Console`, never `Radient Console-ом`
or Cyrillic respelling; ar use `<bdi>`/`dir="ltr"` LTR islands in JSX or Unicode isolation
at the LAYER level — see RTL rule — while keeping stored strings free of bidi controls).

### 1.1 Feature product names — Latin in nav and labels

Feature product names **`Team Bridge`**, **`Agent Hub`**, **`Guard`**, **`Vault`** /
**`Vaults`**, **`Vault Cards`**, **`Crossing`**, and **`Voice Lock`** stay **Latin product
names in navigation items, tabs, buttons, and section headings in EVERY locale**, while
all surrounding prose translates naturally. Never transliterate them into Cyrillic,
Arabic, Urdu, Devanagari, Hangul, or CJK, and never shorten `Team Bridge` to `Bridge`
when naming the product surface. In long prose a style guide MAY add a short native
explanatory descriptor alongside the Latin name on first mention (never replacing it).

### 1.2 Plan tier name `Team`, `Hosted MCP`, and `API key`

- **`Team` plan tier stays Latin `Team`.** Core `glossary.md` and style guides translate
  the generic noun `team` (`équipe`, `equipo`, `团队`, …) and keep named `Radient Team`
  plan references byte-identical. In this console we pin ONE unambiguous split:
  the generic `team` noun and the `/dashboard/team` nav item translate per the `team`
  row below; the **commercial plan tier name** `Team` (as in `Team plan`, `Team trial`,
  `Radient Team`) stays Latin `Team`, indeclinable, while the word `plan`/`trial` around
  it translates per locale (`forfait Team`, `plan Team`, `тариф Team`, `Team方案` in zh-CN
  with NO CJK-Latin space). Never render `équipe plan` or `equipo Team` by translating
  `Team` as the group noun.
- **`Hosted MCP`:** `MCP` always stays Latin; `Hosted` translates naturally per locale
  (see the `Hosted MCP` row in §3). Do not keep `Hosted` English.
- **`API key`:** `API` always stays Latin (`API`, never transliterated); `key` translates
  per the `API key` row below (including each locale's spacing rule — `API密钥` in zh-CN
  with no CJK-Latin space). The key VALUE itself is a secret and never enters copy.

### 1.3 Kept-English technical tokens (all locales)

- Protocol/standard acronyms and formats: `MCP`, `API`, `OAuth`, `SSO`, `SAML`, `SCIM`,
  `MFA`, `2FA`, `URL`, `JSON`, `SDK`, `CLI`, `JWT`, `CSV`, `PDF`, `HTTP`, `TLS`, `DNS`, `CI`, `IdP`, `SP`, `OTP`.
- Vendor/product proper names: `Stripe`, `Google`, `Microsoft`, `GitHub`, `Slack`,
  `OpenAI`, `Anthropic`, `Cloudflare`, `MongoDB`, `Redis`, `Vercel`, `macOS`, `Windows`, `Linux`.
- Machine strings (byte-identical, never translated, never inside translated grammar
  inflections): model IDs (`openai/gpt-…`, `anthropic/claude-…`), OAuth/API scope tokens
  (`mcp:read`, `mcp:write`, `openid`, `profile`, `email`), enum/status/error codes,
  webhook event names, tool names, `--flags`, commands, file paths, URLs, email
  addresses, and API keys/secrets. Backticked/code spans stay byte-identical.
- Model-facing text (system prompts, prompt templates, tool descriptions sent to
  models) NEVER translates — only human-facing UI copy is localized.

## 2. Formatting decisions (shared, binding)

| Topic | Decision |
|---|---|
| digits | **Latin digits `0-9` in EVERY locale**, including `ar`, `ur`, `hi` — never Arabic-Indic `٠-٩` or Devanagari `०-९`. `localeForIntl("ar")` is `"ar-u-nu-latn"` so `Intl` `#` and `{n, number}` also print Latin digits. |
| grouping/decimal | Never hand-written — `formatNumber`/`Intl.NumberFormat`: `en`/`zh-CN`/`ur`/`ko`/`ar` `1,234.5` · `fr` `1 234,5` (U+202F) · `es`/`vi`/`pt` `1.234,5` · `ru` `1 234,5` (NBSP) · `hi` `12,34,567.5` (Indian grouping). |
| plurals | **ICU `{count, plural, ...}` only** — never `count === 1 ?` ternaries and never fragment concatenation. Every cardinal `plural` message MUST contain `other` AND every category of `Intl.PluralRules(code).resolvedOptions().pluralCategories` (measured on Node 24 / CLDR below). `#` formats the number via `Intl` — never put `{count}` pre-formatted inside `#`'s place by hand unless string needs the exact number token. |
| measured plural categories | `en` `one/other` (0→other) · `fr` `one/many/other` (0→one) · `es` `one/many/other` (0→other) · `zh-CN` `other` · `ru` `one/few/many/other` (0→many) · `vi` `other` · `ur` `one/other` (0→other) · `hi` `one/other` (0→one) · `ko` `other` · `ar` `zero/one/two/few/many/other` (all 6!) · `pt` `one/many/other` (0→one). Keep the empty-category branches short and grammatical (e.g. `fr`/`es`/`pt` `many` typically `# de <noun>` / `%` forms — never omit the key). |
| `ar` plurals | Write TRUE Arabic cardinal forms, never English `one/other` copied into 6 keys: `zero` (`لا يوجد …` or `#` form), `one` (singular noun, `1` with noun or `واحد` construction), `two` (TRUE dual `وكيلان`/`جلسة` dual ending `-ان`/`-ين` — not `2 وكيل`), `few` (3–10: number + plural noun in accusative/genitive rule, e.g. `# وكلاء` / `# جلسات`), `many` (11–99: number + singular noun accusative, e.g. `# وكيلًا`), `other` (100+, decimals: `# وكيل` or appropriate form). Native audit required. |
| `ko` plurals | `other` only. Korean nouns do not inflect for number: NEVER spam `-들` (`에이전트들` in every count string sounds robotic). |
| dates/times | `formatDate`/`formatTime`/`formatDateTime` only — default `{ calendar: "gregory" }` (`ar` would otherwise default to Islamic-umalqura in CLDR) and pass `timeZone` explicitly when a surface requires a fixed zone. Never hand-built patterns or `toLocaleString("en-US")`. |
| currency | `formatMoney` (`Intl.NumberFormat` `style: "currency"`, default `USD`) — never concatenate `"$" + amount`. |
| formality | Per style guide: `fr` `vous` lowercase, `es` `tú`, `zh-CN` `你` (drop pronoun where natural), `ru` `вы` lowercase, `vi` `bạn` or drop pronoun, `ur` `آپ`, `hi` `आप`, `ar` MSA polite-neutral verb-forward (`يمكنك` sparingly), `ko` 합니다체 polite sentences + concise noun buttons, `pt` `você` or drop pronoun. |
| RTL | `ar` and `ur` are `dir: "rtl"` — full mirroring on web via DOM `dir`/`lang` on `<html>` and local islands, CSS logical properties (`ps-`/`pe-`/`ms-`/`me-`/`start`/`end`), `<bdi>` or `<span dir="ltr">`/`<code dir="ltr">` for Latin code/model IDs/URLs/brands. **NEVER insert manual bidi control characters (`\u061C`, `\u200E`, `\u200F`, `\u2066`–`\u2069`) into catalogue strings** (`check.mjs` fails them with `bidi-control`). |
| placeholders | ICU `{arg}` argument names and `<tag>...</tag>` tag names form an EXACT SET match with English (`check.mjs` `invalid-placeholder` / `invalid-tag`). Never rename, drop, or add a placeholder; reordering in prose IS allowed and encouraged for natural grammar. `%s` tokens never appear in ICU strings. |
| NFC & Unicode | All strings NFC-normalized (`check.mjs` `non-nfc`). `ur` must use Urdu `ک` (`U+06A9`) and `ی` (`U+06CC`) — never Arabic `ك` (`U+0643`) or `ي` (`U+064A`), which `check.mjs` fails with `ur-arabic-orthography`. |

## 3. Core terminology (citation forms)

| Term | Policy | fr | es | zh-CN | ru | vi | ur | hi | ar | ko | pt | uk | Notes |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| agent | translate | agent | agente | 智能体 | агент | tác nhân | ایجنٹ | एजेंट | وكيل | 에이전트 | agente | агент | ar NEVER `عميل` (client/customer); `task(agent=…)` role names stay Latin |
| session | translate | session | sesión | 会话 | сессия | phiên | سیشن | सत्र | جلسة | 세션 | sessão | сесія | feminine in fr/es/ru; never `نشست` (meeting) in `ur` |
| subagent | translate | sous-agent | subagente | 子智能体 | субагент | tác nhân con | ذیلی ایجنٹ | उप-एजेंट | وكيل فرعي | 하위 에이전트 | subagente | субагент | core renderings; `hi` always उप-एजेंट |
| tool | translate — tool names stay | outil | herramienta | 工具 | инструмент | công cụ | ٹول | टूल | أداة | 도구 | ferramenta | інструмент | tool identifiers (`bash`, `read`, …) stay Latin |
| model | translate — model IDs stay | modèle | modelo | 模型 | модель | mô hình | ماڈل | मॉडल | نموذج | 모델 | modelo | модель | model IDs like `openai/gpt-5` stay byte-identical Latin |
| workspace | translate | espace de travail | espacio de trabajo | 工作区 | рабочее пространство | không gian làm việc | ورک اسپیس | कार्यक्षेत्र | مساحة العمل | 작업 공간 | espaço de trabalho | робоча область | never `carpeta`/`مجلد`/`pasta` (folder); `vi` width fallback `workspace` per vi.md |
| settings | translate | paramètres | ajustes | 设置 | настройки | cài đặt | ترتیبات | सेटिंग्स | الإعدادات | 설정 | configurações | налаштування | macOS/3rd-party OS labels stay English verbatim in ur/hi per OS policy |
| account | translate | compte | cuenta | 账户 | аккаунт | tài khoản | اکاؤنٹ | खाता | حساب | 계정 | conta | обліковий запис | user account, not billing ledger account (context decides in note) |
| team | translate — `Team` plan tier stays Latin | équipe | equipo | 团队 | команда | nhóm | ٹیم | टीम | فريق | 팀 | equipe | команда | paid plan tier name `Team` (`Team plan`, `Team trial`, `Radient Team`) stays Latin `Team` — see §1.2 |
| organization | translate | organisation | organización | 组织 | организация | tổ chức | تنظیم | संगठन | مؤسسة | 조직 | organização | організація | tenant org entity |
| member | translate | membre | miembro | 成员 | участник | thành viên | رکن | सदस्य | عضو | 구성원 | membro | учасник | ru `участник` and vi `thành viên` follow core wave-2 calls (not `пиры`/peers) |
| role | translate | rôle | rol | 角色 | роль | vai trò | کردار | भूमिका | دور | 역할 | função | роль | RBAC role label (owner/admin/member role names map via keys, never hardcode English) |
| permission | translate | permission | permiso | 权限 | разрешение | quyền | اجازت | अनुमति | إذن | 권한 | permissão | дозвіл | permission GRANT = `إذن` in ar (distinct from approval decision `موافقة`); ru `право` allowed for a named grant token |
| scope | translate — scope tokens stay | portée | ámbito | 范围 | область доступа | phạm vi | اسکوپ | स्कोप | نطاق الأذونات | 범위 | escopo | область доступу | OAuth/API scope tokens (`mcp:read`, `openid`) NEVER translate; ar distinguishes DNS domain `نطاق` |
| approval | translate | approbation | aprobación | 审批 | одобрение | phê duyệt | منظوری | स्वीकृति | موافقة | 승인 | aprovação | схвалення | ru plural `одобрения` (never `подтверждения`), ur plural `منظوریاں`, hi plural `स्वीकृतियाँ`; `/approvals` stays |
| credits | translate | crédits | créditos | 额度 | кредиты | credit | کریڈٹس | क्रेडिट | أرصدة | 크레딧 | créditos | кредити | prepaid inference credit amounts — ar NEVER `اعتمادات` (credentials); vi keeps `credit` |
| balance | translate | solde | saldo | 余额 | баланс | số dư | بیلنس | बैलेंस | رصيد | 잔액 | saldo | баланс | current prepaid balance — UI label in ar `الرصيد` (definite article) |
| billing | translate | facturation | facturación | 账单 | биллинг | thanh toán | بلنگ | बिलिंग | فوترة | 결제 | cobrança | оплата | pt pins **`cobrança`** everywhere for billing (never mixing `faturação`/`cobrança`); ar label `الفوترة`; ko charging `청구` |
| plan | translate — plan tier names stay | forfait | plan | 方案 | тариф | gói | پلان | प्लान | خطة | 요금제 | plano | тариф | plan noun translates; tier names (`Team`, `Free`, `Enterprise` when branded) per §1.2 |
| subscription | translate | abonnement | suscripción | 订阅 | подписка | gói đăng ký | سبسکرپشن | सदस्यता | اشتراك | 구독 | assinatura | підписка | recurring plan subscription |
| invoice | translate | facture | factura | 发票 | счёт | hóa đơn | انوائس | इनवॉइस | فاتورة | 청구서 | fatura | рахунок-фактура | billing document (hi `इनवॉइस`, not shipping `चालान`) |
| payment method | translate | moyen de paiement | método de pago | 支付方式 | способ оплаты | phương thức thanh toán | ادائیگی کا طریقہ | भुगतान का तरीका | طريقة الدفع | 결제 수단 | método de pagamento | спосіб оплати | card / Stripe payment instrument |
| usage | translate | utilisation | uso | 用量 | использование | lượng sử dụng | استعمال | उपयोग | استخدام | 사용량 | uso | використання | inference consumption (core glossary §2) |
| cost | translate | coût | coste | 费用 | стоимость | chi phí | لاگت | लागत | تكلفة | 비용 | custo | вартість | es **`coste`** (never `costo` — standardized per es.md); ru inflect cases |
| API key | translate — `API` stays Latin | clé API | clave de API | API密钥 | API-ключ | khóa API | API کلید | API कुंजी | مفتاح API | API 키 | chave de API | ключ API | `API` always Latin; zh-CN NO space between `API` and `密钥` per zh-CN.md |
| token | translate or keep per locale | token | token | token | токен | token | ٹوکن | टोकन | رمز | 토큰 | token | токен | auth/bearer token; zh-CN keeps Latin `token` for LLM tokens (`令牌` for auth secrets per zh-CN.md); ar `رمز` |
| tunnel | translate — product paths stay | tunnel | túnel | 隧道 | туннель | tunnel | ٹنل | टनल | نفق | 터널 | túnel | тунель | personal tunnel — vi keeps English `tunnel` (never `đường hầm` per vi.md) |
| webhook | per-locale (table) | webhook | webhook | webhook | вебхук | webhook | ویب ہک | वेबहुक | webhook | 웹훅 | webhook | вебхук | endpoint URLs and secret tokens stay byte-identical |
| domain | translate | domaine | dominio | 域名 | домен | tên miền | ڈومین | डोमेन | نطاق | 도메인 | domínio | домен | DNS domain / hostname; actual hostnames never translate |
| integration | translate | intégration | integración | 集成 | интеграция | tích hợp | انٹیگریشن | इंटीग्रेशन | تكامل | 통합 | integração | інтеграція | connected third-party app integration |
| connection | translate | connexion | conexión | 连接 | подключение | kết nối | کنکشن | कनेक्शन | اتصال | 연결 | conexão | підключення | active link to a server/provider |
| assistant | translate | assistant | asistente | 助手 | ассистент | trợ lý | اسسٹنٹ | सहायक | مساعد | 어시스턴트 | assistente | асистент | distinct from `agent` (agents act autonomously) |
| application | translate — OAuth app client IDs stay | application | aplicación | 应用 | приложение | ứng dụng | ایپ | ऐप | تطبيق | 앱 | aplicativo | застосунок (`uk`: never `додаток` = appendix) | pt **`aplicativo`** (PT-BR, never `aplicação` as primary label); client IDs stay Latin |
| consent | translate | consentement | consentimiento | 同意 | согласие | đồng ý | رضامندی | सहमति | تفويض | 동의 | consentimento | згода | OAuth consent grant — ar `تفويض` so it never collides with approval `موافقة` or permission `إذن` |
| security | translate | sécurité | seguridad | 安全 | безопасность | bảo mật | سیکیورٹی | सुरक्षा | أمان | 보안 | segurança | безпека | security settings section (ar UI label `الأمان`) |
| password | translate | mot de passe | contraseña | 密码 | пароль | mật khẩu | پاس ورڈ | पासवर्ड | كلمة المرور | 비밀번호 | senha | пароль | never log or interpolate passwords into unescaped strings |
| two-step verification | translate — `2FA`/`MFA` stay | vérification en deux étapes | verificación en dos pasos | 两步验证 | двухэтапная проверка | xác minh hai bước | دو مرحلہ تصدیق | दो चरणीय सत्यापन | التحقق بخطوتين | 2단계 인증 | verificação em duas etapas | двоетапна перевірка | `MFA` and `2FA` acronyms also kept Latin when source uses them; Latin `2` in ko |
| verification code | translate | code de vérification | código de verificación | 验证码 | код подтверждения | mã xác minh | تصدیقی کوڈ | सत्यापन कोड | رمز التحقق | 인증 코드 | código de verificação | код підтвердження | OTP codes themselves are digits in `{code}` placeholders |
| profile | translate | profil | perfil | 个人资料 | профиль | hồ sơ | پروفائل | प्रोफ़ाइल | ملف شخصي | 프로필 | perfil | профіль | user profile — vi `hồ sơ` distinct from install record `biên bản thiết lập` |
| audit log | translate | journal d’audit | registro de auditoría | 审计日志 | журнал аудита | nhật ký kiểm toán | آڈٹ لاگ | ऑडिट लॉग | سجل التدقيق | 감사 로그 | log de auditoria | журнал аудиту | fr curly apostrophe `’` U+2019 |
| trace | translate | trace | traza | 轨迹 | трассировка | dấu vết | ٹریس | ट्रेस | تتبّع | 트레이스 | trace | трейс | tool trace per core glossary (`trace` fr/pt kept short) |
| error | translate | erreur | error | 错误 | ошибка | lỗi | خرابی | त्रुटि | خطأ | 오류 | erro | помилка | error codes themselves map via stable `code` lookup — never translated |
| routing | translate | routage | enrutamiento | 路由 | маршрутизация | định tuyến | روٹنگ | रूटिंग | توجيه | 라우팅 | roteamento | маршрутизація | model routing (Radient Auto Routing feature name keeps `Radient` Latin) |
| prompt | translate | prompt | prompt | 提示词 | промпт | prompt | پرامپٹ | प्रॉम्प्ट | موجّه | 프롬프트 | prompt | промпт | ar MSA `موجّه` (shadda U+0651); model-facing prompt templates NEVER translate |
| skill | translate — `skill` names stay Latin | compétence | habilidad | 技能 | навык | kỹ năng | مہارت | कौशल | مهارة | 스킬 | habilidade | навичка | pt pins **`habilidade`**; skill IDs/invocations stay byte-identical Latin |
| Hosted MCP | translate `Hosted` — keep `MCP` | MCP hébergé | MCP alojado | 托管MCP | управляемый MCP | MCP được lưu trú | ہوسٹ شدہ MCP | होस्ट किया गया MCP | MCP مستضاف | 호스팅된 MCP | MCP hospedado | керований MCP | Pinned ONE rule: `MCP` stays Latin, `Hosted` translates naturally per locale |
| download | translate | télécharger | descargar | 下载 | скачать | tải xuống | ڈاؤن لوڈ | डाउनलोड | تحميل | 다운로드 | baixar | завантажити | ar pins **`تحميل`** everywhere (never mixing `تنزيل`); vi pins `tải xuống`; pt infinitive `baixar` (CTA `Baixar`) |

### Terminology footnotes

1. **Korean “free” (no-charge) spelling:** exact codepoints `U+BB34 U+B8CC` (`\uBB34\uB8CC` in JS/TS escapes) = `무료` — HANGUL SYLLABLE MU (`U+BB34`) + HANGUL SYLLABLE RYO (`U+B8CC`). Write it from codepoints, never by eyeballing glyph shapes. Korean `agent` = `에이전트` and `session` = `세션` per native research.
2. **Arabic three-way action/permission/consent split (never collapse):** approval decision = `موافقة` (plural الموافقات), permission grant = `إذن` (plural أذونات), OAuth access consent/authorization = `تفويض` (or `الموافقة على الوصول` only if explicitly recording consent to terms — keep OAuth scope authorization as `تفويض` so it never collides with `approval`).
3. **Arabic credits vs balance:** `credits` (prepaid credit units/top-ups) = `أرصدة`; `balance` (current total) = `رصيد` (`الرصيد` in labels). NEVER translate credits as `اعتمادات` (credentials). `settings` = `الإعدادات` in standalone nav/labels and `إعدادات` in compounds (`إعدادات الحساب`); `usage` = `استخدام` (`الاستخدام` in labels). Download = **`تحميل`** everywhere (`تنزيل` never mixed in).
4. **`es` standardization:** `coste` (never `costo`), `tú` (never `usted`/`vosotros`), `ajustes` (settings), `equipo` (team, never `ordenador`-style regionisms — neutral `computadora` for computer). Infinitive action labels (`Guardar`, `Cancelar`), `caché` (not `cache`).
5. **`fr` conventions:** `vous` lowercase mid-sentence, never `tu` and never capitalized `Vous`; `session` feminine; kept-English technical words per `fr.md` (`token`, `prompt`, `commit`, `push`, `pull`, `merge`, `runtime`, `cache`, `endpoint`, `bearer`); curly apostrophe `’` U+2019 and narrow no-break space `U+202F` before `: ; ! ?` inside prose only.
6. **`zh-CN` spacing & pronouns:** `你` (never `您`), drop repeated pronouns verb-forward; **no space between CJK and Latin/digit runs** (`API密钥`, `托管MCP`, `Team方案`, `1个` — count with ICU `#` + noun without inserting spaces: `{count, plural, other {#个项目}}` or `{count, plural, other {共 # 个项目}}` — inside a plural branch `#` already formats the number so write `#个项目` / `# 个项目`? Pin: NO space around CJK in static copy and plural branches: `{count, plural, other {#个项目}}`); full-width punctuation `，。：；！？、；“”（）`, ellipsis `……`, no sentence-final `。` on short labels. LLM tokens keep Latin `token` (auth tokens `令牌`); avoid `词元`.
7. **`ru` inflection & terms:** `вы` lowercase; infinitive action labels; `member` = `участник`; `approval` = `одобрение` (plural `одобрения`, never `подтверждения`); `token` = `токен` (LLM), `кэш` in Cyrillic; `runtime` = `рантайм`; `job` = `задание`; `credentials` = `учётные данные`; never build Russian sentences by concatenating translated fragments (`{prefix} {noun}` breaks case government).
8. **`vi` terms:** `bạn` or drop pronoun (never `Quý khách`); `team` = `nhóm`; `member` = `thành viên`; `agent` = `tác nhân`; `tunnel` stays Latin `tunnel` (never `đường hầm`); `runtime` stays Latin `runtime`; `host` stays `host` in OpenRouter contexts while `máy chủ` = server; `settings` = `cài đặt` (`thiết lập` = setup); `credits` keeps `credit`; open-syllable `oa`/`uy` tone mark on FIRST vowel (`khóa`, `hủy`, `xóa`, `hóa`); always NFC; English `...` becomes `…`.
9. **`ur` orthography & fonts:** polite `آپ`; `session` = `سیشن` (never `نشست` meeting); `agent` = `ایجنٹ`; `workspace` = `ورک اسپیس`; `settings` = `ترتیبات`; `save` = `محفوظ کریں`; `usage` = `استعمال`; settled loans in Urdu script (`ٹوکن`, `فائل`, `ڈیوائس`); **always Urdu `ک` (`U+06A9`) and `ی` (`U+06CC`)**, never Arabic `ك`/`ي` (nor `ہ` `U+06C1` vs Arabic `ه` `U+0647` — use `ہ`); retroflex `ٹ ڈ ڑ ں` preserved; punctuation `۔` `،` `؟` `؛` and quotes “ ”; macOS system labels stay English verbatim with optional Urdu gloss in brackets.
10. **`hi` conventions:** polite `आप` (never `तुम`/`तू`), prefer `अपने` reflexive over repeated `आपका`; `session` = `सत्र` (not colloquial सेशन), `approval` = `स्वीकृति` (plural `स्वीकृतियाँ`), `member` = `सदस्य`, `skill` = `कौशल`; polite imperative infinitives `सहेजें`, `रद्द करें`, `हटाएँ`; nukta `़` kept consistently (`फ़ाइल`, `ज़रूरी`); danda `।` ends prose sentences (Latin `,` and `?`/`!`, quotes “ ”, NO space before danda or comma); generous line-height for Devanagari matras.
11. **`ko` conventions:** polite `합니다체` (`-습니다`/`-세요`) in descriptive/help sentences and concise noun/`-하기` labels on buttons (`저장`, `설치하기`); drop `당신의`/`귀하의` possessive pronouns in most strings; `AI` Latin standard; `worktree` kept Latin; `에이전트` / `세션` / `작업 공간` per §3; free-of-charge = codepoints `U+BB34 U+B8CC` (`\uBB34\uB8CC`, two syllables, see footnote 1 — never misspell with a batchim on the first syllable); Language = `언어`.
12. **`pt` is Brazilian-neutral (`pt` under `pt`, `og:locale` `pt_BR` if ever tagged):** never PT-PT `equipa`/`descarregar`/`ecrã`/`tu` — use `equipe` (team), `baixar` (download, CTA `Baixar`), `tela` (screen), `você` or impersonal/drop pronoun (never `tu`/`vós`/`o senhor`). **Billing term pinned: `cobrança`** (for billing menu/flow; `fatura` = invoice, `pagamento` = payment). `team` = `equipe` in console (never `equipa`; `time` reserved for marketing prose phrases like `time de agentes` only on marketing pages, NOT console glossary strings); `application` = `aplicativo`; `skill` = `habilidade`; `prompt`/`token`/`webhook`/`trace` kept Latin per dev register; `open source` concept = `código aberto` (NEVER Spanish `código abierto`); `workspace` = `espaço de trabalho` (never `pasta`); Language = `Idioma`; plurals include `one`, `many`, `other` per `Intl.PluralRules("pt")` (`0` → `one` in CLDR `pt`).

## 4. How to change this file

- Add a row in the wave that first introduces a new cross-surface concept; never
  let two namespaces coin two words for the same concept.
- A per-locale exception must be recorded BOTH in the locale's style guide (with
  reason) and in the row's Notes cell so auditors see it at lookup time.
- `check.mjs` enforces `ur` kaf/yeh codepoints, bidi-control bans, NFC, and
  identical-to-English guards mechanically; this file enforces term choice.

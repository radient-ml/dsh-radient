# Radient for DeepSeek Harness

A **DeepSeek Harness (DSH) plugin** for Radient — the plugin for **Team Bridge, Vault, Guard, Agent Hub, Radient speech-to-text (STT) with optional Voice Lock, Radient Pass account, credits and settings**. It adds the Radient settings section to DeepSeek Harness: sign in to your Radient account, review plan, credits and 30-day usage, connect Radient's hosted MCP tools, browse and auto-update Agent Hub skills, opt in to Radient Guard telemetry, and use Radient speech-to-text as the DSH dictation provider, with optional Voice Lock filtering.

Search terms: DeepSeek Harness plugin, DSH plugin, Radient plugin, Team Bridge, Vault, Guard, Agent Hub, Voice Lock, voice input, STT, speech-to-text, MCP, OAuth, settings.

Source-available — **not open source**. Free to use for noncommercial purposes. Commercial use requires a
commercial licence from Radient. See [License](#license).

## Install

1. Open **Plugins → Add plugin** in DeepSeek Harness and point it at this local checkout directory. The package
   `@radient-ml/dsh-radient` is not published to npm yet, so there is no published-package install option at
   this head.
2. Enable the **Radient** row. The client half adds **Settings → Radient**.
3. Open **Settings → Radient** and sign in.

For a non-Desktop profile, the CLI path is:

```sh
git clone https://github.com/radient-ml/dsh-radient.git
cd dsh-radient
dsh plugin --profile web add .
```

The Desktop profile is managed by the app; use its **Plugins → Add plugin** action above. Install by path, not by package name.

DSH `^0.3.0-rc.5` is required (the settings slot, speech provider registry and connection fetch routes are
release-candidate seams; the host isolates them behind `src/` adapters). The plugin activates even if optional
DSH services are absent; those capabilities report "unavailable" rather than failing activation.

### Configuration

The bundle inserts one host row with non-secret settings:

| Field | Default | Range | Meaning |
|---|---|---|---|
| `hubPollMinutes` | 30 | 5–1440 | How often links with **Update automatically** on are checked while the host runs |
| `speechTimeoutMs` | 120000 | 10000–600000 | Timeout for Radient speech-to-text requests (including Voice Lock) |

There is **no API-origin setting**. The API origin is a fixed constant (`https://api.radienthq.com`); making it
configurable would create a token-phishing surface. For local testing only, process environment variables can
override the API/console origins, OAuth endpoints and client id: `RADIENT_DSH_API_ORIGIN`,
`RADIENT_DSH_CONSOLE_ORIGIN`, `RADIENT_DSH_AUTHORIZE_URL`, `RADIENT_DSH_TOKEN_URL`, `RADIENT_DSH_REVOKE_URL`,
`RADIENT_DSH_CLIENT_ID`. Production uses client id `dsh-radient` ("Radient for DeepSeek Harness") with the
loopback redirect `<dsh web origin>/callback`. The Maps client handlers (`src/maps.js`) additionally refuse
cleartext `http:` endpoint URLs on non-loopback hosts even via `apiOrigin`/`mcpUrl` overrides (`http:` is accepted
only on `127.0.0.1`, `localhost` or `::1` for local tests).

## Sign-in, two consents

**Radient account** (Sign in with Radient) is a host-owned OAuth 2.0 Authorization Code + PKCE (S256) flow with a
256-bit state, 10-minute single-use attempt and a temporary callback listener matching the exact loopback origin
and `/callback`. The authorization code is exchanged server-side and the token is stored only in DSH's
credentials record `dsh-radient/account`. The browser never receives an access or refresh token. The account
grant is used for plan/credits/usage, the Team trial, Hub reads/installs and Radient speech-to-text (with optional Voice Lock). In DSH Desktop the
client asks the Host to open the freshly minted authorization URL in the default browser (Electron denies
`window.open` after an awaited request); other shells reserve a tab synchronously at the click and navigate it
when the URL arrives. The waiting panel keeps the manual link as a fallback.

**Radient tools** is a separate Hosted MCP OAuth grant, owned by DSH's MCP manager, for the single server named
`radient` (`https://api.radienthq.com/mcp`). Choose tool groups (Team Bridge, Vault, Guard, Agent Hub, account
usage, and opt-in Radient Maps); the plugin requests only the whitelisted scopes for those groups plus `mcp:read`, always as an explicit
scope string. It uses its own registered OAuth client, `dsh-radient-mcp` (display name **DeepSeek Harness**), and
the DSH MCP callback path, so the consent page is the checked **Trusted by Radient** publisher state rather than
a self-registered dynamic client. This requires the `dsh-radient-mcp` client from [agent-server PR #856](https://github.com/radient-ml/agent-server/pull/856) to be deployed. Connecting is never automatic on sign-in: the user sees the scopes and clicks
Connect, which opens the console authorization page. Changing the scope selection requires a new authorization; the account sign-in is
unaffected. **Disconnect** removes the local MCP grant; a server-side revocation is done in the Radient console
(MCP → Connected assistants).

## Features

- **Account**: selected organization, memberships and plan summary, credits (total and held), 30-day usage,
  trial eligibility, and Console links for billing, team, MCP and usage. When an owner or admin is eligible,
  **Start free 30-day Team trial** opens your organization's Team page in Radient Console, which owns the Terms
  confirmation. The host also exposes an owner-only (DSH connection owner) `POST /api/radient/trial/start` route with the same
  eligibility and terms checks; the settings UI does not call it. The route is not exposed as an agent tool.
- **Guard telemetry**: a **Guard** tab reads `GET /v1/guard/status` on open, on **Check status**, and
  automatically on a later plugin start when sharing was persisted. It renders the server's consent offer with
  its reason, every offered scope, `added_scopes` markers and the "Never sent" wording. The non-sharing choice
  is focused after a 500 ms input grace, Esc means **Decide later**, and no consent is recorded until the user
  explicitly chooses **Share** or **Share the new items**. A choice is remembered on this computer for that
  exact offer: **Don't share** / **Keep current** / **Decide later** survive later status checks, **Review
  Guard offer** clears it, and a changed offer prompts again. The grant is signed with an install Ed25519 key
  stored in `dsh-radient/guard-install` and the device is enrolled once. Consent and sharing are separate:
  **Share new DeepSeek Harness turns** is a second switch, off by default. While consent is live and that
  switch is on, the host observes DSH's `session/event` feed and captures only turns that **begin** while
  armed (never history/replay; a turn already in progress when sharing is turned on is never included). It
  reduces a completed turn to a numeric `guard_trace_v2` record: `model_call` and `tool_work:*` spans in
  relative time, token counts, outcome, allowlisted workflow class and version/surface. If a widened offer is
  pending while the old consent is still live, its binding and queue stay active and capture continues under
  the already-agreed scopes until the member answers. Batches of at most 16 traces / 256 KiB are signed and
  posted to `POST /v1/guard/traces`; a 200 clears the accepted entries. Failures retain a bounded queue (256
  traces) and back off; consent loss or provider revocation clears the queue and stops capture. **Stop
  sharing** calls `POST /v1/guard/consents/revoke`, which stops this account's computers; its dialog omits the
  step-by-step timing deletion and 31-day backup promises when `trace_detail` was not granted.
  `guard_not_available` (404) is shown as an unavailable state, not an error.
- **Tools**: whitelisted MCP scopes (Team Bridge read/write/manage, Vault read, Guard read, Agent Hub read/write,
  account usage read; never deletes/crossing/integrations/guard write), plus the strictly **opt-in Radient Maps**
  group (`maps:read` OAuth scope, off by default, `DEFAULT_ENABLED_TOOLS` stays `['bridge', 'hub']`). Enabling Maps
  requires OAuth scope re-consent through the existing `tools/start` flow and exposes 7 read-only Google Maps lookup
  tools on `/mcp` (`mcp__radient__maps_*`) that bill your Radient credit balance per call or per matrix element 1:1 at
  Google's published SKU rates (purchased credits only, not promo grants). Results carry `tts_safe: false` and
  `voice_hint` (model guidance to show results on screen with a content-free voice acknowledgement only, not a hard
  TTS block), Google Maps attribution/rank-order/`place_id` rules, verbatim WALK beta warning, and a
  `radient-maps-guide` skill loaded only while `maps` is enabled. See
  [docs/maps-tools.md](docs/maps-tools.md) for tool schemas, unit costs, bearer-only handlers (`callMapsRestTool`,
  `callMapsMcpTool` with `/v1/mcp/maps` for `rad-` keys), error/re-consent semantics, and the verbatim `§3.2.2(a)(ii)`
  downstream terms flow-down text (also linked to Radient Terms at `https://radienthq.com/terms`). Tool availability
  still depends on the organization's MCP policy and the user's role. Release prerequisite (not shipped yet):
  Maps for end users must not be enabled until companion `agent-server` branch `feat/maps-places` (Maps endpoints,
  `maps:read` scope and scope narrowing on re-consent), `user-console` branch `feat/maps-places` (`maps:read` consent
  scope list and consent-card catalog) and `radient-site` PR #90 (Terms 7.4/7.5 and Privacy 3.7 notices) are deployed
  live in that order (see [docs/maps-tools.md](docs/maps-tools.md)).
- **Agent Hub**: browse/search agents, skills and teams in the public Hub and in organizations the signed-in user
  belongs to (server-enforced plan/role 403s are surfaced as stable codes). Installed **skills** are copied to
  `<dsh-home>/data/dsh-radient/hub/skills/<kebab-name>/` after validating every relative path and enforcing
  200 files / 1 MiB per file / 5 MiB total, with staging + atomic rename. The plugin registers a low-priority
  `ctx.skills.registerProvider` (`radient-hub`) so installed skills appear in DSH's catalog and user/project
  skills win same-name resolution. A per-link subscription enables background updates (`hubPollMinutes`); a
  baseline hash protects local edits — a changed local copy becomes `local-modified` or `conflict` and is never
  overwritten. Uninstall removes only the managed directory. The **only installable kind is skill**; binary
  bundles are rejected (`bundle_unsupported`), and agents/teams are browse-only. **Manual publish/republish and
  auto-push are not implemented in this version**; the UI does not offer them and `/hub/link` rejects
  `autoPush: true` (`auto_push_unsupported`). Auto-pull/auto-push do not create new listings.
- **Speech to text (Radient STT)**: a DSH speech provider (`radient-voice-lock`, cloud, displayed as **Radient speech-to-text**) that uses the personal account token. The **Use Radient speech-to-text** switch selects it with ordinary transcription — no voice profile and no speaker-isolation fields are required. Enabling captures the previous DSH speech selection first and restores it on disable, sign-out or unload only while the selection is still ours. Speech preparation reports live state: signed out → `unavailable` (`sign-in-required`), signed in → `ready` for plain STT, and signed in with Voice Lock on but no profile → `failed` with setup guidance.
- **Voice Lock (optional)**: a separate **Use Voice Lock** switch layered on top of Radient STT. It requires a voice profile (create needs 1–2 recorded clips, explicit consent and the current server-issued `consent_version`; profiles can be listed, renamed, re-sensitivity-set, made default, sampled, tested and hard-deleted). When Voice Lock is on, the same billing endpoint receives `speaker_isolation=voiceprint`, `voice_profile_id=<selected or default>`, `isolation_fail_mode=closed` and `model=scribe_v3`. A user who only turns on Radient STT sends ordinary transcription requests and is not enrolled in a biometric filter. Deleting the last profile turns Voice Lock off but leaves Radient STT on.

### Speech-to-text privacy and Voice Lock fail-closed limit

Plain Radient STT sends the recorded audio to Radient's `POST /v1/tools/transcriptions` with no speaker-isolation fields; standard speech recognition may include other voices and background speech. The UI says this next to the STT switch and says that audio is still sent to Radient when Voice Lock is on.

When Voice Lock is on, text is accepted only when the transcription result says `applied === true`, `mode === 'voiceprint'`, `degraded === false` and the outcome is `matched`, `no_target_speech` or `insufficient_audio`. Missing or contradictory isolation metadata throws a `SpeechTranscriptionError` (never returns the text). The account API wraps its success payload in `{ msg, result }`; the plugin unwraps `result` before checking Voice Lock metadata. **Degraded passthrough is not offered in v1.** The transcription path does not automatically retry after a billable request; its only retry is one re-send after a 401 that a token refresh cleared (the request was rejected before processing). Browser-recorded MediaRecorder clips (webm/ogg/mp4/mp3/flac/wav) are forwarded with their real content type and an appropriate filename; the DSH speech path sends canonical 16 kHz WAV. The server's consent disclosure — including whether zero-retention mode is enabled — is shown verbatim from the server and is never claimed when false.

### Guard telemetry privacy and v1 limits

Guard telemetry is optional and is never enabled by sign-in. Before consent, the host makes only the status
and binding reads triggered by opening the Guard tab (or pressing **Check status**). After the member has
consented and turned sharing on, plugin start and sign-in refresh status and binding automatically, so capture
resumes without opening the tab. A grant signs the server-rendered full scope list, terms digest, tenant
generations, install id and a one-time nonce; the private key never leaves the OS credential record, is never
returned by a route and is never logged. Sharing a turn sends only the closed `guard_trace_v2` vocabulary: a
sha256-derived trace id (never the session id), UTC day, outcome, workflow class and `model_call` /
`tool_work:<class>` spans with relative milliseconds. A separate first-grant `enroll` block names the device
**DeepSeek Harness (Desktop)**. Prompts, responses, file paths, commands, code, model output and tool
arguments/results are never projected into capture buffers or sent.

Consent is all-or-nothing over the server's offered scopes, but this DSH build contributes only the
`trace_detail` family. It does not independently collect `decisions`, `task_time`, `review_cycles`, `reports`
or `admin_share`; the prompt says so. **This version has no per-session picker and no on-device content check
gate.** Capture is per turn, not per session: when the separate sharing switch is on, every new turn that
starts on this computer is included, including a new turn in an already-open session. A turn already in
progress when sharing is turned on is never included. Turning the switch off stops capture immediately and
clears the local queue; it does not revoke the account-wide consent — use **Stop sharing** for that. The stop
dialog says that stopping also stops the member's other computers and includes the canonical retention copy.
When `trace_detail` was not granted, it omits both the step-by-step timing deletion and the 31-day backup
sentences.

A widened offer can be pending while the old consent is still live. The host checks `/v1/guard/binding` for
that state and keeps the old generations, capture and pending queue active; new turns continue under the
already-agreed scopes until the member accepts or declines. Declining a widened offer leaves that older
sharing in place, while declining a first offer leaves the sharing switch off. Decisions are stored locally
against the offer's `rendered_terms_digest`: repeated status checks do not show the same prompt again, **Review
Guard offer** clears that decision, and a genuinely changed digest prompts again. A new highest
`namespace_epoch` is a namespace reset: old consent, active turn buffers and pending traces are discarded,
but the saved switch and a declined decision are not turned into a yes by the reset (a reset alone never
resumes a paused or declined state). A lower epoch from a rolling pod is ignored.

The bounded pending trace queue is stored in the plugin's global preferences (domain storage, or its 0600 JSON
state file) until a signed batch is accepted. It contains only numeric trace records, never prompts. Uploads
use the account access token (never the MCP token/API key) with no Origin or Cookie. A trace with no valid
positive-duration span, a missing/unknown `turn/end` outcome or a forked seed is skipped. Turns with more than
256 spans are not dropped: overlapping or touching same-kind intervals are unioned first, and kinds still over
the 256-span budget (the server's per-trace span cap) are coalesced into chronological chunks so every present
kind is represented within <=256 spans and <=64 KiB. Retries are in-process exponential backoff; a host start
recovers a persisted sharing choice by
reading status when the auth credential is present, and never uploads before a fresh successful status read.
Sign-out, organization switch and a server stop clear the queue and local consent state; the install id and
install key remain so a later status can recover a still-live consent via `/v1/guard/binding`. A paused status
(organization off, plan lapsed, membership ended) stops capture and its timers but keeps queued numeric
traces; `consent_required` with no live binding means the consent is gone and clears them. Terminal Guard
refusals stop the queue and surface a server-stopped state instead of retrying forever. Changing the selected
organization clears the Guard view, binding, queue and decisions; capture is also gated on the view and
consent belonging to the selected tenant.

## Permissions, network and local data

- **Network**: only Radient (`https://api.radienthq.com` for account API, speech-to-text (including Voice Lock), Hub and MCP; the OAuth
  authorization page is on `https://console.radienthq.com`). Console links are ordinary external links. No other
  host is contacted. No API base is configurable in settings.
- **DSH routes**: 30 owner-only exact fetch routes under `/api/radient/*` (all mutations POST; the only GET reads
  are `state`, `voice/consent` and `voice/profiles`). Guard adds five POST routes: `guard/status`, `guard/consent`,
  `guard/share`, `guard/dismiss` and `guard/revoke`. They use `ctx.connection.fetch.register`; an authenticated
  owner is required by Connection, and the plugin adds body caps (64 KiB JSON, 32 MiB voice JSON — two 10 MiB
  clips after base64 plus JSON overhead),
  strict body shapes and closed error envelopes `{ok:false,error:{code,message}}`.
- **Preferences**: the DSH storage domain `radient_dsh` (global preferences + its `hub_links` table) when available
  — DSH 0.3.0-rc.5's storage-domain grammar is `/^[a-z][a-z0-9_]*$/`, so the contract's hyphenated
  `radient-dsh` domain and camelCase `hubLinks` table ids are spelled with underscores on disk; record shapes and
  the public state projection are unchanged —
  otherwise an atomic, validated 0600 file at `<dsh-home>/data/dsh-radient/state.json`. Only selected tenant,
  enabled tool groups/scopes, Radient STT enabled + Voice Lock opt-in/profile id/previous selection, Hub auto-pull and installed-link
  metadata/hashes, then Guard install id, sharing setting, consent binding (generations/scopes), the highest
  namespace epoch, the declined-offer digest and the bounded numeric trace queue live there. **No tokens, audio, embeddings or profile metadata are stored there.**
- **Credentials**: `dsh-radient/account` (kind `grant`) holds the account grant payload only (format, client id,
  access/refresh tokens, expiry, scope, issuer) and is written/refreshed through DSH's serialized
  `modifyRecord`. Refresh is single-flight and preserves the rotated refresh token. The plugin never reads DSH's
  `mcp-client/radient` record — the MCP manager owns it. Tokens are never returned by a route, written to logs,
  or included in state/errors. `dsh-radient/guard-install` (kind `grant`) holds the Guard install key and
  device record; its private key is read only to sign a grant or trace envelope and is never in state, errors
  or logs.
- **Sign-out**: best-effort refresh-token revoke, delete the account record, clear caches/memberships, restore the
  previous speech selection if owned, and optionally (`disconnectTools: true`) ask DSH's MCP manager to sign out
  the `radient` server. The stateless access token may remain valid until its short expiry; MCP sign-out is local
  (DSH does not revoke it remotely). The sign-out dialog explains this: the current access token stays valid until
  it expires, and disconnecting tools only ends them in this DeepSeek Harness; revoke access in Radient Console
  to end it elsewhere. Sign-out also disables Guard sharing, clears the local consent context and pending
  Guard queue, and retains the install id/key for an explicit later status recovery.
- **Uninstall/reload**: effects remove the routes, MCP registration, speech provider, skill provider, the
  `session/event` Guard listener, timers and storage handle (persisted Guard consent/queue survive a reload; a
  fresh status read on the next start recovers a saved sharing choice before capture or upload resumes); the
  previous speech selection is restored when it is still ours. Installed Hub files are left
  for the user unless they explicitly uninstall — the plugin never deletes user-authored skills.

## Development and testing

Requirements: Node 22+ (the runtime requires Node's global fetch/FormData). DSH itself is not needed for the unit
suite; tests use temporary DSH homes, in-process mock fetch and local `127.0.0.1` loopback HTTP servers (never
external network or the operator's profile). Optional dependencies are declared in `package.json`; if they cannot
be resolved at runtime the host falls back to its local state file automatically.

This repository has **no GitHub Actions CI workflows** (`.github/workflows` does not exist and `gh pr checks`
reports no checks). Verification evidence is local deterministic gates plus independent agent code/security/copy
review rounds on the reviewed SHA:

```sh
node scripts/i18n-build.mjs --check   # client.js inline i18n blocks and locale meta match sources
node scripts/i18n-check.mjs           # 12-locale parity, CLDR plurals, placeholders, orthography, allowlist
npm test                              # node --test test/*.test.js test/*.test.mjs
node scripts/check.mjs                # syntax, manifest/locale JSON, dead-state/TODO scan, route(30)/scope/i18n invariants
```

`pnpm-lock.yaml` pins the declared runtime dependency graph (`zod@4.6.6` and
`@deepseek-ai/dsh-storage-domain@0.3.0-rc.5`, with `pnpm-workspace.yaml` minimum-release-age exclusions).

What the suite covers: scope whitelist/order and config clamps; PKCE/authorize URL/state/callback expiry; the full
mock OAuth exchange + `/v1/me` verification and one-time callback cleanup; token refresh single-flight and
rotation; proactive refresh, 401 refresh-retry and invalid_grant deletion; account overview partial-failure
mapping and tenant validation; trial eligibility/terms guards; MCP registration entry and scope
configure/re-register; DomainStore serialized global updates, round-trip link writes and the storage-domain
payload schema; Voice Lock acceptance/rejection metadata, WAV duration, exact multipart form fields, label caps,
prototype-key allowlist rejects, the two-max-clip body cap boundary, error mapping and the media-type whitelist;
plain STT vs Voice Lock form selection, wrapped transcription results, provider toggle/restore and the separate Voice Lock opt-in; Guard canonical JSON and Ed25519 envelopes, status/prompt projection, full-offer consent signing, install/device persistence, staged capture gating (no consent → no capture, no share switch → no capture, no retroactive turn), widened-offer binding continuity and decline-digest persistence, epoch monotonicity/reset, tenant-change reset, init resume, terminal refusal codes, trace reducer token normalization/spans/outcome/coalescing/caps, real request-header/assistant-source metadata, signed batch upload and queue clearing, revocation-stale stop/clear, account-wide revoke, unavailable 404 handling, and Guard route/static copy coverage; Hub path/cap validation, frontmatter parsing, install atomic files,
low-priority provider, symlink detection and symlink-safe uninstall, sync update/local-modified/conflict and
uninstall; Maps opt-in scopes and `radient-maps-guide` runtime skill lifecycle, exact 7 tool schemas and 50–80-word
`tts_safe: false` descriptors, pre-dispatch `ctx.tools.guard` denial and `maps_grant_scope_mismatch` Disconnect flow,
scope-change Save & Authorize / Revert restoration, strict `code` allowlists and P2 error status mapping, streaming
response caps and bounds, strict PNG magic/base64 admission on staticmap (`images` attachment) and MCP, JSON-RPC/SSE
id + `jsonrpc: '2.0'` framing, HTTPS/loopback-only origins with `redirect: 'error'`, prototype-pollution guards,
timeout clamping and body-trickle 504s, `tts_safe` speech blocks on raw and `mcp__radient__` names, canonical
schema digests and CP copy/terms pins. These are host unit/in-process tests; a full install into a live DSH profile and a real browser/account
sign-in are QA steps performed outside this suite.

## Known limits (v1)

- Hub agents and teams are browse/detail only; binary skill bundles are not installable.
- Manual publish/republish and auto-push are not implemented; the API rejects `autoPush: true`.
- Voice Lock has no degraded passthrough, no streaming (the server path is batch) and no background-filtered
  badge; the DSH speech UI only sees localized `SpeechFailureCode`s, so setup guidance lives in the Radient
  settings card.
- Guard telemetry's DSH v1 has no per-session picker, no on-device content check and no "work only" gate;
  while the separate sharing switch is on it includes every new turn on this computer (including a new turn in
  an already-open session) and never a turn already in progress when sharing is turned on. It contributes
  only the `trace_detail` scope family; it does not collect decisions, task reports or optional team attribution.
  The queue/backoff runs only while the plugin is loaded and is bounded at 256 traces. A turn with no
  positive-duration span is omitted, but a turn exceeding the 256-span server cap is coalesced into <=256
  spans (overlapping/touching same-kind intervals unioned, remaining over-budget intervals chunked in time)
  rather than skipped — so on heavy turns one emitted span can cover several consecutive steps or tool calls.
- **Trial start** is not a settings form or an agent tool: **Start free 30-day Team trial** opens your
  organization's Team page in Radient Console, which owns the Terms confirmation. The host also exposes the
  owner-only (DSH connection owner) `POST /api/radient/trial/start` route with the same eligibility and terms checks; the settings UI
  does not call it.
- DSH is at a release candidate: speech, settings slot, MCP manager and connection fetch are internal seams.
  Pin `engines.dsh` and re-check on rc bumps.

## License

This repository is **source-available, not OSI open source**. It is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE). You may use, study, modify and share it for noncommercial purposes. Commercial use, including offering it as a paid or monetized product or service, requires a separate written agreement with Radient. Radient reserves its commercialization rights.

Required Notice: Copyright 2026 Radient (https://radienthq.com)

## Governance

The integration and its v1 scope are recorded in the Radient RFC register: [RFC: Radient for DeepSeek Harness — native settings, tools, Agent Hub and Voice Lock](https://app.notion.com/p/43ff0efb926681bca956e987bbeba17a).

The Radient name and marks, and the DeepSeek Harness name, are not granted by the licence; no endorsement is implied. Commercial licensing contact: contact@radienthq.com.

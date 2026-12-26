# Radient Maps tools (opt-in `maps` group)

`dsh-radient` exposes Radient's Google Maps tools through the existing Hosted MCP connection
(`https://api.radienthq.com/mcp`) under a dedicated narrow OAuth scope, **`maps:read`**.

## Opt-in group, scope request flow and local opt-out enforcement

- `TOOL_GROUPS` includes `{ id: 'maps', scopes: ['maps:read'] }` **after** `pass`, so deterministic scope
  order is base `mcp:read` first, then each enabled group in `TOOL_GROUPS` order, deduplicated.
- `DEFAULT_ENABLED_TOOLS` remains `['bridge', 'hub']`: **`maps` is off by default**. Default users never load
  the Maps skill and never spend Maps credit unexpectedly.
- The settings **Tools** tab lists **Radient Maps** with its own `maps:read` permission gloss
  ("Find places and routes on Google Maps (billed per call)"). Its row description states read-only lookup on
  Google Maps billed per call from the user's Radient credit balance at Google's rates, and says results are
  **marked** not to be read aloud (guidance via `tts_safe: false` + `voice_hint`, not a guaranteed TTS block).
- **What `tools/configure` does on scope change (`S2` flow):** changing tool-group scopes updates `enabledTools` and
  `toolScopes` via `scopesForTools(enabledTools)`, disposes and re-registers the `radient` MCP entry with the new
  `oauth.scope` string, and returns `needsAuthorization: true`. DSH binds stored MCP grants to `configuredScope`
  (`dsh-mcp-client` `McpOAuthCredentials.parse` throws `McpAuthorizationRequired("binding")` on scope change), so
  `/mcp` enters `waiting-authorization` and **all Radient MCP groups on that one `/mcp` registration (Team Bridge,
  Agent Hub, Vault, Guard, Pass, Maps) disconnect briefly until OAuth re-consent completes**.
  - **Settings warns before Save:** when the draft selection changes scopes, Settings shows a warning that changing
    tool-group permissions requires Radient OAuth re-authorization (including Google Maps when Maps is selected) and
    briefly reconnects **Team Bridge and Agent Hub** as well as Maps.
  - **Combined Save & Authorize:** the primary action on a scope-changing draft is **Save & Authorize**, which calls
    `POST /api/radient/tools/configure` and immediately `POST /api/radient/tools/start` in the same user click so the
    browser consent page opens right away. A secondary plain **Save tools** button (and `tools/configure` default
    `authorize` omitted/false for programmatic callers) still saves without starting OAuth, returning
    `needsAuthorization: true`. Programmatic callers may also pass `authorize: true` to `tools/configure`.
  - **Cancel / Revert permissions restore path:** before a scope-changing Save, the host stores
    `pendingScopeSnapshot` (prior `enabledTools` and `toolScopes`/`oauth.scope`). Pressing **Cancel** during the auth
    attempt or **Revert permissions** on Settings status (`POST /api/radient/tools/cancel` with
    `{ revertPermissions: true }`) cancels any pending attempt and restores prior `enabledTools` and `oauth.scope`
    via `writeGlobal` + `syncMcpRegistration`. Because restored `oauth.scope` again equals the retained stored
    grant's `configuredScope`, DSH reuses the retained grant and reconnects `bridge`/`hub` **without** another browser
    consent loop (DSH `startAuthorization` retains the prior credential record until commit). Synchronous
    `tools/start` failures also restore the snapshot automatically. Top-level state exposes `canRevertPermissions`
    and `tools.canRevertPermissions` while a snapshot is pending.
- **What revokes `maps:read` on the server (`S1` contract):** removing `maps:read` from local `oauth.scope` **alone**
  does not narrow an already-issued server grant before re-authorization. Two real revocation paths exist:
  1. **Re-consent narrowing on `agent-server` (companion branch `feat/maps-places`):** on explicit scope-set
     re-consent, `radient_mcp_oauth.go` keeps `maps:read` in `grant.Scopes` iff `requestedScopes` contains it
     (`ScopeMapsRead` narrowing, dropping `maps:read` when omitted on re-consent while preserving non-Maps step-up
     union). `ExchangeCodeAny` advances `ScopeEpoch`, revokes prior refresh tokens and invalidates the live grant
     cache, `buildRadientTokens` mints JWT/refresh-token scopes from the narrowed `grant.Scopes`, and `HasScope`
     intersects JWT scopes with live `grant.Scopes`. Once re-consent without `maps:read` completes, `/mcp`
     `tools/list` and `tools/call` (gated on `HasScope("maps:read")`) no longer expose Maps tools.
  2. **Explicit Disconnect / Revoke (`POST /api/radient/tools/disconnect`):** calls
     `mcpManager.signOut('radient')`, which clears DSH's stored OAuth credential record and remounts. This revokes
     the local MCP grant immediately and disconnects all groups on that grant until re-authorized.
- **Defense-in-depth local enforcement while `maps` is disabled (never rely on `configuredScope` alone):**
  - DSH's Streamable HTTP MCP entry schema (`dsh-mcp-client` `StreamableHttpSchema`) has **no client-side per-group
    tool allowlist field**, so DSH's `/mcp` bridge would otherwise expose every tool `/mcp` lists for the grant as
    `mcp__radient__<name>`. `dsh-radient` therefore binds a **real DSH `ctx.tools.guard` pre-dispatch policy guard**
    (`host.bindMapsToolGuard`, wired via `ctx.inject(['tools'], ...)` in `index.js` and disposed on plugin teardown).
    Verified in DSH `0.3.0-rc.5` sources (`@deepseek-ai/dsh-tools` `ToolsService.guard` and `checkGuards` in
    `ToolExecutionPipeline`): guards run after pre-execute/approval and **before** tool dispatch, checking
    `guards.global` plus agent scope layers for **every** tool call, including `toolLoading: 'on-demand'` MCP tools
    loaded into per-agent scopes. The guard matches only the exact 7 public names `mcp__radient__maps_nearby` …
    `mcp__radient__maps_static_map` (exact `Set` membership, never a `map*` prefix) and denies them with an
    `isError: true` result when `maps` is not in `this.global.enabledTools`, without calling upstream.
  - **Host entry-point gate:** `host.assertMapsToolsAllowed(name)` runs on `dsh-radient`'s host-owned Maps entry
    points (`host.callMapsRestTool`, `host.callMapsMcpTool`) and rejects calls when `maps` is not enabled locally
    with `MapsError(403, 'maps_opt_in_disabled', ...)` before any network request. The exported stateless module
    functions `callMapsRestTool`/`callMapsMcpTool` remain available to explicit bearer-token callers passing a
    `rad-` key directly (they do not read plugin Settings state).
  - **Post-authorization / state-refresh scope verification and `maps_grant_scope_mismatch`:** on every
    `buildToolsState()` refresh the plugin checks observable non-token signals without reading manager-owned
    `mcp-client/radient` tokens (preserving that host invariant): (a) configured `oauth.scope` from
    `mcpManager.entries()` and local `mcpRegistration.scopeString` for `maps:read` while `maps` is disabled, (b)
    registered `mcp__radient__maps_*` tool names in `ctx.tools` unscoped registry view, and (c) whether the
    pre-dispatch guard actually intercepted a Maps tool call while `maps` was disabled. On any of those signals
    `buildToolsState` fails closed by setting `status: 'maps_grant_scope_mismatch'`,
    `reason: 'maps_grant_scope_mismatch'` and `mapsGrantScopeMismatch: true`, keeps the guard denying the 7 Maps
    names and the guide skill disposed, and Settings renders an actionable **Maps grant mismatch** card with a
    primary **Disconnect** button (running `manager.signOut('radient')` to clear the stored OAuth grant). Note that
    on DSH `on-demand` loading, already-listed per-agent tool names live in agent scopes rather than the unscoped
    registry view; execution of those names is still intercepted deterministically by the global `ctx.tools.guard`
    (and such interceptions flip state into `maps_grant_scope_mismatch`). DSH `0.3.0-rc.5` exposes no plugin hook
    to filter individual raw tools out of `mcp-client`'s internal on-demand prompt catalog text; `/mcp` server
    scope narrowing is what removes them from `tools/list` and `agent-server` `/mcp` `description`/`tools/list`.
- Account sign-in (`dsh-radient` OAuth login, `openid profile email offline_access`) is unchanged and separate:
  `maps:read` is **never** added to `ACCOUNT_SCOPE`. Disabling `maps` disposes `radient-maps-guide` immediately
  (`syncMapsSkill()` keys off `enabledTools`).

### Hard cross-repo release prerequisites and order (`S2`, not shipped together by this PR alone)

This PR adds the client plugin half only. It must **not** be enabled/shipped to users as a working Maps release
until these companion changes are merged, deployed and verified **live in this exact order**:

1. **`radient-ml/agent-server` branch `feat/maps-places` (hard prerequisite; PR number verified by manager):**
   adds `/v1/maps/*` REST handlers and `mapsCredentialGate`, `maps:read` in `RadientMCPSupportedScopes` and
   `allMCPScopes` (the legacy non-`resource` MCP anti-laundering list), `dsh-radient-mcp` scope support, `/mcp`
   Maps `tools/list` + `tools/call` gated on `HasScope("maps:read")`, compact `content` text summaries carrying
   `tts_safe: false` and Google attribution for bridged clients, and `ScopeMapsRead` narrowing on re-consent. Also
   requires `MAPS_ENABLED=true` in prod config and `GOOGLE_MAPS_SERVER_API_KEY` mounted from AWS Secrets Manager
   (secret mount and flag wiring merged in **`radient-environments` PR #215** on 2026-12-26; that PR left prod
   `MAPS_ENABLED` disabled for dark launch).
2. **`radient-ml/user-console` branch `feat/maps-places` (hard prerequisite; PR number verified by manager):**
   adds `maps:read` to `RADIENT_MCP_SCOPES` and the `isKnownMcpScope` anti-laundering mirror, plus a visible
   `MCP_SCOPE_CATALOG['maps:read']` entry (without the catalog entry `groupMcpScopes` would silently omit Maps from
   the consent card while accepting the scope). `user-console` verifies preview scopes equal `request.scope`, so
   consent card and narrowed `grant.Scopes` then match 1:1.
3. **`radient-ml/radient-site` PR #90 (`feat(legal): add Google Maps Platform terms and privacy disclosures`):**
   adds Terms 7.4/7.5 and Privacy 3.7 Google Maps Platform notices. At this PR's remediation date **PR #90 is open
   and unpublished**: `https://radienthq.com/terms` does not yet serve the Google Maps terms sections, and the
   planned companion `radient-docs` Maps guide is not published either. Never tell users those pages are already
   live before #90 and docs deploy.
4. **Only after (1)–(3) are live:** ship `dsh-radient` #9 (`feat/maps-places`) to users.

`dsh-radient` has **no GitHub Actions CI workflows** (`.github/workflows` is absent; `gh pr checks` reports none).
Evidence for this PR is local deterministic gates (`npm test`, `node scripts/check.mjs`, `node scripts/i18n-check.mjs`,
`node scripts/i18n-build.mjs --check`, local loopback HTTP integration tests, canonical schema parity check) plus
independent agent code/QA, security and copy review rounds on the reviewed commit SHA.

## Canonical tool names (exact 7, never a `map*` prefix)

| Tool (MCP raw name; DSH exposes `mcp__radient__<name>`) | Wrapper REST path | Default timeout | Unit cost (purchased credit balance, 1:1 Google pass-through rate book) |
|---|---|---|---|
| `maps_nearby` | `POST /v1/maps/places/nearby` | 15s | $0.032/req `basic` (default), $0.035 `rich`; optional `include_travel_times` adds Matrix elements ($0.005 non-traffic / $0.010 DRIVE traffic each, `limit ≤ 5` when enabled) |
| `maps_search` | `POST /v1/maps/places/search` | 15s | $0.032/req `basic` (`open_now`/`min_rating`/`price_levels` request filters stay basic), $0.035 `rich` |
| `maps_place_details` | `POST /v1/maps/places/details` | 15s | $0.005 `address`, $0.017 `pro` (default), $0.020 `rich` |
| `maps_route_eta` | `POST /v1/maps/routes/eta` | 25s | $0.005 per requested mode (`traffic: false` or non-DRIVE), $0.010 per DRIVE mode with `traffic: true` |
| `maps_route_matrix` | `POST /v1/maps/routes/matrix` | 25s | $0.005 per element (`O × D ≤ 25`, `traffic: false` default), $0.010 per element with `traffic: true` on `DRIVE` (rejected on non-DRIVE) |
| `maps_geocode` | `POST /v1/maps/geocode` | 15s | $0.005 per request (`kind`: `"address"` or `"location"`) |
| `maps_static_map` | `POST /v1/maps/staticmap` | 30s | $0.002 per PNG ($0.007 total when `route` overlay is requested, adding Routes Essentials) |

`src/maps.js` exports `MAPS_TOOL_NAMES` (frozen exact list), `isMapsToolName` (exact `Set` membership, never
`startsWith('map')`), `MAPS_TOOL_DESCRIPTORS` (top-level descriptions of 69–78 words with unit costs and
`tts_safe: false`, plus `parameters` JSON schemas from `MAPS_PARAMETER_SCHEMAS` matching the pinned contract:
`nearby.rank`, `geocode.kind` `"address" | "location"`, `staticmap.size` / `route` overlay object), and two thin
bearer-authenticated transports:

- **Parameter schema byte parity (`S12`, `CP6`):** `MAPS_PARAMETER_SCHEMAS` is **byte-identical** to the shared
  cross-client toolkit deliverable (`openai-maps-function-tools.json`), so parameter `description` strings there
  (including `maps_place_details` `detail` text and canonical em dashes) are kept byte-pinned rather than forked.
  Those schemas are published contracts for schema-validating consumers (DSH tool validation and `agent-server`);
  `prepareCall` does **not** run JSON-Schema validation client-side before `fetch`, but enforces the exact
  7-name allowlist, plain-object params, 32 KiB request byte cap, clean URL policy and bounded timeouts, and relies
  on `agent-server` for field/range validation. Supplemental semantics (`CP5`/`CP6`/`CP12`) are carried on
  `MAPS_TOOL_DESCRIPTORS` top-level descriptions, the `radient-maps-guide` skill and this doc:
  - `maps_place_details` `detail: "rich"` (`$0.020`) adds all six fields `rating`, `review_count`, `price_level`,
    `open_now`, `phone` and `website` (top-level descriptor description and guide list all six explicitly, so models
    do not make extra calls for `review_count` or `price_level`).
  - `maps_static_map` requires **at least one of `markers` (up to 8), `route`, or `center`+`zoom` (`1..20`)** (also
    stated in its top-level `MAPS_TOOL_DESCRIPTORS` description).
  - `maps_route_matrix` compact elements use `o` (`origin_index`), `d` (`destination_index`), `m`
    (`distance_meters`), `s` (`duration_seconds`) and `c` (`condition`), decoded by top-level `legend`. Match cells
    by element `o`/`d` indices, never array position, and only `c === 'ROUTE_EXISTS'` elements carry `m` and `s`
    (never invent `0` for unreachable pairs).

### Handler options, URL/transport policy and resource bounds

- `callMapsRestTool(name, params, { bearerToken | getBearerToken, apiOrigin?, fetchImpl?, timeoutMs?, signal? })`:
  calls `POST ${apiOrigin}/v1/maps/...` with `Authorization: Bearer` (never `?key=` or tokens in URLs; URLs with
  query strings are refused). Use with a static `rad-` API key or a non-OAuth-channel personal login JWT: **not**
  the DSH account login token (`auth_channel == "oauth"`), which agent-server's `mapsCredentialGate` rejects with
  `403 maps_oauth_scope_required`, and **not** a `radient_mcp` token (rejected on `/v1/maps/*` by `token_use`).
- `callMapsMcpTool(name, params, { mcpUrl?, bearerToken | getBearerToken, ... })`:
  MCP Streamable HTTP `tools/call` against `MCP_URL` (`${API_ORIGIN}/mcp`) for OAuth `maps:read` tokens or
  `MAPS_MCP_URL` (`${API_ORIGIN}/v1/mcp/maps`, built from `API_ORIGIN` so `RADIENT_DSH_API_ORIGIN` override still
  applies) for static `rad-` API keys using `Authorization: Bearer` (never `?key=`). Returns model-safe JSON `text`
  (valid `JSON.parse` string, no base64), projected `structuredContent`, and native verified PNG `images`
  (`[{ type: 'image', data, mimeType: 'image/png' }]`) for callers whose UI renders image blocks directly.
  `dsh-radient` itself does not add static `rad-` API-key login in v1 (its credentials are OAuth only); static-key
  callers pass the key explicitly to these handlers.
- **Trusted programmatic config only (`S9`):** `apiOrigin` and `mcpUrl` options are for trusted application code
  only and must **never** be taken from model arguments, tool results or untrusted workspace/plugin settings (no
  Settings field or route passes them). Both must use **`https:`**; cleartext `http:` is accepted **only** when the
  URL hostname is literal loopback (`127.0.0.1`, `localhost`, `::1`/`[::1]`) for local tests/dev. Non-https non-loopback
  URLs, userinfo, `#hash` and `?query` strings (including `?key=`) are rejected pre-network with `400 invalid_input`.
  All outbound fetches use `redirect: 'error'`, so a `307`/`308` response is rejected before following `Location`
  and `Authorization` can never be forwarded to a redirect target. `apiOrigin` itself is validated before paths
  are appended.
- **Timeouts (`S13`):** default per-operation deadlines are 15s (places/geocode), 25s (routes/matrix) and 30s
  (staticmap), with +5s transport margin on MCP. `options.timeoutMs` must be a finite positive number to override;
  non-number/`NaN`/`Infinity` values fall back to the per-tool default, and finite numbers are clamped to
  `[100 ms, 120000 ms]` so `AbortSignal.timeout` never throws an uncaught `RangeError`. Timeouts during body
  streaming surface as `504 upstream_timeout` (`retryable: true`).
- **Bounded response and output sizes (`S4`):**
  - Response bodies are read with a streaming byte-counted reader (`readBodyBytesBounded`) that pre-checks
    `Content-Length` and cancels the stream reader as soon as bytes exceed the cap: REST JSON **≤ 2 MiB**, MCP
    JSON/SSE **≤ 2 MiB**, staticmap PNG **≤ 8 MiB**. Overflow rejects with `502 upstream_unavailable` (non-retryable)
    without buffering the rest of the body.
  - `cleanValue` bounds depth to 8, strings to **4,000 chars** (appending `…` on truncation; legitimate `place_id`
    values are far shorter and URLs are capped at 4,096 chars by `sanitizeMapsLink`), arrays to **100 items** and
    object key counts to **200**, skips `__proto__`/`constructor`/`prototype` and defines keys via
    `Object.defineProperty` (prototype-pollution safe), and strips base64/image `data` fields.
  - Projected `structuredContent` JSON is capped at **128 KiB** (`projectMapsModelResult`, with an explicit
    `truncated` marker/note when shrunk), and MCP model `text` JSON is capped at **64 KiB** (`text_truncated: true`
    marker when shrunk).

### Static map REST return shape and billing headers (`F2`, `S5`, `S11`, `CP3`, `CP12`)

`callMapsRestTool('maps_static_map', ...)` validates the upstream response before projecting it: `Content-Type`
essence (`split(';')[0].trim().toLowerCase()`) must be exactly `image/png` (rejects `image/pngfoo`), body must be
read within the 8 MiB cap and start with the 8-byte PNG signature `89 50 4E 47 0D 0A 1A 0A` (rejects HTML/garbage
labeled `image/png` with non-retryable `502 upstream_unavailable`).

It returns compact model-safe JSON metadata (`note`, `mime_type: 'image/png'`, `bytes`, `sku_id?`, `cost`,
`maps_url?`, `attribution`, `tts_safe: false`, `voice_hint`, `structuredContent`, `image_instruction`) with **zero
base64 in JSON serialization or model text**, and attaches the **already-paid PNG bytes** for UI/programmatic
callers on the non-enumerable property **`result.images`**:

```js
result.images // [{ type: 'image', data: '<base64 PNG>', mimeType: 'image/png' }]
```

`result.images` has the **same array shape as `callMapsMcpTool(...).images`** and is deliberately non-enumerable
(`Object.defineProperty(..., { enumerable: false })`) so `JSON.stringify(result)`, logging `result` as JSON, or
feeding its JSON into model text never serializes megabytes of image bytes (and pre-existing assertions that
`JSON.stringify(result)` contains no PNG base64 continue to hold). `image_instruction` tells callers/models to
render `result.images` on screen with Google Maps attribution **without** making another paid call. If a raw HTTP
consumer wants the raw PNG body directly rather than the JS handler result, one authenticated
`POST /v1/maps/staticmap` with `Accept: image/png` returns `image/png` bytes from the wrapper.

- `cost` (`X-Radient-*` headers): `cost.amount_usd` uses `basis: 'billed'` **only** when `X-Radient-Cost-Usd` is a
  non-empty string matching strict numeric `^\d+(\.\d+)?$` with `Number(value) > 0` and finite (so missing/empty
  headers never become `Number(null) === 0` billed). Otherwise `cost` reports `basis: 'estimated'` with the rate-book
  base estimate `$0.002` (`$0.007` when `params.route` is set) and never claims an estimate was billed.
- Header strings copied into output are format-bounded: `sku_id` must match `^[A-Z0-9-]{1,40}$`, `price_version`
  `^[A-Za-z0-9@._-]{1,64}$`, and `usage_record_id` `^[0-9a-fA-F-]{1,64}$` (invalid values are omitted).
- `maps_url` is a keyless `https://www.google.com/maps/...` link derived only from `center` or the first coordinate
  `markers` entry and is omitted when neither is present (such as on route-only overlay calls without coordinates).

### MCP image admission, result envelope and JSON-RPC framing (`S5`, `S6`, `S7`, `N1`)

- **Strict PNG admission on MCP `images`:** an MCP `content` block enters `images` only if `mimeType` essence is
  `image/png`, `data` is canonical strict base64 (`/^[A-Za-z0-9+/]+={0,2}$/`, multiple of 4, canonical pad bits
  verified by round-trip), decoded byte length is `8..8,388,608` bytes, and the bytes start with the 8-byte PNG
  signature. `text/html`, `image/svg+xml`, `image/pngfoo`, JPEG/HTML payloads and non-canonical base64 are omitted,
  and normalized output entries always carry `mimeType: 'image/png'` and canonical base64 `data` (capped at 4
  images and 16 MiB total decoded image bytes).
- **Success image placeholder rule:** the `"[Map image generated: display on screen with Google Maps attribution;
  image bytes omitted from text.]"` note appears in the JSON `text` envelope (as `image_note`, with
  `images_count`) **only when ≥1 valid PNG image was admitted**. When upstream sent image blocks but none passed
  validation, `image_note` says image content was omitted because it was not a valid PNG (never claiming an image
  was generated).
- **Model `text` is always valid JSON with authoritative safety fields:** `callMapsMcpTool` returns top-level
  `tts_safe: false` and `voice_hint: MAPS_VOICE_HINT` on every success result (error results from `mapsToolErrorResult`
  already carry them), and `text` is `JSON.stringify` of an envelope containing projected fields (or `results_text`
  for bounded, control/bidi-stripped non-JSON text blocks) plus `tts_safe: false` and `voice_hint` written **last** so
  upstream `{"tts_safe": true}` forgeries can never survive into `text`. `JSON.parse(res.text)` always succeeds
  (never concatenates raw `[Map image ...]` lines onto JSON).
- **JSON-RPC envelope strictness (`S7`):** on HTTP 200, JSON bodies must be an object with `rpc.jsonrpc === '2.0'`
  and `rpc.id === rpcId` (exact match to this request's random id). SSE streams select **only** frames with
  `msg.id === rpcId` (no `.pop()` fallback to other requests' responses). Non-object `rpc.error` values, responses
  with neither valid `rpc.error` object nor `rpc.result` plain object (`{}` body, bare `{jsonrpc, id}`), or
  unreadable/oversized bodies all reject with `MapsError(502, 'upstream_unavailable', ...)` instead of resolving
  `{}` as a false success.

### Error mapping

`MapsError` (extends `SafeError`) validates `code` in its constructor against `SAFE_CODE_RE`
(`/^[a-z][a-z0-9_]{1,63}$/`, falling back to `'maps_error'` on invalid input), and `mapsErrorFromStatus` uses only
`errObj.code` / `errObj.data.code` when that string passes `SAFE_CODE_RE` (never falling back to unvalidated
`error.data.code` carrying token text, spaces, newlines or objects). Upstream `message` strings are **never**
echoed into `MapsError.message`; messages come from fixed literals. Explicit `retryable` booleans and
`retry_after_s` (`retry_after_s`, `retry_after_ms` or `Retry-After` header) are preserved.

Known MCP `isError` codes map to canonical statuses via `statusForToolErrorCode` / `mapsErrorStatusForCode` **even
when the compact P2 `isError` envelope `{ code, message, retryable, retry_after_s }` omits `status`** and win over
generic HTTP 5xx text, so permanent refusals never collapse into `502 "temporarily unavailable"`:

- `403 insufficient_scope` / `maps_oauth_scope_required` (or `WWW-Authenticate` `insufficient_scope` on 401/403):
  `MapsError(403, 'insufficient_scope', 'Enable Radient Maps permission in Radient sign-in')` with
  `retryable: false`, `reauthorize: true`, `scope: 'maps:read'`. (Message and scope fields are pinned verbatim.)
  `host.mapsReauthorize({ openExternal })` runs the existing OAuth scope-elevation/re-consent flow cleanly
  (enables `maps` if needed via `toolsConfigure`, then starts `toolsStart` via `mcpManager.startAuthorization`).
- `401 unauthenticated` (REST HTTP 401 or MCP `isError` code): `'Sign in to Radient or use a valid API credential for Maps.'`,
  non-retryable (no automatic retry of rejected MCP credentials).
- `403 funded_credits_required` / `403 payment_required` (MCP `isError` or REST 403): `'Google Maps requires purchased Radient credits. Promo grants do not pay for Maps; add credits to your Radient account and retry.'`,
  `retryable: false` (non-retryable until funded with purchased credits).
- `402 insufficient_credit` (P2 table + standard `agent-server` billing refusal status): `'Not enough Radient credit balance for Google Maps. Add credits to your Radient account and retry.'`,
  non-retryable unless upstream explicitly marks retryable. (Reconciliation note: `insufficient_credit` stays 402
  per P2's explicit status table and pre-existing pinned tests, while `funded_credits_required` is 403; both are
  non-502, non-retryable-until-funded credit refusals with consistent credit-balance recovery copy.)
- `403 maps_suspended` / `maps_access_suspended`: `'Google Maps access is suspended for this Radient account.'`,
  `retryable: false`.
- `503 maps_disabled` / `maps_not_configured`: `'Radient Maps is not enabled or configured on this server.'`
  (specific configuration message, never overwritten by generic 502/503 outage text), `retryable: false` unless
  upstream explicitly marks retryable.
- `400 invalid_input` / `location_required` / other `invalid_*` validation codes: invalid-parameter message,
  non-retryable by default; `maps_network_area_uncertain` → `422` with approximate-network message, non-retryable
  by default (matching P2 `retryable: false`).
- `429 rate_limited` / `maps_rate_limited`: `status: 429`, `retryable` preserved, `retry_after_s` surfaced.
- `504 upstream_timeout`: timeout message, `retryable: true` default; `502 upstream_unavailable`: transient outage
  message, `retryable: true` default; other network failures (`502 network_error`) `retryable: true`.

## Voice / `tts_safe: false` (Phase 1) — what is deterministic vs guidance

- **Phase 1 voice rule (verbatim policy):** voice notes in are OK, but spoken audio out is only a content-free
  acknowledgement like `"I put the nearby results on screen"`: never place names, ratings, addresses, hours,
  prices, distances or driving/walking/transit ETAs aloud via TTS/speech tools. Display results on screen with
  Google Maps attribution.
- **Deterministic on `dsh-radient`'s own handlers and guards:**
  - `maps` group is off by default; `/mcp` `maps_*` tool exposure is gated server-side by `maps:read` (and local
    execution of `mcp__radient__maps_*` is blocked by `ctx.tools.guard` while `maps` is disabled).
  - On `dsh-radient`'s own handlers (`callMapsRestTool`, `callMapsMcpTool`), projected results and model `text`
    envelopes carry `tts_safe: false` and `voice_hint` (overriding upstream omissions or `tts_safe: true` flips),
    and all 7 `MAPS_TOOL_DESCRIPTORS` descriptors carry `tts_safe: false`, `voice_hint` and a `tts_safe: false`
    rule in their description text.
  - `src/voice.js` exports `isSpeechAllowedForToolResult(toolName, result)`: returns `false` when `toolName` is one
    of the exact 7 bare names in `MAPS_TOOL_NAMES` **or** one of the exact DSH public names with literal prefix
    `mcp__radient__` stripped (`mcp__radient__maps_nearby` … `mcp__radient__maps_static_map`), OR when `result`,
    `result.structuredContent` or `result.value.structuredContent` carries `tts_safe === false`. Other tools
    (including `'mcp__radient__weather'` or `'weather_tool'`) are not blocked by name. It uses exact set membership
    and provenance metadata, **never regexes on free text**.
  - `dsh-radient` registers only a **speech-to-text input** provider (`ctx.speechToText`). It has **no TTS/speech-output
    adapter** of its own and never routes `maps_*` outputs into any speech path.
- **Policy / model guidance on DSH's native `/mcp` bridge (no overstated claims):**
  - On the **primary DSH `/mcp` bridge** (`mcp__radient__maps_*` connected by `host.syncMcpRegistration` through
    DSH `mcpManager`/`dsh-mcp-client`), **neither `MAPS_TOOL_DESCRIPTORS` nor `callMapsRestTool`/`callMapsMcpTool`
    run**: `dsh-mcp-client` builds tool definitions from `/mcp` `tools/list` (`description` and `inputSchema`, ignoring
    extra descriptor keys such as `tts_safe`/`voice_hint`) and renders model text from MCP `content` text blocks
    (plus native image attachment blocks via DSH's own `ImageContent` projection, which keeps base64 out of model
    text). Consequently on that bridge `agent-server` itself must emit safe `description` strings containing the
    `tts_safe: false` voice rule and compact `content` text blocks carrying `tts_safe: false` (required by backend
    brief 01 on `agent-server` branch `feat/maps-places`), and `radient-maps-guide` supplies the model-facing rules
    skill while `maps` is enabled.
  - DSH 0.3 does not expose a plugin-owned, provenance-tagged global TTS admission hook. Enforcing that a model
    speaks only the content-free acknowledgement is therefore **model guidance**, carried in tool descriptions,
    `voice_hint`, and the `radient-maps-guide` runtime skill. Do not claim hard TTS blocking across third-party
    TTS tools; wrappers that dispatch tool results to a speech adapter can and should call
    `isSpeechAllowedForToolResult` before doing so.

## Google Maps display, retention and downstream terms rules

- **Preserve Google rank order:** keep `results[]` in Google's returned order; never silently re-rank by price,
  rating or your own preference. Only pass `rank` (`DISTANCE` on nearby/search, etc.) when the user asks.
- **Follow up by `place_id` instead of re-searching:** for follow-ups about a place already returned (hours,
  phone, website, rating, fresh address), call `maps_place_details` with its `place_id` rather than re-running
  `maps_search`/`maps_nearby` (cheaper than a fresh $0.032 search and avoids speculative fan-out: call details
  only when you need fields not already in current results, and never recall unreturned fields from memory).
  `maps_nearby` does not support `open_now` or `min_rating`; route those filters to `maps_search`.
- **`Google Maps` attribution (exact literal, never localized):**
  - Literal text `Google Maps` (never `"Google maps"`, never translated or replaced by another brand on a Google
    URI); `translate="no"`, `white-space: nowrap`, 12–16px/sp, `#5E5E5E` on light / `#FFFFFF` on dark (measured
    contrast ≥ 4.5:1). `normalizeMapsAttribution` always forces `attribution.text` to `'Google Maps'` and uses a
    validated https Google `uri` (or the default `https://maps.google.com/`), never upstream `text` overrides.
  - Official Google Maps logo (if shown): 16–19dp height, clear space 10dp left/right/top and 5dp bottom,
    accessibility label `Google Maps`. Never crop Google's logo or copyright from static map PNGs.
  - Render `data_providers` (`{name, uri}` entries mapped from Google's `attributions`) verbatim, showing each provider `name` and linking its `uri`, next to `Google Maps`, and never drop or rewrite them.
  - When upstream supplies third-party provider strings in `attributions`, surface those strings verbatim as well
    (handlers preserve them as strings bounded to 50 items × 500 chars, never dropping or rewriting them into the
    Google Maps label).
- **Keyless links only:** only `https:` URLs on `google.com` / `*.google.com` / `maps.app.goo.gl` for Maps links (returned
  `maps_uri`, `maps_directions_url`); never build or emit URLs containing `key=` or tokens. The handlers strip credential
  query params defensively and drop non-Google/non-https Maps links; returned non-Google `https:` `website` links on places
  are preserved separately from Maps links.
- **`place_id`-only long-term retention:** retain `place_id` values (to reload fresh details on request via
  `maps_place_details`); retain other fields only as permitted by Google Service Specific Terms. No persistent
  history of user GPS coordinates; no local place-content database of names/addresses/ratings/hours/coordinates.
- **Never a non-Google map:** never display Google Maps content with, overlaid on, or alongside a non-Google map,
  and never pass Google coordinates to text-to-speech services.
- **Never ML training:** never use Google Maps content to train, fine-tune, test, validate, or improve any machine
  learning or AI model.
- **Location consent and location honesty:** obtain express, prior, revocable consent with advance notice before
  collecting or using a user's location. Resolve location from an explicit user address/landmark (geocoded with
  `maps_geocode`) or consented device GPS; never guess coordinates or estimate user position from IP lookup
  yourself. `near` on external `maps_*` tools accepts `{lat,lng}` (never `network_area`). When wrapper results
  carry `location_origin: "approximate_network"` (`network_approx` fallback) or `accuracy_note`, label results as
  approximate and never present straight-line distances from an IP/network centroid as exact, walking or driving
  distances. Withdrawal stops future location acquisition immediately.
- **WALK beta warning (verbatim):** when a `WALK` route is actually returned (and whenever wrapper `warnings` is
  non-empty), display the wrapper `warnings` verbatim. The canonical exact string is:

  > Walking routes are in beta and might sometimes be missing clear sidewalks or pedestrian paths.

  Never show it on Drive-only routes or on plain nearby/search results.
- **Purchased-credits-only & suspension:** Maps calls require a billing account funded by a credit purchase
  (`funded_credits_required` otherwise: promo grants alone cannot spend on Google SKUs). Accounts flagged
  suspended (`maps_suspended` / `maps_access_suspended`) are refused.

### Downstream Products flow-down (`§3.2.2(a)(ii)`)

If you expose Radient Maps endpoints or Google Maps data/features to others through a website, application, agent, or
other product ("Downstream Products"), Google ToS §3.2.2(a)(ii) requires you to pass its terms down to your users.
In plain terms, your Downstream Product must:

1. state in its terms of service that it includes Google Maps features and content, subject to the then-current Google
   Maps End User Additional Terms of Service and Google Privacy Policy (URLs below);
2. show all required Google Maps attribution and source links, keep Google's search-result ranking, never show Google
   Maps content with a non-Google map or pass Google coordinates to text-to-speech, never use Maps content to
   train/fine-tune/test/validate/improve any ML or AI model, and keep `place_id` indefinitely while retaining other
   fields only as Google Service Specific Terms permit;
3. get each end user's express, prior, revocable location consent with advance notice before collecting or using their
   location; and
4. promptly suspend non-compliant end users' access on request (Radient may suspend your or your end users' access on
   actual or suspected breach).

Verbatim §3.2.2(a)(ii) flow-down text to include in your product's terms (also slated for **Google Maps in Downstream
Products** on `https://radienthq.com/terms` and in `radient-docs` once those companion updates ship):

> If you use Radient Maps endpoints in, or to provide data or features to, any website, application, agent, or other product you make available to others ("Downstream Products"), you must: (a) include in your Downstream Product's terms of service notice that it includes Google Maps features and content and a statement that use of Google Maps features and content is subject to the then-current Google Maps End User Additional Terms of Service (https://maps.google.com/help/terms_maps/) and Google Privacy Policy (https://policies.google.com/privacy); (b) display all required Google Maps attribution and source links, preserve Google search-result ranking, never display Google Maps content with a non-Google map or pass Google coordinates to text-to-speech services, never use Google Maps content to train, fine-tune, test, validate, or improve any machine learning or AI model, and comply with all Google Maps caching restrictions (retaining only place IDs indefinitely and other fields only as permitted by Google Service Specific Terms); (c) obtain each end user's express, prior, revocable consent with advance notice before collecting or using their location; and (d) promptly suspend non-compliant end users' access upon request. Radient may suspend your or your end users' access to Google Maps features upon actual or suspected breach.

Publication status and links (never claimed already live before companions deploy):

- Verbatim block above is self-contained in this repo today. The Radient Terms anchors
  `https://radienthq.com/terms#terms-google-maps` and
  `https://radienthq.com/terms#terms-google-maps-downstream` and the companion `radient-docs` Maps guide go live
  with the Maps release companions: `radient-site` PR #90 (Terms 7.4/7.5 and Privacy 3.7 notices) is **open and
  unpublished today**, and `radient-docs` companion Maps docs are planned. Google Maps End User Additional Terms
  and Google Privacy Policy below are external Google URLs that are live now.
- Radient Terms (base page live; Google Maps sections ship with `radient-site` #90): https://radienthq.com/terms
  - Planned Terms Maps notice URL (live with the Maps release, not today): https://radienthq.com/terms#terms-google-maps
  - Planned Downstream Products notice URL (live with the Maps release, not today): https://radienthq.com/terms#terms-google-maps-downstream
- Google Maps End User Additional Terms of Service: https://maps.google.com/help/terms_maps/
- Google Privacy Policy: https://policies.google.com/privacy

# Radient Maps tools (opt-in `maps` group)

`dsh-radient` exposes Radient's Google Maps tools through the existing Hosted MCP connection
(`https://api.radienthq.com/mcp`) under a dedicated narrow OAuth scope, **`maps:read`**.

## Opt-in group and scope request flow

- `TOOL_GROUPS` includes `{ id: 'maps', scopes: ['maps:read'] }` **after** `pass`, so deterministic scope
  order is base `mcp:read` first, then each enabled group in `TOOL_GROUPS` order, deduplicated.
- `DEFAULT_ENABLED_TOOLS` remains `['bridge', 'hub']` — **`maps` is off by default**. Default users never load
  Maps tool descriptors and never spend Maps credit unexpectedly.
- The settings **Tools** tab lists **Radient Maps** with its own `maps:read` permission gloss
  ("Find places and routes on Google Maps (billed per call)").
- Enabling `maps` (`POST /api/radient/tools/configure` with `'maps'` in `enabledTools`, or checking **Radient Maps**
  in Settings) recomputes `toolScopes` via `scopesForTools(enabledTools)` (now including `maps:read`), disposes
  and re-registers the `radient` MCP entry with the new `oauth.scope` string, and sets `needsAuthorization: true`.
  DSH's `mcpManager` sees the changed scope binding and requires fresh OAuth authorization through the existing
  `tools/start` (`mcpManager.startAuthorization('radient')`) re-consent/scope-elevation flow. Old grants without
  `maps:read` are never assumed to carry it.
- Agent-server's `/mcp` lists and serves exactly these 7 tools only when the OAuth grant has `maps:read` (and
  checks `HasScope("maps:read")` inside each handler too). Disabling `maps` removes `maps:read` from
  `oauth.scope` and re-registers `/mcp`, so the 7 tools disappear from the grant on the next authorization.
- Account sign-in (`dsh-radient` OAuth login, `openid profile email offline_access`) is unchanged and separate:
  `maps:read` is **never** added to `ACCOUNT_SCOPE`.

## Canonical tool names (exact 7 — never a `map*` prefix)

| Tool (MCP raw name; DSH exposes `mcp__radient__<name>`) | Wrapper REST path | Default timeout | Unit cost (funded credit, 1:1 Google pass-through rate book) |
|---|---|---|---|
| `maps_nearby` | `POST /v1/maps/places/nearby` | 15s | $0.032/req `basic` (default), $0.035 `rich`; optional `include_travel_times` adds Matrix elements ($0.005 non-traffic / $0.010 DRIVE traffic each, `limit ≤ 5` when enabled) |
| `maps_search` | `POST /v1/maps/places/search` | 15s | $0.032/req `basic` (`open_now`/`min_rating`/`price_levels` request filters stay basic), $0.035 `rich` |
| `maps_place_details` | `POST /v1/maps/places/details` | 15s | $0.005 `address`, $0.017 `pro` (default), $0.020 `rich` |
| `maps_route_eta` | `POST /v1/maps/routes/eta` | 25s | $0.005 per requested mode (`traffic: false` or non-DRIVE), $0.010 per DRIVE mode with `traffic: true` |
| `maps_route_matrix` | `POST /v1/maps/routes/matrix` | 25s | $0.005 per element (`O × D ≤ 25`), $0.010 per element with `traffic: true` |
| `maps_geocode` | `POST /v1/maps/geocode` | 15s | $0.005 per request (`kind`: `"address"` or `"location"`) |
| `maps_static_map` | `POST /v1/maps/staticmap` | 30s | $0.002 per PNG ($0.007 total when `route` overlay is requested, adding Routes Essentials) |

`src/maps.js` exports `MAPS_TOOL_NAMES` (frozen exact list), `isMapsToolName` (exact `Set` membership — never
`startsWith('map')`), `MAPS_TOOL_DESCRIPTORS` (concise ~50–80-word descriptions with unit costs and
`tts_safe: false`, plus `parameters` JSON schemas matching the pinned contract: `nearby.rank`,
`geocode.kind` `"address" | "location"`, `staticmap.size` / `route` overlay object), and two thin transports:

- `callMapsRestTool(name, params, { bearerToken | getBearerToken, apiOrigin?, fetchImpl?, timeoutMs? })`:
  calls `/v1/maps/...` with `Authorization: Bearer` (never `?key=` or tokens in URLs; URLs with query strings are
  refused). Use with a static `rad-` API key or a non-OAuth-channel personal login JWT — **not** the DSH account
  login token (`auth_channel == "oauth"`), which agent-server's `mapsCredentialGate` rejects with
  `403 maps_oauth_scope_required`, and **not** a `radient_mcp` token (rejected on `/v1/maps/*` by `token_use`).
- `callMapsMcpTool(name, params, { mcpUrl?, bearerToken | getBearerToken, ... })`:
  MCP Streamable HTTP `tools/call` against `MCP_URL` (`${API_ORIGIN}/mcp`) for OAuth `maps:read` tokens or
  `MAPS_MCP_URL` (`${API_ORIGIN}/v1/mcp/maps`, built from `API_ORIGIN` so `RADIENT_DSH_API_ORIGIN` override still
  applies) for static `rad-` API keys using `Authorization: Bearer` (never `?key=`). Passes native MCP
  `ImageContent` through on `images` for UI rendering while `text` replaces image blocks with a non-base64
  placeholder. `dsh-radient` itself does not add static `rad-` API-key login in v1 (its credentials are OAuth
  only); static-key callers pass the key explicitly to these handlers.

Both handlers force `tts_safe: false` and `voice_hint` onto results, preserve `cost` (`amount_usd`, `sku_id`,
`items`, …) and `attribution` (wrapper `{text, uri}` or string), copy `warnings[]` verbatim, and return compact
JSON for model text with **no base64 PNG bytes** (`maps_static_map` REST returns `{ note, mime_type, bytes, sku_id,
cost, maps_url?, attribution, tts_safe, voice_hint, image_instruction }` where `maps_url` is a keyless
`https://www.google.com/maps/...` link derived only from caller coordinates and only present when known).

### Error mapping

`MapsError` (extends `SafeError`) preserves upstream HTTP `status` and explicit `retryable` boolean from the
wrapper error envelope `{ error: { code, message, retryable, retry_after_s } }` (falling back to sensible defaults:
retryable on `408`/`429`/`5xx`, non-retryable on `4xx` refusals), and preserves `retry_after_s` (from
`retry_after_s`, `retry_after_ms`, or `Retry-After` header):

- `403 insufficient_scope` / `403 maps_oauth_scope_required` (or `WWW-Authenticate` `insufficient_scope`):
  `MapsError(403, 'insufficient_scope', 'Enable Radient Maps permission in Radient sign-in')` with
  `retryable: false`, `reauthorize: true`, `scope: 'maps:read'`.
  `host.mapsReauthorize({ openExternal })` runs the existing OAuth scope-elevation/re-consent flow cleanly
  (enables `maps` if needed via `toolsConfigure`, then starts `toolsStart` via `mcpManager.startAuthorization`).
- `401`: `unauthenticated`, non-retryable (no automatic retry of rejected MCP credentials).
- `402 insufficient_credit` (or billing refusal): `status: 402`, `retryable: false` unless upstream says otherwise.
- `403 funded_credits_required` / `maps_suspended` (`maps_access_suspended`): distinct codes/messages, `retryable: false`.
- `429 rate_limited`: `status: 429`, `retryable` preserved, `retry_after_s` surfaced.
- Local abort/timeout: `status: 504`, `code: 'upstream_timeout'`, `retryable: true`; network failure: `502 network_error`, `retryable: true`.
- Upstream messages are **never** echoed verbatim into error messages (avoids leaking URLs, query strings or
  coordinates); codes and messages come from a closed mapping and tokens never appear in errors, URLs or state.

## Voice / `tts_safe: false` (Phase 1) — what is deterministic vs guidance

- **Phase 1 voice rule (verbatim policy):** voice notes in are OK, but spoken audio out is only a content-free
  acknowledgement like `"I put the nearby results on screen"` — never place names, ratings, addresses, hours,
  prices, distances or driving/walking/transit ETAs aloud via TTS/speech tools. Display results on screen with
  Google Maps attribution.
- **Deterministic in this plugin:**
  - `maps` group is off by default; `maps_*` exposure on `/mcp` is gated server-side by `maps:read`.
  - All 7 descriptors (`MAPS_TOOL_DESCRIPTORS`) carry `tts_safe: false` and `voice_hint`; every projected Maps
    result carries `tts_safe: false` and `voice_hint` (even if upstream omitted or flipped them).
  - `src/voice.js` exports `isSpeechAllowedForToolResult(toolName, result)`: returns `false` when `toolName` is in
    the exact 7-name `MAPS_TOOL_NAMES` set OR the result/`structuredContent` carries `tts_safe === false`. It uses
    exact set membership and provenance metadata — **never regexes on free text**.
  - `dsh-radient` registers only a **speech-to-text input** provider (`ctx.speechToText`). It has **no TTS/speech-output
    adapter** of its own and never routes `maps_*` outputs into any speech path.
- **Policy / model guidance (defense-in-depth, `S-2`):** DSH 0.3 does not expose a plugin-owned, provenance-tagged
  global TTS admission hook, and its MCP bridge passes model tool results to the agent loop. Enforcing that a model
  speaks only the content-free acknowledgement is therefore **guidance**, carried in (1) each tool description's
  `tts_safe: false` rule, (2) `voice_hint` on results, and (3) the built-in `radient-maps-guide` runtime skill
  (`src/maps-guide.js`), registered via `ctx.skills.register` **only while `maps` is enabled** (removed immediately
  on disable or dispose). Until DSH/LOP ships a global provenance-tagged TTS gate, do not claim hard TTS blocking
  across third-party TTS tools.

## Google Maps display, retention and downstream terms rules

- **Preserve Google rank order:** keep `results[]` in Google's returned order; never silently re-rank by price,
  rating or your own preference. Only pass `rank` (`DISTANCE` on nearby/search, etc.) when the user asks.
- **`Google Maps` attribution (exact literal, never localized):**
  - Literal text `Google Maps` (never `"Google maps"`, never translated); `translate="no"`, `white-space: nowrap`,
    12–16px/sp, `#5E5E5E` on light / `#FFFFFF` on dark (measured contrast ≥ 4.5:1).
  - Official Google Maps logo (if shown): 16–19dp height, clear space 10dp left/right/top and 5dp bottom,
    accessibility label `Google Maps`. Never crop Google's logo or copyright from static map PNGs.
  - Render `data_providers` (`{name, uri}` third-party providers) next to `Google Maps` when non-empty — never drop them.
- **Keyless links only:** only `https:` URLs on `google.com` / `*.google.com` for Maps links (returned `maps_uri`,
  `maps_directions_url`); never build or emit URLs containing `key=` or tokens. The handlers strip credential
  query params defensively and drop non-Google/non-https Maps links.
- **`place_id`-only long-term retention:** retain `place_id` values (to reload fresh details on request via
  `maps_place_details`); retain other fields only as permitted by Google Service Specific Terms. No persistent
  history of user GPS coordinates; no local place-content database of names/addresses/ratings/hours/coordinates.
- **Never a non-Google map:** never display Google Maps content with, overlaid on, or alongside a non-Google map,
  and never pass Google coordinates to text-to-speech services.
- **Never ML training:** never use Google Maps content to train, fine-tune, test, validate, or improve any machine
  learning or AI model.
- **Location consent:** obtain express, prior, revocable consent with advance notice before collecting or using a
  user's location. External `maps_nearby` accepts `near: {lat,lng}` (never `network_area`). Withdrawal stops future
  location acquisition immediately (Settings → Privacy → Location, browser or OS settings).
- **WALK beta warning (verbatim):** when a `WALK` route is actually returned (and whenever wrapper `warnings` is
  non-empty), display the wrapper `warnings` verbatim. The canonical exact string is:

  > Walking routes are in beta and might sometimes be missing clear sidewalks or pedestrian paths.

  Never show it on Drive-only routes or on plain nearby/search results.
- **Funded-only & suspension:** Maps calls require a billing account funded by a credit purchase
  (`funded_credits_required` otherwise — promo grants alone cannot spend on Google SKUs). Accounts flagged
  suspended (`maps_suspended` / `maps_access_suspended`) are refused.

### Downstream Products flow-down (`§3.2.2(a)(ii)`)

Consumers who use Radient Maps endpoints to provide data or features to others ("Downstream Products") must
include in their own terms the §3.2.2(a)(ii) flow-down notice (published verbatim on
`https://radienthq.com/terms` under **Google Maps in Downstream Products** and in `radient-docs`):

1. state the product includes Google Maps features and content subject to the Google Maps End User Additional
   Terms of Service (`https://maps.google.com/help/terms_maps/`) and Google Privacy Policy
   (`https://policies.google.com/privacy`);
2. show all required Google Maps attribution/source links, preserve Google ranking, never show Google Maps content
   with a non-Google map or pass Google coordinates to TTS, never use Maps content to train/fine-tune/test/validate/
   improve any ML or AI model, and follow Google caching limits (only `place_id` retained indefinitely);
3. obtain each end user's express, prior, revocable location consent with advance notice; and
4. promptly suspend non-compliant end users on request — Radient may suspend access on actual or suspected breach.

Links:
- Radient Terms: https://radienthq.com/terms
- Google Maps End User Additional Terms of Service: https://maps.google.com/help/terms_maps/
- Google Privacy Policy: https://policies.google.com/privacy


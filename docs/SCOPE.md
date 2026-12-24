# Scope, review notes and v1 boundary

This document records why the plugin has this shape. It was written before release from the installed DSH 0.3.0-rc.5 APIs, Radient `agent-server` at `504aafe6` (and subsequent seed/merge work), Radient docs, and the Local Operator Voice Lock UI at `local-operator-ui` `e831fd28b5`.

## What the Radient tools are

- **Team Bridge** — channels, DMs, threads and search for people and their agents. It is exposed by Radient Hosted MCP. Sending and managing channels needs the corresponding `bridge:*` OAuth scopes; an organization's MCP policy and the caller's role still apply.
- **Vault** — shared credential storage and blind hand-off. The MCP tools expose *metadata only* plus a Console hand-off; secret reveal and creation need human step-up in Radient Console. No secret value travels through this plugin.
- **Guard** — security telemetry, diagnostics, advisories and usage for an organization. The MCP tools are read (`guard:read`) in this plugin; `guard:write` is deliberately not requested.
- **Agent Hub** — the public catalogue of agents, skills and teams, plus each organization's private hub (Team plan required). The catalogue is read by the settings page with the account user token; the Hosted MCP grant separately gives the assistant the `hub_search/get/preview_publish/publish/republish/delete` tools.
- **Radient Pass usage** — the account's usage and models can be obtained through the MCP `pass_usage_and_models` tool when `pass:read` is selected; the Account panel itself uses the user-token billing-sources endpoints so it can show credits without consuming a tool call.
- **Radient STT and optional Voice Lock** — Radient's batch speech-to-text endpoint, with a separately opt-in voiceprint speaker filter. Plain STT needs no voice profile. Voice Lock enrolment creates an encrypted voiceprint profile (not raw audio); while it is on, transcription accepts text only when the server confirms voiceprint filtering, otherwise it fails closed. This is a speech filter, not authentication.

## Why two OAuth grants

Radient deliberately separates credential classes:

1. **Radient Login User OAuth** — access/refresh tokens for `/v1/*` REST. Needed for `/v1/me`, plan/credits/usage, private organization Hub data, Voice Lock biometric endpoints and hub publish. It is a PKCE S256 native client; agent-server PR #853 merged the seed for first-party client `dsh-radient` (`internal/repositories/oauth_client_migration.go`), and the production OAuth preflight verified it after deployment.
2. **Hosted MCP OAuth** — scoped access to `https://api.radienthq.com/mcp`. DSH's `ctx.mcpManager` owns this grant, its DCR client, refresh and storage (`mcp-client/radient`). These tokens are rejected on `/v1/*` by Radient.

The plugin does not merge or launder the two. Signing in to the account and authorizing tools are separate, explicit steps; the UI says so. Both can be ended separately.

## DSH integration points (0.3.0-rc.5)

- Bundle manifest: `dsh.bundle.patch` inserts the `radient` Host row; `dsh.client` loads the browser bundle, which registers `settings.section` + `settings.section.icon` (id `radient`, order 25).
- Host↔browser API: exact, owner-only fetch routes under `/api/radient/*` registered through `ctx.connection.fetch.register`. No Typert RPC, no anonymous HTTP API, no HTML-served settings page. Every mutation is POST with a bounded JSON body and a closed `{ok,error}` envelope.
- Account OAuth callback: a short-lived `ctx.on('webserver/request', ...)` listener during one attempt. It matches the exact loopback origin + `/callback` path before route admission because OAuth redirects are cross-site navigations that DSH's ordinary route fence refuses. It consumes the attempt on first use and returns only static HTML with `default-src 'none'`.
- Speech: `ctx.speechToText.register(provider)` (`radient-voice-lock`, displayed as Radient speech-to-text); provider selection uses `ctx.speechToText.configure`. `voice.enabled` is Radient STT; `voice.voiceLockEnabled` is the separate Voice Lock opt-in and needs a profile. The previous selection is captured before enabling and restored on disable/sign-out/unload only if the selection is still ours.
- Tools: `ctx.mcpManager.register('radient', ...)` with `transport: 'streamable-http'`, `url: https://api.radienthq.com/mcp`, an explicit `oauth.scope`, `oauth.credentialKey: 'mcp-client/radient'`, the dedicated registered `oauth.clientId: 'dsh-radient-mcp'` (display name "DeepSeek Harness", requiring agent-server PR #856 for the Trusted-by-Radient consent state) and `toolLoading: 'on-demand'`. On scope changes the plugin disposes and re-registers the row; the old grant's binding no longer matches, so DSH asks for a new authorization. Account sign-in is unaffected.
- Hub skills: installed copies live under `<dsh-home>/data/dsh-radient/hub/skills/<name>` (never `~/.dsh/skills`). One low-priority `ctx.skills.registerProvider` (`radient-hub`) exposes them; project/user/bundled skills win same-name resolution. `hubPollMinutes` (default 30) runs bounded background pulls for subscribed links.
- Persistent non-secret state: DSH storage domain `radient_dsh` (table `hub_links`) when the declared packages resolve; otherwise an atomic 0600 JSON fallback at `<dsh-home>/data/dsh-radient/state.json`. (DSH 0.3.0-rc.5's domain grammar requires lowercase underscore names, hence the on-disk form.) No token, audio or voiceprint appears in storage.
- Account tokens: DSH credential record `dsh-radient/account` (kind `grant`), read through `readRecord` and written only through `modifyRecord` so a rotating refresh token and concurrent refresh are serialized. Tokens never reach the browser, state, logs or errors.

## Plugin-pattern review

- **Official Voice Input** (`@deepseek-ai/dsh-experimental-voice-input-bundle`) established the speech provider contract and the reversible selection flow that this plugin mirrors. The bundle is optional; the Radient section reports when speech is unavailable instead of enabling it.
- **Official settings sections** (`dsh-client-ui-settings-general`, `-models`, `-account`) established `settings.section` registration, locale thunks, the `--dsw-alias-*` tokens and the `settings.section.icon` slot. This plugin uses those slots directly rather than rendering a separate page or iframe.
- **`dsh-cost-meter`** (popular third-party plugin, 1.9.x) showed the value of a single, self-contained settings surface with progressive information hierarchy and provider/credential management in one place. Its Typert RPC manifest was not copied: for this small owner-only surface, DSH's exact fetch routes avoid generated code and stay inside the existing Connection trust fence.
- **`@local/dsh-lop-teams`** showed the minimal browser-only lazy-factory shape and confirmed that a plugin can register UI without a build step. Radient needs both Host and Client halves, so this repository uses the same `window.__ModuleLoader__.load` factory plus a plain-ESM Host entry.
- **Connection and MCP manager** showed why the account callback and MCP OAuth must not share a route: DSH's own MCP client uses a temporary `webserver/request` callback for the same cross-site reason.

## V1 boundary

Included: account OAuth + refresh/revoke; plan/credits/30-day usage/trial eligibility; Console links and Team trial CTA; one MCP server with whitelisted scopes, status, authorize/cancel/reauthorize/disconnect; Radient STT provider + separately opt-in Voice Lock with consent-bound two-clip enrolment/profiles/test/sample/default/update/delete and provider restore; Agent Hub browse/search/detail for agents/skills/teams, public and private org hubs; skill install/update/subscribe/uninstall for document skills; local-edit/conflict protection.

Deliberately deferred: installing Hub agents or teams (DSH has no lossless import API); binary ZIP skill bundles; manual publish/republish UI and auto-push (the `hub_*` MCP tools still let the assistant publish when the Agent Hub tool grant is connected); Voice Lock streaming and `degraded_passthrough` (DSH has no pre-insertion warning channel); in-settings billing/top-up, account deletion, MFA and organization administration. `POST /api/radient/trial/start` exists as an owner-only guarded host route, but the settings UI uses the Console Terms flow (the UI does not call the POST). Trial start is never exposed as an agent tool.

## Security and privacy notes

- OAuth state is 256-bit, constant-time compared and single-use; PKCE verifier is 64 random bytes; attempts expire after 10 minutes. Only loopback DSH origins are accepted.
- Upstream bodies are treated as untrusted: the host projects named fields into camelCase shapes and never relays raw error text. Every API call is bounded with `AbortSignal.timeout` and `redirect: 'error'`.
- All privileged UI actions run in the Host; the browser only calls owner-only routes. Tenant ids supplied by the browser are checked against the live membership list before use.
- Hub files are validated for path traversal, absolute paths, drive colons, NUL, Windows device names, duplicate/case-colliding paths and caps (200 files, 1 MiB/file, 5 MiB total). Installation uses a staging directory and rename. A symlink in the managed tree makes the path unsafe for hashing/removal. Auto-pull never overwrites files whose hashes differ from the installed baseline; the link becomes `local-modified`/`conflict`.
- Radient STT sends no speaker-isolation fields and needs no profile. Voice Lock enrolment: fresh server consent every time, unchecked consent required before any microphone access, audio only in memory and sent only to Radient's transcription endpoint after explicit user action, no degraded passthrough, and no text returned unless `speaker_isolation` says `applied`, `voiceprint`, not degraded and an accepted outcome.
- Web content (Agent Hub) is rendered only as React text children/plain `<pre>`; there is no `dangerouslySetInnerHTML` for remote data, no remote script, no favicon/image loading, and external links are limited to `http(s)` with `noopener noreferrer`.
- The declared external dependencies are exact-pinned; a lockfile records the packaged dependency graph. The local-link DSH install currently falls back to the 0600 JSON state store because linked packages do not get their dependencies installed by the profile's pnpm invocation; a published or normally installed package resolves the storage-domain path.

## References

- Radient docs in the `radient-ml/radient-docs` repository: `content/authentication.md`, `content/agent-hub.md`, `content/agent-hub-api.md`, `content/mcp.md`, `content/guard-mcp.md`.
- Radient `radient-ml/agent-server` (reviewed at `504aafe6`): `docs/VOICE-LOCK-RFC.md`, `docs/TEAM-BRIDGE.md`, `docs/VAULT.md`, `docs/GUARD.md`, plus the account, billing-sources, Voice Lock and Hub routes.
- The installed DSH 0.3.0-rc.5 `dsh-doc` references (`plugin-development`, `ui-plugin`, `practices`, `configuration`, `verification`, `mcp-bundle`) and package sources for `dsh-client-connection`, `dsh-mcp-manager`, `dsh-mcp-client`, `dsh-skill`, `dsh-storage-domain`, `dsh-client-ui-settings*`, and `dsh-speech-to-text-deepseek`.

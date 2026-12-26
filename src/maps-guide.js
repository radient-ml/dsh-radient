/**
 * Built-in DSH runtime skill for the opt-in `maps` group.
 *
 * Registered through `ctx.skills.register(skill)` ONLY while `'maps'` is in
 * `global.enabledTools` (disposed immediately when the group is turned off or the
 * plugin unloads), so users who never opt in never carry Maps guidance in their
 * skill catalog. `modelInvocable: true` lets the model load these rules whenever
 * it uses a `maps_*` / `mcp__radient__maps_*` tool.
 *
 * Enforcement honesty (documented in README and PR body):
 *  - Deterministic in DSH/plugin: `maps` off by default; `maps:read` OAuth scope
 *    requested only when enabled; server-side `maps:read` tool gating on `/mcp`;
 *    `tts_safe: false` on descriptors and results; `isSpeechAllowedForToolResult`
 *    metadata/exact-name guard in `src/voice.js` (no free-text regexes).
 *  - Policy/model guidance (defense-in-depth until DSH has a provenance-tagged
 *    TTS admission gate, `S-2`): the model choosing not to read Maps content aloud.
 *    `dsh-radient` itself only implements speech-to-text input and has no TTS output
 *    adapter to intercept.
 */
import { WALK_BETA_WARNING } from './maps-core.js'

export const MAPS_SKILL_NAME = 'radient-maps-guide'

export const MAPS_VOICE_RULE = 'Phase 1 voice rule (tts_safe: false): voice notes in are OK, but spoken audio out is ONLY a content-free acknowledgement like "I put the nearby results on screen" (or "I put the nearby results on screen for you.") — never speak place names, addresses, ratings, reviews, opening hours, prices, distances or driving/walking/transit ETAs aloud, and never pass Google Maps content or coordinates to TTS/speech tools. Display results visually on screen with Google Maps attribution.'

const GUIDE_CONTENT = `# Radient Maps (Google Maps Platform) — required usage & display rules

These rules apply whenever you call or present results from Radient's 7 Google Maps tools
(\`maps_nearby\`, \`maps_search\`, \`maps_place_details\`, \`maps_route_eta\`, \`maps_route_matrix\`,
\`maps_geocode\`, \`maps_static_map\`, exposed on DSH as \`mcp__radient__maps_*\` when the \`maps\` group is connected).

## 1. Voice / speech output — ${'tts_safe: false'}
${MAPS_VOICE_RULE}
If the user wants to hear details, ask them to view the on-screen card/list or open the Google Maps link.

## 2. Google Maps attribution & branding (non-negotiable)
- Always display the literal text \`Google Maps\` with the results (and with static map PNG snapshots if not already visible with Google's own embedded copyright, never cropping Google's logo or copyright notice).
- \`Google Maps\` must never be localized, translated, abbreviated or modified (no "Google maps", no "GMaps").
- Web/DOM styling: \`translate="no"\`, \`white-space: nowrap\`, font size 12–16px/sp, color \`#5E5E5E\` on light backgrounds or \`#FFFFFF\` on dark backgrounds (measured contrast ≥ 4.5:1).
- Official Google Maps logo, if used: 16–19dp height, minimum clear space 10dp left/right/top and 5dp bottom, accessibility label \`Google Maps\`.
- When \`data_providers\` is non-empty, render those third-party provider names/links next to \`Google Maps\` — never drop them.

## 3. Ranking and result integrity
- Preserve Google's exact returned order in \`results[]\`. Never silently re-rank by price, rating, review count, distance, or your own preference.
- Only request distance ranking when the user explicitly asks for closest/nearest (\`rank: "DISTANCE"\` on nearby/search; \`"POPULARITY"\` default on nearby, \`"RELEVANCE"\` default on search).
- Pass \`limit\` into Google rather than fetching a page and slicing locally to a different count.

## 4. Links and URLs — keyless only
- Only show \`https:\` links from Google hosts (\`google.com\` or \`*.google.com\`, such as the returned \`maps_uri\` / \`maps_directions_url\`) for Maps links, plus third-party provider links from \`data_providers\`.
- NEVER construct or output a URL containing \`key=\`, \`api_key=\` or bearer tokens. Never put credentials in a URL.

## 5. Caching, retention and permitted use (Google Maps Platform ToS)
- Retain \`place_id\` values indefinitely if needed (to reload fresh details later via \`maps_place_details\`); retain other Google Maps fields ONLY as permitted by Google Service Specific Terms. Do not build a persistent local database of place names, addresses, ratings, hours or coordinates. Never store a history of user GPS coordinates on servers.
- NEVER display Google Maps content together with, overlaid on, or alongside a non-Google map.
- NEVER pass Google coordinates or Maps content to text-to-speech services.
- NEVER use Google Maps content to train, fine-tune, test, validate, or improve any machine learning or AI model.
- Do not claim walking/driving accuracy beyond what Google returns. Straight-line distances are not walking or driving times.

## 6. Walking routes beta warning (exact string — render verbatim)
Whenever a \`WALK\` route is actually returned in \`routes[]\` (or \`warnings[]\` is non-empty from the tool), display this warning verbatim and never paraphrase it:

> ${WALK_BETA_WARNING}

Only show it when a WALK route is present (or wrapper \`warnings\` supplies it) — never on Drive-only routes or plain nearby/search results.

## 7. Location consent and spending
- Location features are optional and require the user's express, prior, revocable consent with advance notice. Never infer location from IP silently or pass \`network_area\` from external tools (external tools take \`near: {lat,lng}\` only). Users can revoke consent at any time in Settings.
- Maps calls bill funded Radient credits per call/element — respect the unit costs in each tool description, don't fan out speculative \`maps_place_details\` calls for IDs whose fields you already have, and keep \`origins × destinations ≤ 25\` on \`maps_route_matrix\`.

## 8. Downstream Products terms flow-down (§3.2.2(a)(ii))
If you build or ship a website, application, agent, or other product that exposes Radient Maps endpoints or Google Maps data/features to others ("Downstream Products"), your Downstream Product must also:
(a) state in its terms of service that it includes Google Maps features and content and is subject to the then-current Google Maps End User Additional Terms of Service (https://maps.google.com/help/terms_maps/) and Google Privacy Policy (https://policies.google.com/privacy);
(b) display required Google Maps attribution and source links, preserve Google search-result ranking, never display Google Maps content with a non-Google map or pass Google coordinates to text-to-speech services, never use Google Maps content to train/fine-tune/test/validate/improve any ML or AI model, and comply with Google caching rules (only place IDs retained indefinitely);
(c) obtain each end user's express, prior, revocable consent with advance notice before collecting or using location; and
(d) promptly suspend non-compliant end users' access upon request. Radient may suspend access on actual or suspected breach.

Radient Terms: https://radienthq.com/terms
Google Maps End User Additional Terms: https://maps.google.com/help/terms_maps/
Google Privacy Policy: https://policies.google.com/privacy
`

export const MAPS_GUIDE_SKILL = Object.freeze({
  name: MAPS_SKILL_NAME,
  description: 'Google Maps rules for Radient maps_* tools: Google Maps attribution, rank order, place_id-only retention, WALK beta warning, and Phase 1 tts_safe=false voice rule.',
  whenToUse: 'Whenever calling or presenting results from any Radient Google Maps tool (maps_nearby, maps_search, maps_place_details, maps_route_eta, maps_route_matrix, maps_geocode, maps_static_map).',
  invocation: Object.freeze({ modelInvocable: true, userInvocable: true }),
  content: GUIDE_CONTENT,
})

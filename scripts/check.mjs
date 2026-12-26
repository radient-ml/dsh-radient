#!/usr/bin/env node
/**
 * Zero-dependency repo check: JS syntax, manifest/locale JSON, exports and
 * metadata, route/scope invariants, and a dead-state/TODO scan of host sources.
 * Run with `node scripts/check.mjs` from the package root.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
let failures = 0

function check(condition, message) {
  if (condition) return
  failures += 1
  console.error(`FAIL: ${message}`)
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === '.git') continue
    const full = path.join(dir, entry)
    const stat = statSync(full)
    // Skip nested worktrees inside root, without skipping every file when root
    // itself is a .worktrees/<name> checkout.
    const rel = path.relative(root, full)
    if (stat.isDirectory()) {
      if (entry !== '.worktrees') walk(full, out)
    } else if (/\.(js|mjs)$/.test(entry) && !rel.split(path.sep).includes('.worktrees')) out.push(full)
  }
  return out
}

const jsFiles = [path.join(root, 'index.js'), ...walk(path.join(root, 'src')), ...walk(path.join(root, 'test')),
  ...walk(path.join(root, 'scripts')), ...walk(path.join(root, 'i18n'))]
for (const file of jsFiles) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' })
  } catch (error) {
    failures += 1
    console.error(`FAIL: syntax ${path.relative(root, file)}: ${error.stderr?.toString().slice(0, 500)}`)
  }
}
try { execFileSync(process.execPath, ['--check', path.join(root, 'client.js')], { stdio: 'pipe' }) } catch (error) {
  failures += 1
  console.error(`FAIL: syntax client.js: ${error.stderr?.toString().slice(0, 500)}`)
}
console.log(`syntax: ${jsFiles.length + 1} files checked`)

const readJson = (relative) => JSON.parse(readFileSync(path.join(root, relative), 'utf8'))
const manifest = readJson('package.json')
// Check every locale/<tag>.json present (en and zh are required baseline files;
// additional target locales appear as translators deliver their meta files).
const localeDir = path.join(root, 'locale')
const localeFiles = ['locale/en.json', 'locale/zh.json']
if (existsSync(localeDir)) {
  for (const entry of readdirSync(localeDir).filter((name) => name.endsWith('.json')).sort()) {
    const rel = `locale/${entry}`
    if (!localeFiles.includes(rel)) localeFiles.push(rel)
  }
}
for (const relative of localeFiles) {
  try {
    const locale = readJson(relative)
    check(locale.meta?.title === 'Radient', `${relative} meta.title`)
    check(typeof locale.meta?.description === 'string' && locale.meta.description.length > 20, `${relative} meta.description`)
    check(!/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/.test(locale.meta.description), `${relative} meta.description bidi controls`)
  } catch (error) {
    failures += 1
    console.error(`FAIL: ${relative} is not valid JSON or missing: ${error.message}`)
  }
}
check(manifest.name === '@radient-ml/dsh-radient', 'package name')
check(manifest.version === '0.1.0', 'package version')
check(manifest.type === 'module', 'type module')
check(manifest.engines?.dsh === '^0.3.0-rc.5', 'engines.dsh')
check(manifest.exports?.['.'] === './index.js', 'exports .')
check(manifest.exports?.['./client'] === './client.js', 'exports ./client')
check(manifest.exports?.['./locale/*.json'] === './locale/*.json', 'exports locale')
check(manifest.exports?.['./icon'] === './icon.svg', 'exports icon')
check(manifest.dsh?.bundle?.patch === './cordis.patch.yml', 'dsh.bundle.patch')
check(manifest.dsh?.client?.platform === 'web', 'dsh.client.platform')
check(Array.isArray(manifest.dsh?.client?.inject) && manifest.dsh.client.inject.includes('@deepseek-ai/dsh-client-ui-settings'),
  'dsh.client.inject settings')
check(manifest.dependencies?.['@deepseek-ai/dsh-storage-domain'] === '0.3.0-rc.5', 'storage-domain dependency')
check(manifest.dependencies?.zod === '4.6.6', 'zod dependency')
for (const file of ['index.js', 'client.js', 'cordis.patch.yml', 'icon.svg', 'README.md', 'LICENSE', 'locale/en.json', 'locale/zh.json']) {
  check(existsSync(path.join(root, file)), `missing ${file}`)
}
check(existsSync(path.join(root, 'client.js')), 'client.js exists')

const icon = readFileSync(path.join(root, 'icon.svg'), 'utf8')
check(/<svg[^>]*width="36"[^>]*height="36"/.test(icon), 'icon is 36x36')
check(!/<script|<style|<text\b/i.test(icon), 'icon has no script/style/text')
check(icon.length < 256 * 1024, 'icon size cap')

const patch = readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
check(/- insert:/.test(patch) && /id: radient/.test(patch) && /name: '@radient-ml\/dsh-radient'/.test(patch), 'cordis patch row')
check(/hubPollMinutes:\s*30/.test(patch) && /speechTimeoutMs:\s*120000/.test(patch), 'cordis patch config defaults')

const constants = await import('../src/constants.js')
for (const forbidden of [
  'bridge:delete', 'bridge:crossing', 'guard:write', 'tunnels:read', 'notifications:manage', 'guard:mcp', 'vault:write',
]) check(!constants.scopesForTools(constants.TOOL_IDS).includes(forbidden), `forbidden scope requested: ${forbidden}`)
check(constants.DEFAULT_ENABLED_TOOLS.join(',') === 'bridge,hub', 'default enabled tools')
check(constants.scopesForTools(['bridge', 'hub']).join(' ') === 'mcp:read bridge:read bridge:write bridge:manage hub:read hub:write',
  'default scopes deterministic')
check(!constants.scopesForTools(constants.DEFAULT_ENABLED_TOOLS).includes('maps:read'), 'maps:read never in default scopes')
check(constants.scopesForTools(['maps']).join(' ') === 'mcp:read maps:read', 'maps group scope is exact maps:read')
check(constants.VOICE_LIMITS.maxLabelLength === 64, 'voice profile label cap is 64')
const encodedClipBytes = Math.ceil(constants.VOICE_LIMITS.maxClipBytes / 3) * 4
check(encodedClipBytes * 2 + 4096 <= constants.BODY_LIMITS.voiceJson,
  'voice JSON body cap fits two max-size base64 clips plus overhead')

const { RadientHost } = await import('../src/host.js')
const host = new RadientHost({ ctx: { get() { return undefined }, logger: { warn() {}, info() {}, debug() {} } } })
const expectedGet = ['/api/radient/state', '/api/radient/voice/consent', '/api/radient/voice/profiles']
const routes = host.routeTable
check(routes.length === 30, `expected 30 routes, got ${routes.length}`)
check(routes.every(route => route.path.startsWith('/api/radient/')), 'all routes under /api/radient/')
check(new Set(routes.map(route => route.path)).size === routes.length, 'route paths unique')
check(JSON.stringify(routes.filter(route => route.method === 'GET').map(route => route.path).sort()) === JSON.stringify([...expectedGet].sort()),
  'GET routes are exactly state, voice/consent and voice/profiles')

for (const dir of ['src']) {
  for (const file of walk(path.join(root, dir))) {
    const text = readFileSync(file, 'utf8')
    check(!/\b(TODO|FIXME|XXX)\b/.test(text), `${path.relative(root, file)} contains a TODO/FIXME marker`)
  }
}
for (const file of ['index.js']) {
  const text = readFileSync(path.join(root, file), 'utf8')
  check(!/\b(TODO|FIXME|XXX)\b/.test(text), `${file} contains a TODO/FIXME marker`)
}

const { collectI18nErrors, REQUIRE_ALL_LOCALES } = await import('./i18n-check.mjs')
for (const message of collectI18nErrors({ requireAll: REQUIRE_ALL_LOCALES })) {
  failures += 1
  console.error(`FAIL: i18n: ${message}`)
}

if (failures > 0) {
  console.error(`\n${failures} check(s) failed`)
  process.exit(1)
}
console.log('manifest, locale, icon, patch, route, scope and dead-state checks passed')

/**
 * Agent Hub pure helpers: untrusted-file validation, baseline hashing,
 * SKILL.md frontmatter parsing, and the low-priority skills provider.
 */
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { HUB_LIMITS, HUB_SKILL_RANK } from './constants.js'
import { SafeError } from './util.js'

const SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const PATH_CHAR_RE = /^[A-Za-z0-9._\- ]+$/

export function isKebabName(value) {
  return typeof value === 'string' && value.length <= 80 && SKILL_NAME_RE.test(value)
}

/** Why a remote path is refused, or null when it is a safe relative file path. */
export function hubPathProblem(value) {
  if (typeof value !== 'string') return 'not a string'
  if (value.length === 0 || value.length > HUB_LIMITS.maxPathLength) return 'bad length'
  if (value.includes('\0')) return 'NUL'
  if (value.includes('\\')) return 'backslash'
  if (value.includes(':')) return 'colon/drive'
  if (value.startsWith('/')) return 'absolute'
  if (value.endsWith('/')) return 'directory path'
  const segments = value.split('/')
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return 'empty or dot segment'
    if (segment !== segment.trim()) return 'leading/trailing space'
    // Windows also strips trailing dots from path components, so `a.` and `a`
    // name the same file there. Reject that alias class before hashing/collision
    // checks so the managed tree stays safe if it is shared with Windows.
    if (segment.endsWith('.')) return 'trailing dot'
    if (!PATH_CHAR_RE.test(segment)) return 'disallowed character'
  }
  // Windows device names are not files in any path segment; reject them
  // defensively even though DSH may run on macOS/Linux (the same installed
  // tree can be shared there).
  for (const segment of segments) {
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)) return 'reserved name'
  }
  return null
}

export function isSafeHubPath(value) {
  return hubPathProblem(value) === null
}

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex')
}

export function treeHashFromBaseline(files) {
  const sorted = [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  const hash = createHash('sha256')
  for (const file of sorted) hash.update(file.path)
  hash.update('\0')
  for (const file of sorted) hash.update(file.sha256 + '\n')
  return hash.digest('hex')
}

/**
 * Validate a detail's files array against the install caps. Returns the
 * validated files and their baseline; throws a closed-code SafeError otherwise.
 */
export function validateSkillFiles(files) {
  if (!Array.isArray(files) || files.length === 0) {
    throw new SafeError(400, 'invalid_hub_item', 'This Hub skill has no installable files.')
  }
  if (files.length > HUB_LIMITS.maxFiles) {
    throw new SafeError(400, 'hub_item_too_large', 'This Hub skill has too many files.')
  }
  const seen = new Set()
  const seenLower = new Set()
  const validated = []
  let total = 0
  let hasSkillMd = false
  for (const file of files) {
    if (!file || typeof file !== 'object' || typeof file.path !== 'string' || typeof file.content !== 'string') {
      throw new SafeError(400, 'invalid_hub_item', 'This Hub skill contains an invalid file.')
    }
    const problem = hubPathProblem(file.path)
    if (problem) throw new SafeError(400, 'invalid_hub_path', 'This Hub skill contains an unsafe file path.')
    if (seen.has(file.path) || seenLower.has(file.path.toLowerCase())) {
      throw new SafeError(400, 'invalid_hub_item', 'This Hub skill contains duplicate files.')
    }
    seen.add(file.path)
    seenLower.add(file.path.toLowerCase())
    if (file.path === 'SKILL.md') hasSkillMd = true
    const bytes = Buffer.byteLength(file.content, 'utf8')
    if (bytes > HUB_LIMITS.maxFileBytes) {
      throw new SafeError(400, 'hub_item_too_large', 'A file in this Hub skill is too large.')
    }
    total += bytes
    if (total > HUB_LIMITS.maxTotalBytes) {
      throw new SafeError(400, 'hub_item_too_large', 'This Hub skill is too large to install.')
    }
    validated.push({ path: file.path, content: file.content })
  }
  if (!hasSkillMd) throw new SafeError(400, 'invalid_hub_item', 'This Hub skill has no SKILL.md.')
  const baselineFiles = validated
    .map(file => ({ path: file.path, sha256: sha256Hex(Buffer.from(file.content, 'utf8')) }))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  return { files: validated, baseline: { files: baselineFiles, treeHash: treeHashFromBaseline(baselineFiles) } }
}

/** Deterministic kebab-case local name, with a `radient-hub-<id>` fallback. */
export function deriveInstalledName(name, hubId) {
  const raw = typeof name === 'string' ? name : ''
  let slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').replace(/-+/g, '-')
  if (slug.length > 64) slug = slug.slice(0, 64).replace(/-+$/g, '')
  if (isKebabName(slug)) return slug
  const idPart = String(hubId ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)
  return `radient-hub-${idPart || 'skill'}`
}

function unquoteScalar(value) {
  let v = value.trim()
  if (v.startsWith('"') && v.endsWith('"') && v.length >= 2) {
    try { return JSON.parse(v) } catch { return v.slice(1, -1) }
  }
  if (v.startsWith("'") && v.endsWith("'") && v.length >= 2) return v.slice(1, -1).replace(/''/g, "'")
  return v
}

function parseBooleanish(value) {
  if (typeof value !== 'string') return undefined
  const v = value.trim().toLowerCase()
  if (['true', 'yes', 'on', '1'].includes(v)) return true
  if (['false', 'no', 'off', '0'].includes(v)) return false
  return undefined
}

/**
 * Minimal YAML frontmatter reader covering the top-level keys DSH skills use
 * (name, description, whenToUse, invocation flags, quoted values and block
 * scalars). Deliberately does not use a YAML package on untrusted remote text.
 */
export function parseSkillMarkdown(text) {
  const source = String(text ?? '').replace(/\r\n/g, '\n')
  if (!source.startsWith('---\n') && source !== '---') return { data: {}, body: source }
  const lines = source.split('\n')
  if (lines[0].trim() !== '---') return { data: {}, body: source }
  let closing = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---' || lines[i].trim() === '...') { closing = i; break }
  }
  if (closing === -1) return { data: {}, body: source }
  const front = lines.slice(1, closing)
  const body = lines.slice(closing + 1).join('\n').replace(/^\n/, '')
  const data = {}
  let i = 0
  while (i < front.length) {
    const line = front[i]
    if (!line.trim() || line.trim().startsWith('#')) { i += 1; continue }
    if (/^\s/.test(line)) { i += 1; continue }
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!match) { i += 1; continue }
    const key = match[1]
    const rest = match[2].trim()
    const continuation = []
    let j = i + 1
    while (j < front.length && (front[j].trim() === '' || /^\s/.test(front[j]))) {
      continuation.push(front[j])
      j += 1
    }
    if (/^[|>][+-]?$/.test(rest)) {
      const nonEmpty = continuation.filter(l => l.trim() !== '')
      const indent = Math.min(...nonEmpty.map(l => (/^(\s*)/.exec(l)?.[1].length ?? 0)))
      const content = continuation.map(l => l.slice(Math.min(indent, l.length))).join('\n').replace(/\n+$/, '')
      data[key] = rest.startsWith('>') ? content.replace(/\n/g, ' ') : content
    } else if (rest === '' && continuation.length > 0) {
      // Nested object/list (e.g. metadata) — not needed for routing; ignore.
      data[key] = undefined
    } else {
      data[key] = unquoteScalar(rest)
    }
    i = j
  }
  return { data, body }
}

/**
 * Project parsed SKILL.md text into the routing fields the DSH skill registry
 * needs. Returns null when the file is not a usable skill.
 */
export function parseInstalledSkill(text, fallbackName) {
  const { data, body } = parseSkillMarkdown(text)
  const name = typeof data.name === 'string' && isKebabName(data.name) ? data.name : fallbackName
  if (!isKebabName(name)) return null
  const description = typeof data.description === 'string' && data.description.trim()
    ? data.description.trim()
    : 'Skill installed from the Radient Agent Hub.'
  let modelInvocable = true
  let userInvocable = true
  if (data['disable-model-invocation'] !== undefined) {
    const v = parseBooleanish(String(data['disable-model-invocation']))
    if (v === undefined) return null
    modelInvocable = !v
  }
  if (data['user-invocable'] !== undefined) {
    const v = parseBooleanish(String(data['user-invocable']))
    if (v === undefined) return null
    userInvocable = v
  }
  const out = {
    name,
    description,
    invocation: { modelInvocable, userInvocable },
    body,
  }
  if (typeof data.whenToUse === 'string' && data.whenToUse.trim()) out.whenToUse = data.whenToUse.trim()
  return out
}

export function hubSkillDir(root, installedName) {
  return path.join(root, installedName)
}

/**
 * One provider object for ctx.skills.registerProvider. Candidates rank below
 * the user roots (500) and bundled roots (600) so a user skill always wins.
 */
export function createHubSkillProvider(host) {
  return {
    name: 'radient-hub',
    async list() {
      const out = []
      for (const link of host.listHubLinks()) {
        if (link.kind !== 'skill') continue
        const dir = hubSkillDir(host.hubSkillsRoot, link.installedName)
        const file = path.join(dir, 'SKILL.md')
        try {
          const text = await readFile(file, 'utf8')
          const parsed = parseInstalledSkill(text, link.installedName)
          if (!parsed) continue
          out.push({
            name: parsed.name,
            description: parsed.description,
            ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
            invocation: parsed.invocation,
            source: 'custom',
            provider: 'radient-hub',
            path: file,
            resourceBase: { kind: 'directory', path: dir },
            rank: HUB_SKILL_RANK,
            locator: { linkId: link.id, installedName: link.installedName, name: parsed.name },
          })
        } catch {
          /* a missing/unreadable installed copy is simply absent */
        }
      }
      return out
    },
    async get(candidate) {
      const locator = candidate?.locator
      if (!locator || typeof locator.installedName !== 'string') return undefined
      const link = host.listHubLinks().find(item => item.id === locator.linkId)
      if (!link) return undefined
      const dir = hubSkillDir(host.hubSkillsRoot, link.installedName)
      const file = path.join(dir, 'SKILL.md')
      try {
        const text = await readFile(file, 'utf8')
        const parsed = parseInstalledSkill(text, link.installedName)
        if (!parsed || parsed.name !== candidate.name) return undefined
        return {
          name: parsed.name,
          description: parsed.description,
          ...(parsed.whenToUse ? { whenToUse: parsed.whenToUse } : {}),
          invocation: parsed.invocation,
          source: 'custom',
          provider: 'radient-hub',
          path: file,
          resourceBase: { kind: 'directory', path: dir },
          content: parsed.body,
        }
      } catch {
        return undefined
      }
    },
  }
}

function iso(value) {
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('0001-01-01')) return null
  return value
}

export function mapHubRow(kind, raw, { visibility, tenantId = null, installed = false }) {
  const row = raw && typeof raw === 'object' ? raw : {}
  const out = {
    kind,
    id: typeof row.id === 'string' ? row.id : '',
    name: typeof row.name === 'string' ? row.name : '',
    description: typeof row.description === 'string' ? row.description : '',
    visibility,
    tenantId: visibility === 'org' ? (typeof row.tenant_id === 'string' && row.tenant_id ? row.tenant_id : tenantId) : null,
    installed: installed === true,
    bundle: Boolean(row.bundle),
  }
  if (typeof row.version === 'string' && row.version) out.version = row.version
  if (typeof row.revision === 'string' && row.revision) out.revision = row.revision
  const updatedAt = iso(row.updated_at) ?? iso(row.updatedAt)
  if (updatedAt) out.updatedAt = updatedAt
  return out
}

export function mapHubBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') return null
  const num = key => typeof bundle[key] === 'number' ? bundle[key] : null
  return {
    format: typeof bundle.format === 'string' ? bundle.format : null,
    hash: typeof bundle.hash === 'string' ? bundle.hash : null,
    size: num('size'),
    uncompressedSize: num('uncompressed_size'),
    fileCount: num('file_count'),
    entrypoint: typeof bundle.entrypoint === 'string' ? bundle.entrypoint : null,
    treeHash: typeof bundle.tree_hash === 'string' ? bundle.tree_hash : null,
  }
}

export function mapHubDetail(kind, raw, { visibility, tenantId = null }) {
  const row = raw && typeof raw === 'object' ? raw : {}
  const out = {
    kind,
    id: typeof row.id === 'string' ? row.id : '',
    name: typeof row.name === 'string' ? row.name : '',
    description: typeof row.description === 'string' ? row.description : '',
    visibility,
    tenantId: visibility === 'org' ? (typeof row.tenant_id === 'string' && row.tenant_id ? row.tenant_id : tenantId) : null,
    revision: typeof row.revision === 'string' ? row.revision : '',
    updatedAt: iso(row.updated_at) ?? iso(row.updatedAt),
  }
  if (typeof row.version === 'string' && row.version) out.version = row.version
  if (Array.isArray(row.files)) {
    out.files = row.files
      .filter(file => file && typeof file === 'object' && typeof file.path === 'string' && typeof file.content === 'string')
      .map(file => ({ path: file.path, content: file.content }))
  }
  if (row.bundle && typeof row.bundle === 'object') out.bundle = mapHubBundle(row.bundle)
  const authorName = typeof row.account_metadata?.name === 'string' && row.account_metadata.name
    ? row.account_metadata.name
    : typeof row.published_by?.name === 'string' ? row.published_by.name : null
  if (authorName) out.authors = [{ name: authorName }]
  return out
}

export function rowKey(kind, id, visibility, tenantId) {
  return `${kind}\u0000${id}\u0000${visibility}\u0000${tenantId ?? ''}`
}

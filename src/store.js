/**
 * Preferences/link storage.
 *
 * Preferred: the DSH storage domain `radient_dsh` (global + hub_links table).
 * The installed storage-domain grammar (`/^[a-z][a-z0-9_]*$/`) rejects both
 * the contract's hyphenated domain name `radient-dsh` and its camelCase table
 * name `hubLinks`, so the on-disk identifiers are the valid lowercase
 * underscore forms `radient_dsh` / `hub_links`; record shapes and the public
 * state projection are unchanged. (Verified against 0.3.0-rc.5.) Their zod
 * schemas validate every stored record at open. If the packages or
 * the storageDomain service are unavailable, fall back to an atomic 0600 JSON
 * file under <dsh-home>/data/dsh-radient/state.json. A failure here must never
 * fail plugin activation — in the worst case we keep state in memory.
 */
import { chmod, mkdir, open, readFile, rename } from 'node:fs/promises'
import path from 'node:path'
import {
  DEFAULT_ENABLED_TOOLS, GUARD_LIMITS, HUB_LINK_STATES, STATE_VERSION, TOOL_GROUPS, TOOL_IDS,
  normalizeEnabledTools, scopesForTools,
} from './constants.js'
import { isKebabName } from './hub.js'
import { isValidGuardTrace } from './guard.js'

export function defaultGlobalState() {
  return {
    version: STATE_VERSION,
    selectedTenantId: null,
    enabledTools: [...DEFAULT_ENABLED_TOOLS],
    toolScopes: scopesForTools(DEFAULT_ENABLED_TOOLS),
    voice: { enabled: false, voiceLockEnabled: false, profileId: null, previousSelection: null },
    hub: { autoPull: true },
    guard: {
      installId: null,
      shareSessions: false,
      consent: null,
      orgName: null,
      pending: [],
      namespaceEpoch: null,
      declinedDigest: null,
    },
  }
}

function validPreviousSelection(value) {
  if (!value || typeof value !== 'object') return null
  if (value.mode !== 'auto' && value.mode !== 'explicit') return null
  if (typeof value.providerId !== 'string' || typeof value.language !== 'string') return null
  return { mode: value.mode, providerId: value.providerId, language: value.language }
}

export function normalizeGuardConsent(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  if (typeof value.tenantId !== 'string' || !value.tenantId) return null
  if (!Number.isSafeInteger(value.collectionRev) || value.collectionRev < 1) return null
  if (!Number.isSafeInteger(value.revocationGen) || value.revocationGen < 0) return null
  if (!(value.namespaceEpoch === null || (Number.isSafeInteger(value.namespaceEpoch) && value.namespaceEpoch >= 1))) return null
  if (!Array.isArray(value.scopes) || !value.scopes.every(scope => typeof scope === 'string')) return null
  return {
    tenantId: value.tenantId,
    collectionRev: value.collectionRev,
    revocationGen: value.revocationGen,
    namespaceEpoch: value.namespaceEpoch ?? null,
    scopes: [...value.scopes],
  }
}

function normalizeGuardGlobal(value) {
  const raw = value && typeof value === 'object' ? value : {}
  const pending = Array.isArray(raw.pending)
    ? raw.pending.filter(trace => isValidGuardTrace(trace)).slice(-GUARD_LIMITS.maxPending)
    : []
  return {
    installId: typeof raw.installId === 'string' && /^[0-9a-f]{32}$/.test(raw.installId) ? raw.installId : null,
    shareSessions: raw.shareSessions === true,
    consent: normalizeGuardConsent(raw.consent),
    orgName: typeof raw.orgName === 'string' && raw.orgName ? raw.orgName : null,
    pending,
    namespaceEpoch: Number.isSafeInteger(raw.namespaceEpoch) && raw.namespaceEpoch >= 1 ? raw.namespaceEpoch : null,
    declinedDigest: typeof raw.declinedDigest === 'string' && /^sha256:[0-9a-f]{64}$/.test(raw.declinedDigest)
      ? raw.declinedDigest : null,
  }
}

/** Coerce any stored global (including older shapes) to the current fields. */
export function normalizeGlobalState(raw) {
  const base = defaultGlobalState()
  if (!raw || typeof raw !== 'object') return base
  let enabledTools
  if (Array.isArray(raw.enabledTools)) {
    enabledTools = normalizeEnabledTools(raw.enabledTools)
  } else if (Array.isArray(raw.toolScopes)) {
    const scopes = new Set(raw.toolScopes.filter(scope => typeof scope === 'string'))
    enabledTools = TOOL_GROUPS.filter(group => group.scopes.every(scope => scopes.has(scope))).map(group => group.id)
  } else {
    enabledTools = [...DEFAULT_ENABLED_TOOLS]
  }
  const voice = raw.voice && typeof raw.voice === 'object' ? raw.voice : {}
  const hub = raw.hub && typeof raw.hub === 'object' ? raw.hub : {}
  const guard = normalizeGuardGlobal(raw.guard)
  return {
    version: STATE_VERSION,
    selectedTenantId: typeof raw.selectedTenantId === 'string' && raw.selectedTenantId ? raw.selectedTenantId : null,
    enabledTools,
    toolScopes: scopesForTools(enabledTools),
    voice: {
      enabled: voice.enabled === true,
      // `enabled` is the Radient speech-to-text provider. Voice Lock is a
      // separate, explicit opt-in; an old stored state that only had the
      // former single toggle migrates to STT on and Voice Lock off.
      voiceLockEnabled: voice.enabled === true && voice.voiceLockEnabled === true,
      profileId: typeof voice.profileId === 'string' && voice.profileId ? voice.profileId : null,
      previousSelection: validPreviousSelection(voice.previousSelection),
    },
    hub: { autoPull: hub.autoPull !== false },
    guard,
  }
}

export function isValidLinkRecord(link) {
  if (!link || typeof link !== 'object' || Array.isArray(link)) return false
  if (typeof link.id !== 'string' || !link.id) return false
  if (link.kind !== 'skill') return false
  if (link.visibility !== 'public' && link.visibility !== 'org') return false
  if (!(link.tenantId === null || typeof link.tenantId === 'string')) return false
  if (typeof link.hubId !== 'string' || typeof link.installedName !== 'string' || !isKebabName(link.installedName)) return false
  if (typeof link.slug !== 'string' || typeof link.title !== 'string') return false
  for (const key of ['subscribe', 'autoPush']) if (typeof link[key] !== 'boolean') return false
  if (!(link.autoPushAfter === null || typeof link.autoPushAfter === 'string')) return false
  if (typeof link.revision !== 'string') return false
  if (typeof link.contentRevision !== 'number' || !Number.isFinite(link.contentRevision)) return false
  if (!link.baseline || typeof link.baseline !== 'object' || typeof link.baseline.treeHash !== 'string') return false
  if (!Array.isArray(link.baseline.files)) return false
  for (const file of link.baseline.files) {
    if (!file || typeof file.path !== 'string' || typeof file.sha256 !== 'string') return false
  }
  if (!HUB_LINK_STATES.includes(link.state)) return false
  for (const key of ['lastCheckedAt', 'lastPulledAt']) {
    if (!(link[key] === null || (typeof link[key] === 'number' && Number.isFinite(link[key])))) return false
  }
  if (!(link.lastError === null || typeof link.lastError === 'string')) return false
  return true
}

export class MemoryStore {
  constructor({ global, links } = {}) {
    this.global = normalizeGlobalState(global)
    this.links = new Map()
    for (const link of links ?? []) if (isValidLinkRecord(link)) this.links.set(link.id, link)
  }

  getGlobal() { return this.global }

  async setGlobal(next) { this.global = normalizeGlobalState(next) }

  async updateGlobal(mutator) {
    const next = normalizeGlobalState(mutator(this.global))
    this.global = next
    return next
  }

  listLinks() { return [...this.links.values()] }
  getLink(id) { return this.links.get(id) }
  async putLink(link) {
    if (!isValidLinkRecord(link)) throw new Error('invalid link record')
    this.links.set(link.id, link)
  }

  async deleteLink(id) { this.links.delete(id) }
  async close() {}
}

export class DomainStore {
  constructor(domain) {
    this.domain = domain
    this.table = domain.table('hub_links')
    // DomainGlobal has no atomic update() (only get/set), so concurrent
    // writeGlobal() callers would otherwise both read the same old value and
    // the later set() would win, silently dropping the earlier mutation. This
    // in-process queue serializes our read-modify-write transactions.
    this.chain = Promise.resolve()
  }

  getGlobal() { return this.domain.global.get() }

  enqueue(fn) {
    const run = this.chain.then(fn)
    this.chain = run.then(() => {}, () => {})
    return run
  }

  async updateGlobal(mutator) {
    return this.enqueue(async () => {
      const current = this.domain.global.get()
      const next = normalizeGlobalState(mutator(current))
      await this.domain.global.set(next)
      return next
    })
  }

  listLinks() { return [...this.table.entries()].map(([, value]) => value) }
  getLink(id) { return this.table.get(id) }
  async putLink(link) {
    if (!isValidLinkRecord(link)) throw new Error('invalid link record')
    await this.table.put(link.id, link)
  }

  async deleteLink(id) { await this.table.delete(id) }
  async close() {
    await this.chain
    await this.domain.close()
  }
}

class FileStore {
  constructor(file, state, logger) {
    this.file = file
    this.state = state
    this.logger = logger
    this.chain = Promise.resolve()
  }

  static async open(dshHome, logger) {
    const file = path.join(dshHome, 'data', 'dsh-radient', 'state.json')
    let state = { version: STATE_VERSION, global: defaultGlobalState(), hubLinks: {} }
    try {
      const text = await readFile(file, 'utf8')
      const parsed = JSON.parse(text)
      const links = {}
      const rawLinks = parsed && typeof parsed === 'object' && parsed.hubLinks && typeof parsed.hubLinks === 'object'
        ? parsed.hubLinks : {}
      for (const [key, link] of Object.entries(rawLinks)) {
        if (isValidLinkRecord(link) && link.id === key) links[key] = link
        else logger?.warn?.('dsh-radient: ignoring an invalid stored hub link')
      }
      state = { version: STATE_VERSION, global: normalizeGlobalState(parsed?.global), hubLinks: links }
    } catch (error) {
      if (error?.code !== 'ENOENT') logger?.warn?.('dsh-radient: ignoring an unreadable state file')
    }
    return new FileStore(file, state, logger)
  }

  getGlobal() { return this.state.global }
  listLinks() { return Object.values(this.state.hubLinks) }
  getLink(id) { return this.state.hubLinks[id] }

  enqueue(fn) {
    const run = this.chain.then(fn)
    this.chain = run.then(() => {}, () => {})
    return run
  }

  async persist(nextState) {
    const dir = path.dirname(this.file)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`
    const handle = await open(tmp, 'w', 0o600)
    try {
      await handle.writeFile(JSON.stringify(nextState, null, 2))
      await handle.sync()
    } finally {
      await handle.close()
    }
    await chmod(tmp, 0o600)
    await rename(tmp, this.file)
    this.state = nextState
  }

  async updateGlobal(mutator) {
    return this.enqueue(async () => {
      const next = normalizeGlobalState(mutator(this.state.global))
      await this.persist({
        version: STATE_VERSION,
        global: next,
        hubLinks: { ...this.state.hubLinks },
      })
      return next
    })
  }

  async putLink(link) {
    if (!isValidLinkRecord(link)) throw new Error('invalid link record')
    return this.enqueue(async () => {
      await this.persist({
        version: STATE_VERSION,
        global: this.state.global,
        hubLinks: { ...this.state.hubLinks, [link.id]: link },
      })
    })
  }

  async deleteLink(id) {
    if (!(id in this.state.hubLinks)) return
    return this.enqueue(async () => {
      const links = { ...this.state.hubLinks }
      delete links[id]
      await this.persist({ version: STATE_VERSION, global: this.state.global, hubLinks: links })
    })
  }

  async close() { await this.chain }
}

export function buildDomainSpec(defineDomain, domainTable, z) {
  const previousSelection = z.object({
    mode: z.enum(['auto', 'explicit']),
    providerId: z.string(),
    language: z.string(),
  }).nullable()

  const linkSchema = z.object({
    id: z.string(),
    kind: z.literal('skill'),
    visibility: z.enum(['public', 'org']),
    tenantId: z.string().nullable(),
    hubId: z.string(),
    slug: z.string(),
    installedName: z.string(),
    title: z.string(),
    subscribe: z.boolean(),
    autoPush: z.boolean(),
    autoPushAfter: z.string().nullable(),
    revision: z.string(),
    contentRevision: z.number(),
    baseline: z.object({
      files: z.array(z.object({ path: z.string(), sha256: z.string() })),
      treeHash: z.string(),
    }),
    state: z.enum(HUB_LINK_STATES),
    lastCheckedAt: z.number().nullable(),
    lastPulledAt: z.number().nullable(),
    lastError: z.string().nullable(),
  })

  const defaults = defaultGlobalState()
  const guardConsent = z.object({
    tenantId: z.string(),
    collectionRev: z.number().int().min(1),
    revocationGen: z.number().int().min(0),
    namespaceEpoch: z.number().int().min(1).nullable(),
    scopes: z.array(z.string()),
  }).nullable()
  return defineDomain({
    name: 'radient_dsh',
    version: 1,
    global: {
      schema: z.object({
        version: z.literal(1),
        selectedTenantId: z.string().nullable().default(null),
        enabledTools: z.array(z.enum(TOOL_IDS)).default(defaults.enabledTools),
        toolScopes: z.array(z.string()).default(defaults.toolScopes),
        voice: z.object({
          enabled: z.boolean().default(false),
          voiceLockEnabled: z.boolean().default(false),
          profileId: z.string().nullable().default(null),
          previousSelection: previousSelection.default(null),
        }).default(defaults.voice),
        hub: z.object({ autoPull: z.boolean().default(true) }).default(defaults.hub),
        guard: z.object({
          installId: z.string().regex(/^[0-9a-f]{32}$/).nullable().default(null),
          shareSessions: z.boolean().default(false),
          consent: guardConsent.default(null),
          orgName: z.string().nullable().default(null),
          pending: z.array(z.unknown()).default([]),
          namespaceEpoch: z.number().int().min(1).nullable().default(null),
          declinedDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/).nullable().default(null),
        }).default(defaults.guard),
      }),
      initial: defaults,
    },
    tables: { hub_links: domainTable(linkSchema) },
  })
}

/**
 * Open the preferred store. Returns one of DomainStore / FileStore / MemoryStore.
 * @param {{storageDomain?: any, dshHome: string, logger?: any}} options
 */
export async function openStore({ storageDomain, dshHome, logger }) {
  if (storageDomain && typeof storageDomain.open === 'function') {
    try {
      const [storageModule, zodModule] = await Promise.all([
        import('@deepseek-ai/dsh-storage-domain'),
        import('zod'),
      ])
      const z = zodModule.z ?? zodModule.default?.z ?? zodModule.default
      const defineDomain = storageModule.defineDomain
      const domainTable = storageModule.domainTable
      if (typeof defineDomain !== 'function' || typeof domainTable !== 'function' || !z) {
        throw new Error('storage domain modules have an unexpected shape')
      }
      const spec = buildDomainSpec(defineDomain, domainTable, z)
      const domain = await storageDomain.open(spec)
      try {
        return new DomainStore(domain)
      } catch (error) {
        await domain.close().catch(() => {})
        throw error
      }
    } catch (error) {
      logger?.warn?.('dsh-radient: storage domain unavailable; using the local state file')
    }
  }
  try {
    return await FileStore.open(dshHome, logger)
  } catch {
    logger?.warn?.('dsh-radient: local state file unavailable; preferences are in memory only')
    return new MemoryStore()
  }
}

export { FileStore }

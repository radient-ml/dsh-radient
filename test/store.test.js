import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DomainStore, buildDomainSpec, defaultGlobalState,
} from '../src/store.js'
import { scopesForTools } from '../src/constants.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

class FakeTable {
  constructor() { this.map = new Map() }

  get(key) { return this.map.get(key) }
  entries() { return this.map.entries() }
  keys() { return this.map.keys() }
  get size() { return this.map.size }

  async put(key, value) { await delay(2); this.map.set(key, value) }
  async delete(key) { await delay(2); return this.map.delete(key) }
  async deleteMany(keys) {
    await delay(2)
    let count = 0
    for (const key of keys) if (this.map.delete(key)) count += 1
    return count
  }

  async update(key, fn) {
    await delay(2)
    const next = fn(this.map.get(key))
    this.map.set(key, next)
    return next
  }
}

/** A fake storage domain with an async global.set() that exposes lost-update races. */
class FakeDomain {
  constructor(initial) {
    this.value = structuredClone(initial)
    this.setCalls = []
    this.closed = 0
    this.tables = new Map()
    this.global = {
      get: () => this.value,
      set: async (next) => {
        await delay(5)
        this.value = next
        this.setCalls.push(next)
      },
    }
  }

  table(name) {
    if (name !== 'hub_links') throw new Error(`unexpected table ${name}`)
    if (!this.tables.has(name)) this.tables.set(name, new FakeTable())
    return this.tables.get(name)
  }

  async close() {
    await delay(1)
    this.closed += 1
  }
}

function linkRecord(overrides = {}) {
  return {
    id: 'link-1', kind: 'skill', visibility: 'public', tenantId: null, hubId: 'hub-1', slug: 'skill',
    installedName: 'skill', title: 'Skill', subscribe: true, autoPush: false, autoPushAfter: null,
    revision: 'rev-1', contentRevision: 1,
    baseline: { files: [{ path: 'SKILL.md', sha256: 'a'.repeat(64) }], treeHash: 'b'.repeat(64) },
    state: 'in-sync', lastCheckedAt: null, lastPulledAt: null, lastError: null,
    ...overrides,
  }
}

test('DomainStore.updateGlobal serializes overlapping async read-modify-write updates', async () => {
  const fake = new FakeDomain(defaultGlobalState())
  const store = new DomainStore(fake)
  const first = store.updateGlobal(global => ({ ...global, selectedTenantId: 'ten_1' }))
  const second = store.updateGlobal(global => ({ ...global, hub: { ...global.hub, autoPull: false } }))
  const third = store.updateGlobal(global => ({
    ...global,
    enabledTools: ['pass'],
    toolScopes: scopesForTools(['pass']),
  }))
  await Promise.all([first, second, third])
  const final = store.getGlobal()
  assert.equal(final.selectedTenantId, 'ten_1')
  assert.equal(final.hub.autoPull, false)
  assert.deepEqual(final.enabledTools, ['pass'])
  assert.deepEqual(final.toolScopes, ['mcp:read', 'pass:read'])
  assert.equal(fake.setCalls.length, 3)
})

test('DomainStore.updateGlobal recovers after a rejected mutator', async () => {
  const fake = new FakeDomain(defaultGlobalState())
  const store = new DomainStore(fake)
  await assert.rejects(store.updateGlobal(() => { throw new Error('boom') }), /boom/)
  const next = await store.updateGlobal(global => ({ ...global, selectedTenantId: 'ten_2' }))
  assert.equal(next.selectedTenantId, 'ten_2')
  assert.equal(store.getGlobal().selectedTenantId, 'ten_2')
})

test('DomainStore round-trips global and hub link records and waits for pending work on close', async () => {
  const fake = new FakeDomain(defaultGlobalState())
  const store = new DomainStore(fake)
  const link = linkRecord()
  await store.putLink(link)
  assert.deepEqual(store.getLink(link.id), link)
  assert.deepEqual(store.listLinks(), [link])
  await assert.rejects(store.putLink({ ...link, id: '' }), /invalid link record/)

  const pending = store.updateGlobal(global => ({ ...global, selectedTenantId: 'ten_after_write' }))
  const closing = store.close()
  await Promise.all([pending, closing])
  assert.equal(store.getGlobal().selectedTenantId, 'ten_after_write')
  assert.equal(fake.closed, 1)

  const reopened = new DomainStore(fake)
  await reopened.deleteLink(link.id)
  assert.equal(reopened.getLink(link.id), undefined)
  assert.deepEqual(reopened.listLinks(), [])
  assert.equal(await reopened.deleteLink('missing'), undefined)
})

test('declared storage-domain schema validates our default global and a link when deps resolve', async (t) => {
  let storageDomain
  let zodModule
  try {
    storageDomain = await import('@deepseek-ai/dsh-storage-domain')
    zodModule = await import('zod')
  } catch {
    t.skip('runtime deps not installed in this checkout; file fallback covers runtime')
    return
  }
  const z = zodModule.z ?? zodModule.default?.z ?? zodModule.default
  const spec = buildDomainSpec(storageDomain.defineDomain, storageDomain.domainTable, z)
  assert.equal(spec.name, 'radient_dsh')
  assert.deepEqual(Object.keys(spec.tables), ['hub_links'])
  assert.equal(spec.global.schema.safeParse(defaultGlobalState()).success, true)
  assert.equal(spec.tables.hub_links.valueSchema.safeParse(linkRecord()).success, true)
  const bad = spec.tables.hub_links.valueSchema.safeParse(linkRecord({ state: 'dead-state' }))
  assert.equal(bad.success, false)
})

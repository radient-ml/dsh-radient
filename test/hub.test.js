import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  createHubSkillProvider, deriveInstalledName, hubPathProblem, mapHubDetail, mapHubRow,
  parseInstalledSkill, parseSkillMarkdown, sha256Hex, treeHashFromBaseline, validateSkillFiles,
} from '../src/hub.js'
import { API_ORIGIN } from '../src/constants.js'
import { apiSuccess, call, createHost, jsonResponse } from './helpers.js'

const skillMd = (name = 'test-skill', body = 'Use this skill.') => [
  '---',
  `name: ${name}`,
  'description: A test skill from the Hub.',
  'whenToUse: when testing',
  'user-invocable: true',
  '---',
  '',
  body,
].join('\n')

test('Hub path validation refuses traversal, absolute, drive, NUL and control characters', () => {
  for (const bad of [
    '', '../SKILL.md', 'a/../../b', '/abs/SKILL.md', 'C:\\skill.md', 'C:/skill.md', 'a/./b',
    'a//b', 'a/NUL', 'a/\u0000b', 'dir/', ' lead', 'trail ', 'con.txt', 'aux', 'a'.repeat(400),
    'a./b', 'a.../b', 'references/guide.md.',
  ]) {
    assert.ok(hubPathProblem(bad), JSON.stringify(bad))
  }
  for (const good of ['SKILL.md', 'references/guide.md', 'scripts/run_me.py', 'assets/logo.png', 'a/b/c.txt']) {
    assert.equal(hubPathProblem(good), null, good)
  }
})

test('skill file validation enforces caps, requires SKILL.md and produces a deterministic baseline', () => {
  const valid = validateSkillFiles([
    { path: 'SKILL.md', content: skillMd() },
    { path: 'references/guide.md', content: 'Guide' },
  ])
  assert.equal(valid.files.length, 2)
  assert.deepEqual(valid.baseline.files.map(file => file.path), ['SKILL.md', 'references/guide.md'])
  assert.equal(valid.baseline.treeHash.length, 64)
  assert.equal(valid.baseline.treeHash, treeHashFromBaseline(valid.baseline.files))
  assert.equal(valid.baseline.treeHash, treeHashFromBaseline([...valid.baseline.files].reverse()))

  assert.throws(() => validateSkillFiles([{ path: 'README.md', content: 'x' }]), error => error.code === 'invalid_hub_item')
  assert.throws(() => validateSkillFiles([
    { path: 'SKILL.md', content: 'x' }, { path: 'SKILL.md', content: 'y' },
  ]), error => error.code === 'invalid_hub_item')
  assert.throws(() => validateSkillFiles([
    { path: 'SKILL.md', content: 'x' }, { path: 'references/a', content: 'a' }, { path: 'references/A', content: 'b' },
  ]), error => error.code === 'invalid_hub_item')
  assert.throws(() => validateSkillFiles([
    { path: 'SKILL.md', content: 'x' }, { path: '../escape', content: 'x' },
  ]), error => error.code === 'invalid_hub_path')
  assert.throws(() => validateSkillFiles([{ path: 'SKILL.md', content: 'x'.repeat(1024 * 1024 + 1) }]),
    error => error.code === 'hub_item_too_large')
  const big = [{ path: 'SKILL.md', content: 'x' }]
  for (let i = 0; i < 6; i += 1) big.push({ path: `references/big${i}.md`, content: 'x'.repeat(1024 * 1024) })
  assert.throws(() => validateSkillFiles(big), error => error.code === 'hub_item_too_large')
  const many = [{ path: 'SKILL.md', content: 'x' }]
  for (let i = 0; i < 200; i += 1) many.push({ path: `references/f${i}.md`, content: 'x' })
  assert.throws(() => validateSkillFiles(many), error => error.code === 'hub_item_too_large')
})

test('installed names and frontmatter parsing follow DSH skill rules', () => {
  assert.equal(deriveInstalledName('My Skill!', 'id'), 'my-skill')
  assert.equal(deriveInstalledName('  ', 'abc-123'), 'radient-hub-abc-123')
  assert.match(deriveInstalledName('日本語', 'ABC_def'), /^radient-hub-abc-def$/)

  const parsed = parseSkillMarkdown(skillMd())
  assert.equal(parsed.data.name, 'test-skill')
  assert.match(parsed.body, /Use this skill\./)

  const block = ['---', 'name: block-skill', 'description: >', '  first line', '  second line', 'disable-model-invocation: true', '---', 'Body'].join('\n')
  const blockParsed = parseSkillMarkdown(block)
  assert.equal(blockParsed.data.description, 'first line second line')

  const good = parseInstalledSkill(skillMd(), 'fallback-name')
  assert.equal(good.name, 'test-skill')
  assert.deepEqual(good.invocation, { modelInvocable: true, userInvocable: true })
  assert.equal(parseInstalledSkill('---\nname: Bad Name\ndescription: x\n---\nbody', 'fallback-name').name, 'fallback-name')
  assert.equal(parseInstalledSkill('---\nname: bad--name\ndescription: x\n---\nbody', 'fallback-name').name, 'fallback-name')
  assert.equal(parseInstalledSkill('---\ndescription: no name\n---\nbody', 'my-fallback').name, 'my-fallback')
  assert.equal(parseInstalledSkill('---\nname: ok\ndescription: x\nuser-invocable: maybe\n---\nbody', 'x'), null)
  const noModel = parseInstalledSkill('---\nname: ok\ndescription: x\ndisable-model-invocation: true\n---\nbody', 'ok')
  assert.deepEqual(noModel.invocation, { modelInvocable: false, userInvocable: true })
  assert.equal(parseInstalledSkill('no frontmatter here', 'my-fallback').description.length > 0, true)
})

test('Hub row/detail projection trims remote fields and drops emails', () => {
  const row = mapHubRow('skill', {
    id: 'sk1', name: 'Skill', description: 'Desc', revision: 'rev1', version: '1', updated_at: '2026-01-01T00:00:00Z',
    visibility: 'public', tenant_id: 'ten_x', account_metadata: { email: 'secret@example.com', name: 'Ada' }, bundle: { hash: 'h' },
  }, { visibility: 'public', installed: true })
  assert.equal(row.tenantId, null)
  assert.equal(row.installed, true)
  assert.equal(row.bundle, true)
  assert.equal(row.visibility, 'public')
  assert.equal(row.revision, 'rev1')
  assert.equal(JSON.stringify(row).includes('secret@example.com'), false)

  const detail = mapHubDetail('skill', {
    id: 'sk1', name: 'Skill', description: 'Desc', revision: 'rev1', updated_at: '2026-01-01T00:00:00Z',
    account_metadata: { email: 'secret@example.com', name: 'Ada' }, tenant_id: 'ten_x', visibility: 'org', extra: 'drop me',
    files: [{ path: 'SKILL.md', content: 'body' }, { path: 3 }],
  }, { visibility: 'org', tenantId: 'ten_x' })
  assert.equal(detail.tenantId, 'ten_x')
  assert.deepEqual(detail.files, [{ path: 'SKILL.md', content: 'body' }])
  assert.deepEqual(detail.authors, [{ name: 'Ada' }])
  assert.equal(JSON.stringify(detail).includes('secret@example.com'), false)
  assert.equal('extra' in detail, false)
})

function remoteDetail(overrides = {}) {
  return {
    id: 'sk1', name: 'Test Skill', description: 'A test skill', visibility: 'public',
    revision: 'rev1', content_revision: 1, updated_at: '2026-01-01T00:00:00Z',
    files: [{ path: 'SKILL.md', content: skillMd() }, { path: 'references/guide.md', content: 'Guide v1' }],
    ...overrides,
  }
}

async function installFixture(host, { subscribe = false } = {}) {
  return call(host, 'hub/install', { body: { kind: 'skill', id: 'sk1', visibility: 'public', subscribe } })
}

test('Hub install writes validated files, records a baseline link, and the provider exposes the skill', async () => {
  const created = await createHost({
    fetchImpl: async (url) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [] })
      if (url === `${API_ORIGIN}/v1/skills/sk1`) return apiSuccess(remoteDetail())
      throw new Error(`unexpected ${url}`)
    },
  })
  try {
    const { host } = created
    const installed = await installFixture(host)
    assert.equal(installed.status, 200)
    const link = installed.body.value.link
    assert.equal(link.state, 'in-sync')
    assert.equal(link.installedName, 'test-skill')
    assert.equal(link.hubId, 'sk1')
    assert.equal(link.subscribe, false)
    assert.equal(link.autoPush, false)

    const dir = path.join(host.hubSkillsRoot, 'test-skill')
    assert.equal(await readFile(path.join(dir, 'SKILL.md'), 'utf8'), skillMd())
    const state = await host.buildState()
    assert.equal(state.hub.linkCount, 1)
    assert.equal(state.hub.links[0].installedName, 'test-skill')

    const provider = createHubSkillProvider(host)
    assert.equal(provider.name, 'radient-hub')
    const candidates = await provider.list()
    assert.equal(candidates.length, 1)
    assert.equal(candidates[0].name, 'test-skill')
    assert.equal(candidates[0].rank, 700)
    assert.equal(candidates[0].provider, 'radient-hub')
    assert.equal(candidates[0].source, 'custom')
    assert.equal(candidates[0].locator.linkId, link.id)
    const definition = await provider.get(candidates[0])
    assert.equal(definition.name, 'test-skill')
    assert.match(definition.content, /Use this skill\./)
    assert.equal(definition.resourceBase.kind, 'directory')
  } finally {
    await created.cleanup()
  }
})

test('Hub install rejects non-skills and bundles; uninstall removes only the managed directory', async () => {
  const created = await createHost({
    fetchImpl: async (url) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [] })
      if (url === `${API_ORIGIN}/v1/skills/sk1`) return apiSuccess(remoteDetail())
      if (url === `${API_ORIGIN}/v1/skills/sk2`) return apiSuccess(remoteDetail({ id: 'sk2', name: 'Bundle', bundle: { hash: 'x' } }))
      throw new Error(url)
    },
  })
  try {
    const { host } = created
    let res = await call(host, 'hub/install', { body: { kind: 'agent', id: 'sk1', visibility: 'public' } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'kind_unsupported')
    res = await call(host, 'hub/install', { body: { kind: 'skill', id: 'sk2', visibility: 'public' } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'bundle_unsupported')

    const installed = await installFixture(host)
    assert.equal(installed.status, 200)
    const link = installed.body.value.link
    const other = path.join(host.hubSkillsRoot, 'someone-else')
    await mkdir(other, { recursive: true })
    await writeFile(path.join(other, 'SKILL.md'), 'keep me')
    res = await call(host, 'hub/uninstall', { body: { linkId: link.id } })
    assert.equal(res.status, 200)
    assert.equal(await readFile(path.join(other, 'SKILL.md'), 'utf8'), 'keep me')
    assert.equal((await host.buildState()).hub.linkCount, 0)
    await assert.rejects(readFile(path.join(host.hubSkillsRoot, 'test-skill', 'SKILL.md')), error => error.code === 'ENOENT')
  } finally {
    await created.cleanup()
  }
})

test('Hub sync updates a clean manual copy, respects subscription for automatic sync, and never overwrites local edits', async () => {
  let remote = remoteDetail()
  let detailCalls = 0
  const created = await createHost({
    fetchImpl: async (url) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [] })
      if (url === `${API_ORIGIN}/v1/skills/sk1`) { detailCalls += 1; return apiSuccess(remote) }
      throw new Error(url)
    },
  })
  try {
    const { host } = created
    const installed = await installFixture(host)
    const link = installed.body.value.link
    const file = path.join(host.hubSkillsRoot, 'test-skill', 'references', 'guide.md')

    // manual check with a changed remote (subscribe=false) updates the installed copy
    remote = remoteDetail({ revision: 'rev2', content_revision: 2, files: [
      { path: 'SKILL.md', content: skillMd() }, { path: 'references/guide.md', content: 'Guide v2' },
    ] })
    let res = await call(host, 'hub/sync', { body: { linkId: link.id } })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.checked, 1)
    assert.equal(res.body.value.updated, 1)
    assert.equal(await readFile(file, 'utf8'), 'Guide v2')
    assert.equal(res.body.value.links[0].state, 'in-sync')
    assert.equal(res.body.value.links[0].revision, 'rev2')

    // local edit + remote change -> local-modified, not overwritten
    await writeFile(file, 'my local edit')
    remote = remoteDetail({ revision: 'rev3', content_revision: 3, files: [
      { path: 'SKILL.md', content: skillMd() }, { path: 'references/guide.md', content: 'Guide v3' },
    ] })
    res = await call(host, 'hub/sync', { body: { linkId: link.id } })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.updated, 0)
    assert.equal(res.body.value.links[0].state, 'local-modified')
    assert.equal(await readFile(file, 'utf8'), 'my local edit')

    // restore baseline, subscribe, then a no-linkId sync pulls the new revision
    await writeFile(file, 'Guide v2')
    res = await call(host, 'hub/link', { body: { linkId: link.id, subscribe: true } })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.link.subscribe, true)
    res = await call(host, 'hub/sync', { body: {} })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.updated, 1)
    assert.equal(await readFile(file, 'utf8'), 'Guide v3')

    // auto_push is not offered in this version
    res = await call(host, 'hub/link', { body: { linkId: link.id, autoPush: true } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'auto_push_unsupported')
  } finally {
    await created.cleanup()
  }
})

test('Hub sync reports conflict when the local copy changes before an update write', async () => {
  let remote = remoteDetail()
  const created = await createHost({
    fetchImpl: async (url) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [] })
      if (url === `${API_ORIGIN}/v1/skills/sk1`) return apiSuccess(remote)
      throw new Error(url)
    },
  })
  try {
    const { host } = created
    const installed = await installFixture(host)
    const link = installed.body.value.link
    const file = path.join(host.hubSkillsRoot, 'test-skill', 'references', 'guide.md')
    remote = remoteDetail({ revision: 'rev2', content_revision: 2, files: [
      { path: 'SKILL.md', content: skillMd() }, { path: 'references/guide.md', content: 'Guide v2' },
    ] })
    const original = host.localTree.bind(host)
    let trees = 0
    host.localTree = async (name) => {
      trees += 1
      if (trees === 2) return { files: [], treeHash: 'simulated-concurrent-change', missing: false, unsafe: false }
      return original(name)
    }
    const res = await call(host, 'hub/sync', { body: { linkId: link.id } })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.updated, 0)
    assert.equal(res.body.value.links[0].state, 'conflict')
    assert.equal(await readFile(file, 'utf8'), 'Guide v1')
  } finally {
    await created.cleanup()
  }
})

test('Hub search filters locally, validates org membership, and marks installed skills', async () => {
  const created = await createHost({
    fetchImpl: async (url) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [] })
      if (url === `${API_ORIGIN}/v1/skills/sk1`) return apiSuccess(remoteDetail())
      if (url.startsWith(`${API_ORIGIN}/v1/skills?`)) {
        return apiSuccess({ records: [remoteDetail(), remoteDetail({ id: 'sk2', name: 'Other', description: 'nothing' })], total_records: 2, page: 1, per_page: 100 })
      }
      if (url === `${API_ORIGIN}/v1/me`) {
        return apiSuccess({
          account: { id: 'acc_1', name: 'Ada', email: 'ada@example.com' },
          memberships: [{ tenant_id: 'ten_home', tenant_name: 'Home', role: 'owner', status: 'active', is_home: true }],
        })
      }
      if (url === `${API_ORIGIN}/v1/tenants/ten_home/skills?page=1&per_page=100`) {
        return apiSuccess({ records: [], total_records: 0, page: 1, per_page: 100 })
      }
      throw new Error(url)
    },
  })
  try {
    const { host } = created
    await installFixture(host)
    let res = await call(host, 'hub/search', { body: { kind: 'skill', visibility: 'public', query: 'test' } })
    assert.equal(res.status, 200)
    assert.equal(res.body.value.items.length, 1)
    assert.equal(res.body.value.items[0].name, 'Test Skill')
    assert.equal(res.body.value.items[0].installed, true)

    res = await call(host, 'hub/search', { body: { kind: 'skill', visibility: 'org', tenantId: 'ten_other' } })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'not_a_member')

    res = await call(host, 'hub/search', { body: { kind: 'skill', visibility: 'org', tenantId: 'ten_home' } })
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.value.items, [])
  } finally {
    await created.cleanup()
  }
})

test('localTree marks a symlink inside an installed skill as unsafe without hashing the target', async () => {
  const created = await createHost({
    fetchImpl: async (url) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [] })
      if (url === `${API_ORIGIN}/v1/skills/sk1`) return apiSuccess(remoteDetail())
      throw new Error(url)
    },
  })
  try {
    const installed = await installFixture(created.host)
    const link = installed.body.value.link
    const outside = path.join(created.dshHome, 'outside-secret.md')
    await writeFile(outside, 'must not be hashed')
    const linkPath = path.join(created.host.hubSkillsRoot, link.installedName, 'references', 'link.md')
    await symlink(outside, linkPath)
    const tree = await created.host.localTree(link.installedName)
    assert.equal(tree.unsafe, true)
    assert.equal(tree.files.some(file => file.path === 'references/link.md'), false)
    assert.ok(tree.files.some(file => file.path === 'SKILL.md'))
  } finally {
    await created.cleanup()
  }
})

test('hub uninstall unlinks a symlinked managed directory without touching its target', async () => {
  const created = await createHost({
    fetchImpl: async (url) => {
      if (url === `${API_ORIGIN}/v1/tools/voice-profiles`) return apiSuccess({ profiles: [] })
      if (url === `${API_ORIGIN}/v1/skills/sk1`) return apiSuccess(remoteDetail())
      throw new Error(url)
    },
  })
  try {
    const installed = await installFixture(created.host)
    const link = installed.body.value.link
    const target = path.join(created.host.hubSkillsRoot, link.installedName)
    const outside = path.join(created.dshHome, 'outside-dir')
    await mkdir(outside)
    await writeFile(path.join(outside, 'keep.txt'), 'keep me')
    await rm(target, { recursive: true, force: true })
    await symlink(outside, target)
    const res = await call(created.host, 'hub/uninstall', { body: { linkId: link.id } })
    assert.equal(res.status, 200)
    assert.equal(await readFile(path.join(outside, 'keep.txt'), 'utf8'), 'keep me')
    assert.equal((await created.host.buildState()).hub.linkCount, 0)
    await assert.rejects(readFile(path.join(target, 'keep.txt')), error => error.code === 'ENOENT')
  } finally {
    await created.cleanup()
  }
})

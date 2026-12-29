import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, mkdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  PolicyConflictError,
  PolicyCorruptError,
  PolicyStore,
  emptyPolicy,
  migrateLegacyDataHome,
  resolveEffective,
  resolveLogicalSession,
  skillKey,
} from '../src/core.js'

test('resolver: global off defaults children off, explicit conversation on only affects that conversation', () => {
  const key = skillKey('git-commit')
  const global = { version: 1, revision: 1, entries: { [key]: false } }
  const workspace = emptyPolicy()
  const conversation = { version: 1, revision: 1, entries: { [key]: true } }
  assert.deepEqual(resolveEffective(key, { global, workspace, conversation }), {
    value: true,
    source: 'conversation',
    layers: { global: false, workspace: null, conversation: true },
  })
  assert.equal(resolveEffective(key, { global, workspace }).value, false)
  assert.equal(resolveEffective(key, { global, workspace }).source, 'global')
  assert.equal(global.entries[key], false)
  assert.deepEqual(workspace.entries, {})
})

test('resolver: nearest explicit value wins without changing upper scopes', () => {
  const key = skillKey('review')
  const global = { version: 1, revision: 3, entries: { [key]: true } }
  const workspace = { version: 1, revision: 1, entries: { [key]: false } }
  const conversation = { version: 1, revision: 1, entries: { [key]: true } }
  assert.deepEqual(resolveEffective(key, { global, workspace, conversation }).layers, {
    global: true,
    workspace: false,
    conversation: true,
  })
  assert.deepEqual(resolveEffective(key, { global, workspace }).layers, {
    global: true,
    workspace: false,
    conversation: null,
  })
  assert.equal(resolveEffective(key, { global, workspace }).value, false)
  assert.equal(resolveEffective(key, { global }).value, true)
  assert.equal(workspace.entries[key], false)
})

test('resolver: missing entries inherit and default to true', () => {
  const key = skillKey('new-skill')
  assert.deepEqual(resolveEffective(key, {}), {
    value: true,
    source: 'global',
    layers: { global: true, workspace: null, conversation: null },
  })
})

test('migration: old capability-center data home moves to capability-manager', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'capability-manager-migration-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const legacy = join(root, 'capability-center', 'default', 'v1')
  await mkdir(join(legacy, 'workspaces'), { recursive: true })
  await writeFile(join(legacy, 'global.json'), '{"version":1,"revision":1,"entries":{}}')
  await writeFile(join(legacy, 'workspaces', 'ws-a.json'), '{"version":1,"revision":1,"entries":{}}')

  const result = migrateLegacyDataHome(root)
  assert.equal(result.migrated, true)
  const destination = join(root, 'capability-manager', 'default', 'v1')
  assert.equal(await readFile(join(destination, 'workspaces', 'ws-a.json'), 'utf8'), '{"version":1,"revision":1,"entries":{}}')
  await assert.rejects(stat(join(root, 'capability-center')))
  assert.equal(migrateLegacyDataHome(root).reason, 'no-legacy')
})

test('migration: existing capability-manager data wins and legacy data is left untouched', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'capability-manager-migration-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const legacy = join(root, 'capability-center', 'default', 'v1')
  const destination = join(root, 'capability-manager', 'default', 'v1')
  await mkdir(legacy, { recursive: true })
  await mkdir(destination, { recursive: true })
  await writeFile(join(legacy, 'legacy.txt'), 'old')
  await writeFile(join(destination, 'current.txt'), 'new')

  assert.equal(migrateLegacyDataHome(root).reason, 'destination-exists')
  assert.equal(await readFile(join(legacy, 'legacy.txt'), 'utf8'), 'old')
  assert.equal(await readFile(join(destination, 'current.txt'), 'utf8'), 'new')
})

async function tempStore(t) {
  const dir = await mkdtemp(join(tmpdir(), 'capability-manager-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return { dir, store: new PolicyStore({ dir: join(dir, 'v1') }) }
}

test('store: compare-and-set persists scoped values independently and restores inheritance', async (t) => {
  const { store } = await tempStore(t)
  const key = skillKey('git-commit')
  const g = await store.set('global', undefined, key, false, 0)
  assert.equal(g.changed, true)
  assert.equal(g.revision, 1)

  const w = await store.set('workspace', 'ws-a', key, true, 0)
  assert.equal(w.revision, 1)
  const c = await store.set('conversation', 's-1', key, true, 0)
  assert.equal(c.revision, 1)

  assert.equal((await store.read('global')).entries[key], false)
  assert.deepEqual((await store.read('workspace', 'ws-a')).entries[key], { mode: 'pin', value: true, origin: 'local' })
  assert.deepEqual((await store.read('conversation', 's-1')).entries[key], { mode: 'pin', value: true, origin: 'local' })

  const cleared = await store.set('conversation', 's-1', key, null, 1)
  assert.equal(cleared.revision, 2)
  assert.equal(Object.hasOwn(cleared.doc.entries, key), false)
  assert.deepEqual((await store.read('workspace', 'ws-a')).entries[key], { mode: 'pin', value: true, origin: 'local' })

  const counts = await store.counts()
  assert.equal(counts.workspace(key), 1)
  assert.equal(counts.conversation(key), 0)
})

test('store: rejects stale revisions without writing', async (t) => {
  const { store } = await tempStore(t)
  const key = skillKey('git-commit')
  await store.set('global', undefined, key, false, 0)
  await assert.rejects(store.set('global', undefined, key, true, 0), (error) => {
    assert.ok(error instanceof PolicyConflictError)
    assert.equal(error.revision, 1)
    return true
  })
  assert.equal((await store.read('global')).entries[key], false)
})

test('store: invalid or corrupt documents are not treated as empty', async (t) => {
  const { dir, store } = await tempStore(t)
  await mkdir(join(dir, 'v1', 'workspaces'), { recursive: true })
  await writeFile(join(dir, 'v1', 'workspaces', 'ws-broken.json'), '{"version":1,"revision":2,"entries":{"skill:x":"off"}}')
  await assert.rejects(store.read('workspace', 'ws-broken'), (error) => error instanceof PolicyCorruptError)
  await writeFile(join(dir, 'v1', 'global.json'), '{not json')
  await assert.rejects(store.read('global'), (error) => error instanceof PolicyCorruptError)
})

test('store: corrupt document can only be reset explicitly and valid documents are protected', async (t) => {
  const { dir, store } = await tempStore(t)
  await store.set('global', undefined, skillKey('a'), false, 0)
  await assert.rejects(store.resetCorrupt('global', undefined), error => error.code === 'policy-valid')
  assert.equal((await store.read('global')).entries['skill:a'], false)
  await writeFile(join(dir, 'v1', 'global.json'), '{"version":1,"revision":4,"entries":{"skill:b":"bad"}}')
  const reset = await store.resetCorrupt('global', undefined)
  assert.equal(reset.revision, 0)
  assert.deepEqual((await store.read('global')).entries, {})
})

test('store: counts isolates damaged unrelated scopes', async (t) => {
  const { dir, store } = await tempStore(t)
  const key = skillKey('a')
  await store.set('workspace', 'good', key, false, 0)
  await mkdir(join(dir, 'v1', 'workspaces'), { recursive: true })
  await writeFile(join(dir, 'v1', 'workspaces', 'broken.json'), '{"version":1,"revision":1,"entries":{"skill:a":"bad"}}')
  const counts = await store.counts()
  assert.equal(counts.workspace(key), 1)
})

test('store: last-good snapshot survives later corruption; writes stay blocked until reset or repair', async (t) => {
  const { dir, store } = await tempStore(t)
  const key = skillKey('a')
  await store.set('global', undefined, key, false, 0)
  await writeFile(join(dir, 'v1', 'global.json'), '{broken')

  // A valid snapshot exists in this process: reads keep enforcing it and mark
  // the scope degraded instead of treating the damage as inherit/empty.
  const cached = await store.read('global')
  assert.equal(cached.entries[key], false)
  assert.equal(store.degraded('global')?.code, 'policy-corrupt')
  await assert.rejects(store.set('global', undefined, key, true, 0), error => error.code === 'policy-degraded')
  assert.equal((await store.read('global')).entries[key], false)

  const reset = await store.resetCorrupt('global', undefined)
  assert.equal(reset.revision, 0)
  assert.equal(store.degraded('global'), undefined)
  assert.deepEqual((await store.read('global')).entries, {})
})

test('store: a repaired valid document clears degradation on the next read', async (t) => {
  const { dir, store } = await tempStore(t)
  await store.set('global', undefined, skillKey('a'), false, 0)
  const file = join(dir, 'v1', 'global.json')
  await writeFile(file, '{broken')
  assert.equal((await store.read('global')).entries['skill:a'], false)
  assert.equal(store.degraded('global')?.code, 'policy-corrupt')

  await writeFile(file, JSON.stringify({ version: 1, revision: 7, entries: {} }))
  const repaired = await store.read('global')
  assert.equal(repaired.revision, 7)
  assert.equal(store.degraded('global'), undefined)
  assert.equal((await store.set('global', undefined, skillKey('b'), false, 7)).revision, 8)
})

test('store: written document is valid JSON with the expected revision', async (t) => {
  const { dir, store } = await tempStore(t)
  await store.set('workspace', 'space with spaces', skillKey('a-skill'), false, 0)
  const file = join(dir, 'v1', 'workspaces', `${encodeURIComponent('space with spaces')}.json`)
  const parsed = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(parsed.version, 2)
  assert.equal(parsed.revision, 1)
  assert.deepEqual(parsed.entries['skill:a-skill'], { mode: 'pin', value: false, origin: 'local' })
})

test('logical conversation follows child origins to the nearest ordinary ancestor', async () => {
  const headers = new Map([
    ['child', { id: 'child', origin: 'subagent', parentSession: 'side' }],
    ['side', { id: 'side', origin: 'side', parentSession: 'root' }],
    ['root', { id: 'root' }],
  ])
  assert.deepEqual(await resolveLogicalSession('child', (id) => headers.get(id)), {
    sessionId: 'root',
    header: headers.get('root'),
    followsParent: true,
    fallbackHeader: headers.get('side'),
  })
  assert.equal((await resolveLogicalSession('unknown', (id) => headers.get(id))).followsParent, false)
})

test('logical conversation keeps isolated child origins read-only and preserves fallback header', async () => {
  const orphan = new Map([['orphan', { id: 'orphan', origin: 'subagent' }]])
  assert.deepEqual(await resolveLogicalSession('orphan', id => orphan.get(id)), {
    sessionId: 'orphan',
    header: orphan.get('orphan'),
    followsParent: true,
    fallbackHeader: orphan.get('orphan'),
    unresolvedParent: true,
  })
  const missing = new Map([['child', { id: 'child', origin: 'side', parentSession: 'absent-parent' }]])
  assert.deepEqual(await resolveLogicalSession('child', id => missing.get(id)), {
    sessionId: 'absent-parent',
    header: undefined,
    followsParent: true,
    fallbackHeader: missing.get('child'),
    unresolvedParent: true,
  })
})

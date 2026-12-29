import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { API, Config, apply } from '../index.js'
import {
  PolicyStore,
  entryModeOf,
  resolveCapability,
  skillKey,
} from '../src/core.js'

const HEADERS = { 'x-dsh-capability-manager': '1' }
const KEY = skillKey('demo-skill')

function fakeResponse() {
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  let status = 0
  let body = ''
  const res = {
    headersSent: false,
    writeHead(nextStatus) { status = nextStatus; this.headersSent = true },
    end(chunk) {
      if (chunk !== undefined) body += String(chunk)
      resolveDone()
    },
  }
  return {
    res,
    done,
    result: () => ({ status, body: body === '' ? undefined : JSON.parse(body) }),
  }
}

test('plugin Config exposes autoSync as a volatile boolean defaulting to true', () => {
  const parsed = Config({})
  assert.equal(typeof parsed.autoSync.get, 'function')
  assert.equal(parsed.autoSync.get(), true)
})

test('v2 resolver separates pin, follow, hold snapshots and missing-snapshot fallback', () => {
  const global = { version: 2, revision: 1, entries: { [KEY]: false } }
  const pinned = { version: 2, revision: 1, entries: { [KEY]: { mode: 'pin', value: true, origin: 'local' } } }
  const heldTrue = { version: 2, revision: 1, entries: { [KEY]: { mode: 'hold', value: true, origin: 'sync' } } }
  const empty = { version: 2, revision: 0, entries: {} }

  const followPin = resolveCapability(KEY, { global, workspace: empty, conversation: pinned }, { autoSync: true })
  assert.equal(followPin.value, true)
  assert.equal(followPin.mode, 'pin')
  assert.equal(followPin.source, 'conversation')

  const held = resolveCapability(KEY, { global, workspace: heldTrue, conversation: empty }, { autoSync: false })
  assert.equal(held.value, true)
  assert.equal(held.mode, 'hold')
  assert.equal(held.states.workspace, 'hold')
  assert.equal(held.states.conversation, 'hold')

  const fallback = resolveCapability(KEY, { global, workspace: empty, conversation: empty }, { autoSync: false })
  assert.equal(fallback.value, false, 'a missing snapshot freezes at the parent value, not an implicit on')

  const pinUnderOff = resolveCapability(KEY, { global: { version: 2, revision: 1, entries: { [KEY]: true } }, workspace: pinned }, { autoSync: false })
  assert.equal(pinUnderOff.value, true)
  assert.equal(pinUnderOff.mode, 'pin')
})

test('v1 policies read as pins unchanged in memory and upgrade only on write', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'capability-manager-v1-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await mkdir(join(dir, 'workspaces'), { recursive: true })
  const file = join(dir, 'workspaces', 'ws.json')
  const original = '{"version":1,"revision":4,"entries":{"skill:demo-skill":false}}\n'
  await writeFile(file, original)
  const store = new PolicyStore({ dir })
  const read = await store.read('workspace', 'ws')
  assert.deepEqual(read.entries[KEY], { mode: 'pin', value: false, origin: 'local' })
  assert.equal(await readFile(file, 'utf8'), original, 'read does not rewrite the old file')
  const changed = await store.setEntry('workspace', 'ws', KEY, { mode: 'hold', value: true, origin: 'sync' }, 4)
  assert.equal(changed.changed, true)
  const persisted = JSON.parse(await readFile(file, 'utf8'))
  assert.equal(persisted.version, 2)
  assert.equal(persisted.revision, 5)
  assert.deepEqual(persisted.entries[KEY], { mode: 'hold', value: true, origin: 'sync' })
})

async function createHarness(t) {
  const root = await mkdtemp(join(tmpdir(), 'capability-manager-sync-'))
  const dshHome = join(root, 'dsh-home')
  const agentsHome = join(root, 'agents-home')
  const project = join(root, 'project')
  const skillDir = join(dshHome, 'skills', 'demo-skill')
  await mkdir(skillDir, { recursive: true })
  await mkdir(join(project, '.git'), { recursive: true })
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: demo skill\n---\n\n# demo\n')
  const previousHome = process.env.DSH_HOME
  const previousAgentsHome = process.env.DSH_AGENTS_HOME
  process.env.DSH_HOME = dshHome
  process.env.DSH_AGENTS_HOME = agentsHome
  t.after(async () => {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    if (previousAgentsHome === undefined) delete process.env.DSH_AGENTS_HOME
    else process.env.DSH_AGENTS_HOME = previousAgentsHome
    await rm(root, { recursive: true, force: true })
  })

  const routes = new Map()
  const effects = []
  const headers = new Map(['s1', 's2', 's3'].map(id => [id, { id, cwd: project }]))
  const environment = { id: 'env-1', resources: [{ kind: 'dir', path: project }] }
  const ws1 = { id: 'ws1', title: 'WS1', defaultEnvironmentId: 'env-1', sessionIds: ['s1', 's2'], getSessionHeaders: () => ['s1', 's2'].map(id => headers.get(id)) }
  const ws2 = { id: 'ws2', title: 'WS2', defaultEnvironmentId: 'env-1', sessionIds: ['s3'], getSessionHeaders: () => [headers.get('s3')] }
  const workspaces = [ws1, ws2]
  const skills = {
    async list() { return [] },
    registerProvider() { return () => {} },
  }
  const services = {
    skills,
    tools: { getAll: () => [] },
    agents: { list: () => [] },
    sessions: {
      get: id => headers.has(id) || id === 's4' ? { id, header: headers.get(id) ?? { id, cwd: project } } : undefined,
      list: () => [...headers.keys(), 's4'].map(id => ({ id })),
    },
    workingDirectory: { get: () => project },
    workspaceRegistry: {
      list: () => workspaces,
      get: id => workspaces.find(workspace => workspace.id === id),
      environments: { get: id => id === 'env-1' ? environment : undefined },
    },
    mcpManager: { list: () => [] },
  }
  const ctx = {
    get: key => services[key],
    logger: { info() {}, warn() {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
    on() { return () => {} },
    emit() {},
    webServer: {
      register(route) {
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
    skills: services.skills,
    tools: services.tools,
    agents: services.agents,
    sessions: services.sessions,
    workspaceRegistry: services.workspaceRegistry,
  }
  const setting = { value: true }
  apply(ctx, { storeDir: join(root, 'policy'), autoSync: { get: () => setting.value } })

  async function call(method, path, query, body) {
    const route = routes.get(path)
    assert.ok(route, `route registered: ${path}`)
    const url = query ? `${path}?${new URLSearchParams(query)}` : path
    const res = fakeResponse()
    const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = {
      method,
      url,
      headers: method === 'POST' ? HEADERS : {},
      async *[Symbol.asyncIterator]() { for (const chunk of raw) yield chunk },
    }
    route.handler(req, res.res)
    await res.done
    return res.result()
  }
  const inv = async (kind, id) => {
    const result = await call('GET', API.inventory, id ? { kind, id } : { kind })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body
  }
  const decide = async (kind, id, value) => {
    const data = await inv(kind, id)
    const result = await call('POST', API.decision, undefined, {
      kind, ...(id ? { id } : {}), capabilityKey: KEY, value, expectedRevision: data.scope.revision,
    })
    assert.equal(result.status, 200, JSON.stringify(result.body))
    return result.body
  }
  const item = async (kind, id) => (await inv(kind, id)).items.find(entry => entry.key === KEY)
  return { ctx, call, inv, decide, item, setting, effects, dshHome, project }
}

test('auto-sync total switch freezes/follows global, workspace and conversation scopes while preserving pins', async (t) => {
  const h = await createHarness(t)
  await h.decide('global', undefined, false)
  await h.decide('workspace', 'ws1', true)
  await h.decide('session', 's1', false)

  let w1 = await h.item('workspace', 'ws1')
  assert.equal(w1.mode, 'pin')
  assert.equal(w1.effective, true)
  let s1 = await h.item('session', 's1')
  let s2 = await h.item('session', 's2')
  let w2 = await h.item('workspace', 'ws2')
  assert.equal(s1.mode, 'pin')
  assert.equal(s2.mode, 'follow')
  assert.equal(s2.effective, true)
  assert.equal(w2.effective, false)
  assert.equal((await h.inv('global')).autoSync, true)

  h.setting.value = false
  const frozen = await h.inv('session', 's2')
  assert.equal(frozen.autoSync, false)
  s2 = frozen.items.find(entry => entry.key === KEY)
  w1 = await h.item('workspace', 'ws1')
  assert.equal(s2.mode, 'hold')
  assert.equal(s2.effective, true)
  assert.equal(w1.mode, 'pin')
  assert.equal(w1.effective, true)
  assert.equal((await h.item('session', 's1')).effective, false)
  assert.equal((await h.item('workspace', 'ws2')).effective, false)

  // A global change while auto-sync is off must not move unmodified lower rows.
  await h.decide('global', undefined, true)
  assert.equal((await h.item('global')).effective, true)
  assert.equal((await h.item('workspace', 'ws2')).effective, false)
  assert.equal((await h.item('workspace', 'ws2')).mode, 'hold')
  assert.equal((await h.item('session', 's3')).effective, false)
  assert.equal((await h.item('session', 's2')).effective, true)
  assert.equal((await h.item('session', 's1')).effective, false)

  h.setting.value = true
  const resumed = await h.inv('global')
  assert.equal(resumed.autoSync, true)
  w1 = await h.item('workspace', 'ws1')
  w2 = await h.item('workspace', 'ws2')
  s1 = await h.item('session', 's1')
  s2 = await h.item('session', 's2')
  assert.equal(w1.mode, 'pin', 'workspace pin survives re-enabling auto-sync')
  assert.equal(w1.effective, true)
  assert.equal(w2.mode, 'follow', 'unmodified workspace resumes following global')
  assert.equal(w2.effective, true)
  assert.equal(s2.mode, 'follow')
  assert.equal(s2.effective, true)
  assert.equal(s1.mode, 'pin', 'conversation pin survives re-enabling auto-sync')
  assert.equal(s1.effective, false)
})

test('normal sync updates only HOLD snapshots while force sync clears target pins without touching other layers', async (t) => {
  const h = await createHarness(t)
  await h.decide('global', undefined, false)
  await h.decide('workspace', 'ws1', true)
  await h.decide('workspace', 'ws2', false)
  await h.decide('session', 's1', false)
  await h.decide('session', 's2', true)
  h.setting.value = false
  await h.inv('global') // freeze: ws1/ws2 pins and s1/s2 pins remain; s3 is a HOLD snapshot of ws2(false)
  await h.decide('global', undefined, true) // global changes only; freezes ws-to-conversation fallbacks first

  let source = (await h.inv('global')).scope.revision
  const normalWs = await h.call('POST', API.sync, undefined, {
    kind: 'global', capabilityKey: KEY, mode: 'sync', targets: ['workspaces'], expectedRevision: source,
  })
  assert.equal(normalWs.status, 200, JSON.stringify(normalWs.body))
  assert.equal(normalWs.body.summary.skippedPin, 2, 'both pinned workspaces are skipped')
  assert.equal((await h.item('workspace', 'ws2')).effective, false)
  assert.equal((await h.item('session', 's3')).effective, false, 'normal workspace sync does not cascade to conversations')

  source = (await h.inv('global')).scope.revision
  const normalConv = await h.call('POST', API.sync, undefined, {
    kind: 'global', capabilityKey: KEY, mode: 'sync', targets: ['conversations'], expectedRevision: source,
  })
  assert.equal(normalConv.status, 200, JSON.stringify(normalConv.body))
  assert.equal(normalConv.body.summary.skippedPin, 2)
  assert.equal((await h.item('session', 's3')).mode, 'hold')
  assert.equal((await h.item('session', 's3')).effective, true)
  assert.equal((await h.item('session', 's1')).mode, 'pin')
  assert.equal((await h.item('session', 's1')).effective, false, 'normal sync leaves conversation pins untouched')
  assert.equal((await h.item('session', 's2')).mode, 'pin')
  assert.equal((await h.item('workspace', 'ws2')).effective, false)

  source = (await h.inv('global')).scope.revision
  const forceWs = await h.call('POST', API.sync, undefined, {
    kind: 'global', capabilityKey: KEY, mode: 'force', targets: ['workspaces'], expectedRevision: source,
  })
  assert.equal(forceWs.status, 200, JSON.stringify(forceWs.body))
  assert.equal(forceWs.body.summary.clearedPin, 2)
  assert.equal((await h.item('workspace', 'ws1')).mode, 'hold')
  assert.equal((await h.item('workspace', 'ws1')).effective, true)
  assert.equal((await h.item('workspace', 'ws2')).mode, 'hold')
  assert.equal((await h.item('workspace', 'ws2')).effective, true)
  assert.equal((await h.item('session', 's1')).mode, 'pin', 'conversation pins are not touched by workspace targets')

  source = (await h.inv('global')).scope.revision
  const forceConv = await h.call('POST', API.sync, undefined, {
    kind: 'global', capabilityKey: KEY, mode: 'force', targets: ['conversations'], expectedRevision: source,
  })
  assert.equal(forceConv.status, 200, JSON.stringify(forceConv.body))
  assert.equal(forceConv.body.summary.clearedPin, 2)
  for (const id of ['s1', 's2', 's3', 's4']) {
    const row = await h.item('session', id)
    assert.equal(row.mode, 'hold', `${id} becomes a HOLD snapshot`)
    assert.equal(row.effective, true, `${id} adopts the forced global value`)
  }
  assert.equal((await h.item('workspace', 'ws1')).mode, 'hold')

  h.setting.value = true
  await h.inv('global')
  for (const id of ['s1', 's2', 's3', 's4']) {
    const row = await h.item('session', id)
    assert.equal(row.mode, 'follow', `${id} resumes following after auto-sync is re-enabled`)
  }
  for (const dispose of h.effects) { try { dispose?.() } catch {} }
})

test('workspace manual sync targets only its own conversations and distinguishes sync from force', async (t) => {
  const h = await createHarness(t)
  h.setting.value = false
  await h.inv('global') // initial HOLD snapshots fall back to the current true value
  await h.decide('workspace', 'ws1', false) // pin ws1 off; freeze s1/s2 at old true first
  await h.decide('session', 's1', true) // local pin in ws1
  assert.equal((await h.item('session', 's2')).mode, 'hold')
  assert.equal((await h.item('session', 's2')).effective, true)
  assert.equal((await h.item('session', 's3')).effective, true)

  const sourceRevision = (await h.inv('workspace', 'ws1')).scope.revision
  const normal = await h.call('POST', API.sync, undefined, {
    kind: 'workspace', id: 'ws1', capabilityKey: KEY, mode: 'sync', targets: ['conversations'], expectedRevision: sourceRevision,
  })
  assert.equal(normal.status, 200, JSON.stringify(normal.body))
  assert.equal(normal.body.summary.skippedPin, 1)
  assert.equal(normal.body.summary.updated, 1)
  assert.equal((await h.item('session', 's1')).mode, 'pin')
  assert.equal((await h.item('session', 's1')).effective, true, 'normal sync preserves the conversation pin')
  assert.equal((await h.item('session', 's2')).mode, 'hold')
  assert.equal((await h.item('session', 's2')).effective, false, 'unpinned conversation takes ws1 current value')
  assert.equal((await h.item('session', 's3')).effective, true, 'conversation in another workspace is untouched')

  const force = await h.call('POST', API.sync, undefined, {
    kind: 'workspace', id: 'ws1', capabilityKey: KEY, mode: 'force', targets: ['conversations'], expectedRevision: sourceRevision,
  })
  assert.equal(force.status, 200, JSON.stringify(force.body))
  assert.equal(force.body.summary.clearedPin, 1)
  assert.equal((await h.item('session', 's1')).mode, 'hold')
  assert.equal((await h.item('session', 's1')).effective, false)
  assert.equal((await h.item('session', 's3')).effective, true)

  const rejected = await h.call('POST', API.sync, undefined, {
    kind: 'workspace', id: 'ws1', capabilityKey: KEY, mode: 'sync', targets: ['workspaces'], expectedRevision: sourceRevision,
  })
  assert.equal(rejected.status, 400)
  assert.equal(rejected.body.error, 'invalid-sync-target')
  for (const dispose of h.effects) { try { dispose?.() } catch {} }
})

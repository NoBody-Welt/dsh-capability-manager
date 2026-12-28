import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { API, apply } from '../index.js'

async function waitFor(predicate, label, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${label}`)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

test('MCP refreshes coalesce, self restriction events do not requeue, and hidden-skills stays lightweight', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'capability-manager-optimizations-'))
  const dshHome = join(root, 'dsh-home')
  const agentsHome = join(root, 'agents-home')
  const project = join(root, 'project')
  const skillDir = join(dshHome, 'skills', 'demo-skill')
  await mkdir(skillDir, { recursive: true })
  await mkdir(join(project, '.git'), { recursive: true })
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: demo skill\n---\n\n# demo-skill\n\nBody.\n')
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
  const listeners = new Map()
  const effects = []
  const emit = (event, payload) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload)
  }
  const stats = { watch: 0, restrictApply: 0, pluginChangeEmits: 0, skillInvalidations: 0 }
  const header = { id: 'session-1', cwd: project }
  const environment = { id: 'env-workspace-1', resources: [{ kind: 'dir', path: project }] }
  const workspace = {
    id: 'workspace-1',
    title: 'Demo workspace',
    defaultEnvironmentId: 'env-workspace-1',
    sessionIds: ['session-1'],
    getSessionHeaders: () => [header],
  }
  const tools = [
    { name: 'mcp__demo__hello' },
    { name: 'mcp__demo__world' },
    { name: 'read_file' },
  ]
  const activeDenies = new Set()
  const agentState = { provider: undefined, control: undefined, guards: [] }
  const scopedSkills = {
    async list() { return [] },
    registerProvider(factory) {
      const control = { invalidate() { stats.skillInvalidations += 1 } }
      agentState.control = control
      agentState.provider = factory(control)
      return () => { agentState.provider = undefined }
    },
  }
  const agentTools = {
    getAll: () => tools.filter(tool => !activeDenies.has(tool.name)),
    guard(fn) { agentState.guards.push(fn); return () => {} },
    restrict(filter) {
      stats.restrictApply += 1
      const names = filter.deny ?? []
      for (const name of names) activeDenies.add(name)
      emit('tools/change')
      return () => {
        for (const name of names) activeDenies.delete(name)
        emit('tools/change')
      }
    },
  }
  const agent = {
    id: 'session-1',
    ctx: { get: key => key === 'skills' ? scopedSkills : key === 'tools' ? agentTools : undefined },
    session: { id: 'session-1', header },
  }
  const services = {
    skills: { async list() { return [] } },
    tools: { getAll: () => tools },
    agents: { list: () => [agent] },
    sessions: { get: id => id === 'session-1' ? { id, header } : undefined },
    workspaceRegistry: {
      list: () => [workspace],
      get: id => id === 'workspace-1' ? workspace : undefined,
      environments: { get: id => id === 'env-workspace-1' ? environment : undefined },
    },
    connectors: {
      async *watchServers() {
        stats.watch += 1
        yield { available: true, revision: '1', servers: [{ id: 'row-demo', name: 'demo', state: 'on' }] }
      },
    },
    mcpManager: { list: () => [{ name: 'demo', configured: true, status: { state: 'connected', toolCount: 2 } }] },
  }
  const ctx = {
    get: key => services[key],
    logger: { info() {}, warn() {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return typeof dispose === 'function' ? dispose : () => {}
    },
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn])
      return () => listeners.set(event, (listeners.get(event) ?? []).filter(listener => listener !== fn))
    },
    emit(event, payload) {
      if (event === 'plugin-manager/changed') stats.pluginChangeEmits += 1
      emit(event, payload)
    },
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    skills: services.skills,
    tools: services.tools,
    agents: services.agents,
    sessions: services.sessions,
    workspaceRegistry: services.workspaceRegistry,
  }
  apply(ctx, { storeDir: join(root, 'policy') })
  await waitFor(() => agentState.provider !== undefined, 'skill provider')
  await waitFor(() => agentState.guards.length === 1, 'MCP guard')
  await sleep(120)

  async function call(method, path, query, body) {
    const url = query ? `${path}?${new URLSearchParams(query)}` : path
    const route = routes.get(path)
    assert.ok(route, `route registered: ${path}`)
    let done
    const finished = new Promise(resolve => { done = resolve })
    let status = 0
    let bodyText = ''
    const res = {
      headersSent: false,
      writeHead(next) { status = next; this.headersSent = true },
      end(chunk) { if (chunk !== undefined) bodyText += String(chunk); done() },
    }
    const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = {
      method,
      url,
      headers: method === 'POST' ? { 'x-dsh-capability-manager': '1' } : {},
      async *[Symbol.asyncIterator]() { for (const chunk of raw) yield chunk },
    }
    route.handler(req, res)
    await finished
    return { status, body: bodyText === '' ? undefined : JSON.parse(bodyText) }
  }

  // A burst of 20 tools/change events becomes one coalesced refresh pass.
  let since = stats.watch
  for (let index = 0; index < 20; index += 1) emit('tools/change')
  await sleep(150)
  assert.equal(stats.watch - since, 1, '20 tools/change events must coalesce into one refresh')

  // One MCP hide: inventory validation builds the catalog once and the
  // coalesced refresh builds it once. The restriction's own tools/change must
  // not schedule another pass.
  const globalInventory = await call('GET', API.inventory, { kind: 'global' })
  assert.equal(globalInventory.status, 200)
  const mcpItem = globalInventory.body.items.find(item => item.kind === 'mcp')
  assert.ok(mcpItem)
  since = stats.watch
  const restrictBefore = stats.restrictApply
  const mcpOff = await call('POST', API.decision, undefined, {
    kind: 'global',
    capabilityKey: mcpItem.key,
    value: false,
    expectedRevision: globalInventory.body.scope.revision,
  })
  assert.equal(mcpOff.status, 200)
  assert.equal(stats.restrictApply - restrictBefore, 1, 'one MCP hide applies one restriction')
  assert.equal(stats.watch - since, 2, 'MCP hide: one validation catalog + one refresh catalog')
  await sleep(120)
  assert.equal(stats.watch - since, 2, 'restriction tools/change must not requeue a refresh')
  assert.deepEqual([...activeDenies].sort(), ['mcp__demo__hello', 'mcp__demo__world'])

  // A Skill-only decision must not touch the MCP catalog (no watchServers) and
  // hiding must not broadcast the global plugin-manager event.
  const beforeSkillInventory = await call('GET', API.inventory, { kind: 'global' })
  const skillItem = beforeSkillInventory.body.items.find(item => item.kind === 'skill' && item.name === 'demo-skill')
  assert.ok(skillItem)
  since = stats.watch
  const pluginEmitsBefore = stats.pluginChangeEmits
  const skillOff = await call('POST', API.decision, undefined, {
    kind: 'global',
    capabilityKey: skillItem.key,
    value: false,
    expectedRevision: beforeSkillInventory.body.scope.revision,
  })
  assert.equal(skillOff.status, 200)
  assert.equal(stats.watch - since, 0, 'a Skill-only decision must not build the MCP catalog')
  assert.equal(stats.pluginChangeEmits - pluginEmitsBefore, 0, 'hiding a Skill does not need the global plugin-manager broadcast')
  await sleep(80)
  assert.equal(stats.watch - since, 0)

  // Lightweight `hidden-skills`: no MCP watch and no full inventory needed.
  const hiddenInventory = await call('GET', API.inventory, { kind: 'global' })
  since = stats.watch
  const hidden = await call('GET', API.hiddenSkills, { kind: 'session', id: 'session-1' })
  assert.equal(hidden.status, 200)
  assert.ok(hidden.body.names.includes('demo-skill'))
  assert.equal(stats.watch - since, 0, 'hidden-skills must not read the MCP catalog')

  // Restoring a Skill may bring it back to an already-open '/' menu, so the
  // broadcast is still emitted — but our own Host listener must not queue an
  // MCP refresh for it.
  since = stats.watch
  const emitsBeforeRestore = stats.pluginChangeEmits
  const skillOn = await call('POST', API.decision, undefined, {
    kind: 'global',
    capabilityKey: skillItem.key,
    value: true,
    expectedRevision: hiddenInventory.body.scope.revision,
  })
  assert.equal(skillOn.status, 200)
  assert.equal(stats.pluginChangeEmits - emitsBeforeRestore, 1)
  await sleep(80)
  assert.equal(stats.watch - since, 0, 'the plugin-manager broadcast caused by this plugin must not requeue MCP refresh')
  const visibleAgain = await call('GET', API.hiddenSkills, { kind: 'session', id: 'session-1' })
  assert.equal(visibleAgain.status, 200)
  assert.equal(visibleAgain.body.names.includes('demo-skill'), false)

  for (const dispose of effects) {
    try { dispose?.() } catch {}
  }
})

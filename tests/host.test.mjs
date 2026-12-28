import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { API, apply, name } from '../index.js'

const HEADERS = { 'x-dsh-capability-manager': '1' }

function fakeResponse() {
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  let status = 0
  let headers = {}
  let body = ''
  const res = {
    headersSent: false,
    writeHead(nextStatus, nextHeaders) {
      status = nextStatus
      headers = nextHeaders
      this.headersSent = true
    },
    end(chunk) {
      if (chunk !== undefined) body += String(chunk)
      resolveDone()
    },
  }
  return {
    res,
    done,
    result() {
      return { status, headers, body: body === '' ? undefined : JSON.parse(body) }
    },
  }
}

async function waitFor(predicate, label, timeoutMs = 2500) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.fail(`timed out waiting for ${label}`)
}

test('host integration: three scopes, skill shadow provider, MCP direct-tool gate', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'capability-manager-host-'))
  const dshHome = join(root, 'dsh-home')
  const agentsHome = join(root, 'agents-home')
  const project = join(root, 'project')
  const skillsDir = join(dshHome, 'skills', 'demo-skill')
  await mkdir(skillsDir, { recursive: true })
  await mkdir(join(project, '.git'), { recursive: true })
  await writeFile(join(skillsDir, 'SKILL.md'), [
    '---',
    'name: demo-skill',
    'description: demo skill',
    '---',
    '',
    '# demo-skill',
    '',
    'Body.',
  ].join('\n'))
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
  const emit = (event, payload) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(payload)
  }
  const effects = []
  const header = { id: 'session-1', cwd: project, origin: undefined }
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
  const agentState = {
    provider: undefined,
    control: undefined,
    invalidations: 0,
    guards: [],
    restrictCalls: [],
    activeDenies: new Set(),
  }
  const scopedSkills = {
    async list() { return [] },
    registerProvider(factory) {
      const control = { invalidate() { agentState.invalidations += 1 } }
      agentState.control = control
      agentState.provider = factory(control)
      return () => { agentState.provider = undefined }
    },
  }
  const agentTools = {
    // Simulate the real service: restrictions remove inherited tools from the
    // scoped getter, while the unscoped Host registry still lists them.
    getAll: () => tools.filter(tool => !agentState.activeDenies.has(tool.name)),
    guard(fn) {
      agentState.guards.push(fn)
      return () => { agentState.guards = agentState.guards.filter(candidate => candidate !== fn) }
    },
    restrict(filter) {
      const call = { filter, active: true }
      agentState.restrictCalls.push(call)
      const names = filter.deny ?? []
      for (const name of names) agentState.activeDenies.add(name)
      emit('tools/change')
      return () => {
        if (!call.active) return
        call.active = false
        for (const name of names) agentState.activeDenies.delete(name)
        emit('tools/change')
      }
    },
  }
  const agentCtx = {
    get(key) {
      if (key === 'skills') return scopedSkills
      if (key === 'tools') return agentTools
      return undefined
    },
  }
  const agent = { id: 'session-1', ctx: agentCtx, session: { id: 'session-1', header } }
  let activeWorkingDirectory = project

  const services = {
    skills: { async list() { return [] } },
    tools: { getAll: () => tools },
    agents: { list: () => [agent] },
    sessions: { get: id => id === 'session-1' ? { id, header } : undefined },
    workingDirectory: { get: () => activeWorkingDirectory },
    workspaceRegistry: {
      list: () => [workspace],
      get: id => id === 'workspace-1' ? workspace : undefined,
      environments: { get: id => id === 'env-workspace-1' ? environment : undefined },
      resolveByPath: async () => workspace,
    },
    connectors: {
      async *watchServers() {
        yield {
          available: true,
          revision: '1',
          servers: [{ id: 'row-demo', name: 'demo', state: 'on' }],
        }
      },
    },
    mcpManager: {
      list: () => [{ name: 'demo', configured: true, status: { state: 'connected', toolCount: 2 } }],
    },
  }

  const ctx = {
    get: key => services[key],
    logger: { info() {}, warn() {} },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') effects.push(dispose)
      return () => {}
    },
    on(event, fn) {
      listeners.set(event, [...(listeners.get(event) ?? []), fn])
      return () => listeners.set(event, (listeners.get(event) ?? []).filter(candidate => candidate !== fn))
    },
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

  apply(ctx, { storeDir: join(root, 'policy') })
  await waitFor(() => agentState.provider !== undefined, 'skill provider')
  await waitFor(() => agentState.guards.length === 1, 'MCP guard')

  async function call(method, path, query, body) {
    const url = query ? `${path}?${new URLSearchParams(query)}` : path
    const route = routes.get(path)
    assert.ok(route, `route registered: ${path}`)
    const res = fakeResponse()
    const raw = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = {
      method,
      url,
      headers: method === 'POST' ? HEADERS : {},
      async *[Symbol.asyncIterator]() {
        for (const chunk of raw) yield chunk
      },
    }
    route.handler(req, res.res)
    await res.done
    return res.result()
  }

  const global = await call('GET', API.inventory, { kind: 'global' })
  assert.equal(global.status, 200)
  const health = await call('GET', API.health)
  const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(health.status, 200)
  assert.equal(health.body.name, 'capability-manager')
  assert.equal(health.body.version, packageJson.version, 'health version stays in sync with package.json')
  const skill = global.body.items.find(item => item.name === 'demo-skill')
  assert.equal(skill.key, 'skill:demo-skill')
  assert.equal(skill.controllable, true)
  assert.equal(skill.effective, true)
  const mcp = global.body.items.find(item => item.name === 'demo')
  assert.equal(mcp.key, 'mcp:connectors:row-demo')
  assert.equal(mcp.controllable, true)
  assert.equal(mcp.enforcement, 'partial')
  assert.equal(agentState.invalidations, 0)
  assert.equal(agentState.restrictCalls.filter(call => call.active).length, 0)

  const off = await call('POST', API.decision, undefined, {
    kind: 'global',
    capabilityKey: 'skill:demo-skill',
    value: false,
    expectedRevision: 0,
  })
  assert.equal(off.status, 200)
  assert.equal(off.body.changed, true)
  assert.ok(agentState.invalidations >= 1)
  const shadow = await agentState.provider.list({ cwd: project })
  assert.deepEqual(shadow.map(candidate => candidate.name), ['demo-skill'])
  assert.deepEqual(shadow[0].invocation, { modelInvocable: false, userInvocable: false })
  assert.ok(shadow[0].path.endsWith('demo-skill\\SKILL.md') || shadow[0].path.endsWith('demo-skill/SKILL.md'))

  const mcpOff = await call('POST', API.decision, undefined, {
    kind: 'global',
    capabilityKey: 'mcp:connectors:row-demo',
    value: false,
    expectedRevision: 1,
  })
  assert.equal(mcpOff.status, 200)
  await waitFor(() => agentState.restrictCalls.some(call => call.active), 'active MCP restriction')
  await new Promise(resolve => setTimeout(resolve, 80))
  const active = agentState.restrictCalls.filter(call => call.active).at(-1)
  assert.deepEqual(active.filter.deny, ['mcp__demo__hello', 'mcp__demo__world'])
  assert.equal(agentState.restrictCalls.length, 1, 'restriction must not oscillate on its own tools/change event')
  assert.equal(agentState.guards.length, 1)
  assert.match(agentState.guards[0]({ name: 'mcp__demo__hello' }) ?? '', /hidden by Capability Manager/)
  assert.equal(agentState.guards[0]({ name: 'read_file' }), undefined)

  const workspaceOff = await call('POST', API.decision, undefined, {
    kind: 'workspace',
    id: 'workspace-1',
    capabilityKey: 'skill:demo-skill',
    value: false,
    expectedRevision: 0,
  })
  assert.equal(workspaceOff.status, 200)
  const sessionOn = await call('POST', API.decision, undefined, {
    kind: 'session',
    id: 'session-1',
    capabilityKey: 'skill:demo-skill',
    value: true,
    expectedRevision: 0,
  })
  assert.equal(sessionOn.status, 200)
  const sessionInventory = await call('GET', API.inventory, { kind: 'session', id: 'session-1' })
  assert.equal(sessionInventory.status, 200)
  const sessionSkill = sessionInventory.body.items.find(item => item.name === 'demo-skill')
  assert.equal(sessionSkill.effective, true)
  assert.equal(sessionSkill.effectiveSource, 'conversation')
  const workspaceInventory = await call('GET', API.inventory, { kind: 'workspace', id: 'workspace-1' })
  const workspaceSkill = workspaceInventory.body.items.find(item => item.name === 'demo-skill')
  assert.equal(workspaceSkill.effective, false)
  assert.equal(workspaceSkill.effectiveSource, 'workspace')
  assert.equal((await agentState.provider.list({ cwd: project })).length, 0)

  const movedProject = join(root, 'moved-project')
  await mkdir(join(movedProject, '.git'), { recursive: true })
  await mkdir(join(movedProject, '.dsh', 'skills', 'moved-skill'), { recursive: true })
  await mkdir(join(project, '.dsh', 'skills', 'original-skill'), { recursive: true })
  await writeFile(join(movedProject, '.dsh', 'skills', 'moved-skill', 'SKILL.md'), [
    '---', 'name: moved-skill', 'description: moved skill', '---', '', '# moved-skill', '',
  ].join('\n'))
  await writeFile(join(project, '.dsh', 'skills', 'original-skill', 'SKILL.md'), [
    '---', 'name: original-skill', 'description: original skill', '---', '', '# original-skill', '',
  ].join('\n'))
  activeWorkingDirectory = movedProject
  const movedInventory = await call('GET', API.inventory, { kind: 'session', id: 'session-1' })
  assert.equal(movedInventory.status, 200)
  assert.equal(movedInventory.body.scope.cwd, movedProject)
  const movedSkill = movedInventory.body.items.find(item => item.name === 'moved-skill')
  assert.equal(movedSkill.controllable, true)
  assert.equal(movedInventory.body.items.some(item => item.name === 'original-skill'), false)

  const stale = await call('POST', API.decision, undefined, {
    kind: 'session',
    id: 'session-1',
    capabilityKey: 'skill:demo-skill',
    value: false,
    expectedRevision: 0,
  })
  assert.equal(stale.status, 409)

  // Corrupt the global document after a valid snapshot has been read: the
  // runtime keeps enforcing the last-good policy, reports degradation and
  // blocks writes until an explicit reset.
  await writeFile(join(root, 'policy', 'global.json'), '{broken')
  const degradedInventory = await call('GET', API.inventory, { kind: 'global' })
  assert.equal(degradedInventory.status, 200)
  assert.equal(degradedInventory.body.scope.degraded, true)
  assert.equal(degradedInventory.body.scope.degradedCode, 'policy-corrupt')
  assert.ok(degradedInventory.body.items.every(item => item.canEdit === false))
  const degradedSkill = degradedInventory.body.items.find(item => item.kind === 'skill' && item.name === 'demo-skill')
  assert.equal(degradedSkill.effective, false)
  const blocked = await call('POST', API.decision, undefined, {
    kind: 'global',
    capabilityKey: 'skill:demo-skill',
    value: true,
    expectedRevision: degradedInventory.body.scope.revision,
  })
  assert.equal(blocked.status, 409)
  assert.equal(blocked.body.error, 'policy-degraded')
  const reset = await call('POST', API.reset, undefined, { kind: 'global' })
  assert.equal(reset.status, 200)
  const afterReset = await call('GET', API.inventory, { kind: 'global' })
  assert.equal(afterReset.status, 200)
  assert.equal(afterReset.body.scope.degraded, undefined)

  for (const dispose of effects) {
    try { dispose?.() } catch {}
  }
})

test('host identity uses the renamed capability-manager namespace', () => {
  assert.equal(name, 'capability-manager')
  assert.equal(API.health, '/api/capability-manager/health')
  assert.equal(API.inventory, '/api/capability-manager/inventory')
})

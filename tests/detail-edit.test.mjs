import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { API, apply } from '../index.js'
import { applyMcpEditToDraft, draftFromRawMcp, editableMcpFields, summarizeMcpConfig } from '../src/mcp-config.js'
import { preserveOriginalTextShape } from '../src/skill-documents.js'
import { validateSkillEditText } from '../src/skill-format.js'

const HEADERS = { 'x-dsh-capability-manager': '1' }

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function fakeResponse() {
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  let status = 0
  let body = ''
  const res = {
    headersSent: false,
    writeHead(nextStatus) {
      status = nextStatus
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
      return { status, body: body === '' ? undefined : JSON.parse(body) }
    },
  }
}

async function createHarness(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'capability-manager-detail-'))
  const dshHome = join(root, 'dsh-home')
  const agentsHome = join(root, 'agents-home')
  const workspaces = options.workspaces ?? []
  const environments = options.environments ?? new Map()
  await mkdir(dshHome, { recursive: true })
  await mkdir(agentsHome, { recursive: true })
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
  const stats = { invalidations: 0, pluginChanges: 0, saves: [], desktopCalls: [] }
  let revision = options.revision ?? 'rev-1'
  let servers = options.servers ?? []
  const skills = {
    async list() { return [] },
    async get() { return undefined },
    registerProvider(factory) {
      const control = { invalidate() { stats.invalidations += 1 } }
      factory(control)
      return () => {}
    },
  }
  const connectors = options.connectors === false
    ? undefined
    : {
        async *watchServers() {
          yield { available: true, revision, servers }
        },
        async saveServer(draft, expectedRevision, id) {
          stats.saves.push({ draft, expectedRevision, id, rawBefore: options.raw })
          if (options.onSave) await options.onSave({ draft, expectedRevision, id })
          if (expectedRevision !== revision) {
            const error = new Error('server rows changed')
            error.code = 'connectors/conflict'
            throw error
          }
          revision = `${revision}-next`
        },
      }
  const services = {
    skills,
    tools: { getAll: () => [] },
    agents: { list: () => [] },
    sessions: { get: () => undefined },
    workspaceRegistry: {
      list: () => workspaces,
      get: id => workspaces.find(workspace => workspace.id === id),
      environments: { get: id => typeof environments?.get === 'function' ? environments.get(id) : undefined },
    },
    connectors,
    mcpManager: { list: () => options.runtime ?? [] },
    ...(options.desktop === false
      ? {}
      : {
          desktopFiles: {
            canOpen: () => true,
            hostDesktop: () => ({ name: 'test-desktop', available: true, fileManager: 'explorer' }),
            async open(request) {
              stats.desktopCalls.push(request)
            },
          },
        }),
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
    emit(event) { if (event === 'plugin-manager/changed') stats.pluginChanges += 1 },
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

  t.after(() => {
    for (const dispose of effects) {
      try { dispose?.() } catch {}
    }
  })
  return { root, dshHome, agentsHome, call, stats, get revision() { return revision }, get servers() { return servers }, setServers(next) { servers = next }, setRevision(next) { revision = next } }
}

function skillText(name, description = `${name} description`) {
  return `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nBody.\n`
}

test('Skill detail returns raw Markdown and saving preserves BOM, CRLF and policy separation', async (t) => {
  const harness = await createHarness(t)
  const directory = join(harness.dshHome, 'skills', 'demo-skill')
  await mkdir(directory, { recursive: true })
  const target = join(directory, 'SKILL.md')
  const original = `\uFEFF---\r\nname: demo-skill\r\ndescription: Original description\r\n---\r\n\r\n# Demo\r\n\r\nOld body.\r\n`
  await writeFile(target, original)

  const detail = await harness.call('GET', API.detail, { kind: 'global', capabilityKey: 'skill:demo-skill' })
  assert.equal(detail.status, 200)
  assert.equal(detail.body.kind, 'skill')
  assert.equal(detail.body.targets.length, 1)
  assert.equal(detail.body.targets[0].writable, true)
  assert.equal(detail.body.document.format, 'markdown')
  assert.ok(detail.body.document.content.includes('Old body.'))
  const targetId = detail.body.document.targetId
  const firstSha = detail.body.document.sha256

  const next = `---\nname: demo-skill\ndescription: Updated description\n---\n\n# Demo\n\nNew **body** with [link](https://example.com).\n`
  const saved = await harness.call('POST', API.skillContent, undefined, {
    kind: 'global',
    capabilityKey: 'skill:demo-skill',
    targetId,
    expectedSha256: firstSha,
    content: next,
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.ok, true)
  const bytes = await readFile(target)
  const written = bytes.toString('utf8')
  assert.equal(bytes[0], 0xEF, 'original BOM stays in place')
  assert.ok(written.includes('\r\n'), 'original CRLF line endings stay in place')
  assert.ok(written.includes('Updated description'))
  assert.ok(written.includes('New **body**'))
  assert.equal(saved.body.sha256, sha256(bytes))
  assert.equal(harness.stats.invalidations, 1, 'global invalidation handle works without a live Agent')
  assert.equal(harness.stats.pluginChanges, 1, 'Skill content save broadcasts the existing invalidation path')

  const stale = await harness.call('POST', API.skillContent, undefined, {
    kind: 'global',
    capabilityKey: 'skill:demo-skill',
    targetId,
    expectedSha256: firstSha,
    content: next,
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.error, 'content-conflict')
  assert.equal(await readFile(target, 'utf8'), written)

  const rename = await harness.call('POST', API.skillContent, undefined, {
    kind: 'global',
    capabilityKey: 'skill:demo-skill',
    targetId,
    expectedSha256: saved.body.sha256,
    content: next.replace('name: demo-skill', 'name: renamed-skill'),
  })
  assert.equal(rename.status, 422)
  assert.equal(rename.body.error, 'validation-failed')
  assert.equal(await readFile(target, 'utf8'), written)

  const after = await harness.call('GET', API.detail, { kind: 'global', capabilityKey: 'skill:demo-skill' })
  assert.equal(after.status, 200)
  assert.ok(after.body.document.content.includes('Updated description'))
  assert.ok(after.body.document.content.startsWith('\uFEFF'), 'raw response keeps BOM inside content; UI strips it for parsing')
})

test('global same-name Skill copies require an explicit target; workspace selects its effective copy', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'capability-manager-multi-skill-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const projectA = join(root, 'project-a')
  const projectB = join(root, 'project-b')
  for (const project of [projectA, projectB]) {
    await mkdir(join(project, '.git'), { recursive: true })
    await mkdir(join(project, '.dsh', 'skills', 'shared'), { recursive: true })
  }
  const envA = 'env-ws-a'
  const envB = 'env-ws-b'
  const workspaces = [
    { id: 'ws-a', title: 'Project A', defaultEnvironmentId: envA, sessionIds: [], getSessionHeaders: () => [] },
    { id: 'ws-b', title: 'Project B', defaultEnvironmentId: envB, sessionIds: [], getSessionHeaders: () => [] },
  ]
  const environments = new Map([
    [envA, { id: envA, resources: [{ kind: 'dir', path: projectA }] }],
    [envB, { id: envB, resources: [{ kind: 'dir', path: projectB }] }],
  ])
  const harness = await createHarness(t, { workspaces, environments })
  await mkdir(join(harness.dshHome, 'skills', 'shared'), { recursive: true })
  await writeFile(join(harness.dshHome, 'skills', 'shared', 'SKILL.md'), skillText('shared', 'user copy'))
  await writeFile(join(projectA, '.dsh', 'skills', 'shared', 'SKILL.md'), skillText('shared', 'project A copy'))
  await writeFile(join(projectB, '.dsh', 'skills', 'shared', 'SKILL.md'), skillText('shared', 'project B copy'))

  const global = await harness.call('GET', API.detail, { kind: 'global', capabilityKey: 'skill:shared' })
  assert.equal(global.status, 200)
  assert.equal(global.body.targets.length, 3)
  assert.equal(global.body.selectedTargetId, null)
  assert.equal(global.body.document, undefined)
  assert.equal(new Set(global.body.targets.map(target => target.targetId)).size, 3)
  assert.ok(global.body.targets.every(target => target.writable === true))

  const workspace = await harness.call('GET', API.detail, {
    kind: 'workspace',
    id: 'ws-a',
    capabilityKey: 'skill:shared',
  })
  assert.equal(workspace.status, 200)
  const effective = workspace.body.targets.find(target => target.targetId === workspace.body.selectedTargetId)
  assert.ok(effective.path.includes('project-a'))
  assert.equal(effective.writable, true)
  assert.ok(workspace.body.targets.some(target => target.writable === false && target.reason === 'shadowed-in-scope'))
})

test('workspace environment scans every owned directory and keeps one effective copy', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'capability-manager-env-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const projectA = join(root, 'project-a')
  const projectB = join(root, 'project-b')
  for (const project of [projectA, projectB]) await mkdir(join(project, '.git'), { recursive: true })
  await mkdir(join(projectA, '.dsh', 'skills', 'alpha'), { recursive: true })
  await mkdir(join(projectB, '.dsh', 'skills', 'beta'), { recursive: true })
  await mkdir(join(projectB, '.dsh', 'skills', 'shared'), { recursive: true })
  await mkdir(join(projectA, '.dsh', 'skills', 'shared'), { recursive: true })
  await writeFile(join(projectA, '.dsh', 'skills', 'alpha', 'SKILL.md'), skillText('alpha'))
  await writeFile(join(projectB, '.dsh', 'skills', 'beta', 'SKILL.md'), skillText('beta'))
  await writeFile(join(projectA, '.dsh', 'skills', 'shared', 'SKILL.md'), skillText('shared', 'project A copy'))
  await writeFile(join(projectB, '.dsh', 'skills', 'shared', 'SKILL.md'), skillText('shared', 'project B copy'))

  const envId = 'env-multi'
  const workspace = {
    id: 'ws-multi',
    title: 'Multi-directory workspace',
    defaultEnvironmentId: envId,
    sessionIds: [],
    getSessionHeaders: () => [],
  }
  const environments = new Map([[
    envId,
    { id: envId, resources: [{ kind: 'dir', path: projectA }, { kind: 'dir', path: projectB }] },
  ]])
  const harness = await createHarness(t, { workspaces: [workspace], environments })

  const inventory = await harness.call('GET', API.inventory, { kind: 'workspace', id: 'ws-multi' })
  assert.equal(inventory.status, 200)
  assert.equal(inventory.body.scope.path, projectA)
  assert.deepEqual(inventory.body.scope.paths, [projectA, projectB])
  const skills = inventory.body.items.filter(item => item.kind === 'skill').map(item => item.name)
  assert.ok(skills.includes('alpha'), 'Skill from the first environment directory is listed')
  assert.ok(skills.includes('beta'), 'Skill from the second environment directory is listed')
  assert.equal(skills.filter(name => name === 'shared').length, 1)

  const detail = await harness.call('GET', API.detail, {
    kind: 'workspace',
    id: 'ws-multi',
    capabilityKey: 'skill:shared',
  })
  assert.equal(detail.status, 200)
  assert.equal(detail.body.targets.length, 2)
  assert.equal(detail.body.targets.filter(target => target.writable).length, 1, 'one winning file is editable')
  assert.ok(detail.body.targets.some(target => target.path.includes('project-a')))
  assert.ok(detail.body.targets.some(target => target.path.includes('project-b')))
})

test('MCP detail masks structured secrets; save round-trips only supported free-text fields with expectedRevision', async (t) => {
  const raw = {
    serverName: 'demo',
    transport: 'streamable-http',
    url: 'https://user:pass@example.com/path?token=inline-secret',
    headers: {
      Authorization: 'Bearer ${credential:MCP_DEMO_TOKEN}',
      'X-Public': 'hello',
      'X-Secret': '${credential:MCP_DEMO_X_SECRET}',
    },
  }
  const harness = await createHarness(t, {
    revision: 'rev-1',
    servers: [{ id: 'row-demo', name: 'demo', state: 'on', inherited: true, raw }],
    runtime: [{ name: 'demo', configured: true, status: { state: 'connected', toolCount: 4 } }],
    raw,
  })
  const key = 'mcp:connectors:row-demo'
  const detail = await harness.call('GET', API.detail, { kind: 'global', capabilityKey: key })
  assert.equal(detail.status, 200)
  assert.equal(detail.body.mcp.writable, true, 'inherited MCP rows are editable')
  assert.equal(detail.body.mcp.inherited, true)
  assert.equal(detail.body.mcp.revision, 'rev-1')
  assert.equal(detail.body.mcp.rowState, 'on')
  assert.equal(detail.body.runtime.toolCount, 4)
  assert.equal(detail.body.mcp.configSummary.transport, 'streamable-http')
  assert.equal(detail.body.mcp.configSummary.auth, 'token')
  assert.equal(detail.body.mcp.configSummary.urlHost, 'https://example.com/…')
  assert.equal(detail.body.mcp.configSummary.hasToken, true)
  assert.ok(!JSON.stringify(detail.body).includes('MCP_DEMO_TOKEN'))
  assert.ok(!JSON.stringify(detail.body).includes('MCP_DEMO_X_SECRET'))
  assert.ok(!JSON.stringify(detail.body).includes('inline-secret'))
  assert.ok(!JSON.stringify(detail.body).includes('Bearer'))
  assert.equal(detail.body.mcp.editFields, undefined, 'detail summary never includes editable raw fields')

  const edit = await harness.call('GET', API.detail, { kind: 'global', capabilityKey: key, forEdit: '1' })
  assert.equal(edit.status, 200)
  assert.equal(edit.body.mcp.editFields.transport, 'streamable-http')
  assert.deepEqual(edit.body.mcp.editFields.headers, [{ key: 'X-Public', value: 'hello' }])
  assert.deepEqual(edit.body.mcp.editFields.fixedSecretKeys, ['X-Secret'])
  assert.ok(!JSON.stringify(edit.body).includes('MCP_DEMO_TOKEN'))
  assert.ok(!JSON.stringify(edit.body).includes('MCP_DEMO_X_SECRET'))

  const saved = await harness.call('POST', API.mcpConfig, undefined, {
    kind: 'global',
    capabilityKey: key,
    expectedRevision: 'rev-1',
    fields: { url: 'https://example.org/new', headers: [{ key: 'X-Public', value: 'changed' }] },
  })
  assert.equal(saved.status, 200)
  assert.equal(saved.body.ok, true)
  assert.equal(harness.stats.saves.length, 1)
  const sent = harness.stats.saves[0]
  assert.equal(sent.expectedRevision, 'rev-1')
  assert.equal(sent.id, 'row-demo')
  assert.equal(sent.draft.name, 'demo')
  assert.equal(sent.draft.url, 'https://example.org/new')
  assert.equal(sent.draft.auth, 'token')
  assert.equal(sent.draft.tokenRef, 'MCP_DEMO_TOKEN')
  assert.equal(sent.draft.token, '')
  assert.deepEqual(sent.draft.headers.map(row => ({ key: row.key, secret: row.secret })), [
    { key: 'X-Public', secret: false },
    { key: 'X-Secret', secret: true },
  ])
  assert.equal(sent.draft.headers[1].ref, 'MCP_DEMO_X_SECRET')

  const stale = await harness.call('POST', API.mcpConfig, undefined, {
    kind: 'global',
    capabilityKey: key,
    expectedRevision: 'rev-1',
    fields: { url: 'https://example.org/again', headers: [] },
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.body.error, 'mcp-revision-conflict')

  const forbidden = await harness.call('POST', API.mcpConfig, undefined, {
    kind: 'global',
    capabilityKey: key,
    expectedRevision: 'rev-1-next',
    fields: { name: 'renamed' },
  })
  assert.equal(forbidden.status, 403)
  assert.equal(forbidden.body.error, 'mcp-field-read-only')
})

test('MCP stdio editing keeps secret env references and accepts explicit command fields', async (t) => {
  const raw = {
    serverName: 'local',
    transport: 'stdio',
    command: 'node',
    args: ['server.js', '--port', '0'],
    cwd: 'C:/work',
    env: {
      PLAIN: 'hello',
      API_KEY: '${credential:MCP_LOCAL_API_KEY}',
    },
  }
  const harness = await createHarness(t, {
    revision: 'r1',
    servers: [{ id: 'row-local', name: 'local', state: 'off', inherited: false, raw }],
    raw,
  })
  const key = 'mcp:connectors:row-local'
  const edit = await harness.call('GET', API.detail, { kind: 'global', capabilityKey: key, forEdit: '1' })
  assert.equal(edit.status, 200)
  assert.equal(edit.body.mcp.editFields.command, 'node')
  assert.deepEqual(edit.body.mcp.editFields.args, ['server.js', '--port', '0'])
  assert.deepEqual(edit.body.mcp.editFields.env, [{ key: 'PLAIN', value: 'hello' }])
  assert.deepEqual(edit.body.mcp.editFields.fixedSecretKeys, ['API_KEY'])

  const saved = await harness.call('POST', API.mcpConfig, undefined, {
    kind: 'global',
    capabilityKey: key,
    expectedRevision: 'r1',
    fields: {
      command: 'node',
      args: ['new-server.js'],
      cwd: 'D:/work',
      env: [{ key: 'PLAIN', value: 'updated' }],
    },
  })
  assert.equal(saved.status, 200)
  const sent = harness.stats.saves[0].draft
  assert.deepEqual(sent.args, ['new-server.js'])
  assert.equal(sent.cwd, 'D:/work')
  assert.deepEqual(sent.env.map(row => ({ key: row.key, secret: row.secret })), [
    { key: 'PLAIN', secret: false },
    { key: 'API_KEY', secret: true },
  ])
  assert.equal(sent.env[1].ref, 'MCP_LOCAL_API_KEY')
  assert.equal(sent.env[1].value, '')
})

test('MCP config helpers never expose credential refs as editable fields and reject empty command edits', () => {
  const raw = {
    serverName: 'local',
    transport: 'stdio',
    command: 'node',
    args: ['server.js'],
    env: { API_KEY: '${credential:MCP_LOCAL_API_KEY}', PLAIN: 'yes' },
  }
  const fields = editableMcpFields(raw)
  assert.deepEqual(fields.fixedSecretKeys, ['API_KEY'])
  assert.ok(!JSON.stringify(fields).includes('MCP_LOCAL_API_KEY'))
  assert.ok(!JSON.stringify(fields).includes('credential:'))
  assert.throws(() => applyMcpEditToDraft('local', raw, { command: '' }), /不能为空/)
  assert.throws(() => applyMcpEditToDraft('local', raw, { transport: 'streamable-http' }), /不能在此编辑/)
  const draft = draftFromRawMcp('local', raw)
  assert.equal(draft.env.find(row => row.key === 'API_KEY').ref, 'MCP_LOCAL_API_KEY')
  assert.equal(draft.env.find(row => row.key === 'API_KEY').value, '')
  const summary = summarizeMcpConfig(raw)
  assert.deepEqual(summary.envKeys, [
    { key: 'API_KEY', secret: true, configured: true },
    { key: 'PLAIN', secret: false, configured: true },
  ])
  assert.ok(!JSON.stringify(summary).includes('yes'))
})

test('Skill text helpers preserve BOM/EOL and reject identity or size changes', () => {
  const original = Buffer.from('\uFEFF---\r\nname: demo\r\ndescription: d\r\n---\r\n\r\nold\r\n', 'utf8')
  const shaped = preserveOriginalTextShape('---\nname: demo\ndescription: d\n---\n\nnew\n', original)
  assert.ok(shaped.startsWith('\uFEFF'))
  assert.ok(shaped.includes('\r\n'))
  assert.ok(!/(?<!\r)\n/.test(shaped))
  assert.ok(validateSkillEditText('---\nname: demo\ndescription: d\n---\n\nbody', 'demo').value)
  assert.match(validateSkillEditText('---\nname: other\ndescription: d\n---\n\nbody', 'demo').error, /不能.*名称/)
})

test('Skill detail exposes desktop file actions and open-location only accepts a verified Host-resolved target', async (t) => {
  const harness = await createHarness(t)
  const directory = join(harness.dshHome, 'skills', 'open-me')
  await mkdir(directory, { recursive: true })
  const file = join(directory, 'SKILL.md')
  await writeFile(file, skillText('open-me'))
  const key = 'skill:open-me'

  const detail = await harness.call('GET', API.detail, { kind: 'global', capabilityKey: key })
  assert.equal(detail.status, 200)
  assert.deepEqual(detail.body.fileActions, {
    canOpen: true,
    canReveal: true,
    fileManager: 'explorer',
    hostName: 'test-desktop',
  })
  const targetId = detail.body.selectedTargetId
  assert.ok(targetId)

  const reveal = await harness.call('POST', API.openLocation, undefined, {
    kind: 'global',
    capabilityKey: key,
    targetId,
    action: 'reveal',
  })
  assert.equal(reveal.status, 200)
  assert.deepEqual(reveal.body, { ok: true, action: 'reveal' })
  assert.equal(harness.stats.desktopCalls.length, 1)
  assert.equal(harness.stats.desktopCalls[0].action, 'reveal')
  assert.equal(harness.stats.desktopCalls[0].path, file)

  const open = await harness.call('POST', API.openLocation, undefined, {
    kind: 'global',
    capabilityKey: key,
    targetId,
    action: 'open',
  })
  assert.equal(open.status, 200)
  assert.equal(harness.stats.desktopCalls[1].path, file)
  assert.equal('action' in harness.stats.desktopCalls[1], false)

  const missing = await harness.call('POST', API.openLocation, undefined, {
    kind: 'global',
    capabilityKey: key,
    targetId: 'skilldoc-not-real',
    action: 'open',
  })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error, 'target-not-found')

  const invalid = await harness.call('POST', API.openLocation, undefined, {
    kind: 'global',
    capabilityKey: key,
    targetId,
    action: 'delete',
  })
  assert.equal(invalid.status, 400)
  assert.equal(invalid.body.error, 'invalid-action')
})

test('open-location reports unavailable desktop service without accepting client paths', async (t) => {
  const harness = await createHarness(t, { desktop: false })
  const directory = join(harness.dshHome, 'skills', 'no-desktop')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'SKILL.md'), skillText('no-desktop'))
  const detail = await harness.call('GET', API.detail, { kind: 'global', capabilityKey: 'skill:no-desktop' })
  assert.equal(detail.status, 200)
  assert.equal(detail.body.fileActions.canOpen, false)
  const opened = await harness.call('POST', API.openLocation, undefined, {
    kind: 'global',
    capabilityKey: 'skill:no-desktop',
    targetId: detail.body.selectedTargetId,
    action: 'open',
  })
  assert.equal(opened.status, 503)
  assert.equal(opened.body.error, 'desktop-unavailable')
})

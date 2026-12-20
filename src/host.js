import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  PolicyConflictError,
  PolicyError,
  PolicyStore,
  isCapabilityKey,
  mcpKey,
  migrateLegacyDataHome,
  resolveEffective,
  resolveLogicalSession,
  skillKey,
} from './core.js'
import {
  GateSkillProvider,
  pickWinningSkills,
  scanSkills,
} from './skills.js'
import {
  attributeToolName,
  canUseDirectToolGate,
  computeDeniedTools,
  isAmbiguousServerName,
} from './mcp.js'

export const name = 'capability-manager'
export const inject = ['webServer', 'skills', 'tools', 'agents', 'sessions', 'workspaceRegistry']

export const API = Object.freeze({
  inventory: '/api/capability-manager/inventory',
  decision: '/api/capability-manager/decision',
  reset: '/api/capability-manager/reset',
  health: '/api/capability-manager/health',
})

const MAX_BODY_BYTES = 64 * 1024
const MCP_PARTIAL_NOTE = '直连工具门禁；按需加载目录、资源与说明尚未覆盖'

function envHome() {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
}

function envAgentsHome() {
  return process.env.DSH_AGENTS_HOME?.trim() || join(homedir(), '.agents')
}

function getFrom(target, key) {
  if (!target) return undefined
  try {
    const value = typeof target.get === 'function' ? target.get(key) : undefined
    if (value !== undefined) return value
  } catch {}
  try {
    return target[key]
  } catch {
    return undefined
  }
}

function headersOf(workspace) {
  try {
    if (typeof workspace.getSessionHeaders === 'function') return workspace.getSessionHeaders()
    if (Array.isArray(workspace.sessionHeaders)) return workspace.sessionHeaders
  } catch {}
  return []
}

function idsOf(workspace) {
  try {
    if (Array.isArray(workspace.sessionIds)) return workspace.sessionIds
  } catch {}
  return headersOf(workspace).map(header => header.id)
}

function safeAgents(ctx) {
  try {
    const agents = ctx.get('agents')
    return typeof agents?.list === 'function' ? agents.list() : []
  } catch {
    return []
  }
}

function safeWorkspaces(ctx) {
  try {
    const registry = ctx.get('workspaceRegistry')
    return typeof registry?.list === 'function' ? registry.list() : []
  } catch {
    return []
  }
}

function skillSourceLabel(source, provider) {
  switch (source) {
    case 'project-dsh': return '项目 .dsh/skills'
    case 'project-agents': return '项目 .agents/skills'
    case 'user-dsh': return '用户 ~/.dsh/skills'
    case 'user-agents': return '用户 ~/.agents/skills'
    case 'bundled': return '内置 Skill'
    case 'custom': return '自定义来源'
    default: return provider ? `${source ?? '来源'} · ${provider}` : 'Skill 来源'
  }
}

function mcpRuntime(view, connector) {
  const status = view?.status
  let state = typeof status?.state === 'string' ? status.state : undefined
  if (state === undefined) {
    if (connector?.state === 'on') state = 'configured'
    else if (connector?.state === 'off') state = 'disabled'
    else if (connector?.state === 'failed') state = 'failed'
    else state = 'unknown'
  }
  const labels = {
    connected: '已连接',
    connecting: '连接中',
    reconnecting: '重连中',
    'waiting-credentials': '等待凭据',
    'waiting-authorization': '等待授权',
    failed: '连接失败',
    disabled: '已关闭',
    closed: '已关闭',
    configured: '已配置',
    unknown: '状态未知',
  }
  return {
    state,
    label: labels[state] ?? state,
    ...(typeof status?.toolCount === 'number' ? { toolCount: status.toolCount } : {}),
  }
}

function responseJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

async function readJson(req) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > MAX_BODY_BYTES) throw new PolicyError('body-too-large', 'request body is too large', 413)
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new PolicyError('invalid-json', 'request body must be a JSON object')
    }
    return parsed
  } catch (error) {
    if (error instanceof PolicyError) throw error
    throw new PolicyError('invalid-json', 'request body is not valid JSON')
  }
}

/**
 * Apply the plugin to a DSH Host context.
 *
 * Only public Host services are used. The two enforcement paths are part of
 * the documented compatibility design:
 *  - Skills: a provider registered into each live Agent's own Skill layer
 *    shadows only hidden, local-file Skills (both invocation flags off).
 *  - MCP: direct-tool deny via tools.restrict plus an execution guard. The UI
 *    and API mark this as partial coverage of the MCP surface.
 */
export function apply(ctx, config) {
  if (!config?.storeDir) {
    const migration = migrateLegacyDataHome(envHome())
    if (migration.reason === 'failed') {
      try {
        ctx.logger?.warn?.('[capability-manager] legacy policy data migration failed', migration.error)
      } catch {}
    }
  }
  const store = new PolicyStore(config?.storeDir ? { dir: config.storeDir } : {})
  const agentStates = new Map()
  const skillControls = new Set()
  let mcpQueue = Promise.resolve()
  let disposed = false

  const warn = (...args) => {
    try {
      ctx.logger?.warn?.('[capability-manager]', ...args)
    } catch {
      // Logging must never break management operations.
    }
  }

  const service = key => getFrom(ctx, key)

  function getHeader(id) {
    if (typeof id !== 'string' || id === '') return undefined
    try {
      const live = ctx.sessions.get(id)
      if (live?.header) return live.header
    } catch {}
    for (const workspace of safeWorkspaces(ctx)) {
      for (const header of headersOf(workspace)) {
        if (header?.id === id) return header
      }
    }
    return undefined
  }

  function getAgentHeader(agent) {
    try {
      const live = ctx.sessions.get(agent.id)
      if (live?.header) return live.header
    } catch {}
    return agent?.session?.header
  }

  function getAgentCwd(agent) {
    return getAgentHeader(agent)?.cwd
  }

  async function workspaceForSession(sessionId) {
    for (const workspace of safeWorkspaces(ctx)) {
      if (idsOf(workspace).includes(sessionId)) return workspace
    }
    return undefined
  }

  async function resolveAgentScope(agent) {
    const header = getAgentHeader(agent)
    const sessionId = header?.id ?? agent?.id
    const logical = await resolveLogicalSession(sessionId, getHeader)
    let workspace = await workspaceForSession(logical.sessionId)
    if (!workspace && logical.fallbackHeader && logical.followsParent && logical.unresolvedParent) {
      workspace = await workspaceForSession(logical.fallbackHeader.id)
    }
    return {
      sessionId: logical.sessionId,
      requestedSessionId: sessionId,
      workspaceId: workspace?.id,
      header: logical.header ?? logical.fallbackHeader ?? header,
      followsParent: logical.followsParent,
      fallbackHeader: logical.fallbackHeader,
      ignoreConversation: logical.unresolvedParent === true,
    }
  }

  async function loadDocs(workspaceId, conversationId) {
    const [global, workspace, conversation] = await Promise.all([
      store.read('global'),
      workspaceId ? store.read('workspace', workspaceId) : Promise.resolve(undefined),
      conversationId ? store.read('conversation', conversationId) : Promise.resolve(undefined),
    ])
    return { global, workspace, conversation }
  }

  async function hiddenSkillNames(agent) {
    const scope = await resolveAgentScope(agent)
    const docs = await loadDocs(scope.workspaceId, scope.ignoreConversation ? undefined : scope.sessionId)
    const keys = new Set()
    for (const doc of [docs.global, docs.workspace, docs.conversation]) {
      if (doc) for (const key of Object.keys(doc.entries)) keys.add(key)
    }
    const hidden = new Set()
    for (const key of keys) {
      if (!key.startsWith('skill:')) continue
      if (!resolveEffective(key, docs).value) hidden.add(key.slice('skill:'.length))
    }
    return hidden
  }

  /**
   * Collect tool names without depending on the Agent's current restrictions.
   * tools.restrict() removes denied tools from getAll(agent), and its own
   * tools/change event can trigger another refresh. Reading the unscoped Host
   * registry as well keeps the deny computation stable across refreshes; the
   * scoped read adds Agent-own tools (including on-demand loads, which
   * restrict() does not filter).
   */
  function allToolNames(agent) {
    const names = new Set()
    for (const [tools, scope] of [[service('tools'), undefined], [getFrom(agent?.ctx, 'tools'), agent]]) {
      try {
        if (typeof tools?.getAll !== 'function') continue
        const all = scope === undefined ? tools.getAll() : tools.getAll(scope)
        if (Array.isArray(all)) for (const tool of all) if (typeof tool?.name === 'string') names.add(tool.name)
      } catch {}
    }
    return [...names]
  }

  async function readConnectorServers() {
    const connectors = service('connectors')
    if (typeof connectors?.watchServers !== 'function') return { available: false, servers: [] }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2500)
    timer.unref?.()
    try {
      let first
      for await (const frame of connectors.watchServers(controller.signal)) {
        first = frame
        break
      }
      if (!first?.available) return { available: false, servers: [] }
      const servers = []
      for (const server of first.servers ?? []) {
        if (typeof server?.id !== 'string' || typeof server?.name !== 'string') continue
        servers.push({
          id: server.id,
          name: server.name,
          state: server.state,
          ...(typeof server.error === 'string' ? { error: server.error } : {}),
          inherited: server.inherited === true,
        })
      }
      return { available: true, servers }
    } catch {
      return { available: false, servers: [] }
    } finally {
      clearTimeout(timer)
    }
  }

  function readRuntimeServers() {
    const manager = service('mcpManager')
    if (typeof manager?.list !== 'function') return []
    try {
      const views = manager.list()
      return Array.isArray(views) ? views.filter(view => typeof view?.name === 'string') : []
    } catch {
      return []
    }
  }

  async function buildMcpCatalog() {
    const runtime = readRuntimeServers()
    const connectorInfo = await readConnectorServers()
    const runtimeByName = new Map(runtime.map(view => [view.name, view]))
    const raw = []
    const added = new Set()
    if (connectorInfo.available) {
      for (const connector of connectorInfo.servers) {
        const view = runtimeByName.get(connector.name)
        raw.push({
          name: connector.name,
          key: mcpKey('connectors', connector.id),
          controllableSeed: true,
          adapter: 'connectors',
          stableId: connector.id,
          runtime: mcpRuntime(view, connector),
          runtimeView: view,
        })
        added.add(connector.name)
      }
    }
    for (const view of runtime) {
      if (added.has(view.name)) continue
      raw.push({
        name: view.name,
        key: mcpKey('runtime', view.name),
        controllableSeed: false,
        adapter: 'runtime',
        runtime: mcpRuntime(view, undefined),
        runtimeView: view,
      })
    }
    const names = raw.map(entry => entry.name)
    return raw.map(entry => {
      const ambiguous = isAmbiguousServerName(entry.name, names)
      const directGate = canUseDirectToolGate(entry.name, names)
      const controllable = entry.controllableSeed && directGate && !ambiguous
      return {
        ...entry,
        controllable,
        readOnlyReason: !entry.controllableSeed
          ? 'no-stable-identity'
          : ambiguous || !directGate
            ? 'ambiguous-server-name'
            : undefined,
        enforcement: controllable ? 'partial' : 'none',
        enforcementNote: controllable ? MCP_PARTIAL_NOTE : undefined,
      }
    }).sort((a, b) => a.name.localeCompare(b.name))
  }

  async function listAgentSkills(agent) {
    const header = getAgentHeader(agent)
    const cwd = header?.cwd
    const byName = new Map()
    const collect = result => {
      const list = Array.isArray(result) ? result : Array.isArray(result?.candidates) ? result.candidates : []
      for (const summary of list) {
        if (summary && typeof summary.name === 'string' && !byName.has(summary.name)) byName.set(summary.name, summary)
      }
    }
    try {
      collect(await ctx.skills.list({ scope: agent, ...(cwd ? { cwd } : {}) }))
    } catch {}
    const scoped = getFrom(agent?.ctx, 'skills')
    if (typeof scoped?.list === 'function') {
      try {
        collect(await scoped.list(cwd ? { cwd } : {}))
      } catch {}
    }
    return [...byName.values()]
  }

  async function safeScan(cwd) {
    try {
      return await scanSkills({
        home: envHome(),
        agentsHome: envAgentsHome(),
        ...(cwd ? { cwd } : {}),
      })
    } catch (error) {
      warn('Skill scan failed', error)
      return []
    }
  }

  async function collectSkillsForScope(scope) {
    const liveAgents = safeAgents(ctx)
    const scanned = []
    const official = []
    const addOfficial = summaries => {
      if (!Array.isArray(summaries)) return
      for (const summary of summaries) if (summary && typeof summary.name === 'string') official.push(summary)
    }

    if (scope.kind === 'global') {
      scanned.push(...await safeScan(undefined))
      for (const workspace of safeWorkspaces(ctx)) scanned.push(...await safeScan(workspace.path))
      for (const agent of liveAgents) addOfficial(await listAgentSkills(agent))
      try {
        const result = await ctx.skills.list({})
        addOfficial(Array.isArray(result) ? result : [])
      } catch {}
    } else if (scope.kind === 'workspace') {
      scanned.push(...await safeScan(scope.path))
      for (const agent of liveAgents) {
        const agentScope = await resolveAgentScope(agent)
        if (agentScope.workspaceId === scope.id) addOfficial(await listAgentSkills(agent))
      }
      try {
        const result = await ctx.skills.list({ ...(scope.path ? { cwd: scope.path } : {}) })
        addOfficial(Array.isArray(result) ? result : [])
      } catch {}
    } else {
      const cwd = scope.header?.cwd
      scanned.push(...await safeScan(cwd))
      const agent = liveAgents.find(item => item.id === scope.requestedSessionId)
        ?? liveAgents.find(item => item.id === scope.id)
      if (agent) addOfficial(await listAgentSkills(agent))
      try {
        const result = await ctx.skills.list({ scope: agent, ...(cwd ? { cwd } : {}) })
        addOfficial(Array.isArray(result) ? result : [])
      } catch {}
    }

    const scannedWinners = pickWinningSkills(scanned)
    const officialByName = new Map()
    for (const summary of official) {
      if (!officialByName.has(summary.name)) officialByName.set(summary.name, summary)
    }
    const names = new Set([...scannedWinners.keys(), ...officialByName.keys()])
    return [...names].sort().map(name => {
      const local = scannedWinners.get(name)
      const summary = officialByName.get(name)
      const controllable = Boolean(local)
      const source = summary?.source ?? local?.source ?? 'runtime'
      const provider = summary?.provider ?? (local ? 'filesystem' : 'unknown')
      return {
        key: skillKey(name),
        kind: 'skill',
        name,
        description: summary?.description ?? local?.description ?? '',
        source,
        sourceLabel: skillSourceLabel(source, provider),
        provider,
        controllable,
        enforcement: controllable ? 'file-provider-shadow' : 'none',
        ...(controllable ? {} : { readOnlyReason: 'source-not-covered' }),
      }
    })
  }

  async function buildInventory(scope) {
    const policyKind = scope.kind === 'session' ? 'conversation' : scope.kind
    const ignoreConversation = policyKind === 'conversation' && scope.ignoreConversation === true
    const docs = await loadDocs(scope.workspaceId, policyKind === 'conversation' && !ignoreConversation ? scope.id : undefined)
    const currentDoc = policyKind === 'global'
      ? docs.global
      : policyKind === 'workspace'
        ? docs.workspace
        : ignoreConversation
          ? (docs.workspace ?? docs.global)
          : docs.conversation
    const countsMaybe = scope.kind === 'global' ? await store.counts() : undefined

    const skills = await collectSkillsForScope(scope)
    const mcpCatalog = await buildMcpCatalog()
    const mcp = mcpCatalog.map(entry => ({
      key: entry.key,
      kind: 'mcp',
      name: entry.name,
      description: `MCP 服务 · ${entry.runtime.label}${entry.runtime.toolCount !== undefined ? ` · ${entry.runtime.toolCount} 个工具` : ''}`,
      source: entry.adapter,
      sourceLabel: entry.adapter === 'connectors' ? 'Profile MCP' : '运行期注册',
      provider: 'mcpManager',
      controllable: entry.controllable,
      enforcement: entry.enforcement,
      enforcementNote: entry.enforcementNote,
      runtime: entry.runtime,
      ...(entry.readOnlyReason ? { readOnlyReason: entry.readOnlyReason } : {}),
    }))

    const items = []
    for (const base of [...skills, ...mcp]) {
      const resolved = resolveEffective(base.key, docs)
      let decision
      let inheritTarget = null
      let inheritValue = null
      if (scope.kind === 'global') {
        decision = resolved.layers.global
      } else if (scope.kind === 'workspace') {
        decision = resolved.layers.workspace
        inheritTarget = 'global'
        inheritValue = resolved.layers.global
      } else {
        decision = resolved.layers.conversation
        if (docs.workspace) {
          inheritTarget = 'workspace'
          inheritValue = resolved.layers.workspace ?? resolved.layers.global
        } else {
          inheritTarget = 'global'
          inheritValue = resolved.layers.global
        }
      }
      const controllable = base.controllable === true
      const item = {
        ...base,
        decision,
        inheritTarget,
        inheritValue,
        effective: controllable ? resolved.value : null,
        effectiveSource: controllable ? resolved.source : null,
        layers: resolved.layers,
        canEdit: !scope.readOnly && controllable,
      }
      if (scope.kind === 'global' && countsMaybe) {
        item.overrideCounts = {
          workspaces: countsMaybe.workspace(base.key),
          conversations: countsMaybe.conversation(base.key),
        }
      }
      items.push(item)
    }
    items.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'skill' ? -1 : 1
      if (a.controllable !== b.controllable) return a.controllable ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    return {
      scope: {
        kind: scope.kind,
        id: scope.id ?? null,
        title: scope.title,
        ...(scope.path ? { path: scope.path } : {}),
        revision: currentDoc?.revision ?? 0,
        readOnly: scope.readOnly === true,
        ...(scope.followsParent ? { followsParent: true } : {}),
        readOnlyReason: scope.readOnlyReason,
      },
      capabilities: {
        skill: {
          mode: 'file-provider-shadow',
          note: '仅本地文件来源可控制；内置、运行时或未覆盖来源为只读',
        },
        mcp: {
          mode: 'direct-tools-only',
          full: false,
          note: MCP_PARTIAL_NOTE,
        },
      },
      items,
      counts: {
        skills: items.filter(item => item.kind === 'skill').length,
        mcp: items.filter(item => item.kind === 'mcp').length,
      },
    }
  }

  async function resolveScope(kind, id) {
    if (kind === 'global') {
      return { kind: 'global', title: '全局', readOnly: false }
    }
    if (kind === 'workspace') {
      if (typeof id !== 'string' || id === '') throw new PolicyError('scope-required', 'workspace id is required')
      const workspace = ctx.workspaceRegistry.get(id)
      if (!workspace) throw new PolicyError('workspace-not-found', 'workspace not found', 404)
      return {
        kind: 'workspace',
        id: workspace.id,
        workspaceId: workspace.id,
        title: workspace.title || workspace.path,
        path: workspace.path,
        readOnly: false,
      }
    }
    if (kind === 'session') {
      if (typeof id !== 'string' || id === '') throw new PolicyError('scope-required', 'session id is required')
      const requested = await resolveLogicalSession(id, getHeader)
      const viewHeader = requested.header ?? requested.fallbackHeader
      if (!viewHeader) throw new PolicyError('session-not-found', 'session not found', 404)
      let workspace = await workspaceForSession(requested.sessionId)
      if (!workspace && requested.fallbackHeader && requested.followsParent && requested.unresolvedParent) {
        workspace = await workspaceForSession(requested.fallbackHeader.id)
      }
      return {
        kind: 'session',
        id: requested.sessionId,
        requestedSessionId: id,
        title: '本对话',
        workspaceId: workspace?.id,
        header: viewHeader,
        followsParent: requested.followsParent,
        readOnly: requested.followsParent,
        readOnlyReason: requested.followsParent ? 'child-conversation' : undefined,
        ignoreConversation: requested.unresolvedParent === true,
        ...(requested.unresolvedParent ? { unresolvedParent: true } : {}),
      }
    }
    throw new PolicyError('invalid-scope', `unknown scope ${String(kind)}`)
  }

  function policyScopeKind(scope) {
    return scope.kind === 'session' ? 'conversation' : scope.kind
  }

  function policyScopeId(scope) {
    return scope.kind === 'global' ? undefined : scope.id
  }

  async function handleInventory(req, res) {
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' })
      res.end()
      return
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const kind = url.searchParams.get('kind') ?? 'global'
      const id = url.searchParams.get('id') ?? undefined
      const scope = await resolveScope(kind, id)
      responseJson(res, 200, await buildInventory(scope))
    } catch (error) {
      sendError(res, error)
    }
  }

  async function handleDecision(req, res) {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' })
      res.end()
      return
    }
    if (req.headers['x-dsh-capability-manager'] !== '1') {
      responseJson(res, 403, { error: 'missing-capability-manager-header' })
      return
    }
    try {
      const body = await readJson(req)
      const kind = body.kind
      const id = typeof body.id === 'string' && body.id !== '' ? body.id : undefined
      const key = body.capabilityKey
      const value = body.value
      const expectedRevision = body.expectedRevision
      if (typeof key !== 'string' || !isCapabilityKey(key)) {
        throw new PolicyError('invalid-capability', 'invalid capability key')
      }
      if (value !== null && typeof value !== 'boolean') {
        throw new PolicyError('invalid-decision', 'value must be true, false or null')
      }
      if (kind === 'global' && value === null) {
        throw new PolicyError('invalid-decision', 'global decisions cannot inherit')
      }
      const scope = await resolveScope(kind, id)
      if (scope.readOnly) throw new PolicyError('scope-read-only', 'child conversations inherit their parent conversation')

      const policyKind = policyScopeKind(scope)
      const policyId = policyScopeId(scope)
      const currentDoc = await store.read(policyKind, policyId)
      const inventory = await buildInventory(scope)
      const item = inventory.items.find(candidate => candidate.key === key)
      const existsAtThisScope = Object.hasOwn(currentDoc.entries, key)
      if (value !== null) {
        if (!item) throw new PolicyError('capability-not-found', 'capability is not present in this scope', 404)
        if (!item.controllable) throw new PolicyError('capability-read-only', 'this capability source is not controllable')
      } else if (!existsAtThisScope) {
        throw new PolicyError('decision-not-found', 'there is no override to remove at this scope', 404)
      }
      const result = await store.set(policyKind, policyId, key, value, expectedRevision)
      if (result.changed) {
        invalidateSkillControls()
        if (key.startsWith('skill:')) {
          // dsh-client-ui-skill caches skills/list per Session and clears those
          // caches on this forwarded Host event. Without it, restoring a Skill
          // could not bring it back to an already-open '/' menu.
          try {
            ctx.emit?.('plugin-manager/changed', { reason: 'plugin' })
          } catch {}
        }
        await queueMcpRefresh()
      }
      responseJson(res, 200, { ok: true, changed: result.changed, revision: result.revision })
    } catch (error) {
      sendError(res, error)
    }
  }

  async function handleReset(req, res) {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' })
      res.end()
      return
    }
    if (req.headers['x-dsh-capability-manager'] !== '1') {
      responseJson(res, 403, { error: 'missing-capability-manager-header' })
      return
    }
    try {
      const body = await readJson(req)
      if (body.kind !== 'global' && body.kind !== 'workspace' && body.kind !== 'session') {
        throw new PolicyError('invalid-scope', 'invalid scope kind')
      }
      const id = typeof body.id === 'string' && body.id !== '' ? body.id : undefined
      const scope = await resolveScope(body.kind, id)
      if (scope.readOnly) throw new PolicyError('scope-read-only', 'child conversations inherit their parent conversation')
      const kind = policyScopeKind(scope)
      const scopeId = policyScopeId(scope)
      const result = await store.resetCorrupt(kind, scopeId)
      invalidateSkillControls()
      try {
        ctx.emit?.('plugin-manager/changed', { reason: 'plugin' })
      } catch {}
      await queueMcpRefresh()
      responseJson(res, 200, { ok: true, changed: result.changed, revision: result.revision })
    } catch (error) {
      sendError(res, error)
    }
  }

  function sendError(res, error) {
    if (res.headersSent) return
    if (error instanceof PolicyConflictError) {
      responseJson(res, 409, { error: error.code, message: error.message, revision: error.revision })
      return
    }
    if (error instanceof PolicyError) {
      responseJson(res, error.status, { error: error.code, message: error.message })
      return
    }
    warn('request failed', error)
    responseJson(res, 500, { error: 'internal', message: error instanceof Error ? error.message : String(error) })
  }

  function invalidateSkillControls() {
    for (const control of [...skillControls]) {
      try {
        control.invalidate()
      } catch {}
    }
  }

  function registerSkillGate(state) {
    const agentSkills = getFrom(state.agent?.ctx, 'skills')
    if (typeof agentSkills?.registerProvider !== 'function') return
    try {
      state.skillDispose = agentSkills.registerProvider((control) => {
        state.skillControl = control
        skillControls.add(control)
        return new GateSkillProvider({
          home: envHome(),
          agentsHome: envAgentsHome(),
          cwd: getAgentCwd(state.agent),
          getHiddenNames: async () => hiddenSkillNames(state.agent),
          logger: { warn: (...args) => warn(...args) },
        })
      })
    } catch (error) {
      warn('Skill provider registration failed for an agent', error)
    }
  }

  function mcpGuard(state, exec) {
    const owner = attributeToolName(exec?.name, state.serverNames)
    if (owner !== undefined && state.hiddenServers.has(owner)) {
      return `MCP server "${owner}" is hidden by Capability Manager for this scope.`
    }
    return undefined
  }

  async function refreshAgentMcp(state, catalog) {
    if (disposed || !agentStates.has(state.agent)) return
    const toolsService = getFrom(state.agent?.ctx, 'tools')
    if (typeof toolsService?.restrict !== 'function') return
    const serverNames = catalog.map(entry => entry.name)
    const gateable = catalog.filter(entry => entry.controllable)
    let hidden = new Set()
    try {
      const scope = await resolveAgentScope(state.agent)
      const docs = await loadDocs(scope.workspaceId, scope.ignoreConversation ? undefined : scope.sessionId)
      for (const entry of gateable) {
        if (!resolveEffective(entry.key, docs).value) hidden.add(entry.name)
      }
    } catch (error) {
      warn('MCP policy read failed; failing closed for locally controllable servers', error)
      hidden = new Set(gateable.map(entry => entry.name))
    }
    const toolNames = allToolNames(state.agent)
    const deny = computeDeniedTools(toolNames, [...hidden], serverNames)
    const signature = JSON.stringify({ hidden: [...hidden].sort(), deny })
    if (signature === state.mcpSignature) return
    state.mcpSignature = signature
    state.serverNames = serverNames
    state.hiddenServers = hidden
    try {
      state.restrictDispose?.()
    } catch {}
    state.restrictDispose = undefined
    if (deny.length > 0) {
      try {
        state.restrictDispose = toolsService.restrict({ deny })
      } catch (error) {
        warn('could not apply MCP tool restriction', error)
      }
    }
  }

  async function refreshAllMcp() {
    if (disposed) return
    const catalog = await buildMcpCatalog()
    for (const state of [...agentStates.values()]) {
      await refreshAgentMcp(state, catalog)
    }
  }

  function queueMcpRefresh() {
    mcpQueue = mcpQueue.then(() => refreshAllMcp()).catch(error => warn('MCP refresh failed', error))
    return mcpQueue
  }

  function setupAgent(agent) {
    if (disposed || !agent || agentStates.has(agent)) return
    const state = {
      agent,
      skillControl: undefined,
      skillDispose: undefined,
      guardDispose: undefined,
      restrictDispose: undefined,
      mcpSignature: undefined,
      serverNames: [],
      hiddenServers: new Set(),
    }
    agentStates.set(agent, state)
    registerSkillGate(state)
    const agentTools = getFrom(agent.ctx, 'tools')
    if (typeof agentTools?.guard === 'function') {
      try {
        state.guardDispose = agentTools.guard(exec => mcpGuard(state, exec))
      } catch (error) {
        warn('MCP guard registration failed for an agent', error)
      }
    }
    queueMcpRefresh()
  }

  function cleanupAgent(agent) {
    const state = agentStates.get(agent)
    if (!state) return
    agentStates.delete(agent)
    if (state.skillControl) skillControls.delete(state.skillControl)
    for (const dispose of [state.restrictDispose, state.guardDispose, state.skillDispose]) {
      try {
        dispose?.()
      } catch {}
    }
    state.restrictDispose = undefined
    state.guardDispose = undefined
    state.skillDispose = undefined
  }

  function cleanupAllAgents() {
    for (const agent of [...agentStates.keys()]) cleanupAgent(agent)
  }

  ctx.effect(() => {
    const disposers = [
      ctx.webServer.register({ kind: 'exact', path: API.inventory, auth: 'required', handler: (req, res) => { void handleInventory(req, res) } }),
      ctx.webServer.register({ kind: 'exact', path: API.decision, auth: 'required', handler: (req, res) => { void handleDecision(req, res) } }),
      ctx.webServer.register({ kind: 'exact', path: API.reset, auth: 'required', handler: (req, res) => { void handleReset(req, res) } }),
      ctx.webServer.register({
        kind: 'exact',
        path: API.health,
        auth: 'required',
        handler: (req, res) => {
          if (req.method !== 'GET') {
            res.writeHead(405, { allow: 'GET' })
            res.end()
            return
          }
          responseJson(res, 200, { ok: true, name, version: '0.2.0' })
        },
      }),
    ]
    return () => {
      for (const dispose of disposers) {
        try {
          dispose?.()
        } catch {}
      }
    }
  }, 'capability-manager: routes')

  ctx.effect(() => {
    const offs = []
    const listen = (event, listener) => {
      try {
        const off = ctx.on(event, listener)
        if (typeof off === 'function') offs.push(off)
      } catch (error) {
        warn(`could not subscribe to ${event}`, error)
      }
    }
    listen('agent/created', payload => {
      if (payload?.agent) setupAgent(payload.agent)
    })
    listen('agent/disposed', payload => {
      if (payload?.agent) cleanupAgent(payload.agent)
    })
    listen('tools/change', () => { void queueMcpRefresh() })
    listen('mcp-manager/status', () => { void queueMcpRefresh() })
    listen('plugin-manager/changed', () => { void queueMcpRefresh() })
    for (const agent of safeAgents(ctx)) setupAgent(agent)
    return () => {
      for (const off of offs) {
        try {
          off()
        } catch {}
      }
      cleanupAllAgents()
    }
  }, 'capability-manager: agent lifecycle')

  ctx.effect(() => () => {
    disposed = true
  }, 'capability-manager: disposed marker')
}

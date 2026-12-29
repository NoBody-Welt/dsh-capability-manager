import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve } from 'node:path'
import z from '@deepseek-ai/schemastery'
import {
  PolicyConflictError,
  PolicyError,
  PolicyStore,
  entryModeOf,
  holdValueOf,
  isCapabilityKey,
  isPinnedEntry,
  mcpKey,
  migrateLegacyDataHome,
  pinnedValueOf,
  resolveCapability,
  resolveLogicalSession,
  skillKey,
} from './core.js'
import {
  GateSkillProvider,
  getSkillRoots,
  pickWinningSkills,
  scanSkills,
  skillSourceLabel,
} from './skills.js'
import {
  attributeToolName,
  canUseDirectToolGate,
  computeDeniedTools,
  isAmbiguousServerName,
} from './mcp.js'
import { attachCatalogSurfaceReplace } from './catalog.js'
import {
  digestBuffer,
  preserveOriginalTextShape,
  readSkillSource,
  targetIdForPath,
  writeSkillSourceAtomic,
} from './skill-documents.js'
import { MAX_SKILL_BYTES, validateSkillEditText } from './skill-format.js'
import {
  McpConfigError,
  applyMcpEditToDraft,
  editableMcpFields,
  summarizeMcpConfig,
} from './mcp-config.js'

export const name = 'capability-manager'
export const inject = ['webServer', 'skills', 'tools', 'agents', 'sessions', 'workspaceRegistry']
export const Config = z.object({
  autoSync: z.boolean().default(true).description('自动同步：将上级的值自动同步到未锚定的下级；已锚定的项由本层决定，不会被覆盖。').volatile(),
})

export const API = Object.freeze({
  inventory: '/api/capability-manager/inventory',
  hiddenSkills: '/api/capability-manager/hidden-skills',
  decision: '/api/capability-manager/decision',
  reset: '/api/capability-manager/reset',
  health: '/api/capability-manager/health',
  detail: '/api/capability-manager/detail',
  skillContent: '/api/capability-manager/skill-content',
  mcpConfig: '/api/capability-manager/mcp-config',
  openLocation: '/api/capability-manager/open-location',
  sync: '/api/capability-manager/sync',
})

const MAX_BODY_BYTES = 64 * 1024
const MAX_CONTENT_BODY_BYTES = 4 * 1024 * 1024
const MAX_MCP_CONFIG_BODY_BYTES = 512 * 1024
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

/**
 * Directories a workspace owns in DSH 0.4+. A workspace no longer carries a
 * single `path`; its default environment lists every directory it can work in.
 * The first directory is the main directory used for new Sessions.
 */
function workspaceEnvironmentDirectories(ctx, workspace) {
  try {
    const environments = getFrom(ctx, 'workspaceRegistry')?.environments
    if (typeof environments?.get !== 'function' || typeof workspace?.defaultEnvironmentId !== 'string') return []
    const environment = environments.get(workspace.defaultEnvironmentId)
    if (!environment || !Array.isArray(environment.resources)) return []
    const directories = []
    for (const resource of environment.resources) {
      if (resource?.kind === 'dir' && typeof resource.path === 'string' && resource.path !== '') {
        directories.push(resource.path)
      }
    }
    return directories
  } catch {
    return []
  }
}

function workspaceContextsForDirectories(title, directories) {
  if (directories.length === 0) return [{ label: `工作区：${title}`, cwd: undefined }]
  const names = directories.map(directory => basename(directory) || directory)
  return directories.map((directory, index) => ({
    label: directories.length === 1
      ? `工作区：${title}`
      : `工作区：${title}（${names.filter(name => name === names[index]).length > 1 ? directory : names[index]}）`,
    cwd: directory,
  }))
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

async function readJson(req, limit = MAX_BODY_BYTES) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > limit) throw new PolicyError('body-too-large', 'request body is too large', 413)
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

function readConfigBoolean(value, fallback = true) {
  if (typeof value === 'boolean') return value
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      const current = value.get()
      return typeof current === 'boolean' ? current : fallback
    } catch {
      return fallback
    }
  }
  return typeof value === 'boolean' ? value : fallback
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
  let globalSkillControl
  let mcpRefreshDirty = false
  let mcpRefreshRunning = false
  let mcpRefreshScheduled = false
  let mcpRefreshWaiters = []
  let internalToolsChangeDepth = 0
  let internalPluginChangeDepth = 0
  let disposed = false
  let autoSyncState = readConfigBoolean(ctx.fiber?.effectiveConfig?.autoSync ?? config?.autoSync, true)
  let autoSyncTransition = Promise.resolve()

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

  function getWorkingDirectory(session, header) {
    if (session) {
      try {
        const workingDirectory = service('workingDirectory')
        if (typeof workingDirectory?.get === 'function') {
          const cwd = workingDirectory.get(session)
          if (typeof cwd === 'string' && cwd !== '') return cwd
        }
      } catch {}
    }
    return typeof header?.cwd === 'string' ? header.cwd : undefined
  }

  function getLiveSession(id) {
    if (typeof id !== 'string' || id === '') return undefined
    try {
      return ctx.sessions.get(id)
    } catch {
      return undefined
    }
  }

  function getAgentCwd(agent) {
    const header = getAgentHeader(agent)
    return getWorkingDirectory(getLiveSession(agent?.id) ?? agent?.session, header)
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
      cwd: getAgentCwd(agent),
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

  /** Conversation layer that applies to this inventory/decision target. */
  function conversationIdForScope(scope) {
    return scope.kind === 'session' && scope.ignoreConversation !== true ? scope.id : undefined
  }

  /**
   * Degradation applies to the whole resolved chain: a damaged global/workspace
   * document makes every scope that reads it read-only until it recovers.
   * Call after the relevant documents have been read so the store has observed
   * any failed read.
   */
  function degradedForScope(scope) {
    try {
      const policyKind = scope.kind === 'session' ? 'conversation' : scope.kind
      const candidates = [store.degraded('global')]
      if (scope.workspaceId) candidates.push(store.degraded('workspace', scope.workspaceId))
      if (policyKind === 'conversation' && conversationIdForScope(scope) !== undefined) {
        candidates.push(store.degraded('conversation', scope.id))
      }
      return candidates.find(Boolean)
    } catch {
      return undefined
    }
  }

  async function hiddenSkillNames(agent) {
    await ensureAutoSyncState()
    const scope = await resolveAgentScope(agent)
    const docs = await loadDocs(scope.workspaceId, scope.ignoreConversation ? undefined : scope.sessionId)
    const keys = new Set()
    for (const doc of [docs.global, docs.workspace, docs.conversation]) {
      if (doc) for (const key of Object.keys(doc.entries)) keys.add(key)
    }
    const hidden = new Set()
    for (const key of keys) {
      if (!key.startsWith('skill:')) continue
      if (!resolveCapability(key, docs, { autoSync: autoSyncState }).value) hidden.add(key.slice('skill:'.length))
    }
    return hidden
  }

  /**
   * Lightweight replacement for the full session inventory used by the `/`
   * client filter. It only needs the locally controllable Skill names whose
   * effective policy is off; no official Skill listing, descriptions, counts
   * or MCP catalog are involved.
   */
  async function hiddenSkillsForScope(scope) {
    await ensureAutoSyncState()
    const docs = await loadDocs(scope.workspaceId, conversationIdForScope(scope))
    const scanned = []
    if (scope.kind === 'global') {
      scanned.push(...await safeScan(undefined))
      for (const workspace of safeWorkspaces(ctx)) {
        for (const directory of workspaceEnvironmentDirectories(ctx, workspace)) scanned.push(...await safeScan(directory))
      }
    } else if (scope.kind === 'workspace') {
      for (const directory of scope.paths ?? []) scanned.push(...await safeScan(directory))
    } else {
      scanned.push(...await safeScan(scope.cwd))
    }
    const names = []
    for (const name of pickWinningSkills(scanned).keys()) {
      if (!resolveCapability(skillKey(name), docs, { autoSync: autoSyncState }).value) names.push(name)
    }
    return names.sort()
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
    if (typeof connectors?.watchServers !== 'function') return { available: false, servers: [], revision: undefined }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 2500)
    timer.unref?.()
    try {
      let first
      for await (const frame of connectors.watchServers(controller.signal)) {
        first = frame
        break
      }
      if (!first?.available) return { available: false, servers: [], revision: undefined }
      const servers = []
      for (const server of first.servers ?? []) {
        if (typeof server?.id !== 'string' || typeof server?.name !== 'string') continue
        servers.push({
          id: server.id,
          name: server.name,
          state: server.state,
          ...(typeof server.error === 'string' ? { error: server.error } : {}),
          inherited: server.inherited === true,
          ...(typeof server.raw === 'object' && server.raw !== null && !Array.isArray(server.raw) ? { raw: server.raw } : {}),
        })
      }
      return { available: true, servers, revision: typeof first.revision === 'string' ? first.revision : undefined }
    } catch {
      return { available: false, servers: [], revision: undefined }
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
          rowState: connector.state,
          inherited: connector.inherited === true,
          ...(connector.raw !== undefined ? { raw: connector.raw } : {}),
          connectorRevision: connectorInfo.revision,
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
        rowState: undefined,
        inherited: false,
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
    const cwd = getAgentCwd(agent)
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
      for (const workspace of safeWorkspaces(ctx)) {
        for (const directory of workspaceEnvironmentDirectories(ctx, workspace)) scanned.push(...await safeScan(directory))
      }
      for (const agent of liveAgents) addOfficial(await listAgentSkills(agent))
      try {
        const result = await ctx.skills.list({})
        addOfficial(Array.isArray(result) ? result : [])
      } catch {}
    } else if (scope.kind === 'workspace') {
      const directories = scope.paths ?? []
      for (const directory of directories) scanned.push(...await safeScan(directory))
      for (const agent of liveAgents) {
        const agentScope = await resolveAgentScope(agent)
        if (agentScope.workspaceId === scope.id) addOfficial(await listAgentSkills(agent))
      }
      const officialContexts = directories.length > 0 ? directories : [undefined]
      for (const directory of officialContexts) {
        try {
          const result = await ctx.skills.list(directory ? { cwd: directory } : {})
          addOfficial(Array.isArray(result) ? result : [])
        } catch {}
      }
    } else {
      const cwd = scope.cwd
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
      const provider = local ? 'filesystem' : summary?.provider ?? 'unknown'
      return {
        key: skillKey(name),
        kind: 'skill',
        name,
        description: summary?.description ?? local?.description ?? '',
        source,
        sourceLabel: skillSourceLabel(source, provider),
        provider,
        controllable,
        invocation: local?.invocation ?? summary?.invocation ?? undefined,
        enforcement: controllable ? 'file-provider-shadow' : 'none',
        ...(controllable ? {} : { readOnlyReason: 'source-not-covered' }),
      }
    })
  }

  async function buildInventory(scope, options = {}) {
    await ensureAutoSyncState()
    const kinds = options.kinds
    const needSkills = kinds === undefined || kinds.has('skill')
    const needMcp = kinds === undefined || kinds.has('mcp')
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
    const degradation = degradedForScope(scope)
    const countsMaybe = kinds === undefined && scope.kind === 'global' ? await store.counts() : undefined

    const skills = needSkills ? await collectSkillsForScope(scope) : []
    const mcpCatalog = needMcp ? await buildMcpCatalog() : []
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
      const resolved = resolveCapability(base.key, docs, { autoSync: autoSyncState })
      let decision
      let inheritTarget = null
      let inheritValue = null
      if (scope.kind === 'global') {
        decision = resolved.layers.global
      } else if (scope.kind === 'workspace') {
        decision = pinnedValueOf(docs.workspace, base.key)
        inheritTarget = 'global'
        inheritValue = resolved.layers.global
      } else {
        decision = ignoreConversation ? null : pinnedValueOf(docs.conversation, base.key)
        if (docs.workspace) {
          inheritTarget = 'workspace'
          inheritValue = resolved.parentValue
        } else {
          inheritTarget = 'global'
          inheritValue = resolved.layers.global
        }
      }
      const controllable = base.controllable === true
      const mode = scope.kind === 'global'
        ? 'root'
        : scope.kind === 'workspace'
          ? resolved.states.workspace
          : ignoreConversation
            ? resolved.states.workspace
            : resolved.states.conversation
      const item = {
        ...base,
        decision,
        mode,
        inheritTarget,
        inheritValue,
        effective: controllable ? resolved.value : null,
        effectiveSource: controllable ? resolved.source : null,
        layers: resolved.layers,
        holdValue: scope.kind === 'workspace'
          ? holdValueOf(docs.workspace, base.key)
          : scope.kind === 'session'
            ? (ignoreConversation ? null : holdValueOf(docs.conversation, base.key))
            : null,
        canEdit: !scope.readOnly && degradation === undefined && controllable,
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
        ...(scope.paths ? { paths: scope.paths } : {}),
        ...(scope.cwd ? { cwd: scope.cwd } : {}),
        revision: currentDoc?.revision ?? 0,
        readOnly: scope.readOnly === true,
        ...(scope.followsParent ? { followsParent: true } : {}),
        readOnlyReason: scope.readOnlyReason,
        ...(degradation === undefined ? {} : {
          degraded: true,
          degradedScope: degradation.scope,
          degradedCode: degradation.code,
          degradedMessage: degradation.message,
        }),
      },
      settings: { autoSync: autoSyncState },
      autoSync: autoSyncState,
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

  function skillContextsForScope(scope) {
    if (scope.kind === 'global') {
      const contexts = [{ label: '用户目录', cwd: undefined }]
      for (const workspace of safeWorkspaces(ctx)) {
        const directories = workspaceEnvironmentDirectories(ctx, workspace)
        contexts.push(...workspaceContextsForDirectories(workspace.title || directories[0] || workspace.id, directories))
      }
      return contexts
    }
    if (scope.kind === 'workspace') {
      const directories = scope.paths ?? []
      return workspaceContextsForDirectories(scope.title || directories[0] || scope.id, directories)
    }
    return [{ label: '当前对话', cwd: scope.cwd }]
  }

  async function realSkillRoots(contexts) {
    const roots = new Set()
    for (const context of contexts) {
      let configured
      try {
        configured = await getSkillRoots({
          home: envHome(),
          agentsHome: envAgentsHome(),
          ...(context.cwd ? { cwd: context.cwd } : {}),
        })
      } catch {
        continue
      }
      for (const root of configured) {
        try {
          roots.add(await fs.realpath(root.base))
        } catch {}
      }
    }
    return [...roots]
  }

  function pathInside(candidate, root) {
    const rel = relative(root, candidate)
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
  }

  async function collectSkillTargets(scope, name) {
    const contexts = skillContextsForScope(scope)
    const realRoots = await realSkillRoots(contexts)
    const targets = new Map()
    const scannedByContext = []
    for (const context of contexts) {
      scannedByContext.push({ context, scanned: await safeScan(context.cwd) })
    }
    const winners = pickWinningSkills(scannedByContext.flatMap(entry => entry.scanned))
    for (const { context, scanned } of scannedByContext) {
      const named = scanned.filter(candidate => candidate.name === name)
      const winner = winners.get(name)
      for (const candidate of named) {
        let realPath
        try {
          realPath = await fs.realpath(candidate.path)
          const info = await fs.stat(realPath)
          if (!info.isFile()) continue
        } catch {
          continue
        }
        if (!realRoots.some(root => pathInside(realPath, root))) continue
        const targetId = targetIdForPath(realPath)
        let target = targets.get(targetId)
        if (!target) {
          target = {
            targetId,
            path: realPath,
            source: candidate.source,
            sourceLabel: skillSourceLabel(candidate.source, 'filesystem'),
            provider: 'filesystem',
            locations: [],
            effective: false,
            writable: false,
          }
          targets.set(targetId, target)
        }
        if (!target.locations.includes(context.label)) target.locations.push(context.label)
        const wins = scope.kind === 'global' || (winner && resolve(winner.path) === resolve(candidate.path))
        if (wins) target.effective = true
      }
    }
    return [...targets.values()].map(target => ({
      ...target,
      writable: target.effective && scope.readOnly !== true,
      ...(scope.readOnly === true
        ? { reason: 'conversation-read-only' }
        : target.effective
          ? {}
          : { reason: 'shadowed-in-scope' }),
    }))
  }

  function defaultSkillTargetId(scope, targets) {
    if (targets.length === 0) return null
    if (scope.kind === 'global') return targets.length === 1 ? targets[0].targetId : null
    return targets.find(target => target.effective)?.targetId ?? null
  }

  function desktopActionsForHost() {
    const desktop = service('desktopFiles')
    if (!desktop || typeof desktop.open !== 'function') {
      return { canOpen: false, canReveal: false, fileManager: null }
    }
    let canOpen = false
    let info
    try {
      canOpen = typeof desktop.canOpen === 'function' ? desktop.canOpen() === true : false
    } catch {}
    try {
      info = typeof desktop.hostDesktop === 'function' ? desktop.hostDesktop() : undefined
    } catch {}
    const fileManager = typeof info?.fileManager === 'string' ? info.fileManager : null
    return {
      canOpen,
      canReveal: canOpen && fileManager !== null,
      fileManager,
      ...(typeof info?.name === 'string' && info.name !== '' ? { hostName: info.name } : {}),
    }
  }

  async function readOnlySkillDefinition(scope, name) {
    if (typeof ctx.skills?.get !== 'function') return undefined
    const options = {}
    if (scope.kind === 'workspace') {
      for (const directory of scope.paths ?? []) {
        try {
          const definition = await ctx.skills.get(name, { cwd: directory })
          if (definition) return definition
        } catch {}
      }
      try {
        return await ctx.skills.get(name, {})
      } catch {
        return undefined
      }
    }
    if (scope.kind === 'session') {
      const agent = safeAgents(ctx).find(candidate => candidate.id === scope.requestedSessionId)
        ?? safeAgents(ctx).find(candidate => candidate.id === scope.id)
      if (agent) options.scope = agent
      if (scope.cwd) options.cwd = scope.cwd
    }
    try {
      return await ctx.skills.get(name, options)
    } catch {
      return undefined
    }
  }

  function publicSkillTarget(target) {
    return {
      targetId: target.targetId,
      path: target.path,
      source: target.source,
      sourceLabel: target.sourceLabel,
      provider: target.provider,
      locations: [...target.locations],
      effective: target.effective,
      writable: target.writable,
      ...(target.reason ? { reason: target.reason } : {}),
    }
  }

  async function buildSkillDetail(scope, item, requestedTargetId) {
    const targets = await collectSkillTargets(scope, item.name)
    let selected
    if (typeof requestedTargetId === 'string' && requestedTargetId !== '') {
      selected = targets.find(target => target.targetId === requestedTargetId)
      if (!selected) throw new PolicyError('target-not-found', 'the requested Skill file target is no longer available', 404)
    } else {
      const defaultId = defaultSkillTargetId(scope, targets)
      selected = defaultId ? targets.find(target => target.targetId === defaultId) : undefined
    }
    let document
    let documentError
    let invocation = item.invocation
    if (selected) {
      try {
        const source = await readSkillSource(selected.path)
        const parsed = validateSkillEditText(source.content, item.name)
        document = {
          targetId: selected.targetId,
          format: 'markdown',
          content: source.content,
          sha256: source.sha256,
          size: source.size,
          eol: source.eol,
          bom: source.bom,
          ...('value' in parsed ? { invocation: parsed.value.invocation } : {}),
        }
        if (!invocation && 'value' in parsed) invocation = parsed.value.invocation
      } catch (error) {
        documentError = error instanceof Error ? error.message : String(error)
      }
    } else if (targets.length === 0) {
      const definition = await readOnlySkillDefinition(scope, item.name)
      if (definition && typeof definition.content === 'string') {
        document = {
          targetId: null,
          format: 'markdown',
          content: definition.content,
          size: Buffer.byteLength(definition.content, 'utf8'),
          readOnly: true,
        }
        invocation = definition.invocation ?? invocation
      }
    }
    return {
      kind: 'skill',
      capabilityKey: item.key,
      name: item.name,
      description: item.description,
      source: item.source,
      sourceLabel: item.sourceLabel,
      provider: item.provider,
      controllable: item.controllable,
      ...(item.readOnlyReason ? { readOnlyReason: item.readOnlyReason } : {}),
      invocation: invocation ?? null,
      targets: targets.map(publicSkillTarget),
      selectedTargetId: selected?.targetId ?? null,
      fileActions: desktopActionsForHost(),
      ...(document ? { document } : {}),
      ...(documentError ? { documentError } : {}),
    }
  }

  function buildMcpDetail(scope, item, entry, forEdit) {
    const connectors = service('connectors')
    const rawReadable = entry.adapter === 'connectors'
      && typeof entry.raw === 'object' && entry.raw !== null && !Array.isArray(entry.raw)
    const serviceWritable = typeof connectors?.saveServer === 'function'
    const revisionAvailable = typeof entry.connectorRevision === 'string' && entry.connectorRevision !== ''
    const writable = rawReadable && serviceWritable && revisionAvailable && scope.readOnly !== true
    let reason
    if (entry.adapter !== 'connectors') reason = 'source-not-editable'
    else if (!rawReadable) reason = 'configuration-unreadable'
    else if (!serviceWritable) reason = 'connectors-service-unavailable'
    else if (!revisionAvailable) reason = 'connectors-revision-unavailable'
    else if (scope.readOnly === true) reason = 'conversation-read-only'
    return {
      kind: 'mcp',
      capabilityKey: item.key,
      name: item.name,
      description: item.description,
      source: item.source,
      sourceLabel: item.sourceLabel,
      provider: item.provider,
      controllable: item.controllable,
      enforcement: item.enforcement,
      ...(item.readOnlyReason ? { readOnlyReason: item.readOnlyReason } : {}),
      runtime: entry.runtime,
      mcp: {
        adapter: entry.adapter,
        rowState: entry.rowState ?? null,
        inherited: entry.inherited === true,
        stableId: entry.stableId ?? null,
        revision: entry.connectorRevision ?? null,
        writable,
        ...(reason ? { reason } : {}),
        configSummary: rawReadable ? summarizeMcpConfig(entry.raw) : null,
        ...(forEdit === true && writable ? { editFields: editableMcpFields(entry.raw) } : {}),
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
      const directories = workspaceEnvironmentDirectories(ctx, workspace)
      return {
        kind: 'workspace',
        id: workspace.id,
        workspaceId: workspace.id,
        title: workspace.title || directories[0] || workspace.id,
        ...(directories[0] ? { path: directories[0] } : {}),
        paths: directories,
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
      const liveSession = getLiveSession(requested.sessionId) ?? getLiveSession(id)
      return {
        kind: 'session',
        id: requested.sessionId,
        requestedSessionId: id,
        title: '本对话',
        workspaceId: workspace?.id,
        header: viewHeader,
        cwd: getWorkingDirectory(liveSession, viewHeader),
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

  function emitPluginManagerChanged() {
    internalPluginChangeDepth += 1
    try {
      ctx.emit?.('plugin-manager/changed', { reason: 'plugin' })
    } catch {} finally {
      internalPluginChangeDepth -= 1
    }
  }

  function readCurrentAutoSync() {
    return readConfigBoolean(ctx.fiber?.effectiveConfig?.autoSync ?? config?.autoSync, true)
  }

  /**
   * Detect plugin-level `autoSync` changes even when they happen through the
   * DSH Settings form. HOLD snapshots from the previous direction are cleared;
   * rows without a snapshot then freeze at their current effective value.
   */
  async function ensureAutoSyncState() {
    const next = readCurrentAutoSync()
    if (next === autoSyncState) return autoSyncState
    const run = autoSyncTransition.then(async () => {
      const latest = readCurrentAutoSync()
      if (latest === autoSyncState) return latest
      await store.clearHolds()
      autoSyncState = latest
      invalidateSkillControls()
      emitPluginManagerChanged()
      void queueMcpRefresh()
      return latest
    })
    autoSyncTransition = run.then(() => undefined, () => undefined)
    try {
      return await run
    } catch (error) {
      warn('auto-sync setting change could not be applied', error)
      throw new PolicyError('auto-sync-transition-failed', '自动同步设置已变化，但策略快照切换失败，请重试', 503)
    }
  }

  function knownWorkspaceIds() {
    return [...new Set(safeWorkspaces(ctx).map(workspace => workspace.id).filter(id => typeof id === 'string' && id !== ''))]
  }

  /**
   * Existing ordinary conversations that can own independent policy. Workspace
   * membership comes from the workspace registry; persisted conversation
   * documents are included as a fallback so saved-but-not-live conversations
   * can still be synchronized explicitly.
   */
  async function normalConversationTargets(workspaceId) {
    const candidates = new Map()
    for (const workspace of safeWorkspaces(ctx)) {
      for (const id of idsOf(workspace)) candidates.set(id, workspace.id)
    }
    try {
      const sessionService = service('sessions')
      if (typeof sessionService?.list === 'function') {
        const live = sessionService.list()
        if (Array.isArray(live)) {
          for (const item of live) {
            const id = typeof item?.id === 'string' ? item.id : item?.header?.id
            if (typeof id === 'string' && id !== '' && !candidates.has(id)) candidates.set(id, undefined)
          }
        }
      }
    } catch {}
    try {
      for (const { id } of await store.listNamed('conversation')) {
        if (!candidates.has(id)) candidates.set(id, undefined)
      }
    } catch {}

    const targets = []
    for (const [id, workspace] of candidates) {
      const header = await getHeader(id)
      if (!header) continue
      const logical = await resolveLogicalSession(id, getHeader)
      if (logical.followsParent || logical.sessionId !== id) continue
      if (workspaceId !== undefined && workspace !== workspaceId) continue
      targets.push({ id, workspaceId: workspace })
    }
    return targets.sort((a, b) => a.id.localeCompare(b.id))
  }

  async function setHoldIfUnset(kind, id, key, value) {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const doc = await store.read(kind, id)
      if (entryModeOf(doc, key) !== null) return false
      try {
        const result = await store.setEntry(kind, id, key, { mode: 'hold', value }, doc.revision)
        return result.changed
      } catch (error) {
        if (!(error instanceof PolicyConflictError) || attempt === 3) throw error
      }
    }
    return false
  }

  /** Freeze rows that would otherwise fall back to the global value we are changing. */
  async function freezeGlobalFollowers(key, oldValue) {
    if (autoSyncState) return
    for (const workspaceId of knownWorkspaceIds()) {
      await setHoldIfUnset('workspace', workspaceId, key, oldValue)
    }
    const targets = await normalConversationTargets()
    for (const target of targets) {
      if (target.workspaceId !== undefined) continue
      await setHoldIfUnset('conversation', target.id, key, oldValue)
    }
  }

  /** Freeze conversations that would otherwise fall back to the workspace value we are changing. */
  async function freezeWorkspaceFollowers(workspaceId, key, oldValue) {
    if (autoSyncState || typeof workspaceId !== 'string' || workspaceId === '') return
    for (const target of await normalConversationTargets(workspaceId)) {
      await setHoldIfUnset('conversation', target.id, key, oldValue)
    }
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

  async function handleDetail(req, res) {
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' })
      res.end()
      return
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const kind = url.searchParams.get('kind') ?? 'global'
      const id = url.searchParams.get('id') ?? undefined
      const capabilityKey = url.searchParams.get('capabilityKey') ?? ''
      const requestedTargetId = url.searchParams.get('targetId') ?? ''
      const forEdit = url.searchParams.get('forEdit') === '1'
      if (!isCapabilityKey(capabilityKey)) throw new PolicyError('invalid-capability', 'invalid capability key')
      const scope = await resolveScope(kind, id)
      const capabilityKind = capabilityKey.startsWith('skill:') ? 'skill' : 'mcp'
      const inventory = await buildInventory(scope, { kinds: new Set([capabilityKind]) })
      const item = inventory.items.find(candidate => candidate.key === capabilityKey)
      if (!item) throw new PolicyError('capability-not-found', 'capability is not present in this scope', 404)
      let detail
      if (capabilityKind === 'skill') {
        detail = await buildSkillDetail(scope, item, requestedTargetId)
      } else {
        const catalog = await buildMcpCatalog()
        const entry = catalog.find(candidate => candidate.key === capabilityKey)
        if (!entry) throw new PolicyError('capability-not-found', 'capability is not present in this scope', 404)
        detail = buildMcpDetail(scope, item, entry, forEdit)
      }
      responseJson(res, 200, { scope: inventory.scope, ...detail })
    } catch (error) {
      sendError(res, error)
    }
  }

  async function handleSkillContent(req, res) {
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
      const body = await readJson(req, MAX_CONTENT_BODY_BYTES)
      const scope = await resolveScope(body.kind, typeof body.id === 'string' && body.id !== '' ? body.id : undefined)
      if (scope.readOnly) throw new PolicyError('scope-read-only', 'child conversations inherit their parent conversation', 403)
      const key = body.capabilityKey
      if (typeof key !== 'string' || !key.startsWith('skill:') || !isCapabilityKey(key)) {
        throw new PolicyError('invalid-capability', 'invalid Skill capability key')
      }
      const name = key.slice('skill:'.length)
      if (typeof body.targetId !== 'string' || body.targetId === '') throw new PolicyError('target-required', 'Skill file target is required')
      if (typeof body.content !== 'string') throw new PolicyError('invalid-content', 'Skill content must be text')
      if (typeof body.expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(body.expectedSha256)) {
        throw new PolicyError('invalid-revision', 'expectedSha256 must be a SHA-256 digest')
      }
      const expectedSha256 = body.expectedSha256.toLowerCase()
      const inventory = await buildInventory(scope, { kinds: new Set(['skill']) })
      if (!inventory.items.some(item => item.key === key)) {
        throw new PolicyError('capability-not-found', 'capability is not present in this scope', 404)
      }
      const target = (await collectSkillTargets(scope, name)).find(candidate => candidate.targetId === body.targetId)
      if (!target) throw new PolicyError('target-not-found', 'the Skill file target is no longer available', 404)
      if (!target.writable) throw new PolicyError('target-read-only', 'this Skill file target is read-only in this scope', 403)
      const previous = await fs.readFile(target.path)
      if (digestBuffer(previous) !== expectedSha256) {
        throw new PolicyError('content-conflict', 'the Skill file changed after it was opened', 409)
      }
      const text = preserveOriginalTextShape(body.content, previous)
      if (Buffer.byteLength(text, 'utf8') > MAX_SKILL_BYTES) {
        throw new PolicyError('validation-failed', 'Skill 文件超过 1 MiB 上限', 422)
      }
      const validated = validateSkillEditText(text, name)
      if (!('value' in validated)) {
        throw new PolicyError('validation-failed', validated.error, 422)
      }
      // Narrow the external-edit race as far as a cross-process file API allows.
      const current = await fs.readFile(target.path).catch(() => undefined)
      if (!current || digestBuffer(current) !== expectedSha256) {
        throw new PolicyError('content-conflict', 'the Skill file changed while saving', 409)
      }
      await writeSkillSourceAtomic(target.path, text)
      const written = await fs.readFile(target.path)
      invalidateSkillControls()
      // Clear the per-session '/' catalog cache and let open panels refresh.
      emitPluginManagerChanged()
      responseJson(res, 200, {
        ok: true,
        targetId: target.targetId,
        sha256: digestBuffer(written),
        size: written.length,
      })
    } catch (error) {
      sendError(res, error)
    }
  }

  function cleanConnectorError(error) {
    const message = error instanceof Error ? error.message : String(error)
    return message.replace(/\s+/g, ' ').trim().slice(0, 600) || '连接器拒绝了此次保存'
  }

  async function handleMcpConfig(req, res) {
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
      const body = await readJson(req, MAX_MCP_CONFIG_BODY_BYTES)
      const scope = await resolveScope(body.kind, typeof body.id === 'string' && body.id !== '' ? body.id : undefined)
      if (scope.readOnly) throw new PolicyError('scope-read-only', 'child conversations inherit their parent conversation', 403)
      const key = body.capabilityKey
      if (typeof key !== 'string' || !key.startsWith('mcp:') || !isCapabilityKey(key)) {
        throw new PolicyError('invalid-capability', 'invalid MCP capability key')
      }
      if (typeof body.expectedRevision !== 'string' || body.expectedRevision === '') {
        throw new PolicyError('invalid-revision', 'expectedRevision is required')
      }
      const connectors = service('connectors')
      if (typeof connectors?.saveServer !== 'function') {
        throw new PolicyError('mcp-edit-unavailable', 'connectors service cannot edit MCP configuration', 503)
      }
      const entry = (await buildMcpCatalog()).find(candidate => candidate.key === key)
      if (!entry) throw new PolicyError('capability-not-found', 'capability is not present in this scope', 404)
      if (entry.adapter !== 'connectors' || typeof entry.raw !== 'object' || entry.raw === null || Array.isArray(entry.raw)) {
        throw new PolicyError('target-read-only', 'this MCP configuration is read-only', 403)
      }
      if (typeof entry.connectorRevision !== 'string' || entry.connectorRevision === '') {
        throw new PolicyError('mcp-edit-unavailable', 'connectors revision is unavailable', 503)
      }
      if (entry.connectorRevision !== body.expectedRevision) {
        throw new PolicyError('mcp-revision-conflict', 'the MCP configuration changed after it was opened', 409)
      }
      let draft
      try {
        draft = applyMcpEditToDraft(entry.name, entry.raw, body.fields)
      } catch (error) {
        if (error instanceof McpConfigError) {
          throw new PolicyError(error.code, error.message, error.code === 'mcp-field-read-only' ? 403 : 422)
        }
        throw error
      }
      try {
        await connectors.saveServer(draft, body.expectedRevision, entry.stableId)
      } catch (error) {
        const code = error && typeof error.code === 'string' ? error.code : ''
        if (code === 'connectors/conflict') {
          throw new PolicyError('mcp-revision-conflict', 'the MCP configuration changed while saving', 409)
        }
        if (code === 'connectors/refused') {
          throw new PolicyError('connectors-refused', cleanConnectorError(error), 409)
        }
        throw new PolicyError('mcp-save-failed', cleanConnectorError(error), 502)
      }
      void queueMcpRefresh()
      responseJson(res, 200, { ok: true })
    } catch (error) {
      sendError(res, error)
    }
  }

  async function handleOpenLocation(req, res) {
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
      await ensureAutoSyncState()
      const body = await readJson(req)
      const scope = await resolveScope(body.kind, typeof body.id === 'string' && body.id !== '' ? body.id : undefined)
      const key = body.capabilityKey
      if (typeof key !== 'string' || !key.startsWith('skill:') || !isCapabilityKey(key)) {
        throw new PolicyError('invalid-capability', 'only local Skill files can be opened from this action')
      }
      if (typeof body.targetId !== 'string' || body.targetId === '') {
        throw new PolicyError('target-required', 'Skill file target is required')
      }
      const action = body.action
      if (action !== 'open' && action !== 'reveal') throw new PolicyError('invalid-action', 'action must be open or reveal')
      const name = key.slice('skill:'.length)
      const inventory = await buildInventory(scope, { kinds: new Set(['skill']) })
      if (!inventory.items.some(item => item.key === key)) {
        throw new PolicyError('capability-not-found', 'capability is not present in this scope', 404)
      }
      const target = (await collectSkillTargets(scope, name)).find(candidate => candidate.targetId === body.targetId)
      if (!target) throw new PolicyError('target-not-found', 'the Skill file target is no longer available', 404)
      const desktop = service('desktopFiles')
      if (!desktop || typeof desktop.open !== 'function') {
        throw new PolicyError('desktop-unavailable', 'the Host desktop cannot open local files', 503)
      }
      let canOpen = false
      try {
        canOpen = typeof desktop.canOpen === 'function' ? desktop.canOpen() === true : false
      } catch {}
      if (!canOpen) throw new PolicyError('desktop-unavailable', 'the Host desktop cannot open local files', 503)
      if (action === 'reveal') {
        let info
        try {
          info = typeof desktop.hostDesktop === 'function' ? desktop.hostDesktop() : undefined
        } catch {}
        if (info && info.fileManager === null) {
          throw new PolicyError('desktop-reveal-unavailable', 'the Host desktop has no file manager reveal action', 503)
        }
      }
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 8000)
      timer.unref?.()
      try {
        await desktop.open(action === 'reveal' ? { path: target.path, action: 'reveal' } : { path: target.path }, controller.signal)
      } catch {
        throw new PolicyError(
          'desktop-open-failed',
          action === 'reveal' ? '无法在系统文件管理器中显示该文件' : '无法用系统默认应用打开该文件',
          502,
        )
      } finally {
        clearTimeout(timer)
      }
      responseJson(res, 200, { ok: true, action })
    } catch (error) {
      sendError(res, error)
    }
  }

  async function handleHiddenSkills(req, res) {
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET' })
      res.end()
      return
    }
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const kind = url.searchParams.get('kind') ?? 'session'
      const id = url.searchParams.get('id') ?? undefined
      const scope = await resolveScope(kind, id)
      responseJson(res, 200, { names: await hiddenSkillsForScope(scope) })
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
      const scopeDocs = await loadDocs(scope.workspaceId, conversationIdForScope(scope))
      const currentDoc = policyKind === 'global'
        ? scopeDocs.global
        : policyKind === 'workspace'
          ? scopeDocs.workspace
          : (scopeDocs.conversation ?? scopeDocs.workspace ?? scopeDocs.global)
      if (degradedForScope(scope) !== undefined) {
        throw new PolicyError('policy-degraded', 'policy is read-only until the damaged document recovers or is reset', 409)
      }
      const existsAtThisScope = isPinnedEntry(currentDoc.entries[key])
      if (value !== null) {
        const inventory = await buildInventory(scope, {
          kinds: new Set([key.startsWith('skill:') ? 'skill' : 'mcp']),
        })
        const item = inventory.items.find(candidate => candidate.key === key)
        if (!item) throw new PolicyError('capability-not-found', 'capability is not present in this scope', 404)
        if (!item.controllable) throw new PolicyError('capability-read-only', 'this capability source is not controllable')
      } else if (!existsAtThisScope) {
        throw new PolicyError('decision-not-found', 'there is no pinned decision to release at this scope', 404)
      }

      const currentResolution = resolveCapability(key, scopeDocs, { autoSync: autoSyncState })
      let entry
      if (policyKind === 'global') {
        if (!autoSyncState) await freezeGlobalFollowers(key, currentResolution.value)
        entry = value
      } else {
        if (policyKind === 'workspace' && !autoSyncState) {
          await freezeWorkspaceFollowers(scope.id, key, currentResolution.value)
        }
        if (value === null) {
          if (autoSyncState) {
            entry = null
          } else {
            // Releasing a pin while auto-sync is off creates a fresh HOLD
            // snapshot at the parent's current effective value.
            const parent = resolveCapability(key, {
              global: scopeDocs.global,
              workspace: scopeDocs.workspace,
            }, { autoSync: autoSyncState })
            entry = {
              mode: 'hold',
              value: policyKind === 'workspace' ? parent.layers.global : parent.value,
            }
          }
        } else {
          entry = { mode: 'pin', value, origin: 'local' }
        }
      }
      const result = await store.setEntry(policyKind, policyId, key, entry, expectedRevision)
      if (result.changed) {
        if (key.startsWith('skill:')) {
          invalidateSkillControls()
          if (value !== false) emitPluginManagerChanged()
        } else if (key.startsWith('mcp:')) {
          await queueMcpRefresh()
        }
      }
      responseJson(res, 200, {
        ok: true,
        changed: result.changed,
        revision: result.revision,
        autoSync: autoSyncState,
        mode: policyKind === 'global' ? 'root' : entryModeOf(result.doc, key) ?? 'follow',
      })
    } catch (error) {
      sendError(res, error)
    }
  }

  async function applyManualTarget(kind, id, key, value, mode) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let doc
      try {
        doc = await store.read(kind, id)
      } catch (error) {
        return { id, status: 'failed', message: error instanceof Error ? error.message : String(error) }
      }
      const raw = doc.entries[key]
      const currentMode = entryModeOf(doc, key)
      if (mode === 'sync' && currentMode === 'pin') return { id, status: 'skipped-pin' }
      if (currentMode === 'hold' && raw?.value === value) return { id, status: 'unchanged' }
      const origin = mode === 'force' ? 'force' : 'sync'
      try {
        const result = await store.setEntry(kind, id, key, { mode: 'hold', value, origin }, doc.revision)
        return {
          id,
          status: currentMode === 'pin' ? 'cleared-pin' : (result.changed ? 'updated' : 'unchanged'),
        }
      } catch (error) {
        if (error instanceof PolicyConflictError) {
          if (attempt === 0) continue
          return { id, status: 'conflict', revision: error.revision }
        }
        return { id, status: 'failed', message: error instanceof Error ? error.message : String(error) }
      }
    }
    return { id, status: 'conflict' }
  }

  /**
   * Manual publish from an upper scope while plugin auto-sync is off.
   * `sync` updates only non-pinned HOLD snapshots; `force` overwrites every
   * target and clears any PIN ownership. Each target is independently guarded
   * by its document revision and reported in the result list.
   */
  async function handleSync(req, res) {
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
      await ensureAutoSyncState()
      const body = await readJson(req)
      if (autoSyncState) throw new PolicyError('auto-sync-enabled', '关闭插件设置中的自动同步后才能手动同步', 409)
      const mode = body.mode
      if (mode !== 'sync' && mode !== 'force') throw new PolicyError('invalid-sync-mode', 'mode must be sync or force')
      const kind = body.kind
      if (kind !== 'global' && kind !== 'workspace') throw new PolicyError('invalid-sync-source', 'only global or workspace can synchronize downward')
      const sourceScope = await resolveScope(kind, typeof body.id === 'string' && body.id !== '' ? body.id : undefined)
      const key = body.capabilityKey
      if (typeof key !== 'string' || !isCapabilityKey(key)) throw new PolicyError('invalid-capability', 'invalid capability key')
      const targets = Array.isArray(body.targets) ? [...new Set(body.targets.filter(target => typeof target === 'string'))] : []
      if (targets.length === 0) throw new PolicyError('target-required', '至少选择一个同步目标')
      if (kind === 'workspace' && targets.some(target => target !== 'conversations')) {
        throw new PolicyError('invalid-sync-target', '工作区只能同步到本工作区所有对话')
      }
      if (targets.some(target => target !== 'workspaces' && target !== 'conversations')) {
        throw new PolicyError('invalid-sync-target', 'unknown sync target')
      }
      if (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision < 0) {
        throw new PolicyError('invalid-revision', 'expectedRevision must be a non-negative integer')
      }
      const policyKind = policyScopeKind(sourceScope)
      const policyId = policyScopeId(sourceScope)
      const docs = await loadDocs(sourceScope.workspaceId, undefined)
      const sourceDoc = policyKind === 'global' ? docs.global : docs.workspace
      if (sourceDoc.revision !== body.expectedRevision) throw new PolicyConflictError(sourceDoc.revision)
      if (degradedForScope(sourceScope) !== undefined) {
        throw new PolicyError('policy-degraded', 'policy is read-only until the damaged document recovers or is reset', 409)
      }
      const inventory = await buildInventory(sourceScope, {
        kinds: new Set([key.startsWith('skill:') ? 'skill' : 'mcp']),
      })
      const item = inventory.items.find(candidate => candidate.key === key)
      if (!item) throw new PolicyError('capability-not-found', 'capability is not present in this scope', 404)
      if (!item.controllable) throw new PolicyError('capability-read-only', 'this capability source is not controllable')
      const value = item.effective === true

      const work = []
      if (kind === 'global' && targets.includes('workspaces')) {
        for (const workspaceId of knownWorkspaceIds()) work.push({ kind: 'workspace', id: workspaceId })
      }
      if (kind === 'global' && targets.includes('conversations')) {
        for (const conversation of await normalConversationTargets()) {
          work.push({ kind: 'conversation', id: conversation.id })
        }
      }
      if (kind === 'workspace') {
        for (const conversation of await normalConversationTargets(sourceScope.id)) {
          work.push({ kind: 'conversation', id: conversation.id })
        }
      }

      const results = []
      let changed = 0
      for (const target of work) {
        const result = await applyManualTarget(target.kind, target.id, key, value, mode)
        if (result.status === 'updated' || result.status === 'cleared-pin') changed += 1
        results.push({ ...result, kind: target.kind })
      }
      if (changed > 0) {
        if (key.startsWith('skill:')) {
          invalidateSkillControls()
          emitPluginManagerChanged()
        } else if (key.startsWith('mcp:')) {
          await queueMcpRefresh()
        }
      }
      const summary = {
        updated: results.filter(entry => entry.status === 'updated').length,
        clearedPin: results.filter(entry => entry.status === 'cleared-pin').length,
        unchanged: results.filter(entry => entry.status === 'unchanged').length,
        skippedPin: results.filter(entry => entry.status === 'skipped-pin').length,
        conflict: results.filter(entry => entry.status === 'conflict').length,
        failed: results.filter(entry => entry.status === 'failed').length,
      }
      responseJson(res, 200, {
        ok: summary.conflict === 0 && summary.failed === 0,
        partial: summary.conflict > 0 || summary.failed > 0,
        changed: changed > 0,
        mode,
        sourceValue: value,
        results,
        summary,
      })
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
      emitPluginManagerChanged()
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
    for (const control of [globalSkillControl, ...skillControls]) {
      if (!control) continue
      try {
        control.invalidate()
        // SkillRegistry.invalidateCache() is registry-wide: one active provider
        // control clears the same catalog revision/cache. The Host-level
        // no-op provider keeps this available when there is no live Agent.
        return
      } catch {}
    }
  }

  ctx.effect(() => {
    const skills = service('skills')
    if (typeof skills?.registerProvider !== 'function') return () => {}
    try {
      const dispose = skills.registerProvider((control) => {
        globalSkillControl = control
        return {
          name: 'capability-manager-invalidation',
          list: async () => [],
          get: async () => undefined,
        }
      })
      return () => {
        globalSkillControl = undefined
        try {
          dispose?.()
        } catch {}
      }
    } catch (error) {
      warn('global Skill invalidation provider registration failed', error)
      return () => { globalSkillControl = undefined }
    }
  }, 'capability-manager: global skill invalidation')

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
    await ensureAutoSyncState()
    const toolsService = getFrom(state.agent?.ctx, 'tools')
    if (typeof toolsService?.restrict !== 'function') return
    const serverNames = catalog.map(entry => entry.name)
    const gateable = catalog.filter(entry => entry.controllable)
    let hidden = new Set()
    try {
      const scope = await resolveAgentScope(state.agent)
      const docs = await loadDocs(scope.workspaceId, scope.ignoreConversation ? undefined : scope.sessionId)
      for (const entry of gateable) {
        if (!resolveCapability(entry.key, docs, { autoSync: autoSyncState }).value) hidden.add(entry.name)
      }
    } catch (error) {
      warn('MCP policy read failed; failing closed for locally controllable servers', error)
      hidden = new Set(gateable.map(entry => entry.name))
    }
    if (disposed || !agentStates.has(state.agent)) return
    const toolNames = allToolNames(state.agent)
    const deny = computeDeniedTools(toolNames, [...hidden], serverNames)
    const signature = JSON.stringify({ hidden: [...hidden].sort(), deny, servers: serverNames })
    if (signature === state.mcpSignature) return
    state.mcpSignature = signature
    state.serverNames = serverNames
    state.hiddenServers = hidden
    // Our own restriction changes emit tools/change synchronously. They are
    // already accounted for by this refresh pass and must not schedule another
    // full pass (the old code multiplied one toggle into several rebuilds).
    internalToolsChangeDepth += 1
    try {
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
    } finally {
      internalToolsChangeDepth -= 1
    }
  }

  async function refreshAllMcp() {
    if (disposed || agentStates.size === 0) return
    const catalog = await buildMcpCatalog()
    for (const state of [...agentStates.values()]) {
      await refreshAgentMcp(state, catalog)
    }
  }

  /**
   * Coalescing refresh: any number of events that arrive before a pass starts
   * (or while one is running) collapse into one extra pass. Callers await the
   * next pass that observes the state as of their request.
   */
  function queueMcpRefresh() {
    mcpRefreshDirty = true
    return new Promise(resolve => {
      mcpRefreshWaiters.push(resolve)
      if (!mcpRefreshRunning && !mcpRefreshScheduled) {
        mcpRefreshScheduled = true
        // Start on a microtask so a synchronous burst of events (for example
        // many tools registering together) collapses into one pass instead of
        // "one running pass + one trailing pass".
        queueMicrotask(() => {
          mcpRefreshScheduled = false
          void runMcpRefreshLoop()
        })
      }
    })
  }

  async function runMcpRefreshLoop() {
    if (mcpRefreshRunning) return
    mcpRefreshRunning = true
    try {
      while (!disposed && mcpRefreshDirty) {
        mcpRefreshDirty = false
        try {
          await refreshAllMcp()
        } catch (error) {
          warn('MCP refresh failed', error)
        }
      }
    } finally {
      mcpRefreshRunning = false
      const waiters = mcpRefreshWaiters
      mcpRefreshWaiters = []
      for (const resolve of waiters) resolve()
      if (!disposed && mcpRefreshDirty) void runMcpRefreshLoop()
    }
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
    internalToolsChangeDepth += 1
    try {
      try {
        state.restrictDispose?.()
      } catch {}
    } finally {
      internalToolsChangeDepth -= 1
    }
    for (const dispose of [state.guardDispose, state.skillDispose]) {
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
      ctx.webServer.register({ kind: 'exact', path: API.hiddenSkills, auth: 'required', handler: (req, res) => { void handleHiddenSkills(req, res) } }),
      ctx.webServer.register({ kind: 'exact', path: API.decision, auth: 'required', handler: (req, res) => { void handleDecision(req, res) } }),
      ctx.webServer.register({ kind: 'exact', path: API.reset, auth: 'required', handler: (req, res) => { void handleReset(req, res) } }),
      ctx.webServer.register({ kind: 'exact', path: API.detail, auth: 'required', handler: (req, res) => { void handleDetail(req, res) } }),
      ctx.webServer.register({ kind: 'exact', path: API.skillContent, auth: 'required', handler: (req, res) => { void handleSkillContent(req, res) } }),
      ctx.webServer.register({ kind: 'exact', path: API.mcpConfig, auth: 'required', handler: (req, res) => { void handleMcpConfig(req, res) } }),
      ctx.webServer.register({ kind: 'exact', path: API.openLocation, auth: 'required', handler: (req, res) => { void handleOpenLocation(req, res) } }),
      ctx.webServer.register({ kind: 'exact', path: API.sync, auth: 'required', handler: (req, res) => { void handleSync(req, res) } }),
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
          responseJson(res, 200, { ok: true, name, version: '0.5.7' })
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
    listen('tools/change', () => {
      if (internalToolsChangeDepth === 0) void queueMcpRefresh()
    })
    listen('mcp-manager/status', () => { void queueMcpRefresh() })
    listen('plugin-manager/changed', () => {
      if (internalPluginChangeDepth === 0) void queueMcpRefresh()
    })
    listen('app-boot/config-reload', () => {
      void ensureAutoSyncState().catch(() => {})
    })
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

  ctx.effect(() => {
    if (typeof ctx.inject !== 'function') return () => {}
    let fiber
    try {
      fiber = ctx.inject(['settings'], child => {
        let off
        try {
          off = child.on?.('settings/document-updated', () => {
            void ensureAutoSyncState().catch(() => {})
          })
        } catch {}
        child.effect?.(() => () => {
          try { off?.() } catch {}
        })
      })
    } catch (error) {
      warn('settings change subscription failed', error)
    }
    return () => {
      try { fiber?.dispose?.() } catch {}
    }
  }, 'capability-manager: settings change subscription')

  ctx.effect(() => {
    try {
      return attachCatalogSurfaceReplace(ctx, { warn: (...args) => warn(...args) })
    } catch (error) {
      warn('Skill catalog surface replacement is unavailable; catalog updates remain append-only', error)
      return () => {}
    }
  }, 'capability-manager: skill catalog surface replacement')

  ctx.effect(() => () => {
    disposed = true
  }, 'capability-manager: disposed marker')
}

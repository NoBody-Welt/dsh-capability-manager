const SECRET_VALUE = /^\$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}$/
const BEARER_VALUE = /^Bearer \$\{credential:([A-Za-z_][A-Za-z0-9_]*)\}$/
const MAX_TEXT = 128 * 1024
const MAX_ROWS = 200
const MAX_ARGS = 256

export class McpConfigError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'McpConfigError'
    this.code = code
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value) {
  return typeof value === 'string' ? value : ''
}

function rowsFromRecord(value) {
  if (!isRecord(value)) return []
  return Object.entries(value).map(([key, raw]) => {
    const valueText = text(raw)
    const secret = SECRET_VALUE.exec(valueText)
    return secret === null
      ? { key, value: valueText, secret: false }
      : { key, value: '', secret: true, ref: secret[1] }
  })
}

/**
 * Rebuild the connectors form draft from the authoritative raw row without
 * exposing credential references to the browser. This mirrors the connectors
 * package's draftFromEntry and keeps every secret row as a server-side value.
 */
export function draftFromRawMcp(name, raw) {
  if (!isRecord(raw)) throw new McpConfigError('mcp-not-editable', '该 MCP 行没有可编辑的配置')
  const headers = isRecord(raw.headers) ? raw.headers : {}
  const authorization = Object.keys(headers).find(key => key.toLowerCase() === 'authorization')
  const bearer = authorization === undefined ? null : BEARER_VALUE.exec(text(headers[authorization]))
  const oauth = isRecord(raw.oauth) ? raw.oauth : undefined
  const otherHeaders = Object.fromEntries(Object.entries(headers).filter(([key]) => bearer === null || key !== authorization))
  return {
    name,
    transport: raw.transport === 'stdio' ? 'stdio' : 'streamable-http',
    url: text(raw.url),
    headers: rowsFromRecord(otherHeaders),
    command: text(raw.command),
    args: Array.isArray(raw.args) ? raw.args.map(text) : [],
    env: rowsFromRecord(raw.env),
    cwd: text(raw.cwd),
    auth: bearer !== null ? 'token' : oauth !== undefined ? 'oauth' : 'none',
    token: '',
    tokenRef: bearer?.[1],
    clientId: text(oauth?.clientId),
    scope: text(oauth?.scope),
  }
}

function safeUrlHost(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    return `${parsed.protocol}//${parsed.host}${parsed.pathname && parsed.pathname !== '/' ? '/…' : ''}`
  } catch {
    return null
  }
}

function commandName(value) {
  if (typeof value !== 'string' || value.trim() === '') return null
  const executable = value.trim().split(/\s+/)[0]
  return executable.split(/[\\/]/).at(-1) ?? executable
}

function keySummary(rows) {
  return (Array.isArray(rows) ? rows : []).map(row => ({
    key: text(row?.key),
    secret: row?.secret === true,
    configured: row?.secret === true || text(row?.value) !== '',
  }))
}

/** Build the only MCP configuration shape that may leave the Host for a detail card. */
export function summarizeMcpConfig(raw) {
  if (!isRecord(raw)) return null
  const draft = draftFromRawMcp('', raw)
  const oauth = isRecord(raw.oauth) ? raw.oauth : undefined
  return {
    transport: draft.transport,
    auth: draft.auth,
    urlHost: safeUrlHost(draft.url),
    commandName: commandName(draft.command),
    argCount: draft.args.length,
    cwdPresent: draft.cwd.trim() !== '',
    envKeys: keySummary(draft.env),
    headerKeys: keySummary(draft.headers),
    hasOAuth: oauth !== undefined,
    hasToken: draft.auth === 'token',
  }
}

/**
 * Return only the current transport's freely editable text fields. Structured
 * credentials and secret rows remain on the Host and are merged back by
 * applyMcpEditToDraft; their only representation here is fixed metadata.
 */
export function editableMcpFields(raw) {
  const draft = draftFromRawMcp('', raw)
  if (draft.transport === 'stdio') {
    return {
      transport: 'stdio',
      command: draft.command,
      args: [...draft.args],
      cwd: draft.cwd,
      env: draft.env.filter(row => !row.secret).map(({ key, value }) => ({ key, value })),
      fixedSecretKeys: draft.env.filter(row => row.secret).map(row => row.key),
    }
  }
  return {
    transport: 'streamable-http',
    url: draft.url,
    headers: draft.headers.filter(row => !row.secret).map(({ key, value }) => ({ key, value })),
    fixedSecretKeys: draft.headers.filter(row => row.secret).map(row => row.key),
  }
}

function boundedString(value, label, allowEmpty = true) {
  if (typeof value !== 'string') throw new McpConfigError('mcp-config-invalid', `${label} 必须是文本`)
  if (!allowEmpty && value.trim() === '') throw new McpConfigError('mcp-config-invalid', `${label} 不能为空`)
  if (value.length > MAX_TEXT) throw new McpConfigError('mcp-config-invalid', `${label} 过长`)
  return value
}

function editableRows(value, label) {
  if (!Array.isArray(value)) throw new McpConfigError('mcp-config-invalid', `${label} 必须是行数组`)
  if (value.length > MAX_ROWS) throw new McpConfigError('mcp-config-invalid', `${label} 行数过多`)
  return value.map((row, index) => {
    if (!isRecord(row)) throw new McpConfigError('mcp-config-invalid', `${label} 第 ${index + 1} 行无效`)
    return {
      key: boundedString(row.key, `${label} 第 ${index + 1} 行键名`).trim(),
      value: boundedString(row.value, `${label} 第 ${index + 1} 行值`),
      secret: false,
    }
  })
}

/**
 * Apply the small allowed edit surface to a fresh authoritative draft.
 * Transport, name, authentication, and all secret rows come only from raw.
 */
export function applyMcpEditToDraft(name, raw, fields) {
  if (!isRecord(fields)) throw new McpConfigError('mcp-config-invalid', '编辑内容无效')
  const draft = draftFromRawMcp(name, raw)
  const allowed = draft.transport === 'stdio'
    ? new Set(['command', 'args', 'cwd', 'env'])
    : new Set(['url', 'headers'])
  for (const key of Object.keys(fields)) {
    if (!allowed.has(key)) {
      throw new McpConfigError('mcp-field-read-only', `字段 ${key} 不能在此编辑器中修改`)
    }
  }
  if (draft.transport === 'stdio') {
    draft.command = boundedString(fields.command, '命令', false).trim()
    if (!Array.isArray(fields.args)) throw new McpConfigError('mcp-config-invalid', '参数必须是文本数组')
    if (fields.args.length > MAX_ARGS) throw new McpConfigError('mcp-config-invalid', '参数数量过多')
    draft.args = fields.args.map((arg, index) => boundedString(arg, `第 ${index + 1} 个参数`).trim()).filter(Boolean)
    draft.cwd = boundedString(fields.cwd, '工作目录').trim()
    draft.env = [...editableRows(fields.env, '环境变量'), ...draft.env.filter(row => row.secret)]
    return draft
  }
  draft.url = boundedString(fields.url, 'URL', false).trim()
  draft.headers = [...editableRows(fields.headers, 'Header'), ...draft.headers.filter(row => row.secret)]
  return draft
}

export function mcpSummaryForHost(raw, extra = {}) {
  return {
    ...summarizeMcpConfig(raw),
    ...extra,
  }
}

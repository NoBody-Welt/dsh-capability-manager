export const MCP_TOOL_PREFIX = 'mcp__'

export function isValidServerName(name) {
  return typeof name === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(name)
}

/**
 * A server name is ambiguous as a tool owner when another live server name is
 * its prefix followed by the double-underscore separator. In that case
 * `mcp__<server>__...` cannot be assigned safely from the name alone.
 */
export function isAmbiguousServerName(name, serverNames) {
  for (const other of serverNames) {
    if (other === name || typeof other !== 'string') continue
    if (name.startsWith(`${other}__`) || other.startsWith(`${name}__`)) return true
  }
  return false
}

/** Attribute one public MCP tool name to a uniquely matching server. */
export function attributeToolName(toolName, serverNames) {
  if (typeof toolName !== 'string' || !toolName.startsWith(MCP_TOOL_PREFIX)) return undefined
  let owner
  for (const server of serverNames) {
    if (typeof server !== 'string' || server === '') continue
    const prefix = `${MCP_TOOL_PREFIX}${server}__`
    if (toolName.length <= prefix.length || !toolName.startsWith(prefix)) continue
    if (owner !== undefined && owner !== server) return undefined
    owner = server
  }
  return owner
}

/** Return every currently declared tool that belongs to a hidden server. */
export function computeDeniedTools(toolNames, hiddenServers, serverNames) {
  // A hidden server with an ambiguous nested name cannot be hidden completely
  // from tool names alone. Skip it instead of emitting a partial deny list.
  const hidden = new Set(hiddenServers.filter(name => canUseDirectToolGate(name, serverNames)))
  const denied = []
  for (const name of new Set(toolNames)) {
    const owner = attributeToolName(name, serverNames)
    if (owner !== undefined && hidden.has(owner)) denied.push(name)
  }
  return denied.sort()
}

/**
 * Whether a server can participate in the current direct-tool fallback at all:
 * its public name must be a valid, unambiguous MCP server name.
 */
export function canUseDirectToolGate(name, serverNames) {
  return isValidServerName(name) && !isAmbiguousServerName(name, serverNames)
}

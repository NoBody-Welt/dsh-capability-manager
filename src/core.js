import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, renameSync, rmSync, statSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const POLICY_VERSION = 1
export const SCOPE_KINDS = Object.freeze(['global', 'workspace', 'conversation'])
export const DATA_DIRECTORY = 'capability-manager'
const LEGACY_DATA_DIRECTORY = 'capability-center'

export class PolicyError extends Error {
  constructor(code, message, status = 400) {
    super(message)
    this.name = 'PolicyError'
    this.code = code
    this.status = status
  }
}

export class PolicyConflictError extends PolicyError {
  constructor(revision) {
    super('revision-conflict', `policy changed since it was read (current revision ${revision})`, 409)
    this.name = 'PolicyConflictError'
    this.revision = revision
  }
}

export class PolicyCorruptError extends PolicyError {
  constructor(message) {
    super('policy-corrupt', message, 500)
    this.name = 'PolicyCorruptError'
  }
}

export function isSkillCapabilityKey(key) {
  return typeof key === 'string' && /^skill:[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key)
}

export function isMcpCapabilityKey(key) {
  return typeof key === 'string' && /^mcp:[A-Za-z0-9][A-Za-z0-9._:-]{0,180}$/.test(key)
}

export function isCapabilityKey(key) {
  return isSkillCapabilityKey(key) || isMcpCapabilityKey(key)
}

export function skillKey(name) {
  return `skill:${name}`
}

export function mcpKey(adapter, id) {
  return `mcp:${adapter}:${id}`
}

export function emptyPolicy() {
  return { version: POLICY_VERSION, revision: 0, entries: {} }
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Validate a policy document loaded from disk. Unknown capability keys are
 * rejected rather than silently ignored: a malformed document must never turn
 * an explicit "off" into an implicit inherit.
 */
export function validatePolicyDocument(raw, label = 'policy document') {
  if (!isPlainObject(raw)) throw new PolicyCorruptError(`${label}: expected an object`)
  if (raw.version !== POLICY_VERSION) {
    throw new PolicyCorruptError(`${label}: unsupported version ${String(raw.version)}`)
  }
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 0) {
    throw new PolicyCorruptError(`${label}: invalid revision`)
  }
  if (!isPlainObject(raw.entries)) throw new PolicyCorruptError(`${label}: entries must be an object`)
  const entries = {}
  for (const [key, value] of Object.entries(raw.entries)) {
    if (!isCapabilityKey(key)) throw new PolicyCorruptError(`${label}: invalid capability key`)
    if (typeof value !== 'boolean') throw new PolicyCorruptError(`${label}: entry ${key} must be boolean`)
    entries[key] = value
  }
  return { version: POLICY_VERSION, revision: raw.revision, entries }
}

export function decisionAt(kind, key, doc) {
  if (kind === 'global') {
    return Object.hasOwn(doc.entries, key) ? doc.entries[key] : true
  }
  return Object.hasOwn(doc.entries, key) ? doc.entries[key] : null
}

/**
 * Resolve one capability through the fixed hierarchy:
 * conversation explicit -> workspace explicit -> global default (true).
 */
export function resolveEffective(key, { global, workspace, conversation } = {}) {
  const globalDoc = global ?? emptyPolicy()
  const w = workspace && Object.hasOwn(workspace.entries, key) ? workspace.entries[key] : null
  const c = conversation && Object.hasOwn(conversation.entries, key) ? conversation.entries[key] : null
  const g = Object.hasOwn(globalDoc.entries, key) ? globalDoc.entries[key] : true
  const effective = c !== null ? c : w !== null ? w : g
  const source = c !== null ? 'conversation' : w !== null ? 'workspace' : 'global'
  return {
    value: effective,
    source,
    layers: {
      global: g,
      workspace: w,
      conversation: c,
    },
  }
}

export function isChildConversationOrigin(origin) {
  return origin === 'subagent' || origin === 'side'
}

export async function resolveLogicalSession(sessionId, getHeader) {
  let current = sessionId
  let followsParent = false
  let fallbackHeader
  for (let i = 0; i < 32; i += 1) {
    const header = await getHeader(current)
    if (!header) {
      return {
        sessionId: current,
        header: undefined,
        followsParent: current !== sessionId || followsParent,
        ...(fallbackHeader ? { fallbackHeader } : {}),
        ...(current !== sessionId ? { unresolvedParent: true } : {}),
      }
    }
    if (fallbackHeader === undefined) fallbackHeader = header
    if (!isChildConversationOrigin(header.origin)) {
      return {
        sessionId: current,
        header,
        followsParent,
        ...(fallbackHeader && fallbackHeader.id !== current ? { fallbackHeader } : {}),
      }
    }
    // A child/side session stays a child even if its parent reference is
    // missing. Letting it become an ordinary writable conversation would
    // violate the inheritance rule and orphan its override.
    followsParent = true
    fallbackHeader = header
    if (typeof header.parentSession !== 'string' || header.parentSession === '') {
      return { sessionId: current, header, followsParent: true, fallbackHeader, unresolvedParent: true }
    }
    current = header.parentSession
  }
  return { sessionId: current, header: await getHeader(current), followsParent: true, ...(fallbackHeader ? { fallbackHeader } : {}), unresolvedParent: true }
}

function detectProfileName() {
  const argv = Array.isArray(process.argv) ? process.argv : []
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (argument === '--profile' && typeof argv[index + 1] === 'string' && argv[index + 1] !== '') return argv[index + 1]
    if (typeof argument === 'string' && argument.startsWith('--profile=')) {
      const value = argument.slice('--profile='.length)
      if (value !== '') return value
    }
  }
  const profileDir = process.env.DSH_PROFILE_DIR?.trim()
  if (profileDir) {
    const base = profileDir.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
    if (base) return base
  }
  return process.env.DSH_PROFILE?.trim() || 'default'
}

function defaultDataDir() {
  const home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const profile = detectProfileName().replace(/[^a-zA-Z0-9._-]/g, '_')
  return join(home, DATA_DIRECTORY, profile, 'v1')
}

/**
 * Move the pre-rename policy data home when the renamed destination does not
 * exist yet. The whole legacy directory is moved so every stored profile
 * migrates together. If a direct rename fails, copy to a staging directory
 * first and only replace the old directory after the copy is in place.
 */
export function migrateLegacyDataHome(home = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')) {
  const source = join(home, LEGACY_DATA_DIRECTORY)
  const destination = join(home, DATA_DIRECTORY)
  let sourceStat
  try {
    sourceStat = statSync(source)
  } catch {
    return { migrated: false, reason: 'no-legacy' }
  }
  if (!sourceStat.isDirectory()) return { migrated: false, reason: 'not-directory' }
  if (existsSync(destination)) return { migrated: false, reason: 'destination-exists' }
  try {
    renameSync(source, destination)
    return { migrated: true, method: 'rename', from: source, to: destination }
  } catch (renameError) {
    if (existsSync(destination)) return { migrated: false, reason: 'destination-exists' }
    const staging = `${destination}.migrating`
    try {
      rmSync(staging, { recursive: true, force: true })
      cpSync(source, staging, { recursive: true, errorOnExist: true, force: false })
      renameSync(staging, destination)
    } catch (copyError) {
      try {
        rmSync(staging, { recursive: true, force: true })
      } catch {}
      return { migrated: false, reason: 'failed', error: copyError, renameError }
    }
    try {
      rmSync(source, { recursive: true, force: true })
    } catch {}
    return { migrated: true, method: 'copy', from: source, to: destination }
  }
}

/**
 * Versioned, per-scope JSON policy store. Reads are lock-free; mutations are
 * serialized and compare-and-set on the document revision. Writes go through a
 * sibling temp file, fsync, and rename.
 */
export class PolicyStore {
  constructor(options = {}) {
    this.dir = options.dir ?? defaultDataDir()
    this.fs = options.fs ?? fs
    this.lock = Promise.resolve()
    /** Last validated snapshot per policy file; used only to stay live when a later read fails. */
    this.lastGood = new Map()
    /** Files whose latest read failed while a last-good snapshot was available. */
    this.degradedScopes = new Map()
  }

  fileFor(kind, id) {
    if (!SCOPE_KINDS.includes(kind)) throw new PolicyError('invalid-scope', `unknown scope ${String(kind)}`)
    if (kind === 'global') return join(this.dir, 'global.json')
    if (typeof id !== 'string' || id.trim() === '' || id.length > 512) {
      throw new PolicyError('invalid-scope-id', `${kind} scope needs a non-empty id`)
    }
    const dir = kind === 'workspace' ? 'workspaces' : 'conversations'
    return join(this.dir, dir, `${encodeURIComponent(id)}.json`)
  }

  /**
   * Read and validate one document without touching the last-good cache.
   * Returns undefined when the file does not exist (missing policy = empty).
   */
  async #readRaw(kind, id) {
    const file = this.fileFor(kind, id)
    let text
    try {
      text = await this.fs.readFile(file, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return undefined
      throw error
    }
    let raw
    try {
      raw = JSON.parse(text)
    } catch {
      throw new PolicyCorruptError(`policy document is not valid JSON: ${file}`)
    }
    return validatePolicyDocument(raw, file)
  }

  /**
   * Read one policy document. A valid document becomes the scope's last-good
   * snapshot. If a later read fails (corruption, permissions, transient I/O)
   * while a last-good snapshot exists, that snapshot is returned and the
   * scope is marked degraded (read-only in the UI) until a valid read or an
   * explicit repair succeeds. A cold scope with no valid snapshot still throws,
   * so a damaged file is never silently treated as an empty/inherited policy.
   */
  async read(kind, id) {
    const file = this.fileFor(kind, id)
    try {
      const doc = await this.#readRaw(kind, id)
      if (doc === undefined) {
        this.lastGood.delete(file)
        this.degradedScopes.delete(file)
        return emptyPolicy()
      }
      this.lastGood.set(file, doc)
      this.degradedScopes.delete(file)
      return doc
    } catch (error) {
      const cached = this.lastGood.get(file)
      if (cached === undefined) throw error
      this.degradedScopes.set(file, {
        scope: kind,
        ...(kind === 'global' ? {} : { id }),
        code: error instanceof PolicyCorruptError ? 'policy-corrupt' : (error?.code ?? 'policy-read-failed'),
        message: error instanceof Error ? error.message : String(error),
      })
      return cached
    }
  }

  /** Current degradation state of one scope, if its latest read used a last-good snapshot. */
  degraded(kind, id) {
    let file
    try {
      file = this.fileFor(kind, id)
    } catch {
      return undefined
    }
    return this.degradedScopes.get(file)
  }

  async list(kind) {
    if (kind === 'global') return [await this.read('global')]
    if (kind !== 'workspace' && kind !== 'conversation') {
      throw new PolicyError('invalid-scope', `unknown scope ${String(kind)}`)
    }
    const dir = join(this.dir, kind === 'workspace' ? 'workspaces' : 'conversations')
    let names
    try {
      names = await this.fs.readdir(dir)
    } catch (error) {
      if (error?.code === 'ENOENT') return []
      throw error
    }
    const docs = []
    for (const name of names.sort()) {
      if (!name.endsWith('.json')) continue
      const id = decodeURIComponent(name.slice(0, -'.json'.length))
      docs.push(await this.read(kind, id))
    }
    return docs
  }

  async counts() {
    const readValid = async kind => {
      const dir = join(this.dir, kind === 'workspace' ? 'workspaces' : 'conversations')
      let names
      try {
        names = await this.fs.readdir(dir)
      } catch (error) {
        if (error?.code === 'ENOENT') return []
        throw error
      }
      const docs = []
      for (const name of names.sort()) {
        if (!name.endsWith('.json')) continue
        const id = decodeURIComponent(name.slice(0, -'.json'.length))
        try {
          docs.push(await this.read(kind, id))
        } catch (error) {
          // A damaged unrelated scope must not make every other scope's
          // inventory or its override counts unusable. Its own scope still
          // fails explicitly when opened.
          if (error instanceof PolicyCorruptError) continue
          throw error
        }
      }
      return docs
    }
    const workspaces = await readValid('workspace')
    const conversations = await readValid('conversation')
    const tally = docs => {
      const counts = new Map()
      for (const doc of docs) {
        for (const key of Object.keys(doc.entries)) counts.set(key, (counts.get(key) ?? 0) + 1)
      }
      return counts
    }
    const workspaceCounts = tally(workspaces)
    const conversationCounts = tally(conversations)
    return {
      workspace: (key) => workspaceCounts.get(key) ?? 0,
      conversation: (key) => conversationCounts.get(key) ?? 0,
    }
  }

  /**
   * Persist one decision. For global scopes `value` must be boolean. For lower
   * scopes `null` removes the entry and restores inheritance.
   */
  set(kind, id, key, value, expectedRevision) {
    if (!SCOPE_KINDS.includes(kind)) return Promise.reject(new PolicyError('invalid-scope', `unknown scope ${String(kind)}`))
    if (!isCapabilityKey(key)) return Promise.reject(new PolicyError('invalid-capability', 'invalid capability key'))
    if (value !== null && typeof value !== 'boolean') {
      return Promise.reject(new PolicyError('invalid-decision', 'decision must be true, false or null'))
    }
    if (kind === 'global' && value === null) {
      return Promise.reject(new PolicyError('invalid-decision', 'global decisions must be true or false'))
    }
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      return Promise.reject(new PolicyError('invalid-revision', 'expectedRevision must be a non-negative integer'))
    }

    const task = async () => {
      const current = await this.read(kind, id)
      if (this.degradedScopes.has(this.fileFor(kind, id))) {
        throw new PolicyError('policy-degraded', 'policy document is read-only until the damaged source recovers or is reset', 409)
      }
      if (current.revision !== expectedRevision) throw new PolicyConflictError(current.revision)
      const entries = { ...current.entries }
      if (value === null) delete entries[key]
      else entries[key] = value
      const changed = JSON.stringify(entries) !== JSON.stringify(current.entries)
      if (!changed) return { changed: false, revision: current.revision, doc: current }
      const next = { version: POLICY_VERSION, revision: current.revision + 1, entries }
      await this.#write(kind, id, next)
      return { changed: true, revision: next.revision, doc: next }
    }

    const run = this.lock.then(task, task)
    this.lock = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Explicit recovery for a damaged scope document. A valid document is never
   * overwritten: only a read that fails validation may be replaced by the
   * empty policy. This is deliberately a user-triggered action, not fallback.
   */
  resetCorrupt(kind, id) {
    if (!SCOPE_KINDS.includes(kind)) return Promise.reject(new PolicyError('invalid-scope', `unknown scope ${String(kind)}`))
    const task = async () => {
      let corrupt = false
      try {
        await this.#readRaw(kind, id)
      } catch (error) {
        if (error instanceof PolicyCorruptError) corrupt = true
        else throw error
      }
      if (!corrupt) throw new PolicyError('policy-valid', 'policy document is valid and was not reset', 409)
      const next = emptyPolicy()
      await this.#write(kind, id, next)
      return { changed: true, revision: next.revision, doc: next }
    }
    const run = this.lock.then(task, task)
    this.lock = run.then(() => undefined, () => undefined)
    return run
  }

  async #write(kind, id, doc) {
    const file = this.fileFor(kind, id)
    await this.fs.mkdir(dirname(file), { recursive: true })
    const temp = `${file}.${randomUUID()}.tmp`
    const text = `${JSON.stringify(doc, null, 2)}\n`
    let handle
    try {
      handle = await this.fs.open(temp, 'w', 0o600)
      await handle.writeFile(text, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      await this.fs.rename(temp, file)
      this.lastGood.set(file, doc)
      this.degradedScopes.delete(file)
    } catch (error) {
      if (handle) await handle.close().catch(() => {})
      await this.fs.rm(temp, { force: true }).catch(() => {})
      throw error
    }
  }
}

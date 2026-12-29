import { randomUUID } from 'node:crypto'
import { cpSync, existsSync, renameSync, rmSync, statSync } from 'node:fs'
import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const POLICY_VERSION = 2
export const SCOPE_KINDS = Object.freeze(['global', 'workspace', 'conversation'])
export const DATA_DIRECTORY = 'capability-manager'
const LEGACY_DATA_DIRECTORY = 'capability-center'
export const ENTRY_MODES = Object.freeze(['hold', 'pin'])
const ENTRY_ORIGINS = new Set(['local', 'sync', 'force'])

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

function normalizeEntry(raw, kind, label, key) {
  if (raw === null || raw === undefined) return null
  if (kind === 'global' || (kind === undefined && typeof raw === 'boolean')) {
    if (typeof raw !== 'boolean') throw new PolicyCorruptError(`${label}: global entry ${key} must be boolean`)
    return raw
  }
  if (typeof raw === 'boolean') {
    // v1 lower-scope booleans were explicit decisions. They become local pins
    // and must never be silently discarded during the read migration.
    return { mode: 'pin', value: raw, origin: 'local' }
  }
  if (!isPlainObject(raw)) throw new PolicyCorruptError(`${label}: entry ${key} has an invalid shape`)
  if (!ENTRY_MODES.includes(raw.mode)) throw new PolicyCorruptError(`${label}: entry ${key} has an invalid mode`)
  if (typeof raw.value !== 'boolean') throw new PolicyCorruptError(`${label}: entry ${key} value must be boolean`)
  const entry = { mode: raw.mode, value: raw.value }
  if (raw.origin !== undefined) {
    if (!ENTRY_ORIGINS.has(raw.origin)) throw new PolicyCorruptError(`${label}: entry ${key} has an invalid origin`)
    entry.origin = raw.origin
  }
  return entry
}

/**
 * Validate a policy document and lift v1 documents into the in-memory v2
 * shape. Unknown capability keys and malformed entries are rejected. A v1
 * file is written as v2 only on the next successful mutation.
 */
export function validatePolicyDocument(raw, label = 'policy document', kind) {
  if (!isPlainObject(raw)) throw new PolicyCorruptError(`${label}: expected an object`)
  if (raw.version !== 1 && raw.version !== POLICY_VERSION) {
    throw new PolicyCorruptError(`${label}: unsupported version ${String(raw.version)}`)
  }
  if (!Number.isSafeInteger(raw.revision) || raw.revision < 0) {
    throw new PolicyCorruptError(`${label}: invalid revision`)
  }
  if (!isPlainObject(raw.entries)) throw new PolicyCorruptError(`${label}: entries must be an object`)
  const entries = {}
  for (const [key, value] of Object.entries(raw.entries)) {
    if (!isCapabilityKey(key)) throw new PolicyCorruptError(`${label}: invalid capability key`)
    const entry = normalizeEntry(value, kind, label, key)
    if (entry !== null) entries[key] = entry
  }
  return { version: POLICY_VERSION, revision: raw.revision, entries }
}

function modeOfRaw(raw) {
  if (typeof raw === 'boolean') return 'pin'
  if (isPlainObject(raw) && ENTRY_MODES.includes(raw.mode)) return raw.mode
  return null
}

export function decisionAt(kind, key, doc) {
  const raw = doc?.entries?.[key]
  if (kind === 'global') return typeof raw === 'boolean' ? raw : true
  if (typeof raw === 'boolean') return raw
  return modeOfRaw(raw) === 'pin' ? raw.value : null
}

/** Stored relation of one lower-scope entry: pin, hold, or null (follow). */
export function entryModeOf(doc, key) {
  return modeOfRaw(doc?.entries?.[key])
}

export function pinnedValueOf(doc, key) {
  const raw = doc?.entries?.[key]
  if (typeof raw === 'boolean') return raw
  return modeOfRaw(raw) === 'pin' ? raw.value : null
}

export function holdValueOf(doc, key) {
  const raw = doc?.entries?.[key]
  return modeOfRaw(raw) === 'hold' ? raw.value : null
}

export function isPinnedEntry(entry) {
  return modeOfRaw(entry) === 'pin'
}

/**
 * Resolve one capability while distinguishing ownership: pin wins; otherwise
 * auto-sync on follows the parent live, while auto-sync off reads the last-sync
 * snapshot. A missing snapshot during auto-off falls back to the parent value.
 * Host freezes rows before parent mutations so that fallback stays stable.
 */
export function resolveCapability(key, { global, workspace, conversation } = {}, options = {}) {
  const autoSync = options.autoSync !== false
  const globalDoc = global ?? emptyPolicy()
  const g = decisionAt('global', key, globalDoc)
  const wRawMode = entryModeOf(workspace, key)
  let wMode
  let wValue
  let wSource
  if (wRawMode === 'pin') {
    wMode = 'pin'
    wValue = pinnedValueOf(workspace, key)
    wSource = 'workspace'
  } else if (autoSync) {
    wMode = 'follow'
    wValue = g
    wSource = 'global'
  } else {
    wMode = 'hold'
    wValue = wRawMode === 'hold' ? holdValueOf(workspace, key) : g
    wSource = 'workspace'
  }

  const cRawMode = entryModeOf(conversation, key)
  const hasConversation = conversation !== undefined
  let mode
  let value
  let source
  if (hasConversation) {
    if (cRawMode === 'pin') {
      mode = 'pin'
      value = pinnedValueOf(conversation, key)
      source = 'conversation'
    } else if (autoSync) {
      mode = 'follow'
      value = wValue
      source = wSource
    } else {
      mode = 'hold'
      value = cRawMode === 'hold' ? holdValueOf(conversation, key) : wValue
      source = 'conversation'
    }
  } else if (workspace !== undefined) {
    mode = wMode
    value = wValue
    source = wSource
  } else {
    mode = 'root'
    value = g
    source = 'global'
  }

  return {
    value,
    source,
    layers: {
      global: g,
      workspace: pinnedValueOf(workspace, key),
      conversation: pinnedValueOf(conversation, key),
    },
    mode,
    states: {
      global: 'root',
      workspace: wMode,
      conversation: cRawMode === 'pin' ? 'pin' : (autoSync ? 'follow' : 'hold'),
    },
    parentValue: hasConversation ? wValue : g,
    autoSync,
  }
}

/** Legacy projection retained for callers needing only value/source/layers. */
export function resolveEffective(key, sources = {}, options = {}) {
  const resolved = resolveCapability(key, sources, { autoSync: true, ...options })
  return { value: resolved.value, source: resolved.source, layers: resolved.layers }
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
 * Versioned, per-scope JSON policy store. v1 documents are lifted in memory on
 * read and persisted as v2 on the next successful mutation. Mutations remain
 * serialized and compare-and-set on the document revision, with sibling temp
 * file + fsync + rename writes and last-good degradation.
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
    return validatePolicyDocument(raw, file, kind)
  }

  /**
   * Read one policy document. A valid document becomes the scope's last-good
   * snapshot. If a later read fails while a last-good snapshot exists, that
   * snapshot is returned and the scope is marked degraded (read-only in the
   * UI) until a valid read or an explicit repair succeeds. A cold scope with
   * no valid snapshot still throws.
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

  async listNamed(kind) {
    if (kind === 'global') return [{ id: undefined, doc: await this.read('global') }]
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
      docs.push({ id, doc: await this.read(kind, id) })
    }
    return docs
  }

  async list(kind) {
    return (await this.listNamed(kind)).map(entry => entry.doc)
  }

  async counts() {
    const countValid = async kind => {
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
          if (error instanceof PolicyCorruptError) continue
          throw error
        }
      }
      return docs
    }
    const workspaces = await countValid('workspace')
    const conversations = await countValid('conversation')
    const tally = docs => {
      const counts = new Map()
      for (const doc of docs) {
        for (const [key, entry] of Object.entries(doc.entries)) {
          if (entry?.mode !== 'pin') continue
          counts.set(key, (counts.get(key) ?? 0) + 1)
        }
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

  #enqueue(task) {
    const run = this.lock.then(task, task)
    this.lock = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Generic serialized mutation for one scope document. `updater` receives a
   * shallow copy of entries and may mutate it or return a replacement object.
   */
  mutate(kind, id, updater, expectedRevision) {
    if (!SCOPE_KINDS.includes(kind)) return Promise.reject(new PolicyError('invalid-scope', `unknown scope ${String(kind)}`))
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      return Promise.reject(new PolicyError('invalid-revision', 'expectedRevision must be a non-negative integer'))
    }
    const task = async () => {
      const current = await this.read(kind, id)
      if (this.degradedScopes.has(this.fileFor(kind, id))) {
        throw new PolicyError('policy-degraded', 'policy document is read-only until the damaged source recovers or is reset', 409)
      }
      if (current.revision !== expectedRevision) throw new PolicyConflictError(current.revision)
      const draft = { ...current.entries }
      const result = updater(draft, current)
      const entries = result && typeof result === 'object' && result.entries ? result.entries : draft
      const changed = JSON.stringify(entries) !== JSON.stringify(current.entries)
      if (!changed) return { changed: false, revision: current.revision, doc: current }
      const next = validatePolicyDocument({
        version: POLICY_VERSION,
        revision: current.revision + 1,
        entries,
      }, this.fileFor(kind, id), kind)
      await this.#write(kind, id, next)
      return { changed: true, revision: next.revision, doc: next }
    }
    return this.#enqueue(task)
  }

  setEntry(kind, id, key, entry, expectedRevision) {
    if (!SCOPE_KINDS.includes(kind)) return Promise.reject(new PolicyError('invalid-scope', `unknown scope ${String(kind)}`))
    if (!isCapabilityKey(key)) return Promise.reject(new PolicyError('invalid-capability', 'invalid capability key'))
    let normalized
    try {
      normalized = normalizeEntry(entry, kind, 'policy update', key)
    } catch (error) {
      return Promise.reject(new PolicyError('invalid-entry', error instanceof Error ? error.message : String(error), 400))
    }
    return this.mutate(kind, id, entries => {
      if (normalized === null) delete entries[key]
      else entries[key] = normalized
    }, expectedRevision)
  }

  /**
   * Legacy boolean/null operation. For compatibility tests and simple callers:
   * global writes a root boolean; lower-scope booleans write a local pin; null
   * removes the lower entry. Removing is an explicit operation; ordinary
   * toggling never derives it from equality with a parent value.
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
    const entry = kind === 'global'
      ? value
      : value === null ? null : { mode: 'pin', value, origin: 'local' }
    return this.setEntry(kind, id, key, entry, expectedRevision)
  }

  /**
   * Remove every HOLD snapshot from workspace and conversation documents.
   * Called when the plugin-level auto-sync setting changes direction. Pinned
   * entries are untouched; conflicts are retried against the latest revision.
   */
  async clearHolds() {
    let cleared = 0
    for (const kind of ['workspace', 'conversation']) {
      let docs
      try {
        docs = await this.listNamed(kind)
      } catch {
        continue
      }
      for (const item of docs) {
        let revision = item.doc.revision
        for (let attempt = 0; attempt < 4; attempt += 1) {
          const hasHold = Object.values(item.doc.entries).some(entry => entry?.mode === 'hold')
          if (!hasHold) break
          try {
            const result = await this.mutate(kind, item.id, entries => {
              for (const [key, entry] of Object.entries(entries)) {
                if (entry?.mode === 'hold') delete entries[key]
              }
            }, revision)
            if (result.changed) cleared += 1
            break
          } catch (error) {
            if (!(error instanceof PolicyConflictError) || attempt === 3) break
            revision = error.revision
            item.doc = await this.read(kind, item.id)
          }
        }
      }
    }
    return { cleared }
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
    return this.#enqueue(task)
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

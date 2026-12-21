import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { MAX_SKILL_BYTES, parseSkillText, stripBom } from './skill-format.js'

export { parseSkillText } from './skill-format.js'

export const SKILL_RANKS = Object.freeze({
  'project-dsh': 100,
  'project-agents': 200,
  'user-dsh': 400,
  'user-agents': 500,
})

export function skillSourceLabel(source, provider) {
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

/** Metadata scans only need the YAML frontmatter; bodies are read on demand by get(). */
const FRONTMATTER_PROBE_BYTES = 64 * 1024

function throwIfAborted(signal) {
  if (signal?.aborted !== true) return
  const error = new Error('skill scan aborted')
  error.name = 'AbortError'
  throw error
}

function defaultHome() {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
}

function defaultAgentsHome() {
  return process.env.DSH_AGENTS_HOME?.trim() || join(homedir(), '.agents')
}

async function isDirectory(path) {
  try {
    return (await fs.stat(path)).isDirectory()
  } catch {
    return false
  }
}

async function exists(path) {
  try {
    await fs.stat(path)
    return true
  } catch {
    return false
  }
}

/**
 * Match the official filesystem provider's project-root convention: the
 * nearest ancestor carrying .git or .dsh; otherwise the supplied directory.
 */
export async function findProjectRoot(cwd) {
  const start = resolve(cwd)
  let current = start
  for (let depth = 0; depth < 64; depth += 1) {
    if (await exists(join(current, '.git')) || await exists(join(current, '.dsh'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return start
}

export async function getSkillRoots(options = {}) {
  const home = options.home ?? defaultHome()
  const agentsHome = options.agentsHome ?? defaultAgentsHome()
  const roots = [
    { base: join(home, 'skills'), source: 'user-dsh', rank: SKILL_RANKS['user-dsh'] },
    { base: join(agentsHome, 'skills'), source: 'user-agents', rank: SKILL_RANKS['user-agents'] },
  ]
  if (typeof options.cwd === 'string' && options.cwd.trim() !== '') {
    const project = await findProjectRoot(options.cwd)
    roots.unshift(
      { base: join(project, '.dsh', 'skills'), source: 'project-dsh', rank: SKILL_RANKS['project-dsh'] },
      { base: join(project, '.agents', 'skills'), source: 'project-agents', rank: SKILL_RANKS['project-agents'] },
    )
  }
  return roots
}

export async function scanRoot(base) {
  const entries = []
  let names
  try {
    names = await fs.readdir(base)
  } catch (error) {
    if (error?.code === 'ENOENT') return entries
    throw error
  }
  for (const name of names.sort()) {
    if (name.startsWith('.')) continue
    const absolute = join(base, name)
    let stats
    try {
      stats = await fs.stat(absolute)
    } catch {
      continue
    }
    if (stats.isDirectory()) {
      entries.push({ path: join(absolute, 'SKILL.md'), directory: absolute, kind: 'directory' })
    } else if (name.endsWith('.md') && !name.endsWith('.md.disabled')) {
      entries.push({ path: absolute, directory: base, kind: 'flat' })
    }
  }
  return entries
}

/**
 * Scan user roots and, when cwd is supplied, the nearest project roots.
 * Results are sorted deterministically and only include skills our provider
 * can reproduce faithfully.
 */
export async function scanSkills(options = {}) {
  throwIfAborted(options.signal)
  const roots = await getSkillRoots(options)
  const skills = []
  for (const root of roots) {
    throwIfAborted(options.signal)
    for (const entry of await scanRoot(root.base)) {
      throwIfAborted(options.signal)
      let text
      try {
        const info = await fs.stat(entry.path)
        if (!info.isFile() || info.size > MAX_SKILL_BYTES) continue
        text = await readSkillMetadataText(entry.path, info.size)
      } catch {
        continue
      }
      const parsed = parseSkillText(stripBom(text))
      if (!('value' in parsed)) continue
      skills.push({
        ...parsed.value,
        source: root.source,
        rank: root.rank,
        path: entry.path,
        directory: entry.directory,
        kind: entry.kind,
      })
    }
  }
  return skills.sort((a, b) => (a.name === b.name ? a.rank - b.rank || a.path.localeCompare(b.path) : a.name.localeCompare(b.name)))
}

/**
 * Read enough of a Skill file for metadata discovery. Large files only need
 * their frontmatter; a probe that cannot find the closing delimiter within the
 * probe window falls back to the full read so valid large frontmatter is not
 * lost. The returned text may have a truncated body, which discovery ignores.
 */
async function readSkillMetadataText(path, size) {
  if (size <= FRONTMATTER_PROBE_BYTES) return fs.readFile(path, 'utf8')
  let handle
  try {
    handle = await fs.open(path, 'r')
    const buffer = Buffer.alloc(FRONTMATTER_PROBE_BYTES)
    const { bytesRead } = await handle.read(buffer, 0, FRONTMATTER_PROBE_BYTES, 0)
    const head = buffer.toString('utf8', 0, bytesRead)
    if (/^---\s*\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/.test(head)) return head
  } catch {
    // Fall through to the full read, whose error is handled by scanSkills.
  } finally {
    await handle?.close().catch(() => {})
  }
  return fs.readFile(path, 'utf8')
}

/** Pick the source winner for every logical Skill name. */
export function pickWinningSkills(skills) {
  const winners = new Map()
  for (const skill of skills) {
    const existing = winners.get(skill.name)
    if (!existing || skill.rank < existing.rank || (skill.rank === existing.rank && skill.path < existing.path)) {
      winners.set(skill.name, skill)
    }
  }
  return winners
}

function toCandidate(skill) {
  return {
    name: skill.name,
    description: skill.description,
    ...(skill.whenToUse !== undefined ? { whenToUse: skill.whenToUse } : {}),
    // Both surfaces are closed. "on" is represented by not emitting a shadow
    // at all, leaving every original provider and its invocation flags intact.
    invocation: { modelInvocable: false, userInvocable: false },
    source: skill.source,
    provider: 'capability-manager',
    rank: 0,
    locator: { path: skill.path, directory: skill.directory },
    path: skill.path,
    resourceBase: { kind: 'directory', path: skill.directory },
  }
}

/**
 * Provider registered in an agent's own Skill layer. It returns ONLY hidden,
 * locally-backed skills, with both invocation flags off. Allowed names are not
 * emitted at all, so the official source winner is never replaced when on.
 */
export class GateSkillProvider {
  constructor(options) {
    if (typeof options?.getHiddenNames !== 'function') throw new TypeError('getHiddenNames is required')
    this.name = 'capability-manager'
    this.getHiddenNames = options.getHiddenNames
    this.scan = options.scan ?? scanSkills
    this.home = options.home ?? defaultHome()
    this.agentsHome = options.agentsHome ?? defaultAgentsHome()
    this.boundCwd = options.cwd
    this.logger = options.logger ?? console
  }

  async list(options = {}) {
    throwIfAborted(options.signal)
    const cwd = options.cwd ?? this.boundCwd
    let hiddenNames
    try {
      hiddenNames = await this.getHiddenNames({
        cwd,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      })
    } catch (error) {
      // A corrupt policy must not become an implicit inherit. Conservatively
      // shadow every file-backed Skill in this agent's layer until repaired.
      this.logger.warn?.('[capability-manager] policy read failed; hiding locally backed Skills in this scope', error)
      hiddenNames = undefined
    }
    throwIfAborted(options.signal)
    const names = hiddenNames === undefined
      ? undefined
      : hiddenNames instanceof Set ? hiddenNames : new Set(hiddenNames ?? [])
    // The common case: nothing hidden in this scope. Skip the entire disk
    // discovery instead of scanning and throwing away every summary.
    if (names !== undefined && names.size === 0) return []
    const scanned = await this.scan({
      home: this.home,
      agentsHome: this.agentsHome,
      cwd,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    throwIfAborted(options.signal)
    const winners = pickWinningSkills(scanned)
    const hidden = names ?? new Set(winners.keys())
    return [...winners.values()].filter(skill => hidden.has(skill.name)).map(toCandidate)
  }

  async get(candidate) {
    const locator = candidate?.locator
    if (typeof locator?.path !== 'string') return undefined
    let text
    try {
      const info = await fs.stat(locator.path)
      if (!info.isFile() || info.size > MAX_SKILL_BYTES) return undefined
      text = await fs.readFile(locator.path, 'utf8')
    } catch {
      return undefined
    }
    const parsed = parseSkillText(stripBom(text))
    if (!('value' in parsed)) return undefined
    const skill = parsed.value
    return {
      name: skill.name,
      description: skill.description,
      ...(skill.whenToUse !== undefined ? { whenToUse: skill.whenToUse } : {}),
      invocation: { modelInvocable: false, userInvocable: false },
      source: candidate.source,
      provider: 'capability-manager',
      resourceBase: { kind: 'directory', path: locator.directory ?? dirname(locator.path) },
      path: locator.path,
      content: skill.content,
    }
  }
}

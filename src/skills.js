import { promises as fs } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { load as loadYaml } from 'js-yaml'

export const SKILL_RANKS = Object.freeze({
  'project-dsh': 100,
  'project-agents': 200,
  'user-dsh': 400,
  'user-agents': 500,
})

const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const MAX_SKILL_BYTES = 1024 * 1024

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

function frontmatterBoolean(record, key) {
  if (!Object.hasOwn(record, key)) return undefined
  const value = record[key]
  if (typeof value === 'boolean') return value
  if (value === 1 || value === '1') return true
  if (value === 0 || value === '0') return false
  if (typeof value === 'string') {
    const lowered = value.toLowerCase()
    if (['true', 'yes', 'on'].includes(lowered)) return true
    if (['false', 'no', 'off'].includes(lowered)) return false
  }
  throw new TypeError(`frontmatter field "${key}" must be a boolean`)
}

/**
 * Parse the frontmatter fields consumed by availability policy. This is
 * intentionally limited to the official Skill fields; malformed entries are
 * skipped (the official provider remains the source of truth for validity).
 */
export function parseSkillText(text) {
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n([\s\S]*))?$/.exec(text)
  if (!match) return { error: 'missing YAML frontmatter' }
  let record
  try {
    record = loadYaml(match[1])
  } catch (error) {
    return { error: `invalid YAML frontmatter: ${error instanceof Error ? error.message : String(error)}` }
  }
  if (typeof record !== 'object' || record === null || Array.isArray(record)) {
    return { error: 'frontmatter must be a mapping' }
  }
  const name = typeof record.name === 'string' ? record.name.trim() : ''
  if (!SKILL_NAME.test(name)) return { error: 'invalid or missing skill name' }
  const description = typeof record.description === 'string' ? record.description.trim() : ''
  if (description === '') return { error: 'frontmatter requires a description' }
  if (Object.hasOwn(record, 'disableModelInvocation') || Object.hasOwn(record, 'modelInvocable') || Object.hasOwn(record, 'userInvocable')) {
    return { error: 'unsupported invocation field spelling' }
  }
  let disableModel
  let userInvocable
  try {
    disableModel = frontmatterBoolean(record, 'disable-model-invocation')
    userInvocable = frontmatterBoolean(record, 'user-invocable')
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) }
  }
  const whenToUse = typeof record.whenToUse === 'string' && record.whenToUse.trim() !== ''
    ? record.whenToUse.trim()
    : typeof record['when-to-use'] === 'string' && record['when-to-use'].trim() !== ''
      ? record['when-to-use'].trim()
      : undefined
  return {
    value: {
      name,
      description,
      ...(whenToUse !== undefined ? { whenToUse } : {}),
      invocation: { modelInvocable: disableModel !== true, userInvocable: userInvocable !== false },
      content: (match[2] ?? '').trim(),
    },
  }
}

/**
 * Scan user roots and, when cwd is supplied, the nearest project roots.
 * Results are sorted deterministically and only include skills our provider
 * can reproduce faithfully.
 */
export async function scanSkills(options = {}) {
  const roots = await getSkillRoots(options)
  const skills = []
  for (const root of roots) {
    for (const entry of await scanRoot(root.base)) {
      let text
      try {
        const info = await fs.stat(entry.path)
        if (!info.isFile() || info.size > MAX_SKILL_BYTES) continue
        text = await fs.readFile(entry.path, 'utf8')
      } catch {
        continue
      }
      const parsed = parseSkillText(text)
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
    const cwd = options.cwd ?? this.boundCwd
    const scanned = await this.scan({ home: this.home, agentsHome: this.agentsHome, cwd })
    const winners = pickWinningSkills(scanned)
    let hidden
    try {
      hidden = await this.getHiddenNames({ cwd })
    } catch (error) {
      // A corrupt policy must not become an implicit inherit. Conservatively
      // shadow every file-backed Skill in this agent's layer until repaired.
      this.logger.warn?.('[capability-manager] policy read failed; hiding locally backed Skills in this scope', error)
      hidden = new Set(winners.keys())
    }
    const names = hidden instanceof Set ? hidden : new Set(hidden ?? [])
    return [...winners.values()].filter(skill => names.has(skill.name)).map(toCandidate)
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
    const parsed = parseSkillText(text)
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

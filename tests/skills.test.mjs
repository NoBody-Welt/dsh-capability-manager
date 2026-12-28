import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  GateSkillProvider,
  findProjectRoot,
  parseSkillText,
  pickWinningSkills,
  scanSkills,
} from '../src/skills.js'

function skillText(name, overrides = '') {
  const lines = ['---', `name: ${name}`, `description: ${name} description`, 'whenToUse: use when testing']
  if (overrides !== '') lines.push(...overrides.split('\n'))
  lines.push('---', '', `# ${name}`, '', 'Body.')
  return lines.join('\n')
}

async function tree(t) {
  const root = await mkdtemp(join(tmpdir(), 'capability-manager-skills-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'home')
  const agentsHome = join(root, 'agents')
  const project = join(root, 'project')
  await mkdir(join(home, 'skills', 'user-skill'), { recursive: true })
  await mkdir(join(agentsHome, 'skills'), { recursive: true })
  await mkdir(join(project, '.git'), { recursive: true })
  await mkdir(join(project, '.dsh', 'skills', 'project-skill'), { recursive: true })
  await writeFile(join(home, 'skills', 'user-skill', 'SKILL.md'), skillText('user-skill'))
  await writeFile(join(project, '.dsh', 'skills', 'project-skill', 'SKILL.md'), skillText('project-skill', 'disable-model-invocation: true'))
  await writeFile(join(agentsHome, 'skills', 'flat-skill.md'), skillText('flat-skill', 'user-invocable: false'))
  return { root, home, agentsHome, project }
}

test('frontmatter parser reads official invocation flags and rejects malformed input', () => {
  const parsed = parseSkillText(skillText('demo', 'disable-model-invocation: true\nuser-invocable: false'))
  assert.ok('value' in parsed)
  assert.deepEqual(parsed.value.invocation, { modelInvocable: false, userInvocable: false })
  assert.equal(parsed.value.whenToUse, 'use when testing')
  assert.equal(parsed.value.content, '# demo\n\nBody.')
  assert.ok('error' in parseSkillText('no frontmatter'))
  assert.ok('error' in parseSkillText('---\nname: Bad Name\ndescription: x\n---'))
  assert.ok('error' in parseSkillText('---\nname: ok\n---'))
})

test('scanner covers user, shared-agent and project roots with official ranks', async (t) => {
  const { home, agentsHome, project } = await tree(t)
  assert.equal(await findProjectRoot(join(project, '.dsh', 'skills')), project)
  const skills = await scanSkills({ home, agentsHome, cwd: join(project, '.dsh', 'skills') })
  assert.deepEqual(skills.map(s => s.name), ['flat-skill', 'project-skill', 'user-skill'])
  const byName = new Map(skills.map(s => [s.name, s]))
  assert.equal(byName.get('project-skill').rank, 100)
  assert.equal(byName.get('project-skill').invocation.modelInvocable, false)
  assert.equal(byName.get('flat-skill').source, 'user-agents')
  assert.equal(byName.get('flat-skill').invocation.userInvocable, false)
})

test('project root discovery follows .git, not an inner .dsh directory', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'capability-manager-skill-root-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const project = join(root, 'repo')
  const nested = join(project, 'packages', 'app')
  const loose = join(root, 'loose', 'nested')
  await mkdir(join(project, '.git'), { recursive: true })
  await mkdir(join(nested, '.dsh'), { recursive: true })
  await mkdir(join(root, 'loose', '.dsh'), { recursive: true })
  await mkdir(loose, { recursive: true })
  assert.equal(await findProjectRoot(nested), project)
  assert.equal(await findProjectRoot(loose), loose)
})

test('same-name selection prefers the official stronger source', () => {
  const winner = pickWinningSkills([
    { name: 'shared', rank: 400, path: 'user' },
    { name: 'shared', rank: 100, path: 'project' },
    { name: 'other', rank: 500, path: 'other' },
  ])
  assert.equal(winner.get('shared').path, 'project')
  assert.equal(winner.get('other').path, 'other')
})

test('gate provider emits only hidden local skills and preserves allowed sources', async (t) => {
  const { home, agentsHome, project } = await tree(t)
  const provider = new GateSkillProvider({
    home,
    agentsHome,
    cwd: project,
    getHiddenNames: async () => new Set(['project-skill']),
    logger: { warn() {} },
  })
  const hidden = await provider.list({ cwd: project })
  assert.deepEqual(hidden.map(skill => skill.name), ['project-skill'])
  assert.deepEqual(hidden[0].invocation, { modelInvocable: false, userInvocable: false })
  assert.equal(hidden[0].rank, 0)
  const definition = await provider.get(hidden[0])
  assert.equal(definition.content, '# project-skill\n\nBody.')
  assert.deepEqual(definition.invocation, { modelInvocable: false, userInvocable: false })

  const allVisible = new GateSkillProvider({
    home,
    agentsHome,
    cwd: project,
    getHiddenNames: async () => new Set(),
    logger: { warn() {} },
  })
  assert.deepEqual(await allVisible.list({ cwd: project }), [])
})

test('gate provider fails closed when the policy cannot be read', async (t) => {
  const { home, agentsHome, project } = await tree(t)
  const provider = new GateSkillProvider({
    home,
    agentsHome,
    cwd: project,
    getHiddenNames: async () => { throw new Error('corrupt policy') },
    logger: { warn() {} },
  })
  const hidden = await provider.list({ cwd: project })
  assert.deepEqual(hidden.map(skill => skill.name), ['flat-skill', 'project-skill', 'user-skill'])
  assert.ok(hidden.every(skill => skill.invocation.modelInvocable === false && skill.invocation.userInvocable === false))
})

test('gate provider skips disk discovery when the hidden set is empty', async (t) => {
  const { home, agentsHome, project } = await tree(t)
  let scans = 0
  const provider = new GateSkillProvider({
    home,
    agentsHome,
    cwd: project,
    getHiddenNames: async () => new Set(),
    scan: async () => { scans += 1; return [] },
    logger: { warn() {} },
  })
  assert.deepEqual(await provider.list(), [])
  assert.equal(scans, 0)

  const hidden = new GateSkillProvider({
    home,
    agentsHome,
    cwd: project,
    getHiddenNames: async () => new Set(['user-skill']),
    scan: async options => { scans += 1; return scanSkills(options) },
    logger: { warn() {} },
  })
  assert.deepEqual((await hidden.list()).map(skill => skill.name), ['user-skill'])
  assert.equal(scans, 1)
})

test('large Skill bodies are probed for frontmatter but fully loaded on get()', async (t) => {
  const { home, agentsHome, project } = await tree(t)
  const directory = join(home, 'skills', 'big-skill')
  await mkdir(directory, { recursive: true })
  const body = 'x'.repeat(120000)
  await writeFile(join(directory, 'SKILL.md'), `---\nname: big-skill\ndescription: big skill description\n---\n\n${body}`)

  const scanned = await scanSkills({ home, agentsHome, cwd: project })
  const summary = scanned.find(skill => skill.name === 'big-skill')
  assert.ok(summary)
  assert.equal(summary.description, 'big skill description')

  const provider = new GateSkillProvider({
    home,
    agentsHome,
    cwd: project,
    getHiddenNames: async () => new Set(['big-skill']),
    logger: { warn() {} },
  })
  const [candidate] = await provider.list()
  assert.equal(candidate.name, 'big-skill')
  const definition = await provider.get(candidate)
  assert.equal(definition.content, body)
})

import { load as loadYaml } from 'js-yaml'

export const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
export const MAX_SKILL_BYTES = 1024 * 1024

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
 * Parse the frontmatter fields consumed by availability policy and editing.
 * Unknown frontmatter keys are preserved by callers because they edit and
 * write the original source, never a serialized copy of this result.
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

export function stripBom(text) {
  return typeof text === 'string' && text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text
}

export function validateSkillEditText(text, originalName) {
  if (typeof text !== 'string') return { error: 'Skill 内容必须是文本' }
  if (text.includes('\0')) return { error: 'Skill 内容不能包含 NUL 字符' }
  const parsed = parseSkillText(stripBom(text))
  if (!('value' in parsed)) return { error: parsed.error }
  if (parsed.value.name !== originalName) {
    return { error: `不能在编辑中修改 Skill 名称（原名称：${originalName}）` }
  }
  return parsed
}

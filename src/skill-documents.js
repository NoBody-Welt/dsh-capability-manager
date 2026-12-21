import { createHash, randomUUID } from 'node:crypto'
import { promises as fs } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { MAX_SKILL_BYTES } from './skill-format.js'

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export function digestBuffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export function targetIdForPath(targetPath) {
  return `skilldoc-${createHash('sha256').update(resolve(targetPath)).digest('hex').slice(0, 24)}`
}

export function detectEol(text) {
  const crlf = (text.match(/\r\n/g) ?? []).length
  const lf = (text.replace(/\r\n/g, '').match(/\n/g) ?? []).length
  if (crlf > 0 && lf > 0) return 'mixed'
  if (crlf > 0) return 'crlf'
  return 'lf'
}

export async function readSkillSource(targetPath) {
  const stat = await fs.stat(targetPath)
  if (!stat.isFile()) {
    const error = new Error('Skill 目标不是普通文件')
    error.code = 'target-not-file'
    throw error
  }
  if (stat.size > MAX_SKILL_BYTES) {
    const error = new Error('Skill 文件超过 1 MiB 上限')
    error.code = 'target-too-large'
    throw error
  }
  const buffer = await fs.readFile(targetPath)
  let content
  try {
    content = UTF8.decode(buffer)
  } catch {
    const error = new Error('Skill 文件不是有效的 UTF-8 文本')
    error.code = 'target-invalid-utf8'
    throw error
  }
  const bom = buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF
  return {
    content,
    sha256: digestBuffer(buffer),
    size: buffer.length,
    eol: detectEol(content),
    bom,
  }
}

/**
 * Keep the file's original BOM and dominant line-ending style when the browser
 * text field returns LF-normalized text. Parsing/validation still runs on the
 * returned string; the caller writes it as UTF-8 without reserializing YAML.
 */
export function preserveOriginalTextShape(input, originalBuffer) {
  const originalBom = originalBuffer.length >= 3 && originalBuffer[0] === 0xEF && originalBuffer[1] === 0xBB && originalBuffer[2] === 0xBF
  let text = input.charCodeAt(0) === 0xFEFF ? input.slice(1) : input
  const original = originalBuffer.toString('utf8').replace(/^\uFEFF/, '')
  const eol = detectEol(original)
  if (eol === 'crlf') text = text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n')
  else if (eol === 'lf') text = text.replace(/\r\n/g, '\n')
  return `${originalBom ? '\uFEFF' : ''}${text}`
}

export async function writeSkillSourceAtomic(targetPath, text) {
  const info = await fs.stat(targetPath)
  const temp = join(dirname(targetPath), `.${basename(targetPath)}.${randomUUID()}.tmp`)
  let handle
  try {
    handle = await fs.open(temp, 'wx', info.mode & 0o777)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    await fs.rename(temp, targetPath)
  } catch (error) {
    if (handle) await handle.close().catch(() => {})
    await fs.rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

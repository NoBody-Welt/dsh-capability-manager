import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))

test('client v2 wires the shared card/detail/editor UI and safe Markdown renderer into the built bundle', async () => {
  const v2 = await readFile(join(root, 'src', 'client', 'v2.jsx'), 'utf8')
  const entry = await readFile(join(root, 'src', 'client', 'index.jsx'), 'utf8')
  const bundle = await readFile(join(root, 'lib', 'client.js'), 'utf8')
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  assert.match(v2, /export const V2_CSS/)
  assert.match(v2, /ReactMarkdown/)
  assert.match(v2, /skipHtml/)
  assert.match(v2, /urlTransform=\{safeUrlTransform\}/)
  assert.match(v2, /dsh-cm2-card/)
  assert.match(v2, /is-editor/)
  assert.match(v2, /openSkillLocation/)
  assert.match(v2, /复制路径/)
  assert.match(v2, /在文件管理器中显示/)
  assert.doesNotMatch(v2, /dangerouslySetInnerHTML/)
  assert.match(entry, /style\.textContent = V2_CSS/)
  assert.match(entry, /return <V2Page \/>/)
  assert.match(entry, /return <V2OverlayHost \/>/)
  assert.match(entry, /return <V2ConversationButton sessionId=\{sessionId\} \/>/)
  assert.ok(bundle.includes('dsh-cm2-card'), 'built client includes the new card surface')
  assert.ok(bundle.includes('dsh-cm2-editor-grid'), 'built client includes the editor')
  assert.ok(bundle.includes(`id: "${manifest.name}"`), 'built client loader id matches the package name')
  assert.ok(bundle.length < 2_000_000, 'client bundle stays below the coarse size budget')
})

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  attributeToolName,
  canUseDirectToolGate,
  computeDeniedTools,
  isAmbiguousServerName,
} from '../src/mcp.js'

test('tool attribution requires a unique delimiter-bounded server prefix', () => {
  const servers = ['github', 'linear', 'a', 'a__b']
  assert.equal(attributeToolName('mcp__github__create_issue', servers), 'github')
  assert.equal(attributeToolName('mcp__linear__list_issues', servers), 'linear')
  assert.equal(attributeToolName('mcp__a__tool', servers), 'a')
  assert.equal(attributeToolName('mcp__a__b__tool', servers), undefined)
  assert.equal(attributeToolName('mcp__unknown__tool', servers), undefined)
  assert.equal(attributeToolName('github__tool', servers), undefined)
  assert.equal(attributeToolName('mcp__github__', servers), undefined)
})

test('nested double-underscore server names are marked ambiguous', () => {
  assert.equal(isAmbiguousServerName('a', ['a', 'a__b']), true)
  assert.equal(isAmbiguousServerName('a__b', ['a', 'a__b']), true)
  assert.equal(isAmbiguousServerName('ab', ['a', 'ab']), false)
  assert.equal(canUseDirectToolGate('a', ['a', 'a__b']), false)
  assert.equal(canUseDirectToolGate('github', ['github', 'linear']), true)
})

test('denied tools only include uniquely owned tools of hidden servers', () => {
  const servers = ['github', 'linear']
  const tools = [
    'mcp__github__create_issue',
    'mcp__github__list_prs',
    'mcp__linear__issue',
    'read_file',
    'mcp__github__',
  ]
  assert.deepEqual(computeDeniedTools(tools, ['github'], servers), [
    'mcp__github__create_issue',
    'mcp__github__list_prs',
  ])
  assert.deepEqual(computeDeniedTools(tools, [], servers), [])
  assert.deepEqual(computeDeniedTools(tools, ['github', 'linear'], servers), [
    'mcp__github__create_issue',
    'mcp__github__list_prs',
    'mcp__linear__issue',
  ])
})

test('ambiguous server names never yield a partial deny list', () => {
  const tools = ['mcp__a__tool', 'mcp__a__b__tool']
  assert.deepEqual(computeDeniedTools(tools, ['a'], ['a', 'a__b']), [])
})

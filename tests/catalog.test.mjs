import assert from 'node:assert/strict'
import test from 'node:test'
import {
  attachCatalogSurfaceReplace,
  findVisibleCatalogSeq,
  isSkillCatalogUpdate,
  replaceCatalogUpdates,
} from '../src/catalog.js'

function user(text) {
  return { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function system(text) {
  return { role: 'system', content: [{ type: 'text', text }], source: { kind: 'system-prompt', sections: [] } }
}

function catalog(entries, update = false) {
  return {
    role: 'user',
    content: [{ type: 'text', text: '<system-reminder>skill catalog</system-reminder>' }],
    source: {
      kind: 'skill-catalog',
      form: 'catalog',
      entries,
      ...(update ? { update: true } : {}),
    },
  }
}

/** Minimal Session surface fold mirroring dsh-session-store for user/message nodes. */
function fakeSession() {
  const events = []
  const nodes = []
  const session = {
    events,
    surface: { nodes },
    failReplace: false,
    append(type, data, options = {}) {
      const seq = events.length
      const op = options.surfaceOp ?? 'append'
      if (op !== 'append') {
        if (session.failReplace) throw new Error('surface append rejected')
        const start = nodes.indexOf(op.startSeq)
        const end = nodes.indexOf(op.endSeq)
        assert.notEqual(start, -1, 'replace start must be on the current surface')
        assert.notEqual(end, -1, 'replace end must be on the current surface')
        const shadowed = nodes.slice(start, end + 1)
        for (const nodeSeq of shadowed) {
          assert.ok(options.sourceEventSeqs?.includes(nodeSeq), 'sourceEventSeqs must cite every shadowed node')
        }
        nodes.splice(start, end - start + 1, seq)
      } else {
        nodes.push(seq)
      }
      const event = {
        seq,
        type,
        data,
        surfaceOp: op,
        ...(options.sourceEventSeqs ? { sourceEventSeqs: options.sourceEventSeqs } : {}),
      }
      events.push(event)
      return event
    },
    eventAt(seq) {
      return events[seq]
    },
  }
  return session
}

function visibleCatalogEvents(session) {
  return session.surface.nodes
    .map(seq => session.eventAt(seq))
    .filter(event => event?.type === 'user/message' && event.data?.source?.kind === 'skill-catalog')
}

function seedSession() {
  const session = fakeSession()
  session.append('system/message', { message: system('system') })
  session.append('user/message', user('first'), { surfaceOp: 'append' })
  const initial = catalog([{ name: 'alpha', description: 'alpha' }])
  const originalEvent = session.append('user/message', initial, { surfaceOp: 'append' })
  session.append('assistant/message', { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } }, { surfaceOp: 'append' })
  session.append('user/message', user('second'), { surfaceOp: 'append' })
  return { session, initial, originalEvent }
}

test('catalog helpers only classify the official replacement-catalog shape', () => {
  assert.equal(isSkillCatalogUpdate(catalog([], true)), true)
  assert.equal(isSkillCatalogUpdate(catalog([])), false)
  assert.equal(isSkillCatalogUpdate(user('plain')), false)
  assert.equal(isSkillCatalogUpdate(undefined), false)
  assert.equal(isSkillCatalogUpdate({ source: { kind: 'skill-catalog', update: 'yes' } }), false)
})

test('first catalog publication stays on the normal append path', () => {
  const session = fakeSession()
  const first = catalog([{ name: 'alpha', description: 'alpha' }])
  const decision = { kind: 'enter', messages: [user('hello'), first] }
  assert.equal(replaceCatalogUpdates(session, decision), decision)
  assert.equal(session.events.length, 0)
  assert.equal(findVisibleCatalogSeq(session), undefined)

  // An "update" without any visible previous catalog cannot be replaced.
  const orphanUpdate = catalog([{ name: 'beta', description: 'beta' }], true)
  const orphanDecision = { kind: 'enter', messages: [user('hello'), orphanUpdate] }
  assert.equal(replaceCatalogUpdates(session, orphanDecision), orphanDecision)
  assert.equal(session.events.length, 0)
})

test('a catalog update replaces the previous visible catalog node in place', () => {
  const { session, initial, originalEvent } = seedSession()
  const replacement = catalog([{ name: 'beta', description: 'beta' }], true)
  const keep = user('third')
  const decision = { kind: 'enter', messages: [keep, replacement] }
  const result = replaceCatalogUpdates(session, decision)

  assert.notEqual(result, decision)
  assert.deepEqual(result.messages, [keep])

  const visible = visibleCatalogEvents(session)
  assert.equal(visible.length, 1)
  assert.equal(visible[0].data, replacement)
  // The replacement node occupies the old catalog node's surface position.
  assert.equal(session.surface.nodes.indexOf(visible[0].seq), 2)
  assert.equal(session.events[visible[0].seq].surfaceOp.op, 'replace')
  assert.deepEqual(session.events[visible[0].seq].sourceEventSeqs, [originalEvent.seq])

  // The append-only log still contains the original catalog event untouched.
  assert.equal(session.events[originalEvent.seq], originalEvent)
  assert.equal(session.events[originalEvent.seq].data, initial)
})

test('repeated toggles keep exactly one model-visible catalog and keep every logged event', () => {
  const { session, initial, originalEvent } = seedSession()
  const versions = [
    catalog([{ name: 'alpha', description: 'alpha' }, { name: 'beta', description: 'beta' }]),
    catalog([{ name: 'beta', description: 'beta' }]),
    catalog([{ name: 'alpha', description: 'alpha' }]),
  ]

  for (const version of versions) {
    const update = { ...version, source: { ...version.source, update: true } }
    const keep = user('next')
    const result = replaceCatalogUpdates(session, { kind: 'enter', messages: [keep, update] })
    assert.deepEqual(result.messages, [keep])
  }

  const visible = visibleCatalogEvents(session)
  assert.equal(visible.length, 1)
  assert.equal(visible[0].data.source.entries[0].name, 'alpha')
  assert.equal(visible[0].data.source.update, true)

  // Every original + update event remains in the append-only log.
  const loggedCatalogs = session.events.filter(event => event.data?.source?.kind === 'skill-catalog')
  assert.equal(loggedCatalogs.length, 1 + versions.length)
  assert.equal(session.events[originalEvent.seq].data, initial)
})

test('multiple update messages in one decision are folded into one visible catalog', () => {
  const { session, originalEvent } = seedSession()
  const first = catalog([{ name: 'one', description: 'one' }], true)
  const second = catalog([{ name: 'two', description: 'two' }], true)
  const keep = user('third')
  const result = replaceCatalogUpdates(session, { kind: 'enter', messages: [keep, first, second] })

  assert.deepEqual(result.messages, [keep])
  const visible = visibleCatalogEvents(session)
  assert.equal(visible.length, 1)
  assert.equal(visible[0].data, second)

  const replacements = session.events.filter(event => event.surfaceOp?.op === 'replace')
  assert.equal(replacements.length, 2)
  assert.deepEqual(replacements[0].sourceEventSeqs, [originalEvent.seq])
  assert.deepEqual(replacements[1].sourceEventSeqs, [replacements[0].seq])
})

test('missing surface APIs or a rejected append leave the decision unchanged', () => {
  const update = catalog([{ name: 'beta', description: 'beta' }], true)
  const keep = user('third')
  const decision = { kind: 'enter', messages: [keep, update] }

  assert.equal(replaceCatalogUpdates(undefined, decision), decision)
  assert.equal(replaceCatalogUpdates({}, decision), decision)
  assert.equal(replaceCatalogUpdates({ append() {} }, decision), decision)
  const rejectDecision = { kind: 'reject' }
  assert.equal(replaceCatalogUpdates({ append() {} }, rejectDecision), rejectDecision)

  const { session } = seedSession()
  session.failReplace = true
  const errors = []
  assert.equal(replaceCatalogUpdates(session, decision, error => errors.push(error)), decision)
  assert.equal(session.events.filter(event => event.surfaceOp?.op === 'replace').length, 0)
  assert.equal(errors.length, 1)
})

test('attachCatalogSurfaceReplace registers a prepended pre-step waterfall listener', async () => {
  const hooks = []
  const ctx = {
    on(event, listener, options) {
      hooks.push({ event, listener, options })
      return () => {}
    },
  }
  const off = attachCatalogSurfaceReplace(ctx, { warn() {} })
  assert.equal(typeof off, 'function')
  assert.equal(hooks.length, 1)
  assert.equal(hooks[0].event, 'agent/pre-step')
  assert.equal(hooks[0].options?.prepend, true)

  const { session } = seedSession()
  const update = catalog([{ name: 'beta', description: 'beta' }], true)
  const keep = user('third')
  let innerCalls = 0
  const decision = await hooks[0].listener(
    { agent: { session }, signal: new AbortController().signal },
    async () => {
      innerCalls += 1
      return { kind: 'enter', messages: [keep, update] }
    },
  )
  assert.equal(innerCalls, 1)
  assert.deepEqual(decision.messages, [keep])
  assert.equal(visibleCatalogEvents(session).length, 1)
  assert.equal(visibleCatalogEvents(session)[0].data, update)
})

test('attachCatalogSurfaceReplace falls back on aborted steps and append failures', async () => {
  let listener
  const ctx = { on(event, fn) { listener = fn; return () => {} } }
  attachCatalogSurfaceReplace(ctx, { warn() {} })

  const abortedSession = seedSession().session
  const abortedUpdate = catalog([{ name: 'beta', description: 'beta' }], true)
  const abortedDecision = { kind: 'enter', messages: [user('third'), abortedUpdate] }
  const aborted = new AbortController()
  aborted.abort()
  const fromAborted = await listener(
    { agent: { session: abortedSession }, signal: aborted.signal },
    async () => abortedDecision,
  )
  assert.equal(fromAborted, abortedDecision)
  assert.equal(visibleCatalogEvents(abortedSession).length, 1)
  assert.equal(visibleCatalogEvents(abortedSession)[0].data.source.update, undefined)

  const warnings = []
  let failingListener
  attachCatalogSurfaceReplace(
    { on(event, fn) { failingListener = fn; return () => {} } },
    { warn: (...args) => warnings.push(args) },
  )
  const failingSession = seedSession().session
  failingSession.failReplace = true
  const failingDecision = { kind: 'enter', messages: [user('third'), catalog([{ name: 'beta', description: 'beta' }], true)] }
  const fromFailure = await failingListener(
    { agent: { session: failingSession }, signal: new AbortController().signal },
    async () => failingDecision,
  )
  assert.equal(fromFailure, failingDecision)
  assert.ok(warnings.length >= 1)
})

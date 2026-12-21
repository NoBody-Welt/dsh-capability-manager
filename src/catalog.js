/**
 * Surface-replace compatibility layer for the session skill catalog emitted
 * by dsh-tool-skill.
 *
 * DSH publishes its skill catalog as a user message whose source is
 * `{ kind: 'skill-catalog', form: 'catalog' }`. When the effective catalog
 * changes, dsh-tool-skill returns a fresh, complete catalog with
 * `source.update === true` in the `agent/pre-step` decision and agent-loop
 * appends it to the Session. Every earlier catalog message stays on the
 * model-visible surface, so repeated Skill toggles keep paying for all old
 * copies even though the newest one says it replaces them.
 *
 * The Session layer already supports append-only surface replacement: a new
 * message may carry a `surfaceOp` that replaces one existing surface node.
 * We intercept the catalog update after dsh-tool-skill has produced it, append
 * it ourselves as a replacement of the previous visible catalog node, and
 * remove it from the decision so agent-loop does not append a second copy.
 * Only the newest catalog reaches the model; the append-only Session log (and
 * the human transcript) keep the original events.
 *
 * Everything here is best-effort: if the Session surface, append API or the
 * expected message shape is unavailable, the original decision is returned
 * unchanged and the normal append path remains the fallback.
 */

export const SKILL_CATALOG_SOURCE_KIND = 'skill-catalog'

/** Whether a user message produced by dsh-tool-skill is a replacement catalog. */
export function isSkillCatalogUpdate(message) {
  return Boolean(
    message
    && typeof message === 'object'
    && message.source
    && typeof message.source === 'object'
    && message.source.kind === SKILL_CATALOG_SOURCE_KIND
    && message.source.update === true,
  )
}

/** Sequence of the last still-visible skill catalog node on the model surface. */
export function findVisibleCatalogSeq(session) {
  let nodes
  try {
    nodes = session?.surface?.nodes
  } catch {
    return undefined
  }
  if (!Array.isArray(nodes) || typeof session?.eventAt !== 'function') return undefined
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const seq = nodes[index]
    let event
    try {
      event = session.eventAt(seq)
    } catch {
      continue
    }
    if (event?.type === 'user/message' && event.data?.source?.kind === SKILL_CATALOG_SOURCE_KIND) return seq
  }
  return undefined
}

/**
 * Turn catalog update messages in a `PreStepDecision` into append-only surface
 * replacements over the previous visible catalog node.
 *
 * @param session Session whose model-visible surface should keep one catalog.
 * @param decision `agent/pre-step` decision returned by the inner waterfall.
 * @param onError Optional reporter for failed replacements (best-effort).
 * @returns The updated decision, or the original decision when nothing was
 *   replaced (first publication, missing APIs, or failure).
 */
export function replaceCatalogUpdates(session, decision, onError) {
  if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
  const updates = decision.messages.filter(isSkillCatalogUpdate)
  if (updates.length === 0) return decision
  if (typeof session?.append !== 'function') return decision

  const report = error => {
    try {
      onError?.(error)
    } catch {}
  }

  let target
  try {
    target = findVisibleCatalogSeq(session)
  } catch (error) {
    report(error)
    return decision
  }
  // First publication (or no visible catalog after compaction): keep the
  // normal append path, otherwise the model would never receive a catalog.
  if (target === undefined) return decision

  const consumed = new Set()
  for (const message of updates) {
    if (target === undefined) break
    let event
    try {
      event = session.append('user/message', message, {
        surfaceOp: { op: 'replace', startSeq: target, endSeq: target },
        sourceEventSeqs: [target],
      })
    } catch (error) {
      report(error)
      break
    }
    // The append committed: this update must not be handed to agent-loop a
    // second time, even if a malformed return value hides the new seq.
    consumed.add(message)
    target = event?.seq
  }
  if (consumed.size === 0) return decision
  return {
    ...decision,
    messages: decision.messages.filter(message => !consumed.has(message)),
  }
}

/**
 * Register the prepended `agent/pre-step` waterfall listener.
 *
 * A prepended listener is outermost: after `await next()` it receives the
 * decision after dsh-tool-skill has added any catalog update message.
 *
 * @param ctx Host plugin context.
 * @param options.warn Optional warning reporter.
 * @returns The listener disposer (or a no-op when registration failed).
 */
export function attachCatalogSurfaceReplace(ctx, { warn } = {}) {
  const report = typeof warn === 'function' ? warn : () => {}
  const off = ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      if (payload?.signal?.aborted === true) return decision
      return replaceCatalogUpdates(
        payload?.agent?.session,
        decision,
        error => report('Skill catalog surface replacement failed; keeping the original append', error),
      )
    } catch (error) {
      report('Skill catalog surface replacement failed; keeping the original append', error)
      return decision
    }
  }, { prepend: true })
  return typeof off === 'function' ? off : () => {}
}

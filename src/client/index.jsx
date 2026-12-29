import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import {
  V2_CSS,
  V2Page,
  V2OverlayHost,
  V2ConversationButton,
  CapabilitySettingsCard,
  openOverlay as openV2Overlay,
  closeOverlay as closeV2Overlay,
  subscribeOverlay as subscribeV2Overlay,
  getOverlaySnapshot as getV2Snapshot,
} from './v2.jsx'

export const inject = ['slots', 'contextMenus', 'inputTriggers']

const PANEL_ID = 'capability-manager'
const MENU_ICON_KEY = 'capability-manager.action'
const MENU_END_ORDER = 1_000_000
const API_ROOT = 'api/capability-manager'
const HIDE_READONLY_KEY = 'dsh-capability-manager.hideReadOnly'
const LEGACY_HIDE_READONLY_KEY = 'dsh-capability-center.hideReadOnly'
const POLICY_EPOCH_KEY = 'dsh-capability-manager.policyEpoch'
const POLICY_EVENT = 'dsh-capability-manager:policy'

let overlayState = null
let overlayCloseGuard = null
const overlayListeners = new Set()

function emitOverlay() {
  for (const listener of [...overlayListeners]) listener()
}

function openOverlay(next) {
  openV2Overlay(next)
}

function setOverlayCloseGuard(guard) {
  overlayCloseGuard = guard
}

function closeOverlay(force = false) {
  return closeV2Overlay(force)
}

function subscribeOverlay(listener) {
  return subscribeV2Overlay(listener)
}

function getOverlaySnapshot() {
  return getV2Snapshot()
}

const hideReadOnlyListeners = new Set()
let hideReadOnlyPreference = false
try {
  if (typeof window !== 'undefined') {
    let stored = window.localStorage.getItem(HIDE_READONLY_KEY)
    if (stored === null) {
      const legacy = window.localStorage.getItem(LEGACY_HIDE_READONLY_KEY)
      if (legacy !== null) {
        stored = legacy
        window.localStorage.setItem(HIDE_READONLY_KEY, legacy)
        window.localStorage.removeItem(LEGACY_HIDE_READONLY_KEY)
      }
    }
    hideReadOnlyPreference = stored === '1'
  }
} catch {}

function subscribeHideReadOnly(listener) {
  hideReadOnlyListeners.add(listener)
  return () => hideReadOnlyListeners.delete(listener)
}

function getHideReadOnlySnapshot() {
  return hideReadOnlyPreference
}

function setHideReadOnlyPreference(next) {
  hideReadOnlyPreference = next === true
  try {
    if (typeof window !== 'undefined') window.localStorage.setItem(HIDE_READONLY_KEY, hideReadOnlyPreference ? '1' : '0')
  } catch {}
  for (const listener of [...hideReadOnlyListeners]) listener()
}

let policyEpoch = 0
const slashHiddenCache = new Map()
const lastHiddenBySession = new Map()
const lexiconListeners = new Map()

function notifyLexicon(sessionId) {
  for (const listener of [...(lexiconListeners.get(sessionId) ?? [])]) {
    try {
      listener()
    } catch {}
  }
}

function sameNameSet(left, right) {
  if (left === right) return true
  if (!left || !right || left.size !== right.size) return false
  for (const name of left) if (!right.has(name)) return false
  return true
}

function bumpPolicyEpoch() {
  policyEpoch += 1
  slashHiddenCache.clear()
}

function broadcastPolicyChange() {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(POLICY_EPOCH_KEY, `${Date.now()}:${Math.random()}`)
    }
  } catch {}
}

async function apiRequest(path, options = {}) {
  const headers = { ...(options.headers ?? {}) }
  if (options.method === 'POST') {
    headers['content-type'] = 'application/json'
    headers['x-dsh-capability-manager'] = '1'
  }
  let response
  try {
    response = await fetch(`${API_ROOT}/${path}`, {
      method: options.method ?? 'GET',
      headers,
      credentials: 'same-origin',
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    })
  } catch (error) {
    throw new Error(error instanceof Error ? `无法连接能力管理：${error.message}` : '无法连接能力管理')
  }
  let body = {}
  const text = await response.text()
  try {
    body = text === '' ? {} : JSON.parse(text)
  } catch {
    body = {}
  }
  if (!response.ok) {
    const error = new Error(body.message || body.error || `请求失败（HTTP ${response.status}）`)
    error.status = response.status
    error.code = body.error
    error.revision = body.revision
    throw error
  }
  return body
}

function inventoryQuery(kind, id) {
  const params = new URLSearchParams({ kind })
  if (typeof id === 'string' && id !== '') params.set('id', id)
  return params.toString()
}

async function fetchInventory(kind, id) {
  return apiRequest(`inventory?${inventoryQuery(kind, id)}`)
}

async function submitDecision(kind, id, capabilityKey, value, expectedRevision) {
  const payload = { kind, capabilityKey, value, expectedRevision }
  if (kind !== 'global') payload.id = id
  return apiRequest('decision', { method: 'POST', body: payload })
}

async function fetchDetail(kind, id, capabilityKey, targetId, forEdit = false) {
  const params = new URLSearchParams({ kind, capabilityKey })
  if (typeof id === 'string' && id !== '') params.set('id', id)
  if (typeof targetId === 'string' && targetId !== '') params.set('targetId', targetId)
  if (forEdit) params.set('forEdit', '1')
  return apiRequest(`detail?${params.toString()}`)
}

async function saveSkillContent(kind, id, capabilityKey, targetId, expectedSha256, content) {
  const payload = { kind, capabilityKey, targetId, expectedSha256, content }
  if (kind !== 'global') payload.id = id
  return apiRequest('skill-content', { method: 'POST', body: payload })
}

async function saveMcpConfig(kind, id, capabilityKey, expectedRevision, fields) {
  const payload = { kind, capabilityKey, expectedRevision, fields }
  if (kind !== 'global') payload.id = id
  return apiRequest('mcp-config', { method: 'POST', body: payload })
}

async function hiddenSkillsForSession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return new Set()
  const now = Date.now()
  const cached = slashHiddenCache.get(sessionId)
  if (cached && cached.epoch === policyEpoch && now - cached.at < 3000) return cached.hidden
  // Lightweight endpoint: hidden local Skill names only. The full inventory
  // (official Skill listings, MCP catalog, policy counts) is not needed here.
  const data = await apiRequest(`hidden-skills?${inventoryQuery('session', sessionId)}`)
  const hidden = new Set(Array.isArray(data.names) ? data.names : [])
  const previous = lastHiddenBySession.get(sessionId)
  slashHiddenCache.set(sessionId, { epoch: policyEpoch, at: Date.now(), hidden })
  lastHiddenBySession.set(sessionId, hidden)
  if (!sameNameSet(previous, hidden)) notifyLexicon(sessionId)
  return hidden
}

/**
 * Compatibility filter for the built-in '/' Skill menu.
 *
 * The official client caches skills/list per Session and does not listen to
 * policy changes. We wrap the already registered `/skill` source's candidates
 * function so hidden names are removed even from a cached upstream list. This
 * is best-effort (it relies on the current input-trigger source table), and is
 * never used for the model-facing catalog: the Host provider enforces that.
 */
function setupSlashFilter(ctx) {
  const input = ctx.get('inputTriggers')
  if (!input) return () => {}
  let disposed = false
  let restore
  let attempts = 0
  let retryTimer
  const attempt = () => {
    if (disposed) return
    let sources
    try {
      sources = input.live?.sources
    } catch {}
    const source = Array.isArray(sources)
      ? sources.find(candidate => candidate?.trigger === '/' && candidate?.name === 'skill')
      : undefined
    if (!source) {
      if (attempts < 50) {
        attempts += 1
        retryTimer = setTimeout(attempt, 100)
      }
      return
    }
    const original = source.candidates
    const originalLexicon = source.lexicon
    const originalSubscribeLexicon = source.subscribeLexicon
    try {
      source.candidates = async (session, request) => {
        const items = await original.call(source, session, request)
        if (!Array.isArray(items) || request?.signal?.aborted) return items
        try {
          const hidden = await hiddenSkillsForSession(session?.sessionId)
          return hidden.size === 0 ? items : items.filter(item => !hidden.has(item?.name))
        } catch {
          const fallback = lastHiddenBySession.get(session?.sessionId) ?? slashHiddenCache.get(session?.sessionId)?.hidden
          if (fallback) return fallback.size > 0 ? items.filter(item => !fallback.has(item?.name)) : items
          // Unknown visibility is not permission to show a possibly hidden
          // Skill. The Host still enforces; make the menu fail closed too.
          return []
        }
      }
      if (typeof originalLexicon === 'function') {
        source.lexicon = (session, ...args) => {
          const names = originalLexicon.call(source, session, ...args)
          const hidden = lastHiddenBySession.get(session?.sessionId)
          if (!Array.isArray(names) || !hidden || hidden.size === 0) return names
          return names.filter(name => !hidden.has(name))
        }
      }
      if (typeof originalSubscribeLexicon === 'function') {
        source.subscribeLexicon = (session, listener) => {
          const offOriginal = originalSubscribeLexicon.call(source, session, listener)
          const key = session?.sessionId
          const listeners = lexiconListeners.get(key) ?? new Set()
          listeners.add(listener)
          lexiconListeners.set(key, listeners)
          return () => {
            try {
              offOriginal?.()
            } catch {}
            listeners.delete(listener)
            if (listeners.size === 0) lexiconListeners.delete(key)
          }
        }
      }
      restore = () => {
        source.candidates = original
        if (typeof originalLexicon === 'function') source.lexicon = originalLexicon
        if (typeof originalSubscribeLexicon === 'function') source.subscribeLexicon = originalSubscribeLexicon
        lexiconListeners.clear()
      }
    } catch {}
  }
  attempt()
  return () => {
    disposed = true
    clearTimeout(retryTimer)
    try {
      restore?.()
    } catch {}
  }
}

const CSS = `
.dsh-cm-page { height:100%; overflow:auto; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); }
.dsh-cm-page-inner { max-width:1000px; margin:0 auto; padding:24px 24px 44px; }
.dsh-cm-scope { color:var(--dsw-alias-label-primary); font-size:13px; line-height:1.5; }
.dsh-cm-scope *, .dsh-cm-scope *::before, .dsh-cm-scope *::after { box-sizing:border-box; }
.dsh-cm-head { display:flex; align-items:flex-start; gap:14px; margin-bottom:10px; }
.dsh-cm-head-text { flex:1; min-width:0; }
.dsh-cm-title { margin:0; font-size:20px; line-height:1.25; font-weight:600; letter-spacing:-.01em; overflow-wrap:anywhere; }
.dsh-cm-compact .dsh-cm-title { font-size:17px; }
.dsh-cm-subtitle { margin:6px 0 0; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1.5; overflow-wrap:anywhere; }
.dsh-cm-close { flex:none; display:inline-flex; align-items:center; justify-content:center; height:28px; padding:0 10px; border:0; border-radius:var(--dsw-radius-sm); background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:12px; line-height:18px; font-weight:500; cursor:pointer; }
.dsh-cm-close:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.dsh-cm-close:focus-visible { outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:2px; }
.dsh-cm-toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin:12px 0; }
.dsh-cm-search { flex:1 1 200px; min-width:140px; height:32px; border:0.5px solid var(--dsw-alias-border-l4); border-radius:var(--dsw-radius-md); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); padding:0 8px; font:inherit; font-size:14px; line-height:22px; outline:none; }
.dsh-cm-search::placeholder { color:var(--dsw-alias-label-tertiary); }
.dsh-cm-search:focus { border-color:var(--dsw-alias-state-business-primary); }
.dsh-cm-tabs { display:inline-flex; flex-wrap:wrap; align-items:center; gap:2px; padding:4px; border-radius:var(--dsw-radius-md); background:var(--dsw-alias-interactive-bg-hover); }
.dsh-cm-tab { height:28px; border:0; border-radius:var(--dsw-radius-sm); background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:13px; line-height:20px; font-weight:500; padding:0 14px; cursor:pointer; white-space:nowrap; transition:color 120ms ease; }
.dsh-cm-tab:hover { color:var(--dsw-alias-label-primary); }
.dsh-cm-tab.is-active { background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); box-shadow:var(--dsw-elevation-soft); }
.dsh-cm-tab:focus-visible { outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:-2px; }
.dsh-cm-notice { margin:10px 0; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1.55; padding:9px 11px; }
.dsh-cm-notice.is-warn { border-color:var(--dsw-alias-state-warn-primary); color:var(--dsw-alias-label-primary); }
.dsh-cm-notice.is-error { border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-label-primary); }
.dsh-cm-section { margin-top:16px; }
.dsh-cm-section-title { display:flex; align-items:center; gap:7px; margin:0 0 2px; font-size:12px; font-weight:600; color:var(--dsw-alias-label-secondary); letter-spacing:.01em; }
.dsh-cm-count { display:inline-flex; align-items:center; justify-content:center; min-width:18px; height:18px; padding:0 5px; border-radius:9px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:11px; font-weight:500; letter-spacing:0; }
.dsh-cm-row { display:flex; align-items:flex-start; gap:12px; padding:11px 0; border-top:1px solid var(--dsw-alias-border-l1); content-visibility:auto; contain-intrinsic-size:auto 84px; }
.dsh-cm-row.is-skill .dsh-cm-name { font-size:15px; line-height:1.4; font-weight:600; letter-spacing:-.005em; }
.dsh-cm-glyph { flex:none; display:inline-flex; align-items:center; justify-content:center; width:30px; height:30px; border:0; border-radius:8px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:11px; font-weight:600; letter-spacing:.02em; }
.dsh-cm-glyph.is-skill, .dsh-cm-glyph.is-mcp { color:var(--dsw-alias-label-secondary); }
.dsh-cm-main { flex:1; min-width:0; }
.dsh-cm-name-line { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
.dsh-cm-name { font-weight:600; overflow-wrap:anywhere; }
.dsh-cm-badge { display:inline-flex; align-items:center; border:0; border-radius:var(--dsw-radius-xs); background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:10px; line-height:1.4; padding:1px 6px; white-space:nowrap; }
.dsh-cm-badge.is-warn { color:var(--dsw-alias-label-primary); box-shadow:inset 0 0 0 1px var(--dsw-alias-state-warn-primary); }
.dsh-cm-badge.is-idle { color:var(--dsw-alias-label-tertiary); }
.dsh-cm-badge.is-error { color:var(--dsw-alias-label-primary); box-shadow:inset 0 0 0 1px var(--dsw-alias-state-error-primary); }
.dsh-cm-desc { margin:4px 0 0; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1.55; overflow-wrap:anywhere; }
.dsh-cm-meta { margin-top:6px; display:flex; flex-wrap:wrap; align-items:center; gap:4px 9px; font-size:11px; color:var(--dsw-alias-label-secondary); }
.dsh-cm-meta strong { color:var(--dsw-alias-label-primary); font-weight:600; }
.dsh-cm-meta .dsh-cm-meta-warn { color:var(--dsw-alias-state-warn-primary); }
.dsh-cm-partial-note { margin:5px 0 0; color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.5; }
.dsh-cm-control { flex:none; display:flex; align-items:center; gap:8px; padding-top:1px; }
.dsh-cm-pref { display:inline-flex; align-items:center; gap:8px; margin-left:auto; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:20px; white-space:nowrap; }
.dsh-cm-switch { box-sizing:border-box; position:relative; flex:0 0 auto; width:36px; height:20px; padding:2px; border:0; border-radius:999px; corner-shape:round; background:var(--dsw-alias-border-l3); cursor:pointer; }
.dsh-cm-switch:focus-visible { outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:2px; }
.dsh-cm-switch:disabled { cursor:default; opacity:.5; }
.dsh-cm-switch[aria-checked='true'] { background:var(--dsw-alias-brand-primary); }
.dsh-cm-switch-thumb { display:block; width:16px; height:16px; border-radius:50%; corner-shape:round; background:var(--dsw-alias-label-primary-foreground); transition:transform 120ms ease; }
.dsh-cm-switch[aria-checked='false'] .dsh-cm-switch-thumb { background:var(--dsw-alias-switch-thumb); }
.dsh-cm-switch[aria-checked='true'] .dsh-cm-switch-thumb { transform:translateX(16px); }
.dsh-cm-readonly { display:inline-flex; align-items:center; height:26px; border:0; border-radius:6px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:11px; padding:0 8px; white-space:nowrap; }
.dsh-cm-empty { padding:32px 12px; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:1.6; text-align:center; }
.dsh-cm-footer { margin-top:16px; padding-top:12px; border-top:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.6; }
.dsh-cm-inline-error { margin-top:8px; color:var(--dsw-alias-state-error-primary); font-size:12px; }
.dsh-cm-btn { display:inline-flex; align-items:center; justify-content:center; gap:4px; height:28px; padding:0 10px; border:0; border-radius:var(--dsw-radius-sm); background:transparent; color:var(--dsw-alias-label-primary); box-shadow:inset 0 0 0 var(--dsh-hairline-width, .5px) var(--dsw-alias-border-l3); font:inherit; font-size:12px; line-height:18px; font-weight:500; cursor:pointer; }
.dsh-cm-btn:hover { background:var(--dsw-alias-interactive-bg-hover); }
.dsh-cm-btn[disabled] { opacity:.4; cursor:not-allowed; }
.dsh-cm-btn:focus-visible { outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:2px; }
.dsh-cm-modal-layer { position:fixed; inset:0; z-index:2147483000; display:flex; align-items:center; justify-content:center; padding:28px; background:rgba(0,0,0,.28); }
.dsh-cm-modal { width:min(760px, 100%); max-height:min(86vh, 820px); overflow:auto; border:0.5px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-lg); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); padding:20px 20px 16px; box-shadow:0 18px 48px rgba(0,0,0,.24); }
.dsh-cm-entry { display:inline-flex; align-items:center; justify-content:center; flex:none; gap:5px; height:28px; padding:0 10px; border:0; border-radius:var(--dsw-radius-sm); background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:13px; line-height:20px; font-weight:500; white-space:nowrap; cursor:pointer; transition:background .14s ease, color .14s ease, box-shadow .14s ease; }
.dsh-cm-entry:hover, .dsh-cm-entry[aria-expanded='true'] { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.dsh-cm-entry:focus-visible { outline:none; box-shadow:0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); }
.dsh-cm-entry-icon { flex:none; display:inline-flex; align-items:center; justify-content:center; }
.dsh-cm-sr { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }
@media (max-width: 560px) { .dsh-cm-row { flex-wrap:wrap; } .dsh-cm-control { width:100%; padding-left:42px; } .dsh-cm-modal-layer { padding:12px; } .dsh-cm-modal { padding:14px; } }
`

const SOURCE_LABELS = {
  global: '全局',
  workspace: '本工作区',
  conversation: '本对话',
  session: '本对话',
}

function CapabilityManagerIcon({ size = 16 }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" data-dsh-capability-manager-icon="">
      <rect x="1.6" y="6.2" width="9.6" height="6.2" rx="3.1" />
      <circle cx="8.3" cy="9.3" r="1.72" fill="currentColor" stroke="none" />
      <path d="M12.65 2.35C12.9 4.55 13.6 5.3 15.05 5.6C13.6 5.9 12.9 6.65 12.65 8.85C12.4 6.65 11.7 5.9 10.25 5.6C11.7 5.3 12.4 4.55 12.65 2.35Z" fill="currentColor" stroke="none" />
    </svg>
  )
}

function Switch({ checked, disabled, onChange, label }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="dsh-cm-switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="dsh-cm-switch-thumb" />
    </button>
  )
}

function readOnlyText(item) {
  if (item.readOnlyReason === 'ambiguous-server-name') return '服务名存在前缀歧义，暂不能安全控制'
  if (item.readOnlyReason === 'no-stable-identity') return '没有稳定来源 ID，仅展示'
  if (item.kind === 'skill') return '当前来源不是可覆盖的本地文件 Skill'
  return '当前来源暂不支持控制'
}

function effectiveText(item, scopeKind) {
  if (item.controllable !== true) return readOnlyText(item)
  const label = scopeKind === 'global' ? '全局默认' : '生效'
  const source = SOURCE_LABELS[item.effectiveSource] ?? item.effectiveSource
  return `${label}：${item.effective === true ? '开' : '关'}（来源：${source}）`
}

function CapabilityRow({ item, scopeKind, busy, onChange }) {
  const editable = item.canEdit === true && !busy
  const decision = item.decision
  let control
  if (item.controllable !== true) {
    control = <span className="dsh-cm-readonly">只读</span>
  } else {
    control = (
      <Switch
        checked={scopeKind === 'global' ? decision === true : item.effective === true}
        disabled={!editable}
        onChange={next => onChange(item, next)}
        label={scopeKind === 'global' ? `全局默认：${item.name}` : `${item.name} 的本级能力开关`}
      />
    )
  }
  const metaBits = []
  if (scopeKind === 'global' && item.overrideCounts) {
    const { workspaces, conversations } = item.overrideCounts
    if (workspaces > 0 || conversations > 0) metaBits.push(`覆盖：${workspaces} 个工作区 / ${conversations} 个对话`)
  }
  return (
    <div className={`dsh-cm-row ${item.kind === 'skill' ? 'is-skill' : 'is-mcp'}`}>
      <span className={`dsh-cm-glyph ${item.kind === 'skill' ? 'is-skill' : 'is-mcp'}`} aria-hidden="true">{item.kind === 'skill' ? 'S' : 'M'}</span>
      <div className="dsh-cm-main">
        <div className="dsh-cm-name-line">
          <span className="dsh-cm-name">{item.name}</span>
          <span className="dsh-cm-badge">{item.sourceLabel}</span>
          {item.kind === 'mcp' && item.runtime ? <span className="dsh-cm-badge">{item.runtime.label}</span> : null}
          {item.enforcement === 'partial' ? <span className="dsh-cm-badge is-warn">部分生效</span> : null}
          {item.controllable !== true ? <span className="dsh-cm-badge is-idle">只读</span> : null}
        </div>
        {item.description ? <p className="dsh-cm-desc">{item.description}</p> : null}
        <div className="dsh-cm-meta">
          <span className={item.controllable ? '' : 'dsh-cm-meta-warn'}>{effectiveText(item, scopeKind)}</span>
          {metaBits.map(bit => <span key={bit}>{bit}</span>)}
        </div>
        {item.enforcement === 'partial' ? <p className="dsh-cm-partial-note">仅控制直连工具；按需加载目录、资源与服务器说明未覆盖。</p> : null}
      </div>
      <div className="dsh-cm-control">{control}</div>
    </div>
  )
}

function ScopePanel({ kind, id, heading = '能力管理', onClose, compact = false }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [mutationError, setMutationError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [busyKey, setBusyKey] = useState('')
  const hideReadOnly = useSyncExternalStore(subscribeHideReadOnly, getHideReadOnlySnapshot, getHideReadOnlySnapshot)

  const load = async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const next = await fetchInventory(kind, id)
      setData(next)
      setError(null)
    } catch (nextError) {
      setError(nextError)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    setMutationError('')
    setData(null)
    fetchInventory(kind, id).then(next => {
      if (!cancelled) setData(next)
    }).catch(nextError => {
      if (!cancelled) setError(nextError)
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [kind, id])

  const visibleItems = useMemo(() => {
    if (!data) return []
    return hideReadOnly ? data.items.filter(item => item.controllable === true) : data.items
  }, [data, hideReadOnly])

  const visibleCounts = useMemo(() => ({
    total: visibleItems.length,
    skills: visibleItems.filter(item => item.kind === 'skill').length,
    mcp: visibleItems.filter(item => item.kind === 'mcp').length,
  }), [visibleItems])

  const items = useMemo(() => {
    const lowered = query.trim().toLowerCase()
    return visibleItems.filter(item => {
      if (filter !== 'all' && item.kind !== filter) return false
      if (lowered === '') return true
      return item.name.toLowerCase().includes(lowered)
        || String(item.description ?? '').toLowerCase().includes(lowered)
        || String(item.sourceLabel ?? '').toLowerCase().includes(lowered)
    })
  }, [visibleItems, filter, query])

  const change = async (item, nextValue) => {
    if (busyKey !== '') return
    const canClearInherited = item.decision !== null && item.decision !== undefined
    const value = kind !== 'global' && canClearInherited && nextValue !== null && nextValue === item.inheritValue ? null : nextValue
    setBusyKey(item.key)
    setMutationError('')
    try {
      await submitDecision(kind, id, item.key, value, data.scope.revision)
      bumpPolicyEpoch()
      broadcastPolicyChange()
      await load(true)
    } catch (nextError) {
      setMutationError(nextError instanceof Error ? nextError.message : String(nextError))
      if (nextError?.status === 409 || nextError?.status === 404) await load(true)
    } finally {
      setBusyKey('')
    }
  }

  const resetPolicy = async () => {
    const confirmed = window.confirm('当前作用域的策略文件损坏。重置只会清空这个作用域的策略记录，不会修改 Skill 文件或 MCP 配置。继续吗？')
    if (!confirmed) return
    setMutationError('')
    try {
      await apiRequest('reset', {
        method: 'POST',
        body: { kind, ...(kind === 'global' ? {} : { id }) },
      })
      bumpPolicyEpoch()
      broadcastPolicyChange()
      await load()
    } catch (nextError) {
      setError(nextError)
    }
  }

  if (loading && !data) {
    return (
      <div className={`dsh-cm-scope${compact ? ' dsh-cm-compact' : ''}`}>
        <div className="dsh-cm-head">
          <div className="dsh-cm-head-text"><h1 className="dsh-cm-title">{heading}</h1></div>
          {onClose ? <button type="button" className="dsh-cm-close" onClick={onClose}>关闭</button> : null}
        </div>
        <div className="dsh-cm-empty">正在读取能力清单…</div>
      </div>
    )
  }

  if (error && !data) {
    return (
      <div className={`dsh-cm-scope${compact ? ' dsh-cm-compact' : ''}`}>
        <div className="dsh-cm-head">
          <div className="dsh-cm-head-text"><h1 className="dsh-cm-title">{heading}</h1></div>
          {onClose ? <button type="button" className="dsh-cm-close" onClick={onClose}>关闭</button> : null}
        </div>
        <div className="dsh-cm-notice is-error" role="alert">能力清单读取失败：{error?.message ?? String(error)}</div>
        <div className="dsh-cm-toolbar">
          <button type="button" className="dsh-cm-btn" onClick={() => { void load() }}>重试</button>
          {error?.code === 'policy-corrupt'
            ? <button type="button" className="dsh-cm-btn" onClick={() => { void resetPolicy() }}>重置本作用域策略</button>
            : null}
        </div>
      </div>
    )
  }

  if (!data) return null

  const subtitle = kind === 'global'
    ? '全局默认值。上一级是下一级的默认设置，下级可以单独覆盖。'
    : kind === 'workspace'
      ? `${data.scope.title} · 只影响本工作区，对话可以单独覆盖`
      : data.scope.readOnly
        ? '子代理或 side 子会话跟随父对话，不单独设置'
        : '只影响本对话，不改变工作区或全局'
  const hasPartialMcp = data.items.some(item => item.kind === 'mcp' && item.enforcement === 'partial')
  const hasReadOnly = !hideReadOnly && data.items.some(item => item.controllable !== true)
  const ownPolicyScope = kind === 'global' ? 'global' : kind === 'workspace' ? 'workspace' : 'conversation'
  const canResetDegraded = data.scope.degraded === true
    && data.scope.degradedCode === 'policy-corrupt'
    && data.scope.degradedScope === ownPolicyScope
    && data.scope.readOnly !== true
  const shown = items

  return (
    <div className={`dsh-cm-scope${compact ? ' dsh-cm-compact' : ''}`}>
      <div className="dsh-cm-head">
        <div className="dsh-cm-head-text">
          <h1 className="dsh-cm-title">{heading}</h1>
          <p className="dsh-cm-subtitle">{subtitle}</p>
        </div>
        {onClose ? <button type="button" className="dsh-cm-close" onClick={onClose}>关闭</button> : null}
      </div>
      {data.scope.readOnly ? <div className="dsh-cm-notice">当前视图跟随父对话；这里只显示实际生效结果，不能单独修改。</div> : null}
      {data.scope.degraded ? (
        <div className="dsh-cm-notice is-error" role="alert">
          {data.scope.degradedCode === 'policy-corrupt'
            ? canResetDegraded
              ? '策略文件损坏：已沿用上一份有效设置，本作用域暂时只读。'
              : '上层策略文件损坏：已沿用上一份有效设置，暂时只读；请到对应作用域的「能力管理」中修复。'
            : '策略读取失败：已沿用上一份有效设置，本作用域暂时只读；读取恢复后会自动解除。'}
          {canResetDegraded
            ? (
              <button
                type="button"
                className="dsh-cm-btn"
                style={{ marginLeft: 8 }}
                onClick={() => { void resetPolicy() }}
              >重置本作用域策略</button>
            )
            : null}
        </div>
      ) : null}
      {hasPartialMcp ? <div className="dsh-cm-notice is-warn">MCP 当前为有限模式：只控制直连工具的模型可见性；按需加载目录、资源与服务器说明尚未覆盖。</div> : null}
      {hasReadOnly ? <div className="dsh-cm-notice">带「只读」的项暂时无法被本版本安全控制，不显示可操作开关。</div> : null}
      <div className="dsh-cm-toolbar">
        <input
          className="dsh-cm-search"
          type="search"
          aria-label="搜索 Skill 或 MCP"
          placeholder="搜索能力…"
          value={query}
          onChange={event => setQuery(event.target.value)}
        />
        <div className="dsh-cm-tabs" role="tablist" aria-label="能力类型">
          {[['all', `全部 ${visibleCounts.total}`], ['skill', `Skill ${visibleCounts.skills}`], ['mcp', `MCP ${visibleCounts.mcp}`]].map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={filter === value}
              className={`dsh-cm-tab${filter === value ? ' is-active' : ''}`}
              onClick={() => setFilter(value)}
            >{label}</button>
          ))}
        </div>
        <div className="dsh-cm-pref" title="隐藏所有只读能力；三个设置面板保持同步">
          <span>隐藏只读</span>
          <Switch checked={hideReadOnly} onChange={setHideReadOnlyPreference} label="隐藏只读能力" />
        </div>
      </div>
      {mutationError ? <div className="dsh-cm-inline-error" role="alert">{mutationError}</div> : null}
      {error ? <div className="dsh-cm-notice is-error" role="alert">{error?.message ?? String(error)}</div> : null}
      {shown.length === 0 ? <div className="dsh-cm-empty">{data.items.length === 0 ? '当前没有可显示的能力。' : visibleItems.length === 0 ? '当前没有可控制的能力（只读项已隐藏）。' : '没有匹配的能力。'}</div> : null}
      {['skill', 'mcp'].map(group => {
        const list = shown.filter(item => item.kind === group)
        if (list.length === 0) return null
        return (
          <section className="dsh-cm-section" key={group}>
            <h2 className="dsh-cm-section-title">{group === 'skill' ? 'Skill' : 'MCP'}<span className="dsh-cm-count">{list.length}</span></h2>
            {list.map(item => (
              <CapabilityRow key={item.key} item={item} scopeKind={kind} busy={busyKey === item.key} onChange={(nextItem, value) => { void change(nextItem, value) }} />
            ))}
          </section>
        )
      })}
      <div className="dsh-cm-footer">能力管理设置只会写入当前作用域；不会改写 Skill 文件、MCP 配置、授权或运行状态。</div>
    </div>
  )
}

function CapabilityManagerPage() {
  return <V2Page />
}

function OverlayHost() {
  return <V2OverlayHost />
}

function ConversationCapabilityButton({ sessionId }) {
  return <V2ConversationButton sessionId={sessionId} />
}

export function apply(ctx) {
  let configForms
  try { configForms = typeof ctx.get === 'function' ? ctx.get('configForms') : undefined } catch {}
  const getConfigForms = () => configForms
  ctx.effect(() => {
    if (typeof ctx.inject !== 'function') return () => {}
    let handle
    try {
      handle = ctx.inject(['configForms'], scoped => {
        configForms = scoped.configForms
        return () => {
          if (configForms === scoped.configForms) configForms = undefined
        }
      })
    } catch {}
    return () => {
      try { handle?.dispose?.() } catch {}
      configForms = undefined
    }
  }, 'capability-manager: config forms')

  ctx.effect(() => {
    if (typeof document === 'undefined') return () => {}
    const style = document.createElement('style')
    style.dataset.dshCapabilityManagerStyle = 'true'
    style.textContent = V2_CSS
    document.head.appendChild(style)
    return () => style.remove()
  }, 'capability-manager: styles')

  ctx.effect(() => ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: PANEL_ID,
    order: 35,
    label: () => '能力管理',
  }, CapabilityManagerIcon)), 'capability-manager: sidebar entry')

  ctx.effect(() => ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: PANEL_ID,
    inject: () => ({}),
  }, CapabilityManagerPage)), 'capability-manager: main page')

  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'capability-manager-overlay',
    order: 1000,
  }, OverlayHost)), 'capability-manager: overlay')

  ctx.effect(() => ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
    name: 'plugins.bundle.config',
    key: '@nobody-welt/dsh-capability-manager',
  }, ownerProps => {
    if (ownerProps?.view === 'summary') return null
    return <CapabilitySettingsCard getForms={getConfigForms} />
  })), 'capability-manager: plugin settings card')

  ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
    name: 'conversation.session.header.actions',
    id: PANEL_ID,
    order: -5,
  }, ConversationCapabilityButton)), 'capability-manager: conversation header action')

  ctx.effect(() => ctx.slots.inject('conversation.hero.options', () => ctx.slots.register({
    name: 'conversation.hero.options',
    id: PANEL_ID,
    order: 0,
  }, ConversationCapabilityButton)), 'capability-manager: new conversation action')

  ctx.effect(() => ctx.slots.inject('contextMenu.icon', () => ctx.slots.register({
    name: 'contextMenu.icon',
    key: MENU_ICON_KEY,
  }, CapabilityManagerIcon)), 'capability-manager: context menu icon')

  ctx.effect(() => {
    const menus = ctx.get('contextMenus')
    if (!menus || typeof menus.register !== 'function') return () => {}
    return menus.register({
      id: 'capability-manager.workspace',
      target: 'workspace',
      order: MENU_END_ORDER,
      resolve: target => [{
        id: 'capability-manager-open-workspace',
        label: '能力管理',
        icon: { key: MENU_ICON_KEY },
        separatorBefore: true,
        afterContent: true,
        run: () => openOverlay({
          kind: 'workspace',
          id: target.workspaceId,
          title: target.displayTitle,
        }),
      }],
    })
  }, 'capability-manager: workspace menu')

  for (const target of ['session', 'sessionHeader']) {
    ctx.effect(() => {
      const menus = ctx.get('contextMenus')
      if (!menus || typeof menus.register !== 'function') return () => {}
      return menus.register({
        id: `capability-manager.${target}`,
        target,
        order: MENU_END_ORDER,
        resolve: value => [{
          id: `capability-manager-open-${target}`,
          label: '能力管理',
          icon: { key: MENU_ICON_KEY },
          separatorBefore: true,
          afterContent: true,
          run: () => openOverlay({ kind: 'session', id: value.sessionId }),
        }],
      })
    }, `capability-manager: ${target} menu`)
  }

  ctx.effect(() => {
    if (typeof window === 'undefined') return () => {}
    const onStorage = event => {
      if (event.key === POLICY_EPOCH_KEY) {
        bumpPolicyEpoch()
        return
      }
      if (event.key !== HIDE_READONLY_KEY) return
      hideReadOnlyPreference = event.newValue === '1'
      for (const listener of [...hideReadOnlyListeners]) listener()
    }
    window.addEventListener('storage', onStorage)
    const onPolicy = () => bumpPolicyEpoch()
    window.addEventListener(POLICY_EVENT, onPolicy)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(POLICY_EVENT, onPolicy)
    }
  }, 'capability-manager: local preference and policy sync')

  ctx.effect(() => setupSlashFilter(ctx), 'capability-manager: slash menu filter')

  ctx.effect(() => {
    const remote = ctx.get('remote')
    if (typeof remote?.$on !== 'function') return () => {}
    try {
      const off = remote.$on('plugin-manager/changed', () => {
        bumpPolicyEpoch()
        try {
          if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(POLICY_EVENT))
        } catch {}
      })
      return typeof off === 'function' ? off : () => {}
    } catch {
      return () => {}
    }
  }, 'capability-manager: remote invalidation')
}

import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { MAX_SKILL_BYTES, parseSkillText, stripBom, validateSkillEditText } from '../skill-format.js'

const API_ROOT = 'api/capability-manager'
const HIDE_READONLY_KEY = 'dsh-capability-manager.hideReadOnly'
const LEGACY_HIDE_READONLY_KEY = 'dsh-capability-center.hideReadOnly'
const POLICY_EPOCH_KEY = 'dsh-capability-manager.policyEpoch'
const POLICY_EVENT = 'dsh-capability-manager:policy'

// ── Shared client stores ────────────────────────────────────────────────────
let overlayState = null
let overlayCloseGuard = null
const overlayListeners = new Set()

function emitOverlay() {
  for (const listener of [...overlayListeners]) listener()
}

export function openOverlay(next) {
  overlayCloseGuard = null
  overlayState = next
  emitOverlay()
}

export function closeOverlay(force = false) {
  if (!force && typeof overlayCloseGuard === 'function' && overlayCloseGuard() === false) return false
  overlayCloseGuard = null
  overlayState = null
  emitOverlay()
  return true
}

export function subscribeOverlay(listener) {
  overlayListeners.add(listener)
  return () => overlayListeners.delete(listener)
}

export function getOverlaySnapshot() {
  return overlayState
}

function setOverlayCloseGuard(guard) {
  overlayCloseGuard = guard
}

function clearOverlayCloseGuard(guard) {
  if (overlayCloseGuard === guard) overlayCloseGuard = null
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

function notifyPolicyChanged() {
  if (typeof window === 'undefined') return
  try {
    try {
      window.localStorage.setItem(POLICY_EPOCH_KEY, `${Date.now()}:${Math.random()}`)
    } catch {}
    window.dispatchEvent(new CustomEvent(POLICY_EVENT))
  } catch {}
}

// ── API helpers ─────────────────────────────────────────────────────────────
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

async function openSkillLocation(kind, id, capabilityKey, targetId, action) {
  const payload = { kind, capabilityKey, targetId, action }
  if (kind !== 'global') payload.id = id
  return apiRequest('open-location', { method: 'POST', body: payload })
}

async function syncCapability(kind, id, capabilityKey, mode, targets, expectedRevision) {
  const payload = { kind, capabilityKey, mode, targets, expectedRevision }
  if (kind !== 'global') payload.id = id
  return apiRequest('sync', { method: 'POST', body: payload })
}

// ── CSS ─────────────────────────────────────────────────────────────────────
export const V2_CSS = `
.dsh-cm2-page { height:100%; overflow:auto; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); }
.dsh-cm2-page-inner { max-width:1160px; margin:0 auto; padding:24px 24px 44px; }
.dsh-cm2-scope { color:var(--dsw-alias-label-primary); font-size:13px; line-height:1.5; }
.dsh-cm2-scope *, .dsh-cm2-scope *::before, .dsh-cm2-scope *::after { box-sizing:border-box; }
.dsh-cm2-head { display:flex; align-items:flex-start; gap:14px; margin-bottom:10px; }
.dsh-cm2-head-text { flex:1; min-width:0; }
.dsh-cm2-title { margin:0; font-size:20px; line-height:1.25; font-weight:600; letter-spacing:-.01em; overflow-wrap:anywhere; }
.dsh-cm2-modal .dsh-cm2-title { font-size:18px; }
.dsh-cm2-subtitle { margin:6px 0 0; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1.5; overflow-wrap:anywhere; }
.dsh-cm2-close, .dsh-cm2-btn, .dsh-cm2-entry { font:inherit; cursor:pointer; }
.dsh-cm2-close { flex:none; display:inline-flex; align-items:center; justify-content:center; height:28px; padding:0 10px; border:0; border-radius:var(--dsw-radius-sm, 6px); background:transparent; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:18px; font-weight:500; }
.dsh-cm2-close:hover { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.dsh-cm2-close:focus-visible, .dsh-cm2-btn:focus-visible, .dsh-cm2-entry:focus-visible, .dsh-cm2-card-open:focus-visible, .dsh-cm2-target:focus-visible, .dsh-cm2-tab:focus-visible, .dsh-cm2-switch:focus-visible { outline:var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:2px; }
.dsh-cm2-toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin:12px 0; }
.dsh-cm2-search, .dsh-cm2-input, .dsh-cm2-select { border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font:inherit; font-size:13px; line-height:20px; padding:5px 8px; outline:none; }
.dsh-cm2-search { flex:1 1 200px; min-width:140px; height:32px; }
.dsh-cm2-search:focus, .dsh-cm2-input:focus, .dsh-cm2-select:focus { border-color:var(--dsw-alias-state-business-primary, var(--dsw-alias-brand-primary)); }
.dsh-cm2-search::placeholder, .dsh-cm2-input::placeholder { color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-cm2-tabs { display:inline-flex; flex-wrap:wrap; align-items:center; gap:2px; padding:4px; border-radius:var(--dsw-radius-md, 8px); background:var(--dsw-alias-interactive-bg-hover); }
.dsh-cm2-tab { height:28px; border:0; border-radius:var(--dsw-radius-sm, 6px); background:transparent; color:var(--dsw-alias-label-secondary); font:inherit; font-size:13px; line-height:20px; font-weight:500; padding:0 14px; cursor:pointer; white-space:nowrap; }
.dsh-cm2-tab:hover { color:var(--dsw-alias-label-primary); }
.dsh-cm2-tab.is-active { background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); box-shadow:var(--dsw-elevation-soft, none); }
.dsh-cm2-pref { display:inline-flex; align-items:center; gap:8px; margin-left:auto; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:20px; white-space:nowrap; }
.dsh-cm2-notice { margin:10px 0; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1.55; padding:9px 11px; }
.dsh-cm2-notice.is-warn { border-color:var(--dsw-alias-state-warn-primary); color:var(--dsw-alias-label-primary); }
.dsh-cm2-notice.is-error { border-color:var(--dsw-alias-state-error-primary); color:var(--dsw-alias-label-primary); }
.dsh-cm2-inline-error { margin:8px 0; color:var(--dsw-alias-state-error-primary); font-size:12px; line-height:1.5; }
.dsh-cm2-section { margin-top:18px; }
.dsh-cm2-section-title { display:flex; align-items:center; gap:7px; margin:0 0 8px; font-size:12px; font-weight:600; color:var(--dsw-alias-label-secondary); letter-spacing:.01em; }
.dsh-cm2-count { display:inline-flex; align-items:center; justify-content:center; min-width:18px; height:18px; padding:0 5px; border-radius:9px; background:var(--dsw-alias-bg-layer-2); color:var(--dsw-alias-label-secondary); font-size:11px; font-weight:500; letter-spacing:0; }
.dsh-cm2-grid { display:grid; grid-template-columns:repeat(auto-fill, minmax(min(100%, 290px), 1fr)); gap:10px; }
.dsh-cm2-card { display:flex; flex-direction:column; min-width:0; overflow:hidden; color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-layer-2); border:1px solid var(--dsw-alias-border-l2); border-radius:12px; box-shadow:var(--dsw-elevation-soft, none); transition:border-color 140ms ease, box-shadow 140ms ease, background-color 140ms ease; content-visibility:auto; contain-intrinsic-size:auto 190px; }
@supports (background: color-mix(in srgb, red 50%, transparent)) {
  .dsh-cm2-card { background:color-mix(in srgb, var(--dsw-alias-bg-layer-2) 78%, transparent); border-color:color-mix(in srgb, var(--dsw-alias-border-l2) 88%, transparent); }
  .dsh-cm2-card:hover { border-color:color-mix(in srgb, var(--dsw-alias-border-l2) 65%, var(--dsw-alias-label-secondary)); }
}
.dsh-cm2-card:hover { box-shadow:var(--dsw-elevation-soft, none); }
.dsh-cm2-card:focus-within { border-color:var(--dsw-alias-brand-primary); }
.dsh-cm2-card-open { appearance:none; flex:1; display:block; width:100%; min-width:0; padding:14px 14px 6px; border:0; background:transparent; color:inherit; text-align:left; font:inherit; cursor:pointer; }
.dsh-cm2-card-open:hover { background:transparent; }
.dsh-cm2-card-top { display:flex; align-items:flex-start; gap:10px; min-width:0; }
.dsh-cm2-glyph { flex:none; display:inline-flex; align-items:center; justify-content:center; width:30px; height:30px; border-radius:8px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); font-size:11px; font-weight:700; letter-spacing:.02em; box-shadow:var(--dsw-elevation-soft, none); }
.dsh-cm2-card-name-wrap { flex:1; min-width:0; }
.dsh-cm2-name-line { display:flex; flex-wrap:wrap; align-items:center; gap:6px; min-width:0; }
.dsh-cm2-name { font-size:15px; line-height:1.4; font-weight:600; letter-spacing:-.005em; overflow-wrap:anywhere; }
.dsh-cm2-badge { display:inline-flex; align-items:center; border-radius:var(--dsw-radius-xs, 4px); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); font-size:10px; line-height:1.4; padding:1px 6px; white-space:nowrap; }
.dsh-cm2-badge.is-warn { color:var(--dsw-alias-label-primary); box-shadow:inset 0 0 0 1px var(--dsw-alias-state-warn-primary); }
.dsh-cm2-badge.is-idle { color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }
.dsh-cm2-badge.is-error { color:var(--dsw-alias-label-primary); box-shadow:inset 0 0 0 1px var(--dsw-alias-state-error-primary); }
.dsh-cm2-desc { margin:6px 0 0; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1.55; overflow-wrap:anywhere; display:-webkit-box; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }
.dsh-cm2-meta { margin-top:8px; display:flex; flex-wrap:wrap; align-items:center; gap:4px 9px; font-size:11px; line-height:1.5; color:var(--dsw-alias-label-secondary); }
.dsh-cm2-meta strong { color:var(--dsw-alias-label-primary); font-weight:600; }
.dsh-cm2-meta-warn { color:var(--dsw-alias-state-warn-primary); }
.dsh-cm2-partial-note { margin:5px 0 0; color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.5; }
.dsh-cm2-card-foot { display:flex; align-items:center; justify-content:flex-end; gap:10px; padding:8px 14px 12px; }
.dsh-cm2-card-actions { display:flex; align-items:center; flex-wrap:wrap; justify-content:flex-start; gap:6px; flex:1; }
.dsh-cm2-mini-btn { appearance:none; display:inline-flex; align-items:center; justify-content:center; height:26px; padding:0 11px; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-sm, 6px); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); font:inherit; font-size:11px; line-height:1; font-weight:500; white-space:nowrap; cursor:pointer; transition:color 120ms ease, border-color 120ms ease, background-color 120ms ease; }
.dsh-cm2-mini-btn:hover { color:var(--dsw-alias-label-primary); border-color:var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); background:var(--dsw-alias-interactive-bg-hover); }
.dsh-cm2-mini-btn.is-anchored { color:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); }
.dsh-cm2-mini-btn.is-anchored:hover { color:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); background:var(--dsw-alias-bg-layer-1); }
.dsh-cm2-mini-btn[disabled] { opacity:.45; cursor:not-allowed; }
.dsh-cm2-mini-btn:focus-visible { outline:var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:2px; }
.dsh-cm2-tip { position:relative; }
.dsh-cm2-tip::after { content:attr(data-tip); position:absolute; left:0; bottom:calc(100% + 9px); z-index:40; width:max-content; max-width:min(280px, 72vw); padding:7px 10px; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-base); color:var(--dsw-alias-label-primary); font-family:inherit; font-size:11px; line-height:1.55; font-weight:400; letter-spacing:0; text-align:left; white-space:pre-line; box-shadow:0 8px 24px rgba(0,0,0,.28), 0 2px 6px rgba(0,0,0,.16); opacity:0; visibility:hidden; pointer-events:none; transform:translateY(4px); transition:opacity 140ms ease, transform 140ms ease, visibility 140ms ease; }
.dsh-cm2-tip:hover::after, .dsh-cm2-tip:focus-visible::after { opacity:1; visibility:visible; transform:translateY(0); }
.dsh-cm2-tip.is-tip-end::after { left:auto; right:0; }
.dsh-cm2-tip.is-tip-bottom::after { bottom:auto; top:calc(100% + 9px); transform:translateY(-4px); }
.dsh-cm2-tip.is-tip-bottom:hover::after, .dsh-cm2-tip.is-tip-bottom:focus-visible::after { transform:translateY(0); }
.dsh-cm2-sync-page { width:min(560px, 100%); color:var(--dsw-alias-label-primary); }
.dsh-cm2-sync-page h2 { margin:0 0 6px; font-size:17px; }
.dsh-cm2-sync-targets { display:grid; gap:8px; margin:12px 0; }
.dsh-cm2-sync-target { display:flex; align-items:flex-start; gap:8px; padding:10px 11px; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-2); font-size:12px; line-height:1.55; }
.dsh-cm2-sync-target input { margin-top:3px; }
.dsh-cm2-sync-actions { display:flex; align-items:center; flex-wrap:wrap; gap:8px; margin-top:12px; }
.dsh-cm2-control { flex:none; }
.dsh-cm2-readonly { display:inline-flex; align-items:center; height:26px; border-radius:6px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); font-size:11px; padding:0 8px; white-space:nowrap; }
.dsh-cm2-switch { box-sizing:border-box; position:relative; flex:0 0 auto; width:36px; height:20px; padding:2px; border:0; border-radius:999px; background:var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); cursor:pointer; }
.dsh-cm2-switch:disabled { cursor:default; opacity:.5; }
.dsh-cm2-switch[aria-checked='true'] { background:var(--dsw-alias-brand-primary); }
.dsh-cm2-switch-thumb { display:block; width:16px; height:16px; border-radius:50%; background:var(--dsw-alias-label-primary-foreground, #fff); transition:transform 120ms ease; }
.dsh-cm2-switch[aria-checked='false'] .dsh-cm2-switch-thumb { background:var(--dsw-alias-switch-thumb, var(--dsw-alias-bg-layer-1)); }
.dsh-cm2-switch[aria-checked='true'] .dsh-cm2-switch-thumb { transform:translateX(16px); }
.dsh-cm2-empty { padding:32px 12px; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:1.6; text-align:center; }
.dsh-cm2-footer { margin-top:16px; padding-top:12px; border-top:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.6; }
.dsh-cm2-settings-card { margin:4px 0 14px; padding:15px 18px; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-lg, 12px); background:var(--dsw-alias-bg-layer-2); box-shadow:var(--dsw-elevation-soft, none); transition:border-color 140ms ease, background-color 140ms ease; }
.dsh-cm2-settings-row { display:flex; align-items:center; justify-content:space-between; gap:24px; }
.dsh-cm2-settings-copy { min-width:0; flex:1; }
.dsh-cm2-settings-title-row { display:flex; align-items:center; flex-wrap:wrap; gap:8px 10px; }
.dsh-cm2-settings-copy strong { display:block; font-size:15px; line-height:1.5; font-weight:650; color:var(--dsw-alias-label-primary); }
.dsh-cm2-settings-badge { display:inline-flex; align-items:center; gap:5px; height:22px; padding:0 8px; border-radius:999px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); font-size:11px; line-height:1; font-weight:600; white-space:nowrap; }
.dsh-cm2-settings-badge.is-on { color:var(--dsw-alias-state-success-primary); }
.dsh-cm2-settings-badge.is-off { color:var(--dsw-alias-state-warn-primary); }
.dsh-cm2-settings-dot { width:6px; height:6px; border-radius:50%; background:currentColor; }
.dsh-cm2-settings-lead { margin:6px 0 0; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1.65; font-weight:400; }
.dsh-cm2-head-actions { display:flex; align-items:center; flex:none; gap:8px; }
.dsh-cm2-autosync-chip { appearance:none; display:inline-flex; align-items:center; gap:6px; height:28px; padding:0 9px; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-sm, 6px); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); font:inherit; font-size:11px; line-height:1; font-weight:500; white-space:nowrap; cursor:help; transition:color 120ms ease, border-color 120ms ease, background-color 120ms ease; }
.dsh-cm2-autosync-chip:hover { color:var(--dsw-alias-label-primary); border-color:var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); background:var(--dsw-alias-interactive-bg-hover); }
.dsh-cm2-autosync-chip:focus-visible { outline:var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset:2px; }
.dsh-cm2-autosync-chip-state { display:inline-flex; align-items:center; gap:5px; font-weight:600; }
.dsh-cm2-autosync-chip.is-on .dsh-cm2-autosync-chip-state { color:var(--dsw-alias-state-success-primary); }
.dsh-cm2-autosync-chip.is-off .dsh-cm2-autosync-chip-state { color:var(--dsw-alias-state-warn-primary); }
.dsh-cm2-autosync-dot { width:6px; height:6px; border-radius:50%; background:currentColor; }
.dsh-cm2-autosync-chip-info { margin-left:1px; color:var(--dsw-alias-label-secondary); font-size:12px; line-height:1; opacity:.65; }
.dsh-cm2-btn { display:inline-flex; align-items:center; justify-content:center; gap:4px; min-height:28px; padding:0 10px; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-sm, 6px); background:transparent; color:var(--dsw-alias-label-primary); font-size:12px; line-height:18px; font-weight:500; }
.dsh-cm2-btn:hover { background:var(--dsw-alias-interactive-bg-hover); }
.dsh-cm2-btn[disabled] { opacity:.45; cursor:not-allowed; }
.dsh-cm2-btn.primary { border-color:var(--dsw-alias-brand-primary); background:var(--dsw-alias-brand-primary); color:var(--dsw-alias-label-primary-foreground, #fff); }
.dsh-cm2-btn.primary:hover { background:var(--dsw-alias-brand-primary); opacity:.92; }
.dsh-cm2-btn.danger { color:var(--dsw-alias-state-error-primary); }
.dsh-cm2-btn.is-anchored { color:var(--dsw-alias-brand-primary); border-color:var(--dsw-alias-brand-primary); }
.dsh-cm2-modal-layer { position:fixed; inset:0; z-index:2147483000; display:flex; align-items:center; justify-content:center; padding:24px; background:rgba(0,0,0,.32); backdrop-filter:blur(3px); }
.dsh-cm2-modal { width:min(980px, 100%); max-height:min(90vh, 900px); overflow:auto; border:1px solid var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-lg, 12px); background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-primary); padding:20px 20px 16px; box-shadow:var(--dsw-elevation-overlay, var(--dsw-elevation-soft, none)); }
.dsh-cm2-modal.is-detail { width:min(900px, 100%); }
.dsh-cm2-modal.is-editor { width:min(1240px, 100%); max-height:min(95vh, 940px); padding:16px; }
.dsh-cm2-modal:focus { outline:none; }
.dsh-cm2-entry { display:inline-flex; align-items:center; justify-content:center; flex:none; gap:5px; height:28px; padding:0 10px; border:0; border-radius:var(--dsw-radius-sm, 6px); background:transparent; color:var(--dsw-alias-label-secondary); font-size:13px; line-height:20px; font-weight:500; white-space:nowrap; transition:background .14s ease, color .14s ease, box-shadow .14s ease; }
.dsh-cm2-entry:hover, .dsh-cm2-entry[aria-expanded='true'] { background:var(--dsw-alias-interactive-bg-hover); color:var(--dsw-alias-label-primary); }
.dsh-cm2-entry-icon { flex:none; display:inline-flex; align-items:center; justify-content:center; }
.dsh-cm2-action-row { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
.dsh-cm2-spacer { flex:1; }
.dsh-cm2-detail-head { display:flex; align-items:flex-start; gap:12px; }
.dsh-cm2-detail-title-wrap { flex:1; min-width:0; }
.dsh-cm2-detail-sub { margin-top:4px; color:var(--dsw-alias-label-secondary); font-size:12px; }
.dsh-cm2-detail-section { margin-top:14px; padding:13px 14px; border:1px solid var(--dsw-alias-border-l1); border-radius:10px; background:var(--dsw-alias-bg-layer-2); }
.dsh-cm2-detail-section h3 { margin:0 0 8px; font-size:12px; color:var(--dsw-alias-label-secondary); font-weight:600; }
.dsh-cm2-kv { display:grid; gap:6px; margin:0; }
.dsh-cm2-kv > div { display:grid; grid-template-columns:88px minmax(0,1fr); gap:10px; align-items:start; }
.dsh-cm2-kv dt { margin:0; color:var(--dsw-alias-label-secondary); font-size:12px; }
.dsh-cm2-kv dd { margin:0; min-width:0; overflow-wrap:anywhere; font-size:12px; line-height:1.6; }
.dsh-cm2-path { font-family:ui-monospace, SFMono-Regular, Consolas, monospace; font-size:11px; color:var(--dsw-alias-label-secondary); overflow-wrap:anywhere; }
.dsh-cm2-target-list { display:grid; gap:6px; margin-top:8px; }
.dsh-cm2-target { width:100%; text-align:left; font:inherit; color:inherit; cursor:pointer; border:1px solid var(--dsw-alias-border-l2); border-radius:8px; background:var(--dsw-alias-bg-layer-1); padding:8px 10px; display:flex; flex-wrap:wrap; gap:6px 9px; align-items:center; }
.dsh-cm2-target[aria-pressed='true'] { border-color:var(--dsw-alias-brand-primary); box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary); }
.dsh-cm2-target:disabled { cursor:default; }
.dsh-cm2-target-main { font-weight:600; font-size:12px; overflow-wrap:anywhere; }
.dsh-cm2-target-meta { color:var(--dsw-alias-label-secondary); font-size:11px; }
.dsh-cm2-markdown { font-size:13px; line-height:1.65; overflow-wrap:anywhere; }
.dsh-cm2-markdown > :first-child { margin-top:0; }
.dsh-cm2-markdown h1, .dsh-cm2-markdown h2, .dsh-cm2-markdown h3, .dsh-cm2-markdown h4 { margin:1.15em 0 .45em; line-height:1.35; font-weight:600; }
.dsh-cm2-markdown h1 { font-size:20px; }
.dsh-cm2-markdown h2 { font-size:17px; }
.dsh-cm2-markdown h3 { font-size:15px; }
.dsh-cm2-markdown p { margin:.65em 0; }
.dsh-cm2-markdown ul, .dsh-cm2-markdown ol { padding-left:1.6em; margin:.55em 0; }
.dsh-cm2-markdown li { margin:.2em 0; }
.dsh-cm2-markdown blockquote { margin:.8em 0; padding:.2em .9em; border-left:3px solid var(--dsw-alias-border-l2); color:var(--dsw-alias-label-secondary); }
.dsh-cm2-markdown code { font-family:ui-monospace, SFMono-Regular, Consolas, monospace; font-size:.92em; background:var(--dsw-alias-bg-layer-1); border-radius:4px; padding:.1em .3em; }
.dsh-cm2-markdown pre { padding:11px 12px; overflow:auto; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-1); }
.dsh-cm2-markdown pre code { padding:0; background:transparent; }
.dsh-cm2-markdown a { color:var(--dsw-alias-brand-primary); text-decoration:underline; text-underline-offset:2px; }
.dsh-cm2-markdown table { border-collapse:collapse; margin:.8em 0; font-size:12px; }
.dsh-cm2-markdown th, .dsh-cm2-markdown td { border:1px solid var(--dsw-alias-border-l2); padding:5px 8px; text-align:left; vertical-align:top; }
.dsh-cm2-markdown th { background:var(--dsw-alias-bg-layer-1); font-weight:600; }
.dsh-cm2-table-wrap { max-width:100%; overflow-x:auto; }
.dsh-cm2-markdown hr { border:0; border-top:1px solid var(--dsw-alias-border-l1); margin:1em 0; }
.dsh-cm2-md-image { color:var(--dsw-alias-label-secondary); font-size:11px; font-style:italic; }
.dsh-cm2-key-list { display:flex; flex-wrap:wrap; gap:5px; margin-top:4px; }
.dsh-cm2-key-pill { display:inline-flex; align-items:center; gap:3px; padding:1px 6px; border-radius:5px; background:var(--dsw-alias-bg-layer-1); color:var(--dsw-alias-label-secondary); font-family:ui-monospace, SFMono-Regular, Consolas, monospace; font-size:10px; }
.dsh-cm2-key-pill.is-secret { box-shadow:inset 0 0 0 1px var(--dsw-alias-state-warn-primary); color:var(--dsw-alias-label-primary); }
.dsh-cm2-editor-head { display:flex; align-items:flex-start; gap:12px; flex-wrap:wrap; margin-bottom:10px; }
.dsh-cm2-editor-head-main { flex:1 1 360px; min-width:0; }
.dsh-cm2-editor-head-actions { display:flex; align-items:center; flex-wrap:wrap; gap:8px; }
.dsh-cm2-editor-title { margin:0; font-size:17px; line-height:1.35; font-weight:600; overflow-wrap:anywhere; }
.dsh-cm2-dirty { color:var(--dsw-alias-label-secondary); font-size:11px; white-space:nowrap; }
.dsh-cm2-local-actions { display:flex; align-items:center; flex-wrap:wrap; gap:6px 8px; margin:0 0 10px; padding:8px 10px; border:1px solid var(--dsw-alias-border-l1); border-radius:8px; background:var(--dsw-alias-bg-layer-2); }
.dsh-cm2-local-actions .dsh-cm2-path { flex:1 1 260px; min-width:0; overflow-wrap:anywhere; }
.dsh-cm2-local-note { flex-basis:100%; color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.5; }
.dsh-cm2-local-message { flex-basis:100%; color:var(--dsw-alias-label-secondary); font-size:11px; line-height:1.5; }
.dsh-cm2-editor-grid { display:grid; grid-template-columns:minmax(0, 1fr) minmax(0, 1fr); gap:12px; min-height:420px; }
.dsh-cm2-editor-grid.is-single { grid-template-columns:minmax(0, 1fr); }
.dsh-cm2-pane { display:flex; flex-direction:column; min-width:0; min-height:0; height:min(64vh, 620px); overflow:hidden; border:1px solid var(--dsw-alias-border-l2); border-radius:10px; background:var(--dsw-alias-bg-layer-2); }
.dsh-cm2-editor-grid.is-single .dsh-cm2-pane { height:min(66vh, 640px); }
.dsh-cm2-pane-head { flex:none; display:flex; align-items:center; gap:8px; justify-content:space-between; min-height:34px; padding:6px 10px; border-bottom:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-secondary); font-size:11px; font-weight:600; }
.dsh-cm2-editor-wrap { display:grid; grid-template-columns:auto minmax(0, 1fr); flex:1; min-height:0; background:var(--dsw-alias-bg-layer-1); }
.dsh-cm2-gutter { margin:0; padding:12px 8px; overflow:hidden; text-align:right; border-right:1px solid var(--dsw-alias-border-l1); color:var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); font:12px/1.6 ui-monospace, SFMono-Regular, Consolas, monospace; user-select:none; white-space:pre; }
.dsh-cm2-textarea { width:100%; height:100%; min-height:0; resize:none; border:0; outline:none; padding:12px; background:transparent; color:var(--dsw-alias-label-primary); font:12px/1.6 ui-monospace, SFMono-Regular, Consolas, monospace; white-space:pre; overflow:auto; tab-size:2; }
.dsh-cm2-textarea:focus { box-shadow:inset 0 0 0 1px var(--dsw-alias-brand-primary); }
.dsh-cm2-preview-body { flex:1; min-height:0; overflow:auto; padding:14px 16px 22px; background:var(--dsw-alias-bg-layer-1); }
.dsh-cm2-preview-meta { margin-bottom:14px; padding-bottom:12px; border-bottom:1px solid var(--dsw-alias-border-l1); }
.dsh-cm2-preview-meta-title { margin:0 0 7px; color:var(--dsw-alias-label-secondary); font-size:11px; font-weight:600; }
.dsh-cm2-editor-tabs { margin:0 0 8px; }
.dsh-cm2-form { display:grid; gap:10px; align-content:start; }
.dsh-cm2-field { display:grid; gap:4px; }
.dsh-cm2-field > span { color:var(--dsw-alias-label-secondary); font-size:11px; font-weight:600; }
.dsh-cm2-field .dsh-cm2-input, .dsh-cm2-field .dsh-cm2-select { width:100%; }
.dsh-cm2-form-rows { display:grid; gap:6px; }
.dsh-cm2-form-row { display:grid; grid-template-columns:minmax(80px, .8fr) minmax(100px, 1.2fr) auto; gap:6px; align-items:center; }
.dsh-cm2-form-rows-head { display:flex; align-items:center; justify-content:space-between; gap:8px; color:var(--dsw-alias-label-secondary); font-size:11px; font-weight:600; }
.dsh-cm2-args { min-height:74px; resize:vertical; font-family:ui-monospace, SFMono-Regular, Consolas, monospace; }
.dsh-cm2-warn { padding:10px 11px; border:1px solid var(--dsw-alias-state-warn-primary); border-radius:8px; background:var(--dsw-alias-bg-layer-2); font-size:12px; line-height:1.6; }
.dsh-cm2-warn strong { display:block; margin-bottom:3px; }
.dsh-cm2-warn code { font-family:ui-monospace, SFMono-Regular, Consolas, monospace; font-size:11px; overflow-wrap:anywhere; }
.dsh-cm2-check { display:flex; align-items:flex-start; gap:7px; margin-top:8px; font-size:12px; line-height:1.5; }
.dsh-cm2-check input { margin-top:3px; }
.dsh-cm2-field-inline { display:flex; align-items:center; flex-wrap:wrap; gap:6px; }
.dsh-cm2-loading { min-height:160px; display:flex; align-items:center; justify-content:center; color:var(--dsw-alias-label-secondary); }
.dsh-cm2-sr { position:absolute; width:1px; height:1px; padding:0; margin:-1px; overflow:hidden; clip:rect(0,0,0,0); white-space:nowrap; border:0; }
@media (max-width: 760px) {
  .dsh-cm2-page-inner { padding:18px 14px 36px; }
  .dsh-cm2-modal-layer { padding:10px; }
  .dsh-cm2-modal { padding:14px; max-height:96vh; }
  .dsh-cm2-modal.is-editor { padding:12px; }
  .dsh-cm2-form-row { grid-template-columns:minmax(0,1fr) auto; }
  .dsh-cm2-form-row > input:nth-child(2) { grid-column:1; }
  .dsh-cm2-kv > div { grid-template-columns:1fr; gap:1px; }
  .dsh-cm2-settings-card { padding:14px; }
  .dsh-cm2-settings-row { gap:14px; }
}
@media (prefers-reduced-motion: reduce) {
  .dsh-cm2-card, .dsh-cm2-switch-thumb, .dsh-cm2-tip::after { transition:none; }
}
@media (prefers-reduced-transparency: reduce) {
  .dsh-cm2-card { background:var(--dsw-alias-bg-layer-2); }
  .dsh-cm2-modal-layer { backdrop-filter:none; }
}
`

// ── Shared presentation helpers ─────────────────────────────────────────────
const SOURCE_LABELS = { global: '全局', workspace: '本工作区', conversation: '本对话', session: '本对话' }
const GFM_PLUGINS = [remarkGfm]
const SAFE_URL = /^(https?:|mailto:|#)/i

function className(...parts) {
  return parts.filter(Boolean).join(' ')
}

function CapabilityManagerIcon({ size = 16 }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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
      className="dsh-cm2-switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="dsh-cm2-switch-thumb" />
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
  const source = SOURCE_LABELS[item.effectiveSource] ?? item.effectiveSource
  const value = item.effective === true ? '开' : '关'
  if (scopeKind === 'global') return `全局默认：${value}`
  if (item.mode === 'pin') return `本层锚定：${value}`
  if (item.mode === 'hold') return `跟随中（自动同步暂停）：${value}（上次同步值）`
  return `跟随上级：${value}（来自${source}）`
}

function invocationLabel(value) {
  return value === true ? '允许' : value === false ? '不允许' : '未知'
}

function editReason(reason) {
  switch (reason) {
    case 'shadowed-in-scope': return '被当前作用域更优先的来源遮蔽，只能查看'
    case 'conversation-read-only': return '当前是跟随父对话的只读视图，请到对应普通对话或所属作用域编辑'
    case 'source-not-editable': return '当前来源不提供可写配置'
    case 'configuration-unreadable': return '该 MCP 行的配置无法由 Connectors 表单读取'
    case 'connectors-service-unavailable': return 'Connectors 写服务当前不可用'
    case 'connectors-revision-unavailable': return 'Connectors 列表版本不可用，暂时只读'
    default: return '当前来源只读'
  }
}

function fileManagerLabel(fileManager) {
  if (fileManager === 'finder') return '在访达中显示'
  if (fileManager === 'explorer') return '在文件资源管理器中显示'
  return '在文件管理器中显示'
}

function parseSkillDocument(source) {
  const clean = stripBom(typeof source === 'string' ? source : '')
  const parsed = parseSkillText(clean)
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---\s*(?:\r?\n([\s\S]*))?$/.exec(clean)
  return { parsed, body: match ? (match[2] ?? '') : clean }
}

function utf8Length(text) {
  try {
    return new TextEncoder().encode(text).length
  } catch {
    return text.length * 3
  }
}

function safeUrlTransform(url) {
  return typeof url === 'string' && SAFE_URL.test(url) ? url : ''
}

function MarkdownView({ source }) {
  const components = useMemo(() => ({
    a: ({ node: _node, href, children }) => {
      if (typeof href !== 'string' || !SAFE_URL.test(href)) return <span>{children}</span>
      if (href.startsWith('#')) return <a href={href}>{children}</a>
      return <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
    },
    img: ({ node: _node, alt }) => <span className="dsh-cm2-md-image">[图片：{alt || '未显示'}]</span>,
    table: ({ node: _node, children }) => <div className="dsh-cm2-table-wrap"><table>{children}</table></div>,
  }), [])
  return (
    <div className="dsh-cm2-markdown">
      <ReactMarkdown remarkPlugins={GFM_PLUGINS} skipHtml urlTransform={safeUrlTransform} components={components}>
        {typeof source === 'string' ? source : ''}
      </ReactMarkdown>
    </div>
  )
}

function SkillMetadata({ meta }) {
  const invocation = meta?.invocation ?? {}
  return (
    <dl className="dsh-cm2-kv">
      <div><dt>描述</dt><dd>{meta?.description || '未提供'}</dd></div>
      {meta?.whenToUse ? <div><dt>适用时机</dt><dd>{meta.whenToUse}</dd></div> : null}
      <div>
        <dt>原始调用</dt>
        <dd>模型：{invocationLabel(invocation.modelInvocable)} · 用户 /：{invocationLabel(invocation.userInvocable)}</dd>
      </div>
    </dl>
  )
}

function CapabilityBadges({ item }) {
  return (
    <div className="dsh-cm2-name-line">
      <span className="dsh-cm2-badge">{item.sourceLabel}</span>
      {item.kind === 'mcp' && item.runtime ? <span className="dsh-cm2-badge">{item.runtime.label}</span> : null}
      {item.enforcement === 'partial' ? <span className="dsh-cm2-badge is-warn">部分生效</span> : null}
      {item.controllable !== true ? <span className="dsh-cm2-badge is-idle">只读</span> : null}
    </div>
  )
}

function CapabilityCard({ item, scopeKind, busy, autoSync, onChange, onOpen, onRestore, onPinCurrent, onSync }) {
  const editable = item.canEdit === true && !busy
  const canPin = item.controllable === true && scopeKind !== 'global'
  const canManualSync = item.controllable === true && (scopeKind === 'global' || scopeKind === 'workspace') && autoSync === false
  const pinned = item.mode === 'pin'

  return (
    <article className={className('dsh-cm2-card', item.kind === 'skill' ? 'is-skill' : 'is-mcp')}>
      <button type="button" className="dsh-cm2-card-open" onClick={() => onOpen(item.key)} aria-label={`查看 ${item.name} 详情`}>
        <div className="dsh-cm2-card-top">
          <span className="dsh-cm2-glyph" aria-hidden="true">{item.kind === 'skill' ? 'S' : 'M'}</span>
          <div className="dsh-cm2-card-name-wrap">
            <div className="dsh-cm2-name-line">
              <span className="dsh-cm2-name">{item.name}</span>
            </div>
            <CapabilityBadges item={item} />
          </div>
        </div>
        {item.description ? <p className="dsh-cm2-desc">{item.description}</p> : null}
        <div className="dsh-cm2-meta">
          <span className={item.controllable ? '' : 'dsh-cm2-meta-warn'}>{effectiveText(item, scopeKind)}</span>
          {scopeKind === 'global' && item.overrideCounts && (item.overrideCounts.workspaces > 0 || item.overrideCounts.conversations > 0)
            ? <span>已锚定：{item.overrideCounts.workspaces} 个工作区 / {item.overrideCounts.conversations} 个对话</span>
            : null}
        </div>
        {item.enforcement === 'partial' ? <p className="dsh-cm2-partial-note">仅控制直连工具；按需加载目录、资源与服务器说明未覆盖。</p> : null}
      </button>
      <div className="dsh-cm2-card-foot">
        <div className="dsh-cm2-card-actions">
          {canManualSync && onSync ? (
            <button
              type="button"
              className="dsh-cm2-mini-btn dsh-cm2-tip"
              disabled={!editable}
              data-tip="选择目标并手动同步"
              aria-label={`${item.name} 手动同步`}
              onClick={() => onSync(item)}
            >同步</button>
          ) : null}
          {canPin ? (
            <button
              type="button"
              className={className('dsh-cm2-mini-btn', 'dsh-cm2-tip', pinned ? 'is-anchored' : 'is-following')}
              disabled={!editable}
              data-tip={pinned ? '当前为本层锚定状态，点击恢复跟随上级' : '当前为跟随状态，点击将当前值锚定到本层'}
              aria-label={`${item.name} ${pinned ? '已锚定，点击恢复跟随' : '跟随中，点击锚定当前值'}`}
              onClick={() => pinned ? onRestore(item) : onPinCurrent(item)}
            >{pinned ? '锚定' : '跟随'}</button>
          ) : null}
        </div>
        <div className="dsh-cm2-control">
          {item.controllable !== true
            ? <span className="dsh-cm2-readonly">只读</span>
            : (
              <Switch
                checked={item.effective === true}
                disabled={!editable}
                onChange={next => onChange(item, next)}
                label={scopeKind === 'global' ? `全局默认：${item.name}` : `${item.name} 的本级能力开关`}
              />
            )}
        </div>
      </div>
    </article>
  )
}

function ConfigKeyList({ rows }) {
  if (!Array.isArray(rows) || rows.length === 0) return '无'
  return (
    <div className="dsh-cm2-key-list">
      {rows.map((row, index) => (
        <span className={className('dsh-cm2-key-pill', row.secret ? 'is-secret' : '')} key={`${row.key}-${index}`}>
          {row.key || '未命名'}{row.secret ? ' · 已配置（只读）' : row.configured ? ' · 已设置' : ' · 空值'}
        </span>
      ))}
    </div>
  )
}

// ── Detail ──────────────────────────────────────────────────────────────────
function DetailView({ kind, id, scopeKind, item, modal, busy, onChange, onRestore, onPinCurrent, onEdit, onBack, onDismiss, refreshToken }) {
  const [detail, setDetail] = useState(null)
  const [targetId, setTargetId] = useState('')
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    setTargetId('')
  }, [item.key])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    fetchDetail(kind, id, item.key, targetId || undefined).then(next => {
      if (cancelled) return
      setDetail(next)
      if (targetId === '' && next.selectedTargetId) setTargetId(next.selectedTargetId)
    }).catch(nextError => {
      if (!cancelled) setError(nextError)
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [kind, id, item.key, targetId, refreshToken, retry])

  const activeTargetId = targetId || detail?.selectedTargetId || ''
  const activeTarget = detail?.targets?.find(target => target.targetId === activeTargetId) ?? null
  const editableTarget = activeTarget?.writable === true
    ? activeTarget
    : detail?.targets?.length === 1 && detail.targets[0].writable ? detail.targets[0] : null

  let document = detail?.document
  let documentError = detail?.documentError
  let parsed = document ? parseSkillDocument(document.content) : null
  let documentMeta = parsed?.parsed?.value && document?.targetId ? parsed.parsed.value : null
  if (document && !documentMeta && document.targetId) {
    documentMeta = { name: item.name, description: item.description, invocation: detail.invocation }
  }

  const dismiss = () => { (modal ? onDismiss : onBack)() }

  return (
    <div className="dsh-cm2-detail">
      <div className="dsh-cm2-action-row" style={{ marginBottom: 10 }}>
        <button type="button" className="dsh-cm2-btn" onClick={onBack}>← 返回列表</button>
        <span className="dsh-cm2-spacer" />
        {detail?.kind === 'skill' && editableTarget
          ? (
            <button
              type="button"
              className="dsh-cm2-btn primary"
              onClick={() => onEdit(editableTarget.targetId)}
            >编辑</button>
          )
          : null}
        {detail?.kind === 'mcp' && detail.mcp?.writable
          ? <button type="button" className="dsh-cm2-btn primary" onClick={() => onEdit('')}>编辑配置</button>
          : null}
        <button type="button" className="dsh-cm2-btn" onClick={dismiss}>关闭</button>
      </div>
      <div className="dsh-cm2-detail-head">
        <span className="dsh-cm2-glyph" aria-hidden="true">{item.kind === 'skill' ? 'S' : 'M'}</span>
        <div className="dsh-cm2-detail-title-wrap">
          <h2 className="dsh-cm2-title">{item.name}</h2>
          <div className="dsh-cm2-detail-sub">{item.kind === 'skill' ? 'Skill' : 'MCP'} · {item.sourceLabel}{item.provider ? ` · ${item.provider}` : ''}</div>
        </div>
      </div>

      {error ? <div className="dsh-cm2-notice is-error" role="alert">详情读取失败：{error.message}<button type="button" className="dsh-cm2-btn" style={{ marginLeft: 8 }} onClick={() => setRetry(value => value + 1)}>重试</button></div> : null}
      {detailError(detail) ? <div className="dsh-cm2-inline-error" role="alert">{detailError(detail)}</div> : null}

      {loading && !detail ? <div className="dsh-cm2-loading">正在读取详情…</div> : null}
      {detail ? (
        <>
          <div className="dsh-cm2-detail-section">
            <h3>当前作用域可用性</h3>
            <div className="dsh-cm2-action-row">
              <span>{effectiveText(item, scopeKind)}</span>
              <span className="dsh-cm2-spacer" />
              {item.controllable === true && scopeKind !== 'global' ? (
                <button
                  type="button"
                  className={className('dsh-cm2-btn', 'dsh-cm2-tip', 'is-tip-end', item.mode === 'pin' ? 'is-anchored' : 'is-following')}
                  disabled={item.canEdit !== true || busy}
                  data-tip={item.mode === 'pin' ? '当前为本层锚定状态，点击恢复跟随上级' : '当前为跟随状态，点击将当前值锚定到本层'}
                  onClick={() => item.mode === 'pin' ? onRestore(item) : onPinCurrent(item)}
                >{item.mode === 'pin' ? '锚定' : '跟随'}</button>
              ) : null}
              {item.controllable === true
                ? (
                  <Switch
                    checked={item.effective === true}
                    disabled={item.canEdit !== true || busy}
                    onChange={next => onChange(item, next)}
                    label={scopeKind === 'global' ? `全局默认：${item.name}` : `${item.name} 的本级能力开关`}
                  />
                )
                : <span className="dsh-cm2-readonly">只读</span>}
            </div>
            {item.enforcement === 'partial' ? <p className="dsh-cm2-partial-note">仅控制直连工具；按需加载目录、资源与服务器说明未覆盖。</p> : null}
          </div>

          {detail.kind === 'skill' ? (
            <>
              <div className="dsh-cm2-detail-section">
                <h3>来源、调用与文件</h3>
                <dl className="dsh-cm2-kv">
                  <div><dt>描述</dt><dd>{detail.description || '未提供'}</dd></div>
                  <div><dt>原始调用</dt><dd>模型：{invocationLabel(detail.invocation?.modelInvocable)} · 用户 /：{invocationLabel(detail.invocation?.userInvocable)}</dd></div>
                  <div><dt>来源</dt><dd>{detail.sourceLabel}{detail.provider ? ` · ${detail.provider}` : ''}</dd></div>
                  {detail.targets.length === 0 ? <div><dt>本地文件</dt><dd>没有可由本插件编辑的本地文件目标</dd></div> : null}
                  {activeTargetId && detail.targets.find(target => target.targetId === activeTargetId)
                    ? <div><dt>当前文件</dt><dd><span className="dsh-cm2-path">{detail.targets.find(target => target.targetId === activeTargetId).path}</span></dd></div>
                    : null}
                </dl>
                {detail.targets.length > 1 ? (
                  <>
                    <p className="dsh-cm2-notice">这个名称对应多个本地文件。编辑只会修改你选中的那一份，`skill:{item.name}` 的策略不变。</p>
                    <div className="dsh-cm2-target-list" role="group" aria-label="选择要查看的 Skill 文件">
                      {detail.targets.map(target => (
                        <button
                          key={target.targetId}
                          type="button"
                          className="dsh-cm2-target"
                          aria-pressed={activeTargetId === target.targetId}
                          onClick={() => setTargetId(target.targetId)}
                        >
                          <span className="dsh-cm2-target-main">{target.sourceLabel}</span>
                          <span className="dsh-cm2-target-meta">{target.locations.join(' · ')}</span>
                          <span className="dsh-cm2-badge">{target.effective ? '当前生效' : '被遮蔽'}</span>
                          {!target.writable ? <span className="dsh-cm2-badge is-idle">只读</span> : null}
                        </button>
                      ))}
                    </div>
                  </>
                ) : null}
                {detail.targets.length === 1 && !detail.targets[0].writable
                  ? <p className="dsh-cm2-notice">该文件目标在当前作用域只读：{editReason(detail.targets[0].reason)}</p>
                  : null}
              </div>

              {document ? (
                <>
                  {parsed?.parsed && !('value' in parsed.parsed) && document.targetId
                    ? <div className="dsh-cm2-notice is-warn">Skill 元数据无法解析：{parsed.parsed.error}。下方仍显示可识别的 Markdown 正文。</div>
                    : null}
                  {documentMeta ? (
                    <div className="dsh-cm2-detail-section">
                      <h3>Skill 元数据（frontmatter）</h3>
                      <SkillMetadata meta={documentMeta} />
                    </div>
                  ) : (
                    <div className="dsh-cm2-detail-section">
                      <h3>Skill 元数据</h3>
                      <SkillMetadata meta={{ description: detail.description, invocation: detail.invocation }} />
                    </div>
                  )}
                  <div className="dsh-cm2-detail-section">
                    <h3>文档正文（Markdown）</h3>
                    <MarkdownView source={parsed?.body ?? ''} />
                  </div>
                </>
              ) : (
                <div className="dsh-cm2-notice">
                  {documentError || (detail.targets.length === 0
                    ? '该来源未提供可读取的 Markdown 正文。'
                    : detail.targets.length > 1
                      ? '请选择上方的一份文件来查看渲染后的 Markdown 正文。'
                      : '没有可显示的 Markdown 正文。')}
                </div>
              )}
              <div className="dsh-cm2-footer">拨动开关只修改可用性。编辑源文件需要在编辑窗中另行点击“保存”。</div>
            </>
          ) : (
            <>
              <div className="dsh-cm2-detail-section">
                <h3>运行状态</h3>
                <dl className="dsh-cm2-kv">
                  <div><dt>连接器行</dt><dd>{mcpRowStateLabel(detail.mcp?.rowState)}</dd></div>
                  <div><dt>运行时</dt><dd>{detail.runtime?.label ?? '状态未知'}{typeof detail.runtime?.toolCount === 'number' ? ` · 运行时报告 ${detail.runtime.toolCount} 个工具` : ''}</dd></div>
                  <div><dt>来源</dt><dd>{detail.sourceLabel}{detail.mcp?.inherited ? ' · 由其它层添加（可编辑，不可在此删除）' : ''}</dd></div>
                </dl>
                <p className="dsh-cm2-partial-note">“运行状态”与“模型可用性”是不同事实：运行中可用不代表策略已开启；策略开启也不会启动或重连服务。</p>
              </div>
              <div className="dsh-cm2-detail-section">
                <h3>配置摘要（脱敏）</h3>
                {detail.mcp?.configSummary ? (
                  <dl className="dsh-cm2-kv">
                    <div><dt>传输方式</dt><dd>{detail.mcp.configSummary.transport === 'stdio' ? '本地命令（stdio）' : '远程 HTTP（streamable-http）'}</dd></div>
                    <div><dt>认证</dt><dd>{detail.mcp.configSummary.auth === 'oauth' ? 'OAuth' : detail.mcp.configSummary.auth === 'token' ? 'Bearer Token' : '无认证'}</dd></div>
                    {detail.mcp.configSummary.transport === 'stdio' ? (
                      <>
                        <div><dt>命令</dt><dd><span className="dsh-cm2-path">{detail.mcp.configSummary.commandName || '未提供'}</span>{detail.mcp.configSummary.argCount > 0 ? ` · ${detail.mcp.configSummary.argCount} 个参数` : ' · 无参数'}</dd></div>
                        <div><dt>工作目录</dt><dd>{detail.mcp.configSummary.cwdPresent ? '已设置（内容在编辑时显示）' : '未设置'}</dd></div>
                        <div><dt>环境变量</dt><dd><ConfigKeyList rows={detail.mcp.configSummary.envKeys} /></dd></div>
                      </>
                    ) : (
                      <>
                        <div><dt>地址</dt><dd>{detail.mcp.configSummary.urlHost || '无效或未提供'}</dd></div>
                        <div><dt>Header</dt><dd><ConfigKeyList rows={detail.mcp.configSummary.headerKeys} /></dd></div>
                      </>
                    )}
                  </dl>
                ) : <div className="dsh-cm2-inline-error">没有可显示的脱敏配置摘要。</div>}
                <p className="dsh-cm2-partial-note">详细内容只会在认证后的编辑态返回给本机用户；值不会写入日志或列表缓存。</p>
              </div>
              <div className="dsh-cm2-detail-section">
                <h3>工具与覆盖范围</h3>
                {typeof detail.runtime?.toolCount === 'number'
                  ? <p style={{ margin: 0 }}>运行时报告的工具总数：<strong>{detail.runtime.toolCount}</strong>。这不是本插件可直接门禁的数量。</p>
                  : <p style={{ margin: 0 }}>当前运行时未报告工具数。</p>}
                <p className="dsh-cm2-partial-note">MCP 当前为有限模式：只控制可唯一归属的直连工具。按需加载目录、资源与服务器说明未覆盖；这不因编辑配置而改变。</p>
              </div>
              {!detail.mcp?.writable ? <div className="dsh-cm2-notice">当前不能在此编辑：{editReason(detail.mcp?.reason)}</div> : null}
              <div className="dsh-cm2-footer">拨动开关只修改可用性；MCP 配置需要在编辑窗中另行点击“保存”，并可能使服务重载或重连。</div>
            </>
          )}
        </>
      ) : null}
    </div>
  )
}

function detailError(detail) {
  if (!detail) return ''
  if (detail.kind === 'skill') return detail.documentError || ''
  return ''
}

function mcpRowStateLabel(state) {
  if (state === 'on') return '已启用'
  if (state === 'off') return '已停用'
  if (state === 'failed') return '启用但未启动'
  return '状态未知'
}

// ── Manual synchronization ──────────────────────────────────────────────────
function SyncView({ kind, id, item, data, onBack, onSynced }) {
  const [targets, setTargets] = useState([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState(null)
  const options = kind === 'global'
    ? [
        { id: 'workspaces', label: '所有工作区', desc: '只处理工作区层；不会直接修改任何对话。' },
        { id: 'conversations', label: '所有会话', desc: '只处理可独立设置的普通对话，不包含子代理或 side 子会话。' },
      ]
    : [{ id: 'conversations', label: '本工作区所有对话', desc: '只处理属于本工作区的普通对话。' }]

  const toggle = idValue => {
    setResult(null)
    setTargets(current => current.includes(idValue) ? current.filter(value => value !== idValue) : [...current, idValue])
  }

  async function run(mode) {
    if (busy) return
    if (targets.length === 0) {
      setError('请至少选择一个同步目标。')
      return
    }
    if (mode === 'force') {
      const confirmed = window.confirm('强制同步会把目标范围内的全部项改为本次同步值的暂停快照，并清除其中的本层锚定。以后重新开启自动同步时，这些项可能再次跟随上级变化。确定继续吗？')
      if (!confirmed) return
    }
    setBusy(true)
    setError('')
    setResult(null)
    try {
      const next = await syncCapability(kind, id, item.key, mode, targets, data.scope.revision)
      setResult(next)
      notifyPolicyChanged()
      await onSynced(next)
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError))
      if (nextError?.status === 409 || nextError?.status === 404) {
        notifyPolicyChanged()
        await onSynced(null)
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="dsh-cm2-sync-page">
      <div className="dsh-cm2-action-row" style={{ marginBottom: 10 }}>
        <button type="button" className="dsh-cm2-btn" onClick={onBack}>← 返回列表</button>
      </div>
      <h2>手动同步：{item.name}</h2>
      <div className="dsh-cm2-detail-sub">
        {kind === 'global' ? '全局' : '本工作区'}当前值：{item.effective === true ? '开' : '关'} · 自动同步已关闭
      </div>
      <div className="dsh-cm2-sync-targets" role="group" aria-label="选择手动同步目标">
        {options.map(option => (
          <label className="dsh-cm2-sync-target" key={option.id}>
            <input type="checkbox" checked={targets.includes(option.id)} disabled={busy} onChange={() => toggle(option.id)} />
            <span><strong>{option.label}</strong><br />{option.desc}</span>
          </label>
        ))}
      </div>
      {error ? <div className="dsh-cm2-notice is-error" role="alert">{error}</div> : null}
      {result?.summary ? (
        <div className="dsh-cm2-notice" role="status">
          结果：更新 {result.summary.updated}，清除锚定 {result.summary.clearedPin}，保持不变 {result.summary.unchanged}，跳过已锚定 {result.summary.skippedPin}，冲突 {result.summary.conflict}，失败 {result.summary.failed}。
          {result.partial ? ' 有目标未完成，请检查后重试。' : ''}
        </div>
      ) : null}
      <div className="dsh-cm2-sync-actions">
        <button
          type="button"
          className="dsh-cm2-btn dsh-cm2-tip"
          disabled={busy || targets.length === 0}
          data-tip={item.kind === 'skill' ? '仅同步所有未锚定的 Skill 开关' : '仅同步所有未锚定的 MCP 开关'}
          onClick={() => { void run('sync') }}
        >{busy ? '正在处理…' : '同步'}</button>
        <button
          type="button"
          className="dsh-cm2-btn dsh-cm2-tip"
          disabled={busy || targets.length === 0}
          data-tip={item.kind === 'skill' ? '强制同步所有 Skill 的开关' : '强制同步所有 MCP 的开关'}
          onClick={() => { void run('force') }}
        >强制同步</button>
        <span className="dsh-cm2-spacer" />
        <button type="button" className="dsh-cm2-btn" disabled={busy} onClick={onBack}>返回列表</button>
      </div>
    </div>
  )
}

// ── Editor ──────────────────────────────────────────────────────────────────
function cloneMcpFields(fields) {
  if (!fields) return null
  return fields.transport === 'stdio'
    ? { transport: 'stdio', command: fields.command ?? '', args: [...(fields.args ?? [])], cwd: fields.cwd ?? '', env: (fields.env ?? []).map(row => ({ ...row })), fixedSecretKeys: [...(fields.fixedSecretKeys ?? [])] }
    : { transport: 'streamable-http', url: fields.url ?? '', headers: (fields.headers ?? []).map(row => ({ ...row })), fixedSecretKeys: [...(fields.fixedSecretKeys ?? [])] }
}

function mcpPayload(fields) {
  if (fields.transport === 'stdio') return { command: fields.command, args: fields.args, cwd: fields.cwd, env: fields.env }
  return { url: fields.url, headers: fields.headers }
}

function mcpFieldsEqual(left, right) {
  return JSON.stringify(mcpPayload(left)) === JSON.stringify(mcpPayload(right))
}

function urlHostFromDraft(value) {
  if (typeof value !== 'string' || value.trim() === '') return '未填写'
  try {
    const url = new URL(value)
    return `${url.protocol}//${url.host}${url.pathname && url.pathname !== '/' ? '/…' : ''}`
  } catch {
    return 'URL 格式待校验'
  }
}

function FieldRows({ label, rows, disabled, onChange }) {
  return (
    <div className="dsh-cm2-field">
      <div className="dsh-cm2-form-rows-head">
        <span>{label}</span>
        <button type="button" className="dsh-cm2-btn" disabled={disabled} onClick={() => onChange([...rows, { key: '', value: '' }])}>添加一行</button>
      </div>
      <div className="dsh-cm2-form-rows">
        {rows.length === 0 ? <span style={{ color: 'var(--dsw-alias-label-secondary)', fontSize: 11 }}>没有非秘密行</span> : null}
        {rows.map((row, index) => (
          <div className="dsh-cm2-form-row" key={index}>
            <input className="dsh-cm2-input" aria-label={`${label}第 ${index + 1} 行键名`} placeholder="键名" value={row.key} disabled={disabled} onChange={event => onChange(rows.map((item, i) => i === index ? { ...item, key: event.target.value } : item))} />
            <input className="dsh-cm2-input" aria-label={`${label}第 ${index + 1} 行值`} placeholder="值" value={row.value} disabled={disabled} onChange={event => onChange(rows.map((item, i) => i === index ? { ...item, value: event.target.value } : item))} />
            <button type="button" className="dsh-cm2-btn danger" disabled={disabled} onClick={() => onChange(rows.filter((_, i) => i !== index))}>移除</button>
          </div>
        ))}
      </div>
    </div>
  )
}

function EditorView({ kind, id, scopeKind, item, targetId, onBack, onDismiss, onDirtyChange, onSaved }) {
  const [detail, setDetail] = useState(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState(null)
  const [content, setContent] = useState('')
  const [previewText, setPreviewText] = useState('')
  const [baseSha, setBaseSha] = useState('')
  const [mcpFields, setMcpFields] = useState(null)
  const [mcpInitial, setMcpInitial] = useState(null)
  const [mcpRevision, setMcpRevision] = useState('')
  const [confirmLocal, setConfirmLocal] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [retry, setRetry] = useState(0)
  const [narrow, setNarrow] = useState(false)
  const [mobileTab, setMobileTab] = useState('source')
  const [savedTick, setSavedTick] = useState(false)
  const [fileActionMessage, setFileActionMessage] = useState('')
  const [fileBusy, setFileBusy] = useState(false)
  const gutterRef = useRef(null)
  const initialContentRef = useRef('')
  const saveHotkeyRef = useRef(null)

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return undefined
    const query = window.matchMedia('(max-width: 980px)')
    const sync = () => setNarrow(query.matches)
    sync()
    query.addEventListener?.('change', sync)
    return () => query.removeEventListener?.('change', sync)
  }, [])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    fetchDetail(kind, id, item.key, targetId || undefined, item.kind === 'mcp').then(next => {
      if (cancelled) return
      setDetail(next)
      if (item.kind === 'skill') {
        const nextContent = next.document?.content ?? ''
        if (!next.document || next.document.targetId == null || !next.document.sha256) {
          throw new Error('当前 Skill 文件不可编辑或没有可读取的原文')
        }
        initialContentRef.current = nextContent
        setContent(nextContent)
        setPreviewText(nextContent)
        setBaseSha(next.document.sha256)
      } else {
        if (!next.mcp?.writable || !next.mcp.editFields || !next.mcp.revision) {
          throw new Error(editReason(next.mcp?.reason))
        }
        const cloned = cloneMcpFields(next.mcp.editFields)
        setMcpFields(cloned)
        setMcpInitial(cloneMcpFields(cloned))
        setMcpRevision(next.mcp.revision)
      }
      setSaveError('')
      setConflict(false)
    }).catch(nextError => {
      if (!cancelled) setLoadError(nextError)
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [kind, id, item.key, item.kind, targetId, retry])

  useEffect(() => {
    const timer = setTimeout(() => setPreviewText(content), 160)
    return () => clearTimeout(timer)
  }, [content])

  const isSkill = item.kind === 'skill'
  const localTarget = isSkill && detail
    ? detail.targets?.find(target => target.targetId === (targetId || detail.selectedTargetId || detail.document?.targetId)) ?? null
    : null
  const isDirty = isSkill
    ? content !== initialContentRef.current
    : Boolean(mcpFields && mcpInitial && !mcpFieldsEqual(mcpFields, mcpInitial))

  useEffect(() => {
    onDirtyChange(isDirty)
  }, [isDirty, onDirtyChange])

  useEffect(() => () => onDirtyChange(false), [onDirtyChange])

  useEffect(() => {
    if (!isDirty) return undefined
    const onBeforeUnload = event => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [isDirty])

  const parsed = useMemo(() => parseSkillDocument(previewText), [previewText])
  const validation = useMemo(() => {
    if (!isSkill) return null
    const checked = validateSkillEditText(previewText, item.name)
    if (!('value' in checked)) return { error: checked.error }
    const bytes = utf8Length(previewText)
    if (bytes > MAX_SKILL_BYTES) return { error: 'Skill 文件超过 1 MiB 上限', value: checked.value, bytes }
    return { value: checked.value, bytes }
  }, [isSkill, previewText, item.name])

  const mcpError = useMemo(() => {
    if (isSkill || !mcpFields) return ''
    if (mcpFields.transport === 'stdio') {
      if (mcpFields.command.trim() === '') return '命令不能为空'
      if (mcpFields.args.length > 256) return '参数数量过多'
    } else if (mcpFields.url.trim() === '') return 'URL 不能为空'
    const rows = mcpFields.transport === 'stdio' ? mcpFields.env : mcpFields.headers
    if (rows.some(row => row.key.trim() === '')) return '配置行的键名不能为空'
    return ''
  }, [isSkill, mcpFields])

  const canSave = !saving && !conflict && isSkill
    ? Boolean(detail?.document?.sha256 && baseSha && isDirty && !validation?.error)
    : Boolean(!saving && !conflict && isDirty && mcpFields && !mcpError && (mcpFields.transport !== 'stdio' || confirmLocal))

  saveHotkeyRef.current = () => { void doSave() }
  useEffect(() => {
    const onKey = event => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 's') return
      event.preventDefault()
      if (!event.repeat) saveHotkeyRef.current?.()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  function updateContent(next) {
    setContent(next)
    setSavedTick(false)
  }

  function updateMcp(next) {
    setMcpFields(next)
    setConfirmLocal(false)
    setSavedTick(false)
  }

  function changeMcp(patch) {
    if (!mcpFields) return
    updateMcp({ ...mcpFields, ...patch })
  }

  async function copyLocalPath() {
    if (!localTarget?.path) return
    setFileActionMessage('')
    try {
      await navigator.clipboard.writeText(localTarget.path)
      setFileActionMessage('已复制本地文件路径。')
    } catch {
      setFileActionMessage('无法访问剪贴板，请手动选择并复制上方路径。')
    }
  }

  async function runFileAction(action) {
    if (!localTarget || fileBusy) return
    setFileBusy(true)
    setFileActionMessage('')
    try {
      await openSkillLocation(kind, id, item.key, localTarget.targetId, action)
      setFileActionMessage(action === 'reveal'
        ? '已请求系统文件管理器显示该文件。'
        : '已交给系统默认应用打开该文件。')
    } catch (error) {
      setFileActionMessage(error instanceof Error ? error.message : String(error))
    } finally {
      setFileBusy(false)
    }
  }

  async function doSave() {
    if (!canSave) return
    setSaving(true)
    setSaveError('')
    try {
      if (isSkill) {
        const result = await saveSkillContent(kind, id, item.key, targetId || detail.document.targetId, baseSha, content)
        initialContentRef.current = content
        setBaseSha(result.sha256)
        setSavedTick(true)
        notifyPolicyChanged()
        onDirtyChange(false)
        onSaved(result.targetId)
      } else {
        const result = await saveMcpConfig(kind, id, item.key, mcpRevision, mcpPayload(mcpFields))
        setMcpInitial(cloneMcpFields(mcpFields))
        setSavedTick(true)
        notifyPolicyChanged()
        onDirtyChange(false)
        onSaved('')
        return result
      }
    } catch (error) {
      if (error?.status === 409) setConflict(true)
      setSaveError(error instanceof Error ? error.message : String(error))
    } finally {
      setSaving(false)
    }
  }

  const lineNumbers = useMemo(() => Array.from({ length: Math.max(1, content.split('\n').length) }, (_, index) => index + 1).join('\n'), [content])

  function paneTitle(which) {
    if (which === 'source') return isSkill ? 'SKILL.md 源码' : 'MCP 配置'
    return isSkill ? '实时预览' : '实时摘要'
  }

  function renderSkillPreview() {
    const metadata = parsed.parsed?.value
    return (
      <div className="dsh-cm2-preview-body">
        {validation?.error ? <div className="dsh-cm2-notice is-error" role="alert">{validation.error}</div> : null}
        <div className="dsh-cm2-preview-meta">
          <p className="dsh-cm2-preview-meta-title">元数据</p>
          <SkillMetadata meta={metadata ?? { description: item.description, invocation: detail?.invocation }} />
        </div>
        <MarkdownView source={parsed.body} />
      </div>
    )
  }

  function renderMcpPreview() {
    if (!mcpFields) return null
    const local = mcpFields.transport === 'stdio'
    const fixed = mcpFields.fixedSecretKeys ?? []
    const changed = mcpInitial ? !mcpFieldsEqual(mcpFields, mcpInitial) : false
    return (
      <div className="dsh-cm2-preview-body">
        <div className="dsh-cm2-preview-meta">
          <p className="dsh-cm2-preview-meta-title">保存后的摘要</p>
          <dl className="dsh-cm2-kv">
            <div><dt>名称</dt><dd>{item.name} <span className="dsh-cm2-badge is-idle">固定</span></dd></div>
            <div><dt>传输</dt><dd>{local ? '本地命令（stdio）' : '远程 HTTP（streamable-http）'}</dd></div>
            {local
              ? (
                <>
                  <div><dt>命令</dt><dd><span className="dsh-cm2-path">{mcpFields.command || '未填写'}</span>{mcpFields.args.length ? ` · ${mcpFields.args.length} 个参数` : ''}</dd></div>
                  <div><dt>工作目录</dt><dd>{mcpFields.cwd ? '已填写' : '未设置'}</dd></div>
                  <div><dt>环境变量</dt><dd>{mcpFields.env.length} 个非秘密行{fixed.length ? ` · ${fixed.length} 个秘密行保持不变` : ''}</dd></div>
                </>
              ) : (
                <>
                  <div><dt>地址</dt><dd>{urlHostFromDraft(mcpFields.url)}</dd></div>
                  <div><dt>Header</dt><dd>{mcpFields.headers.length} 个非秘密行{fixed.length ? ` · ${fixed.length} 个秘密行保持不变` : ''}</dd></div>
                </>
              )}
          </dl>
        </div>
        <p className="dsh-cm2-detail-sub" style={{ margin: 0 }}>{changed ? '当前有未保存的字段变更。' : '当前没有待保存的字段变更。'}</p>
        <p className="dsh-cm2-notice">服务名、传输方式、认证方式与秘密引用在此只读；需要修改它们时请到 DSH Connectors。保存可能让服务重启或重连。</p>
      </div>
    )
  }

  function renderMcpForm() {
    if (!mcpFields) return null
    const local = mcpFields.transport === 'stdio'
    const fixed = mcpFields.fixedSecretKeys ?? []
    return (
      <div className="dsh-cm2-preview-body">
        <div className="dsh-cm2-form">
          <div className="dsh-cm2-field">
            <span>名称（已有 MCP 保存后不可改）</span>
            <input className="dsh-cm2-input" value={item.name} readOnly disabled />
          </div>
          <div className="dsh-cm2-field">
            <span>传输方式（只读）</span>
            <input className="dsh-cm2-input" value={local ? '本地命令（stdio）' : '远程 HTTP（streamable-http）'} readOnly disabled />
          </div>
          {local
            ? (
              <>
                <label className="dsh-cm2-field">
                  <span>命令</span>
                  <input className="dsh-cm2-input" value={mcpFields.command} onChange={event => changeMcp({ command: event.target.value })} />
                </label>
                <label className="dsh-cm2-field">
                  <span>参数（每行一个）</span>
                  <textarea className="dsh-cm2-input dsh-cm2-args" value={mcpFields.args.join('\n')} onChange={event => changeMcp({ args: event.target.value.split('\n') })} />
                </label>
                <label className="dsh-cm2-field">
                  <span>工作目录</span>
                  <input className="dsh-cm2-input" value={mcpFields.cwd} onChange={event => changeMcp({ cwd: event.target.value })} />
                </label>
                <FieldRows label="环境变量（非秘密行）" rows={mcpFields.env} onChange={rows => changeMcp({ env: rows })} />
                {fixed.length ? <div className="dsh-cm2-field-inline"><span className="dsh-cm2-target-meta">只读秘密行：</span>{fixed.map(key => <span className="dsh-cm2-key-pill is-secret" key={key}>{key} · 已配置（只读）</span>)}</div> : null}
                <div className="dsh-cm2-warn">
                  <strong>本地命令会在本机以你的用户权限运行，且在沙箱之外。</strong>
                  <p style={{ margin: '4px 0' }}>保存已启用的 MCP 行可能立即启动或重启它。请确认命令、参数和工作目录：</p>
                  <code>{mcpFields.command || '（未填写命令）'}{mcpFields.args.filter(Boolean).length ? ` ${mcpFields.args.filter(Boolean).join(' ')}` : ''}</code>
                  {mcpFields.cwd ? <><br /><code>cwd: {mcpFields.cwd}</code></> : null}
                  <label className="dsh-cm2-check">
                    <input type="checkbox" checked={confirmLocal} onChange={event => setConfirmLocal(event.target.checked)} />
                    <span>我了解并确认上述本地命令将以我的用户权限在本机运行，且不受沙箱保护。</span>
                  </label>
                </div>
              </>
            )
            : (
              <>
                <label className="dsh-cm2-field">
                  <span>URL</span>
                  <input className="dsh-cm2-input" value={mcpFields.url} onChange={event => changeMcp({ url: event.target.value })} />
                </label>
                <FieldRows label="Header（非秘密行）" rows={mcpFields.headers} onChange={rows => changeMcp({ headers: rows })} />
                {fixed.length ? <div className="dsh-cm2-field-inline"><span className="dsh-cm2-target-meta">只读秘密行：</span>{fixed.map(key => <span className="dsh-cm2-key-pill is-secret" key={key}>{key} · 已配置（只读）</span>)}</div> : null}
                <div className="dsh-cm2-notice">认证方式与凭据在此只读；需要修改时请到 DSH Connectors。</div>
              </>
            )}
        </div>
      </div>
    )
  }

  const headerActions = (
    <div className="dsh-cm2-editor-head-actions">
      <span className="dsh-cm2-dirty">{saving ? '正在保存…' : isDirty ? '● 未保存' : savedTick ? '已保存' : '尚无修改'}</span>
      <button type="button" className="dsh-cm2-btn primary" disabled={!canSave} onClick={() => { void doSave() }}>{saving ? '保存中…' : '保存'}</button>
      <button type="button" className="dsh-cm2-btn" onClick={onDismiss}>关闭</button>
    </div>
  )

  const header = (
    <div className="dsh-cm2-editor-head">
      <div className="dsh-cm2-editor-head-main">
        <div className="dsh-cm2-action-row" style={{ marginBottom: 6 }}>
          <button type="button" className="dsh-cm2-btn" onClick={onBack}>← 返回详情</button>
        </div>
        <h2 className="dsh-cm2-editor-title">编辑 {isSkill ? 'Skill' : 'MCP'}：{item.name}</h2>
        <div className="dsh-cm2-detail-sub">
          {isSkill ? 'SKILL.md 原文是唯一真源；不会重新序列化 YAML。' : `Connectors 配置，打开时的 revision：${mcpRevision || '正在读取…'}`}
        </div>
      </div>
      {headerActions}
    </div>
  )
  const fileActions = detail?.fileActions
  const localActions = isSkill && localTarget ? (
    <div className="dsh-cm2-local-actions">
      <span className="dsh-cm2-path">{localTarget.path}</span>
      <button type="button" className="dsh-cm2-btn" onClick={() => { void copyLocalPath() }}>复制路径</button>
      {fileActions?.canOpen
        ? <button type="button" className="dsh-cm2-btn" disabled={fileBusy} onClick={() => { void runFileAction('open') }}>打开文件</button>
        : null}
      {fileActions?.canReveal
        ? <button type="button" className="dsh-cm2-btn" disabled={fileBusy} onClick={() => { void runFileAction('reveal') }}>{fileManagerLabel(fileActions.fileManager)}</button>
        : null}
      <span className="dsh-cm2-local-note">外部打开的是磁盘上已保存的版本，不包含当前窗口中尚未保存的草稿。</span>
      {!fileActions?.canOpen ? <span className="dsh-cm2-local-note">当前部署不支持从 DSH 直接打开系统应用，可复制路径后手动打开。</span> : null}
      {fileActionMessage ? <span className="dsh-cm2-local-message" role="status">{fileActionMessage}</span> : null}
    </div>
  ) : null

  if (loading && !detail) {
    return <>{header}<div className="dsh-cm2-loading">正在读取编辑目标…</div></>
  }
  if (loadError) {
    return (
      <>
        {header}
        <div className="dsh-cm2-notice is-error" role="alert">无法打开编辑目标：{loadError.message}</div>
        <div className="dsh-cm2-action-row">
          <button type="button" className="dsh-cm2-btn" onClick={() => setRetry(value => value + 1)}>重试</button>
          <button type="button" className="dsh-cm2-btn" onClick={onBack}>返回详情</button>
        </div>
      </>
    )
  }

  const sourcePane = isSkill ? (
    <div className="dsh-cm2-editor-wrap">
      <pre className="dsh-cm2-gutter" aria-hidden="true" ref={gutterRef}>{lineNumbers}</pre>
      <textarea
        className="dsh-cm2-textarea"
        aria-label="SKILL.md 源码"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        wrap="off"
        value={content}
        onChange={event => updateContent(event.target.value)}
        onScroll={event => { if (gutterRef.current) gutterRef.current.scrollTop = event.currentTarget.scrollTop }}
      />
    </div>
  ) : renderMcpForm()

  const previewPane = isSkill ? renderSkillPreview() : renderMcpPreview()
  const mobilePane = mobileTab === 'source' ? sourcePane : previewPane
  const desktopGrid = (
    <div className="dsh-cm2-editor-grid">
      <section className="dsh-cm2-pane">
        <div className="dsh-cm2-pane-head"><span>{paneTitle('source')}</span><span>{isSkill ? `${utf8Length(content)} 字节` : '仅开放受支持字段'}</span></div>
        {sourcePane}
      </section>
      <section className="dsh-cm2-pane">
        <div className="dsh-cm2-pane-head"><span>{paneTitle('preview')}</span><span>{isSkill ? '输入后自动更新' : '保存前预览'}</span></div>
        {previewPane}
      </section>
    </div>
  )

  return (
    <>
      {header}
      {localActions}
      {saveError ? <div className="dsh-cm2-notice is-error" role="alert">{saveError}{conflict ? <button type="button" className="dsh-cm2-btn" style={{ marginLeft: 8 }} onClick={() => { setRetry(value => value + 1); setConflict(false); setSaveError('') }}>重新加载最新版本</button> : null}</div> : null}
      {conflict ? <div className="dsh-cm2-notice is-warn">草稿已保留，但保存已锁定。请重新加载最新版本后再修改。</div> : null}
      {!isSkill && mcpError && isDirty ? <div className="dsh-cm2-notice is-warn">{mcpError}</div> : null}
      {narrow ? (
        <>
          <div className="dsh-cm2-tabs dsh-cm2-editor-tabs" role="tablist" aria-label="编辑窗视图">
            {[['source', paneTitle('source')], ['preview', paneTitle('preview')]].map(([value, label]) => (
              <button key={value} type="button" role="tab" aria-selected={mobileTab === value} className={className('dsh-cm2-tab', mobileTab === value ? 'is-active' : '')} onClick={() => setMobileTab(value)}>{label}</button>
            ))}
          </div>
          <section className="dsh-cm2-pane">
            <div className="dsh-cm2-pane-head"><span>{paneTitle(mobileTab)}</span><span>{isSkill ? (mobileTab === 'source' ? `${utf8Length(content)} 字节` : '输入后自动更新') : '保存前预览'}</span></div>
            {mobilePane}
          </section>
        </>
      ) : desktopGrid}
      <div className="dsh-cm2-footer">
        {isSkill
          ? '保存会写入当前打开的这一个本地文件。Ctrl/Cmd+S 可保存；未保存的草稿只存在当前页面内存中。'
          : '保存通过 DSH Connectors 的权威服务执行。失败后不会自动重试，需先查看最新状态；草稿只存在当前页面内存中。'}
      </div>
    </>
  )
}

// ── Scope board / modal / entry points ─────────────────────────────────────
export function ScopePanel({ kind, id, heading = '能力管理', onClose, modal = false }) {
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [mutationError, setMutationError] = useState('')
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState('all')
  const [busyKey, setBusyKey] = useState('')
  const [view, setView] = useState({ type: 'list' })
  const [editorDirty, setEditorDirty] = useState(false)
  const [detailVersion, setDetailVersion] = useState(0)
  const dialogRef = useRef(null)
  const lastFocusRef = useRef(null)
  const hideReadOnly = useSyncExternalStore(subscribeHideReadOnly, getHideReadOnlySnapshot, getHideReadOnlySnapshot)

  const load = async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const next = await fetchInventory(kind, id)
      setData(next)
      setError(null)
      setDetailVersion(value => value + 1)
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
    setView({ type: 'list' })
    setEditorDirty(false)
    fetchInventory(kind, id).then(next => {
      if (!cancelled) { setData(next); setDetailVersion(value => value + 1) }
    }).catch(nextError => {
      if (!cancelled) setError(nextError)
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [kind, id])

  useEffect(() => {
    if (!modal) return undefined
    const guard = () => {
      if (view.type === 'edit' && editorDirty) return window.confirm('有未保存的修改。放弃修改并关闭吗？')
      return true
    }
    setOverlayCloseGuard(guard)
    return () => clearOverlayCloseGuard(guard)
  }, [modal, view.type, editorDirty])

  useEffect(() => {
    if (typeof window === 'undefined') return undefined
    const onStorage = event => {
      if (event.key === POLICY_EPOCH_KEY) {
        void load(true)
        return
      }
      if (event.key === HIDE_READONLY_KEY) {
        hideReadOnlyPreference = event.newValue === '1'
        for (const listener of [...hideReadOnlyListeners]) listener()
      }
    }
    const onPolicy = () => { void load(true) }
    window.addEventListener('storage', onStorage)
    window.addEventListener(POLICY_EVENT, onPolicy)
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(POLICY_EVENT, onPolicy)
    }
  }, [])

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

  const applyDecision = async (item, value) => {
    if (busyKey !== '') return
    setBusyKey(item.key)
    setMutationError('')
    try {
      await submitDecision(kind, id, item.key, value, data.scope.revision)
      notifyPolicyChanged()
      await load(true)
    } catch (nextError) {
      setMutationError(nextError instanceof Error ? nextError.message : String(nextError))
      if (nextError?.status === 409 || nextError?.status === 404) await load(true)
    } finally {
      setBusyKey('')
    }
  }

  const change = (item, nextValue) => applyDecision(item, nextValue)
  const restoreFollow = item => applyDecision(item, null)
  const pinCurrent = item => applyDecision(item, item.effective === true)

  const resetPolicy = async () => {
    const confirmed = window.confirm('当前作用域的策略文件损坏。重置只会清空这个作用域的策略记录，不会修改 Skill 文件或 MCP 配置。继续吗？')
    if (!confirmed) return
    setMutationError('')
    try {
      await apiRequest('reset', { method: 'POST', body: { kind, ...(kind === 'global' ? {} : { id }) } })
      notifyPolicyChanged()
      await load()
    } catch (nextError) {
      setError(nextError)
    }
  }

  const overlayVisible = modal || view.type !== 'list'
  const currentItem = view.type === 'list' ? undefined : data?.items.find(item => item.key === view.key)

  useEffect(() => {
    if (!overlayVisible || typeof document === 'undefined') return undefined
    lastFocusRef.current = document.activeElement
    const timer = setTimeout(() => dialogRef.current?.focus(), 0)
    return () => {
      clearTimeout(timer)
      const previous = lastFocusRef.current
      if (previous && typeof previous.focus === 'function') {
        try { previous.focus() } catch {}
      }
    }
  }, [overlayVisible])

  function leaveEditor(nextView) {
    if (view.type === 'edit' && editorDirty) {
      if (!window.confirm('有未保存的修改。放弃修改并离开编辑器吗？')) return false
    }
    setEditorDirty(false)
    if (nextView) setView(nextView)
    return true
  }

  function dismissDialog() {
    if (view.type === 'edit') {
      leaveEditor({ type: 'detail', key: view.key })
      return
    }
    if (view.type === 'detail') {
      setView({ type: 'list' })
      return
    }
    if (modal && onClose) onClose()
  }

  useEffect(() => {
    if (!overlayVisible) return undefined
    const onKey = event => {
      if (event.key === 'Escape' && !event.defaultPrevented) {
        event.preventDefault()
        dismissDialog()
        return
      }
      if (event.key !== 'Tab' || !dialogRef.current) return
      const focusable = [...dialogRef.current.querySelectorAll('button:not([disabled]), [href], input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])')]
        .filter(element => element.offsetParent !== null)
      if (focusable.length === 0) {
        event.preventDefault()
        dialogRef.current.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [overlayVisible, view, editorDirty, modal, onClose])

  const wrapDialog = (node, extra = '') => (
    <div className="dsh-cm2-modal-layer" onMouseDown={event => { if (event.target === event.currentTarget) dismissDialog() }}>
      <div className={className('dsh-cm2-modal', extra)} role="dialog" aria-modal="true" aria-label={heading} tabIndex={-1} ref={dialogRef}>
        {node}
      </div>
    </div>
  )

  if (loading && !data) {
    const node = (
      <div className="dsh-cm2-scope">
        <div className="dsh-cm2-head"><div className="dsh-cm2-head-text"><h1 className="dsh-cm2-title">{heading}</h1></div>{onClose ? <button type="button" className="dsh-cm2-close" onClick={onClose}>关闭</button> : null}</div>
        <div className="dsh-cm2-empty">正在读取能力清单…</div>
      </div>
    )
    return modal ? wrapDialog(node) : <div className="dsh-cm2-page"><div className="dsh-cm2-page-inner">{node}</div></div>
  }

  if (error && !data) {
    const node = (
      <div className="dsh-cm2-scope">
        <div className="dsh-cm2-head"><div className="dsh-cm2-head-text"><h1 className="dsh-cm2-title">{heading}</h1></div>{onClose ? <button type="button" className="dsh-cm2-close" onClick={onClose}>关闭</button> : null}</div>
        <div className="dsh-cm2-notice is-error" role="alert">能力清单读取失败：{error?.message ?? String(error)}</div>
        <div className="dsh-cm2-action-row">
          <button type="button" className="dsh-cm2-btn" onClick={() => { void load() }}>重试</button>
          {error?.code === 'policy-corrupt' ? <button type="button" className="dsh-cm2-btn" onClick={() => { void resetPolicy() }}>重置本作用域策略</button> : null}
        </div>
      </div>
    )
    return modal ? wrapDialog(node) : <div className="dsh-cm2-page"><div className="dsh-cm2-page-inner">{node}</div></div>
  }

  if (!data) return null

  const subtitle = kind === 'global'
    ? '全局默认值。自动同步只更新未锚定的下级；已锚定的项由本层决定。'
    : kind === 'workspace'
      ? `${data.scope.title} · 本工作区可锚定自己的值，也可以跟随全局`
      : data.scope.readOnly
        ? '子代理或 side 子会话跟随父对话，不单独设置'
        : '只影响本对话；跟随关系由自动同步设置决定'
  const hasPartialMcp = data.items.some(item => item.kind === 'mcp' && item.enforcement === 'partial')
  const hasReadOnly = !hideReadOnly && data.items.some(item => item.controllable !== true)
  const ownPolicyScope = kind === 'global' ? 'global' : kind === 'workspace' ? 'workspace' : 'conversation'
  const canResetDegraded = data.scope.degraded === true
    && data.scope.degradedCode === 'policy-corrupt'
    && data.scope.degradedScope === ownPolicyScope
    && data.scope.readOnly !== true
  const autoEnabled = data.autoSync !== false
  const autoEffect = autoEnabled
    ? '未锚定项自动跟随上级，已锚定项保持不变。'
    : '未锚定项保留当前值，可在上级卡片点击“同步”。'
  const autoSettingTip = `修改位置：插件 → 能力管理 → 设置\n${autoEffect}`

  const board = (
    <div className="dsh-cm2-scope">
      <div className="dsh-cm2-head">
        <div className="dsh-cm2-head-text">
          <h1 className="dsh-cm2-title">{heading}</h1>
          <p className="dsh-cm2-subtitle">{subtitle}</p>
        </div>
        <div className="dsh-cm2-head-actions">
          <span
            className={className('dsh-cm2-autosync-chip', 'dsh-cm2-tip', 'is-tip-bottom', 'is-tip-end', autoEnabled ? 'is-on' : 'is-off')}
            tabIndex={0}
            role="note"
            aria-label={`自动同步${autoEnabled ? '已开启' : '已关闭'}。${autoEffect}修改位置：插件 → 能力管理 → 设置`}
            data-tip={autoSettingTip}
          >
            <span>自动同步</span>
            <span className="dsh-cm2-autosync-chip-state">
              <span className="dsh-cm2-autosync-dot" aria-hidden="true" />{autoEnabled ? '已开启' : '已关闭'}
            </span>
            <span className="dsh-cm2-autosync-chip-info" aria-hidden="true">ⓘ</span>
          </span>
          {onClose ? <button type="button" className="dsh-cm2-close" onClick={onClose}>关闭</button> : null}
        </div>
      </div>
      {data.scope.readOnly ? <div className="dsh-cm2-notice">当前视图跟随父对话；这里只显示实际生效结果，不能单独修改。</div> : null}
      {data.scope.degraded ? (
        <div className="dsh-cm2-notice is-error" role="alert">
          {data.scope.degradedCode === 'policy-corrupt'
            ? canResetDegraded
              ? '策略文件损坏：已沿用上一份有效设置，本作用域暂时只读。'
              : '上层策略文件损坏：已沿用上一份有效设置，暂时只读；请到对应作用域的「能力管理」中修复。'
            : '策略读取失败：已沿用上一份有效设置，本作用域暂时只读；读取恢复后会自动解除。'}
          {canResetDegraded ? <button type="button" className="dsh-cm2-btn" style={{ marginLeft: 8 }} onClick={() => { void resetPolicy() }}>重置本作用域策略</button> : null}
        </div>
      ) : null}
      {hasPartialMcp ? <div className="dsh-cm2-notice is-warn">MCP 当前为有限模式：只控制直连工具的模型可见性；按需加载目录、资源与服务器说明尚未覆盖。</div> : null}
      {hasReadOnly ? <div className="dsh-cm2-notice">带「只读」的项暂时无法被本版本安全控制，不显示可操作开关。</div> : null}
      <div className="dsh-cm2-toolbar">
        <input className="dsh-cm2-search" type="search" aria-label="搜索 Skill 或 MCP" placeholder="搜索能力…" value={query} onChange={event => setQuery(event.target.value)} />
        <div className="dsh-cm2-tabs" role="tablist" aria-label="能力类型">
          {[['all', `全部 ${visibleCounts.total}`], ['skill', `Skill ${visibleCounts.skills}`], ['mcp', `MCP ${visibleCounts.mcp}`]].map(([value, label]) => (
            <button key={value} type="button" role="tab" aria-selected={filter === value} className={className('dsh-cm2-tab', filter === value ? 'is-active' : '')} onClick={() => setFilter(value)}>{label}</button>
          ))}
        </div>
        <div className="dsh-cm2-pref dsh-cm2-tip is-tip-end" data-tip="隐藏所有只读能力；三个设置面板保持同步">
          <span>隐藏只读</span>
          <Switch checked={hideReadOnly} onChange={setHideReadOnlyPreference} label="隐藏只读能力" />
        </div>
      </div>
      {mutationError ? <div className="dsh-cm2-inline-error" role="alert">{mutationError}</div> : null}
      {error ? <div className="dsh-cm2-notice is-error" role="alert">{error?.message ?? String(error)}</div> : null}
      {items.length === 0 ? <div className="dsh-cm2-empty">{data.items.length === 0 ? '当前没有可显示的能力。' : visibleItems.length === 0 ? '当前没有可控制的能力（只读项已隐藏）。' : '没有匹配的能力。'}</div> : null}
      {['skill', 'mcp'].map(group => {
        const list = items.filter(item => item.kind === group)
        if (list.length === 0) return null
        return (
          <section className="dsh-cm2-section" key={group}>
            <h2 className="dsh-cm2-section-title">{group === 'skill' ? 'Skill' : 'MCP'}<span className="dsh-cm2-count">{list.length}</span></h2>
            <div className="dsh-cm2-grid">
              {list.map(item => (
                <CapabilityCard
                  key={item.key}
                  item={item}
                  scopeKind={kind}
                  busy={busyKey === item.key}
                  autoSync={data.autoSync}
                  onChange={(nextItem, value) => { void change(nextItem, value) }}
                  onRestore={nextItem => { void restoreFollow(nextItem) }}
                  onPinCurrent={nextItem => { void pinCurrent(nextItem) }}
                  onSync={nextItem => setView({ type: 'sync', key: nextItem.key })}
                  onOpen={key => { setEditorDirty(false); setView({ type: 'detail', key }) }}
                />
              ))}
            </div>
          </section>
        )
      })}
      <div className="dsh-cm2-footer">主开关与“锚定/跟随”按钮控制当前层；“锚定”后本级值不再随上级变化，“跟随”则采用上级状态（自动同步暂停时保留上次同步值）。可用性策略不会改写 Skill 文件、MCP 配置、授权或运行状态；内容／配置只有在编辑窗中显式保存才会变化。</div>
    </div>
  )

  let detailNode = null
  if (view.type === 'detail') {
    detailNode = currentItem
      ? (
        <DetailView
          kind={kind}
          id={id}
          scopeKind={kind}
          item={currentItem}
          modal={modal}
          busy={busyKey === currentItem.key}
          onChange={(nextItem, value) => { void change(nextItem, value) }}
          onRestore={nextItem => { void restoreFollow(nextItem) }}
          onPinCurrent={nextItem => { void pinCurrent(nextItem) }}
          onEdit={target => { setEditorDirty(false); setView({ type: 'edit', key: currentItem.key, targetId: target }) }}
          onBack={() => setView({ type: 'list' })}
          onDismiss={() => { if (modal && onClose) onClose(); else setView({ type: 'list' }) }}
          refreshToken={detailVersion}
        />
      )
      : (
        <div><button type="button" className="dsh-cm2-btn" onClick={() => setView({ type: 'list' })}>← 返回列表</button><div className="dsh-cm2-notice">能力已不在当前清单中。</div></div>
      )
  } else if (view.type === 'sync') {
    detailNode = currentItem && data.autoSync === false
      ? (
        <SyncView
          kind={kind}
          id={id}
          item={currentItem}
          data={data}
          onBack={() => setView({ type: 'list' })}
          onSynced={async () => { await load(true) }}
        />
      )
      : (
        <div><button type="button" className="dsh-cm2-btn" onClick={() => setView({ type: 'list' })}>← 返回列表</button><div className="dsh-cm2-notice">当前不能手动同步：请先在插件设置中关闭自动同步。</div></div>
      )
  } else if (view.type === 'edit') {
    detailNode = currentItem
      ? (
        <EditorView
          kind={kind}
          id={id}
          scopeKind={kind}
          item={currentItem}
          targetId={view.targetId || ''}
          onBack={() => leavingEdit(view.key)}
          onDismiss={() => { if (modal && onClose) { if (!editorDirty || window.confirm('有未保存的修改。放弃修改并关闭吗？')) { setEditorDirty(false); onClose() } } else { leavingEdit(view.key) } }}
          onDirtyChange={setEditorDirty}
          onSaved={() => { setEditorDirty(false); setView({ type: 'detail', key: view.key }); void load(true) }}
        />
      )
      : (
        <div><button type="button" className="dsh-cm2-btn" onClick={() => setView({ type: 'list' })}>← 返回列表</button><div className="dsh-cm2-notice">能力已不在当前清单中。</div></div>
      )
  }

  function leavingEdit(key) {
    if (editorDirty) {
      if (!window.confirm('有未保存的修改。放弃修改并返回详情吗？')) return
    }
    setEditorDirty(false)
    setView({ type: 'detail', key })
  }

  const dialog = overlayVisible ? wrapDialog(view.type === 'list' ? board : detailNode, view.type === 'edit' ? 'is-editor' : view.type === 'detail' ? 'is-detail' : '') : null
  if (modal) return dialog
  return (
    <div className="dsh-cm2-page">
      <div className="dsh-cm2-page-inner">{view.type === 'list' ? board : null}</div>
      {view.type === 'list' ? null : dialog}
    </div>
  )
}

export function V2Page() {
  return <ScopePanel kind="global" heading="能力管理" />
}

export function V2OverlayHost() {
  const state = useSyncExternalStore(subscribeOverlay, getOverlaySnapshot, getOverlaySnapshot)
  if (!state) return null
  const heading = state.kind === 'workspace' ? '工作区能力管理' : '本对话能力管理'
  return (
    <ScopePanel
      key={`${state.kind}:${state.id}`}
      modal
      kind={state.kind}
      id={state.id}
      heading={heading}
      onClose={() => { closeOverlay() }}
    />
  )
}

// ── Plugin settings page ────────────────────────────────────────────────────
export function CapabilitySettingsCard({ getForms }) {
  const [snapshot, setSnapshot] = useState(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const formRef = useRef(null)

  useEffect(() => {
    let disposed = false
    let unsubscribe
    let timer
    const bind = () => {
      if (disposed) return
      let form
      try {
        form = getForms?.()?.get?.('capability-manager')
      } catch (nextError) {
        if (!disposed) setError(nextError instanceof Error ? nextError.message : String(nextError))
      }
      if (!form || typeof form.getSnapshot !== 'function') {
        timer = setTimeout(bind, 300)
        return
      }
      formRef.current = form
      const adopt = () => {
        if (disposed) return
        try {
          setSnapshot(form.getSnapshot())
          setError('')
        } catch (nextError) {
          setError(nextError instanceof Error ? nextError.message : String(nextError))
        }
      }
      try {
        unsubscribe = form.subscribe?.(adopt)
        adopt()
      } catch (nextError) {
        setError(nextError instanceof Error ? nextError.message : String(nextError))
      }
    }
    bind()
    return () => {
      disposed = true
      if (timer) clearTimeout(timer)
      try { unsubscribe?.() } catch {}
    }
  }, [getForms])

  const ready = snapshot?.status === 'ready'
  const checked = ready ? snapshot.value?.autoSync !== false : true
  const writable = ready && snapshot.writable === true

  async function toggle(next) {
    if (busy || !writable || !formRef.current) return
    setBusy(true)
    setError('')
    try {
      const accepted = await formRef.current.set('autoSync', next)
      if (accepted === false) throw new Error('设置未被接受')
      try {
        setSnapshot(formRef.current.getSnapshot())
      } catch {}
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError))
    } finally {
      setBusy(false)
    }
  }

  const statusText = busy
    ? '正在切换…'
    : ready
      ? (checked ? '已开启' : '已关闭')
      : '正在读取…'

  return (
    <div className={className('dsh-cm2-scope', 'dsh-cm2-settings-card', checked ? 'is-on' : 'is-off')}>
      <div className="dsh-cm2-settings-row">
        <div className="dsh-cm2-settings-copy">
          <div className="dsh-cm2-settings-title-row">
            <strong>自动同步</strong>
            <span className={className('dsh-cm2-settings-badge', checked ? 'is-on' : 'is-off')} aria-live="polite">
              <span className="dsh-cm2-settings-dot" aria-hidden="true" />{statusText}
            </span>
          </div>
          <p className="dsh-cm2-settings-lead" aria-live="polite">
            {checked
              ? '未锚定的下级会自动跟随上级，已锚定的项保持不变。'
              : '自动更新已暂停，未锚定的下级保留当前值；可用“同步”手动同步 Skill。'}
          </p>
        </div>
        <Switch checked={checked} disabled={!writable || busy} onChange={next => { void toggle(next) }} label="自动同步到下级" />
      </div>
      {error ? <div className="dsh-cm2-inline-error" role="alert">{error}</div> : null}
    </div>
  )
}

export function V2ConversationButton({ sessionId }) {
  const state = useSyncExternalStore(subscribeOverlay, getOverlaySnapshot, getOverlaySnapshot)
  const active = state?.kind === 'session' && state.id === sessionId
  useEffect(() => () => {
    const current = getOverlaySnapshot()
    if (current?.kind === 'session' && current.id === sessionId) closeOverlay()
  }, [sessionId])
  useEffect(() => {
    if (!active) return
    // The button's session is still the overlay's captured target. A session
    // switch unmounts this entry; its cleanup closes only through the guard.
  }, [active])
  return (
    <button
      type="button"
      className="dsh-cm2-entry dsh-cm2-tip is-tip-bottom is-tip-end"
      aria-haspopup="dialog"
      aria-expanded={active}
      aria-label="打开本对话能力管理"
      data-tip="打开本对话能力管理"
      onClick={() => {
        if (active) { closeOverlay(); return }
        openOverlay({ kind: 'session', id: sessionId })
      }}
    >
      <span className="dsh-cm2-entry-icon" aria-hidden="true"><CapabilityManagerIcon size={16} /></span>
      <span>能力管理</span>
    </button>
  )
}

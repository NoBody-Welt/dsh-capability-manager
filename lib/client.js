window.__ModuleLoader__.load({ id: "dsh-capability-manager", factory: (require) => { var module = { exports: {} }; var exports = module.exports;
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/client/index.jsx
var index_exports = {};
__export(index_exports, {
  apply: () => apply,
  inject: () => inject
});
module.exports = __toCommonJS(index_exports);
var import_react = __toESM(require("react"), 1);
var inject = ["slots", "contextMenus", "inputTriggers"];
var PANEL_ID = "capability-manager";
var MENU_ICON_KEY = "capability-manager.action";
var MENU_END_ORDER = 1e6;
var API_ROOT = "api/capability-manager";
var HIDE_READONLY_KEY = "dsh-capability-manager.hideReadOnly";
var LEGACY_HIDE_READONLY_KEY = "dsh-capability-center.hideReadOnly";
var overlayState = null;
var overlayListeners = /* @__PURE__ */ new Set();
function emitOverlay() {
  for (const listener of [...overlayListeners]) listener();
}
function openOverlay(next) {
  overlayState = next;
  emitOverlay();
}
function closeOverlay() {
  overlayState = null;
  emitOverlay();
}
function subscribeOverlay(listener) {
  overlayListeners.add(listener);
  return () => overlayListeners.delete(listener);
}
function getOverlaySnapshot() {
  return overlayState;
}
var hideReadOnlyListeners = /* @__PURE__ */ new Set();
var hideReadOnlyPreference = false;
try {
  if (typeof window !== "undefined") {
    let stored = window.localStorage.getItem(HIDE_READONLY_KEY);
    if (stored === null) {
      const legacy = window.localStorage.getItem(LEGACY_HIDE_READONLY_KEY);
      if (legacy !== null) {
        stored = legacy;
        window.localStorage.setItem(HIDE_READONLY_KEY, legacy);
        window.localStorage.removeItem(LEGACY_HIDE_READONLY_KEY);
      }
    }
    hideReadOnlyPreference = stored === "1";
  }
} catch {
}
function subscribeHideReadOnly(listener) {
  hideReadOnlyListeners.add(listener);
  return () => hideReadOnlyListeners.delete(listener);
}
function getHideReadOnlySnapshot() {
  return hideReadOnlyPreference;
}
function setHideReadOnlyPreference(next) {
  hideReadOnlyPreference = next === true;
  try {
    if (typeof window !== "undefined") window.localStorage.setItem(HIDE_READONLY_KEY, hideReadOnlyPreference ? "1" : "0");
  } catch {
  }
  for (const listener of [...hideReadOnlyListeners]) listener();
}
var policyEpoch = 0;
var slashHiddenCache = /* @__PURE__ */ new Map();
var lastHiddenBySession = /* @__PURE__ */ new Map();
var lexiconListeners = /* @__PURE__ */ new Map();
function notifyLexicon(sessionId) {
  for (const listener of [...lexiconListeners.get(sessionId) ?? []]) {
    try {
      listener();
    } catch {
    }
  }
}
function sameNameSet(left, right) {
  if (left === right) return true;
  if (!left || !right || left.size !== right.size) return false;
  for (const name of left) if (!right.has(name)) return false;
  return true;
}
function bumpPolicyEpoch() {
  policyEpoch += 1;
  slashHiddenCache.clear();
}
async function apiRequest(path, options = {}) {
  const headers = { ...options.headers ?? {} };
  if (options.method === "POST") {
    headers["content-type"] = "application/json";
    headers["x-dsh-capability-manager"] = "1";
  }
  let response;
  try {
    response = await fetch(`${API_ROOT}/${path}`, {
      method: options.method ?? "GET",
      headers,
      credentials: "same-origin",
      body: options.body === void 0 ? void 0 : JSON.stringify(options.body),
      signal: options.signal
    });
  } catch (error) {
    throw new Error(error instanceof Error ? `\u65E0\u6CD5\u8FDE\u63A5\u80FD\u529B\u7BA1\u7406\uFF1A${error.message}` : "\u65E0\u6CD5\u8FDE\u63A5\u80FD\u529B\u7BA1\u7406");
  }
  let body = {};
  const text = await response.text();
  try {
    body = text === "" ? {} : JSON.parse(text);
  } catch {
    body = {};
  }
  if (!response.ok) {
    const error = new Error(body.message || body.error || `\u8BF7\u6C42\u5931\u8D25\uFF08HTTP ${response.status}\uFF09`);
    error.status = response.status;
    error.code = body.error;
    error.revision = body.revision;
    throw error;
  }
  return body;
}
function inventoryQuery(kind, id) {
  const params = new URLSearchParams({ kind });
  if (typeof id === "string" && id !== "") params.set("id", id);
  return params.toString();
}
async function fetchInventory(kind, id) {
  return apiRequest(`inventory?${inventoryQuery(kind, id)}`);
}
async function submitDecision(kind, id, capabilityKey, value, expectedRevision) {
  const payload = { kind, capabilityKey, value, expectedRevision };
  if (kind !== "global") payload.id = id;
  return apiRequest("decision", { method: "POST", body: payload });
}
async function hiddenSkillsForSession(sessionId) {
  if (typeof sessionId !== "string" || sessionId === "") return /* @__PURE__ */ new Set();
  const now = Date.now();
  const cached = slashHiddenCache.get(sessionId);
  if (cached && cached.epoch === policyEpoch && now - cached.at < 3e3) return cached.hidden;
  const data = await fetchInventory("session", sessionId);
  const hidden = new Set(
    data.items.filter((item) => item.kind === "skill" && item.controllable === true && item.effective === false).map((item) => item.name)
  );
  const previous = lastHiddenBySession.get(sessionId);
  slashHiddenCache.set(sessionId, { epoch: policyEpoch, at: Date.now(), hidden });
  lastHiddenBySession.set(sessionId, hidden);
  if (!sameNameSet(previous, hidden)) notifyLexicon(sessionId);
  return hidden;
}
function setupSlashFilter(ctx) {
  const input = ctx.get("inputTriggers");
  if (!input) return () => {
  };
  let disposed = false;
  let restore;
  let attempts = 0;
  let retryTimer;
  const attempt = () => {
    if (disposed) return;
    let sources;
    try {
      sources = input.live?.sources;
    } catch {
    }
    const source = Array.isArray(sources) ? sources.find((candidate) => candidate?.trigger === "/" && candidate?.name === "skill") : void 0;
    if (!source) {
      if (attempts < 50) {
        attempts += 1;
        retryTimer = setTimeout(attempt, 100);
      }
      return;
    }
    const original = source.candidates;
    const originalLexicon = source.lexicon;
    const originalSubscribeLexicon = source.subscribeLexicon;
    try {
      source.candidates = async (session, request) => {
        const items = await original.call(source, session, request);
        if (!Array.isArray(items) || request?.signal?.aborted) return items;
        try {
          const hidden = await hiddenSkillsForSession(session?.sessionId);
          return hidden.size === 0 ? items : items.filter((item) => !hidden.has(item?.name));
        } catch {
          const fallback = lastHiddenBySession.get(session?.sessionId) ?? slashHiddenCache.get(session?.sessionId)?.hidden;
          if (fallback) return fallback.size > 0 ? items.filter((item) => !fallback.has(item?.name)) : items;
          return [];
        }
      };
      if (typeof originalLexicon === "function") {
        source.lexicon = (session, ...args) => {
          const names = originalLexicon.call(source, session, ...args);
          const hidden = lastHiddenBySession.get(session?.sessionId);
          if (!Array.isArray(names) || !hidden || hidden.size === 0) return names;
          return names.filter((name) => !hidden.has(name));
        };
      }
      if (typeof originalSubscribeLexicon === "function") {
        source.subscribeLexicon = (session, listener) => {
          const offOriginal = originalSubscribeLexicon.call(source, session, listener);
          const key = session?.sessionId;
          const listeners = lexiconListeners.get(key) ?? /* @__PURE__ */ new Set();
          listeners.add(listener);
          lexiconListeners.set(key, listeners);
          return () => {
            try {
              offOriginal?.();
            } catch {
            }
            listeners.delete(listener);
            if (listeners.size === 0) lexiconListeners.delete(key);
          };
        };
      }
      restore = () => {
        source.candidates = original;
        if (typeof originalLexicon === "function") source.lexicon = originalLexicon;
        if (typeof originalSubscribeLexicon === "function") source.subscribeLexicon = originalSubscribeLexicon;
        lexiconListeners.clear();
      };
    } catch {
    }
  };
  attempt();
  return () => {
    disposed = true;
    clearTimeout(retryTimer);
    try {
      restore?.();
    } catch {
    }
  };
}
var CSS = `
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
.dsh-cm-row { display:flex; align-items:flex-start; gap:12px; padding:11px 0; border-top:1px solid var(--dsw-alias-border-l1); }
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
`;
var SOURCE_LABELS = {
  global: "\u5168\u5C40",
  workspace: "\u672C\u5DE5\u4F5C\u533A",
  conversation: "\u672C\u5BF9\u8BDD",
  session: "\u672C\u5BF9\u8BDD"
};
function CapabilityManagerIcon({ size = 16 }) {
  return /* @__PURE__ */ import_react.default.createElement("svg", { viewBox: "0 0 16 16", width: size, height: size, fill: "none", stroke: "currentColor", strokeWidth: "1.35", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true", "data-dsh-capability-manager-icon": "" }, /* @__PURE__ */ import_react.default.createElement("rect", { x: "1.6", y: "6.2", width: "9.6", height: "6.2", rx: "3.1" }), /* @__PURE__ */ import_react.default.createElement("circle", { cx: "8.3", cy: "9.3", r: "1.72", fill: "currentColor", stroke: "none" }), /* @__PURE__ */ import_react.default.createElement("path", { d: "M12.65 2.35C12.9 4.55 13.6 5.3 15.05 5.6C13.6 5.9 12.9 6.65 12.65 8.85C12.4 6.65 11.7 5.9 10.25 5.6C11.7 5.3 12.4 4.55 12.65 2.35Z", fill: "currentColor", stroke: "none" }));
}
function Switch({ checked, disabled, onChange, label }) {
  return /* @__PURE__ */ import_react.default.createElement(
    "button",
    {
      type: "button",
      role: "switch",
      "aria-checked": checked,
      "aria-label": label,
      className: "dsh-cm-switch",
      disabled,
      onClick: () => onChange(!checked)
    },
    /* @__PURE__ */ import_react.default.createElement("span", { className: "dsh-cm-switch-thumb" })
  );
}
function readOnlyText(item) {
  if (item.readOnlyReason === "ambiguous-server-name") return "\u670D\u52A1\u540D\u5B58\u5728\u524D\u7F00\u6B67\u4E49\uFF0C\u6682\u4E0D\u80FD\u5B89\u5168\u63A7\u5236";
  if (item.readOnlyReason === "no-stable-identity") return "\u6CA1\u6709\u7A33\u5B9A\u6765\u6E90 ID\uFF0C\u4EC5\u5C55\u793A";
  if (item.kind === "skill") return "\u5F53\u524D\u6765\u6E90\u4E0D\u662F\u53EF\u8986\u76D6\u7684\u672C\u5730\u6587\u4EF6 Skill";
  return "\u5F53\u524D\u6765\u6E90\u6682\u4E0D\u652F\u6301\u63A7\u5236";
}
function effectiveText(item, scopeKind) {
  if (item.controllable !== true) return readOnlyText(item);
  const label = scopeKind === "global" ? "\u5168\u5C40\u9ED8\u8BA4" : "\u751F\u6548";
  const source = SOURCE_LABELS[item.effectiveSource] ?? item.effectiveSource;
  return `${label}\uFF1A${item.effective === true ? "\u5F00" : "\u5173"}\uFF08\u6765\u6E90\uFF1A${source}\uFF09`;
}
function CapabilityRow({ item, scopeKind, busy, onChange }) {
  const editable = item.canEdit === true && !busy;
  const decision = item.decision;
  let control;
  if (item.controllable !== true) {
    control = /* @__PURE__ */ import_react.default.createElement("span", { className: "dsh-cm-readonly" }, "\u53EA\u8BFB");
  } else {
    control = /* @__PURE__ */ import_react.default.createElement(
      Switch,
      {
        checked: scopeKind === "global" ? decision === true : item.effective === true,
        disabled: !editable,
        onChange: (next) => onChange(item, next),
        label: scopeKind === "global" ? `\u5168\u5C40\u9ED8\u8BA4\uFF1A${item.name}` : `${item.name} \u7684\u672C\u7EA7\u80FD\u529B\u5F00\u5173`
      }
    );
  }
  const metaBits = [];
  if (scopeKind === "global" && item.overrideCounts) {
    const { workspaces, conversations } = item.overrideCounts;
    if (workspaces > 0 || conversations > 0) metaBits.push(`\u8986\u76D6\uFF1A${workspaces} \u4E2A\u5DE5\u4F5C\u533A / ${conversations} \u4E2A\u5BF9\u8BDD`);
  }
  return /* @__PURE__ */ import_react.default.createElement("div", { className: `dsh-cm-row ${item.kind === "skill" ? "is-skill" : "is-mcp"}` }, /* @__PURE__ */ import_react.default.createElement("span", { className: `dsh-cm-glyph ${item.kind === "skill" ? "is-skill" : "is-mcp"}`, "aria-hidden": "true" }, item.kind === "skill" ? "S" : "M"), /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-main" }, /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-name-line" }, /* @__PURE__ */ import_react.default.createElement("span", { className: "dsh-cm-name" }, item.name), /* @__PURE__ */ import_react.default.createElement("span", { className: "dsh-cm-badge" }, item.sourceLabel), item.kind === "mcp" && item.runtime ? /* @__PURE__ */ import_react.default.createElement("span", { className: "dsh-cm-badge" }, item.runtime.label) : null, item.enforcement === "partial" ? /* @__PURE__ */ import_react.default.createElement("span", { className: "dsh-cm-badge is-warn" }, "\u90E8\u5206\u751F\u6548") : null, item.controllable !== true ? /* @__PURE__ */ import_react.default.createElement("span", { className: "dsh-cm-badge is-idle" }, "\u53EA\u8BFB") : null), item.description ? /* @__PURE__ */ import_react.default.createElement("p", { className: "dsh-cm-desc" }, item.description) : null, /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-meta" }, /* @__PURE__ */ import_react.default.createElement("span", { className: item.controllable ? "" : "dsh-cm-meta-warn" }, effectiveText(item, scopeKind)), metaBits.map((bit) => /* @__PURE__ */ import_react.default.createElement("span", { key: bit }, bit))), item.enforcement === "partial" ? /* @__PURE__ */ import_react.default.createElement("p", { className: "dsh-cm-partial-note" }, "\u4EC5\u63A7\u5236\u76F4\u8FDE\u5DE5\u5177\uFF1B\u6309\u9700\u52A0\u8F7D\u76EE\u5F55\u3001\u8D44\u6E90\u4E0E\u670D\u52A1\u5668\u8BF4\u660E\u672A\u8986\u76D6\u3002") : null), /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-control" }, control));
}
function ScopePanel({ kind, id, heading = "\u80FD\u529B\u7BA1\u7406", onClose, compact = false }) {
  const [data, setData] = (0, import_react.useState)(null);
  const [loading, setLoading] = (0, import_react.useState)(true);
  const [error, setError] = (0, import_react.useState)(null);
  const [mutationError, setMutationError] = (0, import_react.useState)("");
  const [query, setQuery] = (0, import_react.useState)("");
  const [filter, setFilter] = (0, import_react.useState)("all");
  const [busyKey, setBusyKey] = (0, import_react.useState)("");
  const hideReadOnly = (0, import_react.useSyncExternalStore)(subscribeHideReadOnly, getHideReadOnlySnapshot, getHideReadOnlySnapshot);
  const load = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const next = await fetchInventory(kind, id);
      setData(next);
      setError(null);
    } catch (nextError) {
      setError(nextError);
    } finally {
      setLoading(false);
    }
  };
  (0, import_react.useEffect)(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setMutationError("");
    setData(null);
    fetchInventory(kind, id).then((next) => {
      if (!cancelled) setData(next);
    }).catch((nextError) => {
      if (!cancelled) setError(nextError);
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [kind, id]);
  const visibleItems = (0, import_react.useMemo)(() => {
    if (!data) return [];
    return hideReadOnly ? data.items.filter((item) => item.controllable === true) : data.items;
  }, [data, hideReadOnly]);
  const visibleCounts = (0, import_react.useMemo)(() => ({
    total: visibleItems.length,
    skills: visibleItems.filter((item) => item.kind === "skill").length,
    mcp: visibleItems.filter((item) => item.kind === "mcp").length
  }), [visibleItems]);
  const items = (0, import_react.useMemo)(() => {
    const lowered = query.trim().toLowerCase();
    return visibleItems.filter((item) => {
      if (filter !== "all" && item.kind !== filter) return false;
      if (lowered === "") return true;
      return item.name.toLowerCase().includes(lowered) || String(item.description ?? "").toLowerCase().includes(lowered) || String(item.sourceLabel ?? "").toLowerCase().includes(lowered);
    });
  }, [visibleItems, filter, query]);
  const change = async (item, nextValue) => {
    if (busyKey !== "") return;
    const canClearInherited = item.decision !== null && item.decision !== void 0;
    const value = kind !== "global" && canClearInherited && nextValue !== null && nextValue === item.inheritValue ? null : nextValue;
    setBusyKey(item.key);
    setMutationError("");
    try {
      await submitDecision(kind, id, item.key, value, data.scope.revision);
      bumpPolicyEpoch();
      await load(true);
    } catch (nextError) {
      setMutationError(nextError instanceof Error ? nextError.message : String(nextError));
      if (nextError?.status === 409 || nextError?.status === 404) await load(true);
    } finally {
      setBusyKey("");
    }
  };
  const resetPolicy = async () => {
    const confirmed = window.confirm("\u5F53\u524D\u4F5C\u7528\u57DF\u7684\u7B56\u7565\u6587\u4EF6\u635F\u574F\u3002\u91CD\u7F6E\u53EA\u4F1A\u6E05\u7A7A\u8FD9\u4E2A\u4F5C\u7528\u57DF\u7684\u7B56\u7565\u8BB0\u5F55\uFF0C\u4E0D\u4F1A\u4FEE\u6539 Skill \u6587\u4EF6\u6216 MCP \u914D\u7F6E\u3002\u7EE7\u7EED\u5417\uFF1F");
    if (!confirmed) return;
    setMutationError("");
    try {
      await apiRequest("reset", {
        method: "POST",
        body: { kind, ...kind === "global" ? {} : { id } }
      });
      bumpPolicyEpoch();
      await load();
    } catch (nextError) {
      setError(nextError);
    }
  };
  if (loading && !data) {
    return /* @__PURE__ */ import_react.default.createElement("div", { className: `dsh-cm-scope${compact ? " dsh-cm-compact" : ""}` }, /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-head" }, /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-head-text" }, /* @__PURE__ */ import_react.default.createElement("h1", { className: "dsh-cm-title" }, heading)), onClose ? /* @__PURE__ */ import_react.default.createElement("button", { type: "button", className: "dsh-cm-close", onClick: onClose }, "\u5173\u95ED") : null), /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-empty" }, "\u6B63\u5728\u8BFB\u53D6\u80FD\u529B\u6E05\u5355\u2026"));
  }
  if (error && !data) {
    return /* @__PURE__ */ import_react.default.createElement("div", { className: `dsh-cm-scope${compact ? " dsh-cm-compact" : ""}` }, /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-head" }, /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-head-text" }, /* @__PURE__ */ import_react.default.createElement("h1", { className: "dsh-cm-title" }, heading)), onClose ? /* @__PURE__ */ import_react.default.createElement("button", { type: "button", className: "dsh-cm-close", onClick: onClose }, "\u5173\u95ED") : null), /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-notice is-error", role: "alert" }, "\u80FD\u529B\u6E05\u5355\u8BFB\u53D6\u5931\u8D25\uFF1A", error?.message ?? String(error)), /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-toolbar" }, /* @__PURE__ */ import_react.default.createElement("button", { type: "button", className: "dsh-cm-btn", onClick: () => {
      void load();
    } }, "\u91CD\u8BD5"), error?.code === "policy-corrupt" ? /* @__PURE__ */ import_react.default.createElement("button", { type: "button", className: "dsh-cm-btn", onClick: () => {
      void resetPolicy();
    } }, "\u91CD\u7F6E\u672C\u4F5C\u7528\u57DF\u7B56\u7565") : null));
  }
  if (!data) return null;
  const subtitle = kind === "global" ? "\u5168\u5C40\u9ED8\u8BA4\u503C\u3002\u4E0A\u4E00\u7EA7\u662F\u4E0B\u4E00\u7EA7\u7684\u9ED8\u8BA4\u8BBE\u7F6E\uFF0C\u4E0B\u7EA7\u53EF\u4EE5\u5355\u72EC\u8986\u76D6\u3002" : kind === "workspace" ? `${data.scope.title} \xB7 \u53EA\u5F71\u54CD\u672C\u5DE5\u4F5C\u533A\uFF0C\u5BF9\u8BDD\u53EF\u4EE5\u5355\u72EC\u8986\u76D6` : data.scope.readOnly ? "\u5B50\u4EE3\u7406\u6216 side \u5B50\u4F1A\u8BDD\u8DDF\u968F\u7236\u5BF9\u8BDD\uFF0C\u4E0D\u5355\u72EC\u8BBE\u7F6E" : "\u53EA\u5F71\u54CD\u672C\u5BF9\u8BDD\uFF0C\u4E0D\u6539\u53D8\u5DE5\u4F5C\u533A\u6216\u5168\u5C40";
  const hasPartialMcp = data.items.some((item) => item.kind === "mcp" && item.enforcement === "partial");
  const hasReadOnly = !hideReadOnly && data.items.some((item) => item.controllable !== true);
  const shown = items;
  return /* @__PURE__ */ import_react.default.createElement("div", { className: `dsh-cm-scope${compact ? " dsh-cm-compact" : ""}` }, /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-head" }, /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-head-text" }, /* @__PURE__ */ import_react.default.createElement("h1", { className: "dsh-cm-title" }, heading), /* @__PURE__ */ import_react.default.createElement("p", { className: "dsh-cm-subtitle" }, subtitle)), onClose ? /* @__PURE__ */ import_react.default.createElement("button", { type: "button", className: "dsh-cm-close", onClick: onClose }, "\u5173\u95ED") : null), data.scope.readOnly ? /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-notice" }, "\u5F53\u524D\u89C6\u56FE\u8DDF\u968F\u7236\u5BF9\u8BDD\uFF1B\u8FD9\u91CC\u53EA\u663E\u793A\u5B9E\u9645\u751F\u6548\u7ED3\u679C\uFF0C\u4E0D\u80FD\u5355\u72EC\u4FEE\u6539\u3002") : null, hasPartialMcp ? /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-notice is-warn" }, "MCP \u5F53\u524D\u4E3A\u6709\u9650\u6A21\u5F0F\uFF1A\u53EA\u63A7\u5236\u76F4\u8FDE\u5DE5\u5177\u7684\u6A21\u578B\u53EF\u89C1\u6027\uFF1B\u6309\u9700\u52A0\u8F7D\u76EE\u5F55\u3001\u8D44\u6E90\u4E0E\u670D\u52A1\u5668\u8BF4\u660E\u5C1A\u672A\u8986\u76D6\u3002") : null, hasReadOnly ? /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-notice" }, "\u5E26\u300C\u53EA\u8BFB\u300D\u7684\u9879\u6682\u65F6\u65E0\u6CD5\u88AB\u672C\u7248\u672C\u5B89\u5168\u63A7\u5236\uFF0C\u4E0D\u663E\u793A\u53EF\u64CD\u4F5C\u5F00\u5173\u3002") : null, /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-toolbar" }, /* @__PURE__ */ import_react.default.createElement(
    "input",
    {
      className: "dsh-cm-search",
      type: "search",
      "aria-label": "\u641C\u7D22 Skill \u6216 MCP",
      placeholder: "\u641C\u7D22\u80FD\u529B\u2026",
      value: query,
      onChange: (event) => setQuery(event.target.value)
    }
  ), /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-tabs", role: "tablist", "aria-label": "\u80FD\u529B\u7C7B\u578B" }, [["all", `\u5168\u90E8 ${visibleCounts.total}`], ["skill", `Skill ${visibleCounts.skills}`], ["mcp", `MCP ${visibleCounts.mcp}`]].map(([value, label]) => /* @__PURE__ */ import_react.default.createElement(
    "button",
    {
      key: value,
      type: "button",
      role: "tab",
      "aria-selected": filter === value,
      className: `dsh-cm-tab${filter === value ? " is-active" : ""}`,
      onClick: () => setFilter(value)
    },
    label
  ))), /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-pref", title: "\u9690\u85CF\u6240\u6709\u53EA\u8BFB\u80FD\u529B\uFF1B\u4E09\u4E2A\u8BBE\u7F6E\u9762\u677F\u4FDD\u6301\u540C\u6B65" }, /* @__PURE__ */ import_react.default.createElement("span", null, "\u9690\u85CF\u53EA\u8BFB"), /* @__PURE__ */ import_react.default.createElement(Switch, { checked: hideReadOnly, onChange: setHideReadOnlyPreference, label: "\u9690\u85CF\u53EA\u8BFB\u80FD\u529B" }))), mutationError ? /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-inline-error", role: "alert" }, mutationError) : null, error ? /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-notice is-error", role: "alert" }, error?.message ?? String(error)) : null, shown.length === 0 ? /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-empty" }, data.items.length === 0 ? "\u5F53\u524D\u6CA1\u6709\u53EF\u663E\u793A\u7684\u80FD\u529B\u3002" : visibleItems.length === 0 ? "\u5F53\u524D\u6CA1\u6709\u53EF\u63A7\u5236\u7684\u80FD\u529B\uFF08\u53EA\u8BFB\u9879\u5DF2\u9690\u85CF\uFF09\u3002" : "\u6CA1\u6709\u5339\u914D\u7684\u80FD\u529B\u3002") : null, ["skill", "mcp"].map((group) => {
    const list = shown.filter((item) => item.kind === group);
    if (list.length === 0) return null;
    return /* @__PURE__ */ import_react.default.createElement("section", { className: "dsh-cm-section", key: group }, /* @__PURE__ */ import_react.default.createElement("h2", { className: "dsh-cm-section-title" }, group === "skill" ? "Skill" : "MCP", /* @__PURE__ */ import_react.default.createElement("span", { className: "dsh-cm-count" }, list.length)), list.map((item) => /* @__PURE__ */ import_react.default.createElement(CapabilityRow, { key: item.key, item, scopeKind: kind, busy: busyKey === item.key, onChange: (nextItem, value) => {
      void change(nextItem, value);
    } })));
  }), /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-footer" }, "\u80FD\u529B\u7BA1\u7406\u8BBE\u7F6E\u53EA\u4F1A\u5199\u5165\u5F53\u524D\u4F5C\u7528\u57DF\uFF1B\u4E0D\u4F1A\u6539\u5199 Skill \u6587\u4EF6\u3001MCP \u914D\u7F6E\u3001\u6388\u6743\u6216\u8FD0\u884C\u72B6\u6001\u3002"));
}
function CapabilityManagerPage() {
  return /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-page" }, /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-page-inner" }, /* @__PURE__ */ import_react.default.createElement(ScopePanel, { kind: "global", heading: "\u80FD\u529B\u7BA1\u7406" })));
}
function OverlayHost() {
  const state = (0, import_react.useSyncExternalStore)(subscribeOverlay, getOverlaySnapshot, getOverlaySnapshot);
  (0, import_react.useEffect)(() => {
    if (!state) return void 0;
    const onKey = (event) => {
      if (event.key === "Escape") closeOverlay();
    };
    const onResize = () => closeOverlay();
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [state]);
  if (!state) return null;
  const onLayerMouseDown = (event) => {
    if (event.target === event.currentTarget) closeOverlay();
  };
  const heading = state.kind === "workspace" ? "\u5DE5\u4F5C\u533A\u80FD\u529B\u7BA1\u7406" : "\u672C\u5BF9\u8BDD\u80FD\u529B\u7BA1\u7406";
  return /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-modal-layer", onMouseDown: onLayerMouseDown }, /* @__PURE__ */ import_react.default.createElement("div", { className: "dsh-cm-modal", role: "dialog", "aria-modal": "true", "aria-label": heading }, /* @__PURE__ */ import_react.default.createElement(ScopePanel, { kind: state.kind, id: state.id, heading, onClose: closeOverlay, compact: true })));
}
function ConversationCapabilityButton({ sessionId }) {
  const state = (0, import_react.useSyncExternalStore)(subscribeOverlay, getOverlaySnapshot, getOverlaySnapshot);
  const active = state?.kind === "session" && state.id === sessionId;
  (0, import_react.useEffect)(() => () => {
    const current = getOverlaySnapshot();
    if (current?.kind === "session" && current.id === sessionId) closeOverlay();
  }, [sessionId]);
  const onClick = () => {
    if (active) {
      closeOverlay();
      return;
    }
    openOverlay({ kind: "session", id: sessionId });
  };
  return /* @__PURE__ */ import_react.default.createElement(
    "button",
    {
      type: "button",
      className: "dsh-cm-entry",
      "aria-haspopup": "dialog",
      "aria-expanded": active,
      "aria-label": "\u6253\u5F00\u672C\u5BF9\u8BDD\u80FD\u529B\u7BA1\u7406",
      title: "\u6253\u5F00\u672C\u5BF9\u8BDD\u80FD\u529B\u7BA1\u7406",
      onClick
    },
    /* @__PURE__ */ import_react.default.createElement("span", { className: "dsh-cm-entry-icon", "aria-hidden": "true" }, /* @__PURE__ */ import_react.default.createElement(CapabilityManagerIcon, { size: 16 })),
    /* @__PURE__ */ import_react.default.createElement("span", null, "\u80FD\u529B\u7BA1\u7406")
  );
}
function apply(ctx) {
  ctx.effect(() => {
    if (typeof document === "undefined") return () => {
    };
    const style = document.createElement("style");
    style.dataset.dshCapabilityManagerStyle = "true";
    style.textContent = CSS;
    document.head.appendChild(style);
    return () => style.remove();
  }, "capability-manager: styles");
  ctx.effect(() => ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({
    name: "sidebar.panellist",
    id: PANEL_ID,
    order: 35,
    label: () => "\u80FD\u529B\u7BA1\u7406"
  }, CapabilityManagerIcon)), "capability-manager: sidebar entry");
  ctx.effect(() => ctx.slots.inject("main", () => ctx.slots.register({
    name: "main",
    key: PANEL_ID,
    inject: () => ({})
  }, CapabilityManagerPage)), "capability-manager: main page");
  ctx.effect(() => ctx.slots.inject("shell.overlay", () => ctx.slots.register({
    name: "shell.overlay",
    id: "capability-manager-overlay",
    order: 1e3
  }, OverlayHost)), "capability-manager: overlay");
  ctx.effect(() => ctx.slots.inject("conversation.session.header.actions", () => ctx.slots.register({
    name: "conversation.session.header.actions",
    id: PANEL_ID,
    order: -5
  }, ConversationCapabilityButton)), "capability-manager: conversation header action");
  ctx.effect(() => ctx.slots.inject("conversation.hero.options", () => ctx.slots.register({
    name: "conversation.hero.options",
    id: PANEL_ID,
    order: 0
  }, ConversationCapabilityButton)), "capability-manager: new conversation action");
  ctx.effect(() => ctx.slots.inject("contextMenu.icon", () => ctx.slots.register({
    name: "contextMenu.icon",
    key: MENU_ICON_KEY
  }, CapabilityManagerIcon)), "capability-manager: context menu icon");
  ctx.effect(() => {
    const menus = ctx.get("contextMenus");
    if (!menus || typeof menus.register !== "function") return () => {
    };
    return menus.register({
      id: "capability-manager.workspace",
      target: "workspace",
      order: MENU_END_ORDER,
      resolve: (target) => [{
        id: "capability-manager-open-workspace",
        label: "\u80FD\u529B\u7BA1\u7406",
        icon: { key: MENU_ICON_KEY },
        separatorBefore: true,
        afterContent: true,
        run: () => openOverlay({
          kind: "workspace",
          id: target.workspaceId,
          title: target.displayTitle
        })
      }]
    });
  }, "capability-manager: workspace menu");
  for (const target of ["session", "sessionHeader"]) {
    ctx.effect(() => {
      const menus = ctx.get("contextMenus");
      if (!menus || typeof menus.register !== "function") return () => {
      };
      return menus.register({
        id: `capability-manager.${target}`,
        target,
        order: MENU_END_ORDER,
        resolve: (value) => [{
          id: `capability-manager-open-${target}`,
          label: "\u80FD\u529B\u7BA1\u7406",
          icon: { key: MENU_ICON_KEY },
          separatorBefore: true,
          afterContent: true,
          run: () => openOverlay({ kind: "session", id: value.sessionId })
        }]
      });
    }, `capability-manager: ${target} menu`);
  }
  ctx.effect(() => {
    if (typeof window === "undefined") return () => {
    };
    const onStorage = (event) => {
      if (event.key !== HIDE_READONLY_KEY) return;
      hideReadOnlyPreference = event.newValue === "1";
      for (const listener of [...hideReadOnlyListeners]) listener();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, "capability-manager: hide readonly preference sync");
  ctx.effect(() => setupSlashFilter(ctx), "capability-manager: slash menu filter");
  ctx.effect(() => {
    const remote = ctx.get("remote");
    if (typeof remote?.$on !== "function") return () => {
    };
    try {
      const off = remote.$on("plugin-manager/changed", () => bumpPolicyEpoch());
      return typeof off === "function" ? off : () => {
      };
    } catch {
      return () => {
      };
    }
  }, "capability-manager: remote invalidation");
}
return module.exports; } });

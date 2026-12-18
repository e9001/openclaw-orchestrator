// Orchestrator front end: renders /api/summary. No framework; everything is escaped text.
"use strict";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const ago = (t) => {
  const ms = typeof t === "number" ? t : Date.parse(t);
  if (!ms) return "";
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
};
const ext = (url, inner, cls) => `<a class="${cls}" href="${esc(url)}" target="_blank" rel="noopener">${inner}</a>`;
// Change-only rendering: a section's DOM is rebuilt only when its markup changed, so scroll position, focus and tap
// feedback survive stream updates that change nothing on screen.
function setHTML(el, html) { if (!el || el.__h === html) return false; el.innerHTML = html; el.__h = html; return true; }

// The Control UI host comes from the server (/api/summary .config.uiBase, set by ORCH_UI_BASE).
let UI_BASE = "";
const sessionUrlOf = (key) => { const m = /^agent:([^:]+):(?:[a-z]+[:-])?([0-9a-f-]{36})$/i.exec(String(key || "")); return m ? `${UI_BASE}/dashboard/${m[1]}/${m[2].replace(/-/g, "")}` : `${UI_BASE}/`; };
const wide = () => matchMedia("(min-width:1024px)").matches;
// No message box here: Reply opens the session in the Control UI. New tab on desktop, same tab on a phone.
const replyBtn = (key, cls = "lnk", label = "Reply") => key ? `<a class="${cls} reply" href="${esc(sessionUrlOf(key))}"${wide() ? ` target="_blank" rel="noopener"` : ""}>${label}</a>` : "";
const sessBtn = (key, label, cls = "lnk") => key ? `<a class="${cls}" href="${esc(sessionUrlOf(key))}" target="_blank" rel="noopener">${esc(label)}</a>` : "";

const LIMIT = 6;
const SAVED = "orch.summary.v1";
const open = new Set();
let last = null;
// Per-item UI state survives re-renders: id -> {armed, busy, msg, bad, done, ...}.
const dstate = new Map(); // decisions
const astate = new Map(); // approvals
const inb = { view: "pending" }; // pending | log
const st = (m, id) => { if (!m.has(id)) m.set(id, {}); return m.get(id); };
const rerender = () => last && render(last);
const norm = (s) => String(s ?? "").trim().toLowerCase();
const recommendedOf = (x) => {
  const r = norm(x.recommendation);
  if (!r) return null;
  return (x.options || []).find((o) => norm(o) === r) || (x.options || []).find((o) => norm(o) && r.startsWith(norm(o))) || null;
};
async function post(path, body, keepalive = false) {
  const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store", keepalive });
  let j = {};
  try { j = await r.json(); } catch {}
  return { ok: r.ok && j.ok !== false, status: r.status, ...j };
}
const disarmLater = (m, id, key) => setTimeout(() => { const s = m.get(id); if (s && s.armed === key && !s.busy) { s.armed = null; rerender(); } }, 5000);
let flashTimer = null;
function flash(text) {
  const el = $("flash");
  if (!el) return;
  el.textContent = text; el.classList.remove("hide");
  clearTimeout(flashTimer); flashTimer = setTimeout(() => el.classList.add("hide"), 4000);
}

// ---- Approvals: first in every list, because an agent is paused until someone answers. ----
const left = (ms) => {
  if (!ms) return "";
  const m = Math.round((ms - Date.now()) / 60000);
  return m <= 0 ? "expiring" : m < 90 ? `${m}m left` : `${Math.round(m / 60)}h left`;
};
function approvalCard(a) {
  const s = st(astate, a.id);
  const can = (x) => !a.allowed || a.allowed.includes(x);
  const msg = s.msg ? `<div class="note${s.bad ? " bad" : ""}">${esc(s.msg)}</div>` : "";
  const btn = (dec, label) => can(dec) ? `<button class="btn${dec === "allow-once" ? " pri" : " deny"}${s.armed === dec ? " arm" : ""}" type="button" data-allow="${esc(a.id)}" data-decision="${dec}"${s.busy ? " disabled" : ""}>${s.armed === dec ? "Tap to confirm" : label}</button>` : "";
  const acts = last?.approveInPage ? `<div class="acts">${btn("allow-once", "Allow once")}${btn("deny", "Deny")}</div>` : `<div class="acts">${ext(a.approveUrl || `${UI_BASE}/`, "Decide in Control UI", "btn pri")}</div>`;
  const facts = [
    a.cwd ? `<div><span class="k">In</span>${esc(a.cwd)}</div>` : "",
    a.host ? `<div><span class="k">On</span>${esc(a.host)}</div>` : "",
    a.session ? `<div><span class="k">From</span>${esc(a.session)}</div>` : "",
  ].join("");
  return `<article class="item ap" id="ap-${esc(a.id)}">
    <div class="meta"><span class="chip a">Approval</span><span class="age" title="If nobody answers in time, the approval is denied and the command does not run.">${esc(left(a.expiresAt) || ago(a.createdAt))}</span>${a.sessionKey ? sessBtn(a.sessionKey, "Session") : ""}</div>
    ${a.description ? `<div class="q">${esc(a.description)}</div>` : ""}
    <div class="cmd"><code>${esc(a.command || a.short)}</code></div>
    ${facts ? `<div class="facts">${facts}</div>` : ""}${msg}${acts}</article>`;
}
async function onAllow(id, decision) {
  const s = st(astate, id);
  if (s.busy) return;
  if (s.armed !== decision) { s.armed = decision; s.msg = ""; rerender(); disarmLater(astate, id, decision); return; }
  s.busy = true; s.msg = "Sending…"; s.bad = false; rerender();
  try {
    const r = await post("/api/approval/resolve", { id, decision });
    if (r.ok) { s.done = true; flash(decision === "deny" ? "Denied." : "Allowed once. The agent continues."); load(true); }
    else { s.msg = r.error || `Error ${r.status}`; s.bad = true; if (r.status === 409) load(true); }
  } catch (e) { s.msg = `Couldn't send: ${e.message}`; s.bad = true; }
  s.busy = false; s.armed = null; rerender();
}

// ---- Decisions (only when the decisions plugin answers) ----
function decisionCard(x) {
  const s = st(dstate, x.id);
  const rec = recommendedOf(x);
  const msg = s.msg ? `<div class="note${s.bad ? " bad" : ""}">${esc(s.msg)}</div>` : "";
  const opts = (x.options || []).map((o, i) => {
    const armed = s.armed === i;
    return `<button class="opt${o === rec ? " rec" : ""}${armed ? " arm" : ""}" type="button" data-dec="${esc(x.id)}" data-opt="${i}"${s.busy ? " disabled" : ""}><span>${esc(o)}</span>${o === rec ? `<span class="badge">${armed ? "Tap to confirm" : "Recommended"}</span>` : armed ? `<span class="badge">Tap to confirm</span>` : ""}</button>`;
  }).join("");
  const other = s.other ? `<div class="other"><textarea rows="2" maxlength="400" placeholder="Your answer" data-other="${esc(x.id)}">${esc(s.otherText || "")}</textarea><button class="btn${s.armed === "other" ? " pri" : ""}" type="button" data-send-other="${esc(x.id)}">${s.armed === "other" ? "Tap to confirm" : "Send"}</button></div>`
    : `<button class="lnk oth" type="button" data-open-other="${esc(x.id)}">Other answer</button>`;
  return `<article class="item dec" id="dc-${esc(x.id)}">
    <div class="meta"><span class="chip d">Decision</span><span class="age">${esc(ago(x.createdAt))}</span>${x.sessionKey ? sessBtn(x.sessionKey, "Session") + replyBtn(x.sessionKey) : ""}</div>
    <div class="q">${esc(x.question)}</div>${x.reason ? `<div class="why">${esc(x.reason)}</div>` : ""}
    <div class="opts">${opts}</div>${other}${msg}</article>`;
}
async function sendAnswer(id, answer, s) {
  s.busy = true; s.msg = "Sending…"; s.bad = false; rerender();
  try {
    const r = await post("/api/decision/answer", { id, answer });
    if (r.ok) { s.done = true; flash("Answered."); load(true); }
    else { s.msg = r.error || `Error ${r.status}`; s.bad = true; if (r.status === 409) load(true); }
  } catch (e) { s.msg = `Couldn't send: ${e.message}`; s.bad = true; }
  s.busy = false; s.armed = null; rerender();
}
function onDecision(id, i) {
  const s = st(dstate, id);
  if (s.busy) return;
  const x = (last?.data?.decisions || []).find((d) => d.id === id);
  const answer = x?.options?.[i];
  if (answer == null) return;
  if (s.armed !== i) { s.armed = i; s.msg = ""; rerender(); disarmLater(dstate, id, i); return; }
  sendAnswer(id, answer, s);
}
function onOther(id) {
  const s = st(dstate, id);
  const text = String(s.otherText || "").replace(/\s+/g, " ").trim();
  if (s.busy || !text) return;
  if (s.armed !== "other") { s.armed = "other"; rerender(); disarmLater(dstate, id, "other"); return; }
  sendAnswer(id, text, s);
}

// ---- Needs me / Inbox ----
const needsN = (d) => (d.approvals || []).length + (d.decisions || []).length + (d.handoffs || []).length;
function askItems(d) {
  return [
    ...(d.approvals || []).map((x) => ({ k: "a", chip: "Approval", cls: "a", id: x.id, text: x.description || x.short, at: x.createdAt })),
    ...(d.handoffs || []).map((x) => ({ k: "h", chip: "Hand-off", cls: "h", id: x.id, text: x.title, at: x.createdAt })),
    ...(d.decisions || []).map((x) => ({ k: "d", chip: "Decision", cls: "d", id: x.id, text: x.question, at: x.createdAt })),
  ];
}
function homeAsks(d) {
  const items = askItems(d);
  if (!items.length) return `<div class="empty">Nothing is waiting on you.</div>`;
  return `<div class="list ask">${items.slice(0, 8).map((i) => `<button class="row" type="button" data-ask="${i.k}:${esc(i.id)}"><span class="chip ${i.cls}">${i.chip}</span><span class="grow"><div class="t">${esc(i.text)}</div></span></button>`).join("")}</div>${items.length > 8 ? `<button class="more" type="button" data-tab="inbox">${items.length - 8} more in Inbox ›</button>` : ""}`;
}
let apLog = { items: [], nextCursor: null, loaded: false, busy: false, err: "" };
async function loadApLog(more) {
  if (apLog.busy) return;
  apLog.busy = true;
  try {
    const r = await fetch(`/api/approvals${more && apLog.nextCursor ? `?cursor=${encodeURIComponent(apLog.nextCursor)}` : ""}`, { cache: "no-store" });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || `error ${r.status}`);
    apLog = { items: more ? [...apLog.items, ...(j.items || [])] : j.items || [], nextCursor: j.nextCursor || null, loaded: true, busy: false, err: "" };
  } catch (e) { apLog.err = e.message; apLog.busy = false; apLog.loaded = true; }
  if (inboxOn() && inb.view === "log") renderInbox();
}
function renderInbox() {
  const d = last?.data || {};
  const n = needsN(d);
  const seg = `<div class="seg"><div class="tabs"><button class="tab${inb.view === "pending" ? " on" : ""}" type="button" data-iv="pending">Waiting <span class="cn">${n}</span></button><button class="tab${inb.view === "log" ? " on" : ""}" type="button" data-iv="log">Approval log</button></div></div>`;
  let body;
  if (inb.view === "log") {
    const rows = apLog.items.map((x) => `<div class="row nolink"><span class="dot ${x.outcome === "allowed" ? "g" : x.outcome === "denied" ? "r" : "y"}"></span><span class="grow"><div class="t mono">${esc(x.short)}</div><div class="sub">${esc(x.outcome)} · ${esc(ago(x.at))}</div></span></div>`);
    body = !apLog.loaded ? `<div class="skel sm"></div>` : apLog.err ? `<div class="err">${esc(apLog.err)}</div>` : rows.length ? `<div class="list">${rows.join("")}</div>${apLog.nextCursor ? `<button class="more" type="button" data-apmore="1">Show more</button>` : ""}` : `<div class="empty">No approvals recorded yet.</div>`;
  } else {
    const cards = [...(d.approvals || []).map(approvalCard), ...(d.handoffs || []).map(handoffCard), ...(d.decisions || []).map(decisionCard)];
    body = cards.length ? cards.join("") : `<div class="empty">Nothing is waiting on you.</div>`;
  }
  setHTML($("inbox"), seg + body);
}
function openCard(kind, id, prefix) {
  inb.view = "pending";
  setTab("inbox");
  const go = () => {
    const el = document.getElementById(`${prefix}-${id}`);
    if (el) { el.scrollIntoView({ block: "center" }); el.classList.add("hl"); setTimeout(() => el.classList.remove("hl"), 2000); }
    else if (last && !document.body.classList.contains("stale")) flash(`${id} was already answered.`);
  };
  if (last) go();
  load(true).then(() => requestAnimationFrame(go));
}
const openApproval = (id) => openCard("a", id, "ap");
const openDecision = (id) => openCard("d", id, "dc");

// ---- Work: sessions and snoozed ----
const block = (key, rows, emptyText) => {
  if (!rows.length) return `<div class="empty">${esc(emptyText)}</div>`;
  const shown = open.has(key) ? rows : rows.slice(0, LIMIT);
  const more = rows.length > shown.length ? `<button class="more" data-more="${key}" type="button">Show all ${rows.length}</button>` : "";
  return `<div class="list">${shown.join("")}</div>${more}`;
};
const rowInner = (dot, title, sub) => `<span class="dot ${dot}"></span><span class="grow"><div class="t">${esc(title)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ""}</span>`;
const linkRow = (url, dot, title, sub) => `<a class="row" href="${esc(url)}" target="_blank" rel="noopener">${rowInner(dot, title, sub)}</a>`;
const untilText = (t) => { const m = Math.round((t - Date.now()) / 60000); return m < 1 ? "any moment" : m < 90 ? `in ${m} min` : m < 48 * 60 ? `in ${Math.round(m / 60)} h` : new Date(t).toLocaleDateString([], { weekday: "short", hour: "numeric" }); };
function snoozedHTML(z) {
  const list = z?.list || [], back = z?.back || [];
  if (!list.length && !back.length) return `<div class="empty">Nothing snoozed.</div>`;
  const rows = list.map((x) => `<div class="srow">${linkRow(x.url, "y", x.label, `back ${untilText(x.until)}`)}<button class="watch" type="button" data-zwake="${esc(x.key)}">Wake</button></div>`);
  const backRows = back.map((x) => linkRow(x.url, "g", x.label, "back from snooze"));
  return `<div class="list">${rows.concat(backRows).join("")}</div>`;
}
async function onWake(key) {
  try {
    const r = await post("/api/session/wake", { key });
    flash(r.ok ? r.message || "Woken." : r.error || `Error ${r.status}`);
  } catch (e) { flash(`Couldn't wake: ${e.message}`); }
  load(true);
}

function render(s) {
  last = s;
  if (s.config?.uiBase) UI_BASE = s.config.uiBase;
  const d = s.data || {};
  // Items answered here stay hidden until the next snapshot drops them.
  for (const [id, x] of dstate) if (x.done && !(d.decisions || []).some((y) => y.id === id)) dstate.delete(id);
  for (const [id] of astate) if (!(d.approvals || []).some((y) => y.id === id)) astate.delete(id);
  for (const [id, x] of hstate) if (x.done && !(d.handoffs || []).some((y) => y.id === id)) hstate.delete(id);
  d.decisions = (d.decisions || []).filter((x) => !dstate.get(x.id)?.done);
  d.handoffs = (d.handoffs || []).filter((x) => !hstate.get(x.id)?.done);
  d.approvals = (d.approvals || []).filter((x) => !astate.get(x.id)?.done);
  const running = (d.sessions || []).filter((x) => x.running).length;
  const needs = needsN(d);
  const todayN = newsTodayCount(d.news);
  const counts = [["inbox", "Needs me", needs, true], ["work", "Running", running, false], ["news", "Done today", todayN, false]];
  for (const [k, v] of Object.entries({ needs, sessions: (d.sessions || []).length, done: todayN })) { const el = document.querySelector(`[data-sec="${k}"] .n`); if (el) el.textContent = v || ""; }
  setHTML($("counts"), counts.map(([k, label, v, hot]) => `<button class="cnt${hot && v ? " hot" : ""}" data-tab="${k}" type="button"><b>${v}</b>${label}</button>`).join(""));

  // Don't rebuild cards while a text box has focus (an update would drop the caret and keyboard).
  const typing = document.activeElement?.matches?.("textarea");
  if (homeOn()) setHTML($("needs"), homeAsks(d));
  if (!typing && inboxOn()) renderInbox();
  const badge = (el, v, urgent) => { el.textContent = v || ""; el.classList.toggle("hide", !v); el.classList.toggle("urgent", !!urgent); };
  badge($("inN"), needs, (d.approvals || []).length);
  if (newsOn()) setHTML($("news"), newsFeed(d.news)); else setHTML($("news"), "");
  badge($("newsN"), newsUnread(d.news));
  setHTML($("doneToday"), newsToday(d.news));
  setHTML($("sessions"), block("sessions", (d.sessions || []).map((x) => linkRow(x.url, x.running ? "g pulse" : "", x.label, [x.running ? "running" : "", x.headline, ago(x.at)].filter(Boolean).join(" · "))), "No sessions in the last 24 h."));
  badge($("liveN"), running);
  setHTML($("snoozed"), snoozedHTML(d.snoozed));
  const z = document.querySelector('[data-sec="snoozed"] .n'); if (z) z.textContent = (d.snoozed?.list || []).length || "";

  const errs = Object.entries(s.errors || {});
  setHTML($("errs"), errs.map(([k, m]) => `<div class="err">${esc(k)}: couldn't load (${esc(m)})</div>`).join(""));
  updLabel();
  // Home Screen icon badge = items waiting on you (where supported).
  try { if (navigator.setAppBadge) (needs ? navigator.setAppBadge(needs) : navigator.clearAppBadge()).catch(() => {}); } catch {}
  syncAlerts(s);
}
// With the page visible and fresh data in hand, alerts on this device for anything no longer waiting are closed (the
// service worker keeps the d-/a-/h- alerts listed in keep). Skipped when a source failed, so nothing is dropped on a partial list.
function syncAlerts(s) {
  const d = s?.data || {};
  if (document.hidden || document.body.classList.contains("stale") || s?.errors?.decisions || s?.errors?.approvals || s?.errors?.handoffs) return;
  if (!Array.isArray(d.approvals)) return;
  const keep = [...(d.decisions || []).map((x) => `d-${x.id}`), ...d.approvals.map((x) => `a-${x.id}`), ...(d.handoffs || []).map((x) => `h-${x.id}`)];
  const sig = keep.join(",");
  if (sig === syncAlerts.sig) return;
  syncAlerts.sig = sig;
  navigator.serviceWorker?.ready.then((r) => r.active?.postMessage({ type: "sync", keep, badge: needsN(d) })).catch(() => {});
}
// Which push subscription this device owns (hash of its endpoint), sent with the live stream so the server skips the
// cleanup push for a device whose page is open.
let pushEp = "";
async function pushEpId() {
  try {
    const r = await navigator.serviceWorker?.getRegistration();
    const sub = await r?.pushManager?.getSubscription();
    if (!sub || !crypto.subtle) return "";
    const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sub.endpoint)));
    return [...h].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 32);
  } catch { return ""; }
}

// ---- Tabs ----
const newsOn = () => document.body.classList.contains("news");
const inboxOn = () => document.body.classList.contains("inbox");
const homeOn = () => !["inbox", "work", "news"].some((c) => document.body.classList.contains(c));
const TAB_TITLE = { "": "Home", inbox: "Inbox", work: "Work", news: "News" };
const TAB_ALIAS = { overview: "", home: "", needs: "", decisions: "inbox", approvals: "inbox", live: "work" };
const tabOf = (t) => { t = String(t ?? ""); return t in TAB_ALIAS ? TAB_ALIAS[t] : Object.hasOwn(TAB_TITLE, t) ? t : ""; };
function setTab(tab) {
  tab = tabOf(tab);
  if (newsOn() && tab !== "news") newsMarkRead(last?.data?.news); // leaving News marks what was shown as read
  for (const t of ["inbox", "work", "news"]) document.body.classList.toggle(t, tab === t);
  document.querySelectorAll("nav.tabbar [data-tab]").forEach((b) => { const on = (b.dataset.tab || "") === tab; b.classList.toggle("on", on); b.setAttribute("aria-selected", on ? "true" : "false"); });
  $("ttl").textContent = TAB_TITLE[tab];
  measure();
  $("scr").scrollTo(0, 0);
  if (tab !== "") setHTML($("needs"), "");
  if (tab !== "inbox") setHTML($("inbox"), "");
  if (tab === "inbox") { renderInbox(); if (inb.view === "log") loadApLog(); }
  else rerender();
  setHash();
}
function setHash() {
  const t = ["inbox", "work", "news"].find((c) => document.body.classList.contains(c)) || "";
  history.replaceState(null, "", t ? `#${t}` : location.pathname);
}
// iOS Home Screen app: innerHeight can be a status bar short of the screen until the first navigation, which floats
// anything pinned to the bottom. html.vfix makes the CSS size the shell by 100lvh instead.
function fixGap() {
  const standalone = navigator.standalone || matchMedia("(display-mode: standalone)").matches;
  if (!standalone) return 0;
  const portrait = matchMedia("(orientation: portrait)").matches;
  const full = portrait ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height);
  const gap = full - window.innerHeight;
  return gap > 0 && gap < 120 ? gap : 0;
}
function measure() {
  const p = document.createElement("div");
  p.style.cssText = "position:fixed;left:0;top:0;width:1px;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top)";
  document.documentElement.appendChild(p);
  const sat = parseFloat(getComputedStyle(p).paddingTop) || 0;
  p.remove();
  document.documentElement.classList.toggle("vfix", sat > 0 && fixGap() > 8);
  const h = document.querySelector("header"), n = document.querySelector("nav.tabbar");
  if (h) document.documentElement.style.setProperty("--hdr", `${Math.ceil(h.getBoundingClientRect().height)}px`);
  if (n) document.documentElement.style.setProperty("--navh", `${Math.ceil(n.getBoundingClientRect().height)}px`);
}

// ---- Loading and the live stream ----
function got(j) {
  document.body.classList.remove("stale");
  render(j);
  try { localStorage.setItem(SAVED, JSON.stringify(j)); } catch {}
}
function updLabel() {
  const t = last?.at ? new Date(last.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "Loading…";
  const on = streamLive() && !document.body.classList.contains("stale");
  $("upd").classList.toggle("onair", on);
  $("updt").textContent = on ? "Live" : t;
  $("upd").title = `Updated ${t}`;
}
let busy = false;
async function load(fresh) {
  if (busy) return;
  busy = true;
  $("upd").classList.add("spin");
  try {
    const r = await fetch(`/api/summary${fresh ? "?fresh=1" : ""}`, { cache: "no-store" });
    if (!r.ok) throw new Error(r.status === 403 ? "not allowed for this login" : `error ${r.status}`);
    got(await r.json());
  } catch (e) {
    const savedAt = last?.at ? new Date(last.at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }) : "";
    setHTML($("errs"), `<div class="err">${navigator.onLine === false ? "You're offline" : `Couldn't load: ${esc(e.message)}`}${savedAt ? ` · showing data from ${savedAt}` : ""}</div>`);
    $("updt").textContent = "Offline · retry";
  } finally { busy = false; $("upd").classList.remove("spin"); }
}
// Server-Sent Events: the server sends a summary only when something changed. Closed while the page is hidden,
// reopened when it is visible again; a 30 s poll covers a stream that can't stay open.
let es = null, heard = 0;
const streamLive = () => es?.readyState === 1 && Date.now() - heard < 60_000;
function stream() {
  if (es || document.hidden || !window.EventSource) return;
  es = new EventSource(`/api/stream${pushEp ? `?ep=${pushEp}` : ""}`);
  heard = Date.now();
  es.addEventListener("summary", (e) => { heard = Date.now(); try { got(JSON.parse(e.data)); } catch {} });
  es.addEventListener("hb", () => { heard = Date.now(); });
  es.onopen = updLabel;
  es.onerror = () => {
    updLabel();
    if (es?.readyState === 2) { es = null; setTimeout(stream, 5000); }
  };
}
function unstream() { if (es) { es.close(); es = null; updLabel(); } }

document.addEventListener("click", (e) => {
  const nt = e.target.closest("[data-nday],[data-nmore]");
  if (nt && onNewsClick(nt)) return rerender();
  const zw = e.target.closest("[data-zwake]");
  if (zw) return onWake(zw.dataset.zwake);
  const t = e.target.closest("[data-more],[data-ask],[data-iv],[data-dec],[data-allow],[data-tab],[data-apmore],[data-open-other],[data-send-other],#upd");
  if (!t) return;
  const d = t.dataset;
  if (t.id === "upd") { if (inboxOn() && inb.view === "log") loadApLog(); return load(true); }
  if (d.ask) { const i = d.ask.indexOf(":"); const id = d.ask.slice(i + 1), k = d.ask.slice(0, i); return k === "a" ? openApproval(id) : k === "h" ? openHandoff(id) : openDecision(id); }
  if (d.iv) { inb.view = d.iv; renderInbox(); if (d.iv === "log") loadApLog(); return; }
  if (d.apmore) return loadApLog(true);
  if (d.openOther) { st(dstate, d.openOther).other = true; rerender(); document.querySelector(`textarea[data-other="${CSS.escape(d.openOther)}"]`)?.focus(); return; }
  if (d.sendOther) return onOther(d.sendOther);
  if (d.tab != null) return setTab(d.tab);
  if (d.dec) return onDecision(d.dec, Number(d.opt));
  if (d.allow) return onAllow(d.allow, d.decision);
  if (d.more) { open.add(d.more); return rerender(); }
});
document.addEventListener("input", (e) => {
  const id = e.target?.dataset?.other;
  if (!id) return;
  const s = st(dstate, id); s.otherText = e.target.value;
  if (s.armed) { s.armed = null; const b = e.target.parentElement.querySelector("[data-send-other]"); if (b) { b.textContent = "Send"; b.classList.remove("pri"); } }
});
document.addEventListener("visibilitychange", () => { if (document.hidden && newsOn()) newsMarkRead(last?.data?.news); if (document.hidden) unstream(); else { syncAlerts.sig = null; load(false); stream(); } });
window.addEventListener("online", () => { load(true); stream(); });

// Home Screen app: offline shell + badge live in the service worker; a tapped alert asks the open page to go to its URL.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {});
  navigator.serviceWorker.addEventListener("message", (e) => {
    if (e.data?.type !== "open") return;
    const u = String(e.data.url || "");
    const h = u.includes("#") ? u.slice(u.indexOf("#")) : "";
    if (route(h)) return load(true);
    setTab("");
    load(true);
    $("needs").scrollIntoView({ block: "start" });
  });
}

// Pull to refresh: the Home Screen app has no browser pull-to-refresh. The page scrolls inside #scr, so "at the top" is its position.
{
  const el = $("ptr");
  const MAX = 90, GO = 64;
  let y0 = null, dy = 0;
  const paint = (d, run) => {
    const p = Math.min(d, MAX);
    el.style.opacity = run ? 1 : Math.min(1, p / GO);
    el.style.transform = `translateY(${run ? 12 : p - 40}px) rotate(${p * 4}deg)`;
    el.classList.toggle("go", p >= GO || !!run);
    el.classList.toggle("run", !!run);
  };
  const top = () => $("scr").scrollTop;
  addEventListener("touchstart", (e) => { y0 = top() <= 0 && e.touches.length === 1 ? e.touches[0].clientY : null; dy = 0; }, { passive: true });
  addEventListener("touchmove", (e) => {
    if (y0 == null) return;
    dy = (e.touches[0].clientY - y0) * 0.55;
    if (dy <= 0 || top() > 0) { dy = 0; return paint(0); }
    el.style.transition = "none";
    paint(dy);
  }, { passive: true });
  addEventListener("touchend", async () => {
    if (y0 == null) return;
    y0 = null;
    el.style.transition = "transform .2s, opacity .2s";
    if (dy < GO) return paint(0);
    paint(dy, true);
    if (inboxOn() && inb.view === "log") loadApLog();
    await load(true);
    paint(0);
  });
}
// Fallback only: poll every 30 s while visible if the stream isn't open or has been silent for a minute (heartbeat is 25 s).
setInterval(() => { if (!document.hidden && !streamLive()) load(false); updLabel(); }, 30000);
window.addEventListener("resize", measure);
window.addEventListener("orientationchange", () => setTimeout(measure, 300));
window.addEventListener("pageshow", measure);
visualViewport?.addEventListener("resize", measure);
measure();
for (const ms of [100, 500, 1200]) setTimeout(measure, ms);

// Links and alerts: #a/<id>, #d/<id>, #h/<id> open the Inbox at that card; #inbox, #work, #news, #home open that tab.
function route(hash) {
  const a = /^#([adh])\/(.+)$/.exec(hash);
  if (a) { const id = decodeURIComponent(a[2]); (a[1] === "a" ? openApproval : a[1] === "d" ? openDecision : openHandoff)(id); return true; }
  const t = hash.slice(1);
  if (t && (t in TAB_ALIAS || Object.hasOwn(TAB_TITLE, t))) { setTab(t); return true; }
  return false;
}
route(location.hash);
addEventListener("hashchange", () => route(location.hash));
// Fast start: show the last saved summary at once (answers stay disabled until fresh data arrives), then fetch.
{
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(SAVED) || "null"); } catch {}
  if (saved?.data) { document.body.classList.add("stale"); render(saved); }
}
if (location.hash === "#needs") history.replaceState(null, "", location.pathname);
load(false);
// The stream waits for the push id (a few ms) so the server knows this device's page is open; never longer than 1 s.
Promise.race([pushEpId(), new Promise((r) => setTimeout(() => r(""), 1000))]).then((ep) => { pushEp = ep; stream(); });

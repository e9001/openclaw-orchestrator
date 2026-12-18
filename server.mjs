// Orchestrator: a small phone-friendly page for an OpenClaw Gateway: approvals, hand-offs, decisions, sessions,
// snoozed sessions and a News feed. Listens on loopback only; Tailscale Serve publishes it to your Tailscale network.
// Access: only logins in ORCH_ALLOWED (the Tailscale-User-Login header set by Tailscale Serve).
// Writes (POST) also need Origin = a configured page origin and a JSON body (a form post or another site can't send both).
import { createServer } from "node:http";
import { readFile, appendFile, readdir } from "node:fs/promises";
import { readFileSync, writeFileSync, mkdirSync, renameSync, chmodSync } from "node:fs";
import * as webpush from "web-push";
import { execFile } from "node:child_process";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, gzipSync, constants as zc } from "node:zlib";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { approvalLine, readableCommand } from "./lib/approval-line.js";
import { sessionItems, decisionItems, buildDays, digestInput, digestPrompt, parseDigest, DIGEST_VERSION } from "./lib/news.js";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const ROOT = join(HERE, "public");
const list = (v) => String(v || "").split(",").map((s) => s.trim()).filter(Boolean);
const ALLOWED = list(process.env.ORCH_ALLOWED).map((s) => s.toLowerCase());
const ORIGINS = list(process.env.ORCH_ORIGINS);
const UI = String(process.env.ORCH_UI_BASE || "").replace(/\/+$/, "");
const missing = [!ALLOWED.length && "ORCH_ALLOWED (comma-separated Tailscale logins that may use the page)", !ORIGINS.length && "ORCH_ORIGINS (comma-separated page origins, e.g. https://orch.example.com:8444)",
  !UI && "ORCH_UI_BASE (address of the OpenClaw Control UI, for session links)"].filter(Boolean);
if (missing.length) { console.error(`orchestrator: missing required settings:\n  ${missing.join("\n  ")}`); process.exit(2); }

const PORT = Number(process.env.ORCH_PORT || 18792);
const HOST = "127.0.0.1";
const LOG = process.env.ORCH_ACCESS_LOG || join(HERE, "access.log");
const STATE_DIR = process.env.ORCH_STATE_DIR || join(homedir(), ".orchestrator");
// The OpenClaw install directory (a package root with dist/). Point it at the install the Gateway runs from.
const OPENCLAW_DIR = process.env.ORCH_OPENCLAW_DIR || join(homedir(), ".local/lib/node_modules/openclaw");
const OPENCLAW_ENTRY = join(OPENCLAW_DIR, "dist/index.js");
// The OpenClaw CLI always runs on Node, also when this server runs on Bun.
const NODE = process.env.ORCH_NODE || (process.versions.bun ? "node" : process.execPath);
// Shared secret for the decisions plugin, only if it wants one (a 0600 file). Absent: answers are sent without it.
const DECISIONS_TOKEN_FILE = process.env.ORCH_DECISIONS_TOKEN_FILE || "";
// In-page Allow once / Deny is off unless ORCH_APPROVALS_IN_PAGE=1 (it lets this page resolve approvals with the
// Gateway's local operator identity). Off: the card links to OpenClaw's own /approve/<id> page.
const APPROVE_IN_PAGE = process.env.ORCH_APPROVALS_IN_PAGE === "1";
const PUSH_EVERY_MS = Number(process.env.ORCH_PUSH_EVERY_MS || 20_000);
const PUSH_SUBJECT = process.env.ORCH_PUSH_SUBJECT || ORIGINS[0];
// Theme: the page wears an OpenClaw Control UI theme, served read-only from the install under /oc/themes and /oc/fonts.
const OC_UI = process.env.ORCH_OC_UI_DIR || join(OPENCLAW_DIR, "dist/control-ui");
const THEME = /^[a-z0-9-]{1,40}$/.test(process.env.ORCH_THEME || "") ? process.env.ORCH_THEME : "manuscript";
const SAFE_NAME = /^[a-z0-9][a-z0-9-]{0,60}\.(css|woff2)$/;
const APPROVAL_ID = /^[\w-]{6,80}$/;
const SESSION_KEY = /^agent:[\w.-]+:[\w:.-]{1,240}$/;
const ITEM_ID = /^[A-Za-z]{1,6}-\d{1,7}$/;
const TTL_MS = 5_000;
const BACK_MS = 3 * 24 * 3600_000;

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".webmanifest": "application/manifest+json", ".svg": "image/svg+xml", ".png": "image/png", ".woff2": "font/woff2",
};

// ---- State files (0600, outside public/) ----
// Function declarations (hoisted): they are used by module-level reads below.
function stateFile(n) { return join(STATE_DIR, n); }
function readState(name, fallback) { try { return JSON.parse(readFileSync(stateFile(name), "utf8")); } catch { return fallback; } }
function writeState(name, value) {
  mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = stateFile(`${name}.tmp`);
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, stateFile(name));
}

const run = (bin, args, timeout = 25_000) => new Promise((resolve, reject) => {
  execFile(bin, args, { timeout, maxBuffer: 16 << 20, env: process.env }, (err, stdout, stderr) => {
    if (err) return reject(new Error(String(stderr || err.message).trim().split("\n").pop().slice(0, 200)));
    try { resolve(JSON.parse(stdout)); } catch { reject(new Error("unreadable reply")); }
  });
});

// ---- Gateway access ----
// Calls run in this process through the function `openclaw gateway call` uses (same local identity and auth as the CLI):
// tens of milliseconds instead of seconds for a fresh CLI process. NOTE: this imports a file from OpenClaw's dist/, which
// is not a public API and can change between releases. If the import fails, the CLI is used instead.
const GW_RUNTIME = process.env.ORCH_GW_RUNTIME || join(OPENCLAW_DIR, "dist/plugin-sdk/gateway-runtime.js");
const CFG_RUNTIME = join(OPENCLAW_DIR, "dist/plugin-sdk/runtime-config-snapshot.js");
let gwRt = null;
const gwLoad = () => (gwRt ||= import(GW_RUNTIME).catch((e) => { gwRt = null; throw e; }));
const gwCli = (method, params) => run(NODE, ["--max-old-space-size=512", OPENCLAW_ENTRY, "gateway", "call", method, "--params", JSON.stringify(params), "--json", "--timeout", "20000"]);
// An OpenClaw update replaces dist/ with new hashed chunk names; the runtime cached in this process then fails to load
// chunks that no longer exist. On that error exit, so the service manager (launchd, systemd) starts a fresh process.
// Not within the first minute, so a half-finished install can't cause a restart loop.
const STALE_RE = /Cannot find module|ERR_MODULE_NOT_FOUND/;
let exiting = false;
function exitIfStale(e) {
  const msg = String(e?.message || e);
  if (exiting || !STALE_RE.test(msg) || process.uptime() < 60) return;
  exiting = true;
  console.error(`${new Date().toISOString()} OpenClaw files changed under this process (${msg.slice(0, 160)}); exiting so the service manager restarts it`);
  process.exit(1);
}
const gw = async (method, params = {}) => {
  let rt;
  try { rt = await gwLoad(); } catch (e) { console.error(`gateway runtime import failed, using CLI: ${e.message}`); return gwCli(method, params); }
  try { return await rt.callGatewayFromCli(method, { json: true, timeout: "20000" }, params); }
  catch (e) { exitIfStale(e); throw new Error(String(e?.message || e).split("\n")[0].slice(0, 200)); }
};
// Pending approvals: the Gateway lists them only to the approvals runtime client, so list and resolve through OpenClaw's
// operator approvals client (scope operator.approvals). One long-lived connection; its approval events trigger a refresh.
async function loadGatewayConfig() {
  const c = await import(CFG_RUNTIME);
  try { await c.captureRuntimeConfigAsyncReader()(); const v = c.readRuntimeConfig(); if (v) return v; } catch { /* older SDK */ }
  return c.getRuntimeConfig();
}
let apClient = null;
const approvalsClient = () => (apClient ||= (async () => {
  const rt = await gwLoad();
  const config = await loadGatewayConfig();
  let ok, bad, client = null;
  const hello = new Promise((r, j) => { ok = r; bad = j; });
  hello.catch(() => {});
  const drop = () => { apClient = null; try { client?.stop(); } catch { /* already stopped */ } };
  client = await rt.createOperatorApprovalsGatewayClient({
    config, clientDisplayName: "Orchestrator",
    onHelloOk: () => ok(), onConnectError: (e) => bad(e),
    onEvent: (ev) => { if (/approval\.(requested|resolved)$/.test(String(ev?.event || ev?.type || ""))) refreshSoon(); },
    onClose: (code, why) => { bad(new Error(`approvals client closed (${code}) ${why}`)); drop(); },
  });
  const st = await rt.startGatewayClientWhenEventLoopReady(client, { clientOptions: {} });
  if (!st.ready) { drop(); throw new Error("approvals client not ready"); }
  await Promise.race([hello, new Promise((_, j) => setTimeout(() => j(new Error("approvals client hello timeout")), 15_000))]).catch((e) => { drop(); throw e; });
  return client;
})().catch((e) => { apClient = null; throw e; }));
const gwAp = async (method, params = {}) => {
  const c = await approvalsClient();
  try { return await c.request(method, params); }
  catch (e) { exitIfStale(e); throw new Error(String(e?.message || e).split("\n")[0].slice(0, 200)); }
};

// Control UI link for a session key: agent:<agent>:<kind>:<uuid> -> /dashboard/<agent>/<uuid without dashes>.
const sessionUrl = (key) => {
  const m = /^agent:([^:]+):(?:[a-z]+[:-])?([0-9a-f-]{36})$/i.exec(String(key || ""));
  return m ? `${UI}/dashboard/${m[1]}/${m[2].replace(/-/g, "")}` : `${UI}/`;
};
const str = (v) => (typeof v === "string" ? v : "");
const clip = (s, n) => (str(s).length > n ? str(s).slice(0, n).trimEnd() + "…" : str(s));
const approvalToken = () => { if (!DECISIONS_TOKEN_FILE) return ""; try { return readFileSync(DECISIONS_TOKEN_FILE, "utf8").trim(); } catch { return ""; } };

// ---- Approvals ----
// Pending-list items (request.*) and approval.history items (presentation.*, source.*), one shape.
function normApproval(raw, kind) {
  const r = raw?.request || {}, p = raw?.presentation || {}, plan = r.systemRunPlan || {};
  const k = raw.approvalKind || (["exec", "plugin", "system-agent"].includes(p.kind) ? p.kind : "") || kind;
  return {
    id: str(raw.id), kind: k,
    command: str(plan.commandText) || str(r.command) || str(p.commandText) || (Array.isArray(r.commandArgv) ? r.commandArgv.join(" ") : ""),
    title: str(r.title) || str(p.title), description: str(r.description) || str(p.description), toolName: str(r.toolName) || str(p.toolName),
    cwd: str(plan.cwd) || str(r.cwd), host: str(r.host) || str(p.host),
    sessionKey: str(plan.sessionKey) || str(r.sessionKey) || str(raw.source?.sessionKey) || str(raw.sessionKey),
    allowed: Array.isArray(r.allowedDecisions) ? r.allowedDecisions : Array.isArray(p.allowedDecisions) ? p.allowedDecisions : null,
    createdAtMs: raw.createdAtMs || null, expiresAtMs: raw.expiresAtMs || null,
  };
}
const outcomeOf = (x) => { const s = `${str(x.decision)} ${str(x.status)}`.toLowerCase(); return /allow|approv/.test(s) ? "allowed" : /den|reject/.test(s) ? "denied" : "expired"; };
// Label of the asking session, cached 5 min.
const sessCache = new Map();
function sessLabel(key) {
  if (!key) return Promise.resolve("");
  const c = sessCache.get(key);
  if (c && Date.now() - c.at < 300_000) return c.p;
  const p = gw("sessions.describe", { key }).then((r) => { const s = r?.session || r || {}; return str(s.label) || str(s.displayName); });
  sessCache.set(key, { at: Date.now(), p });
  p.catch(() => sessCache.delete(key));
  if (sessCache.size > 300) sessCache.delete(sessCache.keys().next().value);
  return p;
}
const apRaw = new Map();
const approvalView = (a, label = "") => {
  const rc = a.kind === "exec" ? readableCommand(a.command) : { text: "", where: "" };
  return {
    id: a.id, kind: a.kind, command: clip(a.command, 4000), short: a.kind === "exec" ? clip(rc.text, 300) : clip(a.title || a.toolName || "Plugin action", 300),
    description: clip(a.description, 600), cwd: a.cwd, host: a.host, allowed: a.allowed, createdAt: a.createdAtMs, expiresAt: a.expiresAtMs,
    sessionKey: a.sessionKey, session: label, sessionUrl: sessionUrl(a.sessionKey), approveUrl: `${UI}/approve/${encodeURIComponent(a.id)}`,
  };
};

// ---- Hand-offs (the openclaw-handoffs-panel plugin) ----
const handoffView = (h, full = false) => ({
  id: str(h.id), kind: h.kind === "command" ? "command" : "task", title: str(h.title), command: str(h.command), steps: full ? str(h.steps) : str(h.steps).slice(0, 160),
  why: str(h.why), location: str(h.location), blocking: !!h.blocking,
  links: (Array.isArray(h.links) ? h.links : []).filter((l) => /^https:\/\/\S+$/.test(String(l))).slice(0, 10),
  sessionKey: SESSION_KEY.test(String(h.sessionKey || "")) ? h.sessionKey : null, sessionUrl: sessionUrl(h.sessionKey), createdAt: h.createdAt,
  ...(full ? { state: str(h.state), response: str(h.response), respondedBy: str(h.respondedBy), respondedAt: h.respondedAt || null } : {}),
});

// ---- Sessions ----
let sessCacheList = { at: 0, p: null };
function sessionRows() {
  if (sessCacheList.p && Date.now() - sessCacheList.at < 1500) return sessCacheList.p;
  const p = gw("sessions.list", { limit: 200, activeMinutes: 24 * 60 }).then((r) => r?.sessions || []);
  sessCacheList = { at: Date.now(), p };
  p.catch(() => { sessCacheList = { at: 0, p: null }; });
  return p;
}
// Snooze seen here is kept so one that lapses still shows as "Back from snooze" for BACK_MS.
let snoozeSeen = readState("snooze-seen.json", {}) || {};
const topLevel = (s) => !s.archived && !/:subagent:/.test(String(s.key)) && (!s.isBackground || s.hasActiveRun);

const sources = {
  // Hidden (null, no error) when the decisions plugin isn't installed or doesn't answer.
  async decisions() {
    let r;
    try { r = await gw("openclaw-decisions.list", { state: "pending", limit: 100 }); } catch (e) { exitIfStale(e); return null; }
    return (r?.decisions || []).map((d) => ({
      id: d.id, question: str(d.question), options: Array.isArray(d.options) ? d.options : [], recommendation: str(d.recommendation), reason: str(d.reason),
      sessionKey: d.sessionKey || null, sessionUrl: sessionUrl(d.sessionKey), createdAt: d.createdAt,
    })).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  },
  async handoffs() {
    let r;
    try { r = await gw("openclaw-handoffs-panel.list", { state: "pending", limit: 50 }); } catch (e) { exitIfStale(e); return null; }
    // Oldest first: the one a session has waited on longest is on top.
    return (r?.handoffs || []).map((h) => handoffView(h)).sort((a, b) => String(a.createdAt || "").localeCompare(String(b.createdAt || "")));
  },
  async approvals() {
    const lists = await Promise.allSettled([["exec.approval.list", "exec"], ["plugin.approval.list", "plugin"], ["openclaw.approval.list", "system-agent"]]
      .map(async ([m, kind]) => { const r = await gwAp(m).catch((e) => { console.error(`approvals client: ${e.message}; plain list`); return gw(m); }); return (Array.isArray(r) ? r : r?.approvals || r?.items || []).map((x) => normApproval(x, kind)); }));
    if (lists[0].status === "rejected" && lists[1].status === "rejected") throw lists[0].reason;
    const seen = new Set();
    const all = lists.flatMap((l) => (l.status === "fulfilled" ? l.value : [])).filter((a) => a.id && !seen.has(a.id) && seen.add(a.id));
    all.sort((x, y) => (x.createdAtMs || 0) - (y.createdAtMs || 0)); // oldest first: closest to timing out
    for (const a of all) apRaw.set(a.id, a);
    for (const id of apRaw.keys()) if (!seen.has(id)) apRaw.delete(id);
    const labels = await Promise.all(all.map((a) => sessLabel(a.sessionKey).catch(() => "")));
    return all.map((a, i) => approvalView(a, labels[i]));
  },
  async sessions() {
    const all = await sessionRows();
    const now = Date.now();
    return all.filter((s) => topLevel(s) && !(Number(s.snoozedUntil) > now))
      .map((s) => ({ key: s.key, label: s.label || s.displayName || s.key, running: !!s.hasActiveRun, headline: s.observerDigest?.headline || "", at: s.lastActivityAt || s.updatedAt || 0, url: sessionUrl(s.key) }))
      .sort((a, b) => (b.running - a.running) || (b.at - a.at)).slice(0, 25);
  },
  // Snoozed sessions (sessions.list snoozedUntil), plus the ones whose snooze ran out with nothing done since.
  async snoozed() {
    const now = Date.now();
    const all = await sessionRows();
    const view = (s, until) => ({ key: s.key, label: s.label || s.displayName || s.key, until, url: sessionUrl(s.key) });
    const snoozed = all.filter((s) => !s.archived && Number(s.snoozedUntil) > now).sort((a, b) => a.snoozedUntil - b.snoozedUntil);
    let changed = false;
    for (const s of snoozed) if (snoozeSeen[s.key]?.until !== s.snoozedUntil) { snoozeSeen[s.key] = { until: s.snoozedUntil }; changed = true; }
    const byKey = new Map(all.map((s) => [s.key, s]));
    const back = [];
    for (const [key, seen] of Object.entries(snoozeSeen)) {
      const s = byKey.get(key);
      if (s && s.snoozedUntil > now) continue;
      // Lapsed on its own, not archived, nothing in it since, within 3 days: back. Anything else: forget it.
      const keep = s && !s.archived && seen.until <= now && now - seen.until < BACK_MS && (s.lastActivityAt || s.updatedAt || 0) < seen.until;
      if (keep) back.push(view(s, seen.until)); else { delete snoozeSeen[key]; changed = true; }
    }
    if (changed) { try { writeState("snooze-seen.json", snoozeSeen); } catch (e) { console.error(`snooze-seen: ${e.message}`); } }
    return { list: snoozed.map((s) => view(s, s.snoozedUntil)), back: back.sort((a, b) => b.until - a.until) };
  },
  // News: the last 7 days of archived sessions, answered decisions and handled approvals. Refreshed every 10 minutes.
  async news() {
    const [decs, aps, arch] = await Promise.all([
      gw("openclaw-decisions.list", { state: "answered", limit: 100 }).then((x) => x?.decisions || []).catch(() => []),
      approvalWeek().catch((e) => { console.error(`news approvals: ${e.message}`); return []; }),
      archivedSessions().catch((e) => { console.error(`news sessions: ${e.message}`); return []; }),
    ]);
    const days = buildDays({ decisions: decisionItems(decs), approvals: aps, sessions: sessionItems(arch, { urlOf: sessionUrl }) });
    queueMicrotask(() => digestDays(days));
    return { days };
  },
};

// Archived top-level sessions of the last 8 days, trimmed to what News needs.
async function archivedSessions() {
  const r = await gw("sessions.list", { archived: true, excludeSubagents: true, excludeCron: true, excludeDock: true, includeActivitySummary: true, sortBy: "activity", limit: 200 });
  const since = Date.now() - 8 * 86_400_000;
  return (r?.sessions || []).filter((s) => s.key && !/:subagent:/.test(s.key) && !s.isBackground && Number(s.archivedAt) >= since)
    .map((s) => ({ key: s.key, label: s.label || s.displayName || "", archivedAt: s.archivedAt, archiveReason: s.archiveReason || "",
      goal: s.goal ? { status: s.goal.status, objective: s.goal.objective } : undefined, activitySummary: s.activitySummary ? { text: s.activitySummary.text } : undefined }));
}
// Approvals handled in the last 7 days (up to 5 pages of 100): time, outcome and one plain line on what it did.
async function approvalWeek() {
  const since = Date.now() - 8 * 86_400_000, out = [];
  let cursor = null;
  for (let i = 0; i < 5; i++) {
    const r = await gw("approval.history", { limit: 100, ...(cursor ? { cursor } : {}) });
    let old = false;
    for (const x of r?.items || []) {
      const at = x.resolvedAtMs || x.createdAtMs || 0;
      if (at < since) { old = true; continue; }
      let line = { text: "Plugin or system action" };
      try { const a = normApproval(x, x.presentation?.kind || "exec"); line = approvalLine({ command: a.command, cwd: a.cwd, rule: a.command ? "" : a.title }); } catch { /* keep the plain line */ }
      out.push({ at, outcome: outcomeOf(x), text: clip(line.text, 120), ...(line.mono ? { mono: true } : {}) });
    }
    cursor = r?.nextCursor;
    if (old || !cursor) break;
  }
  return out;
}

// A failing section shows "couldn't load" on the page and is logged once per section + message every 6 h.
const sourceReported = new Map();
function reportSourceError(name, e) {
  const key = `${name}:${String(e?.message || e).slice(0, 120)}`;
  if (Date.now() - (sourceReported.get(key) || 0) < 6 * 3600_000) return;
  sourceReported.set(key, Date.now());
  console.error(`source ${name}: ${e?.message || e}`);
}

let cache = null;
let inflight = null;
const SLOW = new Set(["news"]);
const SLOW_TTL = { news: 10 * 60_000 };
const slowAt = {};
async function snapshot(force = false) {
  if (!force && cache && Date.now() - cache.at < TTL_MS) return cache;
  // Stale-while-revalidate: serve the last snapshot at once and refresh behind it.
  if (!force && cache) { if (!inflight) snapshot(true).catch(() => {}); return cache; }
  if (inflight) return inflight;
  inflight = (async () => {
    const t0 = Date.now();
    const names = Object.keys(sources);
    const due = names.filter((n) => force === "all" || !SLOW.has(n) || !cache?.data?.[n] || t0 - (slowAt[n] || 0) > (SLOW_TTL[n] || 60_000));
    const settled = await Promise.allSettled(due.map((n) => sources[n]()));
    const out = { at: Date.now(), ms: Date.now() - t0, data: { ...(cache?.data || {}) }, errors: {} };
    settled.forEach((s, i) => {
      const n = due[i];
      if (s.status === "fulfilled") { out.data[n] = s.value; if (SLOW.has(n)) slowAt[n] = t0; }
      else { out.data[n] = cache?.data?.[n] ?? null; out.errors[n] = s.reason?.message || "failed"; exitIfStale(s.reason); reportSourceError(n, s.reason); }
    });
    for (const n of names) if (!due.includes(n) && cache?.errors?.[n]) out.errors[n] = cache.errors[n];
    cache = out;
    queueMicrotask(broadcast);
    return out;
  })().finally(() => { inflight = null; });
  return inflight;
}

// ---- AI recap per day ----
// Off unless ORCH_DIGEST=1 and ORCH_DIGEST_MODEL names a model. Runs through the Gateway (`openclaw infer model run --gateway`)
// on plain lines only (no URLs, no commands). Cached by day + input hash; past days are frozen once summarised, today is
// redone at most every ORCH_DIGEST_GAP_MS when something new happened.
const DIGEST_ON = process.env.ORCH_DIGEST === "1" && !!process.env.ORCH_DIGEST_MODEL;
const DIGEST_MODEL = process.env.ORCH_DIGEST_MODEL || "";
const DIGEST_GAP_MS = Number(process.env.ORCH_DIGEST_GAP_MS || 20 * 60_000);
let digests = readState("news-digest.json", {});
let digesting = false;
const digestHash = (input) => createHash("sha1").update(`v${DIGEST_VERSION}\n${input}`).digest("base64").slice(0, 16);
const dayLabel = (k) => new Date(`${k}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
async function digestDays(days) {
  if (!DIGEST_ON || digesting) return;
  digesting = true;
  try {
    for (const [i, d] of days.entries()) {
      const input = digestInput(d);
      if (!input) continue;
      const hash = digestHash(input);
      const have = digests[d.day];
      if (have?.hash === hash) continue;
      if (have?.text && have.v === DIGEST_VERSION && (i > 0 || Date.now() - have.at < DIGEST_GAP_MS)) continue;
      if (have?.failedAt && Date.now() - have.failedAt < 30 * 60_000) continue;
      try {
        const r = await run(NODE, ["--max-old-space-size=512", OPENCLAW_ENTRY, "infer", "model", "run", "--gateway", "--model", DIGEST_MODEL,
          "--prompt", digestPrompt(i === 0 ? "today" : dayLabel(d.day), input), "--json"], 90_000);
        const p = parseDigest(r?.outputs?.[0]?.text);
        if (!r?.ok || !p) throw new Error(r?.error?.message || "empty reply");
        digests[d.day] = { hash, v: DIGEST_VERSION, text: p.text, at: Date.now() };
      } catch (e) { console.error(`news digest ${d.day}: ${e.message}`); digests[d.day] = { ...(have || {}), failedAt: Date.now() }; }
      const keep = new Set(days.map((x) => x.day));
      digests = Object.fromEntries(Object.entries(digests).filter(([k]) => keep.has(k)));
      writeState("news-digest.json", digests);
      queueMicrotask(broadcast);
    }
  } finally { digesting = false; }
}
const withDigests = (n) => (n?.days ? { ...n, days: n.days.map((d) => ({ ...d, digest: digests[d.day]?.text || "" })) } : n);

// What the page gets: the cached gather. `decisionsOn` is false when the decisions plugin doesn't answer (section hidden).
function publicSummary(s) {
  return { ...s, data: { ...s.data, news: withDigests(s.data?.news) }, decisionsOn: Array.isArray(s.data?.decisions), handoffsOn: Array.isArray(s.data?.handoffs),
    approveInPage: APPROVE_IN_PAGE, config: { uiBase: UI } };
}

// Live stream (Server-Sent Events): open pages get a new summary the moment it changes. While at least one page is
// connected the server gathers every few seconds and sends only when something changed.
const STREAM_EVERY_MS = Number(process.env.ORCH_STREAM_EVERY_MS || 4000);
const streams = new Set();
let streamTimer = null, pingTimer = null, lastSig = "";
const sseFrame = (p) => `event: summary\ndata: ${JSON.stringify(p)}\n\n`;
function broadcast() {
  if (!streams.size || !cache) return;
  const p = publicSummary(cache);
  const sig = createHash("sha1").update(JSON.stringify([p.data, p.errors])).digest("base64");
  if (sig === lastSig) return;
  lastSig = sig;
  const msg = sseFrame(p);
  for (const r of streams) r.write(msg);
}
function syncStreamTimer() {
  if (streams.size && !streamTimer) {
    streamTimer = setInterval(() => snapshot(true).catch(() => {}), STREAM_EVERY_MS);
    // Heartbeat as an event (not a comment) so the page can tell a live stream from one a proxy is holding back.
    pingTimer = setInterval(() => { for (const r of streams) r.write("event: hb\ndata: 1\n\n"); }, 25_000);
  } else if (!streams.size && streamTimer) { clearInterval(streamTimer); clearInterval(pingTimer); streamTimer = pingTimer = null; }
}

// Compression for text bodies over 1 KB. Brotli when the browser offers it, else gzip.
const COMPRESSIBLE = /json|text|javascript|svg|manifest/;
function encode(req, buf, type) {
  if (buf.length < 1024 || !COMPRESSIBLE.test(type)) return [buf, null];
  const ae = String(req?.headers?.["accept-encoding"] || "");
  if (/\bbr\b/.test(ae)) return [brotliCompressSync(buf, { params: { [zc.BROTLI_PARAM_QUALITY]: 5, [zc.BROTLI_PARAM_SIZE_HINT]: buf.length } }), "br"];
  if (/\bgzip\b/.test(ae)) return [gzipSync(buf, { level: 6 }), "gzip"];
  return [buf, null];
}
const send = (res, code, body, type = "application/json; charset=utf-8") => {
  const raw = Buffer.from(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  const [buf, enc] = encode(res.req, raw, type);
  res.writeHead(code, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
    vary: "accept-encoding", ...(enc ? { "content-encoding": enc } : {}) });
  res.end(buf);
};
const readJson = (req) => new Promise((resolve, reject) => {
  let s = "";
  req.on("data", (c) => { s += c; if (s.length > 200_000) { reject(Object.assign(new Error("too big"), { code: 413 })); req.destroy(); } });
  req.on("end", () => { try { const j = JSON.parse(s || "{}"); resolve(j && typeof j === "object" ? j : {}); } catch { reject(Object.assign(new Error("bad JSON"), { code: 400 })); } });
  req.on("error", reject);
});
// CSRF defense for writes: same-origin fetch from the page sends Origin; a cross-site form can't set a JSON content-type.
const writeAllowed = (req) => ORIGINS.includes(String(req.headers.origin || "")) && /^application\/json\b/i.test(String(req.headers["content-type"] || ""));
// After a write: a fresh gather that starts after any one already running (that one may predate the write).
const refreshSoon = () => { (inflight || Promise.resolve()).catch(() => {}).finally(() => snapshot(true).catch(() => {})); };

// ---- Actions ----
// Wake a snoozed session. Only keys on the current snoozed list; the Gateway clears snoozedUntil.
async function wakeSession(j) {
  const key = String(j.key || "");
  const s = (await gw("sessions.list", { limit: 200, activeMinutes: 24 * 60 }).then((r) => r?.sessions || [])).find((x) => x.key === key);
  if (!s || !(Number(s.snoozedUntil) > Date.now())) { sessCacheList = { at: 0, p: null }; refreshSoon(); return [409, { error: "This session isn't snoozed any more." }]; }
  try { await gw("sessions.patch", { key, ...(s.sessionId ? { expectedSessionId: s.sessionId } : {}), snoozedUntil: null }); }
  catch (e) { return [502, { error: `gateway: ${e.message}` }]; }
  delete snoozeSeen[key]; try { writeState("snooze-seen.json", snoozeSeen); } catch { /* kept in memory */ }
  sessCacheList = { at: 0, p: null }; refreshSoon();
  return [200, { ok: true, message: "Woken. It's back in the sidebar." }];
}
async function answerDecision(j, who) {
  const id = String(j.id || ""), answer = String(j.answer ?? "").trim();
  if (!ITEM_ID.test(id) || !answer || answer.length > 500) return [400, { error: "bad id or answer" }];
  const token = approvalToken();
  let r;
  try { r = await gw("openclaw-decisions.answer", { id, answer, via: "orchestrator", login: who, ...(token ? { serviceToken: token } : {}) }); }
  catch (e) { return [502, { error: `gateway: ${e.message}`, fallback: true }]; }
  if (r?.ok) { refreshSoon(); return [200, { ok: true, id, answer: r.decision?.answer || answer, repeat: !!r.repeat }]; }
  const code = Number(r?.httpStatus) || 409;
  return [code, { error: r?.message || "refused", fallback: code === 403 }];
}
// Hand-off answers: Done (optional note) or Send back (comment required).
async function answerHandoff(j, who, kind) {
  const id = String(j.id || ""), text = String(j.text ?? "").trim();
  if (!ITEM_ID.test(id) || text.length > 1000 || (kind === "sendBack" && !text)) return [400, { error: kind === "sendBack" && !text ? "Sending back needs a comment." : "bad id or text" }];
  let r;
  try { r = await gw(`openclaw-handoffs-panel.${kind}`, { id, ...(kind === "done" ? { note: text } : { comment: text }), login: who }); }
  catch (e) { return [502, { error: `gateway: ${e.message}`, fallback: true }]; }
  if (r?.ok) { refreshSoon(); return [200, { ok: true, id, state: r.handoff?.state || "", repeat: !!r.repeat, woken: !!r.delivering }]; }
  const code = Number(r?.httpStatus) || 409;
  return [code, { error: r?.message || "refused", fallback: code === 403 }];
}
async function readHandoff(id) {
  if (!ITEM_ID.test(id)) return [400, { error: "bad id" }];
  const r = await gw("openclaw-handoffs-panel.get", { id });
  return r?.handoff ? [200, handoffView(r.handoff, true)] : [404, { error: "no such hand-off" }];
}
// Allow once / Deny from the page (only with ORCH_APPROVALS_IN_PAGE=1). First answer wins at the Gateway.
async function resolveApproval(j) {
  if (!APPROVE_IN_PAGE) return [403, { error: "in-page approvals are off", fallback: true }];
  const id = String(j.id || ""), decision = String(j.decision || "");
  const a = apRaw.get(id);
  if (!APPROVAL_ID.test(id) || !["allow-once", "deny"].includes(decision)) return [400, { error: "bad id or decision" }];
  if (!a) return [409, { error: "This approval is no longer waiting." }];
  if (a.allowed && !a.allowed.includes(decision)) return [400, { error: `${decision} isn't offered for this one` }];
  let r;
  try { r = await gwAp("approval.resolve", { id, kind: a.kind, decision }); }
  catch (e) { return [502, { error: `gateway: ${e.message}` }]; }
  refreshSoon();
  if (r?.applied) return [200, { ok: true, decision }];
  return [409, { error: `Already decided${r?.approval?.decision ? ` (${r.approval.decision})` : ""}.` }];
}

// The page is rendered with the configured theme: its stylesheet (and the Lora font sheet when the theme uses it) plus the
// base theme id for /theme-boot.js, which picks <id> or <id>-light from the device's color scheme.
async function themedIndex(buf) {
  let links = `<link rel="stylesheet" href="/oc/themes/${THEME}.css">`;
  try { if ((await readFile(join(OC_UI, "themes", `${THEME}.css`), "utf8")).includes("\"Lora\"")) links += `<link rel="stylesheet" href="/oc/fonts/lora.css">`; } catch { /* no theme files: plain page */ }
  return String(buf).replace("<!--THEME-->", `${links}<script src="/theme-boot.js"></script>`).replace("<html ", `<html data-orch-theme="${THEME}" data-orch-mode="${/^(light|dark)$/.test(process.env.ORCH_THEME_MODE || "") ? process.env.ORCH_THEME_MODE : "system"}" `);
}

// ---- Web Push ----
let vapid = null;
function vapidKeys() {
  if (vapid) return vapid;
  vapid = readState("vapid.json", null);
  if (!vapid?.publicKey || !vapid?.privateKey) { vapid = webpush.generateVAPIDKeys(); writeState("vapid.json", vapid); }
  return vapid;
}
let subs = readState("push-subs.json", []);
if (!Array.isArray(subs)) subs = [];
const saveSubs = () => writeState("push-subs.json", subs);
const validSub = (s) => s && typeof s.endpoint === "string" && s.endpoint.length < 1000 && /^https:\/\//.test(s.endpoint)
  && typeof s.keys?.p256dh === "string" && s.keys.p256dh.length < 200 && typeof s.keys?.auth === "string" && s.keys.auth.length < 100;

async function pushTo(targets, payload) {
  const k = vapidKeys();
  const body = JSON.stringify(payload);
  let sent = 0, dropped = 0, failed = 0;
  await Promise.all(targets.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, body, { TTL: 3600, urgency: "high", vapidDetails: { subject: PUSH_SUBJECT, publicKey: k.publicKey, privateKey: k.privateKey } });
      sent++;
    } catch (e) {
      // 404/410: the subscription is gone (alerts turned off or the app removed): forget it.
      if (e.statusCode === 404 || e.statusCode === 410) { subs = subs.filter((x) => x.endpoint !== s.endpoint); dropped++; }
      else { failed++; console.error(`push failed: ${e.statusCode || e.message}`); }
    }
  }));
  if (dropped) { saveSubs(); syncPushTimer(); }
  return { sent, dropped, failed };
}

// New decision/approval/hand-off ids -> one push each (more than 3 at once: one summary). The first run after a fresh install only
// records what is already there. Ids persist, so a restart neither repeats nor misses anything that arrived meanwhile.
let seen = readState("push-seen.json", null);
let pushBusy = false;
async function pushCheck() {
  if (pushBusy || !subs.length) return;
  pushBusy = true;
  try {
    // ORCH_PUSH_FIXTURE (tests only): a JSON file {decisions:[], approvals:[], handoffs?:[]} read instead of the Gateway.
    const fx = process.env.ORCH_PUSH_FIXTURE ? JSON.parse(readFileSync(process.env.ORCH_PUSH_FIXTURE, "utf8")) : null;
    const pick = (s, k) => (s.errors?.[k] || !Array.isArray(s.data?.[k]) ? { status: "rejected" } : { status: "fulfilled", value: s.data[k] });
    const [de, ap, ho] = fx ? [{ status: "fulfilled", value: fx.decisions || [] }, { status: "fulfilled", value: fx.approvals || [] }, fx.handoffs ? { status: "fulfilled", value: fx.handoffs } : { status: "rejected" }]
      : await snapshot(true).then((s) => [pick(s, "decisions"), pick(s, "approvals"), pick(s, "handoffs")]);
    // A plugin that doesn't answer (decisions or hand-offs not installed) counts as absent: its alerts are kept as they are.
    const cur = { decisions: de.status === "fulfilled" ? de.value : null, approvals: ap.status === "fulfilled" ? ap.value : null, handoffs: ho.status === "fulfilled" ? ho.value : null };
    const next = { decisions: [...(seen?.decisions || [])], approvals: [...(seen?.approvals || [])], ...(seen?.handoffs ? { handoffs: [...seen.handoffs] } : {}) };
    const items = [];
    for (const kind of ["decisions", "approvals", "handoffs"]) {
      if (!cur[kind]) continue;
      const ids = cur[kind].map((x) => String(x.id));
      // A list seen for the first time only records what is there.
      if (seen && seen[kind]) for (const x of cur[kind]) if (!next[kind].includes(String(x.id))) items.push({ kind, x });
      next[kind] = [...new Set([...(next[kind] || []), ...ids])].slice(-500);
    }
    const first = !seen;
    // Tags of alerts still on the phones (d-<id>, a-<id>, h-<id>, orch-batch). One that is no longer waiting is closed on the devices.
    const delivered = { ...(seen?.delivered || {}) };
    const keepKind = (k, p) => (cur[k] ? cur[k].map((x) => `${p}-${x.id}`) : Object.keys(delivered).filter((t) => t.startsWith(`${p}-`)));
    const pendingTags = cur.approvals ? [...keepKind("decisions", "d"), ...cur.approvals.map((x) => `a-${x.id}`), ...keepKind("handoffs", "h")] : null;
    const gone = pendingTags ? Object.keys(delivered).filter((t) => t !== "orch-batch" && !pendingTags.includes(t)) : [];
    // The "N items waiting" summary goes once none of the items it stood for is still waiting.
    if (pendingTags && delivered["orch-batch"] && !Object.entries(delivered).some(([t, v]) => v?.b && !gone.includes(t))) gone.push("orch-batch");
    next.delivered = delivered;
    seen = next;
    writeState("push-seen.json", seen);
    // badge = everything waiting now (sets the Home Screen icon badge); undefined when a source failed, so the badge isn't wrong.
    const badge = pendingTags ? pendingTags.length : undefined;
    if (!first && !items.length && gone.length) await clearAlerts(gone, pendingTags, badge);
    if (first || !items.length) return;
    // Never the command or its details on the lock screen: the asking session's label, else a plain prompt.
    const mk = ({ kind, x }) => {
      if (kind === "decisions") return { title: `Decision ${x.id}`, body: String(x.question || "").slice(0, 120), tag: `d-${x.id}`, url: `/#d/${encodeURIComponent(x.id)}` };
      if (kind === "handoffs") return { title: `Hand-off ${x.id}`, body: String(x.title || "").slice(0, 120), tag: `h-${x.id}`, url: `/#h/${encodeURIComponent(x.id)}` };
      return { title: "Approve?", body: String(apRaw.has(x.id) ? approvalView(apRaw.get(x.id), x.session || "").session : x.session || "Review it").slice(0, 150) || "Review it", tag: `a-${x.id}`, url: `/#a/${encodeURIComponent(x.id)}` };
    };
    const payloads = items.length > 3 ? [{ title: `${items.length} items waiting`, body: "Decisions, approvals and hand-offs", tag: "orch-batch", url: "/" }] : items.map(mk);
    // A new alert also carries what is still waiting, so the phone drops handled ones at the same time (no extra push).
    for (const p of payloads) { await pushTo(subs, { ...p, badge, ...(pendingTags ? { keep: pendingTags } : {}), clear: gone }); delivered[p.tag] = { at: Date.now() }; }
    if (items.length > 3) for (const i of items) delivered[`${{ decisions: "d", approvals: "a", handoffs: "h" }[i.kind]}-${i.x.id}`] = { at: Date.now(), b: 1 };
    for (const t of gone) delete delivered[t];
    writeState("push-seen.json", seen);
  } catch (e) { console.error(`push check: ${e.message}`); }
  finally { pushBusy = false; }
}
// Handled items -> close their alerts on each device. Web Push on iOS must show something for every push (or Safari
// revokes the subscription), so the service worker shows one quiet "handled" note and closes it together with the stale
// alerts. Devices with this page open right now are skipped: the open page clears its own alerts (sw.js "sync").
// At most one clear push per CLEAR_GAP_MS; whatever is still stale then goes with the next one.
const epId = (endpoint) => createHash("sha256").update(String(endpoint)).digest("hex").slice(0, 32);
const CLEAR_GAP_MS = Number(process.env.ORCH_PUSH_CLEAR_GAP_MS || 90_000);
const PUSH_CLEAR = process.env.ORCH_PUSH_CLEAR !== "0";
let lastClear = 0;
async function clearAlerts(gone, keep, badge) {
  if (Date.now() - lastClear < CLEAR_GAP_MS) return;
  const open = new Set([...streams].map((r) => r.ep).filter(Boolean));
  const targets = PUSH_CLEAR ? subs.filter((s) => !open.has(epId(s.endpoint))) : [];
  lastClear = Date.now();
  const what = gone.filter((t) => t !== "orch-batch").length;
  if (targets.length) {
    const r = await pushTo(targets, { type: "clear", title: "Orchestrator", body: `${what || "Some"} alert${what === 1 ? "" : "s"} handled`, tag: "orch-clear", clear: gone, ...(keep ? { keep } : {}), badge });
    console.log(`push clear: ${gone.length} tag(s) -> ${r.sent} device(s)${open.size ? `, ${open.size} open page(s) skipped` : ""}`);
  }
  for (const t of gone) delete seen.delivered[t];
  writeState("push-seen.json", seen);
}
let pushTimer = null;
function syncPushTimer() {
  if (subs.length && !pushTimer) { pushTimer = setInterval(pushCheck, PUSH_EVERY_MS); pushCheck(); }
  else if (!subs.length && pushTimer) { clearInterval(pushTimer); pushTimer = null; }
}
let lastTest = 0;
async function pushApi(path, j, who) {
  if (path === "/api/push/subscribe") {
    if (!validSub(j.subscription)) return [400, { error: "bad subscription" }];
    const s = j.subscription;
    subs = subs.filter((x) => x.endpoint !== s.endpoint);
    if (subs.length >= 20) subs.shift();
    subs.push({ endpoint: s.endpoint, keys: { p256dh: s.keys.p256dh, auth: s.keys.auth }, login: who, at: new Date().toISOString() });
    saveSubs(); syncPushTimer();
    return [200, { ok: true }];
  }
  if (path === "/api/push/unsubscribe") {
    subs = subs.filter((x) => x.endpoint !== String(j.endpoint || ""));
    saveSubs(); syncPushTimer();
    return [200, { ok: true }];
  }
  // test: one push to the caller's own subscriptions, at most one per 10 s
  if (Date.now() - lastTest < 10_000) return [429, { error: "wait a few seconds" }];
  lastTest = Date.now();
  const mine = subs.filter((x) => x.login === who);
  if (!mine.length) return [404, { error: "no alerts turned on for this login" }];
  const r = await pushTo(mine, { title: "Orchestrator", body: "Test alert. It works.", tag: "orch-test", url: "/" });
  return [r.sent ? 200 : 502, { ok: !!r.sent, ...r }];
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  const who = String(req.headers["tailscale-user-login"] || "").toLowerCase();
  appendFile(LOG, `${new Date().toISOString()} ${req.method} ${url.pathname} login=${who || "-"} ua=${JSON.stringify(req.headers["user-agent"] || "")}\n`).catch(() => {});

  if (url.pathname === "/healthz") return send(res, 200, "ok", "text/plain");
  if (!ALLOWED.includes(who)) return send(res, 403, "This page is limited to its owner.", "text/plain; charset=utf-8");

  const hm = /^\/api\/handoff\/([A-Za-z]{1,6}-\d{1,7})$/.exec(url.pathname);
  if (hm && req.method === "GET") {
    try { const [code, body] = await readHandoff(hm[1]); return send(res, code, body); }
    catch (e) { return send(res, 502, { error: e.message }); }
  }
  if (["/api/handoff/done", "/api/handoff/sendback", "/api/decision/answer", "/api/approval/resolve", "/api/session/wake"].includes(url.pathname)) {
    if (req.method !== "POST") return send(res, 405, { error: "POST only" });
    if (!writeAllowed(req)) return send(res, 403, { error: "origin or content-type not allowed" });
    try {
      const j = await readJson(req);
      const p = url.pathname;
      const [code, body] = p === "/api/session/wake" ? await wakeSession(j) : p === "/api/decision/answer" ? await answerDecision(j, who) : p === "/api/approval/resolve" ? await resolveApproval(j)
        : await answerHandoff(j, who, p.endsWith("/done") ? "done" : "sendBack");
      appendFile(LOG, `${new Date().toISOString()} ACTION ${p} id=${String(j.id || j.key || "").slice(0, 80)}${j.decision ? ` decision=${String(j.decision).slice(0, 20)}` : ""} login=${who} -> ${code}\n`).catch(() => {});
      return send(res, code, body);
    } catch (e) { return send(res, e.code || 500, { error: e.message }); }
  }
  if (url.pathname === "/api/push/key" && req.method === "GET") return send(res, 200, { publicKey: vapidKeys().publicKey, count: subs.filter((x) => x.login === who).length });
  if (/^\/api\/push\/(subscribe|unsubscribe|test)$/.test(url.pathname)) {
    if (req.method !== "POST") return send(res, 405, { error: "POST only" });
    if (!writeAllowed(req)) return send(res, 403, { error: "origin or content-type not allowed" });
    try {
      const [code, body] = await pushApi(url.pathname, await readJson(req), who);
      appendFile(LOG, `${new Date().toISOString()} ACTION ${url.pathname} login=${who} -> ${code}\n`).catch(() => {});
      return send(res, code, body);
    } catch (e) { return send(res, e.code || 500, { error: e.message }); }
  }
  if (url.pathname === "/api/summary") {
    try { return send(res, 200, publicSummary(await snapshot(url.searchParams.get("fresh") === "1" ? "all" : false))); }
    catch (e) { return send(res, 500, { error: e.message }); }
  }
  if (url.pathname === "/api/stream" && req.method === "GET") {
    if (streams.size >= 20) return send(res, 503, { error: "too many open pages" });
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no", "x-content-type-options": "nosniff" });
    res.write("retry: 3000\n\n");
    // The page says which push subscription it owns (first 32 hex of sha256(endpoint)), so alert cleanup can skip a device whose page is open.
    const ep = String(url.searchParams.get("ep") || "");
    if (/^[0-9a-f]{32}$/.test(ep)) res.ep = ep;
    streams.add(res); syncStreamTimer();
    req.on("close", () => { streams.delete(res); syncStreamTimer(); });
    const s = await snapshot(false).catch(() => null);
    if (s && !res.writableEnded) res.write(sseFrame(publicSummary(s)));
    return;
  }
  if (url.pathname === "/api/approvals") {
    // Approval log: resolved approvals, newest first, 20 per page. Read-only.
    const cursor = String(url.searchParams.get("cursor") || "").slice(0, 500);
    try {
      const r = await gw("approval.history", { limit: 20, ...(cursor ? { cursor } : {}) });
      return send(res, 200, {
        nextCursor: r?.nextCursor || null,
        items: (r?.items || []).map((x) => {
          const a = normApproval(x, x.presentation?.kind || "exec");
          return { id: a.id, kind: a.kind, short: a.kind === "exec" ? clip(readableCommand(a.command).text, 200) : clip(a.title || a.toolName || "Approval", 200),
            outcome: outcomeOf(x), at: x.resolvedAtMs || x.createdAtMs || null, sessionUrl: sessionUrl(a.sessionKey) };
        }),
      });
    } catch (e) { return send(res, 500, { error: e.message }); }
  }
  const om = /^\/oc\/(themes|fonts)\/([^/]+)$/.exec(url.pathname);
  if (om) {
    const dir = join(OC_UI, om[1]), name = om[2];
    try {
      if (!SAFE_NAME.test(name) || !(await readdir(dir)).includes(name)) return send(res, 404, "not found", "text/plain");
      const body = await readFile(join(dir, name));
      res.writeHead(200, { "content-type": TYPES[extname(name)] || "application/octet-stream", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" });
      return res.end(body);
    } catch { return send(res, 404, "not found", "text/plain"); }
  }
  const path = url.pathname === "/" ? "/index.html" : url.pathname;
  const file = normalize(join(ROOT, path));
  if (!file.startsWith(ROOT)) return send(res, 400, "");
  try {
    let body = await readFile(file);
    if (path === "/index.html") body = Buffer.from(await themedIndex(body));
    // Revalidation: files are read per request, the ETag lets the browser skip the download when unchanged.
    const type = TYPES[extname(file)] || "application/octet-stream";
    const etag = `"${createHash("sha1").update(body).digest("base64url").slice(0, 20)}"`;
    const common = { "cache-control": "no-cache", etag, vary: "accept-encoding", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; frame-src 'none'" };
    if (req.headers["if-none-match"] === etag) { res.writeHead(304, common); return res.end(); }
    const [buf, enc] = encode(req, body, type);
    res.writeHead(200, { ...common, "content-type": type, ...(enc ? { "content-encoding": enc } : {}) });
    res.end(buf);
  } catch { send(res, 404, "not found", "text/plain"); }
});

server.listen(PORT, HOST, () => { console.log(`orchestrator on http://${HOST}:${PORT}`); snapshot().catch(() => {}); syncPushTimer(); });

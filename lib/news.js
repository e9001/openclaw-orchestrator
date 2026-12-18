// News feed: what finished lately, from archived sessions, answered decisions and handled approvals.
// Pure functions; the server fetches the data and caches the result.

// Plain words only: no "Done:" prefix, markdown, links, URLs or commit hashes; at most ~140 characters.
export function plainOutcome(s) {
  let t = String(s || "");
  const done = /\bDone\s*:\s*(.+)$/i.exec(t);
  if (done && done.index > 0) t = done[1];
  t = t
    .replace(/^(Done|Outcome|Closed|Closing)\s*[:.-]\s*/i, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\(\s*https?:\/\/[^)\s]*\s*\)?/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/\(\s*\)/g, "")
    .replace(/\s+/g, " ").replace(/\s+([.,;:])/g, "$1").trim()
    .replace(/[\s,;:(-]+$/, "");
  t = t.charAt(0).toUpperCase() + t.slice(1);
  if (t.length > 140) t = t.slice(0, 137).replace(/\s+\S*$/, "") + "…";
  return t;
}

// A longer text as plain sentences (markdown, links, URLs, HTML comments and checklist boxes removed), at most ~600 characters.
export function plainDetail(s, max = 600) {
  const lines = String(s || "").replace(/<!--[\s\S]*?-->/g, "").split("\n")
    .map((l) => l.replace(/^\s*(?:[-*+]\s+(?:\[[ xX]\]\s*)?|\d+[.)]\s+|#+\s+|>\s*)/, "").trim())
    .filter((l) => l && !/^(Done|Outcome)\s*:?\s*$/i.test(l))
    .map((l) => plainOutcome(l).replace(/…$/, ""))
    .filter(Boolean);
  let t = lines.map((l) => (/[.!?:]$/.test(l) ? l : `${l}.`)).join(" ");
  if (t.length > max) t = t.slice(0, max - 3).replace(/\s+\S*$/, "") + "…";
  return t;
}

// Answered decisions (openclaw-decisions list, state answered) -> { kind: "decision", id, text, answer, reason }.
export function decisionItems(list, { now = Date.now(), days = 8 } = {}) {
  const since = now - days * 86_400_000;
  return (list || []).map((d) => ({ d, at: Date.parse(d.answeredAt || d.updatedAt || d.createdAt || "") }))
    .filter(({ at }) => at >= since)
    .map(({ d, at }) => ({ kind: "decision", id: d.id, at, text: plainOutcome(d.question).slice(0, 200), answer: plainOutcome(d.answer || "").slice(0, 160), reason: plainOutcome(d.reason || "").slice(0, 160) }))
    .sort((a, b) => b.at - a.at);
}

const clip = (t, n) => (t.length > n ? t.slice(0, n - 1).replace(/\s+\S*$/, "") + "…" : t);
const plainLine = (s) => String(s || "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/https?:\/\/\S+/g, "").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();
export function sessionDone(r) {
  const t = plainLine(r.activitySummary?.text);
  const first = t ? (/^(.+?[.!?])(\s|$)/.exec(t)?.[1] || t) : "";
  if (first) return clip(first, 160);
  const o = plainLine(r.goal?.objective);
  return o ? clip(o, 160) : "Archived";
}
// Test, scratch and probe chats are routine: folded away, not shown as finished work.
export const ROUTINE_SESSION = /^test\b|\btest chat\b|\bscratch\b|\bprobe\b/i;

// Archived sessions (sessions.list rows: key, label, archivedAt, archiveReason, goal, activitySummary) -> kind "session"
// items, newest first, one per key. opts.urlOf(key) gives the link to the session, when the deployment has one.
export function sessionItems(rows, { now = Date.now(), days = 8, urlOf = null } = {}) {
  const since = now - days * 86_400_000;
  const seen = new Set(), out = [];
  for (const r of rows || []) {
    const key = String(r?.key || "");
    if (!key || seen.has(key)) continue;
    const at = typeof r.archivedAt === "number" ? r.archivedAt : Date.parse(r.archivedAt || "");
    if (!(at >= since)) continue;
    seen.add(key);
    out.push({ kind: "session", id: `s:${key}`, at, asked: clip(plainLine(r.label) || "Session", 140), done: sessionDone(r),
      url: urlOf ? urlOf(key) : "", archiveReason: r.archiveReason || "", routine: ROUTINE_SESSION.test(String(r.label || "")) });
  }
  return out.sort((a, b) => b.at - a.at);
}

// Day key (YYYY-MM-DD) in the reader's time zone: ORCH_TZ, else the host's.
const DEFAULT_TZ = process.env.ORCH_TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
export const dayKey = (t, tz = DEFAULT_TZ) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));

// Last `count` days (today first): sessions finished, decisions taken and approvals handled. Quiet days are still listed.
// approvals: [{ at, outcome: "allowed"|"denied"|"expired", text }].
export function buildDays({ decisions = [], approvals = [], sessions = [] }, { now = Date.now(), count = 7, tz = DEFAULT_TZ } = {}) {
  const keys = [];
  for (let i = 0; i < count + 2 && keys.length < count; i++) { const k = dayKey(now - i * 86_400_000, tz); if (!keys.includes(k)) keys.push(k); }
  const by = (list) => { const m = new Map(keys.map((k) => [k, []])); for (const x of list) m.get(dayKey(x.at, tz))?.push(x); return m; };
  const D = by(decisions), A = by(approvals), S = by(sessions);
  return keys.map((k) => {
    const ap = A.get(k);
    return { day: k, decisions: D.get(k), sessions: S.get(k),
      approvals: { items: ap.slice(0, 80), total: ap.length, allowed: ap.filter((a) => a.outcome === "allowed").length, denied: ap.filter((a) => a.outcome === "denied").length, expired: ap.filter((a) => a.outcome === "expired").length } };
  });
}

// What the model sees for one day: plain lines only (no URLs, no commands).
export function digestInput(d) {
  const L = [];
  for (const s of (d.sessions || []).filter((x) => !x.routine)) L.push(`Session finished: ${s.asked} -> ${s.done}`);
  for (const x of d.decisions) L.push(`Decided ${x.id}: ${x.text}${x.answer ? ` -> ${x.answer}` : ""}${x.reason ? ` (why: ${x.reason})` : ""}`);
  if (d.approvals.total) {
    L.push(`Approvals handled: ${d.approvals.total} (${d.approvals.allowed} allowed, ${d.approvals.denied} denied, ${d.approvals.expired} timed out)`);
    const by = new Map();
    for (const a of d.approvals.items || []) { const k = `${a.outcome}: ${a.text || "command"}`; by.set(k, (by.get(k) || 0) + 1); }
    for (const [k, n] of [...by].slice(0, 12)) L.push(`  Approval ${k}${n > 1 ? ` (x${n})` : ""}`);
  }
  return L.join("\n").slice(0, 8000);
}

// Bump to redo every cached recap once.
export const DIGEST_VERSION = 1;
export const digestPrompt = (label, input) => `You keep the daily record for a busy operator who is easily overwhelmed.
Below is everything that happened on ${label}: finished sessions, decisions and approvals.
Reply with 3 to 5 short plain sentences, at most 90 words, covering everything done that day: the most important change first, then the other finished work, decisions taken (with what was chosen), and what was approved or denied. Mention approvals as a group (for example "11 approvals handled, 1 denied"). End with anything left half-done or denied. Skip a part that has no entries.
No URLs, commands, file paths, praise or first person ("I", "we"). Do not invent anything that is not in the list.

${input}`;

// The model's reply -> { text } or null when unusable.
export function parseDigest(s) {
  const text = cleanDigest(s);
  return text ? { text } : null;
}
// The model's reply -> one clean paragraph (or "" when it is unusable).
export function cleanDigest(s) {
  let t = String(s || "").replace(/```[\s\S]*?```/g, "").replace(/^\s*(Summary|Recap)\s*:\s*/i, "").replace(/[*_#`]/g, "").replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim();
  if (t.length < 20) return "";
  // Gateway notices come back as text too; never keep them as a recap.
  if (/^(Paused|Error|Blocked)\b|rate limit/i.test(t)) return "";
  if (t.length > 800) t = t.slice(0, 797).replace(/\s+\S*$/, "") + "…";
  return t;
}

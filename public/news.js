// News: the record of what happened today and on recent days, as briefly as possible. Only the record: asks that
// wait on the owner live in the Inbox, not here.
// Top: a day strip (today + 6 days). Per day: a short AI recap (only when the digest is enabled on the server), then
// Sessions finished (asked -> done), Decided (question, answer, reason) and Approvals (one line each, fold after 5).
// A dot marks what is new since the last visit.
// Data: summary.data.news = { days: [{ day, sessions, decisions, approvals, digest }] } (server lib/news.js). Uses esc from app.js.
"use strict";
const NEWS_SEEN = "orch.news.seen";
const NEWS_PER_GROUP = 5;
const newsUi = { day: null, more: new Set() };
let newsSeenAt = 0;
try { newsSeenAt = Number(localStorage.getItem(NEWS_SEEN)) || 0; } catch {}
// First visit: only the last day counts as new, so the badge doesn't open on a pile.
if (!newsSeenAt) { newsSeenAt = Date.now() - 86_400_000; try { localStorage.setItem(NEWS_SEEN, String(newsSeenAt)); } catch {} }

const newsDaysOf = (n) => n?.days || null;
const realSess = (d) => (d.sessions || []).filter((s) => !s.routine);
const newsAt = (n) => (newsDaysOf(n) || []).flatMap((d) => realSess(d).map((s) => s.at));
const newsUnread = (n) => newsAt(n).filter((at) => at > newsSeenAt).length;
// Called when leaving the tab: the dots stay while you read and are gone next time.
function newsMarkRead(n) {
  const top = Math.max(0, ...newsAt(n));
  if (top > newsSeenAt) { newsSeenAt = top; try { localStorage.setItem(NEWS_SEEN, String(top)); } catch {} }
}
const newsTime = (at) => new Date(at).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const newsDayName = (k, i) => (i === 0 ? "Today" : new Date(`${k}T12:00:00`).toLocaleDateString([], { weekday: "short" }));
const newsDayLong = (k, i) => (i < 2 ? `${i ? "Yesterday" : "Today"}, ` : "") + new Date(`${k}T12:00:00`).toLocaleDateString([], { weekday: i < 2 ? undefined : "long", month: "short", day: "numeric" });
const newsCount = (d) => realSess(d).length;
const newsAny = (d) => (d.sessions || []).length + (d.decisions || []).length + d.approvals.total;
const newsTodayCount = (n) => { const d = newsDaysOf(n)?.[0]; return d ? newsCount(d) : 0; };

// Finished session: one line, "asked — done", linked to the session.
function newsSessionRow(s) {
  const fresh = s.at > newsSeenAt;
  return `<a class="nrow${fresh ? " new" : ""}" href="${esc(s.url)}" target="_blank" rel="noopener"><span class="ndot sess" aria-hidden="true"></span>
    <span class="grow"><span class="nt">${fresh ? `<span class="sr">New: </span>` : ""}${esc(s.asked)} — ${esc(s.done)}</span>
    <span class="nsub">${esc(newsTime(s.at))}${s.archiveReason && s.archiveReason !== "manual" ? ` · ${esc(s.archiveReason)}` : ""}</span></span></a>`;
}
// Decided: the question, the answer and the one-line reason.
function newsDecRow(x) {
  return `<div class="nrow"><span class="ndot dec" aria-hidden="true"></span><span class="grow"><span class="nt">${esc(x.text)}</span>
    ${x.answer ? `<span class="nsub nans2"><b class="nans">${esc(x.answer)}</b>${x.reason ? ` — ${esc(x.reason)}` : ""}</span>` : ""}
    <span class="nsub">${esc(x.id)} · ${esc(newsTime(x.at))}</span></span></div>`;
}
// Approval: what it was for, and how it ended.
const NEWS_AP = { allowed: "allowed", denied: "denied", expired: "timed out" };
function newsApRow(a) {
  return `<div class="nrow"><span class="ndot ap-${esc(a.outcome)}" aria-hidden="true"></span><span class="grow"><span class="nt">${a.mono ? `<code>${esc(a.text)}</code>` : esc(a.text)}</span>
    <span class="nsub"><b class="nans ${esc(a.outcome)}">${esc(NEWS_AP[a.outcome] || a.outcome)}</b> · ${esc(newsTime(a.at))}</span></span></div>`;
}
function newsSection(key, title, rows) {
  if (!rows.length) return "";
  const shown = newsUi.more.has(key) ? rows : rows.slice(0, NEWS_PER_GROUP);
  const more = rows.length > shown.length ? `<button class="more" type="button" data-nmore="${esc(key)}">Show ${rows.length - shown.length} more</button>` : "";
  return `<div class="nsec"><h3 class="nsech">${esc(title)} <span class="dim">${rows.length}</span></h3><div class="list">${shown.join("")}</div>${more}</div>`;
}
function newsRecap(d, i) {
  if (d.digest) return `<p class="nrecap"><span class="nai" aria-label="AI summary">AI</span>${esc(d.digest)}</p>`;
  if (!newsAny(d)) return `<p class="nrecap quiet">${i === 0 ? "Nothing finished yet today." : "A quiet day: nothing finished or decided."}</p>`;
  return "";
}

// The tab.
function newsFeed(n) {
  const days = newsDaysOf(n);
  if (!n) return `<div class="skel sm"></div><div class="skel sm"></div><div class="skel sm"></div>`;
  if (!days?.length) return `<div class="empty">Nothing to show yet.</div>`;
  if (!newsUi.day || !days.some((d) => d.day === newsUi.day)) newsUi.day = days[0].day;
  const di = days.findIndex((d) => d.day === newsUi.day), d = days[di];
  const unread = newsUnread(n);
  const head = `<div class="nhead">${unread ? `<b>${unread} new</b> since you last looked` : "You're all caught up."}</div>`;
  const strip = `<div class="nstrip" role="tablist" aria-label="Day">${days.map((x, i) => {
    const c = newsCount(x), fresh = realSess(x).some((y) => y.at > newsSeenAt);
    return `<button class="nday${x.day === d.day ? " on" : ""}${newsAny(x) ? "" : " empty"}" aria-label="${esc(newsDayLong(x.day, i))}: ${c} finished" type="button" role="tab" aria-selected="${x.day === d.day}" data-nday="${esc(x.day)}">
      <span class="ndn">${esc(newsDayName(x.day, i))}</span><span class="ndc">${c || "–"}${fresh ? `<i class="nnew" aria-label="new"></i>` : ""}</span></button>`;
  }).join("")}</div>`;
  const ap = d.approvals || { items: [], total: 0 };
  const apCounts = [ap.allowed && `${ap.allowed} allowed`, ap.denied && `${ap.denied} denied`, ap.expired && `${ap.expired} timed out`].filter(Boolean).join(" · ");
  const apHtml = (ap.items || []).length ? newsSection(`a${d.day}`, `Approvals (${apCounts})`, ap.items.map(newsApRow)).replace(/<span class="dim">\d+<\/span>/, "") : "";
  const body = `<div class="ncard"><div class="ndate">${esc(newsDayLong(d.day, di))}</div>${newsRecap(d, di)}</div>
    ${newsSection(`s${d.day}`, "Sessions finished", realSess(d).map(newsSessionRow))}
    ${newsSection(`d${d.day}`, "Decided", (d.decisions || []).map(newsDecRow))}${apHtml}`;
  return `${head}<div class="nlay">${strip}<div class="nmain">${body}</div></div>`;
}

// Home, "Done today": the three newest finished sessions today, one line each; every line and the button open News.
function newsToday(n) {
  if (!n) return "";
  const d = newsDaysOf(n)?.[0];
  const all = d ? realSess(d).map((s) => ({ at: s.at, text: `${s.asked} — ${s.done}` })).sort((a, b) => b.at - a.at) : [];
  if (!all.length) return `<div class="empty">Nothing finished yet today.</div>`;
  const rows = all.slice(0, 3).map((x) => `<button class="row" type="button" data-tab="news"><span class="dot g"></span><span class="grow"><div class="t">${esc(x.text)}</div><div class="sub">${esc(newsTime(x.at))}</div></span></button>`);
  return `<div class="list">${rows.join("")}</div><button class="more" type="button" data-tab="news">${all.length > 3 ? `${all.length - 3} more in News ›` : "News ›"}</button>`;
}

function onNewsClick(t) {
  if (t.dataset.nday) { newsUi.day = t.dataset.nday; return true; }
  if (t.dataset.nmore) { newsUi.more.add(t.dataset.nmore); return true; }
  return false;
}

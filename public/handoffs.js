// Hand-off cards (openclaw-handoffs plugin). Uses app.js helpers (esc, st, ago, ext, sessBtn, replyBtn, post, flash,
// rerender, load, disarmLater) at call time.
//
// A hand-off is something only the owner can do that a session asked for (run a command, an admin step, a sign-in).
// Done (optional note) or Send back with a comment; either one wakes the asking session.
"use strict";
const hstate = new Map(); // hand-off id -> {armed, busy, msg, bad, done, box, text, full, loading, fallback}
const SEND_BACK_PRESETS = ["Try it yourself.", "Need more detail: exact command, where to run it, and what it changes.", "Not needed; find another way."];

function handoffCard(h) {
  const s = st(hstate, h.id);
  const f = s.full || null;
  const steps = f ? f.steps : h.steps;
  const more = !f && h.steps && h.steps.length >= 160;
  const msg = s.msg ? `<div class="note${s.bad ? " bad" : ""}">${esc(s.msg)}</div>` : "";
  const cmd = h.command ? `<div class="hcmd"><code>${esc(h.command)}</code><button class="lnk" type="button" data-hcopy="${esc(h.id)}">Copy</button></div>` : "";
  const facts = [
    h.why ? `<div><span class="k">Why</span>${esc(h.why)}</div>` : "",
    h.location ? `<div><span class="k">Where</span>${esc(h.location)}</div>` : "",
  ].join("");
  const stepsHtml = steps ? `<div class="hsteps">${esc(steps)}${more ? `… <button class="lnk" type="button" data-hfull="${esc(h.id)}"${s.loading ? " disabled" : ""}>${s.loading ? "Loading…" : "All steps"}</button>` : ""}</div>` : "";
  const links = (h.links || []).length ? `<div class="hlinks">${h.links.map((u, i) => ext(u, esc(linkLabel(u, i)), "lnk")).join("")}</div>` : "";
  let acts;
  if (s.fallback) acts = `<div class="acts">${ext(h.sessionUrl || `${UI_BASE}/`, "Answer in Control UI", "btn pri")}</div>`;
  else {
    const doneArmed = s.armed === "done", backArmed = s.armed === "back";
    const box = s.box ? `<div class="hbox">
        <div class="hpre">${SEND_BACK_PRESETS.map((p, i) => `<button class="chip hp" type="button" data-hpre="${esc(h.id)}" data-i="${i}">${esc(p)}</button>`).join("")}</div>
        <div class="other"><textarea rows="2" maxlength="1000" placeholder="Comment (needed to send back; optional note for Done)" data-htext="${esc(h.id)}">${esc(s.text || "")}</textarea></div></div>` : "";
    acts = `${box}<div class="acts">
      <button class="btn pri${doneArmed ? " arm" : ""}" type="button" data-hdone="${esc(h.id)}"${s.busy ? " disabled" : ""}>${doneArmed ? "Tap to confirm" : "Done"}</button>
      <button class="btn${backArmed ? " arm" : ""}" type="button" data-hback="${esc(h.id)}"${s.busy ? " disabled" : ""}>${backArmed ? "Tap to send back" : "Send back"}</button>
      ${s.box ? "" : `<button class="lnk" type="button" data-hbox="${esc(h.id)}">Add note</button>`}</div>`;
  }
  return `<article class="item ho${h.blocking ? " blocking" : ""}" data-hcard="${esc(h.id)}" id="ho-${esc(h.id)}">
      <div class="meta"><span class="chip h">${esc(h.id)}</span><span class="chip">${h.kind === "command" ? "Command" : "Task"}</span>${h.blocking ? `<span class="chip a" title="The session is stopped until you answer">Blocking</span>` : ""}<span class="age">${esc(ago(h.createdAt))}</span>${h.sessionKey ? sessBtn(h.sessionKey, "Session") + replyBtn(h.sessionKey) : ""}</div>
      <div class="q">${esc(h.title)}</div>
      ${facts ? `<div class="facts">${facts}</div>` : ""}${cmd}${stepsHtml}${links}${msg}${acts}</article>`;
}
const linkLabel = (u, i) => { try { const x = new URL(u); return `${x.hostname.replace(/^www\./, "")}${x.pathname.length > 1 ? x.pathname.slice(0, 30) : ""}`; } catch { return `Link ${i + 1}`; } };

async function onHandoff(id, kind) {
  const s = st(hstate, id);
  if (s.busy) return;
  const text = String(s.text || "").trim();
  if (kind === "back" && !text) { s.box = true; s.msg = "Pick or type a comment, then tap Send back again."; s.bad = false; rerender(); document.querySelector(`textarea[data-htext="${CSS.escape(id)}"]`)?.focus(); return; }
  if (s.armed !== kind) { s.armed = kind; s.msg = ""; rerender(); disarmLater(hstate, id, kind); return; }
  s.busy = true; s.msg = kind === "done" ? "Marking done…" : "Sending back…"; s.bad = false; rerender();
  try {
    const r = await post(kind === "done" ? "/api/handoff/done" : "/api/handoff/sendback", { id, text });
    if (r.ok) { s.done = true; s.msg = ""; flash(`${id} ${kind === "done" ? "done" : "sent back"}${r.woken ? "; the session is woken." : "."}`); load(true); }
    else if (r.fallback) { s.fallback = true; s.msg = r.error || "Can't answer here yet."; s.bad = false; }
    else { s.msg = r.error || `Error ${r.status}`; s.bad = true; if (r.status === 409) load(true); }
  } catch (e) { s.msg = `Couldn't send: ${e.message}`; s.bad = true; }
  s.busy = false; s.armed = null; rerender();
}
async function loadHandoff(id) {
  const s = st(hstate, id);
  if (s.loading) return;
  s.loading = true; rerender();
  try {
    const r = await fetch(`/api/handoff/${encodeURIComponent(id)}`, { cache: "no-store" });
    const j = await r.json().catch(() => ({}));
    if (r.ok) s.full = j; else { s.msg = j.error || `Error ${r.status}`; s.bad = true; }
  } catch (e) { s.msg = `Couldn't load: ${e.message}`; s.bad = true; }
  s.loading = false; rerender();
}
async function copyCommand(id) {
  const h = (last?.data?.handoffs || []).find((x) => x.id === id);
  if (!h?.command) return;
  try { await navigator.clipboard.writeText(h.command); flash("Command copied."); }
  catch { flash("Couldn't copy; select the command instead."); }
}

// Deep link from an alert: #h/<id> opens the Inbox at that hand-off.
const openHandoff = (id) => openCard("h", id, "ho");

document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-hdone],[data-hback],[data-hbox],[data-hpre],[data-hfull],[data-hcopy]");
  if (!t) return;
  const d = t.dataset;
  if (d.hdone) return onHandoff(d.hdone, "done");
  if (d.hback) return onHandoff(d.hback, "back");
  if (d.hbox) { st(hstate, d.hbox).box = true; rerender(); document.querySelector(`textarea[data-htext="${CSS.escape(d.hbox)}"]`)?.focus(); return; }
  if (d.hpre) { const s = st(hstate, d.hpre); s.text = SEND_BACK_PRESETS[Number(d.i)] || ""; s.armed = null; s.msg = ""; return rerender(); }
  if (d.hfull) return loadHandoff(d.hfull);
  if (d.hcopy) return copyCommand(d.hcopy);
});
document.addEventListener("input", (e) => {
  const h = e.target?.dataset?.htext;
  if (h) { const s = st(hstate, h); s.text = e.target.value; s.armed = null; }
});

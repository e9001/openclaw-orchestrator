// "Alerts" card: turns Web Push on/off for this device. iOS allows it only from a tap, and only when the page runs
// from the Home Screen (standalone), so outside that it shows the hint instead of a button.
"use strict";
(() => {
  const box = document.getElementById("alerts");
  if (!box) return;
  const standalone = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const supported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
  const j = async (path, body) => {
    const r = await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}), cache: "no-store" });
    let out = {};
    try { out = await r.json(); } catch {}
    return { ok: r.ok && out.ok !== false, status: r.status, ...out };
  };
  const b64 = (s) => { const p = "=".repeat((4 - (s.length % 4)) % 4); const r = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(r, (c) => c.charCodeAt(0)); };
  const say = (t) => { if (typeof flash === "function") flash(t); };
  const view = (state, msg) => {
    const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
    const acts = state === "off" ? '<button class="btn pri" type="button" id="alOn">Turn on alerts</button>'
      : state === "on" ? '<button class="btn" type="button" id="alTest">Send a test</button><button class="btn" type="button" id="alOff">Turn off</button>' : "";
    box.innerHTML = `<h2>Alerts</h2><div class="item"><div class="why" style="margin:0 0 ${acts ? 12 : 0}px">${esc(msg)}</div>${acts ? `<div class="acts">${acts}</div>` : ""}</div>`;
    document.getElementById("alOn")?.addEventListener("click", turnOn);
    document.getElementById("alOff")?.addEventListener("click", turnOff);
    document.getElementById("alTest")?.addEventListener("click", test);
  };
  const reg = () => navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready);
  async function refresh() {
    if (!supported || (ios && !standalone)) {
      view("hint", ios && !standalone
        ? "Alerts work from the Home Screen app. In Safari tap Share, then Add to Home Screen, and open Orchestrator from the new icon."
        : "This browser can't show alerts.");
      return;
    }
    try {
      const r = await reg();
      const sub = await r.pushManager.getSubscription();
      if (sub && Notification.permission === "granted") {
        // Re-send the subscription: the server may have dropped it, and this keeps it fresh.
        const o = sub.toJSON();
        await j("/api/push/subscribe", { subscription: { endpoint: o.endpoint, keys: o.keys } });
        view("on", "Alerts are on for this device: new decisions and approvals.");
      } else if (Notification.permission === "denied") view("hint", "Alerts are blocked for this app. Allow them in the device's notification settings.");
      else view("off", "Get a notification when a decision or approval is waiting.");
    } catch (e) { console.warn("alerts:", e); view("hint", "Alerts can't start in this browser right now. Reopen the app to try again."); }
  }
  async function turnOn() {
    const btn = document.getElementById("alOn");
    if (btn) btn.disabled = true;
    try {
      // Permission must be requested straight from the tap, before any slow await.
      const perm = await Notification.requestPermission();
      if (perm !== "granted") { say("Alerts not allowed"); return refresh(); }
      const r = await reg();
      const k = await (await fetch("/api/push/key", { cache: "no-store" })).json();
      const sub = (await r.pushManager.getSubscription()) || (await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(k.publicKey) }));
      const o = sub.toJSON();
      const res = await j("/api/push/subscribe", { subscription: { endpoint: o.endpoint, keys: o.keys } });
      if (!res.ok) throw new Error(res.error || `server ${res.status}`);
      say("Alerts on");
    } catch (e) { say(`Couldn't turn on alerts: ${e.message}`); }
    refresh();
  }
  async function turnOff() {
    try {
      const r = await reg();
      const sub = await r.pushManager.getSubscription();
      if (sub) { await j("/api/push/unsubscribe", { endpoint: sub.endpoint }); await sub.unsubscribe(); }
      say("Alerts off");
    } catch (e) { say(`Couldn't turn off: ${e.message}`); }
    refresh();
  }
  async function test() {
    const res = await j("/api/push/test");
    say(res.ok ? "Test sent" : res.error || `Test failed (${res.status})`);
  }
  refresh();
})();

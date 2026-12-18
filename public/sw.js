// Service worker: Web Push alerts, the Home Screen badge, and an offline copy of the app shell.
// Shell = page + scripts + icons, network first (always fresh when online), the saved copy only when the network fails.
// API calls are never cached here; the page keeps its own last summary for a fast start.
const SHELL = "orch-shell-v10";
const PRECACHE = ["/", "/app.js", "/news.js", "/news.css", "/handoffs.js", "/handoffs.css", "/push.js", "/theme-boot.js", "/manifest.webmanifest", "/icon-192.png", "/apple-touch-icon.png"];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(PRECACHE)).catch(() => {}).then(() => self.skipWaiting()));
});
self.addEventListener("activate", (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== SHELL) await caches.delete(k);
  await self.clients.claim();
})()));

self.addEventListener("fetch", (e) => {
  const req = e.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith("/api/")) return;
  e.respondWith((async () => {
    const key = req.mode === "navigate" ? "/" : req;
    try {
      const res = await fetch(req);
      if (res.ok) { const copy = res.clone(); caches.open(SHELL).then((c) => c.put(key, copy)).catch(() => {}); }
      return res;
    } catch (err) {
      const hit = await caches.match(key, { ignoreSearch: req.mode === "navigate" });
      if (hit) return hit;
      throw err;
    }
  })());
});

// alerts whose item is no longer waiting are closed. Our tags: d-<id> (decision), a-<id> (approval), h-<id> (hand-off), orch-batch,
// orch-test, orch-clear. `clear` = tags to close; `keep` (when given) = everything still waiting, so any other alert of
// ours is stale too. Other tags (none today) are left alone.
const OURS = /^(d-|a-|h-|orch-)/;
async function closeStale(clear, keep, extra) {
  const drop = new Set(Array.isArray(clear) ? clear.map(String) : []);
  const live = Array.isArray(keep) ? new Set(keep.map(String)) : null;
  let n = 0;
  for (const x of await self.registration.getNotifications()) {
    const t = x.tag || "";
    if (drop.has(t) || (extra && extra(t)) || (live && OURS.test(t) && /^(d|a)-/.test(t) && !live.has(t))) { x.close(); n++; }
  }
  return n;
}
const setBadge = (n) => (Number.isInteger(n) && self.navigator.setAppBadge ? (n > 0 ? self.navigator.setAppBadge(n) : self.navigator.clearAppBadge()) : Promise.resolve());

self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch {}
  const title = String(d.title || "Orchestrator").slice(0, 80);
  const show = (tag) => self.registration.showNotification(title, {
    body: String(d.body || "").slice(0, 160),
    tag,
    silent: d.type === "clear",
    icon: "/icon-192.png",
    badge: "/icon-192.png",
    data: { url: typeof d.url === "string" && d.url.startsWith("/") ? d.url : "/" },
  });
  e.waitUntil((async () => {
    if (d.type === "clear") {
      // Cleanup only: Safari requires a notification for every push, so show a quiet one and close it with the stale ones.
      await show("orch-clear").catch(() => {});
      await closeStale(d.clear, d.keep, (t) => t === "orch-clear").catch(() => {});
    } else {
      await closeStale(d.clear, d.keep, (t) => t === "orch-clear").catch(() => {});
      await show(String(d.tag || "orch").slice(0, 60)).catch(() => {});
    }
    // Home Screen icon badge = items waiting on you (iOS 16.4+ once alerts are allowed).
    await setBadge(d.badge).catch(() => {});
  })());
});

// The open page sends what is waiting on every update: alerts for anything else go (you are looking at the page, so the
// batch / test / cleanup notes go too).
self.addEventListener("message", (e) => {
  const m = e.data || {};
  if (m.type !== "sync" || !Array.isArray(m.keep)) return;
  e.waitUntil(Promise.all([closeStale([], m.keep, (t) => /^orch-/.test(t)), setBadge(m.badge)]).catch(() => {}));
});

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const target = e.notification.data?.url || "/";
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of all) {
      if (new URL(c.url).origin === self.location.origin) { await c.focus(); c.postMessage({ type: "open", url: target }); return; }
    }
    await self.clients.openWindow(target);
  })());
});

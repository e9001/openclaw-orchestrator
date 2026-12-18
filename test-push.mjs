// End-to-end Web Push check without a phone: node test-push.mjs
// Starts a throwaway orchestrator (fixture instead of the gateway, temp state dir) and a fake push service (self-signed https on
// loopback) that decrypts what the server sends (RFC 8291, aes128gcm). Checks: subscribe guards, test push content + VAPID header,
// one push per new decision/approval (and none for what was already there), batch summary, no command text, 410 drops the subscription.
// Needs openssl on the PATH: it makes a throwaway self-signed certificate for the fake push service.
import { createServer } from "node:https";
import { spawn, execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, existsSync, statSync } from "node:fs";
import { createECDH, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HERE = new URL(".", import.meta.url).pathname;
const OP = 18796, FP = 18797, ORIGIN = `http://127.0.0.1:${OP}`;
const dir = mkdtempSync(join(tmpdir(), "orch-push-"));
execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", join(dir, "pt.key"), "-out", join(dir, "pt.crt"), "-subj", "/CN=127.0.0.1", "-days", "1"], { stdio: "ignore" });
const fixture = join(dir, "fixture.json");
writeFileSync(fixture, JSON.stringify({ decisions: [{ id: "dec-1", question: "Old one" }], approvals: [] }));

const b64u = (b) => Buffer.from(b).toString("base64url");
const ecdh = createECDH("prime256v1"); ecdh.generateKeys();
const auth = randomBytes(16);
const keys = { p256dh: b64u(ecdh.getPublicKey()), auth: b64u(auth) };

function decrypt(body) {
  const salt = body.subarray(0, 16), idlen = body[20], asPub = body.subarray(21, 21 + idlen), data = body.subarray(21 + idlen);
  const secret = ecdh.computeSecret(asPub);
  const ikm = Buffer.from(hkdfSync("sha256", secret, auth, Buffer.concat([Buffer.from("WebPush: info\0"), ecdh.getPublicKey(), asPub]), 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(data.subarray(data.length - 16));
  const plain = Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
  return JSON.parse(plain.subarray(0, plain.lastIndexOf(2)).toString());
}

const got = [];
const fake = createServer({ key: readFileSync(join(dir, "pt.key")), cert: readFileSync(join(dir, "pt.crt")) }, (req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.url.startsWith("/gone")) { res.writeHead(410); return res.end(); }
    got.push({ url: req.url, vapid: /^vapid t=.+, k=.+/.test(String(req.headers.authorization || "")), enc: req.headers["content-encoding"], payload: decrypt(Buffer.concat(chunks)) });
    res.writeHead(201); res.end();
  });
}).listen(FP, "127.0.0.1");

const srv = spawn(process.execPath, [join(HERE, "server.mjs")], {
  env: { PATH: process.env.PATH, HOME: process.env.HOME, ORCH_PORT: String(OP), ORCH_ACCESS_LOG: join(dir, "access.log"), ORCH_ORIGINS: ORIGIN, ORCH_UI_BASE: "http://127.0.0.1:1", ORCH_STATE_DIR: dir,
    ORCH_PUSH_FIXTURE: fixture, ORCH_PUSH_SUBJECT: "https://orchestrator.test", ORCH_PUSH_EVERY_MS: "1500", ORCH_PUSH_CLEAR_GAP_MS: "1000", ORCH_DIGEST: "0", NODE_TLS_REJECT_UNAUTHORIZED: "0", ORCH_ALLOWED: "sam@example.com" },
  stdio: ["ignore", "inherit", "inherit"],
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const check = (name, ok, extra = "") => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${extra ? " " + extra : ""}`); if (!ok) bad++; };
const api = (path, { method = "POST", body, origin = ORIGIN, ct = "application/json", login = "sam@example.com" } = {}) =>
  fetch(ORIGIN + path, { method, headers: { ...(login ? { "tailscale-user-login": login } : {}), ...(origin ? { origin } : {}), ...(ct ? { "content-type": ct } : {}) }, ...(method === "POST" ? { body: JSON.stringify(body || {}) } : {}) });

try {
  for (let i = 0; i < 40; i++) { try { if ((await fetch(`${ORIGIN}/healthz`)).ok) break; } catch {} await sleep(250); }
  const key = await (await api("/api/push/key", { method: "GET" })).json();
  check("public key served", typeof key.publicKey === "string" && key.publicKey.length > 60);
  check("private key not in reply", !JSON.stringify(key).includes("privateKey"));
  const vf = join(dir, "vapid.json");
  check("vapid.json is 0600", existsSync(vf) && (statSync(vf).mode & 0o777) === 0o600);
  check("no login -> 403", (await api("/api/push/key", { method: "GET", login: null })).status === 403);
  check("wrong login -> 403", (await api("/api/push/subscribe", { login: "dana@example.com", body: {} })).status === 403);
  check("wrong origin -> 403", (await api("/api/push/subscribe", { origin: "https://evil.example", body: {} })).status === 403);
  check("form content-type -> 403", (await api("/api/push/subscribe", { ct: "application/x-www-form-urlencoded", body: {} })).status === 403);
  check("bad subscription -> 400", (await api("/api/push/subscribe", { body: { subscription: { endpoint: "http://x", keys } } })).status === 400);
  check("subscribe ok", (await api("/api/push/subscribe", { body: { subscription: { endpoint: `https://127.0.0.1:${FP}/ok`, keys } } })).status === 200);
  const sf = join(dir, "push-subs.json");
  check("push-subs.json is 0600", existsSync(sf) && (statSync(sf).mode & 0o777) === 0o600);
  const t = await api("/api/push/test");
  check("test push accepted", t.status === 200);
  await sleep(300);
  check("test push decrypts, VAPID header, aes128gcm", got.length === 1 && got[0].vapid && got[0].enc === "aes128gcm" && got[0].payload.body === "Test alert. It works.", JSON.stringify(got[0]?.payload));

  // baseline run recorded dec-1 silently; now new ids
  await sleep(2200);
  check("no push for what was already there", got.length === 1);
  writeFileSync(fixture, JSON.stringify({ decisions: [{ id: "dec-1", question: "Old one" }, { id: "dec-2", question: "Q".repeat(300) }], approvals: [{ id: "ap-1", title: "rm -rf /secret", request: { command: "rm -rf /secret" } }] }));
  await sleep(4000);
  const pl = got.slice(1).map((g) => g.payload);
  const d2 = pl.find((p) => p.title === "Decision dec-2"), a1 = pl.find((p) => /^Approve\?/.test(p.title));
  check("one push for the new decision, question cut to 120", !!d2 && d2.body.length === 120, d2 ? `len=${d2.body.length}` : "");
  check("one push for the new approval, no command text", !!a1 && !JSON.stringify(pl).includes("secret"), JSON.stringify(a1));
  check("exactly two new pushes", pl.length === 2, `got ${pl.length}`);
  await sleep(2500);
  check("no repeat on the next poll", got.length === 3);

  writeFileSync(fixture, JSON.stringify({ decisions: [{ id: "dec-1" }, { id: "dec-2" }, ...[3, 4, 5, 6].map((n) => ({ id: `dec-${n}`, question: "x" }))], approvals: [{ id: "ap-1" }] }));
  await sleep(3500);
  const batch = got.slice(3).map((g) => g.payload);
  check("4 new at once -> one summary push", batch.length === 1 && /^4 items waiting/.test(batch[0].title), JSON.stringify(batch.map((b) => b.title)));

  // answered / resolved items -> one cleanup push that closes their alerts and says what is still waiting.
  writeFileSync(fixture, JSON.stringify({ decisions: [{ id: "dec-1" }, ...[3, 4, 5, 6].map((n) => ({ id: `dec-${n}`, question: "x" }))], approvals: [] }));
  await sleep(3500);
  const cl = got.slice(4).map((g) => g.payload);
  const c1 = cl.find((p) => p.type === "clear");
  check("handled items -> one clear push", cl.length === 1 && !!c1, JSON.stringify(cl));
  check("clear names the handled alerts", !!c1 && c1.clear.includes("d-dec-2") && c1.clear.includes("a-ap-1") && !c1.clear.includes("d-dec-3"), JSON.stringify(c1?.clear));
  check("clear keeps what is still waiting + badge", !!c1 && c1.keep.includes("d-dec-3") && c1.badge === 5 && c1.tag === "orch-clear");
  await sleep(3000);
  check("no repeat clear", got.length === 5, `got ${got.length}`);
  writeFileSync(fixture, JSON.stringify({ decisions: [{ id: "dec-1" }, { id: "dec-7", question: "new" }], approvals: [] }));
  await sleep(3500);
  const n7 = got.slice(5).map((g) => g.payload);
  check("new alert carries keep + clear of the handled ones", n7.length === 1 && n7[0].title === "Decision dec-7" && n7[0].keep.includes("d-dec-7") && n7[0].clear.includes("d-dec-3") && n7[0].clear.includes("orch-batch"), JSON.stringify(n7));

  // Hand-offs: the first list seen only records what is there; a new one gets an alert with its title, never the command.
  const base = { decisions: [{ id: "dec-1" }, { id: "dec-7" }], approvals: [] };
  writeFileSync(fixture, JSON.stringify({ ...base, handoffs: [{ id: "ho-1", title: "Old hand-off" }] }));
  await sleep(3500);
  check("no push for hand-offs already there", got.length === 6, `got ${got.length}`);
  writeFileSync(fixture, JSON.stringify({ ...base, handoffs: [{ id: "ho-1", title: "Old hand-off" }, { id: "ho-2", title: "Enable the timer", command: "systemctl --user enable secret.timer" }] }));
  await sleep(3500);
  const h2 = got.slice(6).map((g) => g.payload);
  check("one push for the new hand-off, no command", h2.length === 1 && h2[0].title === "Hand-off ho-2" && h2[0].tag === "h-ho-2" && h2[0].url === "/#h/ho-2" && h2[0].keep.includes("h-ho-1") && !JSON.stringify(h2).includes("secret"), JSON.stringify(h2));
  writeFileSync(fixture, JSON.stringify(base));
  await sleep(3500);
  check("hand-off source missing -> its alerts are kept", got.length === 7, `got ${got.length}`);
  writeFileSync(fixture, JSON.stringify({ ...base, handoffs: [{ id: "ho-1", title: "Old hand-off" }] }));
  await sleep(3500);
  const hc = got.slice(7).map((g) => g.payload);
  check("answered hand-off -> its alert is cleared", hc.length === 1 && hc[0].type === "clear" && hc[0].clear.includes("h-ho-2") && hc[0].keep.includes("h-ho-1"), JSON.stringify(hc));

  check("subscribe a dead endpoint", (await api("/api/push/subscribe", { body: { subscription: { endpoint: `https://127.0.0.1:${FP}/gone`, keys } } })).status === 200);
  await api("/api/push/test"); // rate limit may refuse: wait and retry
  await sleep(10_500);
  await api("/api/push/test");
  await sleep(500);
  const subs = JSON.parse(readFileSync(sf, "utf8"));
  check("410 drops the subscription, live one stays", subs.length === 1 && subs[0].endpoint.endsWith("/ok"), `subs=${subs.length}`);
  check("test endpoint rate-limited", (await api("/api/push/test")).status === 429);
} finally {
  srv.kill();
  fake.close();
}
console.log(bad ? `${bad} FAILED` : "all passed");
process.exit(bad ? 1 : 0);

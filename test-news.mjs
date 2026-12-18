// Offline checks of lib/news.js.
import assert from "node:assert/strict";
import { DIGEST_VERSION, digestPrompt, sessionItems, plainOutcome, plainDetail, decisionItems, buildDays, digestInput, cleanDigest, dayKey, parseDigest } from "./lib/news.js";

const TZ = "America/Los_Angeles";
const now = Date.parse("2026-12-07T21:00:00Z");
assert.ok(plainOutcome("x".repeat(300)).length <= 140);
assert.equal(plainOutcome("Done: **Calls** ring again, see https://x.example/z ([PR](https://x.example))"), "Calls ring again, see (PR)");
assert.equal(plainDetail("Done:\n- [x] **Calls** ring\n- Next step https://a.example"), "Calls ring. Next step.");

const decs = decisionItems([{ id: "dec-1", question: "Ship it?", answer: "yes", reason: "Tests pass. https://x.example", answeredAt: "2026-12-07T05:00:00Z" }], { now });
assert.equal(decs[0].reason, "Tests pass.");
assert.equal(dayKey(decs[0].at, TZ), "2026-12-06"); // 05:00 UTC is still the evening before in Pacific time

const K = (u) => `agent:main:dashboard:${u}`;
const at = now - 3600_000;
const sr = [
  { key: K("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), label: "Tidy the desk notes", archivedAt: at - 1000, archiveReason: "manual", activitySummary: { text: "Notes tidied. Then more words follow." } },
  { key: K("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"), label: "Tidy the desk notes", archivedAt: at - 1000 },
  { key: K("99999999-0000-0000-0000-000000000001"), label: "Long recap", archivedAt: at - 2000, goal: { objective: "Check the thing" }, activitySummary: { text: "x".repeat(400) } },
  { key: K("99999999-0000-0000-0000-000000000002"), label: "Objective only", archivedAt: at - 3000, goal: { objective: "Check the other thing" } },
  { key: K("99999999-0000-0000-0000-000000000003"), label: "Bare", archivedAt: at - 4000 },
  { key: K("99999999-0000-0000-0000-000000000004"), label: "Too old", archivedAt: now - 20 * 86_400_000 },
];
const si = sessionItems(sr, { now, urlOf: (k) => `https://ui.example/s/${k.split(":").pop()}` });
assert.deepEqual(si.map((s) => s.id.slice(-2)), ["ee", "01", "02", "03"]); // deduped, old one dropped, newest first
assert.equal(si[0].kind, "session");
assert.equal(si[0].asked, "Tidy the desk notes");
assert.equal(si[0].done, "Notes tidied.");
assert.equal(si[0].url, "https://ui.example/s/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee");
assert.ok(si[1].done.length <= 160 && si[1].done.endsWith("…"));
assert.equal(si[2].done, "Check the other thing"); // no recap -> goal objective
assert.equal(si[3].done, "Archived");
assert.equal(sessionItems(sr.slice(0, 1), { now })[0].url, "");
const rt = sessionItems(["Test A (question)", "Test chat, ignorable", "scratch pad", "Owner identity probe", "Testing plan rollout"]
  .map((label, i) => ({ key: K(`r${i}`), label, archivedAt: at })), { now });
assert.deepEqual(rt.map((s) => s.routine), [true, true, true, true, false]);

const approvals = [
  { at: Date.parse("2026-12-07T18:00:00Z"), outcome: "allowed", text: "Pushed acme-bot branch" },
  { at: Date.parse("2026-12-07T17:00:00Z"), outcome: "allowed", text: "Pushed acme-bot branch" },
  { at: Date.parse("2026-12-07T16:00:00Z"), outcome: "denied", text: "Deletes files" }];
const days = buildDays({ sessions: si, decisions: decs, approvals }, { now, tz: TZ });
assert.equal(days.length, 7);
assert.equal(days[0].day, "2026-12-07");
assert.deepEqual([days[0].sessions.length, days[0].approvals.allowed, days[0].approvals.denied, days[1].decisions.length], [4, 2, 1, 1]);
const inp = digestInput({ ...days[0], sessions: [{ asked: "Tidy notes", done: "Done.", routine: false }, { asked: "Test chat", done: "x", routine: true }], decisions: [{ id: "dec-2", text: "Ship it?", answer: "Yes", reason: "Tests pass." }] });
assert.ok(inp.includes("Session finished: Tidy notes -> Done.") && !inp.includes("Test chat"));
assert.ok(inp.includes("Decided dec-2: Ship it? -> Yes (why: Tests pass.)") && inp.includes("Approval allowed: Pushed acme-bot branch (x2)") && inp.includes("Approval denied: Deletes files") && !inp.includes("http"));
assert.equal(digestInput(days[3]), "");
assert.equal(typeof DIGEST_VERSION, "number");
assert.ok(/3 to 5 short/.test(digestPrompt("today", "x")));
assert.equal(cleanDigest("Summary: **Calls** ring again https://x.example and the day view shipped."), "Calls ring again and the day view shipped.");
assert.equal(cleanDigest("ok"), "");
assert.equal(cleanDigest("Error: the model is unavailable right now, try later."), "");
assert.deepEqual(parseDigest("Plain sentence recap that is long enough."), { text: "Plain sentence recap that is long enough." });
assert.equal(parseDigest("no"), null);
console.log("news: offline checks pass");

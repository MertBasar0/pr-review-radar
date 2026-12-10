import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { inspectRoboChatForReuse, releaseRoboChatForReuse } from "../scripts/robo-chat-reuse.mjs";
import { acquireFileLock, atomicRecord, readRecord } from "../scripts/state-files.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-reuse-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const targetId = "robo-saved", repo = "example/project", issueNumber = 42;
  const file = path.join(root, "state", "robo-work", "example+project+42.json");
  const row = { targetId, repo, title: repo + "#42 · Old task", requestId: "radar-work-123",
    handoffId: "handoff-x", turnId: "turn-x", turnKey: "idem-x", dispatchState: "uncertain",
    publisher: "local", mode: "implement", kind: "continue", prState: "uncertain_in_flight" };
  const card = { targetId, repo, issueNumber, requestId: row.requestId, handoffId: row.handoffId,
    turnId: row.turnId, storeKey: "store", phase: "uncertain", canRevise: false };
  await atomicRecord(file, card);
  const f = { row, rows: [row], file, card, root, calls: [], seen: { health: "ready", draft: "empty", busy: false, state: "absent" } };
  const runtime = { storeKey: "store", targets: { [targetId]: { targetId, sessionUrl: "https://example.org/chat/roboclaw/x",
    transport: "browser", agentId: "roboclaw" } },
    readActiveRoboTurns: () => f.rows,
    observeRoboTurnForReuse: async () => { f.calls.push("observe"); return f.seen; },
    closeStaleRoboTurn: (current, reason) => {
      f.calls.push("abort");
      assert.equal(current.handoffId, row.handoffId);
      assert.equal(current.turnId, row.turnId);
      assert.equal(current.dispatchState, row.dispatchState);
      assert.match(reason, /yerel takibi/);
      f.rows = [];
      return true;
    },
  };
  return Object.assign(f, { runtime, inspect: () => inspectRoboChatForReuse(root, targetId, runtime),
    release: (handoffId = row.handoffId, turnId = row.turnId) => releaseRoboChatForReuse(root, targetId, handoffId, turnId, runtime) });
}

test("a fresh or settled chat has no local blocker and inspection never contacts Chrome", async t => {
  const f = await fixture(t);
  f.rows = [];
  assert.equal((await f.inspect()).state, "available");
  delete f.runtime.readActiveRoboTurns;
  f.runtime.bridgeDbPath = path.join(f.root, "not-created.sqlite");
  assert.equal((await f.inspect()).state, "available");
  assert.deepEqual(f.calls, []);
});

test("inspect identifies the old issue; explicit release only closes its pinned local turn", async t => {
  const f = await fixture(t);
  const info = await f.inspect();
  assert.equal(info.state, "blocked");
  assert.equal(info.canRelease, true);
  assert.equal(info.previousIssue, 42);
  assert.equal(info.previousRepo, "example/project");
  assert.deepEqual(f.calls, []);
  await assert.rejects(f.release("some-other-job"), { code: "ROBO_CHAT_CHANGED" });
  await assert.rejects(f.release(f.row.handoffId, "another-turn"), { code: "ROBO_CHAT_CHANGED" });
  assert.deepEqual(f.calls, []);
  const done = await f.release();
  assert.deepEqual(f.calls, ["observe", "abort"]);
  assert.equal(done.state, "available");
  assert.equal(done.released, true);
  const old = await readRecord(f.file);
  assert.equal(old.handoffId, f.card.handoffId);
  assert.equal(old.dispatchState, "aborted");
});

test("a finalized reply stays on the old handoff even if its original request scrolled out", async t => {
  const f = await fixture(t);
  for (const seen of [{ state: "completed" }, { state: "absent", markedReply: true }]) {
    f.seen = { ...f.seen, ...seen };
    await assert.rejects(f.release(), err => err.code === "ROBO_CHAT_REPLY_READY" &&
      /#42/.test(err.message) && /Gönderimi ve takibi sürdür/.test(err.message));
  }
  assert.equal(f.calls.includes("abort"), false);
  assert.deepEqual(await readRecord(f.file), f.card);
});

test("an active owner, publication, saved reply, or ambiguous owner cannot be released", async t => {
  const f = await fixture(t);
  const lock = await acquireFileLock(f.file + ".writers", 0);
  try { await assert.rejects(f.release(), { code: "ROBO_CHAT_BUSY" }); }
  finally { await lock.release(); }
  for (const patch of [{ savedReply: true }, { attempted: true }, { publisher: "remote_gated" }, { dispatchState: "dispatch_pending" },
    { prUrl: "https://example.org/pr" }, { targetId: "alias" }, { kind: "authorize_publish" }]) {
    f.rows = [{ ...f.row, ...patch }];
    assert.equal((await f.inspect()).canRelease, false);
    await assert.rejects(f.release(), { code: "ROBO_CHAT_PROTECTED" });
  }
  f.rows = [f.row, { ...f.row, handoffId: "different" }];
  assert.equal((await f.inspect()).state, "protected");
  f.rows = [f.row];
  await atomicRecord(f.file, { ...f.card, operatorPublication: { phase: "sent" } });
  await assert.rejects(f.release(), { code: "ROBO_CHAT_PROTECTED" });
  assert.deepEqual(f.calls, []);
});

test("a draft, running or unreadable page, and a changed owner survive a release attempt", async t => {
  const f = await fixture(t);
  for (const patch of [{ busy: true }, { draft: "text" }, { draft: "request" }, { state: "running" },
    { state: "pending" }, { state: "uncertain" }, { pending: true }, { health: "offline" }]) {
    f.seen = { busy: false, health: "ready", draft: "empty", state: "absent", ...patch };
    await assert.rejects(f.release(), { code: patch.health ? "ROBO_CHAT_UNREADABLE" : "ROBO_CHAT_BUSY" });
  }
  f.runtime.observeRoboTurnForReuse = () => {
    f.rows = [{ ...f.row, turnId: "replacement" }];
    return { busy: false, health: "ready", draft: "empty", state: "absent" };
  };
  await assert.rejects(f.release(), { code: "ROBO_CHAT_CHANGED" });
  assert.equal(f.calls.includes("abort"), false);
  assert.deepEqual(await readRecord(f.file), f.card);
});

test("a later manual exchange permits releasing an idle old turn, unless a new checkpoint wins the CAS", async t => {
  const f = await fixture(t);
  f.seen = { ...f.seen, state: "uncertain", laterFinished: true };
  const close = f.runtime.closeStaleRoboTurn;
  f.runtime.closeStaleRoboTurn = () => false;
  await assert.rejects(f.release(), { code: "ROBO_CHAT_CHANGED" });
  assert.deepEqual(await readRecord(f.file), f.card);
  f.runtime.closeStaleRoboTurn = close;
  assert.equal((await f.release()).released, true);
});

test("SQLite lookup follows literal, renamed and canonical session keys, excludes other chats and terminal handoffs", async t => {
  const f = await fixture(t);
  const target = f.runtime.targets[f.row.targetId];
  const prefix = "https://example.org/chat/roboclaw";
  const id = "a".repeat(32);
  target.sessionUrl = prefix + "/renamed-" + id;
  delete f.runtime.readActiveRoboTurns;
  f.runtime.entry = path.join(f.root, "index.js");
  f.runtime.bridgeDbPath = path.join(f.root, "test.sqlite");
  await fs.writeFile(path.join(f.root, "package.json"), '{"type":"module"}');
  // The real URL parser belongs to Clawhandoff. This fixture models its UUID route.
  await fs.writeFile(path.join(f.root, "config.js"), [
    "const id = url => /^https:\\/\\/example\\.org\\/chat\\/roboclaw\\/(?:[a-z]+-)?([a-f0-9]{32})$/.exec(url)?.[1];",
    "export const parseBrowserSessionRoute = url => id(url) ? {identity: 'https://example.org/chat/roboclaw#'+id(url)} : null;",
    "export const sameBrowserSessionUrl = (a,b) => !!id(a) && id(a) === id(b);",
  ].join("\n"));
  const db = new DatabaseSync(f.runtime.bridgeDbPath);
  try {
    db.exec(`CREATE TABLE handoff_sessions(handoff_id, request_id, repo_id, title, target_id, remote_session_key, publisher_owner, mode, lifecycle_status);
      CREATE TABLE handoff_turns(handoff_id, turn_id, kind, dispatch_state, idempotency_key, run_id, raw_reply_text, reported_json, turn_number);
      CREATE TABLE publication_ledger(handoff_id, pr_state, pr_url);`);
    db.prepare("INSERT INTO handoff_sessions VALUES(?,?,?,?,?,?,?,?,?)").run(f.row.handoffId, f.row.requestId,
      f.row.repo, f.row.title, f.row.targetId, null, f.row.publisher, f.row.mode, "uncertain");
    db.prepare("INSERT INTO handoff_turns VALUES(?,?,?,?,?,NULL,NULL,NULL,?)").run(f.row.handoffId,
      "older", "initial", "settled", "idem-old", 1);
    db.prepare("INSERT INTO handoff_turns VALUES(?,?,?,?,?,NULL,NULL,NULL,?)").run(f.row.handoffId,
      f.row.turnId, "continue", "uncertain", f.row.turnKey, 2);
    const update = db.prepare("UPDATE handoff_sessions SET remote_session_key=?");
    for (const key of [target.sessionUrl, prefix + "/" + id, prefix + "#" + id]) {
      update.run("browser:" + key);
      const info = await f.inspect();
      assert.equal(info.state, "blocked");
      assert.equal(info.turnId, f.row.turnId);
    }
    update.run("browser:" + prefix + "/" + "b".repeat(32));
    assert.equal((await f.inspect()).state, "available");
    update.run("browser:" + target.sessionUrl);
    db.exec("UPDATE handoff_sessions SET lifecycle_status='settled'");
    assert.equal((await f.inspect()).state, "available");
  } finally { db.close(); }
});

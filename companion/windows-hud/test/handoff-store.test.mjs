import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  acquireIssueLock,
  atomicRecord,
  listSessions,
  mergeSession,
  readRecord,
} from "../scripts/handoff-store.mjs";

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "radar-state-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}
test("a stopped monitor stays paused until an explicit read observes a closed turn", async (t) => {
  const dir = await setup(t);
  await mergeSession(dir, 1, {
    repo: "org/base",
    phase: "stopped",
    requestId: "r",
    handoffId: "h",
    turnId: "a",
  });
  const owner = { expectedHandoffId: "h", expectedRequestId: "r" };
  const active = { phase: "running", dispatchState: "dispatched", turnId: "a", summary: "active" };
  assert.equal((await mergeSession(dir, 1, active, owner)).summary, undefined);
  assert.equal(
    (await mergeSession(dir, 1, active, { ...owner, operatorSnapshot: true })).phase,
    "stopped",
  );
  const done = { phase: "settled", dispatchState: "settled", turnId: "a", replyFile: "saved.json" };
  assert.equal(
    (await mergeSession(dir, 1, done, { ...owner, operatorSnapshot: true })).replyFile,
    "saved.json",
  );
});
test("concurrent independent completions appear in the canonical projection and compatibility index", async (t) => {
  const dir = await setup(t);
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      mergeSession(dir, i + 1, {
        repo: "org/base",
        requestId: "r" + i,
        handoffId: "h" + i,
        phase: "settled",
      }),
    ),
  );
  assert.equal((await listSessions(dir)).length, 10);
  assert.equal((await readRecord(path.join(dir, "active-sessions.json"))).length, 10);
});
test("old PowerShell BOM records survive updates; other repository or stale identity cannot write", async (t) => {
  const dir = await setup(t),
    file = path.join(dir, "session-issue-1.json");
  const before = {
    repo: "org/base",
    issueNumber: 1,
    requestId: "r1",
    handoffId: "h1",
    prNumber: 5,
    turnNumber: 4,
    replyFile: "prior",
    headSha: "old",
  };
  await fs.writeFile(file, "\uFEFF" + JSON.stringify(before));
  await assert.rejects(mergeSession(dir, 1, { repo: "org/other", headSha: "other" }), /Repository/);
  await assert.rejects(mergeSession(dir, 1, { repo: "org/base", turnNumber: 3 }), /Older/);
  await assert.rejects(
    mergeSession(
      dir,
      1,
      { repo: "org/base", requestId: "r2", handoffId: null },
      { replaceRequestId: true, expectedHandoffId: "h1", expectedRequestId: "wrong" },
    ),
    /ownership/,
  );
  const row = await mergeSession(
    dir,
    1,
    { repo: "org/base", requestId: "r2", handoffId: null, phase: "starting" },
    { replaceRequestId: true, expectedHandoffId: "h1", expectedRequestId: "r1", newTurn: true },
  );
  assert.equal(row.prNumber, 5);
  assert.equal(row.replyFile, undefined);
  assert.equal(row.headSha, undefined);
  await assert.rejects(
    mergeSession(dir, 1, { repo: "org/base", requestId: "r1", headSha: "late" }),
    /identity/,
  );
});
test("same issue actions serialize; another issue remains available", async (t) => {
  const dir = await setup(t),
    one = await acquireIssueLock(dir, 1);
  try {
    assert.equal((await acquireIssueLock(dir, 1)).acquired, false);
    const other = await acquireIssueLock(dir, 2);
    assert.equal(other.acquired, true);
    await other.release();
  } finally {
    await one.release();
  }
  const next = await acquireIssueLock(dir, 1);
  assert.equal(next.acquired, true);
  await next.release();
});
test("an index-only legacy session keeps its repository and PR ownership", async (t) => {
  const dir = await setup(t);
  await atomicRecord(path.join(dir, "active-sessions.json"), [
    {
      issueNumber: 7,
      repo: "org/one",
      requestId: "r",
      handoffId: "h",
      prNumber: 88,
      prUrl: "https://github.com/org/one/pull/88",
      remainingTurnBudget: 0,
      maxTurns: 8,
    },
  ]);
  const [legacy] = await listSessions(dir);
  assert.equal(legacy.remainingTurnBudget, null);
  assert.equal(legacy.maxTurns, null);
  await assert.rejects(mergeSession(dir, 7, { repo: "org/two", requestId: "new" }), /Repository/);
  assert.equal((await mergeSession(dir, 7, { repo: "org/one", phase: "settled" })).prNumber, 88);
});

test("renewal atomically switches both confirmed identities and preserves the existing PR", async (t) => {
  const dir = await setup(t),
    old = {
      repo: "org/base",
      requestId: "old-r",
      handoffId: "old-h",
      turnId: "old-t",
      prNumber: 42,
      phase: "failed",
    };
  await mergeSession(dir, 2, old);
  const options = {
    replaceRequestId: true,
    newTurn: true,
    expectedRequestId: "old-r",
    expectedHandoffId: "old-h",
    expectedTurnId: "old-t",
  };
  await assert.rejects(
    mergeSession(dir, 2, { requestId: "new-r", handoffId: "old-h" }, options),
    /Renewal ownership/,
  );
  const row = await mergeSession(
    dir,
    2,
    { requestId: "new-r", handoffId: "new-h", turnId: "new-t", phase: "running" },
    options,
  );
  assert.equal(row.prNumber, 42);
  assert.equal(row.handoffId, "new-h");
  assert.equal(row.turnId, "new-t");
  await assert.rejects(
    mergeSession(dir, 2, { phase: "failed", requestId: "old-r", handoffId: "old-h" }),
    /identity/,
  );
});

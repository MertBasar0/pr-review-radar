import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { workerAcknowledgedLaunch } from "../scripts/handoff-launcher.mjs";
import { runWorker } from "../scripts/handoff-session-worker.mjs";
import { listSessions } from "../scripts/handoff-store.mjs";

test("a live worker can acknowledge the matching launch before the bridge issues a handoff ID", () => {
  const status = {requestId: "new", phase: "running", workerPid: 19};
  const worker = {exitCode: null, signalCode: null};
  assert.equal(workerAcknowledgedLaunch(status, "new", worker), true);
  for (const update of [{requestId:"old"}, {phase:"failed"}, {phase:"starting"}, {workerPid:undefined}]) {
    assert.equal(workerAcknowledgedLaunch({...status, ...update}, "new", worker), false);
  }
  assert.equal(workerAcknowledgedLaunch(null, "new", worker), false);
  assert.equal(workerAcknowledgedLaunch(status, "new", {...worker, exitCode:1}), false);
  assert.equal(workerAcknowledgedLaunch(status, "new", {...worker, signalCode:"SIGTERM"}), false);
});

test("replaying a local job keeps the operator's launch time, including after an interrupted first write", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "radar-local-job-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const job = {
    repo: "fixture/upstream", issueNumber: 7, targetId: "fixture",
    statusFile: path.join(dir, "session-issue-7.json"),
    clawhandoffEntry: path.join(dir, "unavailable-bridge.mjs"),
    envelope: { requestId: "original-request" },
    requestedAt: "2026-11-27T07:07:47.950Z",
  };
  await assert.rejects(runWorker(job), { code: "ERR_MODULE_NOT_FOUND" });
  const [original] = await listSessions(dir);
  assert.equal(original.requestedAt, job.requestedAt);
  assert.ok(original.startedAt);
  await assert.rejects(runWorker({ ...job, requestedAt: "2026-11-28T10:00:00.000Z" }), { code: "ERR_MODULE_NOT_FOUND" });
  const [retried] = await listSessions(dir);
  assert.equal(retried.requestedAt, original.requestedAt);
  assert.equal(retried.startedAt, original.startedAt);
});

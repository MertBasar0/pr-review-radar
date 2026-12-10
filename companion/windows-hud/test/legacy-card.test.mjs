import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { runWorker } from "../scripts/handoff-session-worker.mjs";

const exec = promisify(execFile);
const entry = (name) => fileURLToPath(new URL("../scripts/" + name, import.meta.url));
test("legacy issue card inspects one durable turn and exposes both drafts without contacting an agent", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-legacy-card-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, "state", "handoffs");
  await fs.mkdir(dir, { recursive: true });
  const sessionFile = path.join(dir, "session-issue-201468.json");
  const jobFile = path.join(dir, "job-issue-201468.json");
  const bridgeFile = path.join(root, "offline-bridge.mjs");
  const session = {
    repo: "fixture/upstream",
    issueNumber: 201468,
    prNumber: 201741,
    requestId: "old-request",
    handoffId: "old-handoff",
    phase: "failed",
    remainingTurnBudget: 0,
    maxTurns: 8,
  };
  const drafts = [
    { kind: "pr_comment", target: 201741, body: "Here is the verification evidence." },
    { kind: "issue_comment", target: 201468, body: "The pull request is ready for review." },
  ];
  const rawReplyText =
    "Verification completed.\n\u0060\u0060\u0060handoff-result\n" +
    JSON.stringify({ publications: drafts }) +
    "\n\u0060\u0060\u0060";
  const durable = {
    handoffId: session.handoffId,
    turnId: "recorded-turn",
    runId: "run",
    turnNumber: 8,
    lifecycleStatus: "waiting_on_orchestrator",
    dispatchState: "settled",
    rawReplyText,
    orchestratorDirective: { action: "WAIT", remainingTurnBudget: 0 },
  };
  await fs.writeFile(
    bridgeFile,
    "export class BridgeService { async inspectHandoff(){return " +
      JSON.stringify(durable) +
      ";} async continueHandoff({handoffId}){const old=await this.inspectHandoff();if(handoffId!==old.handoffId)throw Error('Wrong handoff');return {...old,turnId:'next-turn',turnNumber:9};} async close(){} }",
  );
  await fs.writeFile(sessionFile, JSON.stringify(session));
  await fs.writeFile(
    jobFile,
    JSON.stringify({
      repo: session.repo,
      issueNumber: session.issueNumber,
      targetId: "native-fixture",
      bridgeConfig: { targets: {} },
      statusFile: sessionFile,
      clawhandoffEntry: bridgeFile,
      envelope: { requestId: session.requestId },
    }),
  );
  const cli = async (file, ...args) => {
    const { stdout } = await exec(
      process.execPath,
      [entry(file), "--repo", session.repo, "--issue", "201468", ...args],
      {
        env: { ...process.env, OPENCLAW_RADAR_WORKSPACE: root },
        timeout: 20000,
        windowsHide: true,
      },
    );
    return JSON.parse(stdout);
  };
  for (let i = 0; i < 2; i++) {
    const result = await cli(
      "handoff-launcher.mjs",
      "--mode",
      "inspect-handoff",
      "--expected-handoff-id",
      session.handoffId,
    );
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.rawReplyText, rawReplyText);
    assert.equal(result.remainingTurnBudget, null);
    assert.equal(result.turnId, durable.turnId);
    const persisted = JSON.parse(await fs.readFile(sessionFile, "utf8"));
    assert.equal(persisted.prNumber, 201741);
    assert.equal(persisted.handoffId, session.handoffId);
    assert.equal(persisted.remainingTurnBudget, null);
    assert.equal(persisted.maxTurns, null);
    assert.equal(persisted.turnNumber, 8);
    assert.equal(
      JSON.parse(await fs.readFile(path.join(root, persisted.replyFile), "utf8")).rawReplyText,
      rawReplyText,
    );
  }
  const list = await cli("coordinator-actions.mjs", "--mode", "list-drafts");
  assert.deepEqual(
    list.drafts.map((x) => ({ kind: x.kind, target: x.target, body: x.body })),
    drafts,
  );
  await runWorker(JSON.parse(await fs.readFile(jobFile, "utf8")), {
    continueId: session.handoffId, message: "Follow up on the same PR.",
  });
  const next = JSON.parse(await fs.readFile(sessionFile, "utf8"));
  assert.equal(next.turnNumber, 9);
  assert.equal(next.handoffId, session.handoffId);
  assert.equal(next.requestId, session.requestId);
  assert.equal(next.prNumber, session.prNumber);
  assert.equal(next.remainingTurnBudget, null);
});

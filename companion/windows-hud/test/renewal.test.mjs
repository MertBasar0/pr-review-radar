import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const exec = promisify(execFile);
test("new renewals are declined and an interrupted legacy renewal reuses its saved request", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-renewal-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 120 }));
  const dir = path.join(root, "state", "handoffs");
  await fs.mkdir(dir, { recursive: true });
  const sessionFile = path.join(dir, "session-issue-1.json"),
    jobFile = path.join(dir, "job-issue-1.json");
  const bridgeFile = path.join(root, "fixture.mjs"),
    msg = path.join(root, "message.txt");
  const marker = path.join(root, "sent.json"),
    ended = path.join(root, "crashed");
  const original = {
    repo: "f/base",
    issueNumber: 1,
    prNumber: 21,
    requestId: "old-request",
    handoffId: "old-handoff",
    turnId: "closed-turn",
    turnNumber: 8,
    phase: "published",
    targetId: "native-acp",
    remainingTurnBudget: 0,
  };
  const old = {
    handoffId: original.handoffId,
    turnId: original.turnId,
    dispatchState: "settled",
    turnNumber: 8,
    lifecycleStatus: "waiting_on_orchestrator",
    orchestratorDirective: { action: "WAIT", remainingTurnBudget: null },
  };
  const sessionKey = "agent:local:issue-1";
  await fs.writeFile(
    bridgeFile,
    [
      'import fs from "node:fs";',
      "export class BridgeService {",
      'constructor(config){this.key=config.targets["native-acp"].args[1];}',
      "async inspectHandoff(){return " + JSON.stringify(old) + ";}",
      "result(n){return {handoffId:'new-handoff',turnId:'new-turn-'+n,runId:'r'+n,turnNumber:n,dispatchState:'settled',lifecycleStatus:'waiting_on_orchestrator',orchestratorDirective:{action:'WAIT',remainingTurnBudget:null}};}",
      "async startHandoff(args){const m=" +
        JSON.stringify(marker) +
        "; if(Object.hasOwn(args,'maxAutonomousTurns'))throw Error('Legacy job limit reached bridge'); const id=args.envelope.requestId;",
      "if(!fs.existsSync(m)){fs.writeFileSync(m,JSON.stringify({id,key:this.key})); fs.writeFileSync(" +
        JSON.stringify(ended) +
        ",'1'); process.exit(77);}",
      "if(JSON.parse(fs.readFileSync(m)).id!==id)throw Error('duplicate dispatch');return this.result(1);}",
      "async continueHandoff(a){if(a.handoffId!=='new-handoff'||!a.message.endsWith('continue locally')||!a.message.includes('full reply to the operator in English'))throw Error('wrong handoff or response language');return this.result(2);}",
      "async close(){} }",
    ].join("\n"),
  );
  const job = {
    repo: original.repo,
    issueNumber: 1,
    targetId: "native-acp",
    clawhandoffEntry: bridgeFile,
    statusFile: sessionFile,
    maxAutonomousTurns: 8,
    bridgeConfig: {
      targets: { "native-acp": { transport: "acp", args: ["--session", sessionKey] } },
    },
    envelope: { requestId: original.requestId, priorEvidence: [] },
  };
  await fs.writeFile(jobFile, JSON.stringify(job));
  const prefs = path.join(root, "state", "hud-prefs.json");
  await fs.writeFile(prefs, JSON.stringify({ lang: "tr" }));
  await fs.writeFile(sessionFile, JSON.stringify(original));
  await fs.writeFile(msg, "renew locally");
  const cli = async (mode, session, expectedError) => {
    const args = [
      fileURLToPath(new URL("../scripts/handoff-launcher.mjs", import.meta.url)),
      "--mode",
      mode,
      "--repo",
      session.repo,
      "--issue",
      "1",
      "--expected-handoff-id",
      session.handoffId,
      "--expected-request-id",
      session.requestId,
      "--expected-turn-id",
      session.turnId,
      "--prompt-file",
      msg,
    ];
    const { stdout } = await exec(process.execPath, args, {
      env: { ...process.env, OPENCLAW_RADAR_WORKSPACE: root, PR_REVIEW_RADAR_HUD_LANG: "" },
      windowsHide: true,
      timeout: 15000,
    }).catch(error => {
      if (expectedError && error.code === 1) return error;
      throw error;
    });
    const out = JSON.parse(stdout);
    assert.equal(out.ok, !expectedError, JSON.stringify(out));
    if (expectedError) assert.equal(out.code, expectedError);
    return out;
  };
  const wait = async (pred) => {
    for (let i = 0; i < 100; i++) {
      const value = await pred();
      if (value) return value;
      await delay(60);
    }
    throw Error(
      "Timed out waiting for the worker: " +
        (await fs.readFile(path.join(dir, "worker-issue-1.log"), "utf8").catch(() => "")),
    );
  };
  await cli("renew-handoff", original, "USE_CONTINUE");
  assert.equal(JSON.parse(await fs.readFile(jobFile, "utf8")).envelope.requestId, original.requestId);
  await assert.rejects(fs.access(marker), { code: "ENOENT" });
  // A pre-upgrade crash can leave the immutable generation file on disk
  // before the current job pointer is updated.
  const outcome = "renew locally";
  const requestId = "radar-renew-" + createHash("sha256")
    .update(JSON.stringify([original.handoffId, original.turnId, outcome]))
    .digest("hex").slice(0, 32);
  await fs.writeFile(path.join(dir, requestId + ".json"), JSON.stringify({
    ...job,
    previousHandoffId: original.handoffId,
    previousRequestId: original.requestId,
    envelope: { ...job.envelope, requestId, outcome,
      advisoryInstructions: [{ instruction: "Write the full reply to the operator in Turkish" }] },
  }));
  await cli("renew-handoff", original);
  await wait(() =>
    fs.access(ended).then(
      () => true,
      () => false,
    ),
  );
  assert.equal(JSON.parse(await fs.readFile(sessionFile, "utf8")).handoffId, original.handoffId);
  await fs.writeFile(prefs, JSON.stringify({ lang: "en" }));
  const retry = await cli("renew-handoff", original);
  const findTurn = async (n) => {
    const s = JSON.parse(await fs.readFile(sessionFile, "utf8"));
    return s.turnId === "new-turn-" + n && s;
  };
  const renewed = await wait(() => findTurn(1));
  assert.equal(renewed.prNumber, 21);
  assert.equal(renewed.requestId, retry.requestId);
  const frozen = JSON.parse(await fs.readFile(jobFile, "utf8")).envelope;
  assert.equal(frozen.outcome, "renew locally");
  assert.match(frozen.advisoryInstructions[0].instruction, /full reply to the operator in Turkish/);
  assert.deepEqual(JSON.parse(await fs.readFile(marker, "utf8")), {
    id: renewed.requestId,
    key: sessionKey,
  });
  await fs.writeFile(msg, "continue locally");
  await cli("continue", renewed);
  const next = await wait(() => findTurn(2));
  assert.equal(next.prNumber, 21);
  assert.equal(next.remainingTurnBudget, null);
});

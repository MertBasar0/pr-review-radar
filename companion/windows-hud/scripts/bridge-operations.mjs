import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { atomicRecord, readRecord } from "./handoff-store.mjs";

const execute = promisify(execFile);
const entry = fileURLToPath(import.meta.url);
const read = async (name) => JSON.parse((await fs.readFile(name, "utf8")).replace(/^\uFEFF/, ""));
const fail = (code, message) => ({ ok: false, code, message });

async function queryInRuntime(job, jobPath, command, toWslPath) {
  const encoded = Buffer.from(JSON.stringify(command)).toString("base64url");
  const wsl = process.platform === "win32" && job.targetId.startsWith("wsl-");
  const args = wsl
    ? [
        "-e",
        "bash",
        "-lc",
        'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; for d in "$HOME"/.ocm/envs/daily/.openclaw "$HOME"/.ocm/envs/*/.openclaw "$HOME"/.openclaw; do if [ -f "$d/openclaw.json" ]; then export OPENCLAW_STATE_DIR="$d"; break; fi; done; exec node "$@"',
        "radar",
        await toWslPath(entry),
        await toWslPath(jobPath),
        encoded,
      ]
    : [entry, jobPath, encoded];
  const { stdout } = await execute(wsl ? "wsl.exe" : process.execPath, args, {
    timeout: 300_000,
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
  return JSON.parse(stdout);
}

// Run inside the same Windows/WSL environment as the original bridge.
export async function operate(job, options, bridge, persist) {
  const id = options.expectedHandoffId;
  let result = await bridge.inspectHandoff({ handoffId: id });
  if (!result || result.handoffId !== id) return fail("SESSION_CHANGED", "Handoff changed.");
  if (options.expectedTurnId && result.turnId !== options.expectedTurnId) {
    return fail("TURN_CHANGED", "The selected turn changed. Refresh the card.");
  }
  if (options.mode === "check-pending-renewal") {
    const target = job.bridgeConfig.targets[job.targetId];
    const flags = target?.args || [];
    const at = flags.indexOf("--session");
    if (target?.transport !== "acp" || at < 0 || !flags[at + 1]) {
      return fail("NO_STABLE_SESSION", "This target does not provide a reusable ACP session key.");
    }
    if (
      !["failed", "settled"].includes(result.dispatchState) ||
      result.verificationPending
    ) {
      return fail(
        "TURN_ACTIVE",
        "The previous handoff must have a closed, verified turn before recovering its renewal.",
      );
    }
    return { ok: true, turnId: result.turnId };
  }
  if (options.mode !== "inspect-handoff" && !options.expectedTurnId) {
    return fail("TURN_REQUIRED", "Inspect this turn before taking action.");
  }
  if (options.mode === "retry-verification") {
    if (!result.verificationPending)
      return fail("NOT_PENDING", "No pending verification on this turn.");
    result = await bridge.retryVerification({ handoffId: id, turnId: result.turnId });
  } else if (options.mode === "reconcile-turn") {
    if (
      result.dispatchState !== "uncertain" ||
      !options.reason ||
      options.reason.trim().length < 10
    ) {
      return fail(
        "NOT_RECONCILABLE",
        "Select an uncertain turn and enter the reason for closing it.",
      );
    }
    result = await bridge.reconcileUncertainTurn({
      handoffId: id,
      expectedTurnId: result.turnId,
      reason: options.reason.trim(),
    });
  } else if (options.mode !== "inspect-handoff") {
    return fail("UNKNOWN_ACTION", "Unknown bridge operation.");
  }
  if (
    result.handoffId !== id ||
    (options.expectedTurnId && result.turnId !== options.expectedTurnId)
  ) {
    return fail("TURN_CHANGED", "The bridge result no longer belongs to this turn.");
  }
  // Persisting the local projection is independent of reading the remote agent.
  const saved = await persist(job, result, {
    expectedHandoffId: id,
    expectedRequestId: job.envelope.requestId,
    operatorSnapshot: true,
  });
  return {
    ok: true,
    mode: options.mode,
    handoffId: id,
    turnId: result.turnId,
    turnNumber: result.turnNumber,
    remainingTurnBudget: null,
    verificationPending: result.verificationPending,
    verificationError: result.verificationError,
    replyFile: saved?.replyFile,
    rawReplyText: options.mode === "inspect-handoff" ? result.rawReplyText : undefined,
    dispatchState: result.dispatchState,
  };
}

export async function runBridgeOperation(opts, deps) {
  const dir = path.join(deps.hudRoot, "state", "handoffs");
  if (!Number.isSafeInteger(opts.issue) || opts.issue < 1 || !opts.expectedHandoffId) {
    return fail("SESSION_REQUIRED", "Select the issue and its handoff.");
  }
  const lock = await deps.acquireIssueLaunchLock(dir, opts.issue);
  if (!lock.acquired) return fail("BUSY", "Another operation is active.");
  try {
    const file = path.join(dir, "job-issue-" + opts.issue + ".json");
    const job = await read(file);
    const s = await read(path.join(dir, "session-issue-" + opts.issue + ".json"));
    if (
      s.handoffId !== opts.expectedHandoffId ||
      (opts.expectedRequestId && opts.expectedRequestId !== s.requestId) ||
      s.issueNumber !== opts.issue ||
      job.issueNumber !== opts.issue ||
      s.repo?.toLowerCase() !== opts.repo?.toLowerCase() ||
      job.repo?.toLowerCase() !== s.repo?.toLowerCase()
    )
      return fail("SESSION_CHANGED", "Select the current work item.");
    const renewalRetry = opts.mode === "renew-handoff" && job.previousHandoffId === s.handoffId;
    if (!renewalRetry && s.requestId && job.envelope.requestId !== s.requestId) {
      return fail("SESSION_CHANGED", "Job and session refer to different requests.");
    }
    const command = {
      mode: opts.mode,
      expectedHandoffId: s.handoffId,
      expectedTurnId: opts.expectedTurnId,
    };
    if (opts.mode === "reconcile-turn") command.reason = await fs.readFile(opts.promptFile, "utf8");
    if (opts.mode !== "renew-handoff")
      return await queryInRuntime(job, file, command, deps.toWslPath);
    // Older releases could exit after recording a successor and before its first result.
    // Only replay that immutable request. All new instructions use continue on the same handoff.
    if (!opts.expectedTurnId) return fail("TURN_REQUIRED", "Select the turn that owns the pending renewal.");
    if (!opts.promptFile) return fail("USE_CONTINUE", "Send the instruction with continue on the existing handoff.");
    const prompt = (await fs.readFile(opts.promptFile, "utf8")).trim();
    if (!prompt) return fail("EMPTY_PROMPT", "Enter the original instruction for the pending renewal.");
    const requestId =
      "radar-renew-" +
      createHash("sha256")
        .update(JSON.stringify([s.handoffId, opts.expectedTurnId, prompt]))
        .digest("hex")
        .slice(0, 32);
    if (renewalRetry && job.envelope.requestId !== requestId)
      return fail("RENEWAL_PENDING", "The previous renewal is still pending.");
    const generationPath = path.join(dir, requestId + ".json");
    const saved = await readRecord(generationPath);
    if (!saved) return fail("USE_CONTINUE", "Send the instruction with continue on the existing handoff.");
    if (
      saved.previousHandoffId !== s.handoffId ||
      saved.previousRequestId !== s.requestId ||
      saved.issueNumber !== opts.issue ||
      saved.targetId !== job.targetId ||
      saved.repo !== s.repo ||
      saved.envelope?.requestId !== requestId ||
      saved.envelope.outcome !== prompt
    ) {
      return fail("SESSION_CHANGED", "The pending renewal belongs to another session.");
    }
    const old = await queryInRuntime(saved, generationPath, { ...command, mode: "check-pending-renewal" }, deps.toWslPath);
    if (!old.ok) return old;
    await atomicRecord(file, saved);
    await deps.spawnWorkerProcess({
      runtime: job.targetId.startsWith("wsl-") ? "wsl" : process.platform,
      jobFile: generationPath,
      workerLogFile: path.join(dir, "worker-issue-" + opts.issue + ".log"),
      issueNumber: opts.issue,
    });
    return { ok: true, mode: opts.mode, requestId, previousHandoffId: s.handoffId };
  } finally {
    await lock.release();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === entry) {
  try {
    const job = await read(process.argv[2]);
    const command = JSON.parse(Buffer.from(process.argv[3], "base64url").toString());
    const { BridgeService } = await import(pathToFileURL(job.clawhandoffEntry));
    const { persistWorkerResult } = await import("./handoff-session-worker.mjs");
    const bridge = new BridgeService(job.bridgeConfig);
    try {
      console.log(JSON.stringify(await operate(job, command, bridge, persistWorkerResult)));
    } finally {
      await bridge.close();
    }
  } catch (err) {
    console.log(JSON.stringify(fail(err.code || "BRIDGE_ERROR", err.message)));
  }
}

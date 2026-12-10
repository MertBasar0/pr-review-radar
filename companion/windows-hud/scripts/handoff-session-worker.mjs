#!/usr/bin/env node

import fs from "node:fs/promises";
import path from "node:path";
import { assertWorkWritable } from "./work-identity.mjs";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { mergeSession, readRecord } from "./handoff-store.mjs";
import { extractAgentRecommendation } from "./agent-guidance.mjs";

const readStatus = readRecord;

function safeSegment(value) {
  if (!value || !/^[\w.-]+$/.test(String(value)) || /^\.+$/.test(String(value))) {
    throw new Error("Invalid identity for a local reply.");
  }
  return String(value);
}

function getReplyPath(job, result) {
  const parts = job.repo.split("/");
  if (parts.length !== 2) throw new Error("Invalid repository for a local reply.");
  const turn = result.turnId || "turn-" + Number(result.turnNumber || 0);
  const relative = [
    "state",
    "handoffs",
    "turns",
    ...parts.map(safeSegment),
    safeSegment(job.issueNumber),
    safeSegment(result.handoffId),
    safeSegment(turn) + ".json",
  ].join("/");
  const root = path.resolve(path.dirname(job.statusFile), "../..");
  return { relative, absolute: path.join(root, relative) };
}

async function writeReply(file, answer) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = file + ".tmp-" + randomUUID();
  try {
    await fs.writeFile(temp, JSON.stringify(answer, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    for (let i = 0; ; i++) {
      try {
        await fs.rename(temp, file);
        break;
      } catch (error) {
        if (i >= 5 || !["EBUSY", "EPERM", "EACCES"].includes(error.code)) throw error;
        await delay(15 * 2 ** i);
      }
    }
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

export async function persistWorkerResult(job, result, options = {}) {
  if (!result.handoffId) throw new Error("Bridge response has no handoff identity.");
  const prior = await readStatus(job.statusFile);
  if (options.replaceRequestId) {
    if (
      prior?.handoffId !== options.expectedHandoffId ||
      prior?.requestId !== options.expectedRequestId ||
      result.handoffId === prior.handoffId ||
      !result.turnId ||
      !Number.isInteger(result.turnNumber) ||
      !result.lifecycleStatus ||
      !result.orchestratorDirective
    )
      throw new Error("Renewal result or ownership changed.");
  } else if (
    (options.expectedHandoffId && result.handoffId !== options.expectedHandoffId) ||
    (prior?.requestId && prior.requestId !== job.envelope.requestId) ||
    (prior?.handoffId && prior.handoffId !== result.handoffId)
  )
    throw new Error("Unexpected bridge handoff.");
  const directive = result.orchestratorDirective || {};
  const observed = result.observed || null;
  const pending = result.verificationPending === true;
  const raw = typeof result.rawReplyText === "string" ? result.rawReplyText : null;
  const sameTurn =
    prior?.handoffId === result.handoffId && !!result.turnId && prior.turnId === result.turnId;
  const status = result.lifecycleStatus;
  const phase = pending
    ? "verification_pending"
    : status === "uncertain"
      ? "uncertain"
      : status === "failed"
        ? "failed"
        : status === "aborted"
          ? "stopped"
          : status === "running" || directive.action === "POLL_ATTACH"
            ? "running"
            : prior?.prNumber
              ? "published"
              : "settled";
  const updatedAt = new Date().toISOString();
  const headSha = result.reported?.candidateCommitSha || observed?.observedHeadSha || null;
  const reply = getReplyPath(job, result);
  // Bridge supplies the reply for the exact durable turn. A shared gateway's last message
  // cannot establish this association, even when the session key and the timestamp match.
  let replyFile = sameTurn ? prior?.replyFile || null : null;
  if (raw || result.reported) {
    const rawReplyText =
      raw ?? (sameTurn && replyFile ? (await readStatus(reply.absolute))?.rawReplyText : null);
    await writeReply(reply.absolute, {
      version: 1,
      repo: job.repo,
      issueNumber: job.issueNumber,
      handoffId: result.handoffId,
      requestId: job.envelope.requestId,
      turnId: result.turnId || null,
      turnNumber: result.turnNumber,
      runId: result.runId,
      headSha,
      rawReplyText,
      recommendation: extractAgentRecommendation(rawReplyText),
      reported: result.reported || null,
      observed,
      verificationPending: pending,
      verificationError: result.verificationError || null,
      updatedAt,
    });
    replyFile = reply.relative;
  }
  const verificationNotes = Array.isArray(observed?.verificationNotes)
    ? observed.verificationNotes
    : [];
  const record = {
    ok: !["failed", "uncertain", "stopped", "verification_pending"].includes(phase),
    repo: job.repo,
    issueNumber: job.issueNumber,
    requestId: job.envelope.requestId,
    targetId: job.targetId,
    targetLabel: job.targetLabel,
    handoffId: result.handoffId,
    worktreeName: job.worktreeName || "issue-" + job.issueNumber,
    worktreePath:
      job.displayWorktreePath ||
      prior?.worktreePath ||
      (job.worktreeName &&
      ["acp", "codex"].includes(job.bridgeConfig?.targets?.[job.targetId]?.transport)
        ? path.join(
            job.bridgeConfig.dataDir,
            "worktrees",
            result.handoffId + "-" + job.worktreeName,
          )
        : null),
    phase,
    lifecycleStatus: status,
    dispatchState: result.dispatchState || null,
    runId: result.runId || null,
    turnId: result.turnId || null,
    turnNumber: result.turnNumber ?? null,
    remoteSessionKey:
      result.remoteSessionKey || (!options.replaceRequestId && prior?.remoteSessionKey) || null,
    remoteSessionUrl:
      result.remoteSessionUrl || (!options.replaceRequestId && prior?.remoteSessionUrl) || null,
    directiveAction: directive.action || null,
    directiveReason: directive.reason || null,
    verificationPending: pending,
    verificationError: result.verificationError || null,
    verificationNotes,
    verificationState: pending
      ? "pending"
      : observed?.reachableRefVerified
        ? "verified"
        : "unverified",
    replyFile,
    summary:
      result.reported?.summaryDelta ||
      (raw
        ? raw
            .split(/\r?\n/)
            .find((s) => s.trim())
            ?.slice(0, 280)
        : sameTurn && replyFile ? prior.summary : null),
    headSha,
    observedHeadSha: observed?.observedHeadSha || null,
    errorCode: pending
      ? "VERIFICATION_PENDING"
      : status === "failed"
        ? "RUN_FAILED"
        : status === "uncertain"
          ? "DELIVERY_UNCERTAIN"
          : null,
    errorMessage:
      result.verificationError ||
      (phase === "failed"
        ? verificationNotes.join("\n") || directive.reason || "Target run failed"
        : null),
    startedAt: prior?.startedAt || updatedAt,
    updatedAt,
  };
  return (
    (await mergeSession(path.dirname(job.statusFile), job.issueNumber, record, options)) || record
  );
}

function polling(result) {
  return (
    !result.verificationPending &&
    result.lifecycleStatus !== "uncertain" &&
    result.orchestratorDirective?.action === "POLL_ATTACH"
  );
}

function assertTurn(result, handoffId, turnId) {
  if (result?.handoffId !== handoffId || (turnId && result.turnId !== turnId)) {
    throw Object.assign(new Error("The monitored handoff or turn has changed."), {
      code: "TURN_CHANGED",
    });
  }
  return result;
}

// Re-observe only the same durable turn. Never send another instruction here.
// inspectHandoff is a local bridge lookup and can recover a reply already saved
// before its transport lost the connection.
export async function observeTurn(bridge, handoffId, turnId, deadline, wait = delay) {
  const identity = { handoffId, expectedTurnId: turnId || undefined };
  const terminalErrors = [
    "TURN_CHANGED",
    "STALE_TURN",
    "INVALID_CONTRACT_CONFLICT",
    "INVALID_INPUT",
    "HANDOFF_NOT_FOUND",
    "SESSION_NOT_FOUND",
  ];
  let lastError;
  for (let attempt = 0; attempt < 3 && Date.now() < deadline; attempt++) {
    try {
      const response = await bridge.attachHandoff({
        ...identity,
        waitBudgetMs: Math.min(25_000, Math.max(1, deadline - Date.now())),
      });
      return assertTurn(response, handoffId, turnId);
    } catch (e) {
      if (terminalErrors.includes(e.code)) throw e;
      lastError = e;
    }
    if (typeof bridge.inspectHandoff === "function") {
      try {
        const stored = assertTurn(await bridge.inspectHandoff(identity), handoffId, turnId);
        if (!polling(stored)) return stored;
      } catch (e) {
        if (terminalErrors.includes(e.code)) throw e;
        lastError = e;
      }
    }
    if (attempt < 2 && Date.now() < deadline)
      await wait(Math.min(250 * (attempt + 1), deadline - Date.now()));
  }
  throw Object.assign(new Error(lastError?.message || "Local turn observation timed out."), {
    code: "MONITOR_UNAVAILABLE",
  });
}

export async function runWorker(
  job,
  { resumeId, continueId, message, runtimeMs = 3 * 60 * 60 * 1000 } = {},
) {
  const folder = path.dirname(job.statusFile),
    requestId = job.envelope.requestId;
  if (path.basename(folder) === "handoffs" && path.basename(path.dirname(folder)) === "state") {
    await assertWorkWritable(path.resolve(folder, "../.."), job.repo, job.issueNumber, "local", { requestId, handoffId: continueId || resumeId });
  }
  const prior = await readStatus(job.statusFile);
  if (
    prior?.repo &&
    (prior.repo.toLowerCase() !== job.repo.toLowerCase() ||
      Number(prior.issueNumber) !== job.issueNumber)
  )
    throw new Error("Job and session belong to different issues.");
  if (continueId && (!message?.trim() || resumeId))
    throw new Error("Invalid continuation instruction.");
  const explicitId = continueId || resumeId;
  const renewal = Boolean(!explicitId && job.previousHandoffId && prior?.requestId !== requestId);
  if (renewal) {
    if (
      !prior ||
      !job.previousRequestId ||
      prior.requestId !== job.previousRequestId ||
      prior.handoffId !== job.previousHandoffId ||
      (job.previousTurnId && prior.turnId !== job.previousTurnId)
    ) {
      throw new Error("The selected handoff is no longer eligible for this renewal.");
    }
  } else if (
    (prior?.requestId && prior.requestId !== requestId) ||
    (explicitId && prior?.handoffId !== explicitId)
  )
    throw new Error("The selected handoff or request has changed.");

  // The generation job may be replayed after the new session was committed.
  // In that case watch it through its existing ID; explicit continue/attach
  // always refer to their own generation, ignoring inherited previous* fields.
  const existingId = explicitId || (!renewal && prior?.handoffId) || null;
  const owner = renewal
    ? {
        expectedHandoffId: prior.handoffId,
        expectedRequestId: prior.requestId,
        expectedTurnId: prior.turnId,
        replaceRequestId: true,
        newTurn: true,
        newSession: true,
      }
    : {
        expectedHandoffId: existingId || undefined,
        expectedRequestId: prior?.requestId,
        newTurn: !!continueId,
        newSession: !existingId,
      };
  const base = {
    issueNumber: job.issueNumber,
    repo: job.repo,
    requestId,
    targetId: job.targetId,
    targetLabel: job.targetLabel,
    worktreePath: job.displayWorktreePath || prior?.worktreePath || null,
    requestedAt: prior ? undefined : job.requestedAt,
    startedAt: prior?.startedAt || new Date().toISOString(),
  };

  let bridge, result;
  const deadline = Date.now() + runtimeMs;
  try {
    // A retry after process.exit reuses this job's requestId. Do not clear or
    // reserve the previous owner while waiting for its successor's first result.
    if (!renewal && (!existingId || continueId)) {
      await mergeSession(
        folder,
        job.issueNumber,
        {
          ...base,
          phase: "running",
          ok: true,
          workerPid: process.pid,
          lifecycleStatus: "running",
          updatedAt: new Date().toISOString(),
        },
        owner,
      );
    }
    const { BridgeService } = await import(pathToFileURL(path.resolve(job.clawhandoffEntry)).href);
    bridge = new BridgeService(job.bridgeConfig);
    if (continueId) {
      result = await bridge.continueHandoff({
        handoffId: continueId,
        intent: "counter_evidence_or_followup",
        message,
        waitBudgetMs: 1000,
      });
    } else if (existingId) {
      if (
        prior?.verificationPending ||
        ["verification_pending", "uncertain"].includes(prior?.phase)
      ) {
        result = assertTurn(
          await bridge.inspectHandoff({ handoffId: existingId, expectedTurnId: prior?.turnId }),
          existingId,
          prior?.turnId,
        );
      } else result = await observeTurn(bridge, existingId, prior?.turnId, deadline);
    } else {
      result = await bridge.startHandoff({
        targetId: job.targetId,
        envelope: job.envelope,
        worktreeName: job.worktreeName || undefined,
        waitBudgetMs: 1000,
      });
    }
    for (;;) {
      if (existingId && !owner.replaceRequestId && result.handoffId !== existingId)
        throw new Error("Unexpected bridge handoff.");
      const saved = await persistWorkerResult(job, result, owner);
      // Identity, PR binding and the full new turn enter the session together.
      Object.assign(owner, {
        expectedHandoffId: result.handoffId,
        expectedRequestId: requestId,
        expectedTurnId: result.turnId,
        replaceRequestId: false,
        newSession: false,
        newTurn: false,
      });
      if (saved.phase === "stopped" || !polling(result)) return;
      await delay(Math.min(2000, Math.max(0, deadline - Date.now())));
      const current = await readStatus(job.statusFile);
      if (
        current?.phase === "stopped" ||
        current?.handoffId !== result.handoffId ||
        current?.requestId !== requestId
      )
        return;
      result = await observeTurn(bridge, result.handoffId, result.turnId, deadline);
    }
  } catch (error) {
    // The previous generation remains a valid, inspectable session while an
    // unconfirmed replacement is retried with the immutable generation job.
    if (owner.replaceRequestId) throw error;
    if (["TURN_CHANGED", "STALE_TURN", "INVALID_CONTRACT_CONFLICT"].includes(error.code))
      throw error;
    const uncertain = error.code === "MONITOR_UNAVAILABLE";
    const failed = {
      ...base,
      ok: false,
      phase: uncertain ? "uncertain" : "failed",
      errorCode: error.code || "WORKER_ERROR",
      errorMessage: error.message || String(error),
      updatedAt: new Date().toISOString(),
    };
    if (owner.expectedHandoffId) failed.handoffId = owner.expectedHandoffId;
    await mergeSession(folder, job.issueNumber, failed, owner);
    throw error;
  } finally {
    if (bridge) await bridge.close().catch(() => {});
  }
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const arg = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : "";
  };
  try {
    const job = JSON.parse(await fs.readFile(arg("--job-file"), "utf8"));
    const file = arg("--continue-message-file");
    await runWorker(job, {
      resumeId: arg("--attach-handoff-id") || job.attachHandoffId,
      continueId: arg("--continue-handoff-id") || job.continueHandoffId,
      message: file ? (await fs.readFile(file, "utf8")).trim() : "",
    });
  } catch (error) {
    process.stderr.write((error.message || String(error)) + "\n");
    process.exitCode = 1;
  }
}

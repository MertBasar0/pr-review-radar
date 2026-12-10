import fs from "node:fs/promises";
import path from "node:path";
import { atomicRecord, readRecord, acquireFileLock } from "./state-files.mjs";
import { assertWorkWritable, workSlug } from "./work-identity.mjs";
export { atomicRecord, readRecord };

// Both HUD launchers can spend time in preflight before creating their session.
export function launchRequestTime(value) {
  const parsed = typeof value === "string" && /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value)
    ? Date.parse(value) : NaN;
  return new Date(Number.isFinite(parsed) ? parsed : Date.now()).toISOString();
}

export function roboWorkFile(root, repo, issue) {
  return path.join(root, "state", "robo-work", workSlug(repo, issue) + ".json");
}

export function acquireIssueLock(dir, issue) {
  if (!Number.isSafeInteger(issue) || issue < 1) throw new Error("Invalid issue number");
  return acquireFileLock(path.join(dir, "locks", "issue-" + issue), 100);
}

async function locked(dir, action) {
  const lock = await acquireFileLock(path.join(dir, "locks", "records"), 15_000);
  if (!lock.acquired) throw new Error("Session store is busy");
  try {
    return await action();
  } finally {
    await lock.release();
  }
}

function verifyOwner(old, patch, opts) {
  if (!old) {
    if (opts.replaceRequestId || (opts.expectedRequestId && !opts.newSession))
      throw new Error("Expected session no longer exists");
    return;
  }
  if (old.repo && patch.repo && old.repo.toLowerCase() !== patch.repo.toLowerCase())
    throw new Error("Repository identity changed");
  if (old.prNumber && patch.prNumber && Number(old.prNumber) !== Number(patch.prNumber))
    throw new Error("Pull request binding changed");
  if (opts.replaceRequestId) {
    const newIdentity =
      typeof patch.handoffId === "string" &&
      patch.handoffId.trim().length > 0 &&
      patch.handoffId !== old.handoffId;
    if (
      !opts.expectedRequestId ||
      old.requestId !== opts.expectedRequestId ||
      !opts.expectedHandoffId ||
      old.handoffId !== opts.expectedHandoffId ||
      !patch.requestId ||
      old.requestId === patch.requestId ||
      (!newIdentity && patch.handoffId !== null)
    )
      throw new Error("Renewal ownership changed");
    return;
  }
  if (
    (opts.expectedRequestId && old.requestId && old.requestId !== opts.expectedRequestId) ||
    (patch.requestId && old.requestId && patch.requestId !== old.requestId) ||
    (opts.expectedHandoffId && old.handoffId && old.handoffId !== opts.expectedHandoffId) ||
    (patch.handoffId && old.handoffId && patch.handoffId !== old.handoffId)
  )
    throw new Error("Session identity changed");
}

// Old workers persisted both a remaining count and a derived maximum.
// Keep the projection readable for existing clients; null means unlimited.
function withUnlimitedTurns(row) {
  return row && { ...row, remainingTurnBudget: null, maxTurns: null };
}

async function collect(dir) {
  const previous = (await readRecord(path.join(dir, "active-sessions.json"))) ?? [];
  if (!Array.isArray(previous)) throw new Error("Invalid active session index");
  const key = (x) => String(x.repo || "").toLowerCase() + "#" + Number(x.issueNumber);
  const byKey = new Map(previous.map((x) => [key(x), x]));
  for (const file of await fs.readdir(dir)) {
    if (!/^session-issue-\d+\.json$/.test(file)) continue;
    const row = await readRecord(path.join(dir, file));
    if (row) {
      if (row.repo) byKey.delete("#" + Number(row.issueNumber));
      byKey.set(key(row), row);
    }
  }
  return [...byKey.values()]
    .filter((x) => !x.dismissedAt && !x.archivedAt)
    .map(withUnlimitedTurns)
    .sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}

// Legacy versions occasionally wrote only the summary index before they exited.
export async function findSession(dir, issue) {
  const disk = await readRecord(path.join(dir, "session-issue-" + issue + ".json"));
  const index = (await readRecord(path.join(dir, "active-sessions.json"))) ?? [];
  if (!Array.isArray(index)) throw new Error("Invalid active session index");
  const matches = index.filter((r) => Number(r.issueNumber) === issue);
  const repos = new Set([disk, ...matches].map((r) => r?.repo?.toLowerCase()).filter(Boolean));
  if (repos.size > 1 || (!disk && matches.length > 1))
    throw new Error("Ambiguous legacy issue identity");
  if (disk && !disk.prNumber && disk.handoffId && disk.requestId) {
    const bound = matches.filter(
      (r) => r.prNumber && r.handoffId === disk.handoffId && r.requestId === disk.requestId,
    );
    if (new Set(bound.map((r) => r.prNumber)).size > 1)
      throw new Error("Conflicting legacy PR bindings");
    if (bound.length) return withUnlimitedTurns({ ...disk, prNumber: bound[0].prNumber, prUrl: bound[0].prUrl });
  }
  return withUnlimitedTurns(disk ?? matches[0] ?? null);
}

export function listSessions(dir) {
  return locked(dir, () => collect(dir));
}
export function mergeSession(dir, issue, patch, opts = {}) {
  if (
    !Number.isSafeInteger(issue) ||
    issue < 1 ||
    (patch.issueNumber && Number(patch.issueNumber) !== issue)
  )
    throw new Error("Invalid session issue");
  return locked(dir, async () => {
    const file = path.join(dir, "session-issue-" + issue + ".json");
    const old = await findSession(dir, issue);
    const repo = patch.repo || old?.repo;
    if (repo && path.basename(dir) === "handoffs" && path.basename(path.dirname(dir)) === "state") {
      await assertWorkWritable(path.resolve(dir, "../.."), repo, issue, "local", {
        requestId: patch.requestId || opts.expectedRequestId, handoffId: patch.handoffId || opts.expectedHandoffId,
        turnId: patch.turnId || opts.expectedTurnId
      });
    }
    verifyOwner(old, patch, opts);
    if (
      (opts.expectedPhase && old?.phase !== opts.expectedPhase) ||
      (opts.expectedInstructionId && old?.instructionId !== opts.expectedInstructionId)
    )
      throw new Error("Instruction ownership changed");
    if (
      old?.phase === "stopped" &&
      patch.phase &&
      patch.phase !== "stopped" &&
      !(opts.newTurn && ["starting", "running"].includes(patch.phase))
    ) {
      if (!opts.operatorSnapshot) return old;
      // A read may refresh identity and the saved answer after local monitoring stopped.
      // Only a terminal or checkpointed outcome can replace its stopped phase.
      if (
        !patch.verificationPending &&
        !["settled", "failed", "uncertain"].includes(patch.dispatchState)
      ) {
        patch = { ...patch, phase: "stopped", lifecycleStatus: old.lifecycleStatus };
      }
    }
    if (!opts.replaceRequestId && Number(patch.turnNumber) < Number(old?.turnNumber))
      throw new Error("Older turn rejected");
    if (opts.expectedTurnId && old?.turnId && old.turnId !== opts.expectedTurnId)
      throw new Error("Session turn changed");
    const prior = { ...(old || {}) };
    if (opts.replaceRequestId) {
      for (const field of [
        "runId",
        "turnId",
        "turnNumber",
        "headSha",
        "observedHeadSha",
        "checkpoint",
        "verificationPending",
        "verificationState",
        "verificationNotes",
        "verificationError",
        "pendingVerification",
        "replyFile",
        "workerPid",
        "dispatchState",
        "turn",
        "reported",
        "observed",
        "result",
        "publications",
        "summary",
        "errorCode",
        "errorMessage",
        "dismissedAt",
        "archivedAt",
        "remoteSessionKey",
        "remoteSessionUrl",
        "directiveAction",
        "directiveReason",
      ])
        delete prior[field];
    }
    const row = withUnlimitedTurns({
      ...prior,
      ...Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)),
      issueNumber: issue,
    });
    if (old?.requestedAt) row.requestedAt = old.requestedAt;
    if (old?.prNumber && !patch.prNumber) {
      row.prNumber = old.prNumber;
      row.prUrl = old.prUrl;
    }
    await atomicRecord(file, row);
    await atomicRecord(path.join(dir, "active-sessions.json"), await collect(dir));
    return row;
  });
}
export function dismissSession(dir, issue, repo) {
  return mergeSession(dir, issue, { repo, dismissedAt: new Date().toISOString() });
}

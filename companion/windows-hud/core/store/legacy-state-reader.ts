import fs from "node:fs/promises";
import path from "node:path";
import type {
  AgentOwner,
  AssistantTurnEnvelope,
  CaseRole,
  CheckRunEvidence,
  ConsultationThread,
  PausedOwnerRecord,
  PullRequestFacts,
} from "../../contracts/types.ts";
import { canonicalCaseKey } from "../../contracts/types.ts";
import {
  discoverLocalWorktrees,
  isHudManagedWorktreePath,
  matchWorktreeForPr,
} from "../adapters/local-worktree-discovery.ts";
import { createUnassignedOwner, OwnershipState } from "../domain/ownership-state.ts";
import { defaultBridgeFacts, defaultGitFacts, defaultPrFacts, WorkCase } from "../domain/work-case.ts";

type JsonObject = Record<string, unknown>;

async function readJsonSafe(filePath: string): Promise<unknown> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

async function listDirSafe(dirPath: string): Promise<string[]> {
  try {
    return await fs.readdir(dirPath);
  } catch {
    return [];
  }
}

function asObj(val: unknown): JsonObject | null {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as JsonObject)
    : null;
}

function asStr(val: unknown): string | null {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function asNum(val: unknown): number | null {
  if (typeof val === "number") {
    return Number.isSafeInteger(val) ? val : null;
  }
  if (typeof val === "string" && val.trim().length > 0) {
    const n = Number(val.trim());
    return Number.isSafeInteger(n) ? n : null;
  }
  return null;
}

function parseTimestampMs(val: unknown): number {
  if (typeof val !== "string" || !val) return 0;
  const parsed = Date.parse(val);
  return Number.isFinite(parsed) ? parsed : 0;
}

function shortLocalLabel(targetId: string | null, targetLabel: string | null): string {
  const src = `${targetId ?? ""} ${targetLabel ?? ""}`.toLowerCase();
  if (src.includes("claude")) return "Yerel · Claude";
  if (src.includes("win-codex") || src.includes("windows")) return "Yerel · Win-Codex";
  if (src.includes("codex")) return "Yerel · Codex";
  if (src.includes("gemini")) return "Yerel · Gemini";
  if (src.includes("local_coder") || src.includes("ollama")) return "Yerel · LocalCoder";
  return "Yerel · Ajan";
}

function detectDuplicateThirdPartyPr(summaryText: string, selfNumber: number, boundPrNumber: number | null): number | null {
  const matches = [...summaryText.matchAll(/#(\d{4,7})\b/g)];
  for (const m of matches) {
    const num = Number(m[1]);
    if (num !== selfNumber && num !== boundPrNumber) {
      if (/(?:tarafından açılan|already open|mevcut.*PR|doğrudan düzeltme PR)/i.test(summaryText)) {
        return num;
      }
    }
  }
  return null;
}

function detectUpstreamPollutionCount(text: string): number {
  const match = /(\d{2,6})\s+commit\s+ileride/i.exec(text);
  return match ? Number(match[1]) : 0;
}

/**
 * F0 Lossless Read-Only Migration Reader.
 * Reads existing `state/*` folders (`handoffs/`, `robo-work/`, `robo-consults/`, `work-lifecycle/`,
 * `watch-state.json`, `*-authored.json`) without modifying a single byte on disk, merging disconnected
 * `local`, `robo`, and `consult` records for the same `(repo, number)` into one `WorkCase` aggregate.
 */
function normalizeHandle(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .replace(/^@/, "")
    .toLowerCase();
}

function extractAuthorLogin(rawAuthor: unknown): string | null {
  if (typeof rawAuthor === "string" && rawAuthor.trim()) return rawAuthor.trim();
  const obj = asObj(rawAuthor);
  return asStr(obj?.login);
}

function hasCommitCoAuthor(commits: unknown, normalizedViewer: string): boolean {
  if (!normalizedViewer || !Array.isArray(commits)) return false;
  for (const rawCommit of commits) {
    const c = asObj(rawCommit);
    const authors = Array.isArray(c?.authors) ? c!.authors : [];
    for (const rawAuthor of authors) {
      if (normalizeHandle(asObj(rawAuthor)?.login) === normalizedViewer) {
        return true;
      }
    }
  }
  return false;
}

// Only combine check results from one PR head. A skipped check alone is not green CI.
export function readHeadChecks(pr: PullRequestFacts, rollup: unknown): void {
  if (!Array.isArray(rollup)) return;
  const failures = new Set<string>();
  const approvals = new Set<string>();
  let pending = false;
  let passed = false;
  let incomplete = false;
  for (const check of rollup) {
    const name = check?.name || check?.context || "GitHub";
    const result = String(check?.conclusion || check?.state || check?.status || "").toUpperCase();
    if (result === "ACTION_REQUIRED") approvals.add(check.workflowName || name);
    else if (["FAILURE", "TIMED_OUT", "ERROR", "STARTUP_FAILURE"].includes(result)) failures.add(name);
    else if (["PENDING", "EXPECTED", "IN_PROGRESS", "QUEUED", "REQUESTED", "WAITING"].includes(result)) pending = true;
    else if (result === "SUCCESS") passed = true;
    else if (!["SKIPPED", "NEUTRAL"].includes(result)) incomplete = true;
  }
  pr.gateOnly = failures.size === 1 && /(^|\/)ci-gate$/i.test([...failures][0]!);
  if (pr.gateOnly) failures.clear();
  pr.failingCheckNames = [...failures];
  pr.actionRequiredWorkflowCount = approvals.size;
  if (failures.size) pr.ciState = "failing";
  else if (approvals.size) pr.ciState = "action_required";
  else if (pr.gateOnly) pr.ciState = "gate_failed";
  else if (pending) pr.ciState = "pending";
  else pr.ciState = passed && !incomplete ? "passing" : "unknown";
}

export async function readLegacyHudState(hudRoot: string): Promise<WorkCase[]> {
  const stateDir = path.join(hudRoot, "state");
  const handoffsDir = path.join(stateDir, "handoffs");
  const roboWorkDir = path.join(stateDir, "robo-work");
  const roboConsultDir = path.join(stateDir, "robo-consults");
  const lifecycleDir = path.join(stateDir, "work-lifecycle");

  const config = asObj(await readJsonSafe(path.join(stateDir, "config.json")));
  const viewerHandle = normalizeHandle(config?.viewerHandle);
  const localRepoPath =
    asStr(asObj(config?.handoff)?.localRepoPath) ?? asStr(asObj(config?.watch)?.localRepoPath);
  const discoveredWorktrees = await discoverLocalWorktrees(localRepoPath, hudRoot);
  const defaultRepo =
    asStr(asObj(config?.watch)?.repo) ??
    (Array.isArray(config?.repositories) ? asStr(config.repositories[0]) : null) ??
    "openclaw/openclaw";

  // 1. Collect PR/Issue metadata + deterministic authorship/review relationship from watch-state & slice files.
  const metaTitleByKey = new Map<string, string>();
  const prSweepByKey = new Map<string, JsonObject>();
  const prRoleByKey = new Map<string, { role: CaseRole; author: string | null }>();
  const radarPrKeys = new Set<string>();

  const watchState = asObj(await readJsonSafe(path.join(stateDir, "watch-state.json")));
  const watchItems = [
    ...(Array.isArray(watchState?.tracked) ? watchState.tracked : []),
    ...(Array.isArray(watchState?.archived) ? watchState.archived : []),
  ];
  for (const raw of watchItems) {
    const item = asObj(raw);
    if (!item) continue;
    const repo = (asStr(item.repo) ?? asStr(watchState?.repo) ?? defaultRepo).toLowerCase();
    const num = asNum(item.number);
    if (!num) continue;
    try {
      const k = canonicalCaseKey(repo, num);
      const title = asStr(item.title);
      if (title) metaTitleByKey.set(k, title);
      if (item.kind === "pr") prSweepByKey.set(k, item);
    } catch {
      // Skip malformed legacy watch entry.
    }
  }

  for (const file of await listDirSafe(stateDir)) {
    const sliceMatch = /^(.+)-(authored|coauthored|reviews|recent|mergeability)\.json$/i.exec(file);
    if (!sliceMatch) continue;
    const repoFromFilename = sliceMatch[1]!.replace(/__/g, "/").toLowerCase();
    const sliceKind = sliceMatch[2]!.toLowerCase();

    const rawSlice = await readJsonSafe(path.join(stateDir, file));
    const sliceObj = asObj(rawSlice);
    const items: unknown[] = Array.isArray(rawSlice)
      ? rawSlice
      : Array.isArray(sliceObj?.items)
        ? sliceObj!.items
        : Array.isArray(sliceObj?.pullRequests)
          ? sliceObj!.pullRequests
          : [];
    const sliceRepo = (asStr(sliceObj?.repo) ?? repoFromFilename ?? defaultRepo).toLowerCase();

    for (const raw of items) {
      const pr = asObj(raw);
      if (!pr) continue;
      const repo = (asStr(pr.repo) ?? sliceRepo).toLowerCase();
      const num = asNum(pr.number);
      if (!num) continue;
      try {
        const k = canonicalCaseKey(repo, num);
        const title = asStr(pr.title);
        if (title) metaTitleByKey.set(k, title);
        const prevPr = prSweepByKey.get(k);
        const changedHead = prevPr?.headRefOid && pr.headRefOid && prevPr.headRefOid !== pr.headRefOid;
        if (changedHead && parseTimestampMs(pr.updatedAt) < parseTimestampMs(prevPr.updatedAt)) continue;
        prSweepByKey.set(k, changedHead ? pr : { ...prevPr, ...pr });

        const authorLogin = extractAuthorLogin(pr.author) ?? extractAuthorLogin(prevPr?.author);
        const normAuthor = normalizeHandle(authorLogin);
        const isViewerAuthor =
          sliceKind === "authored" || Boolean(viewerHandle && normAuthor && normAuthor === viewerHandle);
        const isCommitCoAuthor =
          !isViewerAuthor &&
          hasCommitCoAuthor(pr.commits ?? prevPr?.commits, viewerHandle);

        if (isViewerAuthor) {
          prRoleByKey.set(k, { role: "authored_pr", author: authorLogin });
          radarPrKeys.add(k);
        } else if (isCommitCoAuthor) {
          if (prRoleByKey.get(k)?.role !== "authored_pr") {
            prRoleByKey.set(k, { role: "coauthored_pr", author: authorLogin });
          }
          radarPrKeys.add(k);
        } else if (sliceKind === "coauthored" || sliceKind === "reviews") {
          // `*-coauthored.json` comes from `gh pr list --search "<viewer> -author:<viewer>"`, so entries
          // without commit co-authorship are third-party PRs where viewer left a review or comment!
          if (!prRoleByKey.has(k)) {
            prRoleByKey.set(k, { role: "reviewed_pr", author: authorLogin });
          }
          radarPrKeys.add(k);
        }
      } catch {
        // Ignore invalid entry.
      }
    }
  }

  // 2. Collect local sessions (`active-sessions.json` + `session-issue-*.json` + `job-issue-*.json`).
  const localByKey = new Map<string, JsonObject>();
  const activeIndex = await readJsonSafe(path.join(handoffsDir, "active-sessions.json"));
  if (Array.isArray(activeIndex)) {
    for (const raw of activeIndex) {
      const row = asObj(raw);
      const num = asNum(row?.issueNumber);
      const repo = (asStr(row?.repo) ?? defaultRepo).toLowerCase();
      if (!row || !num) continue;
      try {
        localByKey.set(canonicalCaseKey(repo, num), row);
      } catch {
        // Ignore invalid key.
      }
    }
  }
  for (const file of await listDirSafe(handoffsDir)) {
    if (!/^session-issue-\d+\.json$/.test(file)) continue;
    const row = asObj(await readJsonSafe(path.join(handoffsDir, file)));
    const num = asNum(row?.issueNumber);
    const repo = (asStr(row?.repo) ?? defaultRepo).toLowerCase();
    if (!row || !num) continue;
    try {
      const k = canonicalCaseKey(repo, num);
      const prev = localByKey.get(k);
      // Merge while preserving prNumber/prUrl if session file dropped them in an earlier version (#201741 Sorun 6).
      localByKey.set(k, {
        ...(prev ?? {}),
        ...row,
        prNumber: row.prNumber ?? prev?.prNumber ?? null,
        prUrl: row.prUrl ?? prev?.prUrl ?? null,
      });
    } catch {
      // Ignore invalid key.
    }
  }

  // 3. Collect `robo-work/*.json`.
  const roboByKey = new Map<string, JsonObject>();
  for (const file of await listDirSafe(roboWorkDir)) {
    if (!file.endsWith(".json")) continue;
    const row = asObj(await readJsonSafe(path.join(roboWorkDir, file)));
    const repo = asStr(row?.repo)?.toLowerCase();
    const num = asNum(row?.issueNumber);
    if (!row || !repo || !num) continue;
    try {
      roboByKey.set(canonicalCaseKey(repo, num), row);
    } catch {
      // Ignore invalid key.
    }
  }

  // 4. Collect `robo-consults/*.json`.
  const consultByKey = new Map<string, JsonObject>();
  for (const file of await listDirSafe(roboConsultDir)) {
    if (!file.endsWith(".json")) continue;
    const row = asObj(await readJsonSafe(path.join(roboConsultDir, file)));
    const repo = asStr(row?.repo)?.toLowerCase();
    const num = asNum(row?.issueNumber);
    if (!row || !repo || !num) continue;
    try {
      consultByKey.set(canonicalCaseKey(repo, num), row);
    } catch {
      // Ignore invalid key.
    }
  }

  // 5. Collect `work-lifecycle/*.{archive,cleanup}.json` keyed by `<kind>:<caseKey>` + generation ids.
  interface LifecycleRecord {
    archived: boolean;
    cleanedAt: string | null;
    requestId: string | null;
    handoffId: string | null;
  }
  const lifecycleByKindAndKey = new Map<string, LifecycleRecord>();
  for (const file of await listDirSafe(lifecycleDir)) {
    if (!file.endsWith(".archive.json") && !file.endsWith(".cleanup.json")) continue;
    const mark = asObj(await readJsonSafe(path.join(lifecycleDir, file)));
    const repo = asStr(mark?.repo)?.toLowerCase();
    const num = asNum(mark?.issue ?? mark?.issueNumber);
    if (!mark || !repo || !num) continue;
    const kindPrefix = file.startsWith("local-")
      ? "local"
      : file.startsWith("robo-")
        ? "robo"
        : file.startsWith("consult-")
          ? "consult"
          : (asStr(mark.kind) ?? "unknown");
    try {
      const k = `${kindPrefix}:${canonicalCaseKey(repo, num)}`;
      const cur = lifecycleByKindAndKey.get(k) ?? {
        archived: false,
        cleanedAt: null,
        requestId: asStr(mark.requestId),
        handoffId: asStr(mark.handoffId),
      };
      if (file.endsWith(".cleanup.json") && mark.status === "cleaned") {
        cur.archived = true;
        cur.cleanedAt = asStr(mark.cleanedAt) ?? asStr(mark.updatedAt) ?? new Date().toISOString();
        cur.requestId = asStr(mark.requestId) ?? cur.requestId;
        cur.handoffId = asStr(mark.handoffId) ?? cur.handoffId;
      } else if (file.endsWith(".archive.json") && mark.archivedAt && !mark.restoredAt) {
        cur.archived = true;
        cur.requestId = asStr(mark.requestId) ?? cur.requestId;
        cur.handoffId = asStr(mark.handoffId) ?? cur.handoffId;
      }
      lifecycleByKindAndKey.set(k, cur);
    } catch {
      // Ignore invalid marker.
    }
  }

  // 6. Unite all discovered session keys + active authored/coauthored/reviewed radar PRs into WorkCase aggregates.
  // Avoid creating a second standalone PR card when an issue session (e.g. #201468 -> PR #201741) already binds that PR!
  const boundPrKeysFromSessions = new Set<string>();
  for (const [k, row] of localByKey) {
    const repo = k.split("#")[0]!;
    const prN = asNum(row.prNumber);
    if (prN) boundPrKeysFromSessions.add(canonicalCaseKey(repo, prN));
  }
  for (const [k, row] of roboByKey) {
    const repo = k.split("#")[0]!;
    const prN =
      asNum(asObj(row.prBinding)?.number) ??
      asNum(asObj(row.publication)?.prNumber) ??
      asNum(asObj(row.prStatus)?.number);
    if (prN) boundPrKeysFromSessions.add(canonicalCaseKey(repo, prN));
  }

  const allKeys = new Set<string>([
    ...localByKey.keys(),
    ...roboByKey.keys(),
    ...consultByKey.keys(),
  ]);
  for (const rk of radarPrKeys) {
    if (!boundPrKeysFromSessions.has(rk)) {
      allKeys.add(rk);
    }
  }

  const cases: WorkCase[] = [];

  for (const caseKey of allKeys) {
    const [repoPart, numPart] = caseKey.split("#");
    const repo = repoPart!;
    const number = Number(numPart);

    const localRow = localByKey.get(caseKey) ?? null;
    const roboRow = roboByKey.get(caseKey) ?? null;
    const consultRow = consultByKey.get(caseKey) ?? null;

    // Resolve full uncut local reply if replyFile exists!
    let localFullReply: string | null = null;
    if (localRow && asStr(localRow.replyFile)) {
      const replyObj = asObj(await readJsonSafe(path.join(hudRoot, asStr(localRow.replyFile)!)));
      localFullReply = asStr(replyObj?.rawReplyText);
    }
    const localJob = localRow
      ? asObj(await readJsonSafe(path.join(handoffsDir, `job-issue-${number}.json`)))
      : null;
    const localEnv = localRow
      ? asObj(await readJsonSafe(path.join(handoffsDir, `issue-${number}-envelope.json`)))
      : null;

    const title =
      asStr(roboRow?.title) ??
      asStr(consultRow?.title) ??
      asStr(localRow?.title) ??
      asStr(asObj(localJob?.envelope)?.title) ??
      asStr(localEnv?.title) ??
      metaTitleByKey.get(caseKey) ??
      `#${number}`;

    const originKind: "issue" | "pull_request" =
      roboRow?.originKind === "pull_request" ||
      consultRow?.kind === "pr" ||
      (!localRow && !roboRow && radarPrKeys.has(caseKey))
        ? "pull_request"
        : "issue";

    // Build local owner candidate (if present)
    let localOwner: AgentOwner | null = null;
    let localTimeMs = 0;
    if (localRow) {
      const tId = asStr(localRow.targetId);
      const tLabel = asStr(localRow.targetLabel) ?? "Yerel Kodlama Ajanı";
      localOwner = {
        kind: "local",
        provider: tId?.includes("claude") ? "claude" : "codex",
        ...(tId ? { targetId: tId } : {}),
        label: `Yerel Ajan · ${tLabel}`,
        shortLabel: shortLocalLabel(tId, tLabel),
        handoffId: asStr(localRow.handoffId),
        requestId: asStr(localRow.requestId),
        turnId: asStr(localRow.turnId),
        turnNumber: asNum(localRow.turnNumber) ?? 1,
        maxTurns: asNum(localRow.maxTurns),
        worktreePath: asStr(localRow.worktreePath),
        remoteSessionKey: asStr(localRow.remoteSessionKey),
        remoteSessionUrl: asStr(localRow.remoteSessionUrl),
      };
      localTimeMs = Math.max(
        parseTimestampMs(localRow.updatedAt),
        parseTimestampMs(localRow.startedAt),
        parseTimestampMs(localRow.requestedAt),
      );
    }

    // Build Robo owner candidate + scan followups newest-first for localVerification & candidateSha!
    let roboOwner: AgentOwner | null = null;
    let roboTimeMs = 0;
    const followups = Array.isArray(roboRow?.followups)
      ? (roboRow!.followups.map(asObj).filter(Boolean) as JsonObject[])
      : [];
    const latestFollowup = followups.at(-1) ?? null;
    const latestVerifiedFollowup =
      [...followups].reverse().find((f) => asObj(f.localVerification) !== null) ?? null;
    const localVerif = asObj(latestVerifiedFollowup?.localVerification);
    const latestFollowupCandidateSha =
      [...followups]
        .reverse()
        .map(
          (f) =>
            asStr(f.reportedCandidateSha) ?? asStr(asObj(f.localVerification)?.candidateSha),
        )
        .find((x): x is string => Boolean(x)) ?? null;
    const roboCandidateRaw = asObj(roboRow?.candidate);
    const roboPublicationRaw = asObj(roboRow?.publication);

    if (roboRow) {
      const rId = asStr(roboRow.targetId);
      const rLabel = asStr(roboRow.targetLabel) ?? "Robo Uzak Oturumu";
      roboOwner = {
        kind: "robo",
        provider: "robo",
        ...(rId ? { targetId: rId } : {}),
        label: rLabel.startsWith("Robo") ? rLabel : `Robo · ${rLabel}`,
        shortLabel: "Robo",
        handoffId: asStr(latestFollowup?.handoffId) ?? asStr(roboRow.handoffId),
        requestId: asStr(latestFollowup?.requestId) ?? asStr(roboRow.requestId),
        turnId: asStr(latestFollowup?.turnId) ?? asStr(roboRow.turnId),
        turnNumber: asNum(latestFollowup?.turnNumber) ?? asNum(roboRow.turnNumber) ?? 1,
        maxTurns: null,
        worktreePath: null,
        remoteSessionKey: asStr(roboRow.chatKey),
        remoteSessionUrl: null,
      };
      roboTimeMs = Math.max(
        parseTimestampMs(roboRow.updatedAt),
        parseTimestampMs(latestFollowup?.createdAt),
        parseTimestampMs(roboRow.createdAt),
      );
    }

    // Determine exclusive activeOwner vs pausedOwners (eliminating parallel-file Robo CTA leaks!)
    let activeOwner: AgentOwner = createUnassignedOwner();
    const pausedOwners: PausedOwnerRecord[] = [];

    if (localOwner && roboOwner) {
      if (localTimeMs >= roboTimeMs) {
        activeOwner = localOwner;
        pausedOwners.push({
          pausedId: `paused_robo_${roboOwner.handoffId ?? number}`,
          owner: roboOwner,
          pausedAt: asStr(localRow?.startedAt) ?? asStr(localRow?.updatedAt) ?? new Date().toISOString(),
          reason: "Yerel ajan oturumu aktif yürütücü olduğu için önceki Robo oturumu askıda (paused) korunuyor.",
          lastHeadSha:
            latestFollowupCandidateSha ??
            asStr(roboCandidateRaw?.sha) ??
            asStr(roboRow?.reportedCandidateSha) ??
            asStr(roboRow?.baseSha),
          estimatedBytes: 0,
        });
      } else {
        activeOwner = roboOwner;
        pausedOwners.push({
          pausedId: `paused_local_${localOwner.handoffId ?? number}`,
          owner: localOwner,
          pausedAt: asStr(roboRow?.updatedAt) ?? new Date().toISOString(),
          reason: "Robo oturumu daha güncel devir aldığı için önceki yerel ajan oturumu askıda (paused) korunuyor.",
          lastHeadSha: asStr(localRow?.headSha),
          estimatedBytes: 0,
        });
      }
    } else if (localOwner) {
      activeOwner = localOwner;
    } else if (roboOwner) {
      activeOwner = roboOwner;
    }

    // Map isolated consultation thread (never alters activeOwner!)
    const consultations: ConsultationThread[] = [];
    if (consultRow) {
      const rawTurns = Array.isArray(consultRow.turns) ? consultRow.turns : [];
      const mappedTurns = rawTurns
        .map(asObj)
        .filter(Boolean)
        .map((t, idx) => ({
          turnNumber: asNum(t!.turnNumber) ?? idx + 1,
          turnId: asStr(t!.turnId),
          operationId: asStr(t!.operationId),
          question: asStr(t!.question) ?? "",
          answer: asStr(t!.answer) ?? asStr(t!.rawReplyText) ?? "",
          injectedToActiveOwner: false,
        }));
      consultations.push({
        consultId: `consult_robo_${number}`,
        peerKind: "robo",
        peerLabel: "Robo (İzole Yan Danışma)",
        ...(asStr(consultRow.targetId) ? { targetId: asStr(consultRow.targetId)! } : {}),
        handoffId: asStr(consultRow.handoffId),
        chatKey: asStr(consultRow.chatKey),
        turns: mappedTurns,
        updatedAt: asStr(consultRow.updatedAt) ?? new Date().toISOString(),
      });
    }

    const ownership = new OwnershipState({
      activeOwner,
      pausedOwners,
      consultations,
    });

    // Build Git & Verification facts
    const gitFacts = defaultGitFacts();
    gitFacts.worktreePath = asStr(localRow?.worktreePath);
    gitFacts.branch = asStr(localRow?.localBranch);
    const roboCandidateSha =
      latestFollowupCandidateSha ??
      asStr(roboCandidateRaw?.sha) ??
      asStr(roboRow?.reportedCandidateSha) ??
      asStr(roboPublicationRaw?.sha) ??
      null;
    const localCandidateSha =
      asStr(localRow?.headSha) ?? asStr(localRow?.observedHeadSha) ?? null;
    gitFacts.candidateSha =
      activeOwner.kind === "robo"
        ? (roboCandidateSha ?? localCandidateSha)
        : (localCandidateSha ?? roboCandidateSha);
    gitFacts.baseSha =
      asStr(roboRow?.baseSha) ??
      asStr(roboCandidateRaw?.baseSha) ??
      asStr(latestFollowup?.baseSha) ??
      null;

    const verifErr = asStr(localRow?.verificationError) ?? asStr(localRow?.errorMessage);
    gitFacts.verificationError = verifErr;
    if (localRow?.verificationPending === true || localRow?.phase === "verification_pending") {
      gitFacts.verificationState = "pending";
      if (verifErr && (/not a git repository/i.test(verifErr) || /\.git\/worktrees/i.test(verifErr))) {
        gitFacts.worktreePathMismatch = true;
      }
    } else if (localRow?.verificationState === "verified") {
      gitFacts.verificationState = "verified";
    }

    // Extract checks from independentTestRun, localVerification, or Robo checks
    const indRun = asObj(localVerif?.independentTestRun);
    const rawChecks = Array.isArray(indRun?.checks)
      ? indRun!.checks
      : Array.isArray(localVerif?.checks) && localVerif!.checks.length > 0
        ? localVerif!.checks
        : Array.isArray(latestFollowup?.checks)
          ? latestFollowup!.checks
          : Array.isArray(roboRow?.checks)
            ? roboRow!.checks
            : [];
    const parsedChecks: CheckRunEvidence[] = [];
    for (const rc of rawChecks) {
      const c = asObj(rc);
      if (!c || !asStr(c.command)) continue;
      parsedChecks.push({
        command: asStr(c.command)!,
        exitCode: asNum(c.exitCode),
        ...(asStr(c.log) ? { log: asStr(c.log)! } : {}),
      });
    }
    gitFacts.checks = parsedChecks;

    const correctionTask = asStr(asObj(localVerif?.correctionDraft)?.task) ?? "";
    const pollutedCommits = detectUpstreamPollutionCount(correctionTask);
    if (pollutedCommits > 0) {
      gitFacts.scopeDriftDetected = true;
      gitFacts.unrelatedUpstreamCommits = pollutedCommits;
    }

    // Build Pull Request facts
    const prFacts: PullRequestFacts = defaultPrFacts();
    const prBindingRaw = asObj(roboRow?.prBinding);
    const prStatusRaw = asObj(roboRow?.prStatus);
    const boundPrNum =
      asNum(localRow?.prNumber) ??
      asNum(prBindingRaw?.number) ??
      asNum(roboPublicationRaw?.prNumber) ??
      asNum(prStatusRaw?.number) ??
      (originKind === "pull_request" ? number : null);

    if (boundPrNum) {
      const sweepKey = canonicalCaseKey(repo, boundPrNum);
      const sweepPr = prSweepByKey.get(sweepKey);
      const sweepAuthor = extractAuthorLogin(sweepPr?.author);

      const prUrl =
        asStr(localRow?.prUrl) ??
        asStr(prBindingRaw?.url) ??
        asStr(roboPublicationRaw?.prUrl) ??
        asStr(prStatusRaw?.url) ??
        asStr(sweepPr?.url) ??
        `https://github.com/${repo}/pull/${boundPrNum}`;
      prFacts.binding = {
        number: boundPrNum,
        url: prUrl,
        branch:
          asStr(sweepPr?.headRefName) ??
          asStr(prBindingRaw?.branch) ??
          asStr(roboPublicationRaw?.branch) ??
          asStr(prStatusRaw?.branch),
        base: asStr(prBindingRaw?.base) ?? asStr(prStatusRaw?.base) ?? "main",
        fork:
          asStr(prBindingRaw?.fork) ??
          asStr(roboPublicationRaw?.fork) ??
          asStr(prStatusRaw?.fork),
        author:
          asStr(prBindingRaw?.author) ??
          asStr(prStatusRaw?.author) ??
          sweepAuthor,
      };
      const st = (asStr(prStatusRaw?.state) ?? asStr(sweepPr?.state))?.toLowerCase();
      prFacts.state = st === "merged" || st === "closed" || st === "open" ? st : "open";
      prFacts.isDraft = Boolean(sweepPr?.isDraft ?? prStatusRaw?.draft);
      prFacts.headSha =
        asStr(sweepPr?.headRefOid) ?? asStr(prStatusRaw?.headSha) ?? asStr(consultRow?.sha);
      prFacts.baseSha = asStr(prStatusRaw?.baseSha);
      prFacts.changedFiles =
        asNum(prStatusRaw?.changedFiles) ??
        (Array.isArray(sweepPr?.files) ? sweepPr!.files.length : null);

      if (sweepPr) {
        readHeadChecks(prFacts, sweepPr.statusCheckRollup);
        if (sweepPr.headRefOid && asNum(sweepPr.waitingApprovalRuns) && !prFacts.failingCheckNames.length) {
          prFacts.ciState = "action_required";
          prFacts.actionRequiredWorkflowCount = Number(sweepPr.waitingApprovalRuns);
        }
        prFacts.reviewDecision = asStr(sweepPr.reviewDecision);
        if (prFacts.reviewDecision === "CHANGES_REQUESTED") {
          prFacts.pendingReviewFeedback = "GitHub incelemesinde değişiklik istendi.";
        }
        const mergeRaw = asStr(sweepPr.mergeStateStatus ?? sweepPr.mergeable)?.toUpperCase();
        if (
          mergeRaw === "CLEAN" ||
          mergeRaw === "DIRTY" ||
          mergeRaw === "BEHIND" ||
          mergeRaw === "BLOCKED" ||
          mergeRaw === "UNKNOWN"
        ) {
          prFacts.mergeState = mergeRaw;
        } else if (mergeRaw === "CONFLICTING") {
          prFacts.mergeState = "DIRTY";
        }
        const labels: string[] = Array.isArray(sweepPr.labels)
          ? sweepPr.labels
              .map((l) => (typeof l === "string" ? l : asStr(asObj(l)?.name)))
              .filter((x): x is string => Boolean(x))
          : [];
        const ratingLabel = labels.find((l) => l.startsWith("rating:"));
        if (ratingLabel) prFacts.clawSweeperRating = ratingLabel.replace(/^rating:\s*/, "");
        if (labels.some((l) => l.includes("needs proof") || l.includes("screenshot"))) {
          prFacts.needsExternalProof = true;
        }
      }
    }

    // Detect fork CI `action_required` from consultation or session summary (#202096, #201741)
    const combinedContextText = [
      asStr(localRow?.summary),
      localFullReply,
      asStr(roboRow?.summary),
      asStr(latestFollowup?.summary),
      ...consultations.flatMap((c) => c.turns.map((t) => t.answer)),
    ]
      .filter(Boolean)
      .join("\n");

    if (
      prFacts.binding && !prSweepByKey.get(canonicalCaseKey(repo, prFacts.binding.number))?.headRefOid &&
      (/action_required/i.test(combinedContextText) || /CI workflow yetkilendirmesi/i.test(combinedContextText))
    ) {
      prFacts.ciState = "action_required";
      const wfCountMatch = /(\d+|altı)\s+(?:fork\s+)?workflow/i.exec(combinedContextText);
      prFacts.actionRequiredWorkflowCount =
        wfCountMatch?.[1]?.toLowerCase() === "altı"
          ? 6
          : wfCountMatch?.[1]
            ? Number(wfCountMatch[1])
            : 1;
    }

    // Build Bridge session facts
    const bridgeFacts = defaultBridgeFacts();
    const rawPhase =
      activeOwner.kind === "local"
        ? asStr(localRow?.phase)
        : (asStr(latestFollowup?.phase) ?? asStr(roboRow?.phase));
    if (
      rawPhase === "starting" ||
      rawPhase === "running" ||
      rawPhase === "verification_pending" ||
      rawPhase === "uncertain" ||
      rawPhase === "failed" ||
      rawPhase === "stopped" ||
      rawPhase === "blocked" ||
      rawPhase === "settled" ||
      rawPhase === "published"
    ) {
      bridgeFacts.phase = rawPhase;
    } else if (rawPhase === "answered" || rawPhase === "reported" || rawPhase === "stale") {
      bridgeFacts.phase = "settled";
    }
    bridgeFacts.dispatchState = asStr(localRow?.dispatchState) ?? asStr(roboRow?.dispatchState);
    bridgeFacts.directiveAction = asStr(localRow?.directiveAction);
    bridgeFacts.directiveReason = asStr(localRow?.directiveReason);
    bridgeFacts.errorCode = asStr(localRow?.errorCode);
    bridgeFacts.errorMessage = asStr(localRow?.errorMessage);
    bridgeFacts.remainingTurnBudget = asNum(localRow?.remainingTurnBudget);
    bridgeFacts.maxTurns = asNum(localRow?.maxTurns);

    // Check #216203 duplicate third-party PR discovery (`headSha == null` on settled turn)
    if (!gitFacts.candidateSha && !prFacts.binding && localRow) {
      bridgeFacts.duplicateThirdPartyPrNumber = detectDuplicateThirdPartyPr(
        `${asStr(localRow.summary) ?? ""}\n${localFullReply ?? ""}`,
        number,
        boundPrNum,
      );
    }

    // Build uncut Turn Transcript
    const turns: AssistantTurnEnvelope[] = [];
    if (localRow && activeOwner.kind === "local") {
      const actualReply =
        localFullReply ?? asStr(localRow.summary) ?? asStr(localRow.lastReplySummary);
      const isIdleResumeBinding = Boolean(asObj(localRow.resumeEngine)) && !actualReply;
      if (
        !isIdleResumeBinding &&
        (actualReply || (bridgeFacts.phase !== "starting" && bridgeFacts.phase !== "running"))
      ) {
        const replyBody = actualReply ?? "Yerel ajan tur kaydı yüklendi.";
        turns.push({
          turnId: asStr(localRow.turnId) ?? `legacy_local_t${asNum(localRow.turnNumber) ?? 1}`,
          handoffId: asStr(localRow.handoffId) ?? "legacy_local_handoff",
          turnNumber: asNum(localRow.turnNumber) ?? 1,
          speaker: "agent",
          ownerKind: "local",
          ownerLabel: activeOwner.label,
          markdownReply: replyBody,
          createdAt: asStr(localRow.updatedAt) ?? asStr(localRow.startedAt) ?? new Date().toISOString(),
        });
      }
    } else if (roboRow && activeOwner.kind === "robo") {
      const baseSummary = asStr(roboRow.summary);
      if (baseSummary) {
        turns.push({
          turnId: asStr(roboRow.turnId) ?? "legacy_robo_t1",
          handoffId: asStr(roboRow.handoffId) ?? "legacy_robo_handoff",
          turnNumber: 1,
          speaker: "agent",
          ownerKind: "robo",
          ownerLabel: activeOwner.label,
          markdownReply: baseSummary,
          createdAt: asStr(roboRow.createdAt) ?? asStr(roboRow.updatedAt) ?? new Date().toISOString(),
        });
      }
      followups.forEach((f, idx) => {
        const fBase = asStr(f.summary) ?? asStr(f.message);
        const fSummary =
          asStr(indRun?.summary) && f === latestVerifiedFollowup
            ? `${fBase ?? ""}\n\n**Bağımsız Yerel Doğrulama:** ${asStr(indRun?.summary)}`
            : fBase;
        if (fSummary) {
          turns.push({
            turnId: asStr(f.turnId) ?? `legacy_robo_f${idx + 2}`,
            handoffId: asStr(f.handoffId) ?? asStr(roboRow.handoffId) ?? "legacy_robo_handoff",
            turnNumber: idx + 2,
            speaker: "agent",
            ownerKind: "robo",
            ownerLabel: activeOwner.label,
            markdownReply: fSummary.trim(),
            createdAt: asStr(f.createdAt) ?? asStr(roboRow.updatedAt) ?? new Date().toISOString(),
          });
        }
      });
    }

    // Determine CaseRole (`authored_pr`, `coauthored_pr`, `reviewed_pr`, or `issue_work`)
    const boundSweepKey = boundPrNum ? canonicalCaseKey(repo, boundPrNum) : null;
    const roleInfo = boundSweepKey ? prRoleByKey.get(boundSweepKey) : prRoleByKey.get(caseKey);
    const resolvedAuthor = prFacts.binding?.author ?? roleInfo?.author ?? null;
    let caseRole: CaseRole;
    if (!boundPrNum && originKind === "issue") {
      caseRole = "issue_work";
    } else if (roleInfo) {
      // If we actively launched a local or robo-work coding session on a PR, treat roboclaw-bot session PRs as coauthored_pr
      if (roleInfo.role === "reviewed_pr" && (localRow || roboRow)) {
        caseRole = "coauthored_pr";
      } else {
        caseRole = roleInfo.role;
      }
    } else if (resolvedAuthor && viewerHandle) {
      const normResolved = normalizeHandle(resolvedAuthor);
      if (normResolved === viewerHandle) {
        caseRole = "authored_pr";
      } else if (localRow || roboRow) {
        caseRole = "coauthored_pr";
      } else {
        caseRole = "reviewed_pr";
      }
    } else {
      caseRole = boundPrNum ? "authored_pr" : "issue_work";
    }

    // Auto-bind real local Git worktrees opened directly via Antigravity / Codex outside the HUD!
    const matchedExternalWt =
      caseRole !== "reviewed_pr"
        ? matchWorktreeForPr(
            discoveredWorktrees,
            prFacts.binding?.branch ?? null,
            prFacts.headSha ?? null,
            boundPrNum ?? number,
          )
        : null;

    if (activeOwner.kind === "unassigned" && matchedExternalWt) {
      const folderName = path.basename(matchedExternalWt.worktreePath);
      activeOwner = {
        kind: "local",
        provider: "local-worktree",
        targetId: "local-worktree",
        label: `Yerel Çalışma Dizini · ${folderName}`,
        shortLabel: `Yerel · ${folderName}`,
        handoffId: null,
        requestId: null,
        turnId: null,
        turnNumber: 0,
        maxTurns: null,
        worktreePath: matchedExternalWt.worktreePath,
        remoteSessionKey: null,
        remoteSessionUrl: null,
      };
      ownership.activeOwner = { ...activeOwner };
      gitFacts.worktreePath = matchedExternalWt.worktreePath;
      gitFacts.externalWorktree = !matchedExternalWt.isManagedHudWorktree;
      gitFacts.branch = matchedExternalWt.branch ?? prFacts.binding?.branch ?? null;
      gitFacts.candidateSha = matchedExternalWt.headSha ?? prFacts.headSha;
      gitFacts.verificationState = matchedExternalWt.headSha && prFacts.headSha === matchedExternalWt.headSha ? "verified" : "unverified";
    } else if (gitFacts.worktreePath) {
      gitFacts.externalWorktree = !isHudManagedWorktreePath(gitFacts.worktreePath, hudRoot);
    }

    if (turns.length === 0 && boundPrNum) {
      const sweepPr = boundSweepKey ? prSweepByKey.get(boundSweepKey) : null;
      if (caseRole === "reviewed_pr") {
        turns.push({
          turnId: `radar_rev_${number}`,
          handoffId: "radar_review_watch",
          turnNumber: 1,
          speaker: "system",
          ownerKind: "unassigned",
          ownerLabel: "İnceleyici Radarı (Salt-Okunur)",
          markdownReply: [
            `Bu PR **@${resolvedAuthor ?? "üçüncü taraf"}** tarafından açıldı; siz bu PR'a **inceleyici (reviewer)** olarak katıldınız.`,
            "",
            `- **Dal:** \`${prFacts.binding?.branch ?? "head"}\` · **Son Commit:** \`${(prFacts.headSha ?? "bilinmiyor").slice(0, 8)}\``,
            "- **Güvenlik Kuralı:** Başkasına ait PR dalına doğrudan push ve conflict rebase işlemleri kapalıdır; son commit farkını inceletebilir, LGTM/takip yorumu hazırlayabilir veya inceleme takibinden çıkarabilirsiniz.",
          ].join("\n"),
          createdAt: asStr(sweepPr?.updatedAt) ?? new Date().toISOString(),
        });
      } else if (matchedExternalWt) {
        const aheadNote =
          !matchedExternalWt.headSha || !prFacts.headSha
            ? "\n- **Durum:** Yerel HEAD ve GitHub PR dalı karşılaştırılamadı."
            : matchedExternalWt.headSha !== prFacts.headSha
            ? `\n- **Yerel İlerleme Tespit Edildi:** Yerel HEAD (\`${matchedExternalWt.headSha.slice(0, 8)}\`), GitHub PR dalından (\`${prFacts.headSha.slice(0, 8)}\`) farklı. Yayın öncesi dal geçmişini kontrol et.`
            : "\n- **Durum:** Yerel çalışma dizini HEAD'i ile GitHub PR dalı hizalı.";
        turns.push({
          turnId: `radar_wt_${number}`,
          handoffId: "local_worktree_detected",
          turnNumber: 1,
          speaker: "system",
          ownerKind: "local",
          ownerLabel: "Yerel Çalışma Dizini Keşfi (Antigravity / Codex)",
          markdownReply: [
            `**PR #${boundPrNum}** için yerel deponuzda bağlı çalışma dizini otomatik tespit edildi: \`${path.basename(matchedExternalWt.worktreePath)}\` (\`${matchedExternalWt.branch ?? "branch"}\`).`,
            aheadNote,
            consultations.length > 0
              ? `- **Yan Danışma:** Bu PR için kayıtlı **${consultations.reduce((n, c) => n + c.turns.length, 0)} danışma turu** mevcut.`
              : "- **Koruma:** Harici oluşturduğunuz bu çalışma dizini yeni bir ajana zorla devredilmez ve temizlik adımlarında asla diskten silinmez.",
          ].join("\n"),
          createdAt: asStr(sweepPr?.updatedAt) ?? new Date().toISOString(),
        });
      } else if (consultations.length > 0) {
        turns.push({
          turnId: `radar_consult_${number}`,
          handoffId: consultations[0]!.handoffId ?? "radar_consult",
          turnNumber: 1,
          speaker: "system",
          ownerKind: "unassigned",
          ownerLabel: "PR & Yan Danışma Kaydı",
          markdownReply: `**PR #${boundPrNum}** için kayıtlı **${consultations.reduce((n, c) => n + c.turns.length, 0)} yan danışma turu** bulundu. Sağ üstteki **İşlemler ▾** menüsünden yan danışma geçmişini açabilir veya yerel ajanla işi devralabilirsiniz.`,
          createdAt: consultations[0]!.updatedAt,
        });
      } else {
        turns.push({
          turnId: `radar_pr_${number}`,
          handoffId: "radar_pr_watch",
          turnNumber: 1,
          speaker: "system",
          ownerKind: "unassigned",
          ownerLabel: caseRole === "coauthored_pr" ? `Ortak PR (@${resolvedAuthor ?? "roboclaw"})` : "Açık PR Özeti",
          markdownReply: `**PR #${boundPrNum}** (\`${prFacts.binding?.branch ?? "branch"}\` · \`${(prFacts.headSha ?? "").slice(0, 8)}\`) radar takibinde. Yerel ajanla mevcut dalı devralabilir veya yan danışma başlatabilirsiniz.`,
          createdAt: asStr(sweepPr?.updatedAt) ?? new Date().toISOString(),
        });
      }
    }

    const activeKindKey =
      activeOwner.kind === "local"
        ? `local:${caseKey}`
        : activeOwner.kind === "robo"
          ? `robo:${caseKey}`
          : `consult:${caseKey}`;
    const life = lifecycleByKindAndKey.get(activeKindKey);
    const lifeMatchesActiveGeneration =
      Boolean(life?.archived) &&
      (!life?.handoffId || !activeOwner.handoffId || life.handoffId === activeOwner.handoffId) &&
      (!life?.requestId || !activeOwner.requestId || life.requestId === activeOwner.requestId);

    const activeLocalDismissed =
      activeOwner.kind === "local" &&
      (Boolean(localRow?.dismissedAt) || Boolean(localRow?.archivedAt));

    const archived =
      lifeMatchesActiveGeneration ||
      activeLocalDismissed ||
      prFacts.state === "merged" ||
      prFacts.state === "closed";

    const sweepPrForTime = boundSweepKey ? prSweepByKey.get(boundSweepKey) : null;
    const updatedAt =
      activeOwner.kind === "local"
        ? (asStr(localRow?.updatedAt) ?? asStr(roboRow?.updatedAt) ?? new Date().toISOString())
        : (asStr(roboRow?.updatedAt) ??
            asStr(consultRow?.updatedAt) ??
            asStr(localRow?.updatedAt) ??
            asStr(sweepPrForTime?.updatedAt) ??
            new Date().toISOString());

    cases.push(
      new WorkCase({
        repo,
        number,
        originKind,
        caseRole,
        prAuthor: resolvedAuthor,
        title,
        url: prFacts.binding?.url ?? asStr(roboRow?.issueUrl) ?? `https://github.com/${repo}/issues/${number}`,
        ownership,
        gitFacts,
        bridgeFacts,
        prFacts,
        turns,
        archived,
        cleanedAt: lifeMatchesActiveGeneration ? (life?.cleanedAt ?? null) : null,
        updatedAt,
      }),
    );
  }

  return cases.sort((a, b) => parseTimestampMs(b.updatedAt) - parseTimestampMs(a.updatedAt));
}

import { DatabaseSync } from "node:sqlite";
import { extractAgentRecommendation } from "./agent-guidance.mjs";
import { readReportedCommit } from "./robo-commit.mjs";

const hasTransfer = item => Boolean(item.candidate || item.publication || item.publicationIntent ||
  item.updateIntent || item.managedPublication || item.operatorPublication);

function hasPatch(raw, baseSha) {
  // Robo can return an empty fence plus the unchanged commit and tree.
  const rest = raw.replace(/^[ \t]*(\x60{3,}|~{3,})[ \t]*(?:diff|patch)[ \t]*\r?\n(?:[ \t]*\r?\n)*[ \t]*\1[ \t]*\r?$/gim, "");
  if (/^[ \t]*(?:\x60{3,}|~{3,})[ \t]*(?:diff|patch)\b|^diff --git |^--- (?:a\/|\/dev\/null)/im.test(rest)) return true;
  if (!/^RADAR_COMMIT_BASE64=/m.test(raw)) return false;
  try { return readReportedCommit(raw).digest !== baseSha; } catch { return true; }
}

function noPatchReply(entry, result) {
  const {reported, observed, rawReplyText} = result;
  if (!reported || result.dispatchState !== "settled" || result.verificationPending ||
      !reported.summaryDelta?.trim() || !rawReplyText?.trim() ||
      reported.candidateRef || reported.candidateCommitSha || entry.reportedCandidateSha ||
      (observed?.observedHeadSha && observed.observedHeadSha !== entry.baseSha) ||
      result.publicationAttempted || hasPatch(rawReplyText, entry.baseSha)) return false;
  const prUrl = entry.prBinding?.url || entry.updatePullRequest?.url;
  if (!prUrl) return false;
  const urls = [reported.prUrl, observed?.reconciledPrUrl].filter(Boolean);
  return urls.every(url => url.toLowerCase() === prUrl.toLowerCase()) &&
    (urls.length > 0 || !["open_verified","merged_verified"].includes(observed?.reconciledPrState));
}

// A settled reply is evidence for a plain answer only when the same PR has no change to publish.
export function applyRoboGuidance(entry, result) {
  if (result.dispatchState !== "settled" || result.verificationPending || !result.rawReplyText?.trim() || !result.reported) return false;
  const recommendation = extractAgentRecommendation(result.rawReplyText);
  const reportedSha = result.reported.candidateCommitSha;
  if (recommendation) entry.recommendation = recommendation;
  else delete entry.recommendation;
  if (/^[a-f0-9]{40}$/.test(reportedSha || "")) entry.reportedCandidateSha = reportedSha;
  entry.guidanceTurnId = entry.turnId;
  const noPatch = noPatchReply(entry, result) && !hasTransfer(entry);
  delete entry.canContinueWithoutPatch;
  if (noPatch && (result.reported.disposition === "blocked" ||
      (result.reported.disposition === "completed" && result.reported.blockers?.length))) entry.canContinueWithoutPatch = true;
  return noPatch && result.reported.disposition === "completed" && !result.reported.blockers?.length;
}

export function recordNoPatchAnswer(entry) {
  entry.phase = "answered";
  entry.retryCandidate = false;
  entry.message = "Mevcut PR için Robo yanıtı kaydedildi.";
}

export function canContinueBlockedFollowup(entry) {
  return entry?.phase === "blocked" && entry.dispatchState === "settled" &&
    entry.handoffId && entry.turnId && entry.guidanceTurnId === entry.turnId &&
    entry.canContinueWithoutPatch === true && !entry.reportedCandidateSha && !hasTransfer(entry);
}

// Reading old replies must not construct a bridge service, migrate its DB or open Chrome.
function openReceipts(dbPath) {
  const db = new DatabaseSync(dbPath, {readOnly:true, timeout:2500});
  try {
    const query = db.prepare(`SELECT s.target_id AS targetId, s.remote_session_url AS url, s.repo_id AS repo,
      s.pinned_base_commit_sha AS base, s.handoff_id AS handoffId, t.turn_id AS turnId,
      t.turn_number AS turnNumber, t.dispatch_state AS dispatchState, t.raw_reply_text AS rawReplyText,
      t.reported_json AS reported, t.observed_json AS observed, t.error_text AS verificationError,
      EXISTS (SELECT 1 FROM handoff_turns a WHERE a.handoff_id=s.handoff_id AND a.kind='authorize_publish') AS publicationAttempted
      FROM handoff_sessions s JOIN handoff_turns t ON t.handoff_id=s.handoff_id
      WHERE s.request_id=? AND s.mode='implement' AND s.publisher_owner='local' ORDER BY t.turn_number DESC LIMIT 1`);
    return {close:()=>db.close(), get:requestId=>query.get(requestId)};
  } catch (err) { db.close(); throw err; }
}

function readBoundReceipt(receipts, work, entry, runtime) {
  const row = receipts.get(entry.requestId);
  if (!row || entry.repo !== work.repo || entry.targetId !== work.targetId ||
      entry.chatKey !== work.chatKey || entry.storeKey !== work.storeKey ||
      row.url !== runtime.targets[work.targetId]?.sessionUrl || row.targetId !== work.targetId ||
      row.repo !== work.repo || row.base !== entry.baseSha || row.handoffId !== entry.handoffId ||
      row.turnId !== entry.turnId || row.turnNumber !== entry.turnNumber || row.dispatchState !== "settled" ||
      row.verificationError || !row.rawReplyText?.trim() || !row.reported) return null;
  return {...row,reported:JSON.parse(row.reported),observed:row.observed && JSON.parse(row.observed)};
}

export function readCandidateEvidence(work, entry, runtime) {
  if (runtime.storeKey !== work.storeKey) return null;
  const receipts = openReceipts(runtime.bridgeDbPath);
  try {
    const result = readBoundReceipt(receipts, work, entry, runtime);
    if (!result || result.publicationAttempted ||
        result.reported.candidateCommitSha !== entry.reportedCandidateSha) return null;
    const sha = entry.reportedCandidateSha;
    if (!/^[0-9a-f]{40}$/.test(sha)) return null;
    let tree = null, parents = [];
    try {
      const commit = readReportedCommit(result.rawReplyText);
      if (commit.digest !== sha) return null;
      const header = commit.bytes.toString("utf8").split("\n\n",1)[0];
      tree = /^tree ([a-f0-9]{40})$/m.exec(header)?.[1] || null;
      parents = [...header.matchAll(/^parent ([a-f0-9]{40})$/gm)].map(m=>m[1]);
    } catch { if (/^RADAR_COMMIT_BASE64=/m.test(result.rawReplyText)) return null; }
    return {sha,tree,parents};
  } finally { receipts.close(); }
}

export function hydrateRoboGuidance(work, runtime) {
  const rows = [work, ...(work.followups || [])].filter(entry => entry.dispatchState === "settled" &&
    entry.handoffId && entry.turnId && entry.requestId && entry.guidanceTurnId !== entry.turnId);
  if (!rows.length) return false;
  const receipts = openReceipts(runtime.bridgeDbPath);
  let changed = false;
  try {
    for (const entry of rows) {
      const result = readBoundReceipt(receipts, work, entry, runtime);
      if (!result) continue;
      const answered = applyRoboGuidance(entry,result);
      if (answered && entry.canRevise !== false && entry.phase === "blocked" && entry.retryCandidate === true) recordNoPatchAnswer(entry);
      changed = true;
    }
    return changed;
  } finally { receipts.close(); }
}

import { createHash } from "node:crypto";
import { browserTargets } from "./robo-targets.mjs";
import { candidateGitDir, parseRoboArtifact, prepareCandidate as reconstruct } from "./robo-work-publication.mjs";
import { storeRoboCommit } from "./robo-commit.mjs";
import { followRoboTurn } from "./robo-turn.mjs";

const sha40 = /^[0-9a-f]{40}$/;
const publisher = "roboclaw-bot";
function requireThat(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { code: "MANAGED_PUBLICATION_CONFLICT" });
}

function publishNote(work, transfer) {
  if (work.updatePullRequest) {
    return `Update only the existing ${work.updatePullRequest.url} as ${publisher}. It must still be open on ${work.branch} at ${work.baseSha}. Fast-forward from that parent to the tested tree ${transfer.treeSha}. Do not open a new PR, merge, force push or edit the PR body. Verify the head and tree on GitHub.`;
  }
  return `The authorized Stage 2 operation is exactly one DRAFT pull request as ${publisher} in ${work.repo} against ${work.baseBranch}, for #${work.issueNumber}. Use the approved Git tree ${transfer.treeSha}, include Closes #${work.issueNumber} and the actual test evidence. Check the issue and duplicate PRs first. Never merge, push to the base branch, force-push or change another PR. Return the URL, head and author in Turkish.`;
}

function envelope(work, transfer, gitDir) {
  return {
    schemaVersion: "0.2", requestId: transfer.requestId, workspaceId: work.repo,
    mode: "publish_unchanged", publisherOwner: "remote_gated",
    title: `#${work.issueNumber} · Doğrulanan Robo yamasını yayımla`,
    outcome: `Prepare the original tested commit ${transfer.sourceSha} from this chat. Keep its tree ${transfer.treeSha} and parent ${work.baseSha}. The operator transferred publication from the implementation handoff to this two-stage handoff. Stage 1 is read only. Return RADAR_COMMIT_BASE64=<base64 of the exact raw git cat-file commit ${transfer.sourceSha} output> on one line. Include candidateCommitSha and candidateRef both equal to ${transfer.sourceSha} and disposition ready_for_publish_gate in handoff-result. Do not push or open a PR in Stage 1. After independent verification, Stage 2 requires a separate operator authorization. ${publishNote(work, transfer)}`,
    gitContext: { repoId: work.repo, remoteUrlOrPath: gitDir, localRepoPath: gitDir,
      pinnedBaseCommitSha: work.baseSha, expectedTreeSha: transfer.treeSha,
      ...(work.updatePullRequest && {updatePullRequest: work.updatePullRequest}) },
    requestedCapabilities: { allowCodeEdit: false, allowBranchPush: false, allowManagedPublishStage: false },
    priorEvidence: [{ sourceRef: work.handoffId + "/" + work.turnId, claim: "Tested implementation and original Git commit." },
      { sourceRef: work.issueUrl, claim: `Managed publication mode ${transfer.prMode}; publisher ${publisher}.` }],
    acceptanceCriteria: ["Return the original Git commit and tree for independent verification before publication."]
  };
}

function checkSuccessor(row, transfer, work, url, gitDir) {
  const { session, turn } = row || {};
  requireThat(session?.requestId === transfer.requestId && session.repoId === work.repo &&
    session.envelope?.gitContext?.updatePullRequest?.url === work.updatePullRequest?.url &&
    session.envelope?.gitContext?.updatePullRequest?.expectedHeadSha === work.updatePullRequest?.expectedHeadSha &&
    session.mode === "publish_unchanged" && session.publisherOwner === "remote_gated" &&
    session.targetId === work.targetId && session.remoteSessionUrl === url &&
    session.expectedTreeSha === transfer.treeSha && session.pinnedBaseCommitSha === work.baseSha &&
    session.remoteUrlOrPath === gitDir &&
    session.envelope?.priorEvidence?.some(e => e.sourceRef === work.handoffId + "/" + work.turnId) &&
    session.envelope.priorEvidence.some(e => e.sourceRef === work.issueUrl &&
      e.claim === `Managed publication mode ${transfer.prMode}; publisher ${publisher}.`) &&
    (!transfer.handoffId || transfer.handoffId === session.handoffId) && turn?.turnId,
    "Kayıtlı yayın görevi seçilen sohbet, aday veya PR türüyle eşleşmedi.");
}

// Older branch-based Stage 1 attempts could collect a commit from the chat but could
// not verify a remote-only ref. Only a settled, named predecessor with no publish
// turn can be superseded by a local-verification handoff.
function verifyPredecessor(row, work, url, treeSha, prMode, requestId) {
  const { session, turn, ledger } = row;
  const prModeFlag = prMode === "ready" ? "draft:false" : "draft:true";
  requireThat(session?.requestId === requestId && session.repoId === work.repo &&
    session.targetId === work.targetId && session.remoteSessionUrl === url &&
    session.remoteUrlOrPath === "https://github.com/" + work.repo + ".git" &&
    session.pinnedBaseCommitSha === work.baseSha && session.expectedTreeSha === treeSha &&
    session.mode === "publish_unchanged" && session.publisherOwner === "remote_gated" &&
    session.lifecycleStatus === "settled" && turn?.dispatchState === "settled" &&
    ["initial","continue"].includes(turn.kind) && !turn.reported?.prUrl && !turn.observed?.reconciledPrUrl &&
    !turn.observed?.reachableRefVerified && ledger && !ledger.attempted && !ledger.prUrl &&
    ["none","uncertain_in_flight"].includes(ledger.prState) &&
    session.envelope?.priorEvidence?.some(e => e.sourceRef === work.handoffId + "/" + work.turnId) &&
    session.envelope.priorEvidence.some(e => e.sourceRef === work.issueUrl) &&
    session.envelope.outcome.includes(prModeFlag),
    "Önceki yayın görevinin kapsamı veya yayın durumu kesinleşmedi.");
}

function project(result, transfer, targetId) {
  requireThat(result?.handoffId && result.turnId && result.targetId === targetId &&
    (!transfer.handoffId || transfer.handoffId === result.handoffId) &&
    (!transfer.turnNumber || result.turnNumber >= transfer.turnNumber) &&
    (transfer.turnNumber !== result.turnNumber || result.turnId === transfer.turnId),
    "Yayın görevinin handoff veya tur kimliği değişti.");
  const seen = result.observed;
  const directive = result.orchestratorDirective?.action;
  Object.assign(transfer, {
    handoffId: result.handoffId, turnId: result.turnId, turnNumber: result.turnNumber,
    dispatchState: result.dispatchState, directive, verificationPending: !!result.verificationPending,
    observedHeadSha: seen?.observedHeadSha ?? null, observedTreeSha: seen?.observedTreeSha ?? null,
    reportedPrUrl: transfer.prMode === "update" ? (seen?.reconciledPrState === "open_verified" ? seen.reconciledPrUrl : null) :
      seen?.reconciledPrUrl || result.reported?.prUrl || null,
    message: result.verificationError || result.reported?.blockers?.join("\n") || result.orchestratorDirective?.reason || ""
  });
  if (transfer.reportedPrUrl) return "reported";
  if (result.verificationPending) return "blocked";
  if (result.dispatchState === "settled") {
    const verified = seen?.reachableRefVerified && seen.baseIsAncestor && seen.lockedPathsClean &&
      seen.treeMatchesExpected && seen.observedTreeSha === transfer.treeSha &&
      seen.observedHeadSha === transfer.sourceSha && result.reported?.candidateCommitSha === transfer.sourceSha;
    return directive === "AUTHORIZE_REMOTE_PUBLISH" && verified ? "gate" : "blocked";
  }
  if (result.dispatchState === "uncertain" || ["RESTORE_BROWSER","ESCALATE_TO_HUMAN"].includes(directive)) return "uncertain";
  return ["prepared","dispatch_pending","dispatched"].includes(result.dispatchState) ? "pending" : "blocked";
}

// The caller owns the issue writer lock and closes the same service after the turn settles.
export async function managedPublication({ mode, root, work, runtime, service, recorded, write, opts,
  prepareCandidate = reconstruct, storeCommit = storeRoboCommit }) {
  requireThat(work && work.handoffId === opts.expectedHandoffId && work.turnId === opts.expectedTurnId,
    "Seçilen kaynak handoff veya tur değişti.");
  const target = browserTargets(runtime).find(([key]) => key === work.targetId)?.[1];
  requireThat(target && runtime.storeKey === work.storeKey &&
    createHash("sha256").update(target.sessionUrl).digest("hex") === work.chatKey,
    "Kayıtlı Robo sohbet adresi veya Clawhandoff deposu değişti.");
  const parent = await recorded(work.requestId);
  requireThat(parent?.session?.handoffId === work.handoffId && parent.session.requestId === work.requestId &&
    parent.session.targetId === work.targetId && parent.session.remoteSessionUrl === target.sessionUrl &&
    parent.session.repoId === work.repo && parent.session.publisherOwner === "local" &&
    parent.turn?.turnId === work.turnId && parent.turn.dispatchState === "settled" &&
    ["completed","ready_for_publish_gate"].includes(parent.turn.reported?.disposition) && !parent.turn.reported.prUrl,
    "Uygulama turunun kaydı seçilen Robo işiyle eşleşmedi.");
  const { expectedTree: treeSha } = parseRoboArtifact(parent.turn.rawReplyText);
  const sourceSha = parent.turn.reported.candidateCommitSha;
  requireThat(sha40.test(sourceSha ?? "") && (!work.candidate || work.candidate.treeSha === treeSha),
    "Özgün Robo commit’i ve aday ağacı eşleşmedi.");
  const gitDir = candidateGitDir(root, work);
  const prMode = opts.prMode ?? work.managedPublication?.prMode;
  requireThat(work.updatePullRequest ? prMode === "update" : ["ready", "draft"].includes(prMode), "Yayın işleminin türü değişti.");
  const requestId = work.updatePullRequest ? `${work.requestId}-publish` : `radar-robo-publish-${work.issueNumber}-${treeSha}`;
  const initial = await recorded(requestId, { publicationLedger: true });
  const predecessor = initial && initial.session?.remoteUrlOrPath !== gitDir ? initial : null;
  if (predecessor) verifyPredecessor(predecessor, work, target.sessionUrl, treeSha, prMode, requestId);
  const identity = { requestId: predecessor ? requestId + "-local" : requestId,
    ...(predecessor ? { predecessorHandoffId: predecessor.session.handoffId } : {}),
    repo: work.repo, issueNumber: work.issueNumber, parentHandoffId: work.handoffId, sourceTurnId: work.turnId,
    baseSha: work.baseSha, sourceSha, treeSha, targetId: work.targetId, author: publisher, prMode };
  let transfer = work.managedPublication;
  if (transfer) {
    requireThat(Object.entries(identity).every(([k,v]) => transfer[k] === v), "Yayın isteğinin adayı veya PR türü değişti.");
  } else {
    requireThat(mode === "managed-prepare" && ["review","blocked"].includes(work.phase) &&
      !work.publication && !work.publicationIntent && !work.prStatus?.url &&
      (work.candidate || work.retryCandidate), "Bu kart Robo ile yayın hazırlığına uygun değil.");
    work.candidate ??= await prepareCandidate({ root, work, rawReply: parent.turn.rawReplyText });
    requireThat(work.candidate.treeSha === treeSha, "Yerelde doğrulanan Git ağacı Robo yamasıyla eşleşmedi.");
    transfer = work.managedPublication = { ...identity, phase: "preparing" };
    await write();
  }
  let row = predecessor ? await recorded(transfer.requestId) : initial;
  if (row) checkSuccessor(row, transfer, work, target.sessionUrl, gitDir);
  const save = async result => {
    transfer.phase = project(result, transfer, work.targetId);
    await write();
    return transfer.phase;
  };
  const importCommit = rawReply => storeCommit({ gitDir, rawReply, expectedSha: sourceSha, expectedTree: treeSha, baseSha: work.baseSha });
  if (!row && !["managed-prepare","managed-resume"].includes(mode)) {
    transfer.phase = "uncertain";
    transfer.message = "Köprüde yayın isteği bulunamadı. Hazırlığa devam edebilirsiniz.";
    await write();
    return { ok: true, work };
  }
  let result;
  try {
    if (!row) {
      requireThat(!transfer.handoffId, "Önceden kaydedilen yayın handoff’u kayıp.");
      const rawCommit = [parent.turn.rawReplyText, predecessor?.turn.rawReplyText].find(raw => /^RADAR_COMMIT_BASE64=/m.test(raw ?? ""));
      if (rawCommit) await importCommit(rawCommit);
      result = await service.startHandoff({ targetId: work.targetId, envelope: envelope(work,transfer,gitDir), waitBudgetMs: 1000 });
    } else {
      result = await service.inspectHandoff({ handoffId: row.session.handoffId, expectedTurnId: row.turn.turnId });
      await save(result);
      if (mode === "managed-status" || mode === "managed-prepare") return { ok: true, work };
      if (mode === "managed-authorize") {
        if (row.turn.kind === "authorize_publish" && transfer.approvedTurnId === opts.expectedManagedTurnId &&
          transfer.approvedSha === opts.expectedSha) return { ok: true, work };
        requireThat(transfer.phase === "gate" && opts.expectedManagedTurnId === result.turnId &&
          opts.expectedSha === sourceSha && opts.prMode === transfer.prMode && row.turn.kind !== "authorize_publish",
          "Açık yayın onayı bu turun doğrulanan commit’i ve PR türüyle eşleşmiyor.");
        transfer.approvedTurnId = result.turnId;
        transfer.approvedSha = sourceSha;
        transfer.phase = "authorizing";
        await write();
        result = await service.continueHandoff({ handoffId: result.handoffId, intent: "authorize_publish",
          message: publishNote(work, transfer), waitBudgetMs: 1000 });
      } else {
        requireThat(mode === "managed-resume" && opts.expectedManagedTurnId === result.turnId,
          "Devam edilecek yayın turu değişti.");
        if (!result.verificationPending && (result.dispatchState === "uncertain" ||
            result.orchestratorDirective?.action === "RESTORE_BROWSER")) {
          result = await service.attachHandoff({ handoffId: result.handoffId, expectedTurnId: result.turnId, waitBudgetMs: 1000 });
        }
      }
    }
    await followRoboTurn(service, result, async observed => {
      result = observed;
      return save(observed);
    });
    row = await recorded(transfer.requestId);
    if (transfer.phase === "blocked" && row?.turn?.kind !== "authorize_publish") {
      checkSuccessor(row, transfer, work, target.sessionUrl, gitDir);
      requireThat(row.turn.turnId === result.turnId, "Git doğrulamasından önce yayın turu değişti.");
      const raw = row.turn.rawReplyText || "";
      if (/^RADAR_COMMIT_BASE64=/m.test(raw)) {
        const original = await importCommit(raw);
        requireThat(original.sha === sourceSha && original.treeSha === treeSha && original.gitDir === gitDir,
          "Gelen commit kaynak adayla eşleşmedi.");
        if (result.verificationPending) result = await service.retryVerification({ handoffId: result.handoffId, turnId: result.turnId });
        if (!result.verificationPending && result.dispatchState === "settled") {
          result = await service.verifyGit({ handoffId: result.handoffId, candidateRef: sourceSha });
        }
        await save(result);
      }
    }
  } catch (error) {
    // Bridge writes intent before sending. On uncertainty refresh only inspects that exact intent.
    if (error.code === "MANAGED_PUBLICATION_CONFLICT") throw error;
    transfer.phase = error.code === "INVALID_ROBO_COMMIT" ? "blocked" : "uncertain";
    transfer.message = String(error.message || error);
    await write();
    throw error;
  }
  return { ok: true, work };
}

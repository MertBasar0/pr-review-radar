import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { inspectWorkChatBlocker } from "./robo-chat-reuse.mjs";
import { managedPublication } from "./robo-managed.mjs";
import { readWorkPrStatus, rereadBoundPullRequest, verifyFollowupHead } from "./robo-pr-status.mjs";
import { followRoboTurn } from "./robo-turn.mjs";
import { fetchLocalPr } from "./local-followups.mjs";
import { makeConsultEnvelope } from "./robo-consult.mjs";
import { canContinueBlockedFollowup, hydrateRoboGuidance } from "./robo-guidance.mjs";
import { verificationProof } from "./tested-pr-update.mjs";

const terminal = new Set(["published", "answered", "failed", "stale", "closed"]);
const requireThat = (condition, message) => {
  if (!condition) throw Object.assign(new Error(message), {code:"FOLLOWUP_CONFLICT"});
};
const sourceFailure = (code, message) => Object.assign(new Error(message), {code});

function conflictReadError(error) {
  if (error.code !== "PR_STATUS_CONFLICT") return error;
  return sourceFailure(error.bindingChange ? "SOURCE_TARGET_CHANGED" : "SOURCE_UNVERIFIED",
    error.bindingChange || "PR’ın kayıtlı depo, hedef dal, kaynak dal ve yazarla eşleştiği doğrulanamadı.");
}

function checkSourceHead(pr, headSha) {
  if (typeof headSha !== "string" || !/^[a-f0-9]{40}$/.test(headSha)) {
    throw sourceFailure("SOURCE_HEAD_CHANGED", "Görevde onaylanan commit bilgisi eksik. PR’ı ve taslağı yeniden kontrol edin.");
  }
  if (pr.state !== "open") throw sourceFailure("SOURCE_PR_CLOSED", pr.state === "merged" ? "Görevin bağlı olduğu PR birleştirildi." : "Görevin bağlı olduğu PR kapatıldı.");
  if (pr.headSha !== headSha) throw sourceFailure("SOURCE_HEAD_CHANGED",
    "PR dalı değişti (" + headSha.slice(0,8) + " → " + pr.headSha.slice(0,8) + "). Görevi yeni commit için gözden geçirin.");
}

async function confirmConflict(work, first, headSha, get, wait = sleep) {
  let current = first;
  for (const pause of [0, 1500, 3000, 5000]) {
    if (pause) {
      await wait(pause);
      try { current = await rereadBoundPullRequest(work, first, get); }
      catch (error) { throw conflictReadError(error); }
      checkSourceHead(current, headSha);
    }
    if (current.mergeable === true) throw sourceFailure("SOURCE_CLEARED", "GitHub bu commit’in hedef dalla çakışmadığını doğruladı.");
    if (current.mergeable === false) return current;
  }
  throw sourceFailure("SOURCE_PENDING", "GitHub çakışmayı hâlâ hesaplıyor. Kısa bir süre sonra yeniden deneyin.");
}

async function confirmSelectedSource(root, repo, pr, source, fetch) {
  let snapshot;
  try { snapshot = await fetch(root, repo, pr.number); }
  catch { throw sourceFailure("SOURCE_UNVERIFIED","Seçilen kaynağın güncel GitHub kaydı okunamadı."); }
  if (snapshot?.number !== pr.number || snapshot.repo?.toLowerCase() !== repo ||
      !["OPEN","CLOSED","MERGED"].includes(snapshot.state) || !/^[a-f0-9]{40}$/.test(snapshot.headRefOid || "")) {
    throw sourceFailure("SOURCE_UNVERIFIED","Kaynağın PR ve commit bilgileri eksik veya seçili PR ile eşleşmiyor.");
  }
  checkSourceHead({state:snapshot.state.toLowerCase(),headSha:snapshot.headRefOid},pr.headSha);
  if (source.kind === "ci") {
    if (snapshot.ciState === "failed" && snapshot.failingCheckUrls?.includes(source.url)) return;
    const states = {passed:"geçti",pending:"sürüyor",approval_required:"onay bekliyor",cancelled:"iptal edildi"};
    if (Object.hasOwn(states,snapshot.ciState)) throw sourceFailure("SOURCE_CHANGED","Seçilen başarısız CI koşusu güncel değil. Bu commit için CI " + states[snapshot.ciState] + ".");
    if (snapshot.ciState === "failed" && snapshot.failingCheckUrls?.length) throw sourceFailure("SOURCE_CHANGED",
      "CI başarısız, ancak seçtiğin koşunun bağlantısı güncel başarısız koşular arasında yok.");
    throw sourceFailure("SOURCE_UNVERIFIED","Seçilen CI koşusunun sonucu bu commit için doğrulanamadı.");
  }
  if (!["thread","comment"].includes(source.kind)) throw sourceFailure("SOURCE_UNVERIFIED","Görevdeki kaynak türü tanınmadı.");
  const thread = source.kind === "thread";
  const rows = thread ? snapshot.reviewThreads : snapshot.commentRevisions;
  const label = thread ? "İnceleme konuşması" : "PR yorumu";
  const row = rows?.find(r=>r.id === source.sourceId);
  if (!row) {
    if (thread && snapshot.reviewThreadsComplete) throw sourceFailure("SOURCE_CHANGED","Seçilen konuşma GitHub’ın güncel inceleme listesinde artık yer almıyor.");
    throw sourceFailure("SOURCE_UNVERIFIED",label + " görülebilen kayıtlarda bulunamadı. Kaldırıldığı doğrulanamadı.");
  }
  if (row.url !== source.url) throw sourceFailure("SOURCE_CHANGED",label + " için kayıtlı bağlantı değişti.");
  if (row.resolved) throw sourceFailure("SOURCE_CHANGED","Seçilen inceleme konuşması çözüldü.");
  if (row.outdated) throw sourceFailure("SOURCE_CHANGED","Seçilen inceleme konuşması artık eski bir kod satırına bağlı.");
  if (!row.revision || !source.revision) throw sourceFailure("SOURCE_UNVERIFIED",label + " için güncel sürüm bilgisi eksik.");
  if (row.revision !== source.revision) throw sourceFailure("SOURCE_CHANGED","Seçilen kaynak değişti. " + label + " sen taslağı açtıktan sonra güncellendi.");
}

// Only store the routing information. The saved reply remains with its original bridge turn.
export function recordWorkChatBlocker(work, blocker) {
  if (blocker.state === "available") {
    delete work.chatBlocker;
    return;
  }
  const {state,targetId,handoffId,turnId,previousTitle,canVerify,savedReply,message} = blocker;
  work.chatBlocker = {state,targetId,handoffId,turnId,previousTitle,canVerify,savedReply,message,
    checkedAt:new Date().toISOString()};
}

async function requireAvailableChat(root, work, runtime, write) {
  const blocker = await inspectWorkChatBlocker(root, work, runtime);
  recordWorkChatBlocker(work, blocker);
  if (blocker.state !== "available") {
    await write();
    throw Object.assign(new Error(blocker.message), {code:"ROBO_CHAT_HELD", reuse:work.chatBlocker});
  }
}

// Inspect the saved bridge receipt without opening a browser or calling attach.
// A busy writer can still be waiting in a different process for the same reply.
export async function readSavedTurn(work, runtime) {
  const follow = work.followups?.at(-1);
  const rows = follow ? [work, ...work.followups] : [work];
  const {service, recorded} = await runtime.open();
  try {
    const parts = [];
    for (const entry of rows) {
      const row = await recorded(entry.requestId,{turnHistory:true});
      const match = row?.session?.repoId === work.repo && row.session.targetId === work.targetId &&
        row.session.remoteSessionUrl === runtime.targets[work.targetId].sessionUrl &&
        (!entry.handoffId || row.session.handoffId === entry.handoffId) &&
        (!entry.turnId || row.turn?.turnId === entry.turnId);
      const previous = match && row.turns?.filter(t => t.turnNumber < row.turn.turnNumber);
      if (previous) for (const turn of previous) {
        parts.push(["Tur " + turn.turnNumber, turn.rawReplyText || turn.reported?.summaryDelta || "Kayıtlı yanıt yok."].join("\n"));
      }
      const text = match && row.turn?.rawReplyText || entry.summary || entry.message || "Kaydedilmiş yanıt henüz yok.";
      parts.push([entry.operation?.task, text, entry.passiveObservation?.text].filter(Boolean).join("\n\n"));
    }
    return parts.join("\n\n────────\n\n");
  } finally { await service.close(); }
}

// This explicit browser observation does not enter the bridge's attach/retry
// path, which is allowed to submit a composer draft. It can see a reply after
// the HUD was closed without authorizing another message.
export async function observeTurn(runtime, target, row) {
  const key = row.turn?.idempotencyKey;
  requireThat(key && row.session.targetId === target.targetId && row.session.remoteSessionUrl === target.sessionUrl,
    "Sohbette izlenecek özgün gönderim kaydı doğrulanamadı.");
  if (runtime.observeWorkTurn) return runtime.observeWorkTurn(target,row);
  const entry = pathToFileURL(runtime.entry);
  const {ChromeChat} = await import(new URL("./chrome-chat.js",entry));
  const {inspectBrowserTurn} = await import(new URL("./browser-turn.js",entry));
  const chat = new ChromeChat({...target.browserMcp,sessionUrl:target.sessionUrl,basePath:target.basePath});
  try {
    const view = await chat.observe(key);
    if (view.health !== "ready" || !view.transcript) return {state:"uncertain"};
    const observed = inspectBrowserTurn(view.transcript,key,!!row.turn.runId || row.turn.dispatchState === "dispatched");
    // An empty composer is proof only while the bridge still has the original,
    // unclaimed intent. A claimed request may be in flight with an empty composer.
    const unsent = observed.state === "absent" && view.busy === false && !row.turn.runId &&
      (view.draft === "request" || (view.draft === "empty" && row.turn.dispatchState === "prepared"));
    return {state:observed.state, text:observed.text, unsent};
  } finally { await chat.close(); }
}

export async function handleRoboFollowup({root, work, opts, write, runtime, publication, githubGet,
  makeEnvelope, inspectResult, workTarget, getOperation, commitDraft, checkOwner}) {
  requireThat(work?.handoffId && work.handoffId === opts.expectedHandoffId &&
    work.turnId === opts.expectedTurnId && work.prStatus?.number, "Bağlı PR veya kaynak tur değişti.");
  const {target} = workTarget(runtime, work.targetId, work);
  const history = work.followups ??= [];
  let follow = history.at(-1);
  const start = opts.mode === "pr-followup";
  const refresh = opts.mode === "followup-check";
  const attached = work.originKind === "pull_request";
  const draft=follow?.localVerification?.correctionDraft;
  const correction=attached && start && opts.expectedCorrectionTurn===follow?.turnId && draft?.operationId && draft.operationId===opts.operationId &&
    draft.turnId===follow.turnId && draft.sha===follow.reportedCandidateSha && draft.headSha===opts.expectedSha &&
    follow.phase==="blocked" && follow.dispatchState==="settled" && !follow.localVerification.pushIntent &&
    !follow.updateIntent && !follow.managedPublication && draft.task===String(opts.task).trim();
  if (attached && start) {
    const blocked = work.phase === "blocked" && work.canRevise && !work.candidate && !work.updateIntent &&
      !work.managedPublication && !work.operatorPublication && !work.publication && !work.publicationIntent;
    requireThat(work.dispatchState === "settled" && (blocked || ["answered","published","closed"].includes(work.phase)),
      "İlk PR turu bitmeden veya hazır aday kapatılmadan yeni bir talimat gönderilemez.");
  }
  if (start) {
    const replay = history.find(item => item.operation.id === opts.operationId);
    if (replay) {
      requireThat(replay.operation.task === String(opts.task).trim() && replay.baseSha === opts.expectedSha &&
        ["kind","url","sourceId","revision"].every(key => replay.source?.[key] === opts.source?.[key]), "İşlem kimliği başka bir göreve ait.");
      return {ok:true, work};
    }
    if (follow?.phase === "blocked" && follow.dispatchState === "settled" && follow.guidanceTurnId !== follow.turnId &&
        runtime.bridgeDbPath && hydrateRoboGuidance(work,runtime)) await write();
    if (opts.expectedCorrectionTurn) requireThat(correction,"Düzeltme taslağının kaynak turu veya içeriği değişti. Önizlemeyi yeniden açın.");
    requireThat(!follow || terminal.has(follow.phase) || canContinueBlockedFollowup(follow) || correction,
      "Takip turunun sonucu veya adayın durumu henüz doğrulanmadı. Kayıtlı turu kontrol edin.");
  } else {
    requireThat(follow && follow.operation.id === opts.operationId, "Seçilen takip işi değişti.");
    if (opts.mode === "followup-close") {
      requireThat(["review","blocked"].includes(follow.phase) && follow.dispatchState === "settled" && !follow.managedPublication && !follow.updateIntent,
        "Devam eden bir gönderim veya yayın kapatılamaz.");
      follow.phase = "closed"; await write(); return {ok:true, work};
    }
  }
  const checkConflict = start && opts.source?.kind === "conflict";
  const sourceUrl = "https://github.com/" + work.repo + "/pull/" + work.prStatus.number;
  const {status:pr, checkedAt} = await readWorkPrStatus(work, {}, githubGet).catch(error => {
    throw start && opts.source ? conflictReadError(error) : error;
  });
  if (start && opts.source && (pr?.url !== sourceUrl || (checkConflict && opts.source.url !== sourceUrl))) {
    throw sourceFailure("SOURCE_TARGET_CHANGED", "Taslağın bağlı olduğu PR, kayıtlı PR ile eşleşmedi.");
  }
  work.prStatus = pr; work.prCheckedAt = checkedAt;
  await write();
  if (start && opts.source) checkSourceHead(pr, opts.expectedSha);
  const authorVerified = attached ? pr?.authorId === work.prBinding.authorId :
    pr?.author?.toLowerCase() === "roboclaw-bot" && pr.authorId === 309084314;
  requireThat(authorVerified && pr?.state === "open" &&
    pr.url === "https://github.com/" + work.repo + "/pull/" + pr.number, "Açık PR ve kayıtlı yazarı doğrulanamadı.");
  if (attached && !start && terminal.has(follow.phase)) return {ok:true,work};
  if (!start && pr.headSha !== follow.baseSha) {
    const localUpdate = attached && follow.updateIntent?.sha === pr.headSha && follow.candidate?.sha === pr.headSha &&
      follow.updateIntent?.expectedHead === follow.baseSha;
    if (localUpdate || (follow.managedPublication?.approvedTurnId && await verifyFollowupHead(pr, follow, githubGet))) {
      follow.phase = "published"; follow.publishedHead = pr.headSha; follow.message = "Onaylanan değişiklik GitHub’da doğrulandı.";
    } else {
      follow.phase = "stale"; follow.message = "Uzak dal değişti. Bu tur için dal onayı geçersiz.";
    }
    await write(); return {ok:true, work};
  }
  if (start) {
    requireThat(pr.headSha === opts.expectedSha, "GitHub dalı değişti. Güncel commit ile takip görevini tekrar gözden geçirin.");
    if (correction && draft.kind==="lint") {
      const v=follow.localVerification;
      requireThat(v.phase==="reported" && v.candidateSha===draft.sha && v.independentTestRun?.candidateSha===draft.sha &&
        v.sourceTurnId===follow.turnId && v.sourceHandoffId===follow.handoffId &&
        draft.targetId===work.targetId && draft.storeKey===work.storeKey && draft.chatKey===work.chatKey &&
        draft.proof===verificationProof(v),"Lint sonucu veya Robo sohbeti değişti. Önizlemeyi yeniden açın.");
    } else if (correction) requireThat(pr.baseSha===draft.baseSha,"Hedef dal değişti. Kayıtlı düzeltme görevini yeni önizlemede güncelleyin.");
    const operation = getOperation({...opts,mode:"revise"});
    if (checkConflict) {
      try {
        const confirmed = await confirmConflict(work, pr, opts.expectedSha, githubGet, runtime.waitForMergeability);
        // Other fields (including patch evidence) still describe the original base.
        if (confirmed.baseSha === pr.baseSha) pr.mergeable = confirmed.mergeable;
      } catch (error) {
        if (["SOURCE_HEAD_CHANGED","SOURCE_CLEARED","SOURCE_PR_CLOSED"].includes(error.code)) {
          // Refresh the card for a new operator decision without carrying the old
          // patch proof onto an unverified head or binding a replacement PR.
          const latest = await readWorkPrStatus(work, {}, githubGet).catch(() => null);
          if (latest?.status?.url === sourceUrl) {
            work.prStatus = latest.status; work.prCheckedAt = latest.checkedAt;
            await write();
          }
        }
        throw error;
      }
    } else if (opts.source?.kind === "scope") {
      const proof = pr.roboProof;
      if (!proof || proof.repo !== work.repo || proof.issueNumber !== work.issueNumber || proof.number !== pr.number ||
          proof.handoffId !== work.handoffId || proof.turnId !== work.turnId || opts.source.url !== pr.url ||
          !/^[a-f0-9]{40}$/.test(opts.source.sourceId || "") || opts.source.sourceId !== proof.verifiedHeadSha ||
          opts.source.revision !== pr.headSha ||
          (work.candidate && (work.candidate.treeSha !== proof.tree || work.candidate.baseSha !== proof.baseSha))) {
        throw sourceFailure("SOURCE_CHANGED","Dosya karşılaştırması bu işin doğrulanmış yayını ve güncel PR commit’iyle eşleşmedi. Kapsamı yeniden kontrol edin.");
      }
    } else if (opts.source) {
      await confirmSelectedSource(root,work.repo,pr,opts.source,runtime.fetchPrSnapshot || fetchLocalPr);
    }
    await requireAvailableChat(root, work, runtime, write);
    follow = {repo:work.repo, issueNumber:work.issueNumber, issueUrl:work.issueUrl, title:work.title,
      ...(attached && {originKind:work.originKind,prBinding:work.prBinding}),
      baseSha:pr.headSha, baseBranch:work.baseBranch, targetId:work.targetId, storeKey:work.storeKey, chatKey:work.chatKey,source:opts.source,
      prNumber:pr.number, branch:pr.branch, updatePullRequest:{url:pr.url, expectedHeadSha:pr.headSha},
      artifactOwnerHandoffId:work.handoffId, operation, createdAt:new Date().toISOString(),
      requestId:"radar-work-" + createHash("sha256").update(JSON.stringify([work.repo,pr.number,pr.headSha,operation.id])).digest("hex").slice(0,40),
      phase:"pending", dispatchState:"prepared"};
    const recordIntent = async () => { history.push(follow); await write(); };
    if (commitDraft) await commitDraft(recordIntent);
    else await recordIntent();
  }
  const {service,recorded} = await runtime.open({singleMessage:true});
  try {
    if (start || (!follow.managedPublication && (refresh || opts.mode === "followup-recover"))) {
      let result;
      const receipt = await recorded(follow.requestId);
      if (receipt) {
        requireThat(receipt.session.targetId === work.targetId && receipt.session.repoId === work.repo &&
          receipt.session.remoteSessionUrl === target.sessionUrl && receipt.session.pinnedBaseCommitSha === follow.baseSha &&
          (!follow.handoffId || follow.handoffId === receipt.session.handoffId), "Tur ve hedef sohbet eşleşmedi.");
        result = await service.inspectHandoff({handoffId:receipt.session.handoffId,expectedTurnId:receipt.turn.turnId});
        if (opts.mode === "followup-recover") {
          requireThat(!follow.managedPublication, "Yayın hazırlanmış. Yayın durumunu karttan kontrol edin.");
          if (result.verificationPending) {
            result = await service.retryVerification({handoffId:result.handoffId,turnId:result.turnId});
          } else if (!["settled","failed","aborted"].includes(result.dispatchState)) {
            const seen = await observeTurn(runtime,target,receipt);
            requireThat(seen.state === "completed" || seen.unsent,
              "Tur hâlâ çalışıyor veya teslimi belirsiz. Aynı talimat tekrar gönderilmedi.");
            result = await service.attachHandoff({handoffId:result.handoffId,expectedTurnId:result.turnId,waitBudgetMs:1000});
          }
        }
      } else if (start) {
        let envelope;
        if (follow.source?.kind === "scope") {
          envelope = makeConsultEnvelope({...follow,kind:"issue",pr:pr.number,sha:pr.headSha}, follow.operation.task);
          envelope.priorEvidence.push({sourceRef:`https://github.com/${work.repo}/compare/${follow.source.sourceId}...${pr.headSha}`,
            claim:"Doğrulanmış Robo yayını ile güncel PR commit’inin karşılaştırması."});
        } else {
          envelope = makeEnvelope(follow);
          envelope.title = (work.repo + "#" + work.issueNumber + " · PR #" + pr.number + " takip görevi").slice(0,160);
          envelope.outcome = `Mevcut ${pr.url} PR’ının ${pr.branch} dalında ${pr.headSha} commit’inden başla. Kapsam bu PR.\n` +
            envelope.outcome + "\nYeni PR açma. Yama varsa gerçek candidateCommitSha bildir. Kod gerekmiyorsa diff veya commit eklemeden disposition=completed ile Türkçe sonucu ve gerekçeyi ver.";
          envelope.priorEvidence.push({sourceRef:pr.url,claim:"Açık PR · " + pr.headSha});
        }
        if (checkOwner) {
          try { await checkOwner(); }
          catch (error) {
            follow.phase = "closed"; follow.message = error.message; await write();
            throw error;
          }
        }
        result = await service.startHandoff({targetId:work.targetId,envelope,waitBudgetMs:1000});
      } else {
        follow.phase = "failed"; follow.message = "Köprüde bu isteğe ait gönderim kaydı bulunamadı.";
        await write(); return {ok:true,work};
      }
      const save = async observed => {
        await inspectResult(follow,observed,root,publication);
        await write(); return follow.phase;
      };
      if (start || opts.mode === "followup-recover") await followRoboTurn(service,result,save);
      else await save(result);
    } else {
      const modes = {"followup-prepare":"managed-prepare","followup-authorize":"managed-authorize","followup-check":"managed-status","followup-recover":"managed-resume"};
      requireThat(modes[opts.mode] && follow.candidate, "Doğrulanmış takip yaması gerekli.");
      if (opts.mode === "followup-prepare") {
        requireThat(opts.expectedSha === follow.candidate.sha && follow.phase === "review", "Onaylanacak aday değişti.");
        await requireAvailableChat(root, work, runtime, write);
      }
      if (opts.mode === "followup-recover" && follow.managedPublication) {
        const row = await recorded(follow.managedPublication.requestId);
        if (row && !["settled","aborted","failed"].includes(row.turn.dispatchState)) {
          const seen = await observeTurn(runtime,target,row);
          requireThat(seen.unsent || seen.state === "completed", "Yayın turunun gönderim sonucu bekleniyor. Talimat tekrarlanmadı.");
        }
      }
      if (opts.mode === "followup-authorize") requireThat(opts.action === "confirm", "Bu PR dalı için açık gönderim onayı gerekiyor.");
      await managedPublication({mode:modes[opts.mode],root,work:follow,runtime,service,recorded,write,opts:{
        ...opts,prMode:"update",expectedHandoffId:follow.handoffId,expectedTurnId:follow.turnId
      },prepareCandidate:publication.prepareCandidate,storeCommit:publication.storeCommit});
      const transfer = follow.managedPublication;
      follow.phase = transfer.phase === "gate" ? "gate" : "publishing";
      follow.message = transfer.message;
      if (transfer.approvedTurnId) {
        const latest = await readWorkPrStatus(work,{},githubGet);
        work.prStatus = latest.status; work.prCheckedAt = latest.checkedAt;
        if (await verifyFollowupHead(latest.status,follow,githubGet)) {
          follow.phase = "published"; follow.publishedHead = latest.status.headSha;
          follow.message = "Onaylanan değişiklik GitHub’da doğrulandı.";
        }
      }
      await write();
    }
    return {ok:true,work};
  } catch (err) {
    if (start && follow.phase === "pending") {
      follow.phase = "uncertain"; follow.message = "Gönderim sonucu doğrulanamadı. Kayıtlı turu kontrol edin."; await write();
    }
    if (follow.managedPublication) {
      follow.phase = follow.managedPublication.phase === "gate" ? "gate" : "publishing";
      follow.message = follow.managedPublication.message; await write();
    }
    throw err;
  } finally { await service.close(); }
}

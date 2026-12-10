import fs from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { roboWorkFile } from "./handoff-store.mjs";
import { liveRuntime } from "./robo-consult.mjs";
import { browserTargets } from "./robo-targets.mjs";
import { acquireFileLock, atomicRecord, readRecord } from "./state-files.mjs";

const failure = (code, message) => Object.assign(new Error(message), { code });
const changed = () => failure("ROBO_CHAT_CHANGED", "Sohbetin önceki işi veya turu değişti. Kartı yeniden açıp kontrol edin.");

// BridgeStore can look up an ID but does not list the owners of a composer. Use one
// read-only snapshot, including live WAL records. Writes use Clawhandoff's store API.
async function activeTurns(runtime, target, details = false) {
  if (runtime.readActiveRoboTurns) return runtime.readActiveRoboTurns(target);
  const dbPath = runtime.bridgeDbPath;
  try { await fs.stat(dbPath); } catch (err) { if (err.code === "ENOENT") return []; throw err; }
  const { DatabaseSync } = await import("node:sqlite");
  const { parseBrowserSessionRoute, sameBrowserSessionUrl } = await import(new URL("./config.js", pathToFileURL(runtime.entry)));
  const route = parseBrowserSessionRoute(target.sessionUrl, target.basePath, target.agentId);
  if (!route) throw failure("TARGET_CHANGED", "Seçilen sohbetin adresi doğrulanamadı.");
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
  try {
    const extra = details ? `json_extract(s.envelope_json, '$.priorEvidence') evidence,
      json_extract(s.envelope_json, '$.gitContext.updatePullRequest.url') updateUrl,
      s.remote_session_url sessionUrl, t.raw_reply_text rawReply, t.reported_json reported, t.error_text verificationError,` : "";
    const rows = db.prepare(`SELECT ${extra} s.handoff_id handoffId, s.request_id requestId, s.repo_id repo, s.title,
      s.target_id targetId, s.remote_session_key sessionKey, s.publisher_owner publisher, s.mode,
      t.turn_id turnId, t.kind, t.dispatch_state dispatchState, t.idempotency_key turnKey, t.run_id runId,
      (t.raw_reply_text IS NOT NULL OR t.reported_json IS NOT NULL) savedReply,
      EXISTS (SELECT 1 FROM handoff_turns pub WHERE pub.handoff_id=s.handoff_id AND pub.kind='authorize_publish') attempted,
      p.pr_state prState, p.pr_url prUrl
      FROM handoff_sessions s LEFT JOIN handoff_turns t ON t.handoff_id=s.handoff_id AND
        t.turn_number=(SELECT MAX(t2.turn_number) FROM handoff_turns t2 WHERE t2.handoff_id=s.handoff_id)
      LEFT JOIN publication_ledger p ON p.handoff_id=s.handoff_id
      WHERE s.lifecycle_status IN ('running','uncertain') AND s.remote_session_key LIKE 'browser:%'`).all();
    return rows.filter(row => row.sessionKey === "browser:" + route.identity ||
      sameBrowserSessionUrl(row.sessionKey.slice(8), target.sessionUrl, target.basePath));
  } finally { db.close(); }
}

function ownerCard(root, row) {
  const prefix = row.requestId.startsWith("radar-robo-") ? "Robo danışması · " : "";
  if (!row.title.startsWith(prefix + row.repo + "#")) return null;
  const number = /^([1-9]\d*)(?:\s|$)/.exec(row.title.slice((prefix + row.repo + "#").length))?.[1];
  const issue = Number(number);
  if (!Number.isSafeInteger(issue) || !/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(row.repo) ||
      [".", ".."].includes(row.repo.split("/")[1])) return null;
  if (!prefix && !row.requestId.startsWith("radar-work-")) return null;
  const work = roboWorkFile(root, row.repo, issue);
  return { issue, file: prefix ? path.join(root, "state", "robo-consults", path.basename(work)) : work };
}

async function lookup(root, targetId, runtime, details = false) {
  const target = browserTargets(runtime).find(([id]) => id === targetId)?.[1];
  if (!target) throw failure("TARGET_MISSING", "Seçilen Robo sohbeti bu yapılandırmada yok.");
  const rows = await activeTurns(runtime, target, details);
  const base = { ok: true, targetId, targetLabel: runtime.targetLabels?.[targetId] || targetId, canRelease: false };
  if (!rows.length) return { info: { ...base, state: "available", message: "Sohbet yeni iş için kullanılabilir." } };
  const [row] = rows, owner = ownerCard(root, row);
  const card = owner ? await readRecord(owner.file) : null;
  const info = { ...base, state: "protected", handoffId: row.handoffId, turnId: row.turnId,
    previousRepo: row.repo, previousTitle: row.title, previousIssue: owner?.issue, dispatchState: row.dispatchState };
  if (rows.length !== 1 || row.targetId !== targetId || !row.turnId || !row.turnKey) {
    info.message = "Bu sohbete bağlı takip kaydı tek bir hedef ve turla eşleştirilemedi.";
  } else if (row.savedReply || row.attempted || row.prUrl || !["none", "uncertain_in_flight", null].includes(row.prState) ||
      !["initial", "continue"].includes(row.kind) || !["none", "local"].includes(row.publisher) || row.mode === "publish_unchanged") {
    info.message = "Önceki turun yanıtı veya yayın işlemi doğrulama bekliyor. Önce ilgili işi kontrol edin.";
  } else if (!owner || !card || card.requestId !== row.requestId || card.handoffId !== row.handoffId ||
      card.turnId !== row.turnId || card.targetId !== targetId || card.storeKey !== runtime.storeKey ||
      card.repo !== row.repo || card.issueNumber !== owner.issue) {
    info.message = "Önceki turun sahibi geçerli bir Radar kartıyla eşleşmiyor. Clawhandoff üzerinden kontrol edin.";
  } else if (card.publicationIntent || card.operatorPublication || card.managedPublication ||
      !["uncertain", "dispatched", "prepared"].includes(row.dispatchState)) {
    info.message = "Önceki kartta bir yayın devri veya sonuçlanmamış başka bir işlem var. Önce o kartı kontrol edin.";
  } else {
    Object.assign(info, { state: "blocked", canRelease: true,
      message: `Sohbet ${row.repo}#${owner.issue} için açık bir Clawhandoff takibine bağlı. Önceki işin bittiğini doğrulayıp takibi kapatabilirsiniz.` });
  }
  return { info, row, owner, card, target, single: rows.length === 1 };
}

export async function inspectRoboChatForReuse(root, targetId, runtimeOverride) {
  return (await lookup(root, targetId, runtimeOverride || await liveRuntime(root))).info;
}

// A turn started outside this HUD may hold the same conversation. Only its verified
// PR binding can make the saved reply and non-dispatching checkpoint retry available here.
function sameWorkPr(work, row) {
  const pr = work.prStatus;
  if (typeof work.repo !== "string" || work.repo.toLowerCase() !== row.repo?.toLowerCase() ||
      !Number.isSafeInteger(pr?.number) || pr.number < 1) return false;
  const url = `https://github.com/${work.repo}/pull/${pr.number}`.toLowerCase();
  if (pr.url?.toLowerCase() !== url) return false;
  if (row.updateUrl) return row.updateUrl.toLowerCase() === url;
  const number = /^PR\s+#([1-9]\d*)(?=[\s:·-]|$)/i.exec(row.title || "")?.[1];
  if (Number(number) !== pr.number) return false;
  const sources = row.evidence ? JSON.parse(row.evidence) : [];
  return Array.isArray(sources) && sources.some(source =>
    typeof source?.sourceRef === "string" && source.sourceRef.split("#",1)[0].toLowerCase() === url);
}

export async function inspectWorkChatBlocker(root, work, runtime) {
  runtime ??= await liveRuntime(root);
  const target = runtime.targets[work.targetId];
  if (!target || work.storeKey !== runtime.storeKey ||
      work.chatKey !== createHash("sha256").update(target.sessionUrl).digest("hex")) throw changed();
  const {info, row, single} = await lookup(root,work.targetId,runtime,true);
  const blocker = {...info, canVerify:false, savedReply:false, reply:""};
  if (!single || !row || row.targetId !== work.targetId || row.sessionUrl !== target.sessionUrl ||
      !row.handoffId || !row.turnId || !row.turnKey || !sameWorkPr(work,row)) return blocker;
  if (!row.rawReply?.trim() || !row.reported) return blocker;
  blocker.savedReply = true;
  blocker.reply = row.rawReply.replace(/^[ \t]*Bridge-Reply:[ \t]*\S+[ \t]*$/gim, "")
    .replace(/`{3}handoff-result\s*[\s\S]*?`{3}/gi,"").trim() || JSON.parse(row.reported)?.summaryDelta || "";
  blocker.canVerify = ["initial","continue"].includes(row.kind) && row.mode === "implement" &&
    ["dispatched","uncertain"].includes(row.dispatchState) && !row.attempted &&
    !row.prUrl && [null,"none","uncertain_in_flight"].includes(row.prState);
  if (blocker.canVerify) {
    blocker.verificationError = row.verificationError;
    blocker.message = "Aynı PR için önceki Robo yanıtı kaydedildi. Git doğrulaması bekliyor.";
  }
  return blocker;
}

export async function verifyWorkChatBlocker(root, work, runtime, blockerHandoffId, blockerTurnId) {
  runtime ??= await liveRuntime(root);
  const info = await inspectWorkChatBlocker(root, work, runtime);
  if (!info.canVerify || info.handoffId !== blockerHandoffId || info.turnId !== blockerTurnId) throw changed();
  const {service} = await runtime.open();
  try {
    const before = await service.inspectHandoff({handoffId:blockerHandoffId, expectedTurnId:blockerTurnId});
    if (!before.verificationPending || before.handoffId !== blockerHandoffId || before.turnId !== blockerTurnId ||
        before.targetId !== work.targetId || before.remoteSessionUrl !== runtime.targets[work.targetId].sessionUrl) throw changed();
    // This API checks the selected checkpoint and can only verify and persist its result.
    // attachHandoff can dispatch, so it must never be used as a fallback.
    await service.retryVerification({handoffId:blockerHandoffId, turnId:blockerTurnId});
  } finally { await service.close(); }
  return inspectWorkChatBlocker(root, work, runtime);
}

async function observe(runtime, target, row) {
  if (runtime.observeRoboTurnForReuse) return runtime.observeRoboTurnForReuse(target, row);
  const entry = pathToFileURL(runtime.entry);
  const { ChromeChat } = await import(new URL("./chrome-chat.js", entry));
  const { inspectBrowserTurn } = await import(new URL("./browser-turn.js", entry));
  const chat = new ChromeChat({ ...target.browserMcp, sessionUrl: target.sessionUrl, basePath: target.basePath });
  try {
    const view = await chat.observe(row.turnKey);
    const page = view.transcript ? JSON.parse(view.transcript) : null;
    const receipt = page?.ready && inspectBrowserTurn(view.transcript, row.turnKey, row.dispatchState === "dispatched" || !!row.runId);
    // A classified old turn may already be finished while a later manual turn is queued.
    const tail = page?.messages?.at(-1);
    const pending = tail?.role === "user" || tail?.loading || tail?.settling || tail?.loadError ||
      page?.messages?.some(m => m.unconfirmed || m.sendState || m.ambiguousReply);
    // An idle page can be between tool calls. Only a later, finished manual exchange
    // after this exact request shows that an otherwise ambiguous turn is in the past.
    const messages = page?.messages || [];
    const isRequest = m => m.role === "user" && m.text === "Bridge-Turn: " + row.turnKey;
    const own = messages.findIndex(isRequest);
    const after = own >= 0 ? messages.slice(own + 1) : [];
    const manual = after.findIndex((m, i) => m.role === "user" && !m.nudge && !m.text && after[i - 1]?.role !== "failure");
    const laterFinished = manual >= 0 && after.slice(manual + 1).some(m =>
      m.role === "assistant" && !m.loading && !m.settling && !m.loadError);
    const markedReply = messages.some(m => m.role === "assistant" && m.text?.split(/\r?\n/, 1)[0] === "Bridge-Reply: " + row.turnKey);
    return { health: view.health, busy: view.busy, draft: view.draft, state: receipt?.state,
      pending: pending || messages.filter(isRequest).length > 1, laterFinished, markedReply };
  } finally { await chat.close(); }
}

async function closeLocalTurn(runtime, row, reason) {
  if (runtime.closeStaleRoboTurn) return runtime.closeStaleRoboTurn(row, reason);
  const { BridgeStore } = await import(pathToFileURL(runtime.entry));
  const db = new BridgeStore(runtime.bridgeDbPath);
  try {
    // This is the compare-and-set used by abortHandoff(localOnly). Its public
    // store variant also refuses a checkpoint arriving during the observation.
    const closed = db.markAborted(row.handoffId, row.turnId, reason, new Date().toISOString(), row.dispatchState, false);
    if (!closed) return false;
    return db.withTransaction(() => {
      const turn = db.getLatestTurn(row.handoffId);
      return db.getSession(row.handoffId)?.lifecycleStatus === "aborted" &&
        turn?.turnId === row.turnId && turn.dispatchState === "aborted";
    }, "read");
  } finally { db.close(); }
}

// Called only after the operator confirms the old work ended. This never calls
// attach: on an uncertain turn attach may submit an unsent draft or send a nudge.
export async function releaseRoboChatForReuse(root, targetId, expectedHandoffId, expectedTurnId, runtimeOverride) {
  const runtime = runtimeOverride || await liveRuntime(root);
  async function pinned() {
    const result = await lookup(root, targetId, runtime);
    if (!expectedHandoffId || !expectedTurnId || result.info.handoffId !== expectedHandoffId ||
        result.info.turnId !== expectedTurnId) throw changed();
    if (!result.info.canRelease) throw failure("ROBO_CHAT_PROTECTED", result.info.message);
    return result;
  }
  const initial = await pinned();
  const lock = await acquireFileLock(initial.owner.file + ".writers", 200);
  if (!lock.acquired) throw failure("ROBO_CHAT_BUSY", "Önceki kartta hâlâ bir işlem sürüyor. İşlem bitince tekrar deneyin.");
  try {
    const { target, row } = await pinned();
    let seen;
    try { seen = await observe(runtime, target, row); }
    catch (err) {
      if (err.code !== "TARGET_UNAVAILABLE") throw err;
      throw failure("ROBO_CHAT_UNREADABLE", "Önceki işin durumunu okumak için Robo sohbetini tek bir Chrome sekmesinde açık tutup bağlantıya izin verin.");
    }
    if (seen.health !== "ready" || !seen.state) throw failure("ROBO_CHAT_UNREADABLE", "Sohbet şu an okunamıyor. Robo sekmesini ve bağlantısını kontrol edin.");
    if (seen.state === "completed" || seen.markedReply) throw failure("ROBO_CHAT_REPLY_READY",
      `Robo önceki tura yanıt verdi. #${initial.info.previousIssue} kartında “Gönderimi ve takibi sürdür” ile yanıtı alın. Ardından yeni işi başlatabilirsiniz.`);
    if (seen.busy !== false || seen.draft !== "empty" || seen.pending ||
        !(["absent", "failed"].includes(seen.state) || (seen.state === "uncertain" && seen.laterFinished))) {
      throw failure("ROBO_CHAT_BUSY", "Sohbette devam eden bir yanıt, bekleyen mesaj veya taslak var. Önce Robo sekmesini kontrol edin.");
    }
    const { info, owner, card, row: latest } = await pinned();
    if (latest.dispatchState !== row.dispatchState || latest.turnKey !== row.turnKey || latest.runId !== row.runId) throw changed();
    const message = "Operatör önceki çalışmanın bittiğini doğruladı. Bu turun yerel takibi kapatıldı.";
    if (!await closeLocalTurn(runtime, latest, message)) throw changed();
    Object.assign(card, { phase: "failed", dispatchState: "aborted", message, updatedAt: new Date().toISOString() });
    if ("canRevise" in card) card.canRevise = false;
    let cardUpdated = true;
    try { await atomicRecord(owner.file, card); } catch { cardUpdated = false; }
    const after = await inspectRoboChatForReuse(root, targetId, runtime);
    return { ...after, released: true, releasedHandoffId: info.handoffId, releasedTurnId: info.turnId, cardUpdated,
      ...(!cardUpdated && { message: `Yerel takip kapatıldı. #${info.previousIssue} kartını güncellemek için durumunu kontrol edin.` }) };
  } finally { await lock.release(); }
}

import { createHash } from "node:crypto";
import { closeSync, fsyncSync, openSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { candidateGitDir, parseRoboArtifact, prepareCandidate } from "./robo-work-publication.mjs";
import { readRecord } from "./state-files.mjs";

const sha = /^[a-f0-9]{40}$/;
const digest = parts => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
function requireThat(condition, message) {
  if (!condition) throw Object.assign(new Error(message), { code: "OPERATOR_PUBLICATION_CONFLICT" });
}

function noPublication(row) {
  const ledger = row.ledger ?? row.publicationLedger;
  return ledger && !ledger.attempted && !ledger.prUrl && ["none", "uncertain_in_flight"].includes(ledger.prState) &&
    ["initial", "continue"].includes(row.turn?.kind) && !row.turn.verificationPending &&
    !row.turn.reported?.prUrl && !row.turn.observed?.reconciledPrUrl;
}

function cleanLedger(row) {
  return noPublication(row) && row.session?.lifecycleStatus === "settled" && row.turn.dispatchState === "settled";
}

function closedObjectRequest(row, work) {
  const { session, turn } = row;
  // A closed commit-object lookup cannot authorize a PR. No accepted run or reply
  // may remain, and the predecessor must explicitly name the exact source turn.
  return noPublication(row) && session.lifecycleStatus === "aborted" && turn.dispatchState === "aborted" &&
    session.mode === "publish_unchanged" && session.publisherOwner === "remote_gated" && turn.kind === "continue" &&
    !turn.runId && !turn.rawReplyText && !turn.reported && session.pinnedBaseCommitSha === work.baseSha &&
    session.envelope?.priorEvidence?.some(e => e.sourceRef === work.handoffId + "/" + work.turnId) &&
    /RADAR_COMMIT_BASE64/.test(turn.promptText) && /git cat-file commit/i.test(turn.promptText) &&
    /salt okunur|read.only/i.test(turn.promptText) && /yayın yapma|do not publish/i.test(turn.promptText);
}

async function sourceRecord(work, target, recorded) {
  const row = await recorded(work.requestId, { publicationLedger: true });
  requireThat(row?.session.handoffId === work.handoffId && row.turn?.turnId === work.turnId &&
    row.session.requestId === work.requestId && row.session.targetId === work.targetId &&
    row.session.repoId === work.repo && row.session.pinnedBaseCommitSha === work.baseSha &&
    row.session.remoteSessionUrl === target.sessionUrl && row.session.publisherOwner === "local" && cleanLedger(row),
    "Uygulama oturumu, sohbet veya yayın durumu değişti. Kartı yeniden kontrol edin.");
  return row;
}

async function checkOtherPublishers(work, state, recorded) {
  const managed = work.managedPublication;
  requireThat(!work.publicationIntent && !work.publication?.prNumber && !work.prStatus?.number &&
    (!managed || (managed.phase === "blocked" && !managed.reportedPrUrl && !managed.authorizationAttempted)),
    "Bu kartta başka bir yayın veya PR kaydı var. Önce mevcut işlemi kontrol edin.");
  const id = "radar-robo-publish-" + work.issueNumber + "-" + state.treeSha;
  const ids = new Set([id, id + "-local", managed?.requestId].filter(Boolean));
  for (const requestId of ids) {
    const row = await recorded(requestId, { publicationLedger: true });
    if (row) requireThat((cleanLedger(row) || closedObjectRequest(row, work)) && row.session.targetId === work.targetId &&
      row.session.repoId === work.repo && row.session.expectedTreeSha === state.treeSha,
      "Aynı aday için yönetilen yayın devam ediyor veya yayın sonucu belirsiz.");
  }
}

function instruction(work, state) {
  const mode = state.prMode === "ready" ? "incelemeye hazır (draft:false)" : "taslak (draft:true)";
  return [
    "Bridge-Turn: " + state.marker, "",
    "Bu, HUD'da operatörün açıkça onayladığı bağımsız yayın talimatıdır. Handoff'un yönetilen yayın aşamasını veya onun kaydını değiştirme.",
    "Uygulama kaynağı: " + state.handoffId + " / " + state.turnId + ".",
    `Bu Robo sohbetinin kendi yayın aracıyla roboclaw-bot olarak ${work.repo}#${work.issueNumber} için ${work.baseBranch} tabanına tam bir ${mode} PR aç.`,
    `Onaylanan taban ${state.baseSha}, test edilmiş ağaç ${state.treeSha}. Yalnızca bu dosyaların onaylanan farkını yayımla: ${JSON.stringify(state.files)}.`,
    "Yayın aracı yeni commit oluşturabilir. Dosya içerikleri, ağaç ve karşılaştırma tabanına göre fark birebir aynı kalmalı. Aksi halde dur.",
    `Önce issue'yu ve açık PR'ları kontrol et. Aynı yamayı zaten yayımladıysan mevcut PR URL'sini ver. Issue kapalıysa veya rakip PR varsa ikinci PR açma; durumu bildir.`,
    `Açıklamaya Closes #${work.issueNumber} ve gerçekten çalıştırdığın testlerin sonuçlarını ekle. Merge, force-push veya taban dala push yapma.`,
    "Yanıtını Türkçe yaz. Yanıtın ilk satırı tam olarak aşağıdaki işaret, doğrulanmış bir PR varsa bir sonraki satırı PR-URL: <gerçek GitHub PR adresi> olsun.",
    "Bridge-Reply: " + state.marker,
  ].join("\n");
}

function readMarker(snapshot, state) {
  requireThat(snapshot.ready && Array.isArray(snapshot.messages), "Robo sohbeti okunamadı.");
  const rows = snapshot.messages;
  const own = rows.filter(row => row.role === "user" && row.text === "Bridge-Turn: " + state.marker);
  if (!own.length) return {};
  if (own.length !== 1 || own[0].unconfirmed || own[0].sendState) return { uncertain: true };
  const following = rows.slice(rows.indexOf(own[0]) + 1);
  const end = following.findIndex(row => row.role === "user");
  const segment = end === -1 ? following : following.slice(0, end);
  const replies = segment.filter(row => row.role === "assistant" && !row.loading && !row.settling &&
    !row.loadError && !row.ambiguousReply && row.text?.split(/\r?\n/, 1)[0] === "Bridge-Reply: " + state.marker);
  if (replies.length !== 1) return { sent: true, uncertain: end >= 0 || replies.length > 1 };
  const prefix = "https://github.com/" + state.repo + "/pull/";
  const urls = replies[0].text.split(/\r?\n/).map(line => /^PR-URL:\s*(https:\/\/\S+)\s*$/.exec(line)?.[1]).filter(Boolean);
  if (urls.length === 1 && urls[0].startsWith(prefix) && /^[1-9]\d*$/.test(urls[0].slice(prefix.length))) return { url: urls[0] };
  return { sent: true, uncertain: true, replied: true };
}

async function browserFor(runtime, target) {
  const { ChromeChat } = await import(new URL("./chrome-chat.js", pathToFileURL(runtime.entry)));
  return new ChromeChat({ ...target.browserMcp, sessionUrl: target.sessionUrl, basePath: target.basePath });
}

// The browser callback must synchronously commit a one-shot receipt before it types or clicks.
// A crash after this claim permits observation only, even if the browser response was lost.
function claimOnce(file, state, mode = "operator-publish", prompt) {
  let fd;
  try { fd = openSync(file, "wx"); }
  catch (err) { if (err.code === "EEXIST") return false; throw err; }
  try {
    writeFileSync(fd, JSON.stringify({ marker: state.marker, treeSha: state.treeSha, prMode: state.prMode, mode, prompt }));
    fsyncSync(fd);
  } finally { closeSync(fd); }
  return true;
}

export async function operatorPublication({ root, mode, work, runtime, recorded, write, opts, target,
  openChat = browserFor, reconstruct = prepareCandidate, waitBudgetMs = 180_000, wait = delay }) {
  requireThat(["operator-publish", "operator-observe", "operator-manual"].includes(mode) &&
    work.handoffId && work.handoffId === opts.expectedHandoffId && work.turnId && work.turnId === opts.expectedTurnId &&
    target?.transport === "browser" && target.agentId?.toLowerCase() === "roboclaw" && target.targetId === work.targetId &&
    work.storeKey === runtime.storeKey && work.chatKey === createHash("sha256").update(target.sessionUrl).digest("hex"),
    "Onaylanan Robo sohbeti, handoff veya tur kartla eşleşmedi.");
  let state = work.operatorPublication;
  if (mode !== "operator-observe") requireThat(opts.confirmOperator === true && ["ready", "draft"].includes(opts.prMode),
    "Operatör yayını için bu oturumda PR türüyle birlikte açık onay gerekiyor.");
  if (!state) {
    requireThat(mode === "operator-publish", "Bu kartta bir operatör yayını başlatılmamış.");
    const parent = await sourceRecord(work, target, recorded);
    const { expectedTree } = parseRoboArtifact(parent.turn.rawReplyText);
    requireThat(!opts.expectedTree || opts.expectedTree === expectedTree, "Onaylanan ağaç Robo yanıtıyla eşleşmedi.");
    await checkOtherPublishers(work, { treeSha: expectedTree }, recorded);
    const candidate = await reconstruct({ root, work, rawReply: parent.turn.rawReplyText });
    requireThat(candidate.treeSha === expectedTree && candidate.baseSha === work.baseSha && sha.test(candidate.sha) &&
      Array.isArray(candidate.files) && candidate.files.length, "Yama kaydedilen Git ağacıyla doğrulanamadı.");
    work.candidate = candidate;
    state = work.operatorPublication = {
      repo: work.repo, issueNumber: work.issueNumber, handoffId: work.handoffId, turnId: work.turnId, targetId: work.targetId,
      baseSha: work.baseSha, baseBranch: work.baseBranch, treeSha: expectedTree, files: candidate.files, prMode: opts.prMode,
      marker: "operator_" + digest([work.repo, work.issueNumber, work.handoffId, work.turnId, expectedTree]),
      phase: "prepared", message: "Operatör yayın talimatı hazır.",
    };
    await write();
  }
  requireThat(state.handoffId === work.handoffId && state.turnId === work.turnId && state.targetId === work.targetId &&
    state.repo === work.repo && state.issueNumber === work.issueNumber && state.baseBranch === work.baseBranch &&
    state.baseSha === work.baseSha && state.treeSha === work.candidate?.treeSha &&
    JSON.stringify(state.files) === JSON.stringify(work.candidate.files) &&
    state.marker === "operator_" + digest([work.repo, work.issueNumber, work.handoffId, work.turnId, state.treeSha]) &&
    (!opts.prMode || state.prMode === opts.prMode) && (!opts.expectedTree || opts.expectedTree === state.treeSha),
    "Kayıtlı yayın isteği seçilen işle eşleşmedi.");
  if (state.reportedPrUrl || state.phase === "published") {
    requireThat(mode !== "operator-manual", "Bu yayın için zaten bir PR bildirilmiş. GitHub kaydını kontrol edin.");
    return { ok: true, work };
  }
  const claim = path.join(path.dirname(candidateGitDir(root, work)), state.marker + ".claim");
  const exists = () => fs.stat(claim).then(() => true, e => { if (e.code === "ENOENT") return false; throw e; });
  const set = async (phase, message) => {
    if (state.phase === phase && state.message === message) return;
    state.phase = phase; state.message = message; await write();
  };
  if (mode === "operator-manual") {
    requireThat(["prepared", "manual"].includes(state.phase), "Gönderim başlatılmış veya sonucu belirsiz. Aynı talimatı tekrar göndermeyin.");
    await sourceRecord(work, target, recorded);
    await checkOtherPublishers(work, state, recorded);
    await fs.mkdir(path.dirname(claim), { recursive: true });
    if (state.phase === "prepared") claimOnce(claim, state, mode, instruction(work, state));
    const receipt = await readRecord(claim);
    requireThat(receipt?.mode === mode && receipt.marker === state.marker && receipt.treeSha === state.treeSha &&
      receipt.prMode === state.prMode && typeof receipt.prompt === "string" &&
      receipt.prompt.startsWith("Bridge-Turn: " + state.marker + "\n"),
      "Bu yayın otomatik gönderim için ayrılmış veya elle devir kaydı doğrulanamadı.");
    await set("manual", "Talimatı kayıtlı Robo sohbetine bir kez yapıştırıp gönderin.");
    return { ok: true, work, operatorPrompt: receipt.prompt };
  }
  async function updateFromChat(seen) {
    if (seen.url) {
      state.reportedPrUrl = seen.url;
      await set("reported", "Robo bir PR bildirdi. GitHub doğrulaması bekleniyor.");
    } else if (seen.uncertain) {
      await set("uncertain", seen.replied ? "Robo yanıtında bu depoya ait doğrulanabilir PR adresi bulunamadı." : "Gönderim veya yanıt kesinleştirilemedi. Robo sohbetini kontrol edin.");
    } else if (seen.sent) {
      await set("sent", "Talimat sohbette görünüyor. Robo'nun yanıtı bekleniyor.");
    }
  }
  const chat = await openChat(runtime, target);
  try {
    const observed = await chat.observe(state.marker);
    requireThat(observed.health === "ready" && observed.transcript, "Robo sohbeti hazır değil. Bağlantıyı kontrol edin.");
    const seen = readMarker(JSON.parse(observed.transcript), state);
    let follow = !seen.replied && (seen.sent || state.phase === "sent");
    if (seen.url || seen.uncertain || seen.sent) {
      await updateFromChat(seen);
    } else if (state.phase === "manual") {
      // Only the operator can send the reserved clipboard prompt.
    } else if (await exists() || ["sent", "uncertain"].includes(state.phase)) {
      await set("uncertain", "Gönderim kaydı var. Robo sohbetini kontrol edin.");
    } else if (mode === "operator-publish") {
      requireThat(!observed.busy && observed.draft === "empty", "Robo sohbeti çalışıyor veya yazı alanında taslak var. Sohbeti kontrol edin.");
      await sourceRecord(work, target, recorded);
      await checkOtherPublishers(work, state, recorded);
      await fs.mkdir(path.dirname(claim), { recursive: true });
      await set("submitting", "Operatörün yayın talimatı gönderiliyor.");
      try {
        const outcome = await chat.send(instruction(work, state), () => claimOnce(claim, state));
        follow = true;
        if (outcome === "sent") await set("sent", "Yayın talimatı Robo'ya gönderildi.");
        else await set("uncertain", "Gönderim doğrulanamadı. Aynı Robo sohbetini kontrol edin.");
      } catch (error) {
        if (!(await exists())) {
          await set("prepared", "Komut henüz gönderilmedi. Robo sohbetini kontrol edip tekrar deneyebilirsiniz.");
          throw error;
        }
        await set("uncertain", "Komutun gönderim sonucu belirsiz. Aynı Robo sohbetini kontrol edin.");
        follow = true;
      }
    } else if (state.phase === "submitting") {
      await set("prepared", "Komut için bir gönderim kaydı oluşmamış. Yeniden gönderebilirsiniz.");
    }
    if (mode === "operator-publish" && follow) {
      const deadline = Date.now() + waitBudgetMs;
      while (!state.reportedPrUrl && Date.now() < deadline) {
        await wait(Math.min(3000, deadline - Date.now()));
        const next = await chat.observe(state.marker);
        if (next.health !== "ready" || !next.transcript) break;
        const seenNext = readMarker(JSON.parse(next.transcript), state);
        await updateFromChat(seenNext);
        if (seenNext.uncertain) break;
      }
    }
    return { ok: true, work };
  } catch (error) {
    if (error.code !== "TARGET_UNAVAILABLE") throw error;
    const claimed = await exists();
    const message = claimed
      ? "Chrome bağlantısı kesildi. Aynı Robo sekmesini açıp gönderimin durumunu kontrol edin."
      : "Talimat henüz gönderilmedi. Robo sekmesini öne getirip Chrome bağlantısına izin verdikten sonra gönderimi sürdürün.";
    if (state.phase !== "manual") await set(claimed ? "uncertain" : "prepared", message);
    throw Object.assign(new Error(message), {code:"TARGET_UNAVAILABLE"});
  } finally { await chat.close(); }
}

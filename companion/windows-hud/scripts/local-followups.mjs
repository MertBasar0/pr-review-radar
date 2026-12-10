import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { atomicRecord } from "./state-files.mjs";

const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sha = /^[0-9a-f]{40}$/;
function requireValue(ok, message) { if (!ok) throw new Error(message); }

function directory(root, s) {
  requireValue(/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(s.repo) && Number.isSafeInteger(s.issueNumber) &&
    s.issueNumber > 0 && /^[\w-]+$/.test(s.handoffId), "Oturum kaydı doğrulanamadı.");
  return path.join(root,"state","handoffs","turns",...s.repo.toLowerCase().split("/"),String(s.issueNumber),s.handoffId,"followups");
}

export async function fetchLocalPr(root, repo, number) {
  let file = path.join(root,"scripts","watch-and-vet-engine.mjs");
  try { await fs.access(file); } catch { file = path.resolve(root,"../../templates/pr-review-radar/workspace/scripts/watch-and-vet-engine.mjs"); }
  const { fetchTrackedPrSnapshot } = await import(pathToFileURL(file));
  const config = JSON.parse((await fs.readFile(path.join(root,"state","config.json"),"utf8")).replace(/^\uFEFF/,""));
  return (await fetchTrackedPrSnapshot(repo,number,config.watch?.ignoredChecks || [])).snapshot;
}

export async function saveFollowup(root,s,selection) {
  const text=String(selection.text || "").trim();
  requireValue(text.length > 0 && text.length <= 16000,"Görev metni 1–16000 karakter olmalı.");
  const kind=selection.kind;
  requireValue(["ci","conflict","thread","comment","evidence"].includes(kind),"Takip görevi türü geçersiz.");
  requireValue(Number.isSafeInteger(s.prNumber) && s.prNumber>0 && sha.test(selection.headSha),"Göreve bağlı PR ve commit gerekli.");
  const sourceId=String(selection.sourceId || ""), revision=String(selection.revision || "");
  if (["thread","comment"].includes(kind)) requireValue(sourceId && revision && selection.url,"Yorumun güncel sürümü gerekli.");
  const identity={repo:s.repo,issueNumber:s.issueNumber,prNumber:s.prNumber,handoffId:s.handoffId,headSha:selection.headSha,kind,sourceId,revision,
    url:String(selection.url || ""),text};
  const id=digest(identity), dir=directory(root,s), file=path.join(dir,id+".json");
  await fs.mkdir(dir,{recursive:true});
  // The caller holds the issue lock. Saving the same draft never resets its delivery.
  let prior;
  try { prior=JSON.parse(await fs.readFile(file,"utf8")); } catch (e) { if (e.code!=="ENOENT") throw e; }
  if (prior) return prior;
  const draft={...identity,id,state:"draft",createdAt:new Date().toISOString()};
  await atomicRecord(file,draft);
  return draft;
}

async function readPendingFollowup(root,s,id) {
  requireValue(/^[0-9a-f]{64}$/.test(id),"Geçersiz görev kimliği.");
  const file=path.join(directory(root,s),id+".json");
  const task=JSON.parse(await fs.readFile(file,"utf8"));
  const {id:stored,state,createdAt, ...identity}=task;
  requireValue(state==="draft", "Bu görev için bir gönderim kaydı var. Son turu inceleyin.");
  requireValue(stored===id && digest(identity)===id && task.handoffId===s.handoffId && task.repo===s.repo &&
    task.prNumber===s.prNumber && task.issueNumber===s.issueNumber,"Görevin oturumu veya içeriği değişti.");
  return {file,task};
}

export async function discardFollowup(root,s,id) {
  const {file,task}=await readPendingFollowup(root,s,id);
  // Only a pending local draft can be discarded. An instruction already claimed by a worker is kept.
  await fs.unlink(file);
  return {ok:true,id:task.id,status:"discarded"};
}

export async function checkedFollowup(root,s,id,loadPr=fetchLocalPr) {
  const {file,task}=await readPendingFollowup(root,s,id);
  const pr=await loadPr(root,s.repo,s.prNumber);
  requireValue(pr?.state==="OPEN" && pr.number===s.prNumber && pr.repo?.toLowerCase()===s.repo.toLowerCase() &&
    pr.headRefOid===task.headSha, "PR veya commit değişti. Güncel kayıttan yeni bir görev hazırlayın.");
  if (task.kind==="comment" || task.kind==="thread") {
    const rows=task.kind==="comment"?pr.commentRevisions:pr.reviewThreads;
    const row=rows?.find(r=>r.id===task.sourceId && r.url===task.url);
    requireValue(row && !row.resolved && !row.outdated, "Seçilen yorum değişti, kapandı veya doğrulanamadı. Güncel yorumu inceleyin.");
    if (row.revision!==task.revision) {
      const current=[row.body || row.excerpt,row.latestReply?.body].filter(Boolean).join("\n\n");
      throw new Error("Seçilen yorum değişti. Yeni metni inceleyip görevi yeniden hazırlayın.\n"+row.url+"\n\n"+current);
    }
  }
  if (task.kind==="ci") requireValue(pr.ciState==="failed" && (!task.url || pr.failingCheckUrls?.includes(task.url)),
    "Bu commit için seçilen başarısız CI koşusu artık doğrulanamıyor.");
  if (task.kind==="conflict") requireValue(pr.mergeable==="CONFLICTING","PR çakışması artık doğrulanamıyor.");
  return {file,task};
}

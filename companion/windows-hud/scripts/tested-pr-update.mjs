import fs from "node:fs/promises";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {githubGet,rereadBoundPullRequest} from "./robo-pr-status.mjs";
import {previewOwnedPrUpdate,publishOwnedPrUpdate} from "./owned-pr-update.mjs";

const oid=/^[0-9a-f]{40}$/;
const expect=(ok,message)=>{if (!ok) throw new Error(message);};
const digest=bytes=>createHash("sha256").update(bytes).digest("hex");

export function verificationProof(v) {
  const run=v?.independentTestRun;
  return run && digest(JSON.stringify([v.requestId,v.turnId,run.candidateSha,run.checks]));
}

async function checkedLogs(dir,v,lintFailure=false) {
  const run=v.independentTestRun;
  expect(v.phase==="reported" && v.turnId && v.handoffId && run?.candidateSha===v.candidateSha &&
    Array.isArray(run.checks) && run.checks.length>0 &&
    (lintFailure ? run.checks.length===2 : run.checks.every(c=>c.exitCode===0)),
    "Bu aday için beklenen yerel kontroller doğrulanamadı.");
  let diagnostic="";
  for (const tool of ["vitest","oxlint"]) {
    const logs=run.checks.filter(c=>/^[a-f0-9]{64}$/.test(c.sha256) && c.log===tool+"-"+c.sha256.slice(0,16)+".log");
    expect(logs.length===1,"Vitest ve Oxlint günlüklerinin ikisi de gerekli.");
    const file=path.join(dir,logs[0].log);
    expect((await fs.lstat(file)).isFile(),"Test günlüğü bulunamadı.");
    const bytes=await fs.readFile(file);
    expect(digest(bytes)===logs[0].sha256,"Test günlüğü değişti.");
    if (lintFailure) {
      const exit=logs[0].exitCode;
      expect(tool==="oxlint" ? Number.isInteger(exit) && exit>0 : exit===0, "Vitest veya Oxlint sonucu değişti.");
      if (tool==="oxlint") diagnostic=bytes.toString("utf8").trim().slice(0,1100);
    }
  }
  return lintFailure ? diagnostic : verificationProof(v);
}

export async function previewLintCorrection(directory,w,f,v) {
  expect(!v.pushIntent,"Bu aday için dal gönderimi zaten onaylandı.");
  const diagnostic=await checkedLogs(directory,v,true);
  const task=[
    `PR #${f.prNumber} · ${w.prStatus.url}\nPR dalı: ${f.branch} · ${f.baseSha}\nAynı sohbetteki aday: ${v.candidateSha}`,
    String(v.independentTestRun.summary || "Vitest geçti; Oxlint başarısız.").slice(0,350),
    "Yerel Oxlint çıktısı:\n"+diagnostic,
    "PR ucunda önce bu adayın yamasını ve incelemede istenen davranışı koru. Lint kuralını gevşetmeden bildirilen sorunu düzelt. Yeni adayın tam SHA’sını, odaklı Vitest ve Oxlint komutlarını ve çıkış kodlarını bildir. Push için ayrı onay bekle."
  ].join("\n\n");
  const proof=verificationProof(v),old=v.correctionDraft;
  return {kind:"lint", task, proof, operationId:old?.task===task && old.proof===proof ? old.operationId : randomUUID(),
    turnId:f.turnId,sha:v.candidateSha,headSha:f.baseSha,targetId:w.targetId,chatKey:w.chatKey,storeKey:w.storeKey};
}

export async function compareCandidate({git,gitDir,pr,repo,sha,upstream,get=githubGet}) {
  if (pr.baseSha===upstream) return {clean:true};
  const cmp=await get("repos/"+repo+"/compare/"+upstream+"..."+pr.baseSha+"?per_page=1");
  if (cmp.status==="behind" || cmp.status==="diverged") return {clean:false,reason:
    cmp.status==="behind" ? "Adayın içerdiği hedef dal geçmişi güncel "+pr.base+" dalından "+cmp.behind_by+" commit ileride. Gönderim ilgisiz commit’leri PR’a ekler." :
    "Adayın içerdiği hedef dal geçmişi güncel hedef daldan ayrılmış."};
  expect(cmp.status==="ahead" && cmp.merge_base_commit?.sha===upstream,"Hedef dal geçmişi doğrulanamadı.");
  await git(gitDir,"fetch","--depth=1","--no-tags","--no-recurse-submodules","https://github.com/"+repo+".git",pr.baseSha);
  try {
    await git(gitDir,"merge-tree","--write-tree","--merge-base="+upstream,pr.baseSha,sha);
  } catch (err) {
    if (err.code!==1 || !/^[a-f0-9]{40}(?:\r?\n|$)/.test(err.stdout||"")) throw err;
    return {clean:false,reason:"Test edilen aday güncel hedef dalla çakışıyor."};
  }
  return {clean:true};
}

export async function reviewTestedUpdate({work,f,v,directory,evidence,git,pr,opts,root,save,io,get=githubGet}) {
  const sha=v.candidateSha, b=work.prBinding, intent=v.pushIntent;
  expect(pr.state==="open" && pr.number===b.number && pr.url===b.url && pr.authorId===b.authorId &&
    pr.author===b.author && pr.fork===b.fork && pr.branch===b.branch && pr.base===b.base && oid.test(pr.baseSha),
    "PR kimliği veya hedefi değişti. Kartı yenileyin.");
  if (pr.headSha===sha && intent?.sha===sha && intent.expectedHead===f.baseSha) {
    f.phase="published"; f.publishedHead=sha; work.prStatus=pr; await save();
    return {published:true,message:"Onaylanan commit GitHub’daki PR dalında doğrulandı."};
  }
  expect(pr.headSha===f.baseSha,"PR dalının ucu değişti. Taslak korundu. Güncel PR ucunu inceleyin.");
  expect(evidence?.sha===sha && oid.test(evidence.tree) && Array.isArray(evidence.parents) &&
    (evidence.parents.length===2 || (evidence.parents.length===1 && evidence.parents[0]===f.baseSha)) &&
    evidence.parents.every(id=>oid.test(id)),"Turda kayıtlı adayın ebeveynleri doğrulanamadı.");
  const proof=await checkedLogs(directory,v);
  let gitDir;
  for (const entry of await fs.readdir(directory,{withFileTypes:true})) {
    if (!entry.isDirectory() || !/^source-[\w-]+$/.test(entry.name)) continue;
    const dir=path.join(directory,entry.name);
    try {
      const headers=(await git(dir,"cat-file","commit",sha)).split("\n\n",1)[0].split("\n");
      if (headers[0]!=="tree "+evidence.tree || headers.filter(s=>s.startsWith("parent ")).join()!==evidence.parents.map(id=>"parent "+id).join()) continue;
      await git(dir,"merge-base","--is-ancestor",f.baseSha,evidence.parents[0]); gitDir=dir;break;
    } catch {continue;}
  }
  expect(gitDir,"Doğrulanmış aday Git deposu bulunamadı.");
  let upstream=evidence.parents[1];
  if (!upstream) {
    const comparison=await get("repos/"+work.repo+"/compare/"+f.baseSha+"..."+pr.baseSha+"?per_page=1");
    upstream=comparison.merge_base_commit?.sha;
    expect(oid.test(upstream),"PR ile hedef dalın ortak atası bulunamadı.");
    try {await git(gitDir,"cat-file","-e",upstream+"^{commit}");}
    catch {await git(gitDir,"fetch","--depth=1","--no-tags","--no-recurse-submodules","https://github.com/"+work.repo+".git",upstream);}
  }
  const files=await git(gitDir,"diff","--no-ext-diff","--no-textconv","--name-status",upstream,sha,"--");
  expect(files,"Adayda hedeflenen bir dosya değişikliği bulunamadı.");
  const check=await compareCandidate({git,gitDir,pr,repo:work.repo,sha,upstream,get});
  if (!check.clean) {
    expect(opts.mode==="update-preview",check.reason+" Önizlemeyi yeniden açın.");
    const paths=files.length>1200 ? files.slice(0,1200).replace(/\n[^\n]*$/,"")+"\n… (tam liste için Git farkını incele)" : files;
    const task=`PR #${pr.number} için kaynak dalın ${pr.headSha} ucundan başla. Hedef ${pr.base} · ${pr.baseSha}. Önceki aday ${sha}. ${check.reason} Önceki adayın ${upstream} tabanına göre yamasını ve inceleme taleplerini koru. Yalnız bu PR’ın değişikliklerini güncel hedefle uzlaştır. İlgisiz geçmişi taşıma. Aşağıdaki dosyaları denetle, yeni adayı ve odaklı Vitest/Oxlint sonuçlarını bildir. Push ayrı onay gerektirir.\n\n${paths}`;
    const old=v.correctionDraft;
    v.correctionDraft={task,operationId:old?.task===task ? old.operationId : randomUUID(),turnId:f.turnId,sha,baseSha:pr.baseSha,headSha:pr.headSha};
    await save();
    return {kind:"correction",...v.correctionDraft,message:check.reason};
  }
  const adapter={root,work,pr,githubGet:get,io,candidateWork:{...f,updateIntent:intent,candidate:{sha,baseSha:f.baseSha,treeSha:evidence.tree}},
    testedMerge:{gitDir,parents:evidence.parents,main:pr.baseSha,proof}};
  const preview=await previewOwnedPrUpdate(adapter);
  if (opts.mode==="update-preview") {
    if (v.correctionDraft) {delete v.correctionDraft;await save();}
    return {kind:"approval",...preview,main:pr.baseSha,base:pr.base,files};
  }
  expect(opts.approvalHash===preview.approvalHash,"Onaylanan aday, testler veya hedef dal değişti. Önizlemeyi yeniden açın.");
  const fresh=await rereadBoundPullRequest(work,pr,get);
  expect(fresh.state==="open" && fresh.baseSha===pr.baseSha && fresh.headSha===pr.headSha,"Dal ucu önizlemeden sonra değişti. Yeniden inceleyin.");
  v.pushIntent={sha,expectedHead:f.baseSha,approvalHash:preview.approvalHash};await save();
  await publishOwnedPrUpdate({...adapter,pr:fresh,approvalHash:preview.approvalHash});
  return {sent:true};
}

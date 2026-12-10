import {execFile} from "node:child_process";
import {createHash} from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import {DatabaseSync} from "node:sqlite";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath,pathToFileURL} from "node:url";
import {parseArgs,promisify} from "node:util";
import {detectAgents,resolveClawhandoffEntry,toWslPath} from "./handoff-launcher.mjs";
import {roboWorkFile} from "./handoff-store.mjs";
import {liveRuntime} from "./robo-consult.mjs";
import {readCandidateEvidence} from "./robo-guidance.mjs";
import {readWorkPrStatus} from "./robo-pr-status.mjs";
import {acquireFileLock,atomicRecord,readRecord} from "./state-files.mjs";
import {archiveMarkerFile,assertWorkWritable} from "./work-identity.mjs";
import {previewLintCorrection,reviewTestedUpdate} from "./tested-pr-update.mjs";

const exec=promisify(execFile), entryFile=fileURLToPath(import.meta.url);
const hash=v=>createHash("sha256").update(JSON.stringify(v)).digest("hex");
const sha=/^[0-9a-f]{40}$/;
const failure=(code,message)=>Object.assign(new Error(message),{code});
const boundError=()=>failure("STALE_TURN","Kartın PR, Robo turu veya aday bilgisi değişti. Güncel kartı açın.");

function latest(work,opts) {
  const f=work?.followups?.at(-1);
  const b=work?.prBinding, p=work?.prStatus;
  const transfer=r=>r?.candidate || r?.publication || r?.publicationIntent || r?.updateIntent || r?.managedPublication || r?.operatorPublication;
  if (work?.repo!==opts.repo || work.issueNumber!==Number(opts.issue) ||
      !work.handoffId || work.handoffId!==opts.expectedHandoffId || !work.turnId || work.turnId!==opts.expectedTurnId ||
      !f?.handoffId || f.handoffId!==opts.followupHandoffId || !f.turnId || f.turnId!==opts.followupTurnId ||
      f.issueNumber!==work.issueNumber || f.repo!==work.repo || f.targetId!==work.targetId ||
      f.reportedCandidateSha!==opts.expectedSha || !sha.test(opts.expectedSha) || f.dispatchState!=="settled" ||
      f.phase!=="blocked" || transfer(f) || transfer(work) || !sha.test(f.baseSha) ||
      work.originKind!=="pull_request" || work.dispatchState!=="settled" ||
      !(["published","answered","closed"].includes(work.phase) || (work.phase==="blocked" && work.canRevise)) ||
      f.guidanceTurnId!==f.turnId || !f.requestId || !f.operation?.id || f.artifactOwnerHandoffId!==work.handoffId ||
      !work.storeKey || f.storeKey!==work.storeKey || !work.chatKey || f.chatKey!==work.chatKey ||
      !p || p.state!=="open" || !b || b.repo!==work.repo || b.number!==work.issueNumber || p.number!==b.number ||
      !b.authorId || b.authorId!==p.authorId || !b.author || b.author!==p.author || !b.fork || b.fork!==p.fork ||
      !b.branch || b.branch!==p.branch || f.branch!==p.branch || !b.base || b.base!==p.base ||
      b.url!==p.url || p.url!=="https://github.com/"+work.repo+"/pull/"+p.number ||
      f.prNumber!==p.number || f.updatePullRequest?.url!==p.url || f.updatePullRequest?.expectedHeadSha!==p.headSha ||
      f.baseSha!==p.headSha || opts.expectedSha===p.headSha) throw boundError();
  return f;
}

function makeTask(work, f, evidence, artifact) {
  return [
    `PR #${f.prNumber} · ${work.prStatus.url}\nPR ucu: ${f.baseSha}\nRobo adayı: ${evidence.sha}`,
    evidence.tree && `Commit nesnesinden beklenen ağaç: ${evidence.tree}`,
    evidence.parents.length && `Beklenen ebeveynler (sırasıyla): ${evidence.parents.join(", ")}`,
    artifact ? "Başlangıç dizini devir notundaki Isolated Git Worktree alanıdır. HUD başlamadan önce aday paketini doğrular ve commit’i bu çalışma kopyasına alır. İlk komutun bu dizinde git rev-parse HEAD olsun. Çıktı yukarıdaki Robo adayıyla eşleşiyorsa doğrudan testlere geç. Paket yolunu yeniden yazman veya candidate.bundle dosyasını bulman gerekmiyor." : "Kayıtlı bir aday paketi henüz yok. Önce tam Git nesnesinin yerel kaynakta veya kayıtlı artifact konumunda erişilebilirliğini araştır.",
    `Bu işin çalışma dizininde aday commit’in SHA’sını, ağacını ve ebeveynlerini doğrula. Kayıtlı PR ucunun adayın geçmişinde yer aldığını git merge-base --is-ancestor ${f.baseSha} ${evidence.sha} ile kontrol et. Aday doğrulanamazsa eksik nesneyi veya paketi bildir.`,
    "Doğrulanan aday üzerinde odaklı Vitest ve Oxlint kontrolleri için kimlik bilgilerine erişimi olmayan izole bir çalıştırıcı kullan. Mevcut yerel Docker altyapısında yalnız bu işe ait bir ortam hazırlayabilirsin. Repo kodunu çalıştırmadan önce ağın kapalı olduğunu, yalnızca aday ve test için gereken kimliksiz bağımlılıkların bağlandığını, ana dizinlere ve Docker soketine erişilemediğini doğrula. Bunlar sağlanamıyorsa engeli bildir. Komutları kaynak dosyalardan doğrula.",
    "Türkçe raporda incelenen tam SHA, ebeveynler, test komutları ve çıkış kodları ile çalıştırılamayan kontrolleri belirt. Kaynak kodu düzenleme, commit oluşturma, dal gönderme, PR veya yorum açma. İlk yayına ait onayları kullanma."
  ].filter(Boolean).join("\n\n");
}

function projectResult(out) {
  const state=out.dispatchState;
  if (state==="settled" && !out.verificationPending && out.reported?.disposition==="needs_evidence" && !out.reported.claimedChecks?.length) {
    return {phase:"reported",disposition:"needs_evidence",checks:[],message:"Ajan turu tamamlandı.",
      summary:"Yerel ajan doğrulanabilir bir test sonucu bildirmedi."};
  }
  if (state==="settled" && !out.verificationPending && out.reported) return {
    disposition:out.reported.disposition,
    phase:out.reported.disposition==="blocked" ? "blocked":"reported",
    message:"Yerel ajanın doğrulama raporu kaydedildi.",
    summary:String(out.reported.summaryDelta || "").slice(0,3200),
    checks:(out.reported.claimedChecks || []).slice(0,15).map(c=>({command:String(c.command||"").slice(0,300),exitCode:c.exitCode??null}))
  };
  if (state==="failed" && /^ACP prompt ended without a reply/i.test(out.err || "")) return {
    phase:"failed",failureKind:"no_reply",message:"Ajan yanıt vermeden tur sona erdi. Vitest ve Oxlint sonucu alınmadı. Yeniden denemeden önce ajan bağlantısını ve model erişimini kontrol et veya başka bir hedef seç."
  };
  if (["failed","aborted"].includes(state)) return {phase:"failed",message:"Yerel ajan turu tamamlanamadı."};
  if (state==="uncertain" || out.verificationPending) return {phase:"uncertain",message:"Yerel turun sonucu henüz doğrulanamadı."};
  return {phase:"running",message:"Yerel ajan doğrulama görevini yürütüyor."};
}

// Status reads only this job's bridge store. It never attaches or dispatches.
function bridgeDirectory(directory, verification) {
  return path.join(directory, verification.targetId === "win-codex" ? "bridge-windows-codex" : "bridge");
}

function recorded(directory,v) {
  let db;
  try {
    db=new DatabaseSync(path.join(bridgeDirectory(directory,v),"bridge-state.sqlite"),{readOnly:true});
    const row=db.prepare(`SELECT s.handoff_id AS handoffId,s.target_id AS targetId,s.repo_id AS repo,
      s.pinned_base_commit_sha AS base,s.pinned_source_commit_sha AS source,s.mode,s.publisher_owner AS publisher,t.turn_id AS turnId,
      t.dispatch_state AS dispatchState,t.reported_json AS reported,t.error_text AS err
      FROM handoff_sessions s JOIN handoff_turns t ON t.handoff_id=s.handoff_id
      WHERE s.request_id=? AND t.turn_number=1`).get(v.requestId);
    if (!row || row.targetId!==v.bridgeTarget || row.repo!==v.repo || row.base!==v.prHeadSha ||
        (v.withBundle ? row.source!==v.candidateSha : row.source!=null) ||
        row.mode!=="investigate" || row.publisher!=="none" || (v.handoffId && v.handoffId!==row.handoffId) ||
        (v.turnId && v.turnId!==row.turnId)) return null;
    return {handoffId:row.handoffId,turnId:row.turnId,...projectResult({...row,reported:row.reported && JSON.parse(row.reported),verificationPending:!!row.err})};
  } catch { return null; } finally { db?.close(); }
}

async function git(dir,...args) {
  const env=Object.fromEntries(Object.entries(process.env).filter(([k])=>
    !/^(GIT_|GCM_|GH_|GITHUB_|SSH_|AWS_|AZURE_|OPENAI_)|TOKEN|PASSWORD|SECRET/i.test(k)));
  const result=await exec("git",["--no-replace-objects","-c","core.longpaths=true","-c","core.hooksPath=/dev/null","-c","credential.helper=",
    "-c","credential.interactive=false","-c","protocol.allow=never","-c","protocol.https.allow=always",
    ...(dir ? ["-C",dir] : []),...args],{timeout:180000,windowsHide:true,maxBuffer:512*1024,
    env:{...env,GIT_TERMINAL_PROMPT:"0",GIT_NO_LAZY_FETCH:"1",GIT_CONFIG_NOSYSTEM:"1",GIT_CONFIG_GLOBAL:"/dev/null"}});
  return result.stdout.trim();
}

async function fetchPublicObject(mirror,url,id) {
  if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/i.test(url) || !sha.test(id)) throw boundError();
  await git(mirror,"fetch","--no-tags","--no-recurse-submodules","--depth=1",url,id);
  if (await git(mirror,"rev-parse","--verify","FETCH_HEAD^{commit}")!==id) throw boundError();
  await git(mirror,"update-ref","refs/radar/prerequisite/"+id,id);
}

// Fetch only prerequisite object IDs bound to this turn, never a remote from bundle contents.
export async function prepareVerificationSource(job,fetchObject=fetchPublicObject) {
  const ctx=job.envelope.gitContext, base=ctx.pinnedBaseCommitSha, e=job.evidence;
  if (!sha.test(base) || !sha.test(e.sha) || (e.tree && !sha.test(e.tree)) ||
      !Array.isArray(e.parents) || !e.parents.every(p=>sha.test(p))) throw boundError();
  const dir=job.directory;
  await fs.mkdir(dir,{recursive:true});
  if (path.relative(await fs.realpath(dir),dir)!=="") throw failure("UNSAFE_PATH","Doğrulama dizini başka bir konuma yönlendiriyor.");
  const mirror=await fs.mkdtemp(path.join(dir,"source-"));
  // Git commands run only in a new per-attempt object store. Failed preparations are disposable.
  try {
  await git(null,"init","--bare","--template=",mirror);
  await git(mirror,"config","core.longpaths","true");
  await git(mirror,"config","core.hooksPath","/dev/null");
  await fetchObject(mirror,job.publicForkUrl,base);
  const context={...ctx,localRepoPath:mirror};
  if (!job.artifactPath) return context;
  const bundle=job.artifactPath, invalid=()=>failure("INVALID_BUNDLE","Aday paketi doğrulanamadı. SHA, ağaç, ebeveynler ve paket önkoşullarını kontrol edin.");
  if (bundle!==path.join(dir,"candidate.bundle") || !(await fs.lstat(bundle)).isFile() || !e.tree || !e.parents.length) throw invalid();
  const fd=await fs.open(bundle,"r");
  let prerequisites;
  try {
    const buf=Buffer.alloc(65536), {bytesRead}=await fd.read(buf);
    const bytes=buf.subarray(0,bytesRead), end=bytes.indexOf("\n\n");
    if (end<0) throw invalid();
    const [version,...lines]=bytes.subarray(0,end).toString("utf8").split("\n");
    if (!/^# v[23] git bundle$/.test(version)) throw invalid();
    prerequisites=lines.filter(s=>s.startsWith("-")).map(s=>/^-([a-f0-9]{40})(?: |$)/.exec(s)?.[1]);
    if (prerequisites.some(p=>p!==base && !e.parents.includes(p))) throw invalid();
  } finally {await fd.close();}
  const heads=await git(mirror,"bundle","list-heads",bundle);
  if (!heads || heads.split("\n").some(line=>line.split(" ")[0]!==e.sha)) throw invalid();
  for (const parent of new Set(prerequisites)) {
    if (parent!==base) await fetchObject(mirror,ctx.remoteUrlOrPath,parent);
  }
  await git(mirror,"bundle","verify",bundle);
  await git(mirror,"-c","transfer.fsckObjects=true","bundle","unbundle",bundle);
  const headers=(await git(mirror,"cat-file","commit",e.sha)).split("\n\n",1)[0].split("\n");
  if (headers.filter(s=>s.startsWith("tree ")).join()!=="tree "+e.tree ||
      headers.filter(s=>s.startsWith("parent ")).join()!==e.parents.map(p=>"parent "+p).join()) throw invalid();
  await git(mirror,"merge-base","--is-ancestor",base,e.sha);
  await git(mirror,"update-ref","refs/heads/radar-verified-candidate",e.sha);
  return {...context,pinnedSourceCommitSha:e.sha,expectedTreeSha:e.tree};
  } catch (err) {
    if (path.dirname(mirror)===dir && path.basename(mirror).startsWith("source-")) await fs.rm(mirror,{recursive:true,force:true});
    throw err;
  }
}

async function jobWorker(job) {
  const dataDir=bridgeDirectory(job.directory,job.verification);
  try {
    job.envelope.gitContext=await prepareVerificationSource(job);
    await fs.mkdir(dataDir,{recursive:true});
    if (!(await fs.lstat(dataDir)).isDirectory()) throw boundError();
  } catch (err) {
    return {phase:"blocked",dispatchAttempted:false,message:"Yerel ajan başlamadı. "+(err.code==="INVALID_BUNDLE" ? err.message : "Git kaynağı hazırlanamadı. PR ucunu ve aday paketinin önkoşullarını kontrol edin.")};
  }
  const {BridgeService}=await import(pathToFileURL(job.bridgeEntry).href);
  const service=new BridgeService({dataDir,git:{commandTimeoutMs:15*60_000},defaultPublisherOwner:"none",targets:{[job.target.targetId]:job.target}});
  try {
    let out;
    try {
      out=await service.startHandoff({targetId:job.target.targetId,envelope:job.envelope,worktreeName:"verify-"+job.envelope.requestId.slice(-12),waitBudgetMs:1000});
    } catch (err) {
      // startHandoff creates the durable session before invoking any adapter.
      // A rejected start and a readable empty job store prove that no agent began.
      const db=new DatabaseSync(path.join(dataDir,"bridge-state.sqlite"),{readOnly:true});
      try {
        if (!db.prepare("SELECT 1 FROM handoff_sessions WHERE request_id=?").get(job.envelope.requestId)) {
          const reason=/timed out/i.test(err.message) ? "Git işlemi zaman aşımına uğradı." : "Ajan oturumu oluşturulamadı.";
          return {phase:"blocked",dispatchAttempted:false,message:"Yerel ajan başlamadı. "+reason+" Hazırlığı yeniden deneyebilirsin."};
        }
      } finally {db.close();}
      throw err;
    }
    const {handoffId,turnId}=out;
    while (out.orchestratorDirective?.action==="POLL_ATTACH") {
      await delay(1200);
      out=await service.attachHandoff({handoffId,expectedTurnId:turnId,waitBudgetMs:20000});
      if (out.handoffId!==handoffId || out.turnId!==turnId) throw boundError();
    }
    if (out.dispatchState==="failed") {
      const terminal=recorded(job.directory,job.verification);
      if (terminal?.phase==="failed" && terminal.turnId===turnId && terminal.handoffId===handoffId) return terminal;
    }
    return {handoffId,turnId,...projectResult(out)};
  } finally {await service.close();}
}

async function runAgent(context) {
  const {agent,config,directory,artifactPath,localRepo,work,f,evidence,verification:v}=context;
  const wsl=agent.runtime==="wsl";
  const convert=wsl ? toWslPath : async v=>v;
  const target={...agent.targetConfig};
  const sessionAgent=agent.openclawAgentId || (target.agent==="openclaw" && "main");
  if (sessionAgent) target.args=[...(target.args||[]),"--session",`agent:${sessionAgent}:radar-verify-${v.requestId.slice(-24)}`];
  const bridgeEntry=resolveClawhandoffEntry(config);
  if (!bridgeEntry) throw failure("NO_BRIDGE","Yerel Clawhandoff kurulumu bulunamadı.");
  const task=makeTask(work,f,evidence,artifactPath)+
    (artifactPath ? "" : "\n\nSalt okunur yerel kaynak deposu: "+await convert(localRepo));
  const job={verification:v,directory:await convert(directory),artifactPath:artifactPath && await convert(artifactPath),evidence,
    bridgeEntry:await convert(bridgeEntry),target,publicForkUrl:"https://github.com/"+work.prStatus.fork+".git",
    envelope:{schemaVersion:"0.2",requestId:v.requestId,workspaceId:work.repo,title:`PR #${f.prNumber} · yerel aday doğrulaması`,
      mode:"investigate",publisherOwner:"none",outcome:task,gitContext:{repoId:work.repo,pinnedBaseCommitSha:f.baseSha,remoteUrlOrPath:"https://github.com/"+work.repo+".git"},
      requestedCapabilities:{allowCodeEdit:false,allowBranchPush:false,allowManagedPublishStage:false},
      priorEvidence:[{sourceRef:work.prStatus.url,claim:"Robo turunda bildirilen aday "+evidence.sha}],
      acceptanceCriteria:["İncelenen commit kimliğini ve gerçek test kanıtını veya somut engeli Türkçe bildir."]}};
  if (!wsl) return jobWorker(job);
  const setup='export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; for d in "$HOME"/.ocm/envs/daily/.openclaw "$HOME"/.ocm/envs/*/.openclaw "$HOME"/.openclaw; do if [ -f "$d/openclaw.json" ]; then export OPENCLAW_STATE_DIR="$d"; break; fi; done; exec node "$@"';
  const {stdout}=await exec("wsl.exe",["-e","bash","-lc",setup,"radar-verify",await convert(entryFile),"--bridge-job",
    Buffer.from(JSON.stringify(job)).toString("base64url")],{windowsHide:true,maxBuffer:1024*1024});
  return JSON.parse(stdout.trim());
}

export async function localVerification(opts,{root,discover=detectAgents,receipt,checkPr=readWorkPrStatus,run=runAgent,peek=recorded}={}) {
  const file=roboWorkFile(root,opts.repo,Number(opts.issue));
  const tracked=w=>{
    if (w?.repo!==opts.repo || w.issueNumber!==Number(opts.issue) || w.handoffId!==opts.expectedHandoffId || w.turnId!==opts.expectedTurnId) throw boundError();
    const row=w.followups?.find(t=>t.handoffId===opts.followupHandoffId && t.turnId===opts.followupTurnId);
    if (!row || row.reportedCandidateSha!==opts.expectedSha || !row.localVerification) throw boundError();
    return row;
  };
  const locked=async (fn,{newSend=false}={})=>{
    const lock=await acquireFileLock(file+".writers",500);
    if(!lock.acquired) throw failure("BUSY","Kart başka bir işlem yürütüyor.");
    try {
      const w=await readRecord(file), f=newSend ? latest(w,opts) : tracked(w);
      await assertWorkWritable(root,opts.repo,Number(opts.issue),"robo",{handoffId:w.handoffId,turnId:w.turnId});
      const mark=await readRecord(archiveMarkerFile(root,opts.repo,Number(opts.issue),"robo"));
      if (newSend && mark?.archivedAt && (!mark.handoffId || mark.handoffId===w.handoffId)) throw failure("ARCHIVED","Bu iş arşivlendi.");
      return await fn(w,f);
    } finally {await lock.release();}
  };
  const work=await readRecord(file), f=opts.mode==="status" ? tracked(work) : latest(work,opts);
  const key=hash([work.repo,work.issueNumber,work.handoffId]);
  const directory=path.join(root,"state","robo-work-artifacts",key,"local-verification",opts.expectedSha);
  const requestIdFor=attempt=>{
    const identity=[work.repo,work.handoffId,f.handoffId,f.turnId,f.reportedCandidateSha];
    if (attempt!==1) identity.push(attempt);
    return "radar-verify-"+hash(identity).slice(0,40);
  };
  const readV=row=>{const v=row.localVerification;const attempt=v?.attempt ?? 1;
    if(v && (!Number.isSafeInteger(attempt) || attempt<1 || v.requestId!==requestIdFor(attempt) || v.sourceTurnId!==row.turnId ||
    v.sourceHandoffId!==row.handoffId || v.candidateSha!==opts.expectedSha || v.prHeadSha!==row.baseSha)) throw boundError();return v;};
  if (opts.mode==="lint-preview") return locked(async(w,row)=>{
    const v=readV(row);
    if (!v) throw boundError();
    const draft=await previewLintCorrection(directory,w,row,v);
    v.correctionDraft=draft;
    await atomicRecord(file,w);
    return {ok:true,review:draft};
  },{newSend:true});
  if (["update-preview","update-send"].includes(opts.mode)) return locked(async(w,row)=>{
    const v=readV(row);
    if (!v || v.phase!=="reported") throw boundError();
    const evidence=receipt ? await receipt(w,row) : readCandidateEvidence(w,row,await liveRuntime(root));
    const {status:pr}=await checkPr(w,{});
    const save=()=>atomicRecord(file,w);
    const review=await reviewTestedUpdate({work:w,f:row,v,directory,evidence,git,pr,opts,root,save});
    if (review.sent) {
      const {status:after}=await checkPr(w,{});
      if (after.headSha!==v.candidateSha || after.state!=="open") throw failure("UNVERIFIED_HEAD","GitHub dalı henüz doğrulanamadı. Gönderim durumunu yeniden inceleyin.");
      row.phase="published";row.publishedHead=v.candidateSha;w.prStatus=after;await save();
      return {ok:true,review:{published:true,message:"Onaylanan commit GitHub’daki PR dalında doğrulandı."}};
    }
    return {ok:true,review};
  },{newSend:true});
  if (opts.mode==="status") return locked(async(w,row)=>{
    const v=readV(row);if(!v) throw failure("NO_VERIFICATION","Bu aday için yerel görev kaydı yok.");
    let update=(["starting","running","uncertain"].includes(v.phase) || (v.phase==="reported" && !v.disposition) || (v.phase==="failed" && !v.failureKind)) && await peek(directory,v);
    if (v.phase==="failed" && update?.phase!=="failed") update=null;
    if ((!update || update.phase==="running") && ["starting","running"].includes(v.phase) && v.coordinatorPid) {
      try {process.kill(v.coordinatorPid,0);} catch (err) {
        if (err.code==="ESRCH") update={...update,phase:"uncertain",message:"Yerel işçi kapandı ve tamamlanmış tur kaydı bulunamadı. Teslim sonucu doğrulanmayı bekliyor."};
      }
    }
    if(update && Object.keys(update).some(k=>JSON.stringify(v[k])!==JSON.stringify(update[k]))) {
      Object.assign(v,update,{checkedAt:new Date().toISOString()});await atomicRecord(file,w);
    }
    return {ok:true,verification:v};
  });
  if (!["preview","start"].includes(opts.mode)) throw failure("INVALID_MODE","Geçersiz yerel doğrulama işlemi.");
  const checkRetry=async v=>{
    if (!opts.retryCheckedAt) return;
    if (!v || !v.checkedAt || v.checkedAt!==opts.retryCheckedAt) throw boundError();
    if (v.phase==="blocked" && v.dispatchAttempted===false) return;
    if (v.phase==="failed" && v.turnId && v.handoffId && !v.independentTestRun) {
      const end=await peek(directory,v);
      if (end?.phase==="failed" && end.handoffId===v.handoffId && end.turnId===v.turnId) return;
    }
    throw boundError();
  };
  const saved=readV(f);
  await checkRetry(saved);
  if(opts.mode==="start" && saved && !opts.retryCheckedAt) return {ok:true,verification:saved};
  const config=await readRecord(path.join(root,"state","config.json"));
  const evidence=receipt ? await receipt(work,f) : readCandidateEvidence(work,f,await liveRuntime(root));
  if (!evidence || evidence.sha!==opts.expectedSha) throw failure("MISSING_RECEIPT","Robo adayının tam SHA’sı aynı turun köprü kaydından doğrulanamadı.");
  const found=await discover(config,{persist:false});
  const agents=found.agents.filter(a=>found.ok && a.ready && a.supportsWorktree && a.targetConfig?.targetId &&
    ["acp","codex"].includes(a.transport) && !a.fromBridgeConfigPath && ["wsl","win32"].includes(a.runtime));
  const bundle=path.join(directory,"candidate.bundle");
  const artifactPath=await fs.lstat(bundle).then(s=>s.isFile() ? bundle : null).catch(e=>{if(e.code==="ENOENT")return null;throw e;});
  if(opts.mode==="preview") return {ok:true,targets:agents.map(({id,label})=>({id,label})),task:makeTask(work,f,evidence,artifactPath),
    artifactPath,candidateSha:evidence.sha,verification:readV(f) || null};
  const agent=agents.find(a=>a.id===opts.target);
  if (!agent) throw failure("TARGET_CHANGED","Seçili yerel ajan hazır değil. Hedef listesini yenileyin.");
  const {status:pr}=await checkPr(work,{});
  if(pr.state!=="open" || pr.headSha!==f.baseSha || pr.number!==f.prNumber || pr.url!==work.prStatus.url ||
      pr.fork!==work.prStatus.fork || pr.branch!==work.prStatus.branch || pr.authorId!==work.prStatus.authorId || !/^[\w.-]+\/[\w.-]+$/.test(pr.fork)) throw boundError();
  const localRepo=config?.handoff?.localRepoPath || config?.watch?.localRepoPath;
  if(!localRepo || !path.isAbsolute(localRepo))throw failure("NO_REPO","Yerel OpenClaw deposunun yolu yapılandırılmamış.");
  const intent=await locked(async(w,row)=>{
    const existing=readV(row);
    await checkRetry(existing);
    if(existing && !opts.retryCheckedAt)return {existing};
    const attempt=existing ? (existing.attempt ?? 1)+1 : 1;
    if (existing) (row.localVerificationHistory ??= []).push(existing);
    const verification={version:1,repo:w.repo,attempt,requestId:requestIdFor(attempt),sourceHandoffId:row.handoffId,sourceTurnId:row.turnId,
      candidateSha:evidence.sha,prHeadSha:row.baseSha,targetId:agent.id,targetLabel:agent.label,bridgeTarget:agent.targetConfig.targetId,
      phase:"starting",coordinatorPid:process.pid,withBundle:Boolean(artifactPath),message:"Yerel ajan için ayrı çalışma dizini hazırlanıyor.",createdAt:new Date().toISOString()};
    row.localVerification=verification;await atomicRecord(file,w);return {verification};
  },{newSend:true});
  if(intent.existing) return {ok:true,verification:intent.existing};
  let update;
  try {update=await run({agent,config,directory,artifactPath,localRepo,work,f,evidence,verification:intent.verification});}
  catch {update=await peek(directory,intent.verification) || {phase:"uncertain",message:"Yerel görev başlatılamadı veya teslim sonucu bilinmiyor. Aynı görev tekrar gönderilmedi."};}
  return locked(async(w,row)=>{const v=readV(row);if(!v)throw boundError();
    if (v.requestId===intent.verification.requestId) {
      Object.assign(v,update,{checkedAt:new Date().toISOString()});await atomicRecord(file,w);
    }
    return {ok:true,verification:v};});
}

if(process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if(process.argv[2]==="--bridge-job") console.log(JSON.stringify(await jobWorker(JSON.parse(Buffer.from(process.argv[3],"base64url").toString("utf8")))));
    else {
      const {values:o}=parseArgs({options:Object.fromEntries(["mode","repo","issue","expected-handoff-id","expected-turn-id","followup-handoff-id","followup-turn-id","expected-sha","target","retry-checked-at","approval-hash"].map(n=>[n,{type:"string"}]))});
      console.log(JSON.stringify(await localVerification({...o,expectedHandoffId:o["expected-handoff-id"],expectedTurnId:o["expected-turn-id"],
        followupHandoffId:o["followup-handoff-id"],followupTurnId:o["followup-turn-id"],expectedSha:o["expected-sha"],retryCheckedAt:o["retry-checked-at"],approvalHash:o["approval-hash"]},
        {root:path.resolve(process.env.OPENCLAW_RADAR_WORKSPACE || path.join(path.dirname(entryFile),".."))})));
    }
  } catch(e) {console.log(JSON.stringify({ok:false,code:e.code||"LOCAL_VERIFICATION_ERROR",message:e.message}));process.exitCode=1;}
}

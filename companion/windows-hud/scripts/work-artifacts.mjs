import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { roboWorkFile } from "./handoff-store.mjs";
import { atomicRecord } from "./state-files.mjs";

const exec = promisify(execFile);
const sha = value => createHash("sha256").update(value).digest("hex");
const safeId = value => typeof value === "string" && /^[\w.-]+$/.test(value) && !/^\.+$/.test(value);
const identity = value => typeof value === "string" && value.trim().length>0;
const localPath = value => process.platform === "win32"
  ? String(value).replace(/^\/mnt\/([a-z])(?:\/|$)/i, (_, letter) => letter + ":/") : String(value);
const samePath = (left, right) => Boolean(left && right) && path.relative(path.resolve(localPath(left)), path.resolve(localPath(right))) === "";
const within = (dir, file) => {
  const rel = path.relative(dir, file);
  return Boolean(rel) && !rel.startsWith(".." + path.sep) && rel !== ".." && !path.isAbsolute(rel);
};
function insist(ok, message) { if (!ok) throw new Error(message); }
async function stat(file) {
  try { return await fs.lstat(file); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
}

// Verify the complete existing ancestor chain. Never resolve a replacement link as an owned directory.
async function physical(file) {
  const resolved = await fs.realpath(file);
  insist(samePath(resolved, file), "Bağlantı veya yönlendirilmiş üst klasör korunuyor: " + file);
}
async function names(dir) {
  if (!await stat(dir)) return [];
  await physical(dir);
  return (await fs.readdir(dir)).sort();
}
async function json(file) {
  if (!await stat(file)) return null;
  await physical(file);
  try { return JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, "")); }
  catch (e) { if (e instanceof SyntaxError) return null; throw e; }
}
function primary(ctx) {
  const {root, repo, issue, kind} = ctx;
  const roboFile = roboWorkFile(root, repo, issue);
  if (kind === "robo") return roboFile;
  if (kind === "consult") return path.join(root, "state", "robo-consults", path.basename(roboFile));
  insist(kind === "local", "İş türü geçersiz.");
  return path.join(root, "state", "handoffs", "session-issue-" + issue + ".json");
}
const owner = (record, ctx) => record && typeof record.repo === "string" &&
  record.repo.toLowerCase() === ctx.repo.toLowerCase() && Number(record.issueNumber ?? record.issue) === ctx.issue;

function receiptFolder(root, repo, issue) {
  // Reuse the existing validator for both issue and path segments.
  roboWorkFile(root,repo,issue);
  return path.join(root,"state","handoffs","artifact-owners",...repo.toLowerCase().split("/"),String(issue));
}
function receiptName(requestId,instructionId) {
  return sha(JSON.stringify([requestId,instructionId || null]))+".json";
}
export async function registerLocalArtifacts(root,{repo,issueNumber,requestId,handoffId,instructionId}) {
  insist(identity(requestId) && (!instructionId || (/^[\da-f-]{36}$/i.test(instructionId) && identity(handoffId))),"Dosya sahipliği kaydedilemedi.");
  const folder=receiptFolder(root,repo,issueNumber);
  await fs.mkdir(folder,{recursive:true});
  await physical(folder);
  await atomicRecord(path.join(folder,receiptName(requestId,instructionId)),{
    version:1,repo:repo.toLowerCase(),issueNumber,requestId,...(instructionId && {handoffId,instructionId})
  });
}

// Fingerprints include content, relative names, modes and link texts, never the contents behind links.
async function snapshot(file, {worktree = false} = {}) {
  await physical(file);
  const hash = createHash("sha256"), links = [];
  let bytes = 0;
  async function walk(item, rel) {
    const s = await fs.lstat(item);
    hash.update(JSON.stringify([rel, s.mode, s.isFile() ? s.size : null]) + "\n");
    if (s.isSymbolicLink()) {
      const target = await fs.readlink(item);
      links.push(item);
      hash.update(JSON.stringify(target) + "\n");
    } else if (s.isDirectory()) {
      // Windows junctions and redirects must not change the resolved traversal path.
      await physical(item);
      for (const name of (await fs.readdir(item)).sort()) {
        if (worktree && rel && name.toLowerCase() === ".git") {
          throw new Error("İç içe Git deposu ayrıca incelenmeli: " + path.join(item, name));
        }
        await walk(path.join(item, name), rel ? rel + "/" + name : name);
      }
    } else if (s.isFile()) {
      const handle = await fs.open(item, "r");
      try {
        const before = await handle.stat();
        insist(before.ino === s.ino && before.dev === s.dev && before.size === s.size, "Dosya inceleme sırasında değişti: " + item);
        const content = createHash("sha256");
        if (s.size<=128*1024) content.update(await handle.readFile());
        else for await (const data of handle.createReadStream({autoClose:false})) content.update(data);
        const after = await handle.stat();
        insist(before.size === after.size && before.mtimeMs === after.mtimeMs, "Dosya inceleme sırasında değişti: " + item);
        hash.update(content.digest());
        bytes += before.size;
      } finally { await handle.close(); }
    } else throw new Error("Özel dosya ayrıca incelenmeli: " + item);
  }
  await walk(file, "");
  return {bytes, fingerprint:hash.digest("hex"), links};
}
function runtimePath(p, wsl) {
  if (!wsl) return p;
  return p.replace(/^\\\\(?:wsl\$|wsl\.localhost)\\[^\\]+\\/i,"/").replace(/^([a-z]):[\\/]/i, (_, d) => "/mnt/" + d.toLowerCase() + "/").replaceAll("\\","/");
}
function nativeGitPath(value, tree) {
  const converted=localPath(value);
  const unc=/^(\\\\(?:wsl\$|wsl\.localhost)\\[^\\]+)\\/i.exec(tree);
  return process.platform==="win32" && converted.startsWith("/") && unc ?
    unc[1]+converted.replaceAll("/","\\") : converted;
}
async function nativeContext(ctx) {
  if (process.platform!=="win32" || !ctx.bridgeDataDir?.startsWith("/")) return ctx;
  const mapped=localPath(ctx.bridgeDataDir);
  if (!mapped.startsWith("/")) return {...ctx,bridgeDataDir:mapped};
  try {
    const {stdout}=await exec("wsl.exe",["-e","wslpath","-w",ctx.bridgeDataDir],{windowsHide:true,timeout:8000});
    const dir=stdout.trim();
    insist(/^\\\\(?:wsl\$|wsl\.localhost)\\[\w.-]+\\/i.test(dir),"WSL dağıtımı belirlenemedi.");
    return {...ctx,bridgeDataDir:dir};
  } catch { return {...ctx,bridgeDataDir:null,unavailableBridgeDir:ctx.bridgeDataDir}; }
}
async function git(dir, wsl, args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
  Object.assign(env,{GIT_OPTIONAL_LOCKS:"0", GIT_TERMINAL_PROMPT:"0", GIT_NO_LAZY_FETCH:"1", GIT_NO_REPLACE_OBJECTS:"1"});
  const argv = ["--no-optional-locks","-c","core.hooksPath=/dev/null","-c","core.fsmonitor=false",
    "-c","core.untrackedCache=false","-c","core.longpaths=true","-c","protocol.allow=never",
    "-C",runtimePath(dir,wsl),...args];
  const {stdout} = await exec(wsl ? "wsl.exe" : "git", wsl ? ["-e","git",...argv] : argv,
    {env,windowsHide:true,maxBuffer:32*1024*1024,timeout:180_000});
  return stdout;
}
async function worktreeInfo(ctx, file) {
  const config = await json(path.join(ctx.root,"state","config.json"));
  const configured = config?.handoff?.localRepoPath || config?.watch?.localRepoPath;
  insist(configured, "Ana Git deposu yapılandırılmamış: " + file);
  const parent = path.resolve(localPath(configured));
  await physical(parent);
  await physical(path.join(file,".git"));
  const dot = await fs.readFile(path.join(file,".git"),"utf8");
  const data=/^gitdir:\s*([^\r\n]+)$/i.exec(dot.trim());
  insist(data,"Çalışma ağacında bağlı Git kaydı bulunamadı: "+file);
  const meta=path.resolve(file,nativeGitPath(data[1],file));
  insist(samePath(path.dirname(meta),path.join(parent,".git","worktrees")),"Git kaydı yapılandırılmış ana depoya ait değil.");
  await physical(meta);
  await physical(path.join(meta,"gitdir"));
  const backlink=(await fs.readFile(path.join(meta,"gitdir"),"utf8")).trim();
  insist(samePath(path.resolve(meta,nativeGitPath(backlink,file)),path.join(file,".git")),"Git geri bağlantısı çalışma ağacı ile eşleşmiyor.");
  const wsl = process.platform === "win32" && /^gitdir:\s*\//i.test(dot);
  const run = args => git(file,wsl,args);
  const listing = await git(parent,wsl,["worktree","list","--porcelain","-z"]);
  const reg = listing.split("\0\0").find(line => line.split("\0").some(part =>
    part.startsWith("worktree ") && samePath(nativeGitPath(part.slice(9),file),file)));
  insist(reg && !/\0(?:locked|prunable)\b/.test(reg), "Git worktree kaydı kilitli veya doğrulanamadı: " + file);
  const gitCommon = (await run(["rev-parse","--path-format=absolute","--git-common-dir"])).trim();
  insist(samePath(nativeGitPath(gitCommon,file),path.join(parent,".git")), "Worktree başka bir depoya bağlı: " + file);
  const status = await run(["status","--porcelain=v1","-z","--untracked-files=all","--ignored=matching","--ignore-submodules=all"]);
  const head = (await run(["rev-parse","HEAD"])).trim();
  const branch = reg.split("\0").find(k=>k.startsWith("branch "))?.slice(7) ?? null;
  // Include commits that only survive through this worktree's private reflog.
  const log = (await run(["reflog","show","--format=%H","HEAD"])).trim().split(/\s+/).filter(Boolean);
  const tips = [...new Set([head,...log])], local = new Set();
  for (let i=0; i<tips.length; i+=128) {
    const commits = await run(["rev-list",...tips.slice(i,i+128),"--not","--remotes","--tags","--branches"]);
    for (const id of commits.trim().split(/\s+/).filter(Boolean)) local.add(id);
  }
  const files=status.split("\0").filter(Boolean);
  const notes=[];
  if (files.length) {
    for (const [name,list] of [["İzlenmeyen",files.filter(k=>k.startsWith("?? "))],["Yok sayılan",files.filter(k=>k.startsWith("!! "))],
      ["Değişiklik",files.filter(k=>!k.startsWith("?? ") && !k.startsWith("!! "))]]) {
      if (list.length) notes.push(name + " (" + list.length + "): " + list.slice(0,8).join(", "));
    }
  }
  if (local.size) notes.push("Yalnızca worktree veya reflog üzerinden erişilen commit (" + local.size + "): " + [...local].slice(0,8).join(", "));
  return {parent,meta,wsl,head,branch,status,local:[...local].sort(),notes};
}

// Derive deletion candidates from the owner and the writer's path conventions.
// Paths in a card establish identity only when they agree with a managed location.
async function candidates(ctx) {
  const {repo,issue,kind,record:r} = ctx, root = path.resolve(ctx.root);
  const state = path.join(root,"state"), dir=path.join(state,"handoffs"), main=primary(ctx);
  const items=new Map(), residuals=[], blockers=[], losses=[];
  const leftover=(file,reason)=>residuals.push(file+" · "+reason);
  if (ctx.unavailableBridgeDir) leftover(ctx.unavailableBridgeDir,"WSL veri dizinine erişilemedi; özel çalışma ağacı ve ayna boyutu ölçülemedi");
  if (kind==="local") {
    const legacy=path.join(root,"handoffs");
    for (const name of await names(legacy)) {
      if (!new RegExp("(^|[^0-9])"+issue+"([^0-9]|$)").test(name)) continue;
      const file=path.join(legacy,name), st=await stat(file);
      if (st) leftover(file, (st.isFile()?st.size+" B · ":"")+"Eski manuel devir dosyasının iş kimliği doğrulanamadı");
    }
  }
  const add=(file,type,label,extra={})=>items.set(path.resolve(file),{path:path.resolve(file),type,label,...extra});
  insist(owner(r,ctx), "Kartın depo ve issue kimliği doğrulanamadı.");
  const disk=await json(main), mainExists=Boolean(await stat(main));
  if (mainExists && (!owner(disk,ctx) || (r.requestId && disk.requestId !== r.requestId) ||
      (r.handoffId && disk.handoffId !== r.handoffId))) {
    blockers.push("Birincil kayıt başka bir işe ait veya okunamıyor: "+main);
    return {items,residuals,blockers,losses};
  }
  const mainDir=path.dirname(main);
  for (const name of await names(mainDir)) {
    const base=path.basename(main), suffix=name.slice(base.length);
    if (!name.startsWith(base) || !/^(?:\.bak(?:[-.][\w.-]+)?|\.[\da-f-]{36}\.tmp)$/i.test(suffix)) continue;
    const file=path.join(mainDir,name), row=await json(file);
    if (owner(row,ctx)) add(file,"file","İş kaydının eski veya geçici kopyası");
    else leftover(file,"Eski kopyanın sahibi doğrulanamadı");
  }
  if (mainExists) add(main,"file","İş kartı ve yerel içerik",{primary:true});
  if (kind==="robo") {
    if (safeId(r.handoffId)) {
      const id=sha(JSON.stringify([repo.toLowerCase(),issue,r.handoffId]));
      const file=path.join(state,"robo-work-artifacts",id);
      if (await stat(file)) {
        add(file,"directory","Özel Robo aday deposu, yama, yayın ve test kayıtları");
        if ((r.followups || []).some(f => f.candidate && f.phase !== "published")) losses.push("Yayımlanmamış takip yaması ve test kayıtları");
        if (await stat(path.join(file,"followup-draft.json"))) losses.push("Kaydedilmiş PR takip taslağı");
        if (!r.publication?.pushed && !r.prStatus) losses.push("Robo aday deposu ve yalnız yerelde kalan Git nesneleri" + (r.candidate?.sha ? " · "+r.candidate.sha : ""));
      }
    }
    return {items,residuals,blockers,losses};
  }
  if (kind==="consult") return {items,residuals,blockers,losses};

  const jobFile=path.join(dir,"job-issue-"+issue+".json"), job=await json(jobFile);
  const envelopeFile=path.join(dir,"issue-"+issue+"-envelope.json"), env=await json(envelopeFile);
  const ownedJob=owner(job,ctx) && job.envelope?.requestId===r.requestId;
  const ownedEnvelope=env && env.workspaceId?.toLowerCase()===repo.toLowerCase() && env.requestId===r.requestId;
  const pubFile=path.join(dir,"publication-issue-"+issue+".json"), pub=await json(pubFile);
  for (const [file,owned,label] of [[jobFile,ownedJob,"İşçi görev kaydı"],[envelopeFile,ownedEnvelope,"Görev zarfı"],
    [pubFile,owner(pub,ctx) && pub.handoffId===r.handoffId && pub.requestId===r.requestId,"Yayın kaydı"]]) {
    if (await stat(file)) {
      if (owned) add(file,"file",label);
      else leftover(file,"İş kimliği doğrulanamadı");
    }
  }
  if (items.has(pubFile) && safeId(pub.id)) add(path.join(dir,"publication-body-"+pub.id+".md"),"file","PR açıklama taslağı");

  const turns=path.join(dir,"turns",...repo.toLowerCase().split("/"),String(issue));
  const handoffs=new Set([r.handoffId].filter(safeId));
  for (const handoff of await names(turns)) {
    const sub=path.join(turns,handoff), s=await stat(sub);
    if (!safeId(handoff) || !s?.isDirectory()) {leftover(sub,"Tur klasörünün sahipliği doğrulanamadı");continue;}
    const files=await names(sub);
    let owned=handoffs.has(handoff), conflict=false;
    for (const name of files.filter(n=>/\.json$/.test(n) && !/\.tr\.json$/.test(n))) {
      const reply=await json(path.join(sub,name));
      if (owner(reply,ctx) && reply.handoffId===handoff) owned=true; else conflict=true;
    }
    if (owned && !conflict) {handoffs.add(handoff);add(sub,"directory","İşin tur yanıtları ve çevirileri");}
    else leftover(sub,"Tur kimliği veya kayıtları doğrulanamadı");
  }
  const owners=receiptFolder(root,repo,issue);
  const recordedInstructions=new Set();
  let launchReceipt=false;
  for (const name of await names(owners)) {
    const file=path.join(owners,name);
    const row=await json(file);
    if (!owner(row,ctx) || row.version!==1 || !identity(row.requestId) ||
        name!==receiptName(row.requestId,row.instructionId) || !(row.requestId===r.requestId || handoffs.has(row.handoffId))) {
      leftover(file,"İşe ait dosya kaydının kimliği doğrulanamadı");
      continue;
    }
    if (row.instructionId && /^[\da-f-]{36}$/i.test(row.instructionId) && handoffs.has(row.handoffId))
      recordedInstructions.add(row.instructionId);
    if (!row.instructionId && row.requestId===r.requestId) launchReceipt=true;
    add(file,"file","Dosya sahipliği kaydı");
  }
  const transcriptDir=path.join(dir,"transcripts");
  for (const name of await names(transcriptDir)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file=path.join(transcriptDir,name), row=await json(file), scope=row?.scope;
    if (scope?.[0]===repo.toLowerCase() && scope[1]===issue &&
        (scope[2]===r.requestId || handoffs.has(scope[3])) && sha(JSON.stringify([scope,row.markdown]))===name.slice(0,-5)) {
      add(file.slice(0,-5)+".html","file","Konuşma önizlemesi");
      add(file,"file","Konuşma onay kaydı");
    }
  }
  const instDir=path.join(dir,"instructions");
  for (const name of await names(instDir)) {
    if (!name.startsWith("issue-"+issue+"-")) continue;
    const file=path.join(instDir,name);
    const id=name.slice(("issue-"+issue+"-").length,-4);
    if (name.endsWith(".txt") && (recordedInstructions.has(id) || (samePath(file,r.instructionFile) &&
        /^[\da-f-]{36}$/i.test(r.instructionId||"") && id===r.instructionId))) {
      add(file,"file","Talimat taslağı");
    } else leftover(file,"Talimatın tur kimliği doğrulanamadı");
  }
  const ownerProof = Boolean(launchReceipt || ownedJob || ownedEnvelope);
  for (const [name,label] of [
    ["worker-issue-"+issue+".log","İşçi günlüğü"],["launcher-stderr-"+issue+".log","Başlatma günlüğü"],
    ["stage2-stderr-"+issue+".log","Yayın günlüğü"],["stage2-input-"+issue+".txt","Yayın taslağı"],
    ["issue-"+issue+"-handoff.md","Devir notu"],["pr-body-issue-"+issue+".md","PR açıklama taslağı"],
    ["claim-comment-"+issue+".txt","Sahiplenme metni"],["transcript-preview-"+issue+".html","Konuşma önizlemesi"]]) {
    const file=path.join(dir,name);
    if (!await stat(file)) continue;
    if (ownerProof && mainExists) add(file,"file",label);
    else leftover(file,"Eski işin zarfı ve kayıt eşlemesi doğrulanamadı");
  }
  for (const name of await names(dir)) {
    if (!/^radar-renew-[a-f0-9]{32}\.json$/.test(name)) continue;
    const file=path.join(dir,name), row=await json(file);
    if (owner(row,ctx) && (handoffs.has(row.previousHandoffId) || row.previousRequestId===r.requestId ||
        row.envelope?.requestId===r.requestId)) add(file,"file","Eski tur için devir kaydı");
  }
  const managed=path.join(state,"worktrees","issue-"+issue);
  const sources=[r.worktreePath,ownedJob && job.displayWorktreePath,ownedEnvelope && env.gitContext?.localRepoPath].filter(Boolean);
  if (await stat(managed)) {
    if (sources.some(p=>samePath(p,managed))) add(managed,"worktree","Yerel ajanın Git çalışma ağacı");
    else leftover(managed,"Kartın kayıtlı çalışma yolu eşleşmiyor");
  }
  if (ctx.bridgeDataDir) {
    for (const row of [...(ctx.bridgeSessions||[]),r]) {
      if (!handoffs.has(row.handoffId) || !safeId(row.worktreeName)) continue;
      const file=path.join(ctx.bridgeDataDir,"worktrees",row.handoffId+"-"+row.worktreeName);
      if (row===r && !samePath(row.worktreePath,file)) continue;
      if (row!==r && row.repoId?.toLowerCase()!==repo.toLowerCase()) continue;
      if (await stat(file)) add(file,"worktree","Clawhandoff Git çalışma ağacı");
    }
    // GitVerifier keys mirrors on the verbatim remoteUrlOrPath. A GitHub URL or
    // the user's checkout is shared; only a source inside this job can be private.
    const source=ownedJob ? job.envelope.gitContext?.remoteUrlOrPath : ownedEnvelope ? env.gitContext?.remoteUrlOrPath : null;
    if (typeof source==="string" && sources.some(p=>samePath(p,source)) && samePath(source,managed)) {
      const mirror=path.join(ctx.bridgeDataDir,"git-mirrors",sha(source).slice(0,24)+".git");
      if (await stat(mirror)) add(mirror,"directory","İşe özel doğrulama aynası");
    }
  }
  if (r.worktreePath && !samePath(r.worktreePath,managed) && ![...items.keys()].some(f=>samePath(f,r.worktreePath))) {
    leftover(r.worktreePath,"Paylaşılan veya yönetilen dizinler dışında kalan çalışma yolu");
  }
  return {items,residuals,blockers,losses};
}

// A bare repository can lend objects to another managed candidate or mirror.
// Never delete a donor with an external registered worktree or a managed borrower.
async function ensurePrivateObjects(ctx, entry) {
  const repoDir=entry.path.endsWith(".git") ? entry.path : path.join(entry.path,"candidate.git");
  if (!await stat(repoDir)) return;
  await physical(repoDir);
  if ((await names(path.join(repoDir,"worktrees"))).length) {
    throw new Error("Başka Git çalışma ağaçları bu nesne deposuna bağlı: "+repoDir);
  }
  const objects=path.join(repoDir,"objects");
  const peers=[];
  const stores=path.join(ctx.root,"state","robo-work-artifacts");
  for (const id of await names(stores)) {
    if (/^[a-f0-9]{64}$/.test(id)) peers.push(path.join(stores,id,"candidate.git"));
  }
  if (ctx.bridgeDataDir) {
    const mirrors=path.join(ctx.bridgeDataDir,"git-mirrors");
    for (const id of await names(mirrors)) if (/^[a-f0-9]{24}\.git$/.test(id)) peers.push(path.join(mirrors,id));
  }
  const cfg=await json(path.join(ctx.root,"state","config.json"));
  const local=cfg?.handoff?.localRepoPath || cfg?.watch?.localRepoPath;
  if (local) peers.push(path.join(localPath(local),".git"));
  for (const peer of peers) {
    if (samePath(peer,repoDir)) continue;
    const file=path.join(peer,"objects","info","alternates");
    if (!await stat(file)) continue;
    await physical(file);
    const lines=(await fs.readFile(file,"utf8")).split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      const target=path.resolve(peer,"objects",localPath(line));
      if (samePath(target,objects) || samePath(await fs.realpath(target).catch(()=>null),objects))
        throw new Error("Başka bir depo bu depodan Git nesnesi ödünç alıyor: "+peer);
    }
  }
}

async function measure(ctx,item) {
  await physical(item.path);
  const s=await stat(item.path);
  insist(item.type==="file" ? s.isFile() : s.isDirectory(), "Öğe türü değişti: "+item.path);
  if (item.type==="directory" && (item.path.endsWith(".git") || path.basename(path.dirname(item.path))==="robo-work-artifacts")) {
    await ensurePrivateObjects(ctx,item);
  }
  const info=item.type==="worktree" ? await worktreeInfo(ctx,item.path) : null;
  const {bytes,fingerprint,links}=await snapshot(item.path,{worktree:Boolean(info)});
  const meta=info ? await snapshot(info.meta) : null;
  if (meta?.links.length) throw new Error("Git yönetim kaydında ayrıca incelenmesi gereken bağlantılar var: "+info.meta);
  const signature=info ? sha(JSON.stringify([fingerprint,meta.fingerprint,info.parent,info.wsl,info.head,info.branch,info.local,info.status])) : fingerprint;
  return {entry:{...item,bytes:bytes+(meta?.bytes||0),fingerprint:signature,...(info && {head:info.head,branch:info.branch})},info,links};
}
function priority(item) {
  if (item.primary) return 100;
  if (item.path.includes(path.sep+"artifact-owners"+path.sep)) return 85;
  if (item.path.includes(path.sep+"transcripts"+path.sep)) return item.path.endsWith(".html") ? 10 : 11;
  if (item.type==="worktree") return 22;
  if (item.path.includes(path.sep+"turns"+path.sep)) return 30;
  if (/^(job-issue-|publication-issue-|issue-\d+-envelope\.json)/.test(path.basename(item.path))) return 90;
  return 20;
}
export async function inventoryWorkArtifacts(ctx) {
  ctx=await nativeContext(ctx);
  const data=await candidates(ctx), entries=[];
  for (const item of data.items.values()) {
    if (!await stat(item.path)) continue;
    try {
      const {entry,info}=await measure(ctx,item);
      entries.push(entry);
      if (info) {
        data.losses.push(...info.notes);
        if (info.branch) data.residuals.push(info.branch+" · "+info.head+" · Git dalını oluşturan kullanıcı veya işlem doğrulanamadığı için dal korunacak");
      }
    } catch (e) {
      // An unverified path is reported, never traversed for deletion.
      const message=String(e.message).startsWith("Command failed:") ? "Git sahipliği veya geçmişi doğrulanamadı" : e.message;
      data.residuals.push(item.path+" · "+message);
      if (item.primary || item.type==="worktree" || /^(EACCES|EIO|EMFILE|ENFILE|EBUSY|EPERM|ETIMEDOUT|ENOENT)$/.test(e.code||"")) {
        data.blockers.push("Bu öğe tekrar doğrulanmalı: "+item.path);
      }
    }
  }
  entries.sort((a,b)=>priority(a)-priority(b)||a.path.localeCompare(b.path,"en"));
  return {entries,losses:[...new Set(data.losses)].sort(),residuals:[...new Set(data.residuals)].sort(),blockers:data.blockers};
}

export async function removeWorkArtifact(ctx,entry) {
  ctx=await nativeContext(ctx);
  // Re-derive the path from the original owner; a journal is not a deletion capability.
  const {items,blockers}=await candidates(ctx);
  insist(!blockers.length,blockers.join(" "));
  if (!await stat(entry.path)) return {removed:false};
  const item=items.get(path.resolve(entry.path));
  insist(item && item.type===entry.type && samePath(item.path,entry.path), "Silme kapsamı veya öğenin sahipliği değişti.");
  const {entry:current,info,links}=await measure(ctx,item);
  insist(current.fingerprint===entry.fingerprint, "Önizlemeden sonra içerik veya Git durumu değişti: "+entry.path);
  await physical(item.path);
  if (info) {
    const allowedRoots=[path.join(ctx.root,"state","worktrees"),...(ctx.bridgeDataDir?[path.join(ctx.bridgeDataDir,"worktrees")]:[])];
    insist(allowedRoots.some(dir=>samePath(dir,path.dirname(item.path))), "Git çalışma ağacı yönetilen klasörün dışında.");
    // Remove junctions/symlinks themselves before asking either native Git or
    // WSL Git to recurse into a Windows worktree. Never touch their targets.
    for (const link of links) {
      await physical(path.dirname(link));
      insist(within(item.path,link) && (await fs.lstat(link)).isSymbolicLink(), "Bağlantı değişti.");
      await fs.unlink(link);
    }
    await git(info.parent,info.wsl,["worktree","remove","--force","--",runtimePath(item.path,info.wsl)]);
    const registered=await git(info.parent,info.wsl,["worktree","list","--porcelain","-z"]);
    insist(!registered.split("\0").some(p=>p.startsWith("worktree ") && samePath(nativeGitPath(p.slice(9),item.path),item.path)),
      "Git çalışma ağacı kaydı hâlâ mevcut: "+item.path);
  } else if (item.type==="file") {
    await fs.unlink(item.path);
  } else {
    const roots=[path.join(ctx.root,"state","robo-work-artifacts"),path.join(ctx.root,"state","handoffs","turns"),
      ...(ctx.bridgeDataDir ? [path.join(ctx.bridgeDataDir,"git-mirrors")] : [])];
    insist(roots.some(dir=>within(dir,item.path)), "Dizin yönetilen silme kapsamının dışında.");
    // fs.rm uses lstat on children and unlinks symbolic links/junctions instead of following them.
    await fs.rm(item.path,{recursive:true,maxRetries:2});
  }
  insist(!await stat(item.path), "Öğe silinemedi: "+item.path);
  // Housekeeping is intentionally non-recursive. Another task creating an older
  // turn/receipt under the directory simply leaves the directory in place.
  for (const base of ["turns","artifact-owners"]) {
    const ownerDir=path.resolve(ctx.root,"state","handoffs",base,...ctx.repo.toLowerCase().split("/"),String(ctx.issue));
    if (samePath(path.dirname(item.path),ownerDir)) {
      try {await physical(ownerDir);await fs.rmdir(ownerDir);}
      catch(e) {if (!["ENOTEMPTY","EEXIST","ENOENT"].includes(e.code)) throw e;}
    }
  }
  return {removed:true};
}

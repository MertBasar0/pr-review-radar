import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { acquireFileLock, atomicRecord, readRecord } from "./state-files.mjs";
import { findSession, roboWorkFile } from "./handoff-store.mjs";
import { resolveDefaultBridgeJsonPath } from "./handoff-launcher.mjs";
import { candidateGitDir } from "./robo-work-publication.mjs";
import { cleanupMarkerFile } from "./work-identity.mjs";
import { inventoryWorkArtifacts, removeWorkArtifact } from "./work-artifacts.mjs";

export { cleanupMarkerFile };
const exec = promisify(execFile);
const err = (code, message) => Object.assign(new Error(message), { code });
const unique = items => [...new Set(items.filter(Boolean))];
const digest = text => createHash("sha256").update(text).digest("hex");
const signed = value => digest(JSON.stringify(value));
const completeDispatch = ["settled", "aborted", "failed"];
const completeLifecycle = ["settled", "completed", "aborted", "failed"];

function publicIdentity(c, r, previous) {
  const operationId = r.operation?.id ?? r.turns?.at(-1)?.operationId;
  const retiredIds = unique([...(previous?.retiredIds || []), r.requestId, r.handoffId, r.turnId,
    operationId, r.priorOperation?.id, r.instructionId, r.operatorPublication?.marker,
    r.managedPublication?.requestId, r.managedPublication?.handoffId, r.publicationIntent?.approvalHash,
    ...(r.followups || []).flatMap(f => [f.operation?.id,f.requestId,f.handoffId,f.turnId,
      f.managedPublication?.requestId,f.managedPublication?.handoffId,f.managedPublication?.turnId]),
    ...(r.turns || []).flatMap(t => [t.operationId, t.turnId])]);
  const identity = { repo:c.repo, issue:c.issue, issueNumber:c.issue, kind:c.kind, requestId:r.requestId,
    operationId, handoffId:r.handoffId, turnId:r.turnId, turnNumber:r.turnNumber, retiredIds,
    title:String(r.title || "").slice(0,300), requestedAt:r.requestedAt || r.startedAt || r.createdAt,
    prUrl:r.prStatus?.url || r.prUrl || r.publication?.prUrl || null };
  return Object.fromEntries(Object.entries(identity).filter(([,value]) => value !== undefined));
}

async function withLock(dir, work) {
  const lock = await acquireFileLock(dir, 350);
  if (!lock.acquired) throw err("WORK_BUSY", "Bu işte başka bir işlem sürüyor. Tamamlandığında tekrar deneyin.");
  try { return await work(); } finally { await lock.release(); }
}

async function currentRecord(c) {
  const r = c.kind === "local" ? await findSession(c.dir, c.issue) : await readRecord(c.cardFile);
  if (r && (r.repo?.toLowerCase() !== c.repo || Number(r.issueNumber) !== c.issue))
    throw err("WRONG_WORK", "Kayıt aynı depo ve işe ait olmalı. Kartı yenileyin.");
  return r;
}

// Only the selected handoffs are inspected. The shared DB is never modified, nor
// is a bridge client constructed (even inspectHandoff may initialize a store).
const bridgeSql = `SELECT s.handoff_id handoffId,s.request_id requestId,s.repo_id repoId,s.target_id targetId,
  s.lifecycle_status lifecycleStatus,s.worktree_name worktreeName,t.turn_id turnId,t.dispatch_state dispatchState,
  t.kind turnKind,p.pr_state prState,p.pr_url prUrl FROM handoff_sessions s
  LEFT JOIN handoff_turns t ON t.handoff_id=s.handoff_id AND t.turn_number=
    (SELECT max(t2.turn_number) FROM handoff_turns t2 WHERE t2.handoff_id=s.handoff_id)
  LEFT JOIN publication_ledger p ON p.handoff_id=s.handoff_id
  WHERE s.request_id IN (SELECT value FROM json_each(?)) OR s.handoff_id IN (SELECT value FROM json_each(?))
  ORDER BY s.handoff_id`;

// Run SQLite in its own filesystem namespace so the installed WSL agent's WAL
// and worker PID describe the same process that owns the worktree.
const wslRead = [
  "import json,pathlib,sqlite3,sys",
  "f,query,keys,pid,job=sys.argv[1:]",
  "db=sqlite3.connect(pathlib.Path(f).as_uri()+'?mode=ro',uri=True,timeout=4)",
  "db.row_factory=sqlite3.Row",
  "rows=[dict(x) for x in db.execute(query,(keys,keys))]",
  "a=pathlib.Path('/proc')/pid/'cmdline'",
  "cmd=a.read_bytes().split(bytes([0])) if pid.isdecimal() and a.exists() else []",
  "worker=any(x.endswith(b'/handoff-session-worker.mjs') for x in cmd) and any(x.endswith(('/'+job).encode()) for x in cmd)",
  "print(json.dumps(dict(rows=rows,worker=worker)))",
].join("\n");

async function bridgeState(c, record, job, saved) {
  const request = record.requestId, handoff = record.handoffId;
  const ids = unique([request, handoff, record.managedPublication?.requestId, record.managedPublication?.handoffId,
    ...(record.followups || []).flatMap(f => [f.requestId,f.handoffId,f.managedPublication?.requestId,f.managedPublication?.handoffId]),
    record.managedPublication?.predecessorHandoffId, job?.previousHandoffId, job?.previousRequestId, ...(saved?.bridgeIds || [])]);
  if (!ids.length) return {rows:[], checked:false, ids, worker:false};
  let dataDir = job?.bridgeConfig?.dataDir || saved?.bridgeDataDir;
  if (!dataDir && c.kind !== "local") {
    const cfg = await readRecord(path.join(c.root,"state","config.json"));
    const profile = resolveDefaultBridgeJsonPath(cfg || {});
    if (profile) dataDir = (await readRecord(profile))?.dataDir || process.env.CLAWHANDOFF_DATA_DIR || path.join(os.homedir(), ".clawhandoff");
  }
  if (dataDir && c.kind !== "local" && record.storeKey !== digest(path.resolve(dataDir))) dataDir = null;
  if (!dataDir) return {rows:[], checked:false, ids, worker:false};
  const dbFile = process.platform === "win32" && dataDir.startsWith("/") ? path.posix.join(dataDir,"bridge-state.sqlite") : path.join(dataDir,"bridge-state.sqlite");
  if (process.platform === "win32" && dbFile.startsWith("/")) {
    const {stdout} = await exec("wsl.exe", ["-e","python3","-c",wslRead,dbFile,bridgeSql,JSON.stringify(ids),
      String(record.workerPid || ""), "job-issue-" + c.issue + ".json"], {windowsHide:true,timeout:20000});
    return {...JSON.parse(stdout),checked:true,ids,dataDir};
  }
  const db = new DatabaseSync(dbFile, {readOnly:true,timeout:4000});
  let rows;
  try { rows = db.prepare(bridgeSql).all(JSON.stringify(ids),JSON.stringify(ids)); } finally { db.close(); }
  let worker = false;
  if (c.kind === "local" && Number.isSafeInteger(record.workerPid) && record.workerPid > 0) {
    try {
      process.kill(record.workerPid, 0);
      if (process.platform === "win32") {
        const command = `(Get-CimInstance Win32_Process -ErrorAction Stop -Filter "ProcessId=${record.workerPid}").CommandLine`;
        const {stdout} = await exec("powershell.exe",["-NoProfile","-NonInteractive","-Command",command],{windowsHide:true,timeout:6000});
        if (!stdout.trim()) {
          process.kill(record.workerPid, 0);
          throw err("WORKER_UNKNOWN","Çalışan işlemin kimliği okunamadı.");
        }
        worker = /handoff-session-worker\.mjs/i.test(stdout) && stdout.includes("job-issue-" + c.issue + ".json");
      } else {
        const cmd = await fs.readFile("/proc/" + record.workerPid + "/cmdline","utf8");
        worker = cmd.includes("handoff-session-worker.mjs") && cmd.includes("job-issue-" + c.issue + ".json");
      }
    } catch (e) { if (!["ESRCH","ENOENT"].includes(e.code)) throw e; }
  }
  return {rows,worker,ids,dataDir,checked:true};
}

async function checkActivity(c, r, journal, io) {
  const blockers = [], residuals = [];
  const primary = c.kind === "local";
  const job = primary ? await readRecord(path.join(c.dir,"job-issue-" + c.issue + ".json")) : null;
  if (job && (job.repo?.toLowerCase() !== c.repo || job.issueNumber !== c.issue || job.envelope?.requestId !== r.requestId))
    blockers.push("İşçi tanımı bu kartın güncel isteğiyle eşleşmiyor.");
  let bridge;
  try { bridge = await (io.bridgeState || bridgeState)(c,r,blockers.length ? null : job,journal); }
  catch { bridge = {checked:false,rows:[],ids:[],worker:false}; }
  const source = bridge.rows.find(x => x.requestId === r.requestId || x.handoffId === r.handoffId);
  if ((r.requestId || r.handoffId) && !bridge.checked) blockers.push("Clawhandoff kaydı okunamadı. Bağlantı ve veri dizini doğrulanmalı.");
  if (r.handoffId && (!source || (r.requestId && r.requestId !== source.requestId) || r.handoffId !== source.handoffId ||
      (r.turnId && r.turnId !== source.turnId) || (r.targetId && r.targetId !== source.targetId)))
    blockers.push("Kart ve Clawhandoff aynı son turu göstermiyor. Önce kartın durumunu güncelleyin.");
  if (bridge.rows.some(row => row.repoId?.toLowerCase() !== c.repo ||
      !completeLifecycle.includes(row.lifecycleStatus) || !completeDispatch.includes(row.dispatchState) ||
      (row.turnKind === "authorize_publish" && !["open_verified","merged_verified","closed_verified"].includes(row.prState))))
    blockers.push("Clawhandoff’ta devam eden, belirsiz veya yayın doğrulaması bekleyen bir tur var.");
  if (bridge.worker) blockers.push("Bu işin ajan işçisi hâlâ çalışıyor.");
  if ((r.followups || []).some(f => ["starting","running","uncertain"].includes(f.localVerification?.phase))) {
    blockers.push("Bu adayın yerel doğrulama işi sürüyor veya sonucu belirsiz. Önce yerel ajan durumunu kontrol edin.");
  }
  if (r.verificationPending || r.pendingVerification || r.verificationState === "pending") blockers.push("Turun doğrulaması tamamlanmalı.");
  const closedTurn = completeDispatch.includes(source?.dispatchState) && completeLifecycle.includes(source?.lifecycleStatus);
  if (primary && r.runId && source?.dispatchState === "aborted") {
    // Clawhandoff's localOnly abort records the very same state as a remote stop.
    // A worktree may still be in use by the detached local agent.
    blockers.push("Ajan çalışması başlatılmış ve yerel takip kapatılmış. Çalışma ağacını kullanan ajanın son durumu doğrulanmalı.");
  }
  const idle = ["settled","review","published","pushed","failed"].includes(r.phase) ||
    (r.originKind === "pull_request" && ["answered","closed"].includes(r.phase) && r.dispatchState === "settled") ||
    (["stopped","blocked"].includes(r.phase) && closedTurn);
  if (!idle || (r.dispatchState && !completeDispatch.includes(r.dispatchState)) ||
      (r.lifecycleStatus && ![...completeLifecycle,"stopped"].includes(r.lifecycleStatus)))
    blockers.push("Çalışma sürüyor veya sonucu belirsiz. Karttan gönderim ve tur durumunu kontrol edin.");
  if (r.phase === "stopped" && !closedTurn) blockers.push("Yerel izleme durdurulmuş. Uzak ajanın durduğu doğrulanmalı.");
  const localPublication = primary ? await readRecord(path.join(c.dir,"publication-issue-" + c.issue + ".json")) : null;
  if (localPublication && (localPublication.repo?.toLowerCase() !== c.repo || localPublication.requestId !== r.requestId ||
      localPublication.stage !== "complete")) blockers.push("Yerel yayın işlemini karttan uzlaştırın.");
  const published = !!(r.prStatus?.number && r.prStatus?.url && r.phase === "published");
  if ((r.followups || []).some(f => ["pending","uncertain","publishing","gate"].includes(f.phase)))
    blockers.push("PR takip turu veya dal güncellemesi bekliyor. Takip durumunu kontrol edin.");
  if (r.originKind === "pull_request" && [r,...(r.followups || [])].some(f=> f.updateIntent && !["published","closed","stale"].includes(f.phase)))
    blockers.push("Mevcut PR dalına onaylanan gönderim henüz doğrulanmadı. Önce karttan dal durumunu kontrol edin.");
  if (r.publicationIntent || (r.operatorPublication && !published) || (r.managedPublication && !published &&
      !(r.managedPublication.phase === "blocked" && !r.managedPublication.authorizationAttempted &&
        !r.managedPublication.reportedPrUrl && r.managedPublication.dispatchState === "settled")))
    blockers.push("PR veya dal gönderiminin sonucunu karttaki yayın işlemlerinden kontrol edin.");
  let cancelType;
  if (!primary && !r.handoffId && !r.turnId && !source && bridge.checked && r.requestId && !r.publicationIntent &&
      !r.operatorPublication && !r.managedPublication && r.dispatchState === "prepared" && ["pending","uncertain"].includes(r.phase) &&
      (c.kind === "consult" ? r.turns?.length === 1 : ["start","start-pr"].includes(r.operation?.mode))) cancelType = "initial";
  const op = r.operatorPublication;
  if (op?.phase === "prepared" && closedTurn && !r.publicationIntent && !r.managedPublication && !published &&
      !op.reportedPrUrl && !bridge.worker && /^operator_[a-f0-9]{64}$/.test(op.marker) &&
      op.handoffId === r.handoffId && op.turnId === r.turnId) {
    const claim = path.join(path.dirname(candidateGitDir(c.root,r)),op.marker + ".claim");
    try { await fs.lstat(claim); } catch (e) { if (e.code === "ENOENT") cancelType = "operator"; else throw e; }
  }
  if (bridge.rows.length) residuals.push("Clawhandoff’un ortak veritabanındaki tur geçmişi ve yanıtlar korunur.");
  return {bridge, blockers:unique(blockers), residuals, cancelType};
}

const key = e => e.type + "\n" + e.path;
const sorted = entries => entries.map(e => [key(e),e.fingerprint,e.bytes]).sort((a,b) => a[0].localeCompare(b[0]));
function changed() { return err("PREVIEW_CHANGED","Önizlemeden sonra kayıt veya dosyalar değişti. Yeni önizlemeyi inceleyin."); }

async function buildPlan(c, r, journal, io) {
  const activity = await checkActivity(c,r,journal,io);
  const ctx = {...c, record:r, bridgeDataDir:activity.bridge.dataDir, bridgeSessions:activity.bridge.rows};
  const inventory = await (io.inventory || inventoryWorkArtifacts)(ctx);
  const entries = inventory.entries;
  const blockers = unique([...activity.blockers,...inventory.blockers]);
  const cardLosses = [];
  if (r.candidate?.diff && !r.prStatus && !r.publication?.pushed)
    cardLosses.push("Kartta saklanan yayımlanmamış yama" + (r.candidate.sha ? " · " + r.candidate.sha : ""));
  if (r.originKind === "pull_request") {
    for (const entry of [r,...(r.followups || [])]) {
      if (entry.candidate?.diff && entry.candidate.sha !== entry.publishedHead)
        cardLosses.push("Mevcut PR için saklanan yayımlanmamış yama · " + entry.candidate.sha);
    }
  }
  if (r.operation?.task || r.turns?.some(t => t.question || t.answer))
    cardLosses.push("Operatör talimatının ve konuşmanın bu karttaki yerel kopyası");
  const losses = unique([...inventory.losses,...cardLosses]), residuals = unique([...activity.residuals,...inventory.residuals]);
  if (new Set(entries.map(key)).size !== entries.length || entries.some(e => !e.fingerprint || !Number.isSafeInteger(e.bytes) || e.bytes < 0))
    throw err("BAD_INVENTORY","İş dosyalarının sahipliği ve boyutu doğrulanamadı.");
  const approval = signed([c.repo,c.issue,c.kind,r,activity.bridge.rows,sorted(entries),losses,residuals,blockers]);
  const cancel = activity.cancelType && signed([approval, activity.cancelType, "cancel-pending"]);
  return {ctx, activity, entries, preview:{approval, entries:entries.map(({path,type,bytes,label}) => ({path,type,bytes,label})),
    bytes:entries.reduce((a,e) => a + e.bytes,0), blockers, losses, residuals, needsLossConfirmation:losses.length > 0,
    resuming:journal?.status === "cleaning", canCancelPending:!!cancel, ...(cancel ? {cancelApproval:cancel} : {})}};
}

function requireApproval(plan, opts) {
  if (plan.preview.blockers.length) throw err("CLEANUP_BLOCKED",plan.preview.blockers.join("\n"));
  if (!opts.approval || opts.approval !== plan.preview.approval) throw changed();
  if (plan.preview.needsLossConfirmation && opts.confirmLoss !== true)
    throw err("CONFIRM_LOSS","Yerel değişikliklerin ve yayımlanmamış verilerin silinmesi ayrıca onaylanmalı.");
}

async function closeReceipt(c, journal, io) {
  const {entries,completed,inProgress,bridgeDataDir,bridgeIds,approval,...receipt} = journal;
  if (c.kind === "local") {
    if (!io.finishIndex) throw err("INDEX_REQUIRED","Yerel oturum dizini güncellenmeli.");
    await io.finishIndex({...c, record:receipt});
  }
  Object.assign(receipt,{status:"cleaned",cleanedAt:new Date().toISOString()});
  await atomicRecord(c.marker,receipt);
  return {ok:true,cleaned:true,receipt,remaining:receipt.residuals};
}

// Every destructive operation consumes a freshly calculated plan while holding
// the ordinary writer locks. The primary card remains available until all other
// entries are gone; final index pruning can resume using only the small journal.
export async function cleanupWork(opts, io = {}) {
  const {root,kind,mode} = opts;
  const repo = String(opts.repo || "").toLowerCase(), issue = Number(opts.issue);
  if (!["local","robo","consult"].includes(kind) || !["preview","clean","cancel-pending"].includes(mode))
    throw err("INVALID_INPUT","Geçersiz iş türü veya temizleme işlemi.");
  const roboFile = roboWorkFile(root,repo,issue);
  const dir = path.join(root,"state","handoffs");
  const cardFile = kind === "local" ? path.join(dir,"session-issue-" + issue + ".json")
    : kind === "robo" ? roboFile : path.join(root,"state","robo-consults",path.basename(roboFile));
  const c = {root,kind,repo,issue,dir,cardFile,marker:cleanupMarkerFile(root,repo,issue,kind)};
  if (opts.finishIndex && !io.finishIndex) io = {...io, finishIndex:opts.finishIndex};
  async function run() {
    let journal = await readRecord(c.marker);
    const r = await currentRecord(c);
    if (journal && (journal.kind !== kind || journal.repo !== repo || Number(journal.issue) !== issue)) throw changed();
    const selected = r || journal;
    if ((opts.expectedRequestId && selected?.requestId !== opts.expectedRequestId) ||
        (opts.expectedHandoffId && selected?.handoffId !== opts.expectedHandoffId) ||
        (opts.expectedTurnId && selected?.turnId !== opts.expectedTurnId)) throw changed();
    if (journal?.status === "cleaned" && (!r || (r.requestId && journal.retiredIds.includes(r.requestId))))
      return {ok:true,cleaned:true,receipt:journal,remaining:journal.residuals};
    const recovering = journal?.status === "cleaning";
    const recordsLock = fn => kind === "local" ? withLock(path.join(dir,"locks","records"),fn) : fn();
    // An interrupted primary removal may leave only a stale row in the summary index.
    if (recovering && (!r || !await readRecord(cardFile)) && journal.entries.every(e => e.primary || journal.completed.includes(key(e)))) {
      if (r && journal.requestId !== r.requestId) throw changed();
      if (mode === "preview") return {ok:true,preview:{approval:journal.approval,resuming:true,entries:[],bytes:0,losses:[],
        blockers:[],residuals:journal.residuals,needsLossConfirmation:false,canCancelPending:false}};
      if (mode !== "clean" || !opts.approval || opts.approval !== journal.approval) throw changed();
      const unacknowledged = journal.entries.find(e => e.primary && key(e) === journal.inProgress && !journal.completed.includes(key(e)));
      if (unacknowledged) { journal.count++; journal.bytes += unacknowledged.bytes; }
      return recordsLock(() => closeReceipt(c,journal,io));
    }
    if (!r) throw err("WORK_MISSING","Temizlenecek çalışma kaydı bulunamadı.");
    if (recovering && (journal.requestId !== r.requestId || journal.handoffId !== r.handoffId || journal.turnId !== r.turnId))
      throw changed();
    const plan = await buildPlan(c,r,recovering ? journal : null,io);
    if (mode === "preview") return {ok:true,preview:plan.preview};
    if (mode === "cancel-pending") {
      if (recovering || !plan.preview.canCancelPending || opts.approval !== plan.preview.cancelApproval) throw changed();
      if (plan.activity.cancelType === "operator") {
        delete r.operatorPublication;
      } else Object.assign(r,{phase:"failed",dispatchState:"aborted",canRevise:false});
      r.message = "Gönderilmemiş talimat operatör tarafından iptal edildi.";
      r.updatedAt = new Date().toISOString();
      await atomicRecord(cardFile,r);
      return {ok:true,cancelled:true};
    }
    requireApproval(plan,opts);
    const carried = recovering ? journal : null;
    // Infer completion if a process stopped after deleting the object but before
    // acknowledging it. A matching path that reappeared requires a new preview.
    const remaining = new Set(plan.entries.map(key));
    const inferred = carried?.entries.filter(e => !remaining.has(key(e)) &&
      !carried.completed.includes(key(e)) && carried.inProgress === key(e)) || [];
    journal = {...publicIdentity(c,r,journal),status:"cleaning",approval:plan.preview.approval,
      startedAt:carried?.startedAt || new Date().toISOString(),entries:plan.entries,
      bridgeDataDir:plan.ctx.bridgeDataDir,bridgeIds:plan.activity.bridge.ids,
      residuals:plan.preview.residuals,completed:[],inProgress:null,
      count:(carried?.count || 0) + inferred.length, bytes:(carried?.bytes || 0) + inferred.reduce((s,e)=>s+e.bytes,0)};
    await atomicRecord(c.marker,journal);
    async function remove(e) {
      journal.inProgress = key(e); await atomicRecord(c.marker,journal);
      const result = await (io.remove || removeWorkArtifact)(plan.ctx,e);
      if (!result.removed) throw changed();
      journal.completed.push(key(e)); journal.inProgress = null; journal.count++; journal.bytes += e.bytes;
      await atomicRecord(c.marker,journal);
    }
    try {
      for (const e of plan.entries.filter(e => !e.primary)) await remove(e);
      const check = await (io.inventory || inventoryWorkArtifacts)(plan.ctx);
      if (check.blockers.length || check.entries.some(e => !e.primary) ||
          signed(sorted(check.entries)) !== signed(sorted(plan.entries.filter(e => e.primary)))) throw changed();
      journal.residuals = unique([...journal.residuals,...check.residuals]);
      const activity = await checkActivity(c,r,journal,io);
      if (activity.blockers.length) throw err("CLEANUP_BLOCKED",activity.blockers.join("\n"));
      return await recordsLock(async () => {
        const latest = await currentRecord(c);
        if (!latest || signed(latest) !== signed(r)) throw changed();
        for (const e of plan.entries.filter(e => e.primary)) await remove(e);
        return closeReceipt(c,journal,io);
      });
    } catch (cause) {
      throw err("CLEANUP_PARTIAL","Temizlik yarım kaldı. " + String(cause.message).slice(0,280) + " Yeniden önizleyip kaldığı yerden sürdürebilirsiniz.");
    }
  }
  const withIssue = () => withLock(path.join(dir,"locks","issue-" + issue),run);
  return withLock(c.marker + ".writers",() => kind === "local" ? withIssue() : withLock(cardFile + ".writers",withIssue));
}

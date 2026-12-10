import fs from "node:fs/promises";
import path from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { atomicRecord, readRecord, acquireFileLock } from "./state-files.mjs";
import { acquireIssueLock, findSession, mergeSession } from "./handoff-store.mjs";
import { archiveMarkerFile, cleanupMarkerFile, workSlug } from "./work-identity.mjs";

const fail = (code, message) => Object.assign(new Error(message), { code });
const dirFor = root => path.join(root, "state", "handoffs");
const keyOf = (repo, issue, kind) => kind + "-" + workSlug(repo, issue);
async function files(dir) {
  try { return await fs.readdir(dir); } catch (err) { if (err.code === "ENOENT") return []; throw err; }
}
function recordFile(root, repo, issue, kind) {
  return path.join(root, "state", kind === "robo" ? "robo-work" : "robo-consults", workSlug(repo, issue) + ".json");
}
async function getRecord({root, repo, issue, kind}) {
  const row = kind === "local" ? await findSession(dirFor(root), issue) : await readRecord(recordFile(root, repo, issue, kind));
  return row && row.repo?.toLowerCase() === repo && Number(row.issueNumber) === issue ? row : null;
}
function sameWork(mark, row) {
  if (!mark || !row) return false;
  if (mark.requestId) return mark.requestId === row.requestId;
  if (mark.handoffId) return mark.handoffId === row.handoffId;
  return !row.requestId && !row.handoffId && (mark.requestedAt || null) === (startOf(row) || null);
}
const startOf = row => row.requestedAt || row.startedAt || row.createdAt;

function brief(row, kind) {
  const phase = row.phase || row.lifecycleStatus;
  return {
    kind, repo: row.repo.toLowerCase(), issue: Number(row.issueNumber), issueNumber: Number(row.issueNumber),
    title: row.title || row.issueTitle, phase, requestedAt: startOf(row), prUrl: row.prUrl || row.prStatus?.url,
    requestId: row.requestId, handoffId: row.handoffId, turnId: row.turnId,
    active: ["starting","preparing","running","pending"].includes(phase),
    attention: ["verification_pending","uncertain","blocked","review","failed"].includes(phase) ||
      Boolean(row.publicationIntent || row.verificationPending || row.checkpoint?.pending)
  };
}
async function watchItems(root) {
  const [watch, config] = await Promise.all([readRecord(path.join(root,"state","watch-state.json")), readRecord(path.join(root,"state","config.json"))]);
  const items = new Map();
  for (const pr of [...(watch?.tracked || []), ...(watch?.archived || [])]) {
    const repo = pr.repo || config?.watch?.repo || watch?.repo;
    if (!["issue","pr"].includes(pr.kind) || !repo) continue;
    const key = pr.kind + "/" + repo.toLowerCase() + "#" + pr.number;
    if (!items.has(key) || Date.parse(pr.verifiedAt) > (Date.parse(items.get(key).verifiedAt) || 0)) items.set(key, pr);
  }
  return items;
}

export async function listWorkLifecycle(root) {
  const byKey = new Map(), rows = new Map();
  const dir = dirFor(root), markers = path.join(root, "state", "work-lifecycle");
  function add(row) {
    if (row?.repo && Number.isSafeInteger(Number(row.issueNumber))) rows.set(keyOf(row.repo, Number(row.issueNumber), "local"), row);
  }
  const [index, disk, watched, markerNames] = await Promise.all([
    readRecord(path.join(dir, "active-sessions.json")), files(dir), watchItems(root), files(markers)
  ]);
  (index || []).forEach(add);
  for (const file of disk.filter(n => /^session-issue-\d+\.json$/.test(n))) add(await readRecord(path.join(dir, file)));
  for (const [key, row] of rows) {
    const pr = watched.get("pr/" + row.repo.toLowerCase() + "#" + row.prNumber);
    const terminal = String(pr?.state || row.prState || row.phase || "").toLowerCase();
    const reason = row.dismissedAt ? "hidden" : row.archivedAt || row.phase === "archived" ? "manual" : ["merged","closed"].includes(terminal) ? terminal : null;
    if (reason) byKey.set(key, { ...brief(row,"local"), archivedAt: row.dismissedAt || row.archivedAt || pr?.verifiedAt || row.updatedAt || true, reason });
  }
  for (const suffix of ["archive","cleanup"]) {
    for (const file of markerNames.filter(n => n.endsWith("." + suffix + ".json"))) {
      const mark = await readRecord(path.join(markers, file));
      if (!mark) continue;
      const issue = Number(mark.issue ?? mark.issueNumber), {repo,kind} = mark;
      if (typeof repo !== "string" || !["local","robo","consult"].includes(kind) || !Number.isSafeInteger(issue)) continue;
      const key = keyOf(repo, issue, kind);
      if (file !== key + "." + suffix + ".json") continue;
      const row = rows.get(key) || await getRecord({root, repo, issue, kind});
      if (suffix === "cleanup") {
        if (mark.status === "cleaned" && row && !sameWork(mark,row)) continue;
        if (!["cleaning","cleaned"].includes(mark.status)) continue;
        const cleaned = mark.status === "cleaned";
        const data = brief({ ...mark, repo, issueNumber:issue }, kind);
        byKey.set(key, { ...data, active:false, attention:!cleaned, archivedAt:mark.cleanedAt || mark.startedAt || true,
          cleanedAt:mark.cleanedAt, cleanupState:mark.status, reason:cleaned ? "cleaned" : "partial" });
      } else if (sameWork(mark,row)) {
        byKey.set(key, { ...brief(row,kind), archivedAt:mark.archivedAt, restoredAt:mark.restoredAt, reason:"manual" });
      }
    }
  }
  for (const item of byKey.values()) {
    if (item.title) continue;
    item.title = watched.get("issue/" + item.repo + "#" + item.issue)?.title;
    if (!item.title && item.kind === "local" && !item.cleanupState) {
      const job = await readRecord(path.join(dir,"job-issue-" + item.issue + ".json"));
      if (job?.repo?.toLowerCase() === item.repo && job.envelope?.requestId && job.envelope.requestId === item.requestId) item.title = job.envelope.title;
    }
  }
  const items = [...byKey.values()].map(item => ({...item, running:item.active})).sort((a,b) =>
    (Date.parse(b.requestedAt) || 0) - (Date.parse(a.requestedAt) || 0) || a.kind.localeCompare(b.kind) || b.issue - a.issue);
  return { ok:true, items };
}

async function setVisibility(opts) {
  const {root, repo, issue, kind, mode} = opts;
  const markFile = archiveMarkerFile(root,repo,issue,kind), cleanupFile = cleanupMarkerFile(root,repo,issue,kind);
  const gate = await acquireFileLock(cleanupFile + ".writers", 800);
  if (!gate.acquired) throw fail("BUSY", "Kartta başka bir işlem sürüyor.");
  let lock;
  try {
    lock = kind === "local" ? await acquireIssueLock(dirFor(root),issue) : await acquireFileLock(recordFile(root,repo,issue,kind) + ".writers", 200);
    // An active Robo worker can keep its writer ticket while it waits for a reply.
    // Visibility is a separate, generation-bound file. It never changes that worker.
    if (!lock.acquired && kind === "local" && mode === "restore") throw fail("BUSY", "Yerel işlemin bitmesini bekleyip kartı geri getirin.");
    const row = await getRecord(opts);
    if (!row) throw fail("NO_WORK","Bu işin güncel kart kaydı bulunamadı.");
    if ((opts.expectedRequestId && row.requestId !== opts.expectedRequestId) || (opts.expectedHandoffId && row.handoffId !== opts.expectedHandoffId) ||
        (opts.expectedTurnId && row.turnId !== opts.expectedTurnId)) throw fail("STALE_WORK","Seçilen iş veya tur değişti. Kartı yeniden açın.");
    const clean = await readRecord(cleanupFile);
    if (clean && (clean.status !== "cleaned" || sameWork(clean,row))) throw fail("WORK_CLEANED","Temizleme durumunu Arşiv’den kontrol edin.");
    const now = new Date().toISOString();
    const meta = { ...brief(row,kind), archivedAt:mode === "archive" ? now : null, restoredAt:mode === "restore" ? now : null };
    await atomicRecord(markFile, meta);
    if (kind === "local" && mode === "restore" && (row.dismissedAt || row.archivedAt)) {
      await mergeSession(dirFor(root),issue,{repo,dismissedAt:null,archivedAt:null},{expectedRequestId:row.requestId,expectedHandoffId:row.handoffId});
    }
    return {ok:true,item:meta};
  } finally { try { if (lock?.acquired) await lock.release(); } finally { await gate.release(); } }
}

// Called while the cleanup owns the local records ticket. The index is shared
// with other repositories and must never be deleted or rebuilt from a stale snapshot.
export async function finishIndex({root,repo,issue,kind,record}) {
  if (kind !== "local") return;
  const file = path.join(dirFor(root),"active-sessions.json"), rows = await readRecord(file);
  if (!rows) return;
  const rest = rows.filter(row => {
    if (Number(row.issueNumber) !== issue || (row.repo && row.repo.toLowerCase() !== repo)) return true;
    if ((!row.repo && !row.requestId && !row.handoffId) || (row.requestId && row.requestId !== record?.requestId) ||
        (row.handoffId && row.handoffId !== record?.handoffId)) throw fail("STALE_WORK","Oturum dizinindeki kayıt değişti. Temizlik önizlemesini yenileyin.");
    return false;
  });
  if (rest.length !== rows.length) await atomicRecord(file, rest);
}

export async function workLifecycle(opts) {
  if (opts.mode === "list") return listWorkLifecycle(opts.root);
  const args = {...opts,repo:String(opts.repo || "").toLowerCase(),issue:Number(opts.issue)};
  archiveMarkerFile(args.root,args.repo,args.issue,args.kind);
  if (["archive","restore"].includes(args.mode)) return setVisibility(args);
  if (!["preview","clean","cancel-pending"].includes(args.mode)) throw fail("INVALID_MODE","Geçersiz kart işlemi.");
  const { cleanupWork } = await import("./work-cleanup.mjs");
  return cleanupWork({...args,finishIndex});
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const options = Object.fromEntries(["mode","repo","issue","kind","approval","expected-request-id","expected-handoff-id","expected-turn-id","request-id","handoff-id"].map(name => [name,{type:"string"}]));
    options["confirm-loss"] = {type:"boolean"};
    const {values:v} = parseArgs({options});
    const root = path.resolve(process.env.OPENCLAW_RADAR_WORKSPACE || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
    console.log(JSON.stringify(await workLifecycle({...v,root,expectedRequestId:v["expected-request-id"] || v["request-id"],
      expectedHandoffId:v["expected-handoff-id"] || v["handoff-id"],expectedTurnId:v["expected-turn-id"],confirmLoss:v["confirm-loss"]})));
  } catch (err) {
    console.log(JSON.stringify({ok:false,code:err.code || "WORK_LIFECYCLE_ERROR",message:err.message}));
    process.exitCode = 1;
  }
}

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import test from "node:test";
import { workLifecycle, finishIndex } from "../scripts/work-lifecycle.mjs";
import { assertWorkWritable, cleanupMarkerFile } from "../scripts/work-identity.mjs";
import { atomicRecord, readRecord, acquireFileLock } from "../scripts/state-files.mjs";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"radar-archive-"));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const repo = "owner/project", issue = 7;
  const dir = path.join(root,"state","handoffs"), file = path.join(dir,"session-issue-7.json");
  const row = { repo,issueNumber:issue,handoffId:"h1",requestId:"r1",turnId:"t1",phase:"running",startedAt:"2026-01-01T10:00:00Z" };
  await atomicRecord(file,row);
  const run = (mode,extra={}) => workLifecycle({root,mode,repo,issue,kind:"local",...extra});
  return {root,repo,issue,dir,file,row,run};
}

test("archiving follows an active work generation across turns without changing its session", async t => {
  const {run,file,row} = await fixture(t);
  await run("archive",{expectedHandoffId:row.handoffId,expectedTurnId:row.turnId});
  assert.deepEqual(await readRecord(file),row);
  assert.equal((await run("list")).items[0].running,true);
  await atomicRecord(file,{...row,phase:"verification_pending",turnId:"t2"});
  const item = (await run("list")).items[0];
  assert.equal(item.turnId,"t2");
  assert.equal(item.attention,true);
  await assert.rejects(run("restore",{expectedTurnId:"t1"}),{code:"STALE_WORK"});
  await run("restore",{expectedTurnId:"t2"});
  assert.ok((await run("list")).items[0].restoredAt);
  await atomicRecord(file,{...row,requestId:"new"});
  assert.deepEqual((await run("list")).items,[]);
});

test("restores legacy hidden jobs and overrides an observed merged PR without changing watch data", async t => {
  const {root,repo,dir,file,row,run} = await fixture(t);
  await atomicRecord(file,{...row,dismissedAt:"2026-01-03",prNumber:99});
  const watch = {repo, archived:[{kind:"pr",number:99,state:"MERGED",verifiedAt:"2026-01-02"}]};
  const watchFile = path.join(root,"state","watch-state.json");
  await atomicRecord(watchFile,watch);
  assert.equal((await run("list")).items[0].reason,"hidden");
  await run("restore");
  const active = await readRecord(path.join(dir,"active-sessions.json"));
  assert.equal(active[0].handoffId,row.handoffId);
  assert.equal(active[0].dismissedAt,null);
  assert.equal((await run("list")).items[0].archivedAt,null);
  assert.deepEqual(await readRecord(watchFile),watch);
});

test("consult and Robo archive independently on the same issue and live Robo ticket stays valid", async t => {
  const {root,row,run} = await fixture(t);
  for (const dir of ["robo-work","robo-consults"]) {
    await atomicRecord(path.join(root,"state",dir,"owner+project+7.json"),row);
  }
  const lock = await acquireFileLock(path.join(root,"state","robo-work","owner+project+7.json.writers"),10);
  try {
    await run("archive",{kind:"robo"});
    assert.deepEqual((await run("list")).items.map(r=>r.kind),["robo"]);
    await run("archive",{kind:"consult"});
    assert.deepEqual((await run("list")).items.map(r=>r.kind),["consult","robo"]);
  } finally { await lock.release(); }
});

test("a cleaned receipt fences replay yet allows a new issue generation", async t => {
  const {root,repo,issue,row,file,run} = await fixture(t);
  const marker = cleanupMarkerFile(root,repo,issue,"local");
  await atomicRecord(marker,{...row,kind:"local",status:"cleaning"});
  assert.equal((await run("list")).items[0].cleanupState,"cleaning");
  await assert.rejects(assertWorkWritable(root,repo,issue,"local"),{code:"CLEANUP_IN_PROGRESS"});
  await atomicRecord(marker,{...row,kind:"local",status:"cleaned",operationId:"first",retiredIds:["older"]});
  for(const operationId of ["older","first"]) await assert.rejects(assertWorkWritable(root,repo,issue,"local",{operationId}),{code:"WORK_CLEANED"});
  assert.equal((await run("list")).items[0].reason,"cleaned");
  await assertWorkWritable(root,repo,issue,"local",{requestId:"new"});
  await atomicRecord(file,{...row,requestId:"new",handoffId:"new-job"});
  assert.deepEqual((await run("list")).items,[]);
});

test("index pruning preserves another repository and rejects changed ownership", async t=>{
  const {repo,root,dir,issue,row} = await fixture(t);
  const file=path.join(dir,"active-sessions.json"), other={...row,repo:"someone/else"};
  await atomicRecord(file,[row,other]);
  const opts={root,repo,issue,kind:"local",record:row};
  await assert.rejects(finishIndex({...opts,record:{...row,requestId:"old"}}),{code:"STALE_WORK"});
  await finishIndex(opts);
  await finishIndex(opts);
  assert.deepEqual(await readRecord(file),[other]);
});

test("replaying a cleaned Robo start after several revisions cannot dispatch through the normal entry", async t => {
  const {root,repo,issue} = await fixture(t);
  const operationId=randomUUID();
  const requestId="radar-work-"+createHash("sha256").update(JSON.stringify([repo,issue,operationId])).digest("hex").slice(0,40);
  await atomicRecord(cleanupMarkerFile(root,repo,issue,"robo"),{status:"cleaned",requestId,retiredIds:["last-revision"]});
  const {roboWork}=await import("../scripts/robo-work.mjs");
  await assert.rejects(roboWork({mode:"start",repo,issue,operationId,target:"old"},{root}),{code:"WORK_CLEANED"});
});

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { atomicRecord, readRecord } from "../scripts/state-files.mjs";
import { assertWorkWritable, cleanupMarkerFile } from "../scripts/work-identity.mjs";
import { workLifecycle, finishIndex } from "../scripts/work-lifecycle.mjs";
import { cleanupWork } from "../scripts/work-cleanup.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(),"radar-job-clean-"));
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  const repo = "example/project", issue = 42, kind = "robo";
  const opts = {root,repo,issue,kind};
  const store = path.join(root,"bridge"), dbPath = path.join(store,"bridge-state.sqlite");
  const card = path.join(root,"state","robo-work","example+project+42.json");
  await fs.mkdir(store,{recursive:true});
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE handoff_sessions(handoff_id,request_id,repo_id,target_id,lifecycle_status,worktree_name);
    CREATE TABLE handoff_turns(handoff_id,turn_id,turn_number,dispatch_state,kind);
    CREATE TABLE publication_ledger(handoff_id,pr_state,pr_url);
    INSERT INTO handoff_sessions VALUES ('older','request-a','example/project','selected','settled',NULL);
    INSERT INTO handoff_turns VALUES ('older','turn-a',1,'settled','initial');`);
  db.close();
  const config = path.join(store,"target.json");
  await atomicRecord(config,{dataDir:store});
  await atomicRecord(path.join(root,"state","config.json"),{handoff:{bridgeConfigPath:config}});
  const record = {repo,issueNumber:issue,targetId:"selected",requestId:"request-a",handoffId:"older",turnId:"turn-a",
    operation:{id:"op-a",mode:"start"},phase:"review",dispatchState:"settled",storeKey:sha(path.resolve(store)),
    title:"Clean fixture",candidate:{sha:"a".repeat(40),diff:"test-only unpublished patch"},checks:[]};
  await atomicRecord(card,record);
  const run = (mode,args={})=>workLifecycle({...opts,mode,...args});
  const marker = cleanupMarkerFile(root,repo,issue,kind);
  return {root,opts,record,card,dbPath,run,marker};
}

test("live bridge and HUD snapshots must agree and publication or worker activity blocks removal",async t => {
  const f = await fixture(t);
  const {preview} = await f.run("preview");
  assert.deepEqual(preview.blockers,[]);
  const db = new DatabaseSync(f.dbPath);
  db.exec("UPDATE handoff_sessions SET lifecycle_status='running'; UPDATE handoff_turns SET dispatch_state='dispatched'");
  db.close();
  await assert.rejects(f.run("clean",{approval:preview.approval,confirmLoss:true}),{code:"CLEANUP_BLOCKED"});
  assert.ok((await f.run("preview")).preview.blockers.length);
  assert.deepEqual(await readRecord(f.card),f.record);
  assert.equal(await readRecord(f.marker),null);
  const idle = new DatabaseSync(f.dbPath);
  idle.exec("UPDATE handoff_sessions SET lifecycle_status='settled'; UPDATE handoff_turns SET dispatch_state='settled'");
  idle.close();
  await atomicRecord(f.card,{...f.record,operatorPublication:{phase:"manual"}});
  assert.ok((await f.run("preview")).preview.blockers.some(s=>s.includes("yayın")));
});

test("approval pins the record, destructive loss needs its own confirmation, and an old operation stays retired across jobs",async t => {
  const f = await fixture(t);
  let {preview} = await f.run("preview");
  assert.ok(preview.entries.some(e=>e.path === f.card));
  assert.ok(preview.losses.length);
  await assert.rejects(f.run("clean",{approval:preview.approval}),{code:"CONFIRM_LOSS"});
  await atomicRecord(f.card,{...f.record,title:"Changed after preview"});
  await assert.rejects(f.run("clean",{approval:preview.approval,confirmLoss:true}),{code:"PREVIEW_CHANGED"});
  ({preview} = await f.run("preview"));
  const done = await f.run("clean",{approval:preview.approval,confirmLoss:true});
  assert.equal(done.receipt.status,"cleaned");
  assert.equal(done.receipt.count,1);
  assert.deepEqual((await f.run("clean",{approval:preview.approval,confirmLoss:true})).receipt,done.receipt);
  assert.equal(await readRecord(f.card),null);
  assert.equal(JSON.stringify(done.receipt).includes("aaa".repeat(10)),false);
  const newDb = new DatabaseSync(f.dbPath);
  newDb.exec("UPDATE handoff_sessions SET handoff_id='next',request_id='request-b'; UPDATE handoff_turns SET handoff_id='next',turn_id='turn-b'");
  newDb.close();
  await atomicRecord(f.card,{...f.record,requestId:"request-b",handoffId:"next",turnId:"turn-b",operation:{id:"op-b"}});
  const newer = (await f.run("preview")).preview;
  await f.run("clean",{approval:newer.approval,confirmLoss:true});
  for (const op of ["op-a","op-b"]) await assert.rejects(assertWorkWritable(f.root,f.opts.repo,42,"robo",{operationId:op}),{code:"WORK_CLEANED"});
  await assertWorkWritable(f.root,f.opts.repo,42,"robo",{operationId:"op-new"});
});

test("cancel applies only to an exact prepared intent missing from the durable bridge",async t => {
  const f=await fixture(t);
  await atomicRecord(f.card,{...f.record,requestId:"new-unsent",handoffId:null,turnId:null,phase:"uncertain",dispatchState:"prepared"});
  let {preview}=await f.run("preview");
  assert.equal(preview.canCancelPending,true);
  await assert.rejects(f.run("cancel-pending",{approval:preview.approval}),{code:"PREVIEW_CHANGED"});
  const db=new DatabaseSync(f.dbPath);
  db.exec("INSERT INTO handoff_sessions VALUES('arrived','new-unsent','example/project','selected','running',NULL)");
  db.close();
  await assert.rejects(f.run("cancel-pending",{approval:preview.cancelApproval}),{code:"PREVIEW_CHANGED"});
  const pending=await readRecord(f.card);
  assert.equal(pending.phase,"uncertain");
  await atomicRecord(f.card,{...pending,requestId:"unsubmitted"});
  ({preview}=await f.run("preview"));
  await f.run("cancel-pending",{approval:preview.cancelApproval});
  assert.equal((await readRecord(f.card)).dispatchState,"aborted");
  assert.deepEqual((await f.run("preview")).preview.blockers,[]);
});

test("partial cleanup resumes after an interruption, rechecks changed content and keeps unrelated job data",async t => {
  const f=await fixture(t);
  const a=path.join(f.root,"job-data-a"),b=path.join(f.root,"job-data-b"),other=path.join(f.root,"another-job");
  for (const file of [a,b,other]) await fs.writeFile(file,"data");
  let fail=true;
  const io={
    async inventory() {
      const entries=[];
      for(const file of [a,b,f.card]) {
        const data=await fs.readFile(file).catch(e=>{if(e.code!=="ENOENT")throw e;return null;});
        if(data)entries.push({type:"file",path:file,bytes:data.length,fingerprint:sha(data),primary:file===f.card});
      }
      return {entries,losses:["Local fixture data"],residuals:[],blockers:[]};
    },
    async remove(c,e) {
      if(e.path===b && fail) throw Error("EBUSY");
      await fs.unlink(e.path);
      return {removed:true};
    }
  };
  const run=(mode,args={})=>cleanupWork({...f.opts,mode,...args},io);
  const first=(await run("preview")).preview;
  await assert.rejects(run("clean",{approval:first.approval,confirmLoss:true}),{code:"CLEANUP_PARTIAL"});
  assert.equal((await readRecord(f.marker)).status,"cleaning");
  assert.equal((await readRecord(f.marker)).count,1);
  await assert.rejects(assertWorkWritable(f.root,f.opts.repo,42,"robo",{operationId:"new"}),{code:"CLEANUP_IN_PROGRESS"});
  const resumed=(await run("preview")).preview;
  assert.equal(resumed.resuming,true);
  await fs.writeFile(b,"changed");
  fail=false;
  await assert.rejects(run("clean",{approval:resumed.approval,confirmLoss:true}),{code:"PREVIEW_CHANGED"});
  const fresh=(await run("preview")).preview;
  const receipt=(await run("clean",{approval:fresh.approval,confirmLoss:true})).receipt;
  assert.equal(receipt.count,3);
  assert.equal(await fs.readFile(other,"utf8"),"data");
});

test("local index reconciliation survives interruption after the last file, preserving other rows",async t => {
  const f=await fixture(t);
  const opts={...f.opts,kind:"local"},dir=path.join(f.root,"state","handoffs");
  const localFile=path.join(dir,"session-issue-42.json"),indexFile=path.join(dir,"active-sessions.json");
  const row={repo:opts.repo,issueNumber:42,requestId:f.record.requestId,handoffId:"older",turnId:"turn-a",
    phase:"settled",targetId:"selected",dispatchState:"settled",lifecycleStatus:"settled",requestedAt:"2022-01-09T08:00:00Z"};
  const other={repo:opts.repo,issueNumber:43,requestId:"another"};
  await atomicRecord(localFile,row);
  await atomicRecord(indexFile,[row,other]);
  await atomicRecord(path.join(dir,"job-issue-42.json"),{repo:opts.repo,issueNumber:42,targetId:"selected",
    envelope:{requestId:row.requestId},bridgeConfig:{dataDir:path.dirname(f.dbPath)}});
  const get=(mode,args={},io)=>cleanupWork({...opts,mode,...args},io);
  const preview=(await get("preview")).preview;
  assert.deepEqual(preview.blockers,[]);
  await assert.rejects(get("clean",{approval:preview.approval,confirmLoss:true},{finishIndex(){throw Error("index locked");}}),{code:"CLEANUP_PARTIAL"});
  assert.equal(await readRecord(localFile),null);
  assert.equal((await readRecord(indexFile)).length,2);
  const resume=(await get("preview")).preview;
  assert.equal(resume.resuming,true);
  const done=await get("clean",{approval:resume.approval},{finishIndex});
  assert.equal(done.receipt.status,"cleaned");
  assert.deepEqual(await readRecord(indexFile),[other]);
  assert.equal((await readRecord(f.card)).handoffId,"older");
});

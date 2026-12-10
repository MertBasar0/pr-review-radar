import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { coordinatorAction } from "../scripts/coordinator-actions.mjs";
import { atomicRecord,readRecord } from "../scripts/state-files.mjs";
import { checkedFollowup,saveFollowup } from "../scripts/local-followups.mjs";

test("a busy local PR saves feedback without dispatch; an edited thread or moved head prevents sending", async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"radar-local-followup-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir=path.join(root,"state","handoffs"),head="a".repeat(40);
  const session={repo:"test/repo",issueNumber:2,prNumber:7,handoffId:"h",requestId:"r",turnId:"old",phase:"verification_pending"};
  const pr={repo:session.repo,number:7,state:"OPEN",headRefOid:head,reviewThreads:[
    {id:"thread1",url:"https://github.com/test/repo/pull/7#discussion_r1",revision:"v1",body:"change this"}
  ]};
  const selection={kind:"thread",sourceId:pr.reviewThreads[0].id,url:pr.reviewThreads[0].url,revision:"v1",
    headSha:head,prNumber:7,text:"Fix the selected comment locally and report the tests."};
  await atomicRecord(path.join(dir,"session-issue-2.json"),session);
  const selectFile=path.join(root,"selection.json");
  await atomicRecord(selectFile,selection);
  const result=await coordinatorAction({issue:"2",repo:session.repo,mode:"save-followup","body-file":selectFile},{root,gh:()=>assert.fail("network on save")});
  assert.equal(result.status,"draft");
  const {task,file}=await checkedFollowup(root,{...session,turnId:"subsequent"},result.id,async()=>pr);
  assert.equal(task.sourceId,"thread1");
  await assert.rejects(checkedFollowup(root,session,task.id,async()=>({...pr,headRefOid:"b".repeat(40)})),/commit değişti/);
  await assert.rejects(checkedFollowup(root,session,task.id,async()=>({...pr,reviewThreads:[{...pr.reviewThreads[0],revision:"v2",body:"new review body"}]})),/yorum değişti[\s\S]*new review body/);
  await assert.rejects(checkedFollowup(root,session,task.id,async()=>({...pr,reviewThreads:[{...pr.reviewThreads[0],resolved:true}]})),/yorum değişti/);
  await atomicRecord(file,{...task,state:"claimed"});
  const again=await saveFollowup(root,session,selection);
  assert.equal(again.state,"claimed");
  await assert.rejects(checkedFollowup(root,session,task.id,async()=>pr),/gönderim kaydı/);
  const discard=id=>coordinatorAction({issue:"2",repo:session.repo,mode:"discard-followup",id},{root});
  await assert.rejects(discard(task.id),/gönderim kaydı/);
  const obsolete=await saveFollowup(root,session,{...selection,text:"obsolete task"});
  assert.equal((await discard(obsolete.id)).status,"discarded");
  await assert.rejects(checkedFollowup(root,session,obsolete.id,async()=>pr),{code:"ENOENT"});
});

test("same local session launches exactly one follow-up at a verified open PR head",async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"radar-local-send-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const dir=path.join(root,"state","handoffs"),head="b".repeat(40);
  const s={repo:"org/base",issueNumber:1,prNumber:4,requestId:"r",handoffId:"h",turnId:"t",phase:"published",targetId:"test"};
  await atomicRecord(path.join(dir,"session-issue-1.json"),s);
  await atomicRecord(path.join(dir,"job-issue-1.json"),{repo:s.repo,issueNumber:1,envelope:{requestId:"r"}});
  await atomicRecord(path.join(root,"state","config.json"),{});
  await fs.mkdir(path.join(root,"scripts"),{recursive:true});
  const snapshot={repo:s.repo,number:4,state:"OPEN",ciState:"failed",failingCheckUrls:["run"],headRefOid:head};
  await fs.writeFile(path.join(root,"scripts","watch-and-vet-engine.mjs"),
    "export async function fetchTrackedPrSnapshot(){return "+JSON.stringify({snapshot})+"}");
  const draft=await saveFollowup(root,s,{kind:"ci",headSha:head,url:"run",text:"Fix CI at this head locally."});
  const fakePrompt=path.join(root,"temp-fixture");
  await fs.writeFile(fakePrompt,"ignored");
  const launch=()=>spawnSync(process.execPath,["--import",new URL("./fixtures/continue-cli-preload.mjs",import.meta.url).href,
    fileURLToPath(new URL("../scripts/handoff-launcher.mjs",import.meta.url)),"--mode","continue","--repo",s.repo,"--issue","1",
    "--expected-handoff-id","h","--expected-request-id","r","--expected-turn-id","t","--followup-id",draft.id],
    {env:{...process.env,OPENCLAW_RADAR_WORKSPACE:root,TEST_DIALOG_PROMPT:fakePrompt,SPAWN_FAIL:"0"},encoding:"utf8",timeout:15000});
  const first=launch();
  assert.equal(JSON.parse(first.stdout).ok,true,first.stderr);
  assert.match((await readRecord(path.join(root,"captured.json"))).body,/Fix CI at this head locally/);
  await atomicRecord(path.join(dir,"session-issue-1.json"),s);
  const again=launch();
  assert.equal(JSON.parse(again.stdout).code,"FOLLOWUP_CHANGED",again.stderr);
});

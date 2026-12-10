import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { inventoryWorkArtifacts, registerLocalArtifacts, removeWorkArtifact } from "../scripts/work-artifacts.mjs";

const exec=promisify(execFile);
async function write(file,data) {
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,typeof data==="string"?data:JSON.stringify(data));
}
async function fixture(t,kind="local") {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"radar-artifacts-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const repo="owner/test",issue=71;
  const record={repo,issueNumber:issue,handoffId:"h1",requestId:"r1",turnId:"t1",phase:"settled"};
  const dir=path.join(root,"state","handoffs");
  const main=kind==="local"?path.join(dir,"session-issue-71.json"):
    path.join(root,"state",kind==="robo"?"robo-work":"robo-consults","owner+test+71.json");
  await write(main,record);
  return {ctx:{root,repo,kind,issue,record},main,dir};
}
test("preview and delete only the job's private candidate; detect edits and alternate borrowers",async t=>{
  const {ctx,main}=await fixture(t,"robo");
  const id=createHash("sha256").update(JSON.stringify([ctx.repo,ctx.issue,"h1"])).digest("hex");
  const stores=path.join(ctx.root,"state","robo-work-artifacts"), privateDir=path.join(stores,id);
  const data=path.join(privateDir,"candidate.git","objects","payload");
  await write(data,"first");
  const other=path.join(stores,"a".repeat(64),"candidate.git","objects","info","alternates");
  await write(other,path.join(privateDir,"candidate.git","objects")+"\n");
  const held=await inventoryWorkArtifacts(ctx);
  assert.equal(held.entries.length,1);
  assert.match(held.residuals.join(" "),/ödünç/);
  await fs.rm(other);
  let preview=await inventoryWorkArtifacts(ctx);
  assert.equal(preview.entries.at(-1).path,main);
  assert.ok(preview.losses.length);
  const entry=preview.entries.find(e=>e.path===privateDir);
  assert.equal(entry.bytes,5);
  await write(data,"alter");
  await assert.rejects(removeWorkArtifact(ctx,entry),/değişti/);
  preview=await inventoryWorkArtifacts(ctx);
  await removeWorkArtifact(ctx,preview.entries[0]);
  assert.equal((await fs.stat(main)).isFile(),true);
  assert.equal(await fs.stat(privateDir).catch(()=>null),null);
  await assert.rejects(removeWorkArtifact(ctx,{...entry,path:path.dirname(privateDir)}),/sahipliği/);
});
test("old turns and paired transcripts are scoped to repo, kind and identity",async t=>{
  const {ctx,dir,main}=await fixture(t), gone=[];
  const job=path.join(dir,"job-issue-71.json"), envelope={requestId:"r1",workspaceId:ctx.repo};
  await write(job,{...ctx.record,envelope});
  await write(path.join(dir,"issue-71-envelope.json"),envelope);
  for(const [r,h] of [["owner/test","h0"],["other/test","h1"]]) {
    const file=path.join(dir,"turns",...r.split("/"),"71",h,"turn1.json");
    await write(file,{repo:r,issueNumber:71,handoffId:h,requestId:h+"request"});
  }
  const scope=[ctx.repo,71,"earlier","h0","t0","a".repeat(40)], markdown="old work";
  const digest=createHash("sha256").update(JSON.stringify([scope,markdown])).digest("hex");
  const stem=path.join(dir,"transcripts",digest);
  await write(stem+".json",{scope,markdown});await write(stem+".html","html");
  await write(path.join(dir,"worker-issue-71.log"),"own log");
  await write(path.join(dir,"worker-issue-710.log"),"other");
  const plan=await inventoryWorkArtifacts(ctx);
  assert.deepEqual(plan.blockers,[]);
  assert.equal(plan.entries.at(-1).path,main);
  for(const e of plan.entries) {await removeWorkArtifact(ctx,e); gone.push(e.path);}
  assert.ok(gone.includes(stem+".html") && gone.includes(stem+".json"));
  assert.equal(await fs.readFile(path.join(dir,"worker-issue-710.log"),"utf8"),"other");
  assert.ok(await fs.stat(path.join(dir,"turns","other","test","71","h1","turn1.json")));
});
test("registered past instructions are removed; unrelated old instructions remain",async t=>{
  const {ctx,dir}=await fixture(t);
  const id="bfe88929-802c-463e-b6f7-d4e8e4b37b00";
  await registerLocalArtifacts(ctx.root,{...ctx.record,instructionId:id});
  const text=path.join(dir,"instructions","issue-71-"+id+".txt");
  const other=path.join(dir,"instructions","issue-71-00000000-0000-0000-0000-000000000000.txt");
  await write(text,"first instruction");await write(other,"no receipt");
  const plan=await inventoryWorkArtifacts(ctx);
  assert.ok(plan.entries.some(e=>e.path===text));
  assert.ok(plan.residuals.some(s=>s.includes(other)));
  for(const e of plan.entries) await removeWorkArtifact(ctx,e);
  assert.equal(await fs.readFile(other,"utf8"),"no receipt");
  assert.equal(await fs.stat(text).catch(()=>null),null);
});
test("a dirty detached worktree loses only its own registration and files",async t=>{
  const {ctx,main}=await fixture(t), repo=path.join(ctx.root,"upstream");
  const git=(dir,...args)=>exec("git",["-C",dir,...args],{windowsHide:true});
  await fs.mkdir(repo);await git(repo,"init","-q");
  await write(path.join(repo,"tracked"),"first");await git(repo,"add","tracked");
  await git(repo,"-c","user.name=Test","-c","user.email=test@example.com","commit","-qm","base");
  const wt=path.join(ctx.root,"state","worktrees","issue-71");
  await fs.mkdir(path.dirname(wt),{recursive:true});await git(repo,"worktree","add","--detach",wt,"HEAD");
  await write(path.join(wt,"tracked"),"modified");
  await write(path.join(wt,"untracked"),"local");
  await write(path.join(ctx.root,"state","config.json"),{handoff:{localRepoPath:repo}});
  ctx.record.worktreePath=wt;
  await write(main,ctx.record);
  const preview=await inventoryWorkArtifacts(ctx);
  assert.match(preview.losses.join(" "),/untracked/);
  const entry=preview.entries.find(e=>e.type==="worktree");assert.ok(entry,JSON.stringify(preview));
  await write(path.join(wt,"tracked"),"MODIFIED");
  await assert.rejects(removeWorkArtifact(ctx,entry),/değişti/);
  const next=await inventoryWorkArtifacts(ctx);
  await removeWorkArtifact(ctx,next.entries.find(e=>e.type==="worktree"));
  assert.equal(await fs.readFile(path.join(repo,"tracked"),"utf8"),"first");
  assert.equal(await fs.stat(wt).catch(()=>null),null);
  assert.doesNotMatch((await git(repo,"worktree","list","--porcelain")).stdout,/issue-71/);
});
test("a redirect at the candidate directory cannot erase its target",async t=>{
  const {ctx}=await fixture(t,"robo");
  const id=createHash("sha256").update(JSON.stringify([ctx.repo,ctx.issue,"h1"])).digest("hex");
  const external=path.join(ctx.root,"different-job"), candidate=path.join(ctx.root,"state","robo-work-artifacts",id);
  await write(path.join(external,"keep"),"keep");await fs.mkdir(path.dirname(candidate),{recursive:true});
  await fs.symlink(external,candidate,process.platform==="win32"?"junction":"dir");
  const plan=await inventoryWorkArtifacts(ctx);
  assert.ok(!plan.entries.some(e=>e.path===candidate));
  assert.ok(plan.residuals.some(message=>message.includes(candidate)));
  assert.equal(await fs.readFile(path.join(external,"keep"),"utf8"),"keep");
});

import {createHash} from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {promisify} from "node:util";
import {roboWorkFile} from "../scripts/handoff-store.mjs";
import {atomicRecord,readRecord} from "../scripts/state-files.mjs";
import {archiveMarkerFile} from "../scripts/work-identity.mjs";
import {localVerification,prepareVerificationSource} from "../scripts/robo-local-verification.mjs";

const candidate="c".repeat(40),base="a".repeat(40);
async function temp(t) {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"radar-local-verification-"));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  return dir;
}
async function fixture(t) {
  const root=await temp(t), repo="org/repo", issue=12, url="https://github.com/org/repo/pull/12";
  const b={number:issue,url,base:"main",fork:"member/repo",branch:"topic",author:"member",authorId:8,repo};
  const work={repo,issueNumber:issue,originKind:"pull_request",canRevise:true,phase:"blocked",dispatchState:"settled",
    handoffId:"root",turnId:"root-turn",targetId:"robo",chatKey:"chat",storeKey:"store",baseBranch:"main",
    prBinding:b,prStatus:{...b,state:"open",headSha:base},
    followups:[{repo,issueNumber:issue,handoffId:"follow",turnId:"last",guidanceTurnId:"last",operation:{id:"op"},requestId:"req",
      artifactOwnerHandoffId:"root",storeKey:"store",chatKey:"chat",targetId:"robo",phase:"blocked",dispatchState:"settled",
      prNumber:issue,baseSha:base,branch:b.branch,updatePullRequest:{url,expectedHeadSha:base},reportedCandidateSha:candidate}]};
  const file=roboWorkFile(root,repo,issue);
  await atomicRecord(file,work);
  await atomicRecord(path.join(root,"state","config.json"),{handoff:{localRepoPath:root}});
  const opts={repo,issue,expectedHandoffId:"root",expectedTurnId:"root-turn",followupHandoffId:"follow",followupTurnId:"last",expectedSha:candidate,target:"local"};
  const agent={id:"local",label:"Test agent",runtime:"win32",transport:"acp",ready:true,supportsWorktree:true,targetConfig:{targetId:"local-acp"}};
  const deps={root,discover:async()=>({ok:true,agents:[agent,{...agent,id:"browser",transport:"browser"}]}),
    receipt:async()=>({sha:candidate,tree:null,parents:[]}),checkPr:async()=>({status:work.prStatus}),
    run:async()=>{throw new Error("unexpected dispatch");},peek:()=>null};
  return {opts,deps,work,file};
}
test("preview reads source and supported local targets without dispatch or state mutation",async t=>{
  const {opts,deps,work,file}=await fixture(t);
  const result=await localVerification({...opts,mode:"preview"},deps);
  assert.deepEqual(result.targets,[{id:"local",label:"Test agent"}]);
  assert.equal(result.artifactPath,null);
  assert.match(result.task,/Oxlint/);
  const key=createHash("sha256").update(JSON.stringify([work.repo,work.issueNumber,work.handoffId])).digest("hex");
  const dir=path.join(deps.root,"state","robo-work-artifacts",key,"local-verification",candidate);
  await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(dir,"candidate.bundle"),"preview fixture");
  const bound=await localVerification({...opts,mode:"preview"},deps);
  assert.equal(bound.artifactPath,path.join(dir,"candidate.bundle"));
  assert.match(bound.task,/Isolated Git Worktree.*git rev-parse HEAD/s);
  assert.ok(!bound.task.includes(bound.artifactPath));
  assert.deepEqual(await readRecord(file),work);
  await assert.rejects(localVerification({...opts,mode:"start",target:"browser"},deps),{code:"TARGET_CHANGED"});
});
test("wrong bound turn, receipt, changed PR head or archived work cannot dispatch",async t=>{
  const {opts,deps,file,work}=await fixture(t);
  const start={...opts,mode:"start"};
  await assert.rejects(localVerification({...start,followupTurnId:"wrong"},deps),{code:"STALE_TURN"});
  await assert.rejects(localVerification(start,{...deps,receipt:()=>null}),{code:"MISSING_RECEIPT"});
  await assert.rejects(localVerification(start,{...deps,checkPr:()=>({status:{...work.prStatus,headSha:"e".repeat(40)}})}),{code:"STALE_TURN"});
  await atomicRecord(archiveMarkerFile(deps.root,opts.repo,opts.issue,"robo"),{handoffId:work.handoffId,archivedAt:"yesterday"});
  await assert.rejects(localVerification(start,deps),{code:"ARCHIVED"});
  assert.deepEqual(await readRecord(file),work);
});
test("racing clicks dispatch once, pin job identity and reconcile a finished turn after archive",async t=>{
  const {opts,deps,file}=await fixture(t);
  const start={...opts,mode:"start"};
  const entered=Promise.withResolvers(), release=Promise.withResolvers();
  let count=0;
  deps.run=async({verification})=>{
    assert.equal(verification.candidateSha,candidate);
    count++;entered.resolve();await release.promise;
    return {phase:"uncertain",handoffId:"local-hoff",turnId:"local-turn",message:"Waiting"};
  };
  const first=localVerification(start,deps);
  await entered.promise;
  const second=await localVerification(start,deps);
  assert.match(second.verification.requestId,/^radar-verify-[0-9a-f]{40}$/);
  assert.equal(second.verification.phase,"starting");
  assert.equal((await readRecord(file)).followups[0].localVerification.sourceTurnId,"last");
  await atomicRecord(archiveMarkerFile(deps.root,opts.repo,opts.issue,"robo"),{handoffId:"root",archivedAt:"today"});
  release.resolve();
  assert.equal((await first).verification.phase,"uncertain");
  deps.peek=async()=>({phase:"reported",summary:"Agent report",handoffId:"local-hoff",turnId:"local-turn"});
  const status=await localVerification({...opts,mode:"status"},deps);
  assert.equal(status.verification.requestId,second.verification.requestId);
  assert.equal(status.verification.phase,"reported");
  assert.equal(count,1);
  assert.equal((await readRecord(file)).followups[0].candidate,undefined);
});
test("retry is explicit and limited to a proven pre-dispatch failure",async t=>{
  const {opts,deps}=await fixture(t);
  let attempts=0;
  deps.run=async()=>++attempts===1 ? {phase:"blocked",dispatchAttempted:false} : {phase:"reported"};
  const start={...opts,mode:"start"};
  const initial=await localVerification(start,deps);
  await localVerification(start,deps);
  await assert.rejects(localVerification({...start,retryCheckedAt:"stale"},deps),{code:"STALE_TURN"});
  assert.equal(attempts,1);
  assert.equal((await localVerification({...start,retryCheckedAt:initial.verification.checkedAt},deps)).verification.phase,"reported");
  assert.equal(attempts,2);
});
test("imports a real compact merge bundle at the exact tree and parents; rejects mismatched receipts",async t=>{
  const root=await temp(t), repo=path.join(root,"fixture");
  await fs.mkdir(repo);
  const run=async(dir,...args)=>(await promisify(execFile)("git",["-C",dir,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid",
    "-c","core.longpaths=true","-c","commit.gpgsign=false","-c","core.hooksPath=/dev/null",...args],{windowsHide:true})).stdout.trim();
  await run(repo,"init","-b","main","--template=");
  const commit=async(name)=>{
    await fs.writeFile(path.join(repo,name),name);
    await run(repo,"add","--",name);await run(repo,"commit","-m",name);
    return run(repo,"rev-parse","HEAD");
  };
  const head=await commit("base");
  await run(repo,"checkout","-b","candidate");
  const first=await commit("topic");
  await run(repo,"checkout","main");
  const upstream=await commit("upstream");
  await run(repo,"checkout","candidate");
  await run(repo,"merge","--no-ff","main","-m","reconcile");
  const merged=await run(repo,"rev-parse","HEAD"),tree=await run(repo,"rev-parse","HEAD^{tree}");
  const directory=path.join(root,"owner",merged);
  await fs.mkdir(directory,{recursive:true});
  const artifactPath=path.join(directory,"candidate.bundle");
  await run(repo,"bundle","create",artifactPath,"refs/heads/candidate","^"+head,"^"+upstream);
  const fetches=[];
  const fixtureFetch=async(mirror,url,sha)=>{
    fetches.push([url,sha]);
    const ref="refs/heads/fixture-"+sha, pack=path.join(root,sha+".bundle");
    await run(repo,"update-ref",ref,sha);
    await run(repo,"bundle","create",pack,ref);
    await run(mirror,"bundle","unbundle",pack);
    await run(mirror,"update-ref","refs/radar/prerequisite/"+sha,sha);
  };
  const job={directory,artifactPath,publicForkUrl:"https://github.com/member/repo.git",evidence:{sha:merged,tree,parents:[first,upstream]},
    envelope:{gitContext:{pinnedBaseCommitSha:head,remoteUrlOrPath:"https://github.com/org/repo.git"}}};
  const ctx=await prepareVerificationSource(job,fixtureFetch);
  assert.equal(ctx.pinnedBaseCommitSha,head);
  assert.equal(ctx.pinnedSourceCommitSha,merged);
  assert.equal(await run(ctx.localRepoPath,"rev-parse","refs/heads/radar-verified-candidate^{tree}"),tree);
  assert.deepEqual(fetches,[[job.publicForkUrl,head],[job.envelope.gitContext.remoteUrlOrPath,upstream]]);
  await assert.rejects(prepareVerificationSource({...job,evidence:{...job.evidence,parents:[upstream,first]}},fixtureFetch),{code:"INVALID_BUNDLE"});
});

test("a confirmed terminal turn gets a fresh bridge request only after a new confirmation",async t=>{
  const {opts,deps,file}=await fixture(t);
  const start={...opts,mode:"start"};
  const ended={phase:"failed",handoffId:"old-hoff",turnId:"old-turn"};
  let calls=0;
  deps.run=async()=>{calls++;return ended;};
  const {verification:old}=await localVerification(start,deps);
  const retry={...start,retryCheckedAt:old.checkedAt};
  await assert.rejects(localVerification(retry,deps),{code:"STALE_TURN"});
  deps.peek=()=>({...ended,phase:"running"});
  await assert.rejects(localVerification(retry,deps),{code:"STALE_TURN"});
  deps.peek=()=>ended;
  await localVerification({...retry,mode:"preview"},deps);
  assert.equal(calls,1);
  const entered=Promise.withResolvers(),done=Promise.withResolvers();
  deps.run=async()=>{calls++;entered.resolve();await done.promise;return {phase:"reported",turnId:"new-turn"};};
  const next=localVerification(retry,deps);
  await entered.promise;
  try {await assert.rejects(localVerification(retry,deps),{code:"STALE_TURN"});} finally {done.resolve();}
  const {verification:v}=await next;
  assert.equal(calls,2);
  assert.notEqual(v.requestId,old.requestId);
  assert.equal(v.turnId,"new-turn");
  assert.deepEqual((await readRecord(file)).followups[0].localVerificationHistory,[old]);
});

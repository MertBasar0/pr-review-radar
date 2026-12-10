import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {createHash,randomUUID} from "node:crypto";
import {roboWork} from "../scripts/robo-work.mjs";
import {roboWorkFile} from "../scripts/handoff-store.mjs";
import {atomicRecord,acquireFileLock} from "../scripts/state-files.mjs";

const head="a".repeat(40), sha="b".repeat(40), tree="c".repeat(40);
const repo="sample/repo", issue=129, url="https://github.com/sample/repo/pull/431";
const chat="https://team.example/chat/roboclaw/active";
const task="İnceleme bulgusunu düzelt ve test et.";
const raw=["Sonuç: tamamlandı.","```diff","diff --git a/one b/one","--- a/one","+++ b/one","@@ -1 +1 @@","-a","+b","```","```robo-tree",tree,"```"].join("\n");

async function fixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"radar-followup-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const target={targetId:"robo",transport:"browser",agentId:"roboclaw",sessionUrl:chat};
  const file=roboWorkFile(root,repo,issue);
  const source={repo,issueNumber:issue,issueUrl:"https://github.com/"+repo+"/issues/"+issue,title:"Sonuç",baseBranch:"main",
    requestId:"original",handoffId:"old",turnId:"t0",targetId:"robo",storeKey:"db",
    chatKey:createHash("sha256").update(chat).digest("hex"),phase:"published",candidate:{sha:head},
    publication:{pushed:true,sha:head,branch:"current",fork:repo,prNumber:431,prUrl:url},
    prStatus:{number:431,url,author:"roboclaw-bot",authorId:309084314,branch:"current",headSha:head,fork:repo,state:"open"}};
  await atomicRecord(file,source);
  const known=new Map(), turns=new Map(), requests=[];
  const state={githubHead:head,parent:head,githubTree:tree,active:[],messages:0,writes:0,observations:0};
  function record(envelope,kind,turn,observed) {
    const session={requestId:envelope.requestId,handoffId:turn.handoffId,repoId:repo,targetId:"robo",remoteSessionUrl:chat,
      mode:envelope.mode,publisherOwner:envelope.publisherOwner,pinnedBaseCommitSha:head,expectedTreeSha:envelope.gitContext.expectedTreeSha,
      remoteUrlOrPath:envelope.gitContext.remoteUrlOrPath,envelope};
    known.set(envelope.requestId,{session,turn:{...turn,kind,idempotencyKey:"key"+turn.turnId}});
    const result={...turn,targetId:"robo",observed};
    turns.set(turn.handoffId,result);
    return result;
  }
  const service={
    close(){},
    startHandoff({targetId,envelope}) {
      assert.equal(targetId,"robo"); requests.push(envelope); state.messages++;
      assert.equal(envelope.gitContext.pinnedBaseCommitSha,head);
      if (envelope.mode==="investigate") {
        return record(envelope,"initial",{handoffId:"scope",turnId:"s1",turnNumber:1,dispatchState:"settled",
          rawReplyText:"Beşinci dosya test kapsamına ait.",reported:{disposition:"completed",summaryDelta:"Salt okunur inceleme.",
            candidateCommitSha:sha}},{});
      }
      if (envelope.mode==="implement") {
        assert.equal(envelope.publisherOwner,"local"); assert.equal(envelope.requestedCapabilities.allowBranchPush,false);
        const result=record(envelope,"initial",{handoffId:"fix",turnId:"f1",turnNumber:1,
          dispatchState:"settled",rawReplyText:raw,reported:{disposition:"completed",candidateCommitSha:sha,summaryDelta:"Düzeltildi.",
            claimedChecks:[{command:"npm test",exitCode:0,environment:"linux"}]}},{});
        if (state.lose) {
          const row=known.get(envelope.requestId); row.turn.dispatchState="uncertain";
          result.dispatchState="uncertain"; throw Error("bridge disconnected");
        }
        return result;
      }
      assert.deepEqual(envelope.gitContext.updatePullRequest,{url,expectedHeadSha:head});
      assert.equal(envelope.gitContext.expectedTreeSha,tree); assert.equal(envelope.publisherOwner,"remote_gated");
      const result=record(envelope,"initial",{handoffId:"gate",turnId:"g1",turnNumber:1,dispatchState:"settled",
        reported:{disposition:"ready_for_publish_gate",candidateCommitSha:sha}},
        {reachableRefVerified:true,baseIsAncestor:true,lockedPathsClean:true,treeMatchesExpected:true,observedHeadSha:sha,observedTreeSha:tree});
      result.orchestratorDirective={action:"AUTHORIZE_REMOTE_PUBLISH"}; return result;
    },
    inspectHandoff({handoffId,expectedTurnId}) {const row=turns.get(handoffId); assert.equal(row.turnId,expectedTurnId); return row;},
    attachHandoff(){assert.fail("An ambiguous or read-only check must never attach");},
    continueHandoff({handoffId,intent,message}) {
      assert.equal(handoffId,"gate"); assert.equal(intent,"authorize_publish"); assert.ok(message.includes(url));
      state.messages++; state.writes++; state.githubHead=sha;
      return record(requests.at(-1),"authorize_publish",{handoffId:"gate",turnId:"g2",turnNumber:2,dispatchState:"settled",
        reported:{disposition:"completed",prUrl:url}},{reconciledPrState:"open_verified",reconciledPrUrl:url});
    }
  };
  const deps={root,runtime:{targets:{robo:target},storeKey:"db",readActiveRoboTurns:async()=>state.active,
    open:()=>({service,recorded:id=>known.get(id)}),observeWorkTurn(){state.observations++; return {state:"pending"};},
    fetchPrSnapshot:()=>({state:"OPEN",number:431,repo,headRefOid:state.githubHead,reviewThreads:state.threads || []})},
    publication:{prepareCandidate:()=>({sha,treeSha:tree,files:["one"],stat:"one · 1",diff:raw})},
    githubGet(endpoint) {
      if (endpoint==="repos/"+repo+"/pulls/431") return {number:431,html_url:url,state:"open",merged:false,draft:false,
        user:{login:"roboclaw-bot",id:309084314},base:{ref:"main",repo:{full_name:repo}},head:{ref:"current",sha:state.githubHead,repo:{full_name:repo}}};
      assert.equal(endpoint,"repos/"+repo+"/git/commits/"+state.githubHead);
      return {sha:state.githubHead,tree:{sha:state.githubTree},parents:[{sha:state.parent}]};
    }};
  const operationId=randomUUID();
  const run=(mode,opts={})=>roboWork({repo,issue,mode,operationId,expectedHandoffId:"old",expectedTurnId:"t0",...opts},deps);
  const start=()=>run("pr-followup",{task,expectedSha:head});
  return {state,run,start,requests,file};
}

test("same-chat follow-up pins current PR, shows candidate/tests, authorizes only that branch once and reconciles GitHub",async t=>{
  const {run,start,state,requests}=await fixture(t);
  const work=(await start()).work;
  assert.equal(work.handoffId,"old"); assert.equal(work.followups[0].phase,"review");
  assert.equal(work.followups[0].checks[0].exitCode,0); assert.ok(requests[0].outcome.includes(url));
  await start(); await run("followup-check");
  assert.match((await run("inspect-turn")).answer,/Sonuç: tamamlandı/); assert.equal(state.messages,1);
  await assert.rejects(run("followup-prepare",{expectedSha:tree}));
  await run("followup-prepare",{expectedSha:sha}); assert.equal(state.writes,0);
  await assert.rejects(run("followup-authorize",{action:"confirm",expectedSha:tree,expectedManagedTurnId:"g1"}));
  await assert.rejects(run("followup-authorize",{expectedSha:sha,expectedManagedTurnId:"g1"}));
  const approval={action:"confirm",expectedSha:sha,expectedManagedTurnId:"g1"};
  const published=await run("followup-authorize",approval);
  assert.equal(published.work.followups[0].phase,"published");
  assert.equal(published.work.prStatus.headSha,sha); assert.equal(published.work.publication.sha,head);
  await run("followup-authorize",approval); assert.equal(state.messages,3); assert.equal(state.writes,1);
});

test("blocked head or chat, stale gate, unconfirmed delivery and passive reads never publish or resend",async t=>{
  const {run,start,state}=await fixture(t);
  state.githubHead=tree; await assert.rejects(start(),/dalı değişti/); assert.equal(state.messages,0);
  state.githubHead=head; state.lose=true; await assert.rejects(start(),/disconnected/);
  await start(); await run("followup-check"); await run("inspect-turn");
  await run("observe-turn"); assert.equal(state.observations,1);
  await assert.rejects(run("followup-recover"),/tekrar gönderilmedi/); assert.equal(state.messages,1);
  state.githubHead=tree; const changed=await run("followup-check"); assert.equal(changed.work.followups[0].phase,"stale");
  assert.equal(state.writes,0);
});

test("source change keeps the operator's edited draft and the original head before any delivery",async t=>{
  const {run,state}=await fixture(t);
  const {revision}=await run("read-followup-draft");
  assert.equal(revision,"absent");
  state.githubHead=tree;
  const source={kind:"conflict",url};
  await assert.rejects(run("pr-followup",{expectedDraftRevision:revision,task,expectedSha:head,source}),{code:"SOURCE_HEAD_CHANGED"});
  const saved=await run("read-followup-draft");
  assert.equal(saved.draft.task,task);
  assert.deepEqual(saved.draft.source,source);
  assert.equal(saved.draft.headSha,head);
  assert.equal(saved.draft.sourceCheck.code,"SOURCE_HEAD_CHANGED");
  assert.match(saved.draft.sourceCheck.message,/aaaaaaaa.*cccccccc/);
  await assert.rejects(run("pr-followup",{expectedDraftRevision:revision,task:"Başka görev",expectedSha:tree,source}),{code:"STALE_DRAFT"});
  assert.deepEqual((await run("read-followup-draft")).draft,saved.draft);
  assert.equal(state.messages,0);
});

test("scope question requires the verified publication and uses the same chat with investigative capabilities",async t=>{
  const {run,state,requests,file}=await fixture(t);
  const w=JSON.parse(await fs.readFile(file,"utf8"));
  w.baseSha=head;
  w.candidate={sha:head,baseSha:head,treeSha:"d".repeat(40)};
  w.prStatus.roboProof={verifiedHeadSha:sha,number:431,repo,issueNumber:issue,handoffId:w.handoffId,turnId:w.turnId,
    tree:w.candidate.treeSha,baseSha:head,files:["one"]};
  await atomicRecord(file,w);
  const source={kind:"scope",url,sourceId:sha,revision:head};
  const opts={source,expectedSha:head,task:"Dosyanın rolünü incele."};
  for (const change of [{sourceId:head},{revision:tree},{url:url+"1"}]) {
    await assert.rejects(run("pr-followup",{...opts,source:{...source,...change}}),{code:"SOURCE_CHANGED"});
  }
  const result=await run("pr-followup",opts);
  const envelope=requests[0];
  assert.equal(envelope.mode,"investigate");
  assert.equal(envelope.publisherOwner,"none");
  assert.deepEqual(envelope.requestedCapabilities,{allowCodeEdit:false,allowBranchPush:false,allowManagedPublishStage:false});
  assert.ok(envelope.priorEvidence.some(item=>item.sourceRef.endsWith(sha+"..."+head)));
  assert.equal(state.messages,1);
  const follow=result.work.followups.at(-1);
  assert.equal(follow.phase,"answered");
  assert.equal(follow.targetId,w.targetId);
  assert.ok(!follow.candidate && !follow.reportedCandidateSha);
});

test("the saved turn and local draft remain accessible during a writer, without contacting Robo",async t=>{
  const {run,start,state,file}=await fixture(t); await start();
  const lock=await acquireFileLock(file+".writers",200);
  try {
    assert.match((await run("inspect-turn")).answer,/Düzelt|Sonuç/);
    await run("followup-draft",{task:"Taslak"}); assert.equal((await run("read-followup-draft")).draft.task,"Taslak");
    const previous=(await run("read-followup-draft")).draft;
    assert.equal((await run("followup-draft",{task:"Başka",ifAbsent:true})).saved,false);
    await assert.rejects(run("followup-draft",{task:"Başka",expectedSha:tree}),{code:"STALE_HEAD"});
    const edit=await run("followup-draft",{task:"Güncel taslak",expectedDraftUpdatedAt:previous.updatedAt,expectedSha:head});
    assert.ok(edit.saved);assert.notEqual(edit.draft.updatedAt,previous.updatedAt);
    await assert.rejects(run("followup-draft",{task:"Başka",expectedDraftUpdatedAt:previous.updatedAt}),{code:"STALE_DRAFT"});
    assert.equal((await run("read-followup-draft")).draft.task,"Güncel taslak");
  } finally {await lock.release();}
  assert.equal(state.messages,1); assert.equal(state.observations,0);
});

test("a held PR chat records a navigable blocker until its original checkpoint clears, without resending", async t => {
  const {run, start, state, file} = await fixture(t);
  state.active.push({handoffId:"external",turnId:"external-turn",requestId:"outside-radar",
    repo,title:"PR #431: check the regression",targetId:"robo",sessionUrl:chat,mode:"implement",kind:"initial",
    dispatchState:"dispatched",publisher:"remote_gated",turnKey:"once",savedReply:true,rawReply:"Original saved answer",
    reported:"{}",evidence:JSON.stringify([{sourceRef:url}]),prState:"none",verificationError:"Git timed out"});
  await assert.rejects(start(), err =>
    err.code === "ROBO_CHAT_HELD" && err.reuse.handoffId === "external" && err.reuse.canVerify);
  const held = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(held.chatBlocker.turnId,"external-turn");
  assert.equal(held.chatBlocker.reply,undefined);
  assert.equal(held.followups.length,0);
  const info = (await run("inspect-chat-blocker")).blocker;
  assert.equal(info.reply,"Original saved answer");
  await assert.rejects(run("verify-chat-blocker",{blockerHandoffId:"external",blockerTurnId:"replaced"}),
    {code:"ROBO_CHAT_CHANGED"});
  state.active = [];
  assert.equal((await run("inspect-chat-blocker")).blocker.state,"available");
  assert.equal(JSON.parse(await fs.readFile(file,"utf8")).chatBlocker,undefined);
  assert.equal(state.messages,0);
  assert.equal(state.writes,0);
});

test("only the selected current review item authorizes a follow-up when two threads are open",async t=>{
  const {run,state}=await fixture(t);
  const source={kind:"thread",sourceId:"b",url:url+"#discussion_r2",revision:"new"};
  state.threads=[{id:"a",url:url+"#discussion_r1",revision:"other"},{id:"b",url:source.url,revision:"new"}];
  const send=s=>run("pr-followup",{task,expectedSha:head,source:s});
  await assert.rejects(send({...source,revision:"old"}),/kaynak değişti/);
  assert.equal(state.messages,0);
  const selected=await send(source);
  assert.deepEqual(selected.work.followups.at(-1).source,source); assert.equal(state.messages,1);
  await assert.rejects(send({...source,sourceId:"a"}),/başka bir göreve/);
});

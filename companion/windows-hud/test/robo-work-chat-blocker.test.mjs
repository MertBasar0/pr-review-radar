import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { inspectWorkChatBlocker, verifyWorkChatBlocker } from "../scripts/robo-chat-reuse.mjs";

function fixture() {
  const url="https://team.example/chat/roboclaw/test";
  const pr="https://github.com/example/project/pull/77";
  const work={repo:"example/project",issueNumber:10,handoffId:"original",turnId:"original-turn",
    targetId:"robo",chatKey:createHash("sha256").update(url).digest("hex"),storeKey:"store",prStatus:{number:77,url:pr}};
  const row={targetId:"robo",sessionUrl:url,title:"PR #77: test repair",repo:work.repo,requestId:"outside",
    handoffId:"outside",turnId:"turn",turnKey:"intent",dispatchState:"dispatched",savedReply:1,
    rawReply:"Bridge-Reply: intent\nFixed the test\n```handoff-result\n{}\n```",reported:'{"summaryDelta":"test fixed"}',
    verificationError:"Git cat-file timed out",evidence:JSON.stringify([{sourceRef:pr+"#issuecomment-456"}]),
    kind:"initial",mode:"implement",publisher:"remote_gated",prState:"none"};
  const f={work,row,rows:[row],calls:[],complete:true};
  const service={
    inspectHandoff({handoffId,expectedTurnId}) {
      f.calls.push("inspect");
      assert.equal(handoffId,row.handoffId); assert.equal(expectedTurnId,row.turnId);
      return {handoffId,turnId:expectedTurnId,targetId:"robo",remoteSessionUrl:url,verificationPending:true,...f.before};
    },
    retryVerification({handoffId,turnId}) {
      f.calls.push("verify");
      assert.equal(handoffId,row.handoffId); assert.equal(turnId,row.turnId);
      if (f.complete) f.rows=[];
    },
    close() {f.calls.push("close");}
  };
  f.runtime={targets:{robo:{targetId:"robo",agentId:"roboclaw",transport:"browser",sessionUrl:url}},storeKey:work.storeKey,
    readActiveRoboTurns:()=>f.rows,open:()=>({service})};
  f.inspect=()=>inspectWorkChatBlocker(".",work,f.runtime);
  f.retry=(h=row.handoffId,t=row.turnId)=>verifyWorkChatBlocker(".",work,f.runtime,h,t);
  return f;
}

test("saved reply on a same-PR external handoff is readable, retry touches only its Git checkpoint",async()=>{
  const f=fixture(), info=await f.inspect();
  assert.equal(info.canVerify,true); assert.equal(info.reply,"Fixed the test"); assert.equal(info.canRelease,false);
  assert.match(info.verificationError,/cat-file/); assert.deepEqual(f.calls,[]);
  assert.equal((await f.retry()).state,"available");
  assert.deepEqual(f.calls,["inspect","verify","close"]);
});

test("unavailable Git verification leaves the real checkpoint visible and retryable",async()=>{
  const f=fixture(); f.complete=false;
  assert.equal((await f.retry()).canVerify,true);
  assert.deepEqual(f.calls,["inspect","verify","close"]);
});

test("another PR, conversation, turn or existing publication cannot be verified from this card",async()=>{
  const patches=[{repo:"other/project"},{targetId:"other"},{title:"PR #770: test"},
    {evidence:'[{"sourceRef":"https://github.com/example/project/pull/770"}]'},{sessionUrl:"https://team.example/chat/other"},
    {kind:"authorize_publish"},{attempted:1},{prState:"open_verified"},{rawReply:""},{reported:null}];
  for (const patch of patches) {
    const f=fixture(); Object.assign(f.row,patch);
    assert.equal((await f.inspect()).canVerify,false);
    if (patch.evidence || patch.sessionUrl || patch.repo || patch.title || patch.targetId) assert.equal((await f.inspect()).reply,"");
    await assert.rejects(f.retry(),{code:"ROBO_CHAT_CHANGED"});
    assert.deepEqual(f.calls,[]);
  }
  const f=fixture(); f.rows.push({...f.row,turnId:"overlap"});
  assert.equal((await f.inspect()).savedReply,false);
  await assert.rejects(f.retry(),{code:"ROBO_CHAT_CHANGED"});
});

test("replaced approval, store, or changed checkpoint all stop before retry",async()=>{
  const f=fixture();
  await assert.rejects(f.retry("outside","earlier"),{code:"ROBO_CHAT_CHANGED"});
  assert.deepEqual(f.calls,[]);
  f.before={verificationPending:false};
  await assert.rejects(f.retry(),{code:"ROBO_CHAT_CHANGED"});
  assert.deepEqual(f.calls,["inspect","close"]);
  f.work.storeKey="other";
  await assert.rejects(f.inspect(),{code:"ROBO_CHAT_CHANGED"});
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { consult } from "../scripts/robo-consult.mjs";

const target = "robo-202096", repo = "openclaw/openclaw", sha = "2".repeat(40);
const first = () => ({ mode: "ask", target, operationId: randomUUID(), sha, kind: "pr", question: "Bu PR hangi sorunu çözüyor?" });
const next = () => ({ ...first(), question: "Nasıl doğrularız?", expectedTurnId: "turn-1" });
const answer = n => n === 1 ? "Başlangıç kaydını doğrulayın." : "İki oturumdaki sonuçları karşılaştırın.";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-robo-"));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const chat = { targetId:target, transport:"browser", agentId:"roboclaw", sessionUrl:"https://team.example/chat/roboclaw/202096" };
  const calls = { starts:0, continues:0, attaches:0, preflights:0, opens:0, closes:0 };
  let record;
  const flags = {};
  function result(n, phase = "settled") {
    return { handoffId:"h1", targetId:target, turnId:"turn-"+n, turnNumber:n, dispatchState:phase,
      lifecycleStatus:phase === "settled" ? "settled" : "running",
      rawReplyText: phase === "settled" ? answer(n)+"\n\n```handoff-result\n{}\n```\nBridge-Reply: idem-"+n : undefined };
  }
  const service = {
    preflight({targetId}) { calls.preflights++; return {targetId, transport:"browser", browserReady:!flags.offline, authReady:true}; },
    startHandoff(args) {
      calls.starts++;
      if (flags.busy) throw Object.assign(new Error("busy"), {code:"BUSY_ACTIVE_TURN"});
      calls.start = args;
      record = {session:{requestId:args.envelope.requestId, repoId:repo,targetId:target,handoffId:"h1"},turn:{turnNumber:1,turnId:"turn-1"}};
      if (flags.drop) throw Error("connection lost");
      return result(1, flags.phase);
    },
    inspectHandoff({handoffId,expectedTurnId}) { assert.equal(handoffId,"h1"); assert.equal(record.turn.turnId,expectedTurnId); return result(record.turn.turnNumber, flags.inspected); },
    continueHandoff(args) {
      calls.continues++; calls.followup = args;
      assert.equal(args.handoffId,"h1");
      if (flags.busy) throw Object.assign(new Error("busy"), {code:"BUSY_ACTIVE_TURN"});
      record.turn={turnNumber:2,turnId:"turn-2",promptText:"# Followup\n\n"+args.message+"\nfooter"};
      if (flags.mismatch) record.turn.promptText="another client took the turn";
      if (flags.drop) throw Error("connection lost");
      return result(2,flags.phase);
    },
    async attachHandoff({handoffId,expectedTurnId}) {
      calls.attaches++; assert.equal(handoffId,"h1"); assert.equal(expectedTurnId,record.turn.turnId);
      if (flags.hold) { flags.hold.started(); await flags.hold.released; }
      return result(record.turn.turnNumber);
    },
    close() { calls.closes++; },
  };
  const runtime = {targets:{[target]:chat, local:{targetId:"local",transport:"acp",agentId:"main"}},
    storeKey:"fixture", open:()=>{ calls.opens++; return { service, recorded:id => !flags.lostJournal && id === record?.session.requestId ? record : null }; }};
  const run = (args) => consult({repo,issue:202096,...args},{root,runtime});
  return {root,run,calls,flags,chat};
}

test("PR-only consultation keeps both Turkish answers after reopen, follows its own handoff, and leaves the local job untouched", async t=>{
  const {root,run,calls}=await fixture(t);
  const localDir=path.join(root,"state","handoffs");
  await fs.mkdir(localDir,{recursive:true});
  const local=path.join(localDir,"session-issue-202096.json");
  await fs.writeFile(local,"local job belongs to another agent");
  const initial=first(), followup=next();
  assert.deepEqual((await run({mode:"targets"})).targets,[{id:target,label:target}]);
  const one=(await run(initial)).consultation;
  assert.equal(one.turns[0].answer,answer(1));
  const env=calls.start.envelope;
  assert.equal(env.mode,"investigate"); assert.equal(env.publisherOwner,"none");
  assert.deepEqual(Object.values(env.requestedCapabilities),[false,false,false]);
  assert.equal(env.gitContext.pinnedBaseCommitSha,sha);
  assert.equal(env.priorEvidence[0].sourceRef,"https://github.com/openclaw/openclaw/pull/202096");
  assert.match(env.advisoryInstructions[0].instruction,/Turkish/);
  assert.deepEqual((await run({mode:"status"})).consultation,one);
  const two=(await run(followup)).consultation;
  assert.equal(two.handoffId,one.handoffId);
  assert.deepEqual(two.turns.map(x=>x.answer),[answer(1),answer(2)]);
  assert.match(calls.followup.message,/Nasıl doğrularız/);
  assert.equal(calls.followup.intent,"counter_evidence_or_followup");
  await run(followup); await run(initial);
  assert.equal(calls.starts,1); assert.equal(calls.continues,1);
  assert.equal(await fs.readFile(local,"utf8"),"local job belongs to another agent");
  assert.equal((await run({mode:"status",repo:"elsewhere/openclaw"})).consultation,null);
});

test("lost first response and lost follow-up recover only the exact journalled turn", async t=>{
  const {run,calls,flags}=await fixture(t);
  const initial=first(), follow=next();
  flags.drop=true;
  assert.equal((await run(initial)).consultation.phase,"uncertain");
  assert.equal((await run(initial)).consultation.phase,"settled");
  assert.equal((await run(follow)).consultation.phase,"uncertain");
  const recovered=(await run({mode:"refresh"})).consultation;
  assert.deepEqual(recovered.turns.map(x=>x.answer),[answer(1),answer(2)]);
  assert.deepEqual([calls.starts,calls.continues,calls.attaches],[1,1,0]);
});

test("stale target, stale turn and changed browser URL fail before any second dispatch", async t=>{
  const {run,calls,chat}=await fixture(t);
  const initial=first();
  await assert.rejects(run({...initial,target:"local"}),{code:"TARGET_MISSING"});
  await run(initial);
  await assert.rejects(run({...initial,question:"farklı"}),{code:"REQUEST_CONFLICT"});
  await assert.rejects(run({...next(),expectedTurnId:"wrong"}),{code:"STALE_TURN"});
  chat.sessionUrl += "-reassigned";
  await assert.rejects(run(next()),{code:"TARGET_CHANGED"});
  assert.equal(calls.continues,0); assert.equal(calls.preflights,1);
});

test("a browser chat busy in another client and an unavailable target leave no ghost submission", async t=>{
  const {run,flags}=await fixture(t);
  flags.offline=true;
  await assert.rejects(run(first()),{code:"ROBO_UNAVAILABLE"});
  flags.offline=false; flags.busy=true;
  await assert.rejects(run(first()),{code:"ROBO_BUSY"});
  assert.equal((await run({mode:"status"})).consultation,null);
  flags.busy=false; await run(first()); flags.busy=true;
  await assert.rejects(run(next()),{code:"ROBO_BUSY"});
  const restored=(await run({mode:"status"})).consultation;
  assert.equal(restored.phase,"settled"); assert.equal(restored.turns.length,1);
});

test("the consultation monitor keeps one connection; status uses the local cache while the worker owns the turn", async t=>{
  const {run,flags,calls}=await fixture(t);
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  flags.phase="prepared";
  flags.hold={ started:started.resolve,released:release.promise };
  const pending=run(first());
  try {
    await started.promise;
    const {consultation}=await run({mode:"refresh"});
    assert.equal(consultation.phase,"pending"); assert.equal(consultation.dispatchState,"prepared");
    assert.deepEqual([calls.starts,calls.attaches,calls.opens,calls.closes],[1,1,1,0]);
  } finally {release.resolve();}
  assert.equal((await pending).consultation.turns[0].answer,answer(1));
  assert.equal(calls.closes,1);
  flags.mismatch=true; flags.drop=true;
  assert.equal((await run(next())).consultation.phase,"uncertain");
  await assert.rejects(run({mode:"refresh"}),{code:"TURN_CHANGED"});
  assert.equal(calls.attaches,1);
});

test("only explicit resumption sends a consultation draft that never reached the bridge", async t=>{
  const {run,flags,calls}=await fixture(t);
  const op=first();
  flags.drop=true;
  await run(op);
  flags.lostJournal=true;
  const {consultation}=await run({mode:"refresh"});
  assert.equal(consultation.turns[0].operationId,op.operationId);
  assert.equal(consultation.dispatchState,"prepared");
  await assert.rejects(run({mode:"resume",operationId:randomUUID()}),{code:"STALE_TURN"});
  assert.deepEqual([calls.starts,calls.attaches,calls.preflights],[1,0,1]);
  flags.drop=false;
  const resumed=await run({mode:"resume",operationId:op.operationId});
  assert.equal(resumed.consultation.turns[0].answer,answer(1));
  assert.deepEqual([calls.starts,calls.attaches,calls.preflights],[2,0,2]);
  assert.equal(calls.start.envelope.requestId,consultation.requestId);
});

import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import os from "node:os";
import { managedPublication } from "../scripts/robo-managed.mjs";

const base = "a".repeat(40), sha = "b".repeat(40), tree = "c".repeat(40);
const url = "https://team.example/chat/roboclaw/abc";
const workSha = "d".repeat(40);
const raw = ["```diff","diff --git a/one b/one","index aaa..bbb 100644","--- a/one","+++ b/one","@@ -1 +1 @@","-a","+b","```","```robo-tree",tree,"```"].join("\n");
const original = { disposition:"completed", candidateCommitSha:sha };

function fixture() {
  const work = { repo:"owner/repo", issueNumber:22, baseSha:base, baseBranch:"main",
    issueUrl:"https://github.com/owner/repo/issues/22", storeKey:"store", targetId:"robo",
    chatKey:createHash("sha256").update(url).digest("hex"), requestId:"work", handoffId:"parent", turnId:"parent-t2",
    phase:"blocked", retryCandidate:true };
  const runtime = { storeKey:"store", targets:{robo:{targetId:"robo",transport:"browser",agentId:"roboclaw",sessionUrl:url}} };
  const parent = { session:{ requestId:"work", handoffId:"parent", targetId:"robo", remoteSessionUrl:url, repoId:"owner/repo", publisherOwner:"local" },
    turn:{turnId:"parent-t2",dispatchState:"settled",reported:original,rawReplyText:raw} };
  const counts = { starts:0, authorize:0, attach:0, verify:0, commit:0, reconstructed:0 };
  const state = {};
  const service = {
    startHandoff({targetId,envelope}) {
      counts.starts++;
      assert.equal(targetId,"robo");
      assert.equal(envelope.gitContext.expectedTreeSha,tree);
      assert.equal(envelope.publisherOwner,"remote_gated");
      assert.deepEqual(envelope.requestedCapabilities,{allowCodeEdit:false,allowBranchPush:false,allowManagedPublishStage:false});
      state.row = { session:{ requestId:envelope.requestId, handoffId:"transfer",targetId,repoId:work.repo,
        remoteSessionUrl:url, publisherOwner:envelope.publisherOwner,mode:envelope.mode,
        expectedTreeSha:tree,pinnedBaseCommitSha:base,remoteUrlOrPath:envelope.gitContext.remoteUrlOrPath,envelope },
        turn:{ kind:"initial", turnId:"s1", rawReplyText:"RADAR_COMMIT_BASE64=test" } };
      state.observation = { handoffId:"transfer", turnId:"s1",turnNumber:1,targetId,dispatchState:"settled",
        observed:{reachableRefVerified:false},reported:{disposition:"ready_for_publish_gate",candidateCommitSha:sha},
        orchestratorDirective:{action:"CONTINUE_AUTONOMOUSLY"} };
      if (state.lostStart) throw Error("No response after dispatch");
      return state.observation;
    },
    inspectHandoff({handoffId,expectedTurnId}) {
      assert.equal(handoffId,"transfer"); assert.equal(expectedTurnId,state.row.turn.turnId);
      return state.observation;
    },
    attachHandoff() { counts.attach++; return state.observation; },
    verifyGit({handoffId,candidateRef}) {
      counts.verify++; assert.equal(handoffId,"transfer"); assert.equal(candidateRef,sha);
      state.observation.observed = { reachableRefVerified:true,baseIsAncestor:true,lockedPathsClean:true,
        treeMatchesExpected:true,observedHeadSha:sha,observedTreeSha:tree };
      state.observation.orchestratorDirective = {action:"AUTHORIZE_REMOTE_PUBLISH"};
      return state.observation;
    },
    continueHandoff({ handoffId,intent,message }) {
      counts.authorize++; assert.equal(intent,"authorize_publish"); assert.equal(handoffId,"transfer");
      assert.match(message,/DRAFT/); assert.doesNotMatch(message,/draft:false/);
      state.row.turn = {kind:"authorize_publish",turnId:"s2"};
      state.observation = { ...state.observation,turnId:"s2",turnNumber:2,
        reported:{prUrl:"https://github.com/owner/repo/pull/25"}, orchestratorDirective:{action:"COMPLETE"} };
      if (state.lostAuthorization) throw Error("No response after publication");
      return state.observation;
    }
  };
  function run(mode,opts={}) {
    return managedPublication({ root:os.tmpdir(), mode, work, runtime, service,
      recorded:id=>id==="work"?parent:state.predecessor?.session.requestId===id?state.predecessor:
        state.row?.session.requestId===id?state.row:null, write:async()=>{},
      opts:{ expectedHandoffId:"parent",expectedTurnId:"parent-t2",prMode:"ready",...opts },
      prepareCandidate:async args=>{counts.reconstructed++;assert.equal(args.rawReply,raw);return {sha:workSha,treeSha:tree};},
      storeCommit:async args=>{counts.commit++;assert.equal(args.expectedSha,sha);assert.equal(args.baseSha,base);
        return {gitDir:args.gitDir,sha,treeSha:tree};} });
  }
  return {counts,state,work,run,parent,runtime};
}

test("same-chat takeover reconstructs a legacy patch, verifies the real commit, and requires a separate bound authorization",async()=>{
  const {counts,state,work,run}=fixture();
  await run("managed-prepare");
  const m=work.managedPublication;
  assert.equal(m.phase,"gate"); assert.equal(m.observedHeadSha,sha); assert.equal(work.candidate.sha,workSha);
  assert.equal(m.prMode,"ready"); assert.equal(m.requestId,"radar-robo-publish-22-"+tree);
  await run("managed-prepare");
  await run("managed-status");
  assert.deepEqual(counts,{starts:1,authorize:0,attach:0,verify:1,commit:1,reconstructed:1});
  await assert.rejects(run("managed-authorize",{expectedManagedTurnId:"s1",expectedSha:workSha}),/onayı/);
  await assert.rejects(run("managed-authorize",{prMode:"draft",expectedManagedTurnId:"s1",expectedSha:sha}),/PR türü/);
  state.lostAuthorization=true;
  const consent={expectedManagedTurnId:"s1",expectedSha:sha};
  await assert.rejects(run("managed-authorize",consent),/No response/);
  await run("managed-authorize",consent);
  assert.equal(counts.authorize,1);
  assert.equal(m.phase,"reported");
  assert.equal(m.reportedPrUrl,"https://github.com/owner/repo/pull/25");
  assert.equal(work.publication,undefined);
});

test("a lost first response resumes only the original turn; status never sends or attaches", async()=>{
  const {counts,state,work,run}=fixture();
  state.lostStart=true;
  await assert.rejects(run("managed-prepare"),/No response/);
  await run("managed-status");
  assert.equal(work.managedPublication.phase,"blocked");
  await assert.rejects(run("managed-resume",{expectedManagedTurnId:"stale"}),/değişti/);
  await run("managed-resume",{expectedManagedTurnId:"s1"});
  assert.equal(counts.starts,1);assert.equal(counts.attach,0);
  assert.equal(work.managedPublication.phase,"gate");
});

test("rejects another session, malformed or changed source, and a conflicting successor", async()=>{
  const f=fixture();
  f.parent.turn.rawReplyText=raw+"\n```robo-tree\n"+tree+"\n```";
  await assert.rejects(f.run("managed-prepare"),{code:"MISSING_ARTIFACT"});
  f.parent.turn.rawReplyText=raw;
  f.parent.session.remoteSessionUrl=url+"x";
  await assert.rejects(f.run("managed-prepare"),/eşleşmedi/);
  f.parent.session.remoteSessionUrl=url;
  await f.run("managed-prepare");
  f.state.row.session.remoteUrlOrPath="another-repository";
  await assert.rejects(f.run("managed-status"),{code:"MANAGED_PUBLICATION_CONFLICT"});
  assert.equal(f.counts.starts,1);
});

test("a settled same-chat remote-only predecessor without a publish attempt can transfer verification once", async()=>{
  const f=fixture();
  const id="radar-robo-publish-22-"+tree;
  f.state.predecessor={session:{ requestId:id,handoffId:"remote-verify",repoId:"owner/repo",mode:"publish_unchanged",
    publisherOwner:"remote_gated",targetId:"robo",remoteSessionUrl:url,remoteUrlOrPath:"https://github.com/owner/repo.git",
    expectedTreeSha:tree,pinnedBaseCommitSha:base,lifecycleStatus:"settled",
    envelope:{outcome:"A ready pull request (draft:false)",priorEvidence:[{sourceRef:"parent/parent-t2"},{sourceRef:f.work.issueUrl}]}},
    turn:{turnId:"export",turnNumber:2,kind:"continue",dispatchState:"settled",rawReplyText:"RADAR_COMMIT_BASE64=test"},
    ledger:{prState:"uncertain_in_flight",attempted:true} };
  await assert.rejects(f.run("managed-prepare"),/Önceki yayın görevi/);
  assert.equal(f.counts.starts,0);
  f.state.predecessor.ledger.attempted=false;
  await f.run("managed-prepare");
  await f.run("managed-prepare");
  assert.equal(f.counts.starts,1);
  assert.equal(f.work.managedPublication.requestId,id+"-local");
  assert.equal(f.work.managedPublication.predecessorHandoffId,"remote-verify");
});

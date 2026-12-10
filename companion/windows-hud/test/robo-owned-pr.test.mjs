import assert from "node:assert/strict";
import {createHash,randomUUID} from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {DatabaseSync} from "node:sqlite";
import {roboWork} from "../scripts/robo-work.mjs";
import {roboWorkFile} from "../scripts/handoff-store.mjs";
import {atomicRecord} from "../scripts/state-files.mjs";
import {previewLintCorrection} from "../scripts/tested-pr-update.mjs";
import {applyRoboGuidance} from "../scripts/robo-guidance.mjs";

test("only empty patches and the unchanged base object can be treated as a plain PR answer",()=>{
  const bytes=Buffer.from("test commit object");
  const baseSha=createHash("sha1").update("commit "+bytes.length+"\0").update(bytes).digest("hex");
  const line="RADAR_COMMIT_BASE64="+bytes.toString("base64");
  const answer={dispatchState:"settled",reported:{disposition:"completed",summaryDelta:"Sonuç hazır."}};
  const entry={turnId:"t",prBinding:{url:"https://github.com/sample/repo/pull/1"},baseSha};
  const decide=(text,overrides={})=>applyRoboGuidance({...entry},{...answer,rawReplyText:text,...overrides});
  assert.ok(decide("~~~diff\n\n~~~\n"+line));
  for (const text of ["~~~diff\n","~~~diff\nnonempty\n~~~","diff --git a/file b/file",line+"bad","--- /dev/null\n+++ b/file"])
    assert.equal(decide(text),false);
  assert.equal(applyRoboGuidance({...entry,baseSha:"0".repeat(40)},{...answer,rawReplyText:line}),false);
  assert.equal(decide("Yanıt",{reported:{...answer.reported,candidateRef:"test"}}),false);
  assert.equal(decide("Yanıt",{observed:{reconciledPrUrl:"https://github.com/sample/repo/pull/2"}}),false);
  assert.equal(decide("Yanıt",{verificationPending:true}),false);
  assert.equal(decide("Yanıt",{publicationAttempted:true}),false);
});

const repo="sample/repo", issue=202096, url="https://github.com/sample/repo/pull/"+issue;
const head="a".repeat(40), candidate="b".repeat(40), target="new-robo";
async function fixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),"pr-attach-"));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const user={login:"alice",id:734}, row={number:issue,html_url:url,title:"Existing bug fix",state:"open",
    base:{repo:{full_name:repo},ref:"trunk"},head:{repo:{full_name:"alice/project"},ref:"fix/cli",sha:head},
    user:{...user},draft:false,merged:false};
  const get=async endpoint=>{if(endpoint==="user")return user; assert.equal(endpoint,"repos/"+repo+"/pulls/"+issue);return row};
  await atomicRecord(path.join(root,"state","config.json"),{viewerHandle:"Alice"});
  const envelopes=[], receipts=new Map(), flags={};
  const chat={targetId:target,transport:"browser",agentId:"roboclaw",sessionUrl:"https://team.example/chat/roboclaw/new"};
  function result(n) {
    return {targetId:target,handoffId:"h"+n,turnId:"t"+n,turnNumber:1,dispatchState:"settled",lifecycleStatus:"settled",
      rawReplyText:flags.patch?"```diff\ncontent":"Hazır",reported:{disposition:"completed",summaryDelta:"İncelendi",prUrl:url},
      observed:{reconciledPrUrl:url,reconciledPrState:"open_verified"}, ...flags.reply};
  }
  const service={preflight(){if(flags.advanceDuringPreflight)row.head.sha="0".repeat(40);return {targetId:target,transport:"browser",authReady:true,browserReady:true}},
    async startHandoff({envelope}){
      envelopes.push(envelope); const n=envelopes.length;
      receipts.set(envelope.requestId,{session:{repoId:repo,targetId:target,handoffId:"h"+n,remoteSessionUrl:chat.sessionUrl,
        requestId:envelope.requestId,pinnedBaseCommitSha:envelope.gitContext.pinnedBaseCommitSha},turn:{turnId:"t"+n,turnNumber:1}});
      return result(n);
    }, close(){}};
  let pushed=0;
  const preview=({candidateWork})=>({ok:true,prNumber:issue,fork:row.head.repo.full_name,branch:row.head.ref,
    identity:user.login,remoteSha:head,sha:candidateWork.candidate.sha,approvalHash:"preview-hash",alreadyPublished:row.head.sha===candidate});
  const dbPath=path.join(root,"bridge.sqlite");
  const deps={root,githubGet:get,runtime:{targets:{[target]:chat},storeKey:"s",bridgeDbPath:dbPath,readActiveRoboTurns:async()=>[],
      open:async()=>({service,recorded:async id=>receipts.get(id)})},
    publication:{prepareCandidate:async()=>({sha:candidate,baseSha:head,treeSha:"c".repeat(40),diff:"patch",stat:"one",files:["src/a"]}),
      previewOwnedPrUpdate:preview,publishOwnedPrUpdate:async opt=>{assert.equal(opt.approvalHash,"preview-hash"); pushed++;row.head.sha=candidate;
        if(flags.lostPushReply)throw new Error("connection reset");}},
    issueCheck(){throw Error("must not claim issue")},readBase(){throw Error("must not start at main")}};
  const run=options=>roboWork({repo,issue,...options},deps);
  const inspect=()=>run({mode:"inspect-owned-pr",prNumber:issue});
  const start=async options=>run({mode:"start-pr",prNumber:issue,target,task:"İncele",operationId:randomUUID(),
    expectedSha:head,prBindingHash:(await inspect()).bindingHash,...options});
  return {root,row,user,envelopes,flags,run,inspect,start,dbPath,chat,runtime:deps.runtime,pushes:()=>pushed};
}

async function conflictFixture(t) {
  const f=await fixture(t);
  await f.start();
  const options={expectedHandoffId:"h1",expectedTurnId:"t1",expectedSha:head,
    source:{kind:"conflict",url},operationId:randomUUID(),task:"Güncel hedef dalla çakışmayı çöz."};
  // The approved editor content survives an unsuccessful preflight.
  await f.run({...options,mode:"followup-draft"});
  f.row.mergeable=null;
  f.runtime.fetchPrSnapshot=()=>assert.fail("Mergeability needs no review/CI enumeration");
  return {...f,options,send:()=>f.run({...options,mode:"pr-followup"})};
}

async function waitingEditor(t) {
  const f = await conflictFixture(t);
  const lease = path.join(os.tmpdir(),"pr-radar-conflict-"+process.ppid+"-"+f.options.operationId+".hold");
  await fs.writeFile(lease,"",{flag:"wx"});
  t.after(()=>fs.rm(lease,{force:true}));
  f.runtime.waitForMergeability=async()=>{};
  const {revision}=await f.run({...f.options,mode:"read-followup-draft"});
  const editor={...f.options,mode:"pr-followup",expectedDraftRevision:revision,sourceCheckOwner:String(process.ppid)};
  const e=await f.run(editor).then(()=>assert.fail("expected a pending check"),error=>error);
  assert.equal(e.code,"SOURCE_PENDING");
  assert.ok(e.draftSaved);
  const saved=await f.run({...f.options,mode:"read-followup-draft"});
  assert.equal(e.draftRevision,saved.revision);
  assert.notEqual(e.draftRevision,revision);
  return {...f,lease,editor,resume:{...editor,expectedDraftRevision:e.draftRevision,resumeSourceCheck:true}};
}

test("a new GitHub check may consume only its own unchanged pending approval, once",async t=>{
  const f=await waitingEditor(t);
  const original=await f.run({...f.options,mode:"read-followup-draft"});
  for (const overrides of [{task:"Another task"},{expectedSha:candidate},{operationId:randomUUID()},{expectedDraftRevision:f.editor.expectedDraftRevision}]) {
    await assert.rejects(f.run({...f.resume,...overrides}),e=>["STALE_DRAFT","SOURCE_WAIT_CANCELLED"].includes(e.code));
  }
  assert.deepEqual(await f.run({...f.options,mode:"read-followup-draft"}),original);
  f.row.mergeable=false;
  const {work}=await f.run(f.resume);
  assert.equal(work.followups.length,1);
  await f.run(f.resume);
  assert.equal(f.envelopes.length,2);
});

test("a newer draft, archived card, closed HUD or intervening task cannot be sent by an old pending approval",async t=>{
  for (const cause of ["edit","archive","window","task"]) await t.test(cause,async t=>{
    const f=await waitingEditor(t);
    f.runtime.waitForMergeability=async()=>{
      // Simulate a change *after* the retry worker read its input but before
      // GitHub returned the conflict. The next operation may only read the draft.
      if (cause==="edit") await f.run({...f.options,mode:"followup-draft",task:"Yeni taslak"});
      if (cause==="archive") await atomicRecord(path.join(f.root,"state","work-lifecycle","robo-"+repo.replace("/","+")+"+"+issue+".archive.json"),
        {handoffId:f.options.expectedHandoffId,archivedAt:new Date().toISOString()});
      if (cause==="window") await fs.rm(f.lease);
      f.row.mergeable=false;
    };
    if (cause==="task") {
      // Another completed follow-up may leave the original root turn unchanged.
      const file=roboWorkFile(f.root,repo,issue);
      const record=JSON.parse(await fs.readFile(file,"utf8"));
      record.followups.push({phase:"answered",operation:{id:randomUUID()}});
      await atomicRecord(file,record);
    }
    await assert.rejects(f.run(f.resume),{code:{edit:"STALE_DRAFT",archive:"WORK_ARCHIVED",window:"SOURCE_WAIT_CANCELLED",task:"STALE_DRAFT"}[cause]});
    assert.equal(f.envelopes.length,1);
    const {draft}=await f.run({...f.options,mode:"read-followup-draft"});
    assert.equal(draft.task,cause==="edit"?"Yeni taslak":f.options.task);
  });
});

test("conflict polling reads only GitHub until the same head conflicts, then dispatches exactly once even on replay",async t=>{
  const f=await conflictFixture(t);
  let polls=0, release, entered;
  const pending=new Promise(resolve=>{entered=resolve});
  const barrier=new Promise(resolve=>{release=resolve});
  f.runtime.waitForMergeability=async()=>{
    if (++polls===1) {entered(); await barrier}
    if (polls===2) f.row.mergeable=false;
  };
  const first=f.send();
  try {
    await pending;
    assert.equal(f.envelopes.length,1);
    assert.equal((await f.run({mode:"status"})).work.followups.length,0);
    await assert.rejects(f.send(),{code:"BUSY"});
  } finally {release()}
  const {work}=await first;
  assert.equal(work.followups.length,1);
  assert.equal(work.followups[0].baseSha,head);
  assert.equal(work.prStatus.mergeable,false);
  assert.equal(f.envelopes.length,2);
  await f.send();
  assert.equal(f.envelopes.length,2);
  assert.equal(polls,2);
});

test("source refusals explain exactly which PR binding changed without displaying control characters",async t=>{
  for (const [change,match] of [
    [r=>{r.base.ref="next"} ,/Hedef dal.*trunk → next/],
    [r=>{r.head.ref="other\nbranch"} ,/Kaynak dal.*fix\/cli → other branch/],
    [r=>{r.head.repo.full_name="bob/project"},/Kaynak depo.*alice\/project → bob\/project/],
    [r=>{r.user.login="bob"},/PR yazarı.*alice → bob/],
  ]) {
    const f=await conflictFixture(t); change(f.row);
    await assert.rejects(f.send(),e=>e.code==="SOURCE_TARGET_CHANGED" && match.test(e.message));
    assert.equal(f.envelopes.length,1);
  }
});

test("CI and feedback sources distinguish a changed selection from incomplete GitHub data",async t=>{
  const f=await fixture(t);
  await f.start();
  const source={sourceId:"tid",revision:"v1",url:url+"#discussion_r42"};
  const thread={id:"tid",url:source.url,revision:"v1"};
  const cases=[
    ["ci",{ciState:"passed"},"SOURCE_CHANGED",/geçti/],
    ["ci",{ciState:"failed",failingCheckUrls:[url+"/other"]},"SOURCE_CHANGED",/koşunun bağlantısı/],
    ["ci",{ciState:"unknown"},"SOURCE_UNVERIFIED",/doğrulanamadı/],
    ["thread",{reviewThreads:[],reviewThreadsComplete:true},"SOURCE_CHANGED",/artık yer almıyor/],
    ["thread",{reviewThreads:[],reviewThreadsComplete:false},"SOURCE_UNVERIFIED",/Kaldırıldığı doğrulanamadı/],
    ["thread",{reviewThreads:[{...thread,resolved:true}]},"SOURCE_CHANGED",/çözüldü/],
    ["thread",{reviewThreads:[{...thread,outdated:true}]},"SOURCE_CHANGED",/eski bir kod satırına/],
    ["comment",{commentRevisions:[]},"SOURCE_UNVERIFIED",/Kaldırıldığı doğrulanamadı/],
    ["comment",{commentRevisions:[{...thread,revision:"v2"}]},"SOURCE_CHANGED",/PR yorumu.*güncellendi/],
  ];
  for (const [kind,snapshot,code,pattern] of cases) {
    f.runtime.fetchPrSnapshot=()=>({number:issue,repo,state:"OPEN",headRefOid:head,...snapshot});
    await assert.rejects(f.run({mode:"pr-followup",expectedHandoffId:"h1",expectedTurnId:"t1",
      operationId:randomUUID(),task:"İncele",expectedSha:head,source:{...source,kind}}),e=>e.code===code && pattern.test(e.message));
  }
  assert.equal(f.envelopes.length,1);
});

test("pending, resolved, changed head, closed PR or changed binding never dispatch, and the draft survives",async t=>{
  for (const [name,alter,code] of [
    ["unknown",()=>{},"SOURCE_PENDING"],
    ["resolved",f=>{f.row.mergeable=true},"SOURCE_CLEARED"],
    ["new head",f=>{f.row.mergeable=false;f.row.head.sha=candidate},"SOURCE_HEAD_CHANGED"],
    ["closed",f=>{f.row.state="closed"},"SOURCE_PR_CLOSED"],
    ["author changed",f=>{f.row.user.id+=1},"SOURCE_TARGET_CHANGED"],
    ["base branch changed",f=>{f.row.base.ref="other"},"SOURCE_TARGET_CHANGED"],
  ]) await t.test(name,async t=>{
    const f=await conflictFixture(t);
    let checks=0;
    f.runtime.waitForMergeability=()=>{checks++;alter(f)};
    await assert.rejects(f.send(),{code});
    assert.equal(checks,code==="SOURCE_PENDING"?3:1);
    const {work}=await f.run({mode:"status"});
    assert.equal(work.followups.length,0);
    if (code==="SOURCE_HEAD_CHANGED") assert.equal(work.prStatus.headSha,candidate);
    if (code==="SOURCE_PR_CLOSED") assert.equal(work.prStatus.state,"closed");
    if (code==="SOURCE_CLEARED") assert.equal(work.prStatus.mergeable,true);
    const {draft}=await f.run({...f.options,mode:"read-followup-draft"});
    assert.equal(draft.task,f.options.task);
    assert.equal(draft.headSha,head);
    assert.deepEqual(draft.source,f.options.source);
    assert.equal(f.envelopes.length,1);
  });
});

test("an existing operator PR joins the new chat, survives replay and continues on its own updated PR head",async t=>{
  const f=await fixture(t);
  await atomicRecord(path.join(f.root,"state","handoffs","session-issue-"+issue+".json"),{repo,issueNumber:issue,handoffId:"local"});
  const op=randomUUID(), initial=await f.start({operationId:op});
  assert.equal(initial.work.originKind,"pull_request");assert.equal(initial.work.phase,"answered");
  assert.equal(initial.work.prStatus.authorId,734);assert.equal(initial.work.baseSha,head);
  assert.equal(initial.work.issueUrl,url);assert.equal(f.envelopes[0].requestedCapabilities.allowBranchPush,false);
  assert.match(f.envelopes[0].outcome,/alice\/project/);
  assert.deepEqual((await f.inspect()).existingWork,{repo,issueNumber:issue});
  await f.start({operationId:op}); assert.equal(f.envelopes.length,1);
  await assert.rejects(f.start(),{code:"WORK_EXISTS"});
  f.row.head.sha="d".repeat(40);
  const follow=await f.run({mode:"pr-followup",operationId:randomUUID(),expectedHandoffId:"h1",expectedTurnId:"t1",expectedSha:f.row.head.sha,task:"Kanıtı incele"});
  assert.equal(follow.work.followups[0].phase,"answered");
  assert.equal(f.envelopes[1].gitContext.pinnedBaseCommitSha,f.row.head.sha);
  assert.equal(f.envelopes[1].requestedCapabilities.allowBranchPush,false);
});

test("attachment rejects the wrong GitHub user, closed PR, changed branch, stale head and duplicate linked Robo work",async t=>{
  const f=await fixture(t);
  f.row.user.id=9; await assert.rejects(f.inspect(),{code:"PR_NOT_OWNED"});f.row.user.id=f.user.id;
  f.row.state="closed";await assert.rejects(f.inspect(),{code:"PR_CLOSED"});f.row.state="open";
  const old=(await f.inspect()).bindingHash;
  f.row.head.ref="feature/b"; await assert.rejects(f.start({prBindingHash:old}),{code:"STALE_HEAD"});
  f.row.head.sha="e".repeat(40); await assert.rejects(f.start(),{code:"STALE_HEAD"}); f.row.head.sha=head;
  f.flags.advanceDuringPreflight=true;await assert.rejects(f.start(),{code:"STALE_HEAD"});
  f.flags.advanceDuringPreflight=false;f.row.head.sha=head;
  await atomicRecord(roboWorkFile(f.root,repo,940),{repo,issueNumber:940,publication:{prNumber:issue},prStatus:{number:issue+1}});
  assert.equal((await f.inspect()).existingWork,null);
  await atomicRecord(roboWorkFile(f.root,repo,940),{repo,issueNumber:940,prStatus:{number:issue,url}});
  assert.deepEqual((await f.inspect()).existingWork,{repo,issueNumber:940});
  await assert.rejects(f.start(),{code:"WORK_EXISTS"});assert.equal(f.envelopes.length,0);
});

test("only a separately approved existing branch update can publish an attached PR candidate",async t=>{
  const f=await fixture(t);f.flags.patch=true;const {work}=await f.start();
  const args={expectedHandoffId:work.handoffId,expectedTurnId:work.turnId,expectedSha:candidate};
  assert.equal(work.phase,"review");assert.equal(f.pushes(),0);
  for(const mode of ["preview","publish","managed-prepare","operator-publish","link-pr","followup-authorize"])
    await assert.rejects(f.run({mode,...args}),{code:"PR_ALREADY_TRACKED"});
  await assert.rejects(f.run({mode:"pr-followup",...args,operationId:randomUUID(),task:"next"}),{code:"FOLLOWUP_CONFLICT"});
  const view=(await f.run({mode:"preview-pr-update",...args})).preview;
  assert.equal(view.publisher,"alice");assert.equal(view.baseSha,head);assert.equal(f.pushes(),0);
  await assert.rejects(f.run({mode:"publish-pr-update",...args,approvalHash:"wrong"}),{code:"STALE_APPROVAL"});
  const options={mode:"publish-pr-update",...args,approvalHash:view.approvalHash};
  f.flags.lostPushReply=true;
  await assert.rejects(f.run(options),{code:"PUBLICATION_NETWORK"});
  assert.equal((await f.run(options)).work.phase,"published");
  assert.equal((await f.run(options)).work.prStatus.headSha,candidate);assert.equal(f.pushes(),1);
});

test("follow-up patches on an operator PR use the selected follow-up receipt, never the root turn or managed publication",async t=>{
  const f=await fixture(t), root=(await f.start()).work;
  const origin={expectedHandoffId:root.handoffId,expectedTurnId:root.turnId};
  f.flags.patch=true;
  const operationId=randomUUID();
  const {work}=await f.run({mode:"pr-followup",...origin,expectedSha:head,operationId,task:"Düzelt"});
  assert.equal(work.followups.at(-1).phase,"review");
  assert.equal(work.followups.at(-1).artifactOwnerHandoffId,root.handoffId);
  await assert.rejects(f.run({mode:"preview-pr-update",...origin,expectedSha:candidate}),{code:"STALE_CANDIDATE"});
  const args={...origin,expectedSha:candidate,operationId};
  const {preview}=await f.run({mode:"preview-pr-update",...args});
  assert.equal((await f.run({mode:"publish-pr-update",...args,approvalHash:preview.approvalHash})).work.followups.at(-1).publishedHead,candidate);
  assert.equal(f.pushes(),1);
});

test("a no-change PR reply with an empty patch releases the next task, retaining a previous unverified commit",async t=>{
  const f=await fixture(t);
  f.flags.reply={rawReplyText:"Testler bekliyor.", reported:{disposition:"blocked",summaryDelta:"Aday hazır.",candidateCommitSha:candidate}};
  const {work:root}=await f.start();
  const options={mode:"pr-followup",expectedSha:head,expectedHandoffId:root.handoffId,expectedTurnId:root.turnId,task:"Kontrol et"};
  const note="Yayın sahibi dalı güncellemeli.";
  const raw=["Sonraki adım: "+note,"Fark:",'~~~diff',"","~~~",""].join("\n");
  f.flags.reply={rawReplyText:raw,reported:{disposition:"completed",summaryDelta:"İncelendi."}};
  const first=(await f.run({...options,operationId:randomUUID()})).work;
  assert.equal(first.phase,"blocked");assert.equal(first.reportedCandidateSha,candidate);assert.equal(first.candidate,null);
  assert.equal(first.followups[0].phase,"answered");assert.equal(first.followups[0].recommendation,note);
  f.flags.reply.reported.disposition="blocked";
  const blocked=(await f.run({...options,operationId:randomUUID()})).work;
  const last=blocked.followups.at(-1);
  assert.equal(last.phase,"blocked");assert.equal(last.canContinueWithoutPatch,true);
  const file=roboWorkFile(f.root,repo,issue);
  for (const overwrite of [{candidate:{sha:candidate}}, {dispatchState:"uncertain"}, {managedPublication:{phase:"gate"}},
      {publicationIntent:{}},{updateIntent:{}},{reportedCandidateSha:candidate}]) {
    const guarded=structuredClone(blocked);
    Object.assign(guarded.followups.at(-1),overwrite);
    await atomicRecord(file,guarded);
    await assert.rejects(f.run({...options,operationId:randomUUID()}),{code:"FOLLOWUP_CONFLICT"});
  }
  await atomicRecord(file,blocked);
  f.flags.reply.reported.disposition="completed";
  const next={...options,operationId:randomUUID()};
  const advanced=(await f.run(next)).work;await f.run(next);
  assert.equal(advanced.followups.length,3);assert.equal(advanced.followups[1].phase,"blocked");
  assert.equal(advanced.reportedCandidateSha,candidate);assert.equal(f.envelopes.length,4);assert.equal(f.pushes(),0);
});

test("passive receipt hydration checks identities, preserves unrelated turns and never dispatches",async t=>{
  const f=await fixture(t);
  const {work:root}=await f.start();
  const options={mode:"pr-followup",expectedSha:head,expectedHandoffId:root.handoffId,expectedTurnId:root.turnId,task:"Kontrol et"};
  const {work}=await f.run({...options,operationId:randomUUID()});
  const last=work.followups[0], stub="Eksik yama";
  for(const entry of [work,last]) {
    delete entry.guidanceTurnId;
    Object.assign(entry,{phase:"blocked",message:stub,retryCandidate:true});
  }
  const file=roboWorkFile(f.root,repo,issue);
  await atomicRecord(file,work);
  const db=new DatabaseSync(f.dbPath);
  db.exec("CREATE TABLE handoff_sessions(request_id,target_id,remote_session_url,repo_id,pinned_base_commit_sha,handoff_id,mode,publisher_owner);"+
    "CREATE TABLE handoff_turns(handoff_id,turn_id,turn_number,dispatch_state,raw_reply_text,reported_json,observed_json,error_text,kind)");
  const putSession=db.prepare("INSERT INTO handoff_sessions VALUES(?,?,?,?,?,?,'implement','local')");
  const putTurn=db.prepare("INSERT INTO handoff_turns VALUES(?,?,1,'settled',?,?,NULL,NULL,'initial')");
  const note="Dal sahibi CI kontrolünü çalıştırmalı.";
  for(const entry of [work,last]) {
    putSession.run(entry.requestId,target,entry===work ? f.chat.sessionUrl : "wrong",repo,head,entry.handoffId);
    putTurn.run(entry.handoffId,entry.turnId,entry===work ? "Test sonuçları eksik." : ["**Sonraki adım:** "+note,'\x60\x60\x60diff','','\x60\x60\x60'].join("\n"),
      JSON.stringify(entry===work ? {disposition:"blocked",summaryDelta:"Test bekliyor.",candidateCommitSha:candidate} :
        {disposition:"completed",summaryDelta:"Kontrol bitti."}));
  }
  db.close();
  const read=()=>f.run({mode:"hydrate-guidance",expectedTurnId:work.turnId,expectedHandoffId:work.handoffId});
  const first=await read();assert.ok(first.changed);assert.equal(first.work.reportedCandidateSha,candidate);
  assert.equal(first.work.followups[0].phase,"blocked");assert.equal(first.work.followups[0].recommendation,undefined);
  const fix=new DatabaseSync(f.dbPath);fix.prepare("UPDATE handoff_sessions SET remote_session_url=? WHERE request_id=?").run(f.chat.sessionUrl,last.requestId);fix.close();
  const restored=await read();assert.ok(restored.changed);assert.equal(restored.work.updatedAt,work.updatedAt);
  assert.equal(restored.work.phase,"blocked");assert.equal(restored.work.followups[0].phase,"answered");
  assert.equal(restored.work.followups[0].recommendation,note);assert.equal(restored.work.followups[0].retryCandidate,false);
  assert.equal((await read()).changed,false);
  assert.equal(f.envelopes.length,2);assert.equal(f.pushes(),0);
  const repeated={...options,operationId:randomUUID(),task:"Onaylı yeni görev"};
  const moved=await f.run(repeated);await f.run(repeated);
  assert.equal(f.envelopes.length,3);assert.equal(moved.work.reportedCandidateSha,candidate);
});

test("confirmed correction uses its own previous candidate, latest main and exact task; repeat sends once",async t=>{
  const f=await fixture(t);
  f.row.base.sha="c".repeat(40);
  f.flags.reply={rawReplyText:"Testler bekliyor.",reported:{disposition:"blocked",summaryDelta:"Aday hazır.",candidateCommitSha:candidate}};
  const {work:root}=await f.start();
  const args={mode:"pr-followup",expectedHandoffId:root.handoffId,expectedTurnId:root.turnId,expectedSha:head};
  const {work}=await f.run({...args,operationId:randomUUID(),task:"Check"});
  const prev=work.followups.at(-1),operationId=randomUUID(),task="Rebuild against the selected base.";
  prev.localVerification={correctionDraft:{operationId,turnId:prev.turnId,sha:candidate,headSha:head,baseSha:f.row.base.sha,task}};
  await atomicRecord(roboWorkFile(f.root,repo,issue),work);
  const submit={...args,task,operationId,expectedCorrectionTurn:prev.turnId};
  await assert.rejects(f.run({...submit,task:"Different task"}),{code:"FOLLOWUP_CONFLICT"});
  f.row.base.sha="f".repeat(40);
  await assert.rejects(f.run(submit),{code:"FOLLOWUP_CONFLICT"});
  f.row.base.sha="c".repeat(40);
  const count=f.envelopes.length;
  await f.run(submit);await f.run(submit);
  assert.equal(f.envelopes.length,count+1);
  assert.equal(f.pushes(),0);
});

test("failed Oxlint opens a verified preview and sends one correction to the bound chat",async t=>{
  const f=await fixture(t);
  f.flags.reply={rawReplyText:"Aday hazır",reported:{disposition:"blocked",summaryDelta:"Test bekliyor.",candidateCommitSha:candidate}};
  const {work:root}=await f.start();
  const args={mode:"pr-followup",expectedHandoffId:root.handoffId,expectedTurnId:root.turnId,expectedSha:head};
  const {work}=await f.run({...args,operationId:randomUUID(),task:"Check"});
  const turn=work.followups.at(-1), checks=[];
  for(const [tool,exitCode,output] of [["vitest",0,"29 passed"],["oxlint",1,"max-lines: 731/700"]]) {
    const sha256=createHash("sha256").update(output).digest("hex"),log=tool+"-"+sha256.slice(0,16)+".log";
    await fs.writeFile(path.join(f.root,log),output);
    checks.push({exitCode,sha256,log});
  }
  const v=turn.localVerification={phase:"reported",requestId:"request",handoffId:"local",turnId:"test",
    sourceHandoffId:turn.handoffId,sourceTurnId:turn.turnId,candidateSha:candidate,
    independentTestRun:{candidateSha:candidate,checks}};
  const count=f.envelopes.length;
  const draft=await previewLintCorrection(f.root,work,turn,v);
  assert.match(draft.task,/max-lines: 731\/700/);
  v.correctionDraft=draft;
  assert.equal((await previewLintCorrection(f.root,work,turn,v)).operationId,draft.operationId);
  assert.equal(f.envelopes.length,count);
  const submit={...args,task:draft.task,operationId:draft.operationId,expectedCorrectionTurn:turn.turnId};
  v.independentTestRun.checks[1].exitCode=0;
  await atomicRecord(roboWorkFile(f.root,repo,issue),work);
  await assert.rejects(f.run(submit),{code:"FOLLOWUP_CONFLICT"});
  v.independentTestRun.checks[1].exitCode=1;
  await atomicRecord(roboWorkFile(f.root,repo,issue),work);
  const sent=await f.run(submit);
  await f.run(submit);
  assert.equal(sent.work.followups.at(-1).chatKey,turn.chatKey);
  assert.equal(sent.work.followups.at(-2).phase,"blocked");
  assert.equal(f.envelopes.length,count+1);
  assert.equal(f.envelopes.at(-1).requestedCapabilities.allowBranchPush,false);
  assert.equal(f.pushes(),0);
  await fs.writeFile(path.join(f.root,checks[1].log),"changed");
  await assert.rejects(previewLintCorrection(f.root,work,turn,v),/günlüğü değişti/);
});


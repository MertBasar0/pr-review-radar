import assert from "node:assert/strict";
import { test } from "node:test";
import { ActionArbitrator } from "../domain/action-arbitrator.ts";
import { WorkCase } from "../domain/work-case.ts";
import { OdakSahnesiSidecar } from "../rpc/sidecar-server.ts";
import { WorkCaseStore } from "../store/work-case-store.ts";
import { readHeadChecks } from "../store/legacy-state-reader.ts";
import { matchWorktreeForPr, verifyCheckout } from "../adapters/local-worktree-discovery.ts";

const sha = "a".repeat(40);
function makeCase() {
  return new WorkCase({repo:"test/radar", number:42, originKind:"pull_request", title:"Example",
    prFacts:{binding:{number:42,branch:"fix",author:"dev",url:"https://github.com/test/radar/pull/42"},
      state:"open", mergeState:"BLOCKED", headSha:sha}});
}
const arb = new ActionArbitrator();
test("F6.2 GitHub gate, workflow approval, pending, cancelled, failing and reviewed states stay distinct", () => {
  const work = makeCase();
  const pr = work.prFacts;
  const gate = {context:"openclaw/ci-gate",state:"FAILURE"};
  readHeadChecks(pr,[gate]);
  assert.equal(pr.ciState,"gate_failed");
  assert.equal(arb.projectView(work).verdict.stamp,"CI KAPISI");
  assert.equal(arb.projectView(work).primaryAction?.actionId,"open_pr");
  readHeadChecks(pr,[gate,{conclusion:"ACTION_REQUIRED",workflowName:"CI"},{conclusion:"ACTION_REQUIRED",workflowName:"CI"}]);
  assert.equal(pr.actionRequiredWorkflowCount,1);
  assert.equal(pr.ciState,"action_required");
  const view = arb.projectView(work);
  assert.equal(view.primaryAction?.actionId,"prepare_ci_approval_request");
  assert.equal(view.urgency,"waiting");
  assert.equal(view.responseStage.mode,"free_conversation");
  assert.match(view.responseStage.ciApprovalNote ?? "", /#42/);
  readHeadChecks(pr,[gate,{name:"test",conclusion:"FAILURE"}]);
  assert.equal(pr.ciState,"failing");
  assert.equal(pr.gateOnly,false);
  readHeadChecks(pr,[{status:"QUEUED"}]);
  assert.equal(arb.projectView(work).urgency,"waiting");
  readHeadChecks(pr,[{conclusion:"CANCELLED"},{state:"SUCCESS"}]);
  assert.equal(pr.ciState,"unknown");
  assert.doesNotMatch(arb.projectView(work).verdict.sentence,/tamam|geçti/);
  readHeadChecks(pr,[{conclusion:"SUCCESS"}]);
  assert.equal(arb.projectView(work).verdict.stamp,"BİRLEŞME ENGELLİ");
  pr.reviewDecision="REVIEW_REQUIRED";
  assert.equal(arb.projectView(work).verdict.stamp,"İNCELEME BEKLİYOR");
  assert.notEqual(arb.projectView(work).primaryAction?.actionId,"approve_publications");
});
test("F6.3 Exact branch overrides path and SHA matches, and is checked again at dispatch", async () => {
  const wt={branch:"other",worktreePath:"E:/issue-42",headSha:sha,isManagedHudWorktree:false};
  assert.equal(matchWorktreeForPr([wt],"fix",sha,42),null);
  const work=makeCase();
  Object.assign(work.gitFacts,{branch:"fix",candidateSha:sha,worktreePath:wt.worktreePath});
  const run=async (_:string,args:string[])=>({stdout:args.includes("branch") ? wt.branch :
    args.includes("HEAD") ? wt.headSha : wt.worktreePath,stderr:""});
  await assert.rejects(verifyCheckout(work,run),{code:"CHECKOUT_CHANGED"});
  wt.branch="fix";
  assert.equal(await verifyCheckout(work,run),sha);
  wt.headSha="b".repeat(40);
  await assert.rejects(verifyCheckout(work,run),{code:"CHECKOUT_CHANGED"});
});
test("F6.4 Same intent shares one result, competing request is busy, stale card cannot run",async()=>{
  const store=new WorkCaseStore(":memory:");
  try {
    const work=makeCase();
    store.upsertCase(work);
    const server=new OdakSahnesiSidecar(store,arb);
    const request=(id:number, intentId:string)=>server.handleRequest({jsonrpc:"2.0",id,method:"intent.dispatch",
      params:{intent:{intentId,caseKey:work.identity.caseKey,actionId:"claim_and_start_local",expectedPrHead:"old"}}});
    const [a,b,c]=await Promise.all([request(1,"one"),request(2,"one"),request(3,"two")]);
    assert.equal(a.error?.data?.errorCode,"STALE_CHECKOUT");
    assert.deepEqual(a.error,b.error);
    assert.equal(b.id,2);
    assert.equal(c.error?.data?.errorCode,"CASE_BUSY");
    assert.equal(store.getCase(work.identity.caseKey)?.turns.length,0);
  } finally {store.close();}
});

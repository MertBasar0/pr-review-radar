import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fetchTrackedPrSnapshot, observeChecks, diffTrackedEntry } from "../../../templates/pr-review-radar/workspace/scripts/watch-and-vet-engine.mjs";
import { boundPrs } from "../../../templates/pr-review-radar/workspace/scripts/watch-store.mjs";

const repo = "org/base";
const head = "a".repeat(40);
const pr = { number: 2, state: "OPEN", headRefOid: head, headRefName: "topic", reviewDecision: "CHANGES_REQUESTED", comments: [] };
const approval = { id: 1, head_sha: head, event: "pull_request", status: "completed", conclusion: "action_required", html_url: "https://github.com/org/base/actions/runs/1", head_branch: "topic" };
const check = (conclusion, name = "verify") => ({workflowName: "CI", name, conclusion, detailsUrl: "https://github.com/org/base/actions/runs/1/job/2"});

test("approval and failing check identities remain distinct across reruns and commits", () => {
  const stale = {...check("FAILURE"), completedAt:"2025-01-01T00:00:00Z"};
  const running = {...check(""), startedAt:"2025-01-02T00:00:00Z", completedAt:"0001-01-01T00:00:00Z", status:"IN_PROGRESS"};
  const input = {...pr, statusCheckRollup:[running, stale, check("ACTION_REQUIRED","app")]};
  const result = observeChecks(input, {workflow_runs:[approval, {...approval, id:2, head_sha:"b".repeat(40)}]});
  assert.equal(result.ciState,"approval_required");
  assert.equal(result.actionRequiredCount,1);
  assert.deepEqual(result.approvalRunUrls,[approval.html_url]);
  assert.deepEqual(result.failingChecks,[]);
  assert.deepEqual(result.failingCheckUrls,[]);
  assert.equal(observeChecks({...pr,statusCheckRollup:[running]}, {workflow_runs:[]}).ciState,"pending");
  const failure = observeChecks({...pr,statusCheckRollup:[check("FAILURE")]}, {workflow_runs:[approval]});
  assert.equal(failure.ciState,"failed");
  assert.deepEqual(failure.failingChecks,["verify"]);
  assert.deepEqual(failure.failingCheckUrls,[check("FAILURE").detailsUrl]);
  assert.equal(failure.actionRequiredCount,1);
});

test("an empty or incomplete snapshot cannot announce a green commit", () => {
  const green = {...pr,statusCheckRollup:[check("SUCCESS")]};
  assert.equal(observeChecks(pr, {workflow_runs:[]}).ciState,"unknown");
  assert.equal(observeChecks(green, null, [], "SUCCESS").ciState,"unknown");
  assert.equal(observeChecks(green, {workflow_runs:[]}, [], "FAILURE").ciState,"unknown");
  assert.equal(observeChecks(green, {workflow_runs:[]}, [], "SUCCESS").ciState,"passed");
});

const comment = (id, body) => ({id,body,url:"https://github.com/org/base/pull/2#discussion_r1",author:{login:"Maintainer"},updatedAt:"2025-01-03",originalCommit:{oid:head}});
const thread = (id, resolved = false, text = "please adjust") => ({
  id,isResolved:resolved,isOutdated:false,path:"a.ts",line:7,
  firstComment:{nodes:[comment("root"+id,text)]},lastComment:{nodes:[comment("reply"+id,"checked")]},
});
const gh = async args => args[0] === "pr" ? {...pr,statusCheckRollup:[check("SUCCESS")]} :
  args[1].includes("/commits?") ? [] : {workflow_runs:[],total_count:0};
const page = (threadRows, cursor) => ({repository:{pullRequest:{headRefOid:head,
  commits:{nodes:[{commit:{oid:head,statusCheckRollup:{state:"SUCCESS"}}}]},
  reviewThreads:{nodes:threadRows,pageInfo:{hasNextPage:!!cursor,endCursor:cursor}}}}});

test("review threads page by identity, detect edits on same SHA and retain resolution", async () => {
  async function read(text, resolved) {
    const gql = async (query,vars) => {
      assert.ok(query.startsWith("query"));
      return vars.after ? page([thread("two",resolved)], null) : page([thread("one",false,text)], "next");
    };
    return (await fetchTrackedPrSnapshot(repo,2,[],gh,gql)).snapshot;
  }
  const before = await read("before",false), after = await read("after",true);
  assert.equal(before.ciState,"passed");
  assert.equal(after.reviewThreadsComplete,true);
  assert.equal(after.reviewThreads.length,2);
  assert.equal(after.reviewThreads[0].author,"maintainer");
  assert.equal(after.reviewThreads[0].headSha,head);
  assert.equal(after.reviewThreads[0].latestReply.body,"checked");
  assert.notEqual(after.reviewThreads[0].revision,before.reviewThreads[0].revision);
  assert.ok(diffTrackedEntry(before,after,[],[],"me",[],"en").some(c=>c.includes("Review thread resolved")));
});

test("read failure is exposed, and a PR changing between GitHub calls must be sampled again", async () => {
  const partial = (await fetchTrackedPrSnapshot(repo,2,[],gh,async()=>{throw Error("network")})).snapshot;
  assert.equal(partial.reviewThreadsComplete,false);
  assert.equal(partial.ciState,"unknown");
  const race = page([],null);
  race.repository.pullRequest.headRefOid = "b".repeat(40);
  await assert.rejects(fetchTrackedPrSnapshot(repo,2,[],gh,async()=>race),/head changed/i);
});

test("published Robo card enrolls in PR watch even without a local handoff", async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(),"night-robo-watch-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const roboDir=path.join(dir,"robo-work");
  await mkdir(roboDir);
  await writeFile(path.join(roboDir,"org+base+1.json"),JSON.stringify({repo,prStatus:{number:2,url:"https://github.com/org/base/pull/2"}}));
  await writeFile(path.join(roboDir,"org+base+3.json"),JSON.stringify({repo,prStatus:{number:4,url:"https://github.com/org/other/pull/4"}}));
  assert.deepEqual(await boundPrs(dir,repo),[{kind:"pr",number:2,repo}]);
});

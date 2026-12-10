import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectPrScope } from "../scripts/robo-pr-scope.mjs";

function fixture() {
  const repo = "example/project", url = "https://github.com/" + repo + "/pull/9";
  const oldHead = "1".repeat(40), head = "2".repeat(40), base = "3".repeat(40), tree = "4".repeat(40);
  const proof = {repo, issueNumber:3, handoffId:"h", turnId:"t", number:9, baseSha:base, tree, files:["old","stable"], verifiedHeadSha:oldHead};
  const work = {repo,issueNumber:3,baseBranch:"main",baseSha:base,handoffId:"h",turnId:"t",
    candidate:{treeSha:tree,baseSha:base},prStatus:{number:9,url,headSha:head,roboProof:proof,author:"roboclaw-bot",authorId:309084314,fork:repo,branch:"feature"}};
  const opts = {expectedSha:head,expectedTurnId:"t",expectedHandoffId:"h"};
  const row = {number:9,html_url:url,draft:false,merged:false,state:"open",changed_files:3,
    user:{login:"roboclaw-bot",id:309084314},head:{ref:"feature",sha:head,repo:{full_name:repo}},base:{ref:"main",sha:base,repo:{full_name:repo}}};
  const compare = {base_commit:{sha:oldHead},merge_base_commit:{sha:oldHead},files:[{filename:"old"},{filename:"extra.test"}],
    commits:[{sha:head,author:{login:"roboclaw-bot"}}],total_commits:1};
  let reads = 0;
  async function get(endpoint) {
    if (endpoint.endsWith("/pulls/9")) {reads++; return structuredClone(row);}
    if (endpoint.includes("/git/commits/")) return {sha:head,tree:{sha:"5".repeat(40)}};
    if (endpoint.includes("/compare/")) return compare;
    if (endpoint.includes("/files?")) return ["old","stable","extra.test"].map(filename => ({filename}));
    throw new Error(endpoint);
  }
  return {work,opts,get,compare,row,reads:() => reads};
}
test("separates new paths in the PR from changed original paths since the verified publication", async () => {
  const f=fixture(), scope=await inspectPrScope(f.work,f.opts,f.get);
  assert.deepEqual(scope.added,["extra.test"]);
  assert.deepEqual(scope.removed,[]);
  assert.deepEqual(scope.changedOriginal,["old"]);
  assert.equal(scope.commits[0].author,"roboclaw-bot");
  assert.equal(scope.historyComplete,true);
});
test("never presents a changed head as the inspected scope or a divergent branch as direct history", async () => {
  const f=fixture();
  f.compare.merge_base_commit.sha="9".repeat(40);
  const scope=await inspectPrScope(f.work,f.opts,f.get);
  assert.equal(scope.direct,false);
  assert.deepEqual(scope.changedOriginal,[]);
  await assert.rejects(inspectPrScope(f.work,f.opts,async endpoint=>{
    const value=await f.get(endpoint);
    if(endpoint.includes("/files?")) f.row.head.sha="9".repeat(40);
    return value;
  }),{code:"STALE_SCOPE"});
});

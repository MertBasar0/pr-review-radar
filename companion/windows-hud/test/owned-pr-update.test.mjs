import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { candidateGitDir } from "../scripts/robo-work-publication.mjs";
import { previewOwnedPrUpdate, publishOwnedPrUpdate } from "../scripts/owned-pr-update.mjs";
import { compareCandidate } from "../scripts/tested-pr-update.mjs";

const run = promisify(execFile);
const git = async (...args) => (await run("git", ["-c", "core.longpaths=true", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", ...args], {
  env:{...process.env, GIT_AUTHOR_NAME:"Test", GIT_AUTHOR_EMAIL:"test@example.invalid",
    GIT_COMMITTER_NAME:"Test", GIT_COMMITTER_EMAIL:"test@example.invalid", GIT_TERMINAL_PROMPT:"0"}
})).stdout;

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), "hud-existing-pr-"));
  t.after(() => rm(root, {recursive:true, force:true, maxRetries:3}));
  const remote = path.join(root, "remote.git");
  const b = {repo:"up/repo", number:12, url:"https://github.com/up/repo/pull/12", author:"me", authorId:17,
    fork:"me/repo", branch:"fix/one", base:"main"};
  const work = {repo:b.repo, issueNumber:b.number, originKind:"pull_request", prBinding:b, handoffId:"handoff1", turnId:"turn1"};
  const dir = candidateGitDir(root, work);
  await mkdir(path.dirname(dir), {recursive:true});
  await git("init", "--bare", dir);
  await git("init", "--bare", remote);
  const tree = (await git("-C", dir, "write-tree")).trim();
  const commit = async (message, parent) => (await git("-C", dir, "commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", message)).trim();
  const old = await commit("old");
  work.baseSha = old;
  work.candidate = {baseSha:old, sha:await commit("reviewed", old), treeSha:tree};
  const ref = "refs/heads/fix/one";
  await git("-C", dir, "push", remote, old + ":" + ref);
  const tip = async () => (await git("-C", remote, "rev-parse", ref)).trim();
  const pr = {...b, state:"open", headSha:old};
  const githubGet = async endpoint => {
    if (endpoint === "user") return {id:17, login:"me"};
    assert.equal(endpoint, "repos/me/repo");
    return {full_name:"me/repo", permissions:{push:true}};
  };
  const io = {git:async args => {
    // Only the transport is redirected. Git's ancestry and lease checks run against a real bare server.
    if (!args.includes("push") && !args.includes("ls-remote")) return git(...args);
    return git(...args.map(arg => arg === "radar-owned-pr" ? remote : arg));
  }};
  return {options:{root, work, candidateWork:work, pr, githubGet, io}, tip, old, remote, dir, ref, commit};
}

test("owner approval fast-forwards only the existing PR ref and a retry reconciles the original receipt", async t => {
  const f = await fixture(t);
  const {work, pr} = f.options;
  const view = await previewOwnedPrUpdate(f.options);
  assert.equal(view.identity, "me");
  assert.equal(await f.tip(), f.old);
  await assert.rejects(publishOwnedPrUpdate({...f.options, approvalHash:"invalid"}), {code:"STALE_APPROVAL"});
  work.updateIntent = {approvalHash:view.approvalHash};
  assert.equal((await publishOwnedPrUpdate({...f.options, approvalHash:view.approvalHash})).pushed, true);
  assert.equal(await f.tip(), work.candidate.sha);
  pr.headSha = work.candidate.sha;
  assert.equal((await publishOwnedPrUpdate({...f.options, approvalHash:view.approvalHash})).alreadyPublished, true);
  assert.equal((await git("-C",f.remote,"for-each-ref","--format=%(refname)")).trim(), f.ref);
});

test("a different viewer, altered destination or missing fork permission cannot approve a PR update", async t => {
  const {options, old, tip} = await fixture(t);
  await assert.rejects(previewOwnedPrUpdate({...options, githubGet:async () => ({id:18,login:"other"})}), {code:"NO_PUSH_ACCESS"});
  await assert.rejects(previewOwnedPrUpdate({...options, githubGet:async endpoint => endpoint === "user"
    ? {id:17,login:"me"} : {full_name:"me/repo",permissions:{push:false}}}), {code:"NO_PUSH_ACCESS"});
  await assert.rejects(previewOwnedPrUpdate({...options, pr:{...options.pr, branch:"other"}}), {code:"PR_STATUS_CONFLICT"});
  assert.equal(await tip(), old);
});

test("a concurrent commit between validation and push survives the compare-and-swap", async t => {
  const f = await fixture(t);
  const view = await previewOwnedPrUpdate(f.options);
  const later = await f.commit("someone else's update", f.old);
  const io = {git:async args => {
    if (args.includes("push")) await git("-C", f.dir, "push", f.remote, later + ":" + f.ref);
    return f.options.io.git(args);
  }};
  await assert.rejects(publishOwnedPrUpdate({...f.options, io, approvalHash:view.approvalHash}));
  assert.equal(await f.tip(), later);
});

test("tested merge approval binds the upstream SHA and publishes the exact fast-forward only on approval", async t=>{
  const f=await fixture(t),{work,pr}=f.options;
  const first=work.candidate.sha,tree=work.candidate.treeSha,up=await f.commit("upstream",f.old);
  work.candidate.sha=(await git("-C",f.dir,"commit-tree",tree,"-p",first,"-p",up,"-m","merge")).trim();
  pr.baseSha=up;
  const options={...f.options,testedMerge:{gitDir:f.dir,parents:[first,up],main:up,proof:"tested"}};
  const view=await previewOwnedPrUpdate(options);
  assert.equal(await f.tip(),f.old);
  await assert.rejects(publishOwnedPrUpdate({...options,approvalHash:"stale"}),{code:"STALE_APPROVAL"});
  await assert.rejects(publishOwnedPrUpdate({...options,pr:{...pr,baseSha:f.old},approvalHash:view.approvalHash}));
  assert.equal(await f.tip(),f.old);
  await publishOwnedPrUpdate({...options,approvalHash:view.approvalHash});
  assert.equal(await f.tip(),work.candidate.sha);
});

test("candidate compatibility distinguishes missing history, conflicts and unknown Git failures",async()=>{
  const upstream="a".repeat(40),sha="b".repeat(40),pr={base:"main",baseSha:"c".repeat(40)};
  const run=(status,git)=>compareCandidate({upstream,sha,pr,repo:"up/repo",gitDir:"repo",git,
    get:async()=>({status,behind_by:1974,merge_base_commit:{sha:upstream}})});
  assert.match((await run("behind",()=>assert.fail())).reason,/1974/);
  assert.equal((await run("diverged",()=>assert.fail())).clean,false);
  assert.equal((await run("ahead",async()=>"")).clean,true);
  const fail=(code,stdout)=>async(dir,op)=>{if(op==="merge-tree")throw Object.assign(new Error("git"),{code,stdout});};
  assert.equal((await run("ahead",fail(1,sha+"\nconflict"))).clean,false);
  await assert.rejects(run("ahead",fail(128,"")));
});

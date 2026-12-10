import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { roboWork } from "../scripts/robo-work.mjs";
import { readWorkPrStatus } from "../scripts/robo-pr-status.mjs";
import { atomicRecord } from "../scripts/state-files.mjs";

const repo = "owner/upstream", issue = 123, target = "robo-123", baseSha = "a".repeat(40);
const start = () => ({ mode: "start", target, operationId: randomUUID(), task: "İlgili testi çalıştır." });
const revise = () => ({ mode: "revise", operationId: randomUUID(), expectedHandoffId: "h", expectedTurnId: "t1", task: "Eksik dosyayı ekle." });

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-work-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const flags = {}, calls = { starts: 0, revisions: 0, previews: 0, publishes: 0, opens: 0, closes: 0, attaches: 0 };
  const chat = { targetId: target, transport: "browser", agentId: "roboclaw", sessionUrl: "https://team.example/chat/roboclaw/123" };
  let record;
  function result(n, dispatchState = "settled") {
    return {
      targetId: target, handoffId: "h", turnId: "t" + n, turnNumber: n, dispatchState, lifecycleStatus: dispatchState === "settled" ? "settled" : "running",
      // Ordinary local publisher candidate, absent on GitHub by design.
      observed: { reconciledPrState: "uncertain_in_flight", reachableRefVerified: false },
      rawReplyText: "remote patch", reported: {
        summaryDelta: "Dosya düzeltildi " + n, disposition: "completed", blockers: [],
        claimedChecks: [{ command: "npm test", exitCode: 1, environment: "linux" }, { command: "manual check" }]
      }
    };
  }
  const service = {
    preflight({ targetId }) { calls.preflights = (calls.preflights || 0) + 1; return { targetId, browserReady: true, authReady: true, transport: "browser" }; },
    startHandoff(input) {
      calls.starts++; calls.initial = input;
      if (flags.busy) throw Object.assign(Error(typeof flags.busy === "string" ? flags.busy : "busy"), { code: "BUSY_ACTIVE_TURN" });
      const handoffId = calls.starts === 1 ? "h" : "h" + calls.starts;
      record = { session: { repoId: repo, targetId: target, handoffId, remoteSessionUrl:chat.sessionUrl, requestId: input.envelope.requestId }, turn: { turnId: "t1", turnNumber: 1, idempotencyKey:"fixture-turn-key" } };
      if (flags.drop) throw Error("client lost response");
      return { ...result(1, flags.phase), handoffId };
    },
    continueHandoff(input) {
      calls.revisions++; assert.equal(input.handoffId, "h"); assert.equal(input.intent, "counter_evidence_or_followup");
      record.turn = { turnId: "t2", turnNumber: 2, promptText: "Handoff\n\n" + input.message };
      if (flags.drop) throw Error("client lost response");
      return result(2);
    },
    inspectHandoff(input) {
      assert.deepEqual(input, { handoffId: "h", expectedTurnId: record.turn.turnId });
      return result(record.turn.turnNumber, flags.inspected);
    },
    async attachHandoff(input) {
      calls.attaches++;
      assert.equal(input.handoffId,"h"); assert.equal(input.expectedTurnId,record.turn.turnId);
      if (flags.hold) { flags.hold.started(); await flags.hold.released; }
      return result(record.turn.turnNumber);
    },
    close() { calls.closes++; },
  };
  const publication = {
    prepareCandidate({ work }) { if (flags.badPatch) throw Error("Tree mismatch"); return { sha: String(work.turnNumber).repeat(40), treeSha: "c".repeat(40), files: ["index.js"], diff: "..." }; },
    previewWorkPublication({ work, action }) { calls.previews++; return { ok: true, approvalHash: action + "-" + work.turnId }; },
    publishWork({ work, action }) {
      calls.publishes++;
      if (flags.ambiguous) throw Error("Lost reply after network operation");
      return {
        ok: true, action, sha: work.candidate.sha, branch: "radar-123", fork: "me/upstream", pushed: true,
        ...(action === "pr" ? { prNumber: 42, prUrl: "https://github.com/owner/upstream/pull/42" } : {})
      };
    },
  };
  const deps = {
    root, runtime: {
      targets: { [target]: chat, local: { targetId: "local", transport: "acp" } }, storeKey: "s",
      readActiveRoboTurns: async () => [],
      observeWorkTurn: async () => flags.receipt || {state:"absent",unsent:true},
      open() { calls.opens++; return { service, recorded: () => flags.lostJournal ? null : record }; }
    },
    readBase: async () => ({ baseSha, baseBranch: "trunk" }), publication,
    issueCheck: async (_, number) => ({
      ok: !flags.claimed, reason: flags.claimed ? "Already claimed" : undefined, issue: {
        number, title: "startup", url: "https://github.com/" + repo + (flags.pr ? "/pull/" : "/issues/") + number, state: flags.closed ? "CLOSED" : "OPEN"
      }
    })
  };
  return { root, deps, flags, calls, chat, run: options => roboWork({ repo, issue, ...options }, deps) };
}
function decision(work, action, mode, approvalHash) {
  return { mode, action, approvalHash, expectedSha: work.candidate.sha, expectedHandoffId: work.handoffId, expectedTurnId: work.turnId };
}

test("a finished issue leaves its saved Robo chat available for a separate issue and handoff", async t => {
  const { run, calls } = await fixture(t);
  const first = (await run({ ...start(), issue: 205438 })).work;
  const inspection = (await run({ mode: "inspect-target", issue: 206938, target })).reuse;
  assert.equal(inspection.state, "available");
  assert.equal(calls.preflights, 1);
  const second = (await run({ ...start(), issue: 206938 })).work;
  assert.equal(first.phase, "review");
  assert.equal(second.phase, "review");
  assert.equal(second.targetId, first.targetId);
  assert.equal(second.chatKey, first.chatKey);
  assert.notEqual(second.requestId, first.requestId);
  assert.notEqual(second.handoffId, first.handoffId);
  assert.equal(calls.starts, 2);
  assert.deepEqual((await run({ mode: "status", issue: 205438 })).work, first);
});

test("a prior uncertain turn is identified before opening Chrome or registering a new issue", async t => {
  const { run, deps, calls, root } = await fixture(t);
  deps.runtime.readActiveRoboTurns = async () => [{
    repo, targetId: target, handoffId: "old", turnId: "t2", turnKey: "old-key", requestId: "radar-work-prev",
    title: repo + "#205438 · previous issue", publisher: "local", mode: "implement", kind: "continue",
    dispatchState: "uncertain", prState: "none"
  }];
  await atomicRecord(path.join(root, "state", "robo-work", "owner+upstream+205438.json"), {
    repo, issueNumber: 205438, targetId: target, storeKey: "s", requestId: "radar-work-prev", phase: "uncertain",
    handoffId: "old", turnId: "t2"
  });
  await assert.rejects(run({ ...start(), issue: 206938 }), err => {
    assert.equal(err.code, "ROBO_CHAT_HELD");
    assert.equal(err.reuse.previousIssue, 205438);
    assert.equal(err.reuse.targetId, target);
    return true;
  });
  assert.equal(calls.opens, 0);
  assert.equal(calls.starts, 0);
  assert.equal((await run({ mode: "status", issue: 206938 })).work, null);
});

test("a manual draft and an answering Robo each get a distinct start error", async t => {
  for (const [busy, code] of [
    ["The chat has a draft. Leave the composer empty before starting a turn.", "ROBO_BROWSER_DRAFT"],
    ["Robo is already responding in the configured chat.", "ROBO_BROWSER_RESPONDING"]
  ]) {
    const { flags, run } = await fixture(t);
    flags.busy = busy;
    await assert.rejects(run(start()), {code});
    assert.equal((await run({ mode: "status" })).work, null);
  }
});

test("the first launch time survives preflight, replay and revision", async t => {
  const { run } = await fixture(t);
  const first = { ...start(), requestedAt: "2026-01-02T10:07:26.273+03:00" };
  const { work } = await run(first);
  assert.equal(work.requestedAt, "2026-01-02T07:07:26.273Z");
  assert.notEqual(work.requestedAt, work.createdAt);
  for (const operation of [{ ...first, requestedAt: "2026-01-03T12:00:00Z" }, revise()]) {
    assert.equal((await run(operation)).work.requestedAt, work.requestedAt);
  }
});

test("opens only the saved Robo chat and never dispatches another turn", async t => {
  const { run, deps, calls, chat } = await fixture(t);
  await run(start());
  const opened = [];
  deps.runtime.openChat = async target => opened.push(target);
  deps.runtime.open = () => { throw Error("No new bridge instance expected"); };
  const req = { expectedHandoffId: "h", mode: "chat" };
  assert.equal((await run(req)).sessionUrl, chat.sessionUrl);
  assert.equal(opened.length, 0);
  await assert.rejects(run({ ...req, mode: "open-chat", expectedHandoffId: "stale" }), { code: "STALE_HANDOFF" });
  await run({ ...req, mode: "open-chat" });
  assert.deepEqual(opened, [chat]);
  chat.sessionUrl += "-different";
  await assert.rejects(run({ ...req, mode: "open-chat" }), { code: "TARGET_CHANGED" });
  assert.equal(opened.length, 1);
  assert.equal(calls.starts, 1);
});

test("published cards observe the exact PR, follow its replacement, and keep the original approval", async t => {
  const { run, deps, calls } = await fixture(t);
  let { work } = await run(start());
  ({ work } = await run(decision(work, "push", "publish", "push-t1")));
  const req = { mode: "pr-status", expectedHandoffId: "h" };
  const numbers = new Map(), list = [];
  const status = (n, author = "operator") => ({
    number: n, html_url: "https://github.com/" + repo + "/pull/" + n, user: { login: author },
    state: "open", merged: false, draft: true, head: { sha: work.candidate.sha, repo: { full_name: "me/upstream" }, ref: "radar-123" },
    base: { repo: { full_name: repo }, ref: "trunk" },
  });
  deps.githubGet = async endpoint => {
    const path = "repos/" + repo + "/pulls";
    if (endpoint.startsWith(path + "?")) {
      const params = new URLSearchParams(endpoint.split("?")[1]);
      assert.equal(params.get("head"), "me:radar-123"); assert.equal(params.get("base"), "trunk");
      assert.equal(params.get("state"), "open");
      return list;
    }
    assert.ok(endpoint.startsWith(path + "/")); return numbers.get(Number(endpoint.split("/").at(-1)));
  };
  let inspected = await run(req);
  assert.equal(inspected.prStatus, null);
  assert.ok(Date.parse(inspected.work.prCheckedAt));
  ({ work } = await run(decision(work, "pr", "publish", "pr-t1")));
  const receipt = structuredClone(work.publication);
  const first = status(42);
  numbers.set(42, first);
  inspected = await run(req);
  assert.deepEqual([inspected.prStatus.state, inspected.prStatus.author, inspected.prStatus.draft], ["open", "operator", true]);
  assert.equal(inspected.prStatus.changedFiles, undefined);
  for (const mergeable of [false, true, null]) {
    first.mergeable = mergeable;
    assert.equal((await run(req)).prStatus.mergeable, mergeable);
    assert.equal((await run({ mode: "status" })).work.prStatus.mergeable, mergeable);
  }
  await assert.rejects(run({ ...req, expectedHandoffId: "another" }), { code: "STALE_HANDOFF" });
  await assert.rejects(run({ ...req, prNumber: 44, author: "robo" }), { code: "PR_STATUS_CONFLICT" });
  first.state = "closed";
  const replacement = status(43, "robo");
  numbers.set(43, replacement); list.push({ number: 43 });
  inspected = await run(req);
  assert.equal(inspected.prStatus.number, 43);
  assert.equal(inspected.prStatus.author, "robo");
  assert.deepEqual(inspected.work.publication, receipt);
  assert.deepEqual((await run({ mode: "status" })).work.prStatus, inspected.prStatus);
  replacement.head.sha = "d".repeat(40); replacement.draft = false;
  assert.equal((await run(req)).prStatus.approvedHead, false);
  replacement.merged = true; replacement.state = "closed";
  assert.equal((await run(req)).prStatus.state, "merged");
  await assert.rejects(run(decision(work, "pr", "publish", "pr-t1")), { code: "PR_ALREADY_TRACKED" });
  assert.equal(calls.publishes, 2);
});

test("a replacement on another fork requires the expected author, reviewed head, base and closed original", async t => {
  const { run, deps } = await fixture(t);
  let { work } = await run(start());
  ({ work } = await run(decision(work, "push", "publish", "push-t1")));
  ({ work } = await run(decision(work, "pr", "publish", "pr-t1")));
  const req = { mode: "pr-status", expectedHandoffId: "h", prNumber: 55, author: "Robo" };
  const old = {
    number: 42, html_url: work.publication.prUrl, state: "closed", merged: false, draft: true, user: { login: "me" },
    base: { repo: { full_name: repo }, ref: "trunk" },
    head: { ref: work.publication.branch, sha: work.candidate.sha, repo: { full_name: work.publication.fork } },
  };
  const next = structuredClone(old);
  Object.assign(next, { number: 55, html_url: old.html_url.replace("/42", "/55"), state: "open", user: { login: "robo" } });
  next.head.repo.full_name = "robo/upstream"; next.head.ref = "reviewed";
  deps.githubGet = async endpoint => ({ 42: old, 55: next })[endpoint.split("/").at(-1)];
  await assert.rejects(run({ ...req, author: "unrelated" }), { code: "PR_STATUS_CONFLICT" });
  next.head.sha = "c".repeat(40);
  await assert.rejects(run(req), { code: "PR_STATUS_CONFLICT" });
  next.head.sha = work.candidate.sha;
  next.base.ref = "elsewhere";
  await assert.rejects(run(req), { code: "PR_STATUS_CONFLICT" });
  next.base.ref = old.base.ref;
  const { prStatus } = await run(req);
  assert.equal(prStatus.url, next.html_url); assert.equal(prStatus.author, "robo");
  next.head.ref = "wrong";
  await assert.rejects(run({ mode: "pr-status", expectedHandoffId: "h" }), { code: "PR_STATUS_CONFLICT" });
  assert.deepEqual((await run({ mode: "status" })).work.prStatus, prStatus);
});

test("explicit tree approval pins the draft author ID and both Git trees, then tracks file drift", async t => {
  const { run, deps } = await fixture(t);
  let { work } = await run(start());
  ({ work } = await run(decision(work, "push", "publish", "push-t1")));
  ({ work } = await run(decision(work, "pr", "publish", "pr-t1")));
  const receipt = structuredClone(work.publication);
  const refresh = { mode: "pr-status", expectedHandoffId: "h" };
  const link = { ...refresh, prNumber: 56, author: "roboclaw-bot", authorId: "309084314", expectedTree: work.candidate.treeSha };
  const old = {
    number: 42, html_url: receipt.prUrl, state: "closed", merged: false, draft: true, user: { login: "operator", id: 5 },
    head: { ref: receipt.branch, sha: receipt.sha, repo: { full_name: receipt.fork } },
    base: { ref: "trunk", repo: { full_name: repo } }
  };
  const next = { ...old, number: 56, html_url: old.html_url.replace("/42", "/56"), state: "open", changed_files: 28, user: { login: link.author, id: Number(link.authorId) },
    head: { repo: { full_name: "bot/upstream" }, ref: "managed", sha: "d".repeat(40) } };
  const sourceCommit = { sha: receipt.sha, tree: { sha: link.expectedTree } };
  const publishedCommit = { sha: next.head.sha, tree: { sha: link.expectedTree } };
  const records = new Map([
    ["repos/" + repo + "/pulls/42", old], ["repos/" + repo + "/pulls/56", next],
    ["repos/" + receipt.fork + "/git/commits/" + receipt.sha, sourceCommit],
    ["repos/bot/upstream/git/commits/" + next.head.sha, publishedCommit]
  ]);
  deps.githubGet = async key => { assert.ok(records.has(key), key); return records.get(key); };
  const reject = args => assert.rejects(run(args), { code: "PR_STATUS_CONFLICT" });
  await reject({ ...link, authorId: undefined }); await reject({ ...link, expectedTree: undefined });
  await reject({ ...link, authorId: "1" }); await reject({ ...link, author: "other" });
  next.draft = false; await reject(link); next.draft = true;
  old.state = "open"; await reject(link); old.state = "closed";
  sourceCommit.tree.sha = "0".repeat(40); await reject(link); sourceCommit.tree.sha = link.expectedTree;
  publishedCommit.sha = receipt.sha; await reject(link); publishedCommit.sha = next.head.sha;
  publishedCommit.tree.sha = "e".repeat(40); await reject(link); publishedCommit.tree.sha = link.expectedTree;
  assert.equal((await run({ mode: "status" })).work.prStatus, undefined);
  const { prStatus, work: linked } = await run(link);
  assert.deepEqual(linked.publication, receipt);
  assert.equal(prStatus.approvedHead, false); assert.equal(prStatus.approvedTree, true);
  assert.equal(prStatus.headTreeSha, link.expectedTree); assert.equal(prStatus.authorId, 309084314);
  assert.equal(prStatus.changedFiles, 28);
  next.user.id = 99; await reject(refresh); next.user.id = 309084314;
  assert.deepEqual((await run({ mode: "status" })).work.prStatus, prStatus);
  next.head.sha = "f".repeat(40); next.draft = false; next.changed_files = 0;
  records.set("repos/bot/upstream/git/commits/" + next.head.sha, { sha: next.head.sha, tree: { sha: "0".repeat(40) } });
  const drift = (await run(refresh)).prStatus;
  assert.equal(drift.approvedTree, false); assert.equal(drift.draft, false);
  assert.equal(drift.changedFiles, 0);
  next.state = "closed";
  assert.equal((await run(refresh)).prStatus.state, "closed");
});

test("patch approval compares Git blob IDs and modes across real bases and expires on a changed PR comparison", async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "radar-proof-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const git = async (...args) => (await promisify(execFile)("git", ["-C", dir, "-c", "core.autocrlf=false",
    "-c", "core.hooksPath=/dev/null", "-c", "user.name=test", "-c", "user.email=test@local", ...args])).stdout.trim();
  const edit = async (name, data) => fs.writeFile(path.join(dir, name), data);
  const commit = async title => { await git("commit", "-qm", title); return git("rev-parse", "HEAD"); };
  await git("init", "-qb", "main");
  await edit("a", "old a\n"); await edit("b", "old b\n"); await git("add", "--all");
  const base = await commit("base");
  async function fix() {
    await edit("a", "approved a\n"); await edit("b", "approved b\n"); await git("add", "a", "b");
    return commit("two files");
  }
  const approved = await fix(), tree = await git("rev-parse", "HEAD^{tree}");
  await git("switch", "-qc", "updated", base); await edit("other", "unrelated base change"); await git("add", "other");
  const newBase = await commit("base advanced");
  const newHead = await fix(), newTree = await git("rev-parse", "HEAD^{tree}");
  await git("update-index", "--chmod=+x", "a");
  const modeChangedHead = await commit("chmod a");
  await git("switch", "-qc", "wrong-base", newBase); await edit("b", "different before image\n"); await git("add", "b");
  const alteredBase = await commit("different starting b");
  const fork = "robo/upstream", number = 52, author = "roboclaw-bot", authorId = 309084314, branch = "work";
  const work = { repo, baseBranch: "main", baseSha: base, candidate: {sha: approved, files: ["a","b"], treeSha:tree},
    publication: {pushed: true, sha: approved, prNumber:42, prUrl:"https://github.com/" + repo + "/pull/42", fork:"me/upstream", branch:"old"},
    prStatus: { number, fork, branch, author, authorId, headTreeSha: tree } };
  const row = { number, html_url:"https://github.com/" + repo + "/pull/" + number, head:{sha:newHead, repo:{full_name:fork}, ref:branch},
    base:{repo:{full_name:repo},ref:"main",sha:newBase}, user:{id:authorId,login:author},state:"open",merged:false,draft:true,changed_files:2 };
  let mergeBase = newBase;
  const get = async key => {
    if (key === "repos/" + repo + "/pulls/" + number) return row;
    if (key === "repos/" + repo + "/compare/" + row.base.sha + "..." + row.head.sha + "?per_page=1")
      return {base_commit:{sha:row.base.sha},merge_base_commit:{sha:mergeBase}};
    if (key === "repos/" + fork + "/git/commits/" + row.head.sha)
      return {sha:row.head.sha,tree:{sha:await git("rev-parse", row.head.sha + "^{tree}")}};
    assert.fail("Unexpected " + key);
  };
  const options = { prNumber:number,author,authorId,verifyPatchHead:newHead,patchRepo:dir };
  const verify = opts => readWorkPrStatus(work, opts, get);
  const rejected = opts => assert.rejects(verify(opts), {code:"PR_STATUS_CONFLICT"});
  const initial = await verify({});
  assert.equal(initial.status.approvedPatch, undefined);
  await rejected({...options, authorId:4}); await rejected({...options, verifyPatchHead:approved});
  row.changed_files=3; await rejected(options); row.changed_files=2;
  mergeBase=alteredBase; await rejected(options); mergeBase=newBase;
  row.head.sha=modeChangedHead; await rejected({...options,verifyPatchHead:modeChangedHead}); row.head.sha=newHead;
  row.draft=false;
  row.state="closed"; await rejected(options); row.state="open";
  await rejected({...options, prNumber:999});
  const {status} = await verify(options);
  assert.equal(status.draft,false); assert.equal(status.headTreeSha,newTree); assert.equal(status.approvedTree,false); assert.equal(status.approvedPatch,true);
  assert.deepEqual(status.patchProof.files,["a","b"]); assert.match(status.patchProof.rawDiffSha256,/^[0-9a-f]{64}$/);
  work.prStatus=status;
  row.base.sha="e".repeat(40);
  assert.equal((await verify({})).status.approvedPatch,true);
  mergeBase=alteredBase; assert.equal((await verify({})).status.approvedPatch,false);
  mergeBase=newBase; row.head.sha=modeChangedHead; assert.equal((await verify({})).status.approvedPatch,false);
});

test("Robo receives a pinned local-only editing contract and the card preserves failed and unreported test results", async t => {
  const { run, calls } = await fixture(t);
  const initial = start();
  const { work } = await run(initial);
  const envelope = calls.initial.envelope;
  assert.equal(envelope.publisherOwner, "local"); assert.equal(envelope.mode, "implement");
  assert.deepEqual(envelope.requestedCapabilities, { allowCodeEdit: true, allowBranchPush: false, allowManagedPublishStage: false });
  assert.equal(envelope.gitContext.pinnedBaseCommitSha, baseSha); assert.ok(!envelope.gitContext.localRepoPath);
  assert.match(envelope.outcome, /robo-tree/); assert.equal(work.phase, "review"); assert.equal(work.baseBranch, "trunk");
  assert.equal(work.checks[0].exitCode, 1); assert.equal(work.checks[1].exitCode, undefined);
  assert.equal((await run(initial)).work.candidate.sha, work.candidate.sha);
  assert.equal((await run({ mode: "refresh" })).work.turnNumber, 1);
  assert.equal(calls.starts, 1); assert.equal(calls.publishes, 0);
});

test("start pins the configured slash branch exactly and otherwise uses the remote default HEAD", async t => {
  const configured = await fixture(t);
  const fallback = await fixture(t);
  const invalid = await fixture(t);
  for (const f of [configured, fallback, invalid]) delete f.deps.readBase;
  const local = path.join(configured.root, "upstream");
  const git = async (...args) => (await promisify(execFile)("git",
    ["-c", "core.hooksPath=/dev/null", "-c", "user.email=test@localhost", "-c", "user.name=Test", ...args],
    { windowsHide: true })).stdout.trim();
  await git("init", "-q", "-b", "main", local);
  await git("-C", local, "commit", "--allow-empty", "-qm", "main");
  const mainSha = await git("-C", local, "rev-parse", "HEAD");
  await git("-C", local, "switch", "-qc", "release/v2");
  await git("-C", local, "commit", "--allow-empty", "-qm", "release");
  const releaseSha = await git("-C", local, "rev-parse", "HEAD");
  await git("-C", local, "switch", "-q", "main");

  // The production lookup runs against this local repository. Git rejects any network transport.
  const windows = process.platform === "win32";
  const transport = windows ? "ext::git.exe %s " + local.replaceAll("\\","/").replaceAll("%","%%").replaceAll(" ","% ") : local;
  const vars = { GIT_CONFIG_COUNT:"1", GIT_CONFIG_KEY_0:"url." + transport + ".insteadOf",
    GIT_CONFIG_VALUE_0:"https://github.com/" + repo + ".git", GIT_ALLOW_PROTOCOL:windows ? "ext" : "file" };
  for (const [key, value] of Object.entries(vars)) {
    const prior = process.env[key];
    process.env[key] = value;
    t.after(() => { if (prior == null) delete process.env[key]; else process.env[key] = prior; });
  }
  const config = (f, branch) => atomicRecord(path.join(f.root,"state","config.json"), { handoff:{ baseBranch:branch } });
  await config(configured, "release/v2");
  const a = (await configured.run(start())).work;
  const b = (await fallback.run(start())).work;
  assert.deepEqual([a.baseBranch, a.baseSha, configured.calls.initial.envelope.gitContext.pinnedBaseCommitSha],
    ["release/v2", releaseSha, releaseSha]);
  assert.deepEqual([b.baseBranch, b.baseSha], ["main", mainSha]);
  for (const branch of ["release/*", "unavailable"]) {
    await config(invalid, branch);
    await assert.rejects(invalid.run(start()), {code:"NO_BASE"});
  }
  assert.equal(invalid.calls.starts, 0);
});

test("PR numbers, closed or claimed issues, local primary work, conflicting operation IDs and missing targets cannot dispatch", async t => {
  const { run, root, calls, flags } = await fixture(t);
  for (const key of ["pr", "closed", "claimed"]) {
    flags[key] = true; await assert.rejects(run(start()), { code: "ISSUE_UNAVAILABLE" }); flags[key] = false;
  }
  await assert.rejects(run({ ...start(), target: "local" }), { code: "TARGET_MISSING" });
  await assert.rejects(run({ ...start(), target: "deleted" }), { code: "TARGET_MISSING" });
  const primary = path.join(root, "state", "handoffs", "session-issue-123.json");
  await atomicRecord(primary, { repo, issueNumber: issue, handoffId: "existing" });
  await assert.rejects(run(start()), { code: "SESSION_EXISTS" }); assert.equal(calls.starts, 0);
  await fs.rm(primary);
  flags.busy = true;
  await assert.rejects(run(start()), { code: "ROBO_BUSY" }); assert.equal((await run({ mode: "status" })).work, null);
  flags.busy = false;
  const first = start(); await run(first);
  await assert.rejects(run({ ...first, task: "different" }), { code: "OPERATION_CONFLICT" });
  await assert.rejects(run(start()), { code: "WORK_EXISTS" });
});

test("restart adopts only the exact recorded turn; a malformed patch can be revised on the same handoff", async t => {
  const { run, calls, flags, chat } = await fixture(t);
  const first = start(); flags.drop = true;
  assert.equal((await run(first)).work.phase, "uncertain");
  flags.badPatch = true;
  const blocked = (await run(first)).work;
  assert.equal(blocked.phase, "blocked"); assert.equal(blocked.canRevise, true); assert.equal(blocked.candidate, null);
  assert.equal(calls.starts, 1);
  chat.sessionUrl += "-other";
  await assert.rejects(run(revise()), { code: "TARGET_CHANGED" });
  chat.sessionUrl = chat.sessionUrl.replace("-other", "");
  await assert.rejects(run({ ...revise(), expectedTurnId: "wrong" }), { code: "STALE_TURN" });
  const follow = revise();
  assert.equal((await run(follow)).work.phase, "uncertain");
  flags.badPatch = false;
  const snapshot = (await run({ mode: "refresh" })).work;
  assert.equal(snapshot.phase, "blocked");
  assert.equal(snapshot.retryCandidate,true);
  const recovered = (await run({ mode: "resume", operationId: follow.operationId })).work;
  assert.equal(recovered.phase, "review"); assert.equal(recovered.turnNumber, 2); assert.equal(recovered.handoffId, "h");
  assert.equal((await run(follow)).work.turnId, "t2"); assert.equal(calls.revisions, 1);
});

test("worker follows the same turn on one connection while the local status remains readable", async t=>{
  const {run,flags,calls}=await fixture(t);
  const started=Promise.withResolvers(), release=Promise.withResolvers();
  flags.phase="prepared";
  flags.hold={started:started.resolve,released:release.promise};
  const starting=run(start());
  try {
    await started.promise;
    const {work}=await run({mode:"refresh"});
    assert.equal(work.phase,"pending"); assert.equal(work.dispatchState,"prepared");
    assert.deepEqual([calls.opens,calls.closes,calls.attaches,calls.starts],[1,0,1,1]);
  } finally { release.resolve(); }
  assert.equal((await starting).work.phase,"review");
  assert.equal(calls.closes,1);
});

test("prepared journalled work can only attach after an explicit same-operation resume", async t=>{
  const {run,flags,calls}=await fixture(t);
  const op=start();
  flags.drop=true;
  await run(op);
  flags.inspected="prepared";
  const {work}=await run({mode:"refresh"});
  assert.equal(work.dispatchState,"prepared");
  await assert.rejects(run({mode:"resume",operationId:randomUUID()}),{code:"STALE_TURN"});
  assert.deepEqual([calls.starts,calls.revisions,calls.attaches],[1,0,0]);
  flags.receipt={state:"uncertain"};
  assert.equal((await run({mode:"resume",operationId:op.operationId})).work.phase,"uncertain");
  assert.equal(calls.attaches,0);
  flags.receipt={state:"absent",unsent:true};
  assert.equal((await run({mode:"resume",operationId:op.operationId})).work.phase,"review");
  assert.deepEqual([calls.starts,calls.revisions,calls.attaches],[1,0,1]);
});

test("a missing initial bridge intent preserves the draft; explicit retry checks the issue before reuse",async t=>{
  const {run,flags,calls}=await fixture(t);
  const op=start();
  flags.drop=true;
  const original=(await run(op)).work;
  flags.lostJournal=true;
  assert.equal((await run({mode:"refresh"})).work.operation.id,op.operationId);
  assert.equal(calls.starts,1);
  flags.claimed=true;
  await assert.rejects(run({mode:"resume",operationId:op.operationId}),{code:"ISSUE_UNAVAILABLE"});
  assert.equal(calls.starts,1);
  flags.claimed=false; flags.drop=false;
  assert.equal((await run({mode:"resume",operationId:op.operationId})).work.phase,"review");
  assert.equal(calls.initial.envelope.requestId,original.requestId);
});

test("push and PR require separate approvals bound to the exact handoff, turn, commit and action", async t => {
  const { run, calls, flags } = await fixture(t);
  let { work } = await run(start());
  await assert.rejects(run(decision(work, "pr", "preview")), { code: "PUSH_REQUIRED" });
  const args = decision(work, "push", "preview");
  const { preview } = await run(args); assert.equal(calls.publishes, 0);
  await assert.rejects(run({ ...args, mode: "publish", approvalHash: "stale" }), { code: "STALE_APPROVAL" });
  await assert.rejects(run({ ...args, mode: "publish", expectedSha: "f".repeat(40), approvalHash: preview.approvalHash }), { code: "STALE_CANDIDATE" });
  const oldCommit = work.candidate.sha;
  ({ work } = await run(revise()));
  assert.notEqual(work.candidate.sha, oldCommit);
  await assert.rejects(run({ ...args, mode: "publish", approvalHash: preview.approvalHash }), { code: "STALE_CANDIDATE" });
  const push = decision(work, "push", "publish", "push-t2");
  flags.ambiguous = true;
  await assert.rejects(run(push), { code: "PUBLICATION_FAILED" });
  assert.equal((await run({ mode: "status" })).work.publicationIntent.action, "push");
  await assert.rejects(run({ ...revise(), expectedTurnId: "t2" }), { code: "STALE_TURN" });
  flags.ambiguous = false;
  ({ work } = await run(push)); assert.equal(work.phase, "pushed"); assert.equal(work.publication.prUrl, undefined);
  await assert.rejects(run(decision(work, "pr", "publish", "push-t2")), { code: "STALE_APPROVAL" });
  const pr = (await run(decision(work, "pr", "preview"))).preview;
  ({ work } = await run(decision(work, "pr", "publish", pr.approvalHash)));
  assert.equal(work.phase, "published"); assert.equal(work.publication.prNumber, 42);
});

test("only the approved publication persists a bounded error; read-only retries preserve its exact scope", async t => {
  const { run, deps, calls } = await fixture(t);
  const { work } = await run(start());
  const status = async () => (await run({ mode: "status" })).work;
  const view = decision(work, "push", "preview");
  const publish = decision(work, "push", "publish", "push-t1");
  const api = deps.publication;
  const preview = api.previewWorkPublication, send = api.publishWork;
  const secret = "https://credential@private.invalid/";
  api.previewWorkPublication = () => { throw Object.assign(Error(secret), { code: "ENOTFOUND" }); };
  await assert.rejects(run(view), { code: "PUBLICATION_NETWORK" });
  assert.deepEqual(await status(), work);

  api.previewWorkPublication = preview;
  const missing = "b".repeat(40);
  api.publishWork = () => { throw Object.assign(Error(secret), { code: "MISSING_GIT_OBJECTS", objectId: missing }); };
  await assert.rejects(run(publish), { code: "MISSING_GIT_OBJECTS" });
  const saved = await status();
  assert.deepEqual(saved.publicationIntent, { action: "push", approvalHash: "push-t1" });
  assert.equal(saved.publicationError.code, "MISSING_GIT_OBJECTS");
  assert.equal(saved.publicationError.objectId, missing);
  assert.ok(saved.publicationError.message.includes(missing));
  assert.ok(!JSON.stringify(saved).includes(secret));
  api.previewWorkPublication = () => { throw Object.assign(Error(secret), { killed: true }); };
  await assert.rejects(run({ ...publish, approvalHash: "other-approval" }), { code: "STALE_APPROVAL" });
  await assert.rejects(run({ ...view, expectedTurnId: "wrong" }), { code: "STALE_CANDIDATE" });
  assert.deepEqual(await status(), saved);
  await assert.rejects(run(view), { code: "PUBLICATION_TIMEOUT" });
  assert.equal((await status()).publicationError.code, "PUBLICATION_TIMEOUT");
  assert.equal(calls.publishes, 0);

  api.previewWorkPublication = preview;
  api.publishWork = () => null;
  await assert.rejects(run(publish), { code: "PUBLICATION_UNCERTAIN" });
  api.publishWork = () => { throw Object.assign(Error(secret), { stderr: "fatal: Authentication failed for " + secret }); };
  await assert.rejects(run(publish), { code: "PUBLICATION_AUTH" });
  const last = await status();
  assert.deepEqual(last.publicationIntent, saved.publicationIntent);
  assert.ok(!JSON.stringify(last).includes(secret));
  api.publishWork = send;
  const done = (await run(publish)).work;
  assert.equal(done.phase, "pushed");
  assert.equal(done.publicationIntent, null);
  assert.equal(done.publicationError, undefined);
});

test("the legacy launch command refuses a Robo target or missing explicit agent before ownership claims", async t => {
  const { root, chat } = await fixture(t);
  const bridgePath = path.join(root, "bridge.json");
  await atomicRecord(bridgePath, { targets: { [target]: chat } });
  await atomicRecord(path.join(root, "state", "config.json"), { handoff: { clawhandoffPath: root, bridgeConfigPath: bridgePath } });
  await fs.mkdir(path.join(root, "dist"), { recursive: true });
  await fs.writeFile(path.join(root, "dist", "index.js"), "throw Error('No dispatch allowed');");
  const cli = fileURLToPath(new URL("../scripts/handoff-launcher.mjs", import.meta.url));
  const env = { ...process.env, OPENCLAW_RADAR_WORKSPACE: root };
  for (const [agentId, code] of [["bridge:" + target, "USE_ROBO_WORK"], ["missing-explicit-agent", "NO_AGENT"]]) {
    const args = [cli, "--mode", "launch", "--repo", repo, "--issue", String(issue), "--agent-id", agentId];
    await assert.rejects(promisify(execFile)(process.execPath, args, { env, windowsHide: true }), err => {
      assert.equal(JSON.parse(err.stdout).code, code);
      return true;
    });
  }
});

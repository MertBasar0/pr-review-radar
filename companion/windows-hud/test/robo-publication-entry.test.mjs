import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { storeRoboCommit } from "../scripts/robo-commit.mjs";
import { roboWork } from "../scripts/robo-work.mjs";
import { atomicRecord, readRecord } from "../scripts/state-files.mjs";

const exec = promisify(execFile);
async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "radar-publication-entry-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

test("stores the exact raw Robo commit once and rejects altered identity, tree, parents and duplicate exports before writing", async t => {
  const dir = await tempDir(t), gitDir = path.join(dir, "candidate.git");
  const run = async args => (await exec("git", args, { cwd: dir, encoding: "buffer", windowsHide: true })).stdout;
  const git = async (...args) => (await run(args)).toString().trim();
  await git("init", "-q");
  await git("config", "user.email", "fixture@example.invalid"); await git("config", "user.name", "Fixture");
  await git("config", "commit.gpgsign", "false"); await git("config", "core.autocrlf", "false");
  for (const value of ["base", "fixed"]) {
    await fs.writeFile(path.join(dir, "x"), value + "\n");
    await git("add", "--", "x"); await git("-c", "core.hooksPath=/dev/null", "commit", "-qm", value);
  }
  const baseSha = await git("rev-parse", "HEAD^"), expectedTree = await git("rev-parse", "HEAD^{tree}");
  const otherParent = await git("rev-parse", "HEAD");
  await git("init", "-q", "--bare", gitDir);
  await fs.cp(path.join(dir, ".git", "objects"), path.join(gitDir, "objects"), { recursive: true });
  const raw = Buffer.from("tree " + expectedTree + "\nparent " + baseSha +
    "\nauthor Robo <robot@example.invalid> 1700000000 +0300\ncommitter Robo <robot@example.invalid> 1700000000 +0300\n\nTürkçe sonuç\n\nSecond paragraph.\n");
  const rawFile = path.join(dir, "export");
  async function options(bytes) {
    await fs.writeFile(rawFile, bytes);
    return { gitDir, baseSha, expectedTree, expectedSha: await git("hash-object", "-t", "commit", "--", rawFile),
      rawReply: "Özgün nesne\r\nRADAR_COMMIT_BASE64=" + bytes.toString("base64") + "\r\n" };
  }
  const correct = await options(raw);
  const multiParent = await options(Buffer.from(raw.toString().replace("\nauthor ", "\nparent " + otherParent + "\nauthor ")));
  for (const opts of [multiParent, { ...correct, expectedSha: otherParent },
    { ...correct, expectedTree: await git("rev-parse", "HEAD^^{tree}") }, { ...correct, rawReply: correct.rawReply.repeat(2) }]) {
    await assert.rejects(storeRoboCommit(opts), { code: "INVALID_ROBO_COMMIT" });
  }
  await assert.rejects(git("--git-dir", gitDir, "cat-file", "-e", correct.expectedSha));
  await assert.rejects(git("--git-dir", gitDir, "cat-file", "-e", multiParent.expectedSha));
  for (let i = 0; i < 2; i++) {
    const result = await storeRoboCommit(correct);
    assert.equal(result.sha, correct.expectedSha);
    assert.equal(await git("--git-dir", gitDir, "rev-parse", result.ref), correct.expectedSha);
    assert.deepEqual(await run(["--git-dir", gitDir, "cat-file", "commit", result.ref]), raw);
  }
});

test("link-pr verifies the current saved Robo work through GitHub without a local push", async t => {
  const root = await tempDir(t), repo = "owner/repo", issue = 123;
  const sha = "a".repeat(40), tree = "b".repeat(40), base = "c".repeat(40), tip = "d".repeat(40);
  const file = path.join(root, "state/robo-work/owner+repo+123.json");
  const expectedUrl = "https://github.com/owner/repo/pull/124";
  const chat = "https://team.example/chat/roboclaw/thread";
  const work = { repo, issueNumber: issue, issueUrl: "https://github.com/owner/repo/issues/123", baseBranch: "main",
    baseSha: base, targetId: "robo", handoffId: "handoff", turnId: "turn", requestId: "request",
    chatKey: createHash("sha256").update(chat).digest("hex"), storeKey: "store", phase: "blocked", retryCandidate: true };
  await atomicRecord(file, work);
  const current = { session: { requestId: "request", handoffId: "handoff", targetId: "robo", repoId: repo,
    remoteSessionUrl: chat, publisherOwner: "local" }, turn: { turnId: "turn", dispatchState: "settled", rawReplyText: "tested artifact",
    reported: { disposition: "completed" } } };
  const pr = { number: 124, html_url: expectedUrl, body: "Closes #123", user: { login: "roboclaw-bot", id: 309084314 },
    state: "open", merged: false, draft: false, changed_files: 1,
    head: { ref: "fix", repo: { full_name: "bot/repo" }, sha }, base: { ref: "main", repo: { full_name: repo }, sha: tip } };
  let opened = 0, closed = 0, reads = 0;
  const deps = { root, runtime: { targets: { robo: { targetId: "robo", agentId: "roboclaw", transport: "browser", sessionUrl: chat } },
    storeKey: "store", open() { opened++; return { service: { close() { closed++; } },
      recorded(id) { assert.equal(id, work.requestId); return current; } }; } },
    publication: { async prepareCandidate({ rawReply }) {
      assert.equal(rawReply, "tested artifact"); return { treeSha: tree, sha, files: ["x"] };
    } },
    async githubGet(endpoint) {
      reads++;
      if (endpoint === "repos/owner/repo/pulls/124") return structuredClone(pr);
      if (endpoint === "repos/bot/repo/git/commits/" + sha) return { sha, tree: { sha: tree } };
      if (endpoint === "repos/owner/repo/compare/" + tip + "..." + sha + "?per_page=1") return { base_commit: { sha: tip }, merge_base_commit: { sha: base } };
      if (endpoint === "repos/owner/repo/pulls/124/files?per_page=100&page=1") return [{ filename: "x" }];
      throw Error("Unexpected GitHub request " + endpoint);
    } };
  const opts = { repo, issue, mode: "link-pr", expectedHandoffId: "handoff", expectedTurnId: "turn", prNumber: 124 };
  await assert.rejects(roboWork({ ...opts, expectedTurnId: "stale" }, deps), { code: "STALE_TURN" });
  current.turn.turnId = "successor";
  await assert.rejects(roboWork(opts, deps), { code: "STALE_TURN" });
  assert.equal(reads, 0);
  current.turn.turnId = "turn";
  pr.body = "Closes different/repo#123";
  await assert.rejects(roboWork(opts, deps), { code: "PR_STATUS_CONFLICT" });
  pr.body = "Closes #123"; pr.html_url = "https://github.com/different/repo/pull/124";
  await assert.rejects(roboWork(opts, deps), { code: "PR_STATUS_CONFLICT" });
  assert.equal((await readRecord(file)).prStatus, undefined);
  pr.html_url = expectedUrl;
  const { work: linked } = await roboWork(opts, deps);
  assert.equal(linked.publication, undefined);
  assert.equal(linked.phase, "published"); assert.equal(linked.prStatus.url, expectedUrl);
  assert.equal(linked.prStatus.approvedPatch, true); assert.equal(linked.prStatus.draft, false);
  assert.equal(closed, opened);
  const refreshed = await roboWork({ repo, issue, mode: "pr-status", expectedHandoffId: "handoff" }, { root, githubGet: deps.githubGet });
  assert.equal(refreshed.prStatus.url, expectedUrl);
  assert.equal(refreshed.work.publication, undefined);
});

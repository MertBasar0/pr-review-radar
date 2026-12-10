import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { coordinatorAction } from "../scripts/coordinator-actions.mjs";

test("managed cleanup preserves dirty work and removes only the approved terminal worktree", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-clean-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const parent = path.join(root, "repo"),
    dir = path.join(root, "state", "handoffs"),
    wt = path.join(root, "state", "worktrees", "issue-4");
  await fs.mkdir(parent);
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(path.dirname(wt), { recursive: true });
  const git = (p, ...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=t@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=" + path.join(root, "no-hooks"),
        "-C",
        p,
        ...args,
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  git(parent, "init", "-q", "-b", "main");
  await fs.writeFile(path.join(parent, "readme"), "start");
  git(parent, "add", "readme");
  git(parent, "commit", "-qm", "base");
  git(parent, "worktree", "add", "-b", "fix/4", wt, "HEAD");
  const head = git(wt, "rev-parse", "HEAD");
  await fs.writeFile(
    path.join(dir, "session-issue-4.json"),
    JSON.stringify({
      repo: "x/y",
      issueNumber: 4,
      handoffId: "h",
      turnId: "t",
      prNumber: 42,
      phase: "settled",
      dispatchState: "settled",
      worktreePath: wt,
    }),
  );
  await fs.writeFile(
    path.join(root, "state", "config.json"),
    JSON.stringify({ handoff: { localRepoPath: parent } }),
  );
  const gh = async () =>
    JSON.stringify({
      state: "closed",
      number: 42,
      head: { sha: head, ref: "fix/4", repo: { full_name: "f/y" } },
      base: { repo: { full_name: "x/y" } },
    });
  const run = (mode, opts = {}) =>
    coordinatorAction({ mode, repo: "x/y", issue: 4, ...opts }, { root, gh });
  const preview = await run("cleanup-preview");
  assert.equal(preview.canClean, true, JSON.stringify(preview));
  const approval = { "approval-hash": preview.approvalHash };
  const sessionFile = path.join(dir, "session-issue-4.json");
  const session = JSON.parse(await fs.readFile(sessionFile, "utf8"));
  for (const unsafe of [
    { phase: "stopped" },
    { phase: "failed", dispatchState: null },
    { dispatchState: "uncertain" },
  ]) {
    await fs.writeFile(sessionFile, JSON.stringify({ ...session, ...unsafe }));
    assert.equal((await run("cleanup-worktree", approval)).code, "BUSY");
    await fs.access(wt);
  }
  await fs.writeFile(sessionFile, JSON.stringify(session));
  await fs.writeFile(path.join(wt, "unsaved"), "my file");
  assert.equal((await run("cleanup-worktree", approval)).code, "DIRTY_WORKTREE");
  assert.equal(await fs.readFile(path.join(wt, "unsaved"), "utf8"), "my file");
  await fs.unlink(path.join(wt, "unsaved"));
  git(parent, "remote", "add", "origin", "https://github.com/f/y.git");
  git(wt, "switch", "--detach", head);
  await fs.writeFile(path.join(wt, "experiment"), "unpublished");
  git(wt, "add", "experiment");
  git(wt, "commit", "-qm", "detached experiment");
  const experiment = git(wt, "rev-parse", "HEAD");
  git(wt, "switch", "--detach", head);
  assert.equal((await run("cleanup-preview")).code, "LOCAL_WORK_RETAINED");
  git(parent, "branch", "saved-experiment", experiment);
  const detached = await run("cleanup-preview");
  assert.equal(detached.canClean, true, JSON.stringify(detached));
  assert.equal((await run("cleanup-worktree", approval)).code, "PREVIEW_CHANGED");
  assert.equal(
    (await run("cleanup-worktree", { "approval-hash": detached.approvalHash })).status,
    "removed",
  );
  assert.equal(git(parent, "rev-parse", "saved-experiment"), experiment);
  assert.equal(git(parent, "rev-parse", "fix/4"), head);
});

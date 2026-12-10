import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { alignWorktreeLinksForWsl, buildDefaultPrBody } from "../scripts/handoff-launcher.mjs";
import { checkedWorktree } from "../scripts/publication.mjs";
import {
  extractFirstLine,
  hasIssueClaimSignal,
} from "../../../templates/pr-review-radar/workspace/scripts/watch-and-vet-engine.mjs";

test("alignWorktreeLinksForWsl rewrites hidden Windows .git links for WSL while keeping checkedWorktree valid", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "radar-wsl-wt-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true, maxRetries: 4 }));
  const repo = path.join(tmp, "repo");
  const wt = path.join(tmp, "issue-206691");
  execFileSync("git", ["init", "-q", repo]);
  execFileSync("git", [
    "-C",
    repo,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "--allow-empty",
    "-qm",
    "base",
  ]);
  const baseSha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  execFileSync("git", ["-C", repo, "worktree", "add", "--detach", wt, baseSha, "-q"]);

  const aligned = await alignWorktreeLinksForWsl(wt, repo);
  const dotContent = (await fs.readFile(path.join(wt, ".git"), "utf8")).trim();
  const metaBacklink = (await fs.readFile(path.join(aligned.metaDir, "gitdir"), "utf8")).trim();

  if (process.platform === "win32") {
    assert.match(dotContent, /^gitdir:\s*\/mnt\/[a-z]\//);
    assert.match(metaBacklink, /^\/mnt\/[a-z]\//);
  }
  assert.equal(dotContent, `gitdir: ${aligned.wslMetaDir}`);
  assert.equal(metaBacklink, aligned.wslDotGitPath);

  // Must remain idempotent when invoked a second time on already-aligned links.
  const second = await alignWorktreeLinksForWsl(wt, repo);
  assert.equal(second.wslMetaDir, aligned.wslMetaDir);
  assert.equal(second.wslDotGitPath, aligned.wslDotGitPath);

  // Windows publication verifier must still validate the aligned worktree cleanly.
  const checked = await checkedWorktree({ worktreePath: wt }, repo);
  const winHead = execFileSync(
    "git",
    ["--git-dir=" + checked.meta, "--work-tree=" + checked.wt, "rev-parse", "HEAD"],
    { encoding: "utf8" },
  ).trim();
  assert.equal(winHead, baseSha);

  // Verify Linux git inside WSL resolves the exact commit and clean worktree registration.
  if (process.platform === "win32") {
    const wslWt = wt
      .replaceAll("\\", "/")
      .replace(/^([A-Za-z]):\//, (_, d) => `/mnt/${d.toLowerCase()}/`);
    const wslRepo = repo
      .replaceAll("\\", "/")
      .replace(/^([A-Za-z]):\//, (_, d) => `/mnt/${d.toLowerCase()}/`);
    try {
      const wslHead = execFileSync("wsl.exe", ["-e", "git", "-C", wslWt, "rev-parse", "HEAD"], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      }).trim();
      assert.equal(wslHead, baseSha);
      const porcelain = execFileSync(
        "wsl.exe",
        ["-e", "git", "-C", wslRepo, "worktree", "list", "--porcelain"],
        { encoding: "utf8", windowsHide: true, timeout: 15_000 },
      );
      const entry = porcelain
        .split(/\r?\n\r?\n/)
        .find((block) => block.includes(`worktree ${wslWt}`));
      assert.ok(entry, "Expected aligned worktree to appear in WSL git worktree list");
      assert.ok(!/\bprunable\b/i.test(entry), `Aligned worktree should not be prunable:\n${entry}`);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
  }
});

test("buildDefaultPrBody includes required OpenClaw PR context sections", () => {
  const body = buildDefaultPrBody({
    issueNumber: 206691,
    issueTitle: "[Bug]: timeout during handshake",
    summaryText: "Align handshake timeout budget with gateway retry window.",
    commitSubject: "fix(gateway): align handshake timeout with retry window",
    numstat: { prodAdded: 4, prodDeleted: 6, testAdded: 20, testDeleted: 0 },
    checkLines: ["- `pnpm test` -> exit `0` (wsl)"],
  });
  assert.match(body, /^Closes #206691$/m);
  assert.match(body, /^## What Problem This Solves$/m);
  assert.match(body, /^## Why This Change Was Made$/m);
  assert.match(body, /^## User Impact$/m);
  assert.match(body, /^## Evidence$/m);
  assert.match(body, /Align handshake timeout budget with gateway retry window\./);
  assert.match(body, /net `-2`/);
});

test("extractFirstLine strips leading single-line and multi-line HTML comments", () => {
  assert.equal(
    extractFirstLine("<!-- clawsweeper-command-ack:12345 -->\nQueued re-review for HEAD."),
    "Queued re-review for HEAD.",
  );
  assert.equal(
    extractFirstLine("<!--\nmulti-line marker\nfoo=bar\n-->\n\nActual reviewer feedback."),
    "Actual reviewer feedback.",
  );
  assert.equal(extractFirstLine("<!-- marker-only -->"), "");
});

test("hasIssueClaimSignal ignores non-claim human/bot comments and blocks explicit claims or assignees", () => {
  assert.equal(
    hasIssueClaimSignal({
      assignees: [],
      comments: [
        { author: { login: "reporter" }, body: "Here are the debug logs from macOS 15." },
        { author: { login: "another-user" }, body: "I can reproduce this on Windows too, +1." },
        { author: { login: "clawsweeper" }, body: "I'm working on a summary of this issue." },
        { author: { login: "github-actions[bot]" }, body: "Claiming triage label check." },
      ],
    }),
    false,
  );
  assert.equal(
    hasIssueClaimSignal({
      assignees: [],
      comments: [{ author: { login: "contributor" }, body: "I'm working on this, PR incoming." }],
    }),
    true,
  );
  assert.equal(
    hasIssueClaimSignal({
      assignees: ["maintainer"],
      comments: [],
    }),
    true,
  );
  assert.equal(
    hasIssueClaimSignal({
      assignees: [{ login: "maintainer" }],
      comments: [],
    }),
    true,
  );
});

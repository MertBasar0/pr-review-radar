import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { acquireIssueLock, readRecord } from "./handoff-store.mjs";
import { githubRemote } from "./publication.mjs";

const exec = promisify(execFile);
const rejected = (code, message) => ({ ok: false, code, message });
const oid = (s) => /^[0-9a-f]{40}$/i.test(s || "");
const stable = (s) =>
  Boolean(s.turnId) &&
  ["settled", "published", "failed"].includes(s.phase) &&
  !s.verificationPending &&
  ["settled", "failed"].includes(s.dispatchState);
const safeFork = (s) => /^[\w.-]+\/[\w.-]+$/.test(s || "");
function runtimePath(p, wsl) {
  return wsl
    ? p
        .replace(/^([A-Za-z]):[\\/]/, (_, d) => "/mnt/" + d.toLowerCase() + "/")
        .replaceAll("\\", "/")
    : p;
}
const cleanPath = (p) => p.trim().replaceAll("\\", "/").replace(/\/$/, "");

export async function maintainWorktree(ctx, options, gh) {
  const lock = await acquireIssueLock(ctx.dir, ctx.issue);
  if (!lock.acquired) return rejected("BUSY", "Another operation owns this issue.");
  try {
    const s = await readRecord(path.join(ctx.dir, "session-issue-" + ctx.issue + ".json"));
    if (
      !s ||
      s.handoffId !== ctx.session.handoffId ||
      s.turnId !== ctx.session.turnId ||
      s.repo?.toLowerCase() !== ctx.repo.toLowerCase() ||
      !stable(s) ||
      !s.prNumber
    )
      return rejected("BUSY", "Inspect the idle, PR-bound session first.");
    const root = await fs.realpath(path.join(ctx.root, "state", "worktrees"));
    const expected = path.join(root, "issue-" + ctx.issue);
    const wt = await fs.realpath(s.worktreePath || expected);
    if (path.relative(expected, wt) !== "")
      return rejected("UNOWNED_PATH", "The directory is not the managed issue worktree.");
    const gitfile = await fs.readFile(path.join(wt, ".git"), "utf8");
    if (!/^gitdir:\s*.+\/?worktrees[\\/]/im.test(gitfile))
      return rejected("UNOWNED_PATH", "No linked worktree registration.");
    const cfg = await readRecord(path.join(ctx.root, "state", "config.json"));
    const parent = await fs.realpath(cfg.handoff?.localRepoPath || cfg.watch?.localRepoPath);
    const wsl = process.platform === "win32" && /^gitdir:\s*\//.test(gitfile);
    const run = async (dir, args) => {
      const argv = ["-c", "core.quotePath=false", "-C", runtimePath(dir, wsl), ...args];
      const r = await exec(wsl ? "wsl.exe" : "git", wsl ? ["-e", "git", ...argv] : argv, {
        timeout: 90000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      });
      return r.stdout;
    };
    const dirs = await Promise.all(
      [parent, wt].map((d) => run(d, ["rev-parse", "--path-format=absolute", "--git-common-dir"])),
    );
    const registered = await run(parent, ["worktree", "list", "--porcelain", "-z"]);
    const wtName = cleanPath(runtimePath(wt, wsl));
    const registration = registered
      .split("\0\0")
      .find((row) =>
        row.split("\0").some((k) => k.startsWith("worktree ") && cleanPath(k.slice(9)) === wtName),
      );
    if (
      cleanPath(dirs[0]) !== cleanPath(dirs[1]) ||
      !registration ||
      /\0(locked|prunable)\b/.test(registration)
    ) {
      return rejected("UNOWNED_PATH", "Worktree owner or registration cannot be verified.");
    }
    const pr = JSON.parse(await gh(["api", "repos/" + ctx.repo + "/pulls/" + s.prNumber]));
    if (
      pr.number !== s.prNumber ||
      !["open", "closed"].includes(pr.state) ||
      pr.base?.repo?.full_name?.toLowerCase() !== ctx.repo.toLowerCase() ||
      !oid(pr.head?.sha) ||
      !safeFork(pr.head?.repo?.full_name)
    )
      return rejected("UNKNOWN_PR", "Cannot confirm the PR and fork.");
    const local = (await run(wt, ["rev-parse", "HEAD"])).trim();
    const target = pr.head.sha,
      isClosed = pr.state === "closed";
    const status = await run(wt, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignored=matching",
    ]);
    const entries = status.split("\0").filter(Boolean);
    const disposable = entries.filter((k) => /^!! (?:[^/]+\/)*node_modules\/$/.test(k));
    if (entries.length !== disposable.length)
      return rejected(
        "DIRTY_WORKTREE",
        "Local changes, untracked files or ignored data must be preserved.",
      );
    const branch = (await run(wt, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (branch === "HEAD") {
      const origin = (await run(wt, ["remote", "get-url", "--all", "--push", "origin"])).trim();
      if (
        githubRemote(origin).toLowerCase() !== pr.head.repo.full_name.toLowerCase() ||
        (s.prHeadRefName && s.prHeadRefName !== pr.head.ref)
      ) {
        return rejected(
          "BRANCH_CHANGED",
          "The detached worktree does not match the bound PR fork.",
        );
      }
    } else if (branch !== pr.head.ref) {
      return rejected("BRANCH_CHANGED", "Local and PR branches differ.");
    }
    try {
      await run(wt, ["cat-file", "-e", target + "^{commit}"]);
    } catch {
      await run(wt, [
        "fetch",
        "--no-tags",
        "--no-write-fetch-head",
        "--no-recurse-submodules",
        "https://github.com/" + pr.head.repo.full_name + ".git",
        target,
      ]);
    }
    const counts = (await run(wt, ["rev-list", "--left-right", "--count", local + "..." + target]))
      .trim()
      .split(/\s+/)
      .map(Number);
    if (counts.length !== 2 || counts.some((x) => !Number.isSafeInteger(x)))
      return rejected("UNKNOWN_HISTORY", "Cannot compare commit histories.");
    const [ahead, behind] = counts;
    if (isClosed && branch === "HEAD") {
      // Removing the worktree also removes its private HEAD reflog. Preserve detached
      // experiments which are not reachable from the PR, local branches or tags.
      const log = (await run(wt, ["reflog", "show", "--format=%H", "HEAD"])).trim();
      const history = [...new Set(log.split(/\s+/).filter(Boolean))];
      for (let i = 0; i < history.length; i += 32) {
        const unprotected = await run(wt, [
          "rev-list",
          "--max-count=1",
          ...history.slice(i, i + 32),
          "--not",
          target,
          "--branches",
          "--tags",
        ]);
        if (unprotected.trim())
          return rejected(
            "LOCAL_WORK_RETAINED",
            "A detached commit is still reachable only from the worktree reflog.",
          );
      }
    }
    const approvalHash = createHash("sha256")
      .update(
        JSON.stringify([
          s.handoffId,
          s.turnId,
          ctx.repo,
          s.prNumber,
          wtName,
          branch,
          local,
          target,
          isClosed,
          disposable.sort(),
        ]),
      )
      .digest("hex");
    const result = {
      ok: true,
      localSha: local,
      remoteSha: target,
      ahead,
      behind,
      approvalHash,
      ignoredDirectories: disposable.map((x) => x.slice(3)),
      canClean: isClosed && ahead === 0,
      canSync: !isClosed && ahead === 0 && behind > 0,
    };
    if (options.mode === "cleanup-preview") return result;
    if (options["approval-hash"] !== approvalHash)
      return rejected("PREVIEW_CHANGED", "Review the current worktree status first.");
    if ((await run(wt, ["rev-parse", "HEAD"])).trim() !== local)
      return rejected("PREVIEW_CHANGED", "The local commit changed after preview.");
    if (options.mode === "sync-worktree" && result.canSync) {
      await run(wt, ["merge", "--ff-only", target]);
      return { ...result, status: "synchronized" };
    }
    if (options.mode === "cleanup-worktree" && result.canClean) {
      await run(parent, ["worktree", "remove", "--", runtimePath(wt, wsl)]);
      return { ...result, status: "removed" };
    }
    return rejected(
      "LOCAL_WORK_RETAINED",
      "This worktree contains local work, is still open or requires no sync.",
    );
  } finally {
    await lock.release();
  }
}

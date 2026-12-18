import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  ActionArbitrator,
  isHudManagedWorktreePath,
  LiveMutationAdapter,
  matchWorktreeForPr,
  OdakSahnesiSidecar,
  parseGitWorktreePorcelain,
  WorkCase,
  WorkCaseStore,
} from "../index.ts";

const execFileAsync = promisify(execFile);

test("F4 LocalWorktreeDiscovery binds external Antigravity/Codex worktrees and marks them externalWorktree", () => {
  const hudRoot = "E:/pr-review-radar-odak-sahnesi/companion/windows-hud";
  const mainRepo = "E:/openclaw";
  const porcelain = [
    "worktree E:/openclaw",
    "HEAD 089fd7b71f08a000000000000000000000000000",
    "branch refs/heads/main",
    "",
    "worktree E:/oc-218446",
    "HEAD 9fc0667975dcb000000000000000000000000000",
    "branch refs/heads/fix/218446-bedrock-imds-recovery",
    "",
    "worktree E:/pr-review-radar-odak-sahnesi/companion/windows-hud/state/worktrees/issue-206691",
    "HEAD 96e4cbde78b34000000000000000000000000000",
    "detached",
  ].join("\n");

  const list = parseGitWorktreePorcelain(porcelain, hudRoot, mainRepo);
  assert.equal(list.length, 2, "main repo checkout on main branch must be excluded");

  const extMatch = matchWorktreeForPr(list, "fix/218446-bedrock-imds-recovery", null, 218567);
  assert.ok(extMatch);
  assert.equal(extMatch.worktreePath, "E:/oc-218446");
  assert.equal(extMatch.isManagedHudWorktree, false);
  assert.equal(isHudManagedWorktreePath("E:/oc-218446", hudRoot), false);

  const hudMatch = matchWorktreeForPr(list, null, "96e4cbde78b340000", 206691);
  assert.ok(hudMatch);
  assert.equal(hudMatch.isManagedHudWorktree, true);
});

test("F4 roboAvailable=false hides Robo controls, blocks Robo dispatch, and offers 1-click local takeover on old Robo PRs", () => {
  const offlineArb = new ActionArbitrator({ roboAvailable: false });

  const oldRoboCase = new WorkCase({
    repo: "openclaw/openclaw",
    number: 198572,
    originKind: "pull_request",
    title: "fix(plugins): stop source-receipt warnings",
    ownership: {
      activeOwner: {
        kind: "robo",
        provider: "robo",
        targetId: "robo-1",
        label: "Robo · Eski Oturum",
        shortLabel: "Robo",
        handoffId: "hoff_robo_old",
        turnNumber: 2,
      },
    },
    prFacts: {
      binding: {
        number: 198572,
        url: "https://github.com/openclaw/openclaw/pull/198572",
        branch: "codex/fix-catalog",
        base: "main",
        fork: "MertBasar0/openclaw",
        author: "MertBasar0",
      },
      state: "open",
    },
  });

  const view = offlineArb.projectView(oldRoboCase);
  assert.equal(view.primaryAction?.actionId, "transfer_ownership");
  assert.match(view.primaryAction?.verb ?? "", /Yerel çalışma dizinine devral/);

  // Take over locally -> Robo moves to pausedOwners, and subsequent view has ZERO Robo menu options
  offlineArb.executeIntent(oldRoboCase, {
    intentId: "int_takeover_1",
    caseKey: oldRoboCase.identity.caseKey,
    actionId: "transfer_ownership",
  });

  assert.equal(oldRoboCase.ownership.activeOwner.kind, "local");
  assert.equal(oldRoboCase.ownership.pausedOwners.length, 1);
  assert.equal(oldRoboCase.ownership.pausedOwners[0]!.owner.kind, "robo");

  const localView = offlineArb.projectView(oldRoboCase);
  for (const sec of localView.secondaryActions) {
    assert.notEqual(sec.targetPeerKind, "robo", `Robo menu item leaked while roboAvailable=false: ${sec.label}`);
  }

  // Attempting to transfer back to Robo while roboAvailable=false is gated out of legalActionIds
  assert.throws(
    () =>
      offlineArb.executeIntent(oldRoboCase, {
        intentId: "int_back_to_robo",
        caseKey: oldRoboCase.identity.caseKey,
        actionId: "transfer_ownership",
        nextOwner: {
          kind: "robo",
          label: "Robo",
          shortLabel: "Robo",
        },
      }),
    { code: "ILLEGAL_ACTION_FOR_STATE" },
  );
});

test("F4 LiveMutationAdapter enforces viewer match, scrubber, and reviewed_pr branch lock before executing gh/git", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "odak-f4-pub-"));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  await fs.mkdir(path.join(tmpRoot, "state"), { recursive: true });
  await fs.writeFile(
    path.join(tmpRoot, "state", "config.json"),
    JSON.stringify({ viewerHandle: "MertBasar0" }),
    "utf8",
  );

  // Create a real local git repo + bare fork remote to verify real git push fast-forward
  const bareFork = path.join(tmpRoot, "bare-fork.git");
  const wtDir = path.join(tmpRoot, "oc-218446");
  await execFileAsync("git", ["init", "--bare", bareFork]);
  await execFileAsync("git", ["init", wtDir]);
  await execFileAsync("git", ["-C", wtDir, "config", "user.email", "operator@example.com"]);
  await execFileAsync("git", ["-C", wtDir, "config", "user.name", "Operator"]);
  await execFileAsync("git", ["-C", wtDir, "checkout", "-b", "fix/bedrock"]);
  await fs.writeFile(path.join(wtDir, "fix.ts"), "export const ok = true;\n", "utf8");
  await execFileAsync("git", ["-C", wtDir, "add", "fix.ts"]);
  await execFileAsync("git", ["-C", wtDir, "commit", "-m", "fix: clean commit"]);
  const headSha = (await execFileAsync("git", ["-C", wtDir, "rev-parse", "HEAD"])).stdout.trim();

  const calls: Array<{ file: string; args: readonly string[] }> = [];
  let simulatedViewer = "MertBasar0";

  const adapter = new LiveMutationAdapter({
    enabled: true,
    hudRoot: tmpRoot,
    runner: async (file, args, opts) => {
      calls.push({ file, args });
      if (file === "gh" && args[0] === "api" && args[1] === "user") {
        return { stdout: `${simulatedViewer}\n`, stderr: "" };
      }
      if (file === "gh" && args[0] === "pr" && args[1] === "comment") {
        // Verify --body-file exists and contains exact comment text
        const bodyIdx = args.indexOf("--body-file");
        assert.ok(bodyIdx > 0);
        const bodyContent = await fs.readFile(args[bodyIdx + 1]!, "utf8");
        assert.match(bodyContent, /LGTM/);
        return { stdout: "https://github.com/openclaw/openclaw/pull/207143#issuecomment-1\n", stderr: "" };
      }
      if (file === "gh" && args.includes("repos/openclaw/openclaw/pulls/218567")) {
        return {stdout: JSON.stringify({state:"open",sha:"1".repeat(40),branch:"fix/bedrock",fork:"MertBasar0/openclaw"}),stderr:""};
      }
      if (file === "git" && args.includes("remote") && args.includes("-v")) {
        return {
          stdout: [
            "upstream\thttps://github.com/openclaw/openclaw.git (push)",
            "origin\thttps://github.com/MertBasar0/openclaw.git (push)",
          ].join("\n"),
          stderr: "",
        };
      }
      if (file === "git" && args.includes("push")) {
        // Route push to our local bare repo to verify real git object transfer
        const rewritten = args.map((a) => (a === "origin" ? bareFork : a));
        const r = await execFileAsync("git", [...rewritten], { cwd: opts?.cwd });
        return { stdout: String(r.stdout), stderr: String(r.stderr) };
      }
      const r = await execFileAsync(file, [...args], { cwd: opts?.cwd });
      return { stdout: String(r.stdout), stderr: String(r.stderr) };
    },
  });

  const store = new WorkCaseStore(":memory:");
  const arb = new ActionArbitrator({ roboAvailable: false });
  const sidecar = new OdakSahnesiSidecar(store, arb, { liveAdapter: adapter });

  // 1. Account mismatch blocks mutation
  const prPushCase = new WorkCase({
    repo: "openclaw/openclaw",
    number: 218567,
    originKind: "pull_request",
    caseRole: "authored_pr",
    prAuthor: "MertBasar0",
    title: "fix(bedrock): keep chats",
    ownership: {
      activeOwner: {
        kind: "local",
        provider: "local-worktree",
        label: "Yerel · oc-218446",
        shortLabel: "Yerel · oc-218446",
        worktreePath: wtDir,
      },
    },
    gitFacts: {
      worktreePath: wtDir,
      externalWorktree: true,
      candidateSha: headSha,
      verificationState: "verified",
      checks: [{ command: "git status", exitCode: 0 }],
    },
    prFacts: {
      binding: {
        number: 218567,
        url: "https://github.com/openclaw/openclaw/pull/218567",
        branch: "fix/bedrock",
        base: "main",
        fork: "MertBasar0/openclaw",
        author: "MertBasar0",
      },
      state: "open",
      headSha: "1111111111111111111111111111111111111111",
    },
  });
  store.upsertCase(prPushCase);

  simulatedViewer = "SomeoneElse";
  const badViewerRes = await sidecar.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "intent.dispatch",
    params: {
      intent: {
        intentId: "int_push_bad_viewer",
        caseKey: "openclaw/openclaw#218567",
        actionId: "push_pr_update",
      },
    },
  });
  assert.equal(badViewerRes.error?.data?.errorCode, "VIEWER_ACCOUNT_MISMATCH");

  // 2. Correct viewer account fast-forwards the real git commit to fork remote
  simulatedViewer = "MertBasar0";
  const goodPushRes = await sidecar.handleRequest({
    jsonrpc: "2.0",
    id: 2,
    method: "intent.dispatch",
    params: {
      intent: {
        intentId: "int_push_ok",
        caseKey: "openclaw/openclaw#218567",
        actionId: "push_pr_update",
      },
    },
  });
  assert.equal(goodPushRes.error, undefined);
  const remoteSha = (
    await execFileAsync("git", ["--git-dir", bareFork, "rev-parse", "refs/heads/fix/bedrock"])
  ).stdout.trim();
  assert.equal(remoteSha, headSha, "Approved commit must be pushed to the fork branch");

  // 3. External reviewed PR allows approved `pr_comment` via --body-file
  const reviewedCase = new WorkCase({
    repo: "openclaw/openclaw",
    number: 207143,
    originKind: "pull_request",
    caseRole: "reviewed_pr",
    prAuthor: "Tosko4",
    title: "fix: load MCP tools",
    prFacts: {
      binding: {
        number: 207143,
        url: "https://github.com/openclaw/openclaw/pull/207143",
        branch: "fix/mcp",
        base: "main",
        fork: "Tosko4/openclaw",
        author: "Tosko4",
      },
      state: "open",
      headSha,
    },
  });
  arb.executeIntent(reviewedCase, {
    intentId: "prep_rev",
    caseKey: reviewedCase.identity.caseKey,
    actionId: "draft_reviewer_verdict",
    messageText: "Re-checked on latest head — LGTM!",
  });
  store.upsertCase(reviewedCase);

  const commentRes = await sidecar.handleRequest({
    jsonrpc: "2.0",
    id: 3,
    method: "intent.dispatch",
    params: {
      intent: {
        intentId: "int_rev_pub_ok",
        caseKey: "openclaw/openclaw#207143",
        actionId: "approve_publications",
      },
    },
  });
  assert.equal(commentRes.error, undefined);
  assert.ok(calls.some((c) => c.file === "gh" && c.args[0] === "pr" && c.args[1] === "comment"));

  store.close();
});

test("F4 Protected Cleanup never deletes external Antigravity/Codex worktrees and preserves dirty HUD worktrees", async (t) => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "odak-f4-clean-"));
  t.after(() => fs.rm(tmpRoot, { recursive: true, force: true }));

  const hudRoot = path.join(tmpRoot, "hud");
  const externalUserWt = path.join(tmpRoot, "oc-user-antigravity");
  const managedDirtyWt = path.join(hudRoot, "state", "worktrees", "issue-901");

  await fs.mkdir(externalUserWt, { recursive: true });
  await fs.writeFile(path.join(externalUserWt, "important.ts"), "export const keep = 1;\n", "utf8");

  await execFileAsync("git", ["init", managedDirtyWt]);
  await fs.writeFile(path.join(managedDirtyWt, "uncommitted.ts"), "dirty\n", "utf8");

  const adapter = new LiveMutationAdapter({ enabled: true, hudRoot });
  const arb = new ActionArbitrator({ roboAvailable: false });

  // 1. External user worktree is NEVER deleted even when cleanDisk=true!
  const extCase = new WorkCase({
    repo: "openclaw/openclaw",
    number: 218567,
    originKind: "pull_request",
    title: "fix: external wt",
    ownership: {
      activeOwner: {
        kind: "local",
        label: "Yerel · oc-user-antigravity",
        shortLabel: "Yerel · oc-user",
        worktreePath: externalUserWt,
      },
    },
    gitFacts: {
      worktreePath: externalUserWt,
      externalWorktree: true,
      estimatedBytes: 120_000_000,
    },
  });

  const extReceipt = await adapter.executeIfApplicable(
    extCase,
    {
      intentId: "clean_ext_1",
      caseKey: extCase.identity.caseKey,
      actionId: "archive_and_clean",
      cleanDisk: true,
    },
    arb,
  );
  assert.ok(extReceipt?.ok);
  assert.equal(extReceipt.sharedFateTargets?.[0]?.actionTaken, "archived");
  const stillExists = await fs.readFile(path.join(externalUserWt, "important.ts"), "utf8");
  assert.match(stillExists, /keep = 1/);

  // 2. Dirty HUD-managed worktree refuses deletion with DIRTY_WORKTREE_PRESERVED
  const dirtyCase = new WorkCase({
    repo: "openclaw/openclaw",
    number: 901,
    title: "fix: dirty managed wt",
    ownership: {
      activeOwner: {
        kind: "local",
        label: "Yerel · Codex",
        shortLabel: "Yerel · Codex",
        worktreePath: managedDirtyWt,
      },
    },
    gitFacts: {
      worktreePath: managedDirtyWt,
      externalWorktree: false,
    },
  });

  await assert.rejects(
    () =>
      adapter.executeIfApplicable(
        dirtyCase,
        {
          intentId: "clean_dirty_1",
          caseKey: dirtyCase.identity.caseKey,
          actionId: "archive_and_clean",
          cleanDisk: true,
        },
        arb,
      ),
    { code: "DIRTY_WORKTREE_PRESERVED" },
  );
  const dirtyStillThere = await fs.readFile(path.join(managedDirtyWt, "uncommitted.ts"), "utf8");
  assert.equal(dirtyStillThere, "dirty\n");
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ActionArbitrator, readLegacyHudState, WorkCaseStore } from "../index.ts";

async function writeJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), "utf8");
}

async function hashDirectoryTree(rootDir: string): Promise<Map<string, string>> {
  const digests = new Map<string, string>();
  async function walk(current: string): Promise<void> {
    const entries = await fs.readdir(current, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile()) {
        const buf = await fs.readFile(abs);
        const rel = path.relative(rootDir, abs).replace(/\\/g, "/");
        digests.set(rel, createHash("sha256").update(buf).digest("hex"));
      }
    }
  }
  await walk(rootDir);
  return digests;
}

async function createEmpiricalLegacyHudFixture(): Promise<string> {
  const hudRoot = await fs.mkdtemp(path.join(os.tmpdir(), "odak-f0-fixture-"));
  const stateDir = path.join(hudRoot, "state");

  await writeJson(path.join(stateDir, "config.json"), {
    viewerHandle: "MertBasar0",
    repositories: ["openclaw/openclaw"],
    watch: { repo: "openclaw/openclaw" },
  });

  // Top-level array coauthored slice (matches `gh pr list --search "MertBasar0 -author:MertBasar0"`):
  // - #209670 has MertBasar0 in commit authors -> `coauthored_pr`
  // - #207143 by @Tosko4 has NO MertBasar0 commit -> `reviewed_pr` (viewer only left a review!)
  await writeJson(path.join(stateDir, "openclaw__openclaw-coauthored.json"), [
    {
      number: 209670,
      title: "fix(cron): show whether a timed-out trigger was waiting for approval",
      url: "https://github.com/openclaw/openclaw/pull/209670",
      headRefName: "fix/cron-timeout",
      headRefOid: "1234567890abcdef1234567890abcdef12345678",
      author: { login: "roboclaw-bot" },
      commits: [{ authors: [{ login: "roboclaw-bot" }, { login: "MertBasar0" }] }],
      updatedAt: "2026-12-10T11:00:00.000Z",
    },
    {
      number: 207143,
      title: "fix: load MCP tools their server marks as always-load",
      url: "https://github.com/openclaw/openclaw/pull/207143",
      headRefName: "fix/mcp-always-load",
      headRefOid: "7c41f02a889900112233445566778899aabbccdd",
      author: { login: "Tosko4" },
      commits: [{ authors: [{ login: "Tosko4" }] }],
      updatedAt: "2026-12-10T11:30:00.000Z",
    },
  ]);

  await writeJson(path.join(stateDir, "watch-state.json"), {
    repo: "openclaw/openclaw",
    tracked: [
      {
        repo: "openclaw/openclaw",
        number: 198572,
        kind: "pr",
        title: "fix(agents): isolate child session registry across concurrent spawns",
        mergeStateStatus: "CLEAN",
        labels: ["rating: 7/10"],
      },
      {
        repo: "openclaw/openclaw",
        number: 201741,
        kind: "pr",
        title: "fix(gateway): preserve websocket frame ordering during reconnect drain",
        mergeStateStatus: "CLEAN",
        labels: ["rating: 9/10"],
      },
      {
        repo: "openclaw/openclaw",
        number: 202096,
        kind: "pr",
        title: "fix(telegram): normalize forum topic thread id coercion",
        mergeStateStatus: "BLOCKED",
        labels: ["rating: 8/10"],
      },
    ],
  });

  // 1) #198572: Both older Robo work (with non-tail followups[1].localVerification + trailing stale followup[2])
  //    AND newer Local Claude session -> must merge into ONE WorkCase with Local active and Robo in pausedOwners!
  await writeJson(path.join(stateDir, "robo-work", "openclaw+openclaw+198572.json"), {
    repo: "openclaw/openclaw",
    issueNumber: 198572,
    originKind: "pull_request",
    title: "fix(agents): isolate child session registry across concurrent spawns",
    baseSha: "1111111111111111111111111111111111111111",
    prBinding: {
      number: 198572,
      url: "https://github.com/openclaw/openclaw/pull/198572",
      branch: "fix/child-session-registry",
      base: "main",
      fork: "MertBasar0/openclaw",
    },
    prStatus: {
      number: 198572,
      state: "open",
      headSha: "aaaaaaa111111111111111111111111111111111",
      changedFiles: 4,
    },
    targetId: "robo-main",
    targetLabel: "Robo Uzak PR Oturumu",
    handoffId: "hoff_robo_198572",
    requestId: "req_robo_198572",
    turnId: "turn_robo_1",
    turnNumber: 1,
    phase: "blocked",
    summary: "Robo ilk inceleme turunu tamamladı.",
    createdAt: "2026-12-06T19:00:00.000Z",
    updatedAt: "2026-12-07T22:35:26.049Z",
    followups: [
      {
        phase: "blocked",
        turnNumber: 2,
        handoffId: "hoff_robo_198572",
        turnId: "turn_robo_2",
        createdAt: "2026-12-07T00:16:23.068Z",
        reportedCandidateSha: "e8d3ea7fcd20544e125c955ed80eea0150468409",
        summary: "Aday yama hazırlandı.",
        localVerification: {
          targetId: "wsl-openclaw:codex",
          targetLabel: "OpenClaw · Codex",
          handoffId: "hoff_lv_198572",
          candidateSha: "e8d3ea7fcd20544e125c955ed80eea0150468409",
          independentTestRun: {
            candidateSha: "e8d3ea7fcd20544e125c955ed80eea0150468409",
            summary: "Vitest geçti (0), Oxlint max-lines kuralından döndü (1).",
            checks: [
              { command: "pnpm vitest run src/agents/registry.test.ts", exitCode: 0 },
              { command: "pnpm oxlint src/agents/registry.ts", exitCode: 1, log: "max-lines exceeded (512 > 500)" },
            ],
          },
          correctionDraft: {
            task: "PR dalı tabandan 1974 commit ileride görünüyor; temiz tabana daralt.",
          },
        },
      },
      {
        phase: "stale",
        turnNumber: 3,
        createdAt: "2026-12-07T22:35:26.049Z",
        message: "Arka plan yoklaması zaman aşımına uğradı.",
      },
    ],
  });

  // Old cleaned marker for Robo generation must NOT archive the newer Local owner on #198572!
  await writeJson(path.join(stateDir, "work-lifecycle", "robo-openclaw+openclaw+198572.cleanup.json"), {
    repo: "openclaw/openclaw",
    issueNumber: 198572,
    kind: "robo",
    handoffId: "hoff_robo_198572",
    requestId: "req_robo_198572",
    status: "cleaned",
    cleanedAt: "2026-12-07T23:00:00.000Z",
  });

  await writeJson(path.join(stateDir, "handoffs", "session-issue-198572.json"), {
    repo: "openclaw/openclaw",
    issueNumber: 198572,
    prNumber: 198572,
    targetId: "claude-desktop-code",
    targetLabel: "Claude Code Masaüstü",
    handoffId: "hoff_claude_198572",
    requestId: "req_claude_198572",
    turnId: "turn_claude_3",
    turnNumber: 3,
    phase: "settled",
    headSha: "bbbbbbb222222222222222222222222222222222",
    summary: "Yerel Claude oturumu işi devraldı; Oxlint ve kapsam daraltma için hazır.",
    startedAt: "2026-12-08T10:00:00.000Z",
    updatedAt: "2026-12-08T10:15:00.000Z",
  });

  // 2) #201468 -> PR #201741: prNumber present in active-sessions.json even if omitted in session-issue-201468.json,
  //    plus full uncut Turkish Markdown loaded from replyFile.
  const uncutMarkdown201468 = [
    "### Kök Neden Analizi (#201468 -> PR #201741)",
    "",
    "| Bileşen | Durum | Açıklama |",
    "|---|---|---|",
    "| `ws-drain.ts` | Onarıldı | Yeniden bağlanma kuyruğu sıralı boşaltılıyor |",
    "",
    "```ts",
    "export function drainOrderedFrames(queue: readonly Frame[]): Frame[] {",
    "  return [...queue];",
    "}",
    "```",
  ].join("\n");

  const replyRel201468 =
    "state/handoffs/turns/openclaw/openclaw/201468/hoff_201468/turn_201468_2.json";
  await writeJson(path.join(hudRoot, replyRel201468), {
    version: 1,
    repo: "openclaw/openclaw",
    issueNumber: 201468,
    handoffId: "hoff_201468",
    turnId: "turn_201468_2",
    turnNumber: 2,
    rawReplyText: uncutMarkdown201468,
    updatedAt: "2026-12-09T08:00:00.000Z",
  });

  await writeJson(path.join(stateDir, "handoffs", "active-sessions.json"), [
    {
      repo: "openclaw/openclaw",
      issueNumber: 201468,
      prNumber: 201741,
      prUrl: "https://github.com/openclaw/openclaw/pull/201741",
      targetId: "wsl-openclaw-codex",
      phase: "settled",
      updatedAt: "2026-12-09T08:00:00.000Z",
    },
  ]);

  await writeJson(path.join(stateDir, "handoffs", "session-issue-201468.json"), {
    repo: "openclaw/openclaw",
    issueNumber: 201468,
    // Intentionally omit prNumber here to test Sorun 6 preservation from active-sessions.json!
    targetId: "wsl-openclaw-codex",
    targetLabel: "OpenClaw WSL Codex",
    handoffId: "hoff_201468",
    turnId: "turn_201468_2",
    turnNumber: 2,
    phase: "settled",
    headSha: "8d899626d0051cd53a1682cf34f139bd3e1305ad",
    replyFile: replyRel201468,
    summary: "Kısa özet (replyFile tam metni bunun yerine geçmeli).",
    updatedAt: "2026-12-09T08:05:00.000Z",
  });

  // 3) #216203: Duplicate third-party PR discovery (`headSha: null`, `remainingTurnBudget: null` per withUnlimitedTurns, mentions `#216568`)
  await writeJson(path.join(stateDir, "handoffs", "session-issue-216203.json"), {
    repo: "openclaw/openclaw",
    issueNumber: 216203,
    targetId: "wsl-openclaw-codex",
    targetLabel: "OpenClaw WSL Codex",
    handoffId: "hoff_216203",
    turnId: "turn_216203_1",
    turnNumber: 1,
    maxTurns: null,
    remainingTurnBudget: null,
    phase: "settled",
    headSha: null,
    summary:
      "İnceleme tamamlandı: ccclucky tarafından açılan #216568 numaralı doğrudan düzeltme PR'ı zaten açık (CI workflow yetkilendirmesi bekliyor) olduğu için yeni commit üretilmedi.",
    updatedAt: "2026-12-10T12:36:46.845Z",
  });

  // 4) #206691: WSL/Windows worktree path mismatch (`phase: "verification_pending"`, candidate commit preserved)
  await writeJson(path.join(stateDir, "handoffs", "session-issue-206691.json"), {
    repo: "openclaw/openclaw",
    issueNumber: 206691,
    targetId: "wsl-openclaw-codex",
    targetLabel: "OpenClaw WSL Codex",
    handoffId: "hoff_206691",
    turnId: "turn_206691_1",
    turnNumber: 1,
    phase: "verification_pending",
    verificationPending: true,
    headSha: "96e4cbde00112233445566778899aabbccddeeff",
    worktreePath: "E:/pr-review-radar-hud/state/worktrees/issue-206691",
    verificationError:
      "Git command failed (rev-parse): fatal: not a git repository: /mnt/e/pr-review-radar-hud/state/worktrees/issue-206691/E:/openclaw/.git/worktrees/issue-206691",
    updatedAt: "2026-12-09T20:01:08.210Z",
  });

  // 5) #202096: Local owner + 3-turn isolated Robo consultation + 6 fork workflows in `action_required`
  await writeJson(path.join(stateDir, "handoffs", "session-issue-202096.json"), {
    repo: "openclaw/openclaw",
    issueNumber: 202096,
    prNumber: 202096,
    targetId: "wsl-openclaw-codex",
    targetLabel: "OpenClaw WSL Codex",
    handoffId: "hoff_202096",
    turnId: "turn_202096_1",
    turnNumber: 1,
    phase: "published",
    headSha: "4455667788990011223344556677889900112233",
    summary: "PR #202096 yayınlandı.",
    updatedAt: "2026-12-10T09:00:00.000Z",
  });

  await writeJson(path.join(stateDir, "robo-consults", "openclaw+openclaw+202096.json"), {
    repo: "openclaw/openclaw",
    issueNumber: 202096,
    kind: "pr",
    sha: "4455667788990011223344556677889900112233",
    title: "fix(telegram): normalize forum topic thread id coercion",
    handoffId: "hoff_consult_202096",
    chatKey: "chat_202096",
    updatedAt: "2026-12-10T09:30:00.000Z",
    turns: [
      { turnNumber: 1, turnId: "ct1", operationId: "op1", question: "Kapsam temiz mi?", answer: "Evet, tek dosya." },
      { turnNumber: 2, turnId: "ct2", operationId: "op2", question: "Testler yeterli mi?", answer: "Regresyon testi kapsıyor." },
      {
        turnNumber: 3,
        turnId: "ct3",
        operationId: "op3",
        question: "ci-gate neden bekliyor?",
        answer: "Kod hatası yok; 6 fork workflow şu an action_required durumunda, CI workflow yetkilendirmesi bekliyor.",
      },
    ],
  });

  return hudRoot;
}

test("F0 readLegacyHudState merges multi-bucket empirical cases losslessly with zero disk mutation", async (t) => {
  const hudRoot = await createEmpiricalLegacyHudFixture();
  t.after(() => fs.rm(hudRoot, { recursive: true, force: true }));

  const beforeHashes = await hashDirectoryTree(hudRoot);
  const cases = await readLegacyHudState(hudRoot);
  const afterReadHashes = await hashDirectoryTree(hudRoot);

  assert.deepEqual(
    Object.fromEntries(afterReadHashes),
    Object.fromEntries(beforeHashes),
    "readLegacyHudState must not create, delete, or mutate a single byte in the legacy HUD directory",
  );

  // 7 unique cases (5 session cases + 1 coauthored radar PR #209670 + 1 reviewed external PR #207143)
  assert.equal(cases.length, 7);
  const byKey = new Map(cases.map((c) => [c.identity.caseKey, c]));

  const c209670 = byKey.get("openclaw/openclaw#209670");
  assert.ok(c209670);
  assert.equal(c209670.identity.caseRole, "coauthored_pr");
  assert.equal(c209670.identity.prAuthor, "roboclaw-bot");

  const c207143 = byKey.get("openclaw/openclaw#207143");
  assert.ok(c207143);
  assert.equal(c207143.identity.caseRole, "reviewed_pr");
  assert.equal(c207143.identity.prAuthor, "Tosko4");

  // Case 1: #198572 merged aggregate
  const c198572 = byKey.get("openclaw/openclaw#198572");
  assert.ok(c198572);
  assert.equal(c198572.archived, false, "old Robo cleanup marker must not archive newer Local session");
  assert.equal(c198572.ownership.activeOwner.kind, "local");
  assert.equal(c198572.ownership.activeOwner.shortLabel, "Yerel · Claude");
  assert.equal(c198572.ownership.pausedOwners.length, 1);
  assert.equal(c198572.ownership.pausedOwners[0]!.owner.kind, "robo");
  assert.equal(
    c198572.ownership.pausedOwners[0]!.lastHeadSha,
    "e8d3ea7fcd20544e125c955ed80eea0150468409",
    "must recover candidateSha from non-tail verified followup even when trailing followup is stale",
  );
  assert.equal(c198572.gitFacts.checks.length, 2);
  assert.equal(c198572.gitFacts.checks[1]!.exitCode, 1);
  assert.equal(c198572.gitFacts.scopeDriftDetected, true);
  assert.equal(c198572.gitFacts.unrelatedUpstreamCommits, 1974);
  assert.equal(c198572.prFacts.clawSweeperRating, "7/10");

  // Case 2: #201468 -> PR #201741 binding + uncut Markdown from replyFile
  const c201468 = byKey.get("openclaw/openclaw#201468");
  assert.ok(c201468);
  assert.equal(c201468.prFacts.binding?.number, 201741);
  assert.equal(c201468.prFacts.clawSweeperRating, "9/10");
  assert.match(c201468.turns[0]!.markdownReply, /\| `ws-drain\.ts` \| Onarıldı \|/);
  assert.match(c201468.turns[0]!.markdownReply, /drainOrderedFrames/);

  // Case 3: #216203 duplicate third-party PR #216568 (null turn budget must remain null, never 0!)
  const c216203 = byKey.get("openclaw/openclaw#216203");
  assert.ok(c216203);
  assert.equal(c216203.gitFacts.candidateSha, null);
  assert.equal(c216203.bridgeFacts.remainingTurnBudget, null);
  assert.equal(c216203.bridgeFacts.maxTurns, null);
  assert.equal(c216203.bridgeFacts.duplicateThirdPartyPrNumber, 216568);
  assert.equal(c216203.prFacts.ciState, "unknown");

  // Case 4: #206691 WSL/Windows worktree gitdir mismatch
  const c206691 = byKey.get("openclaw/openclaw#206691");
  assert.ok(c206691);
  assert.equal(c206691.gitFacts.worktreePathMismatch, true);
  assert.equal(c206691.gitFacts.candidateSha, "96e4cbde00112233445566778899aabbccddeeff");

  // Case 5: #202096 local owner + isolated 3-turn Robo consultation + 6 action_required fork workflows
  const c202096 = byKey.get("openclaw/openclaw#202096");
  assert.ok(c202096);
  assert.equal(c202096.ownership.activeOwner.kind, "local");
  assert.equal(c202096.ownership.totalConsultationTurns(), 3);
  assert.equal(c202096.contextAttachments.length, 0, "consult turns must remain isolated until injected");
  assert.equal(c202096.prFacts.ciState, "action_required");
  assert.equal(c202096.prFacts.actionRequiredWorkflowCount, 6);
});

test("F0 WorkCaseStore persists imported snapshots in STRICT SQLite without touching legacy files", async (t) => {
  const hudRoot = await createEmpiricalLegacyHudFixture();
  const dbDir = await fs.mkdtemp(path.join(os.tmpdir(), "odak-f0-sqlite-"));
  t.after(async () => {
    await fs.rm(hudRoot, { recursive: true, force: true });
    await fs.rm(dbDir, { recursive: true, force: true });
  });

  const beforeHashes = await hashDirectoryTree(hudRoot);
  const dbPath = path.join(dbDir, "odak-sahnesi.sqlite");

  const store = new WorkCaseStore(dbPath);
  const imported = await store.importFromLegacyHudRoot(hudRoot);
  assert.equal(imported.length, 7);
  store.close();

  const afterImportHashes = await hashDirectoryTree(hudRoot);
  assert.deepEqual(Object.fromEntries(afterImportHashes), Object.fromEntries(beforeHashes));

  // Re-open from disk and project views through ActionArbitrator
  const reopened = new WorkCaseStore(dbPath);
  try {
    const arbitrator = new ActionArbitrator();

    const activeList = reopened.listCases({ includeArchived: false });
    assert.equal(activeList.length, 7);

    const viewByKey = new Map(activeList.map((w) => [w.identity.caseKey, arbitrator.projectView(w)]));
    assert.equal(viewByKey.get("openclaw/openclaw#216203")?.primaryAction?.actionId, "stand_down_duplicate");
    assert.equal(viewByKey.get("openclaw/openclaw#207143")?.activeDomain, "external_review");
    assert.equal(viewByKey.get("openclaw/openclaw#207143")?.primaryAction?.actionId, "inspect_reviewed_pr_updates");

    for (const view of viewByKey.values()) {
      if (view.activeOwner.kind === "local") {
        assert.notEqual(
          view.primaryAction?.requiredOwner,
          "robo",
          `Case ${view.identity.caseKey} leaked a Robo primary action under local ownership`,
        );
      }
    }
  } finally {
    reopened.close();
  }
});

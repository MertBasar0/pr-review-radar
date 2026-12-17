import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExternalSessionDiscovery } from "../adapters/external-session-discovery.ts";
import { LiveMutationAdapter } from "../adapters/live-mutation-adapter.ts";
import { LiveRadarSweepAdapter } from "../adapters/live-radar-sweep-adapter.ts";
import { LocalAgentBridge } from "../adapters/local-agent-bridge.ts";
import { SurfaceDiscoveryAdapter } from "../adapters/surface-discovery-adapter.ts";
import { ActionArbitrator } from "../domain/action-arbitrator.ts";
import { WorkCase } from "../domain/work-case.ts";
import { OdakSahnesiSidecar } from "../rpc/sidecar-server.ts";
import { WorkCaseStore } from "../store/work-case-store.ts";

test("F5.1 ExternalSessionDiscovery correlates Antigravity, Codex, and Claude sessions read-only", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "odak-f5-sess-"));
  try {
    const brainId = "881792e6-3271-4bd8-80b6-59f9c16738fa";
    const agyLogDir = path.join(tmp, "brain", brainId, ".system_generated", "logs");
    await fs.mkdir(agyLogDir, { recursive: true });
    await fs.writeFile(
      path.join(agyLogDir, "transcript.jsonl"),
      JSON.stringify({ text: "Investigating openclaw/openclaw#153915 in openclaw-153915" }) + "\n",
      "utf8",
    );

    const codexDayDir = path.join(tmp, "codex", "2026", "12", "13");
    await fs.mkdir(codexDayDir, { recursive: true });
    await fs.writeFile(
      path.join(codexDayDir, "rollout-1.jsonl"),
      JSON.stringify({
        type: "session_meta",
        payload: { session_id: "codex-sess-153915", cwd: "E:\\openclaw-153915" },
      }) + "\n",
      "utf8",
    );

    const claudeProjDir = path.join(tmp, "claude", "E--openclaw-153915");
    await fs.mkdir(claudeProjDir, { recursive: true });
    await fs.writeFile(
      path.join(claudeProjDir, "claude-sess-abc.jsonl"),
      JSON.stringify({ cwd: "E:\\openclaw-153915", message: "rebasing branch" }) + "\n",
      "utf8",
    );

    const hudDir = path.join(tmp, "hud");
    await fs.mkdir(path.join(hudDir, "state"), { recursive: true });
    await fs.writeFile(
      path.join(hudDir, "state", "detected-agents.json"),
      JSON.stringify({
        agents: [
          { id: "bridge:robo-1", label: "Robo Browser", runtime: "win32", transport: "browser", ready: true, isRoboBrowser: true },
          { id: "wsl-claude", label: "Claude Code (WSL)", runtime: "wsl", transport: "acp", ready: true },
          { id: "win-codex", label: "Windows Codex", runtime: "win32", transport: "codex", ready: true },
        ],
      }),
      "utf8",
    );

    const discovery = new ExternalSessionDiscovery({
      antigravityBrainDir: path.join(tmp, "brain"),
      codexSessionsDir: path.join(tmp, "codex"),
      claudeProjectsDir: path.join(tmp, "claude"),
      hudRoot: hudDir,
    });

    const targets = await discovery.readDetectedAgentTargets(hudDir, { roboAvailable: false });
    assert.deepEqual(
      targets.map((t) => t.id),
      ["win-codex", "wsl-claude", "antigravity-ide"],
      "Robo browser targets must be excluded and win-codex / wsl-claude / antigravity-ide prioritized",
    );

    const arbitrator = new ActionArbitrator({ roboAvailable: false });
    const wc = new WorkCase({
      repo: "openclaw/openclaw",
      number: 153915,
      originKind: "pull_request",
      caseRole: "authored_pr",
      title: "feat(vercel-ai-gateway): DecisionProviderV1",
      gitFacts: {
        worktreePath: "E:/openclaw-153915",
        branch: "feat/vercel-ai-gateway-decision-provider",
        externalWorktree: true,
      },
    });

    const [enriched] = await discovery.enrichCaseViews([arbitrator.projectView(wc)]);
    assert.ok(enriched?.priorSessions);
    const kinds = enriched.priorSessions.map((s) => s.assistantKind).sort();
    assert.deepEqual(kinds, ["antigravity", "claude", "codex"]);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("F5.2 LocalAgentBridge blocks silent fake turns on unbound worktrees and supports Antigravity & continue flows", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "odak-f5-bridge-"));
  try {
    await fs.mkdir(path.join(tmp, "scripts"), { recursive: true });
    await fs.mkdir(path.join(tmp, "state", "handoffs"), { recursive: true });
    await fs.writeFile(path.join(tmp, "scripts", "handoff-launcher.mjs"), "// stub\n", "utf8");

    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const bridge = new LocalAgentBridge({
      hudRoot: tmp,
      stateSourceRoot: tmp,
      runner: async (file, args) => {
        calls.push({ file, args });
        return {
          stdout: JSON.stringify({
            ok: true,
            mode: "continue",
            issueNumber: 218001,
            handoffId: "hoff_real_218001",
            agentLabel: "Windows Codex",
          }),
          stderr: "",
        };
      },
    });

    const arbitrator = new ActionArbitrator({ roboAvailable: false });
    const liveAdapter = new LiveMutationAdapter({
      enabled: true,
      hudRoot: tmp,
      configSourceRoot: tmp,
      agentBridge: bridge,
    });

    const store = new WorkCaseStore(":memory:");
    const unboundPr = new WorkCase({
      repo: "openclaw/openclaw",
      number: 153915,
      originKind: "pull_request",
      caseRole: "authored_pr",
      title: "feat: external worktree PR",
      ownership: {
        activeOwner: {
          kind: "local",
          provider: "local-worktree",
          targetId: "local-worktree",
          label: "Yerel · openclaw-153915",
          shortLabel: "Yerel · openclaw-153915",
          handoffId: null,
          turnNumber: 1,
          worktreePath: "E:/nonexistent-wt-153915",
        },
      },
      prFacts: {
        binding: {
          number: 153915,
          url: "https://github.com/openclaw/openclaw/pull/153915",
          branch: "feat/test",
          base: "main",
          fork: null,
          author: "MertBasar0",
        },
        state: "open",
        mergeState: "DIRTY",
      },
    });
    store.upsertCase(unboundPr);

    const sidecar = new OdakSahnesiSidecar(store, arbitrator, { liveAdapter });

    // 1. Dispatching resolve_conflict_with_owner WITHOUT targetAgentId on unbound worktree MUST fail closed (no silent fake Tur #2!)
    const blockedRes = await sidecar.handleRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "intent.dispatch",
      params: {
        intent: {
          intentId: "test_block_fake_turn",
          caseKey: "openclaw/openclaw#153915",
          actionId: "resolve_conflict_with_owner",
        },
      },
    });
    assert.equal(blockedRes.error?.data?.errorCode, "TARGET_AGENT_REQUIRED");

    // 2. Dispatching WITH targetAgentId = "antigravity-ide" generates clipboard handoff brief cleanly
    const agyRes = await sidecar.handleRequest({
      jsonrpc: "2.0",
      id: 2,
      method: "intent.dispatch",
      params: {
        intent: {
          intentId: "test_agy_handoff",
          caseKey: "openclaw/openclaw#153915",
          actionId: "resolve_conflict_with_owner",
          targetAgentId: "antigravity-ide",
        },
      },
    });
    assert.equal(agyRes.error, undefined);
    const agyResult = agyRes.result as { receipt: { clipboardText?: string } };
    assert.match(agyResult.receipt.clipboardText ?? "", /mergeState: DIRTY/);

    // 3. Dispatching on an already-bound clawhandoff session calls real `handoff-launcher.mjs --mode continue`
    await fs.writeFile(
      path.join(tmp, "state", "handoffs", "session-issue-218001.json"),
      JSON.stringify({
        repo: "openclaw/openclaw",
        issueNumber: 218001,
        handoffId: "hoff_real_218001",
        requestId: "req_218001",
        turnId: "turn_1",
        phase: "settled",
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(tmp, "state", "handoffs", "job-issue-218001.json"),
      JSON.stringify({ repo: "openclaw/openclaw", issueNumber: 218001 }),
      "utf8",
    );

    const boundCase = new WorkCase({
      repo: "openclaw/openclaw",
      number: 218001,
      originKind: "issue",
      caseRole: "issue_work",
      title: "fix: active bound handoff",
      ownership: {
        activeOwner: {
          kind: "local",
          provider: "codex",
          targetId: "win-codex",
          label: "Windows Codex",
          shortLabel: "Yerel · Win-Codex",
          handoffId: "hoff_real_218001",
          requestId: "req_218001",
          turnId: "turn_1",
          turnNumber: 1,
        },
      },
    });
    store.upsertCase(boundCase);

    const contRes = await sidecar.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "intent.dispatch",
      params: {
        intent: {
          intentId: "test_real_continue",
          caseKey: "openclaw/openclaw#218001",
          actionId: "send_free_turn_message",
          expectedHandoffId: "hoff_real_218001",
          expectedTurnId: "turn_1",
          messageText: "Regresyon testini de ekle.",
        },
      },
    });
    assert.equal(contRes.error, undefined);
    assert.equal(calls.length, 1);
    assert.ok(calls[0]!.args.includes("continue"));
    assert.equal(store.getCase("openclaw/openclaw#218001")?.bridgeFacts.phase, "running");

    // 4. surface.startIssue creates a new issue_work WorkCase and prepares Antigravity handoff cleanly
    const surfStartRes = await sidecar.handleRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "surface.startIssue",
      params: {
        intentId: "test_surface_start_111631",
        repo: "openclaw/openclaw",
        issueNumber: 111631,
        title: "sessions_spawn subagents don't inherit tools.profile",
        targetAgentId: "antigravity-ide",
      },
    });
    assert.equal(surfStartRes.error, undefined);
    assert.ok(store.getCase("openclaw/openclaw#111631"));
    store.close();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("F5.3 SurfaceDiscoveryAdapter parses surface-brief opportunities, openIssues, and watch-report candidates", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "odak-f5-surf-"));
  try {
    await fs.mkdir(path.join(tmp, "state"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, "state", "surface-brief.json"),
      JSON.stringify({
        ok: true,
        topic: "sessions_spawn subagents",
        title: "sessions_spawn ve alt ajan yaşam döngüsü",
        repo: "openclaw/openclaw",
        generatedAt: "2026-12-13T00:00:00Z",
        generatedBy: "openclaw",
        counts: { mergedPrsSampled: 18, openPrs: 1, openIssues: 2, localMatchedFiles: 576 },
        statusCommentary: "Yüzey olgun.",
        contributionOpportunities: [
          {
            title: "Araç profili kalıtımını belgelemek",
            detail: "#111631 için yeniden üretim matrisi",
            refs: ["#111631"],
          },
        ],
        openIssues: [
          {
            number: 111631,
            untrustedTitle: "sessions_spawn subagents don't inherit tools.profile",
            author: "svdwalt007",
            commentsCount: 4,
            labels: ["P1", "clawsweeper:no-new-fix-pr", "issue-rating: 🦞 diamond lobster"],
            url: "https://github.com/openclaw/openclaw/issues/111631",
          },
        ],
      }),
      "utf8",
    );
    await fs.writeFile(
      path.join(tmp, "state", "watch-report.json"),
      JSON.stringify({
        repo: "openclaw/openclaw",
        activeCandidates: [
          {
            number: 219999,
            untrustedTitle: "fix: candidate issue",
            priorityFocus: true,
            priority: "P1",
            extractedPaths: ["src/agents/subagents.ts"],
          },
        ],
      }),
      "utf8",
    );

    const surf = new SurfaceDiscoveryAdapter({ hudRoot: tmp });
    const snap = await surf.readSnapshot();
    assert.equal(snap.candidates.length, 1);
    assert.equal(snap.candidates[0]?.number, 219999);
    assert.equal(snap.brief?.opportunities[0]?.primaryIssueNumber, 111631);
    assert.equal(snap.brief?.openIssues[0]?.noNewFixPr, true);
    assert.equal(snap.brief?.openIssues[0]?.priority, "P1");
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("F5.4 radar.sweep refreshes PR slices, archives newly merged PRs, and reconciles finished worker turns", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "odak-f5-sweep-"));
  try {
    await fs.mkdir(path.join(tmp, "state", "handoffs"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, "state", "config.json"),
      JSON.stringify({ viewerHandle: "MertBasar0", repositories: ["openclaw/openclaw"] }),
      "utf8",
    );

    const store = new WorkCaseStore(":memory:");
    // Existing PR #210001 was open in SQLite before the live GitHub sweep
    store.upsertCase(
      new WorkCase({
        repo: "openclaw/openclaw",
        number: 210001,
        originKind: "pull_request",
        caseRole: "authored_pr",
        title: "fix: merged overnight",
        prFacts: {
          binding: {
            number: 210001,
            url: "https://github.com/openclaw/openclaw/pull/210001",
            branch: "fix/overnight",
            base: "main",
            fork: null,
            author: "MertBasar0",
          },
          state: "open",
        },
      }),
    );

    // Existing local worker case #210002 was in phase="running" before worker finished on disk
    store.upsertCase(
      new WorkCase({
        repo: "openclaw/openclaw",
        number: 210002,
        originKind: "issue",
        caseRole: "issue_work",
        title: "fix: worker running",
        ownership: {
          activeOwner: {
            kind: "local",
            provider: "codex",
            targetId: "win-codex",
            label: "Windows Codex",
            shortLabel: "Yerel · Win-Codex",
            handoffId: "hoff_210002",
          },
        },
        bridgeFacts: { phase: "running" },
      }),
    );

    const sweepAdapter = new LiveRadarSweepAdapter({
      hudRoot: tmp,
      stateSourceRoot: tmp,
      customRunner: async (activePrs) => {
        assert.ok(activePrs.some((p) => p.number === 210001));
        // Simulate fresh authored slice written by GitHub sweep (#210003 newly opened, #210001 merged)
        await fs.writeFile(
          path.join(tmp, "state", "openclaw__openclaw-authored.json"),
          JSON.stringify([
            {
              number: 210003,
              title: "feat: freshly opened PR",
              url: "https://github.com/openclaw/openclaw/pull/210003",
              author: { login: "MertBasar0" },
              headRefName: "feat/fresh",
              mergeable: "MERGEABLE",
              mergeStateStatus: "CLEAN",
            },
          ]),
          "utf8",
        );
        // Simulate worker finishing turn on disk
        await fs.writeFile(
          path.join(tmp, "state", "handoffs", "session-issue-210002.json"),
          JSON.stringify({
            repo: "openclaw/openclaw",
            issueNumber: 210002,
            handoffId: "hoff_210002",
            turnId: "turn_done_2",
            turnNumber: 2,
            phase: "settled",
            lastReplySummary: "Kök neden onarıldı ve testler geçti.",
          }),
          "utf8",
        );
        return {
          ok: true,
          sweptAt: "2026-12-14T02:20:00.000Z",
          durationMs: 420,
          repositoriesSwept: ["openclaw/openclaw"],
          openPrCount: 1,
          closedOrMergedCount: 1,
          terminalPrUpdates: new Map([["openclaw/openclaw#210001", "merged"]]),
          warning: null,
        };
      },
    });

    const sidecar = new OdakSahnesiSidecar(store, new ActionArbitrator(), {
      syncSourceRoot: tmp,
      radarSweepAdapter: sweepAdapter,
    });

    const res = await sidecar.handleRequest({
      jsonrpc: "2.0",
      id: 99,
      method: "radar.sweep",
      params: { includeArchived: false },
    });
    assert.equal(res.error, undefined);
    const result = res.result as {
      ok: boolean;
      openPrCount: number;
      closedOrMergedCount: number;
      lastSweepAt: string;
      cases: Array<{ identity: { caseKey: string } }>;
    };
    assert.equal(result.ok, true);
    assert.equal(result.closedOrMergedCount, 1);
    assert.equal(result.lastSweepAt, "2026-12-14T02:20:00.000Z");

    // #210001 was merged & archived; #210003 appeared; #210002 transitioned to settled with new agent turn!
    const mergedCase = store.getCase("openclaw/openclaw#210001");
    assert.equal(mergedCase?.prFacts.state, "merged");
    assert.equal(mergedCase?.archived, true);
    assert.ok(!result.cases.some((c) => c.identity.caseKey === "openclaw/openclaw#210001"));
    assert.ok(result.cases.some((c) => c.identity.caseKey === "openclaw/openclaw#210003"));

    const settledCase = store.getCase("openclaw/openclaw#210002");
    assert.equal(settledCase?.bridgeFacts.phase, "settled");
    assert.ok((settledCase?.turns.length ?? 0) >= 1);
    store.close();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("F5.5 reconcileIssuesAndDiscoveryState prunes closed issues from surface-brief, watch-report, and active issue_work cases", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "odak-f5-reconcile-"));
  try {
    await fs.mkdir(path.join(tmp, "state"), { recursive: true });
    await fs.writeFile(
      path.join(tmp, "state", "surface-brief.json"),
      JSON.stringify({
        ok: true,
        topic: "sessions_spawn subagents",
        title: "sessions_spawn yüzeyi",
        repo: "openclaw/openclaw",
        generatedAt: "2026-12-10T00:00:00Z",
        generatedBy: "openclaw",
        counts: { mergedPrsSampled: 10, openPrs: 2, openIssues: 2, localMatchedFiles: 12 },
        statusCommentary: "Test özeti.",
        contributionOpportunities: [
          {
            title: "Kapanmış fırsat",
            detail: "#206691 çözüldü",
            refs: ["#206691"],
          },
          {
            title: "Açık fırsat",
            detail: "#205438 hala açık",
            refs: ["#206691", "#205438"],
          },
        ],
        openPrs: [
          { number: 198633, untrustedTitle: "open pr" },
          { number: 190001, untrustedTitle: "merged pr" },
        ],
        openIssues: [
          {
            number: 206691,
            untrustedTitle: "already closed issue",
            commentsCount: 1,
            labels: ["P2"],
          },
          {
            number: 205438,
            untrustedTitle: "still open issue",
            commentsCount: 2,
            labels: ["P1"],
          },
        ],
      }),
      "utf8",
    );

    await fs.writeFile(
      path.join(tmp, "state", "watch-report.json"),
      JSON.stringify({
        ok: true,
        capturedAt: "2026-12-10T00:00:00Z",
        repo: "openclaw/openclaw",
        activeCandidates: [
          { number: 216203, untrustedTitle: "closed candidate", priority: "P2" },
          { number: 222598, untrustedTitle: "open clean candidate", priority: "P2" },
          { number: 222600, untrustedTitle: "now has linked PR", priority: "P2" },
        ],
      }),
      "utf8",
    );

    const adapter = new LiveRadarSweepAdapter({ hudRoot: tmp, stateSourceRoot: tmp });
    const terminalUpdates = new Map<string, "merged" | "closed">();
    const fakeFacts = new Map([
      [206691, { number: 206691, typename: "Issue" as const, state: "CLOSED" as const }],
      [
        205438,
        {
          number: 205438,
          typename: "Issue" as const,
          state: "OPEN" as const,
          title: "still open issue (updated)",
          commentsCount: 5,
          labels: ["P1", "clawsweeper:linked-pr-open"],
        },
      ],
      [198633, { number: 198633, typename: "PullRequest" as const, state: "OPEN" as const }],
      [190001, { number: 190001, typename: "PullRequest" as const, state: "MERGED" as const }],
      [216203, { number: 216203, typename: "Issue" as const, state: "CLOSED" as const }],
      [
        222598,
        {
          number: 222598,
          typename: "Issue" as const,
          state: "OPEN" as const,
          labels: ["P2", "clawsweeper:queueable-fix"],
        },
      ],
      [
        222600,
        {
          number: 222600,
          typename: "Issue" as const,
          state: "OPEN" as const,
          labels: ["P2", "clawsweeper:linked-pr-open"],
        },
      ],
    ]);

    await adapter.reconcileIssuesAndDiscoveryState({
      defaultRepo: "openclaw/openclaw",
      activeIssues: [
        { repo: "openclaw/openclaw", number: 206691 },
        { repo: "openclaw/openclaw", number: 205438 },
      ],
      sweptAt: "2026-12-14T20:45:00.000Z",
      terminalUpdates,
      injectedFactsByRepo: new Map([["openclaw/openclaw", fakeFacts]]),
    });

    // 1. Closed active issue #206691 marked terminal "closed", open #205438 untouched
    assert.equal(terminalUpdates.get("openclaw/openclaw#206691"), "closed");
    assert.equal(terminalUpdates.has("openclaw/openclaw#205438"), false);

    // 2. SurfaceDiscoveryAdapter now reads pruned & refreshed snapshot
    const surf = new SurfaceDiscoveryAdapter({ hudRoot: tmp });
    const snap = await surf.readSnapshot();
    assert.equal(snap.brief?.verifiedAt, "2026-12-14T20:45:00.000Z");
    assert.deepEqual(
      snap.brief?.openIssues.map((i) => i.number),
      [205438],
      "Closed issue #206691 must be pruned from brief.openIssues",
    );
    assert.equal(snap.brief?.openIssues[0]?.commentsCount, 5);
    assert.equal(snap.brief?.openIssues[0]?.linkedPrOpen, true);
    assert.equal(snap.brief?.counts.openIssues, 1);
    assert.equal(snap.brief?.counts.openPrs, 1);
    assert.equal(
      snap.brief?.opportunities.length,
      1,
      "Opportunity referencing only closed #206691 must be pruned",
    );
    assert.deepEqual(snap.brief?.opportunities[0]?.refs, ["#205438"]);
    assert.deepEqual(
      snap.candidates.map((c) => c.number),
      [222598],
      "Closed #216203 and linked-PR #222600 candidates must be pruned from activeCandidates",
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("F5.6 surface.startIssue returns immediately on slow worktree launch, streams launch-progress.json, and reconciles worker completion", async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "odak-f5-slowlaunch-"));
  try {
    await fs.mkdir(path.join(tmp, "scripts"), { recursive: true });
    await fs.mkdir(path.join(tmp, "state", "handoffs"), { recursive: true });
    await fs.writeFile(path.join(tmp, "scripts", "handoff-launcher.mjs"), "// stub\n", "utf8");
    await fs.writeFile(
      path.join(tmp, "state", "detected-agents.json"),
      JSON.stringify({
        agents: [
          {
            id: "win-codex",
            label: "Windows Codex · GPT-6.2 Sol",
            runtime: "win32",
            transport: "codex",
            ready: true,
            supportsWorktree: true,
            targetConfig: { targetId: "win-codex" },
          },
        ],
      }),
      "utf8",
    );

    let resolveSlowLaunch!: (val: { stdout: string; stderr: string }) => void;
    let capturedArgs: readonly string[] = [];
    let capturedPromptText = "";
    const slowPromise = new Promise<{ stdout: string; stderr: string }>((res) => {
      resolveSlowLaunch = res;
    });

    const bridge = new LocalAgentBridge({
      hudRoot: tmp,
      stateSourceRoot: tmp,
      fastLaunchWaitMs: 40,
      runner: async (_file, args) => {
        capturedArgs = args;
        const pfIdx = args.indexOf("--prompt-file");
        if (pfIdx >= 0 && args[pfIdx + 1]) {
          capturedPromptText = await fs.readFile(args[pfIdx + 1]!, "utf8");
        }
        return await slowPromise;
      },
    });

    const store = new WorkCaseStore(":memory:");
    const arbitrator = new ActionArbitrator({ roboAvailable: false });
    const liveAdapter = new LiveMutationAdapter({
      enabled: true,
      hudRoot: tmp,
      configSourceRoot: tmp,
      agentBridge: bridge,
    });
    const sidecar = new OdakSahnesiSidecar(store, arbitrator, {
      liveAdapter,
      syncSourceRoot: tmp,
    });

    const t0 = Date.now();
    const startRes = await sidecar.handleRequest({
      jsonrpc: "2.0",
      id: 501,
      method: "surface.startIssue",
      params: {
        intentId: "test_slow_surface_226999",
        repo: "openclaw/openclaw",
        issueNumber: 226999,
        title: "fix: long git worktree bootstrap",
        targetAgentId: "win-codex",
        messageText: "Önce kapsamlı birim testi yaz.",
      },
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(startRes.error, undefined);
    assert.ok(elapsedMs < 1_000, `Expected fast Stage-1 response (<1s), got ${elapsedMs}ms`);
    assert.ok(capturedArgs.includes("--prompt-file"));
    assert.equal(capturedPromptText, "Önce kapsamlı birim testi yaz.");

    const stage1Result = startRes.result as {
      case: { verdict: { stamp: string }; urgency: string; activeOwner: { shortLabel: string } };
    };
    assert.equal(stage1Result.case.verdict.stamp, "BAŞLATILIYOR");
    assert.equal(stage1Result.case.urgency, "waiting");
    assert.equal(stage1Result.case.activeOwner.shortLabel, "Yerel · Win-Codex");

    // Simulate handoff-launcher writing step 3/4 to launch-progress.json while worktree is preparing
    await fs.writeFile(
      path.join(tmp, "state", "handoffs", "launch-progress.json"),
      JSON.stringify({
        issueNumber: 226999,
        step: "3/4",
        detail: "#226999 için izole Git worktree hazırlanıyor...",
        updatedAt: new Date().toISOString(),
      }),
      "utf8",
    );

    const midList = await sidecar.handleRequest({
      jsonrpc: "2.0",
      id: 502,
      method: "cases.list",
      params: { resync: true },
    });
    const midCases = (midList.result as { cases: Array<{ identity: { number: number }; verdict: { stamp: string; sentence: string } }> }).cases;
    const midHit = midCases.find((c) => c.identity.number === 226999);
    assert.equal(midHit?.verdict.stamp, "BAŞLATILIYOR");
    assert.match(midHit?.verdict.sentence ?? "", /3\/4 · #226999 için izole Git worktree/);

    // Now finish the slow launcher and verify background listener updates SQLite to ÇALIŞIYOR with handoffId!
    resolveSlowLaunch({
      stdout: JSON.stringify({
        ok: true,
        handoffId: "hoff_226999_live",
        worktreePath: "E:\\pr-review-radar-hud\\state\\worktrees\\issue-226999",
        agentLabel: "Windows Codex · GPT-6.2 Sol",
      }),
      stderr: "",
    });
    await new Promise((r) => setTimeout(r, 40));

    const afterWork = store.getCase("openclaw/openclaw#226999");
    assert.equal(afterWork?.bridgeFacts.phase, "running");
    assert.equal(afterWork?.ownership.activeOwner.handoffId, "hoff_226999_live");
    assert.equal(
      afterWork?.gitFacts.worktreePath,
      "E:\\pr-review-radar-hud\\state\\worktrees\\issue-226999",
    );
    const afterView = arbitrator.projectView(afterWork!);
    assert.equal(afterView.verdict.stamp, "ÇALIŞIYOR");
    store.close();
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test("F5.7 race guard catches 'I'd like to work on this', parses exit-1 launcher JSON errors, supports --allow-analysis-only, and force-cleans dirty HUD worktrees safely", async () => {
  const { isClaimComment } = await import("../../scripts/claim-signals.mjs");
  assert.equal(
    isClaimComment(
      "Hi, I'd like to work on this issue. I've reviewed findPersistedAuthProfileCredentialAsync.",
    ),
    true,
  );
  assert.equal(isClaimComment("Here is my stack trace and reproduction steps."), false);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "odak-f5-raceclean-"));
  try {
    await fs.mkdir(path.join(tmp, "scripts"), { recursive: true });
    await fs.mkdir(path.join(tmp, "state", "handoffs"), { recursive: true });
    const dirtyHudWt = path.join(tmp, "state", "worktrees", "issue-226056");
    const externalUserWt = path.join(os.tmpdir(), `odak-ext-user-wt-${Date.now()}`);
    await fs.mkdir(dirtyHudWt, { recursive: true });
    await fs.mkdir(externalUserWt, { recursive: true });
    await fs.writeFile(path.join(dirtyHudWt, "dirty.ts"), "export const x = 1;\n", "utf8");
    await fs.writeFile(path.join(externalUserWt, "precious.ts"), "export const keep = true;\n", "utf8");
    await fs.writeFile(path.join(tmp, "scripts", "handoff-launcher.mjs"), "// stub\n", "utf8");
    await fs.writeFile(
      path.join(tmp, "state", "detected-agents.json"),
      JSON.stringify({
        agents: [
          {
            id: "wsl-claude",
            label: "Claude Code (WSL · ACP)",
            runtime: "wsl",
            transport: "acp",
            ready: true,
            supportsWorktree: true,
            targetConfig: { targetId: "wsl-claude" },
          },
        ],
      }),
      "utf8",
    );

    let lastArgs: readonly string[] = [];
    let shouldRejectExit1 = true;

    const bridge = new LocalAgentBridge({
      hudRoot: tmp,
      stateSourceRoot: tmp,
      runner: async (_file, args) => {
        lastArgs = args;
        if (shouldRejectExit1) {
          throw Object.assign(new Error("Command failed: node.exe handoff-launcher.mjs"), {
            code: 1,
            stdout: JSON.stringify({
              ok: false,
              code: "ALREADY_CLAIMED",
              message: "Issue #226056 üzerinde @MohamedIlzam işi üstlendiğini yazmış.",
            }),
            stderr: "",
          });
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            handoffId: "hoff_44925_analysis",
            worktreePath: path.join(tmp, "state", "worktrees", "issue-44925"),
            agentLabel: "Claude Code (WSL · ACP)",
          }),
          stderr: "",
        };
      },
    });

    const store = new WorkCaseStore(":memory:");
    const arbitrator = new ActionArbitrator({ roboAvailable: false });
    const liveAdapter = new LiveMutationAdapter({
      enabled: true,
      hudRoot: tmp,
      configSourceRoot: tmp,
      agentBridge: bridge,
      runner: async (file, args) => {
        if (file === "git" && args.includes("status")) {
          return { stdout: " M dirty.ts\n", stderr: "" };
        }
        return { stdout: "", stderr: "" };
      },
    });
    const sidecar = new OdakSahnesiSidecar(store, arbitrator, {
      liveAdapter,
      syncSourceRoot: tmp,
    });

    // 1. Default candidate launch omits --override-claim-check and surfaces clean Turkish JSON error on exit=1!
    const claimedRes = await sidecar.handleRequest({
      jsonrpc: "2.0",
      id: 701,
      method: "surface.startIssue",
      params: {
        intentId: "test_race_block_226056",
        repo: "openclaw/openclaw",
        issueNumber: 226056,
        title: "fix: race lost",
        targetAgentId: "wsl-claude",
      },
    });
    assert.equal(lastArgs.includes("--override-claim-check"), false);
    assert.equal(claimedRes.error?.data?.errorCode, "ALREADY_CLAIMED");
    assert.match(claimedRes.error?.message ?? "", /@MohamedIlzam işi üstlendiğini yazmış/);

    // 2. Opportunity / analysis launch passes --allow-analysis-only and --no-claim
    shouldRejectExit1 = false;
    const analysisRes = await sidecar.handleRequest({
      jsonrpc: "2.0",
      id: 702,
      method: "surface.startIssue",
      params: {
        intentId: "test_opp_44925",
        repo: "openclaw/openclaw",
        issueNumber: 44925,
        title: "Alt ajan tamamlanma kaybı matrisi",
        targetAgentId: "wsl-claude",
        allowAnalysisOnly: true,
      },
    });
    assert.equal(analysisRes.error, undefined);
    assert.equal(lastArgs.includes("--allow-analysis-only"), true);
    assert.equal(lastArgs.includes("--no-claim"), true);

    // 3. Force-cleaning a dirty HUD worktree deletes state/worktrees/issue-226056 while NEVER deleting external user worktrees!
    const raceLostCase = new WorkCase({
      repo: "openclaw/openclaw",
      number: 226056,
      originKind: "issue",
      caseRole: "issue_work",
      title: "discarded race-lost worktree",
      ownership: {
        activeOwner: {
          kind: "local",
          provider: "codex",
          targetId: "win-codex",
          label: "Windows Codex",
          shortLabel: "Yerel · Win-Codex",
          handoffId: "hoff_226056",
          worktreePath: dirtyHudWt,
        },
        pausedOwners: [
          {
            pausedId: "paused_ext_1",
            owner: {
              kind: "local",
              provider: "antigravity",
              targetId: "antigravity-ide",
              label: "Antigravity Harici",
              shortLabel: "Yerel · Antigravity",
              worktreePath: externalUserWt,
            },
            pausedAt: new Date().toISOString(),
            reason: "Harici kullanıcı dizini",
            lastHeadSha: null,
            estimatedBytes: 1024,
          },
        ],
      },
      gitFacts: { worktreePath: dirtyHudWt },
    });
    store.upsertCase(raceLostCase);

    const cleanRes = await sidecar.handleRequest({
      jsonrpc: "2.0",
      id: 703,
      method: "intent.dispatch",
      params: {
        intent: {
          intentId: "test_force_clean_226056",
          caseKey: "openclaw/openclaw#226056",
          actionId: "archive_and_clean",
          expectedHandoffId: "hoff_226056",
          cleanDisk: true,
          forceCleanDirty: true,
        },
      },
    });
    assert.equal(cleanRes.error, undefined);
    const hudStillExists = await fs.stat(dirtyHudWt).then(() => true).catch(() => false);
    const extStillExists = await fs.stat(externalUserWt).then(() => true).catch(() => false);
    assert.equal(hudStillExists, false, "Dirty HUD-managed worktree must be removed when forceCleanDirty=true");
    assert.equal(extStillExists, true, "External user worktree must NEVER be deleted even with forceCleanDirty=true");
    store.close();
    await fs.rm(externalUserWt, { recursive: true, force: true });
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

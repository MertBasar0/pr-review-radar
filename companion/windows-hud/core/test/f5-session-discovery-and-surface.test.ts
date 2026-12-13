import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ExternalSessionDiscovery } from "../adapters/external-session-discovery.ts";
import { LiveMutationAdapter } from "../adapters/live-mutation-adapter.ts";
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

import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { ActionId, AgentOwner } from "../../contracts/types.ts";
import {
  ActionArbitrator,
  OdakSahnesiSidecar,
  OwnershipState,
  WorkCase,
  WorkCaseStore,
} from "../index.ts";

function makeLocalOwner(overrides: Partial<AgentOwner> = {}): AgentOwner {
  return {
    kind: "local",
    provider: "claude",
    targetId: "claude-desktop-code",
    label: "Yerel Ajan · Claude Code",
    shortLabel: "Yerel · Claude",
    handoffId: "hoff_local_1",
    requestId: "req_local_1",
    turnId: "turn_local_2",
    turnNumber: 2,
    maxTurns: 5,
    worktreePath: "state/worktrees/issue-198572",
    ...overrides,
  };
}

function makeRoboOwner(overrides: Partial<AgentOwner> = {}): AgentOwner {
  return {
    kind: "robo",
    provider: "robo",
    targetId: "robo-session-1",
    label: "Robo · Uzak PR Oturumu",
    shortLabel: "Robo",
    handoffId: "hoff_robo_1",
    requestId: "req_robo_1",
    turnId: "turn_robo_1",
    turnNumber: 1,
    remoteSessionKey: "chat_robo_1",
    ...overrides,
  };
}

test("F1 Invariant 1 (Zero Robo Primary Leak): locally owned cases never emit Robo primary CTAs across any domain", () => {
  const arbitrator = new ActionArbitrator();

  const scenarios: Array<{ name: string; build: () => WorkCase }> = [
    {
      name: "collaboration with paused Robo session + Robo consult + hallucinated start_robo_work proposal",
      build: () => {
        const ownership = new OwnershipState({ activeOwner: makeRoboOwner() });
        ownership.transferOwnership(makeLocalOwner(), {
          reason: "Yerel Claude oturumuna devredildi",
          lastHeadSha: "1111111111111111111111111111111111111111",
        });
        const consult = ownership.openConsultation({ peerKind: "robo" });
        ownership.appendConsultationTurn(consult.consultId, {
          turnId: "ct_1",
          operationId: "op_1",
          question: "Robo fikrin nedir?",
          answer: "Bence dikkatli ol.",
        });
        return new WorkCase({
          repo: "openclaw/openclaw",
          number: 198572,
          title: "fix(agents): isolate child session registry",
          ownership,
          turns: [
            {
              turnId: "turn_local_2",
              handoffId: "hoff_local_1",
              turnNumber: 2,
              speaker: "agent",
              ownerKind: "local",
              ownerLabel: "Yerel Ajan · Claude Code",
              markdownReply: "İnceledim.",
              nextActionProposal: {
                // Even if an upstream parser/turn erroneously proposed start_robo_work!
                actionId: "start_robo_work",
                verb: "Robo ile devam et",
                detail: "Robo oturumu",
                rationale: "Hatalı öneri",
                responseMode: "free_conversation",
              },
              createdAt: "2026-12-11T09:00:00.000Z",
            },
          ],
        });
      },
    },
    {
      name: "recovery domain (WSL worktree mismatch)",
      build: () =>
        new WorkCase({
          repo: "openclaw/openclaw",
          number: 206691,
          title: "fix: worktree path mismatch",
          ownership: { activeOwner: makeLocalOwner() },
          gitFacts: {
            candidateSha: "96e4cbde00112233445566778899aabbccddeeff",
            worktreePathMismatch: true,
            verificationState: "pending",
          },
          bridgeFacts: { phase: "verification_pending" },
        }),
    },
    {
      name: "verification domain (Oxlint failure + scope drift)",
      build: () =>
        new WorkCase({
          repo: "openclaw/openclaw",
          number: 198572,
          title: "fix: verification failure",
          ownership: { activeOwner: makeLocalOwner() },
          gitFacts: {
            candidateSha: "e8d3ea7fcd20544e125c955ed80eea0150468409",
            scopeDriftDetected: true,
            unrelatedUpstreamCommits: 1974,
            checks: [{ command: "pnpm oxlint", exitCode: 1 }],
          },
        }),
    },
    {
      name: "pull_request domain (open PR with new verified local candidate)",
      build: () =>
        new WorkCase({
          repo: "openclaw/openclaw",
          number: 201468,
          title: "fix: update existing PR",
          ownership: { activeOwner: makeLocalOwner() },
          gitFacts: {
            candidateSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
            checks: [{ command: "pnpm vitest run", exitCode: 0 }],
          },
          prFacts: {
            binding: {
              number: 201741,
              url: "https://github.com/openclaw/openclaw/pull/201741",
              branch: "fix/ws-drain",
              base: "main",
              fork: "MertBasar0/openclaw",
              author: "MertBasar0",
            },
            state: "open",
            headSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          },
        }),
    },
  ];

  for (const scenario of scenarios) {
    const work = scenario.build();
    const view = arbitrator.projectView(work);

    assert.equal(view.activeOwner.kind, "local", scenario.name);
    assert.ok(view.primaryAction, `Expected primaryAction in ${scenario.name}`);
    assert.notEqual(view.primaryAction.requiredOwner, "robo", scenario.name);
    assert.notEqual(view.primaryAction.actionId, "start_robo_work", scenario.name);
    assert.doesNotMatch(
      `${view.primaryAction.verb} ${view.primaryAction.detail}`,
      /robo/i,
      `Primary CTA text must never mention Robo on locally owned work (${scenario.name})`,
    );
    assert.equal(
      view.legalActionIds.includes("start_robo_work"),
      false,
      `start_robo_work must not be legal in ${scenario.name}`,
    );

    // Secondary menu MUST offer "Robo'ya danış" and "Robo'ya devret…", strictly isolated there
    const consultSec = view.secondaryActions.find((s) => s.actionId === "consult_peer_agent");
    const transferSec = view.secondaryActions.find((s) => s.actionId === "transfer_ownership");
    assert.equal(consultSec?.label, "Robo'ya danış", scenario.name);
    assert.equal(transferSec?.label, "Robo'ya devret…", scenario.name);
    assert.equal(typeof view.telemetry.consultationTurnCount, "number", scenario.name);

    // Direct execution attempt of start_robo_work MUST fail closed in core
    assert.throws(
      () =>
        arbitrator.executeIntent(work, {
          intentId: "illegal_robo_1",
          caseKey: work.identity.caseKey,
          actionId: "start_robo_work",
        }),
      { code: "ILLEGAL_ACTION_FOR_STATE" },
    );
  }
});

test("F1 Invariant 2 (PR Binding, Duplicate PR #216203, and Fork CI action_required #202096 guards)", () => {
  const arbitrator = new ActionArbitrator();

  // 2A: Existing bound PR (#201741) blocks hallucinated `publish_new_pr` and remaps to `push_pr_update`
  const boundPrCase = new WorkCase({
    repo: "openclaw/openclaw",
    number: 201468,
    title: "fix(gateway): frame ordering",
    ownership: { activeOwner: makeLocalOwner() },
    gitFacts: {
      candidateSha: "9999999999999999999999999999999999999999",
      checks: [{ command: "pnpm vitest run", exitCode: 0 }],
    },
    prFacts: {
      binding: {
        number: 201741,
        url: "https://github.com/openclaw/openclaw/pull/201741",
        branch: "fix/frame-order",
        base: "main",
        fork: "MertBasar0/openclaw",
        author: "MertBasar0",
      },
      state: "open",
      headSha: "8888888888888888888888888888888888888888",
    },
    turns: [
      {
        turnId: "turn_local_2",
        handoffId: "hoff_local_1",
        turnNumber: 2,
        speaker: "agent",
        ownerKind: "local",
        ownerLabel: "Yerel Ajan · Claude Code",
        markdownReply: "Yeni commit hazır.",
        nextActionProposal: {
          actionId: "publish_new_pr",
          rationale: "Yeni PR açalım",
          responseMode: "draft_approval",
        },
        createdAt: "2026-12-11T09:10:00.000Z",
      },
    ],
  });

  const boundView = arbitrator.projectView(boundPrCase);
  assert.equal(boundView.legalActionIds.includes("publish_new_pr"), false);
  assert.equal(boundView.primaryAction?.actionId, "push_pr_update");
  assert.equal(boundView.primaryAction?.guardOverrodeProposal, true);
  assert.match(boundView.primaryAction?.detail ?? "", /PR #201741/);

  // 2B: Duplicate third-party PR (#216203 -> #216568) with null candidateSha forces `stand_down_duplicate`
  const dupCase = new WorkCase({
    repo: "openclaw/openclaw",
    number: 216203,
    title: "fix: duplicate issue",
    ownership: { activeOwner: makeLocalOwner() },
    gitFacts: { candidateSha: null },
    bridgeFacts: { phase: "settled", duplicateThirdPartyPrNumber: 216568 },
  });

  const dupView = arbitrator.projectView(dupCase);
  assert.equal(dupView.activeDomain, "intake");
  assert.equal(dupView.primaryAction?.actionId, "stand_down_duplicate");
  assert.equal(dupView.responseStage.mode, "guided_decision");
  assert.equal(dupView.responseStage.options?.length, 3);
  assert.equal(dupView.legalActionIds.includes("publish_new_pr"), false);

  // 2C: Fork CI `action_required` (#202096) emits `prepare_ci_approval_request` with `waiting` urgency (not a false code-fix loop!)
  const forkCiCase = new WorkCase({
    repo: "openclaw/openclaw",
    number: 202096,
    originKind: "pull_request",
    title: "fix(telegram): thread coercion",
    ownership: { activeOwner: makeLocalOwner() },
    gitFacts: {
      candidateSha: "4455667788990011223344556677889900112233",
      checks: [{ command: "pnpm vitest run", exitCode: 0 }],
    },
    prFacts: {
      binding: {
        number: 202096,
        url: "https://github.com/openclaw/openclaw/pull/202096",
        branch: "fix/telegram-thread",
        base: "main",
        fork: "MertBasar0/openclaw",
        author: "MertBasar0",
      },
      state: "open",
      headSha: "4455667788990011223344556677889900112233",
      ciState: "action_required",
      actionRequiredWorkflowCount: 6,
      failingCheckNames: [],
    },
  });

  const ciView = arbitrator.projectView(forkCiCase);
  assert.equal(ciView.primaryAction?.actionId, "prepare_ci_approval_request");
  assert.equal(ciView.urgency, "waiting");
  assert.match(ciView.responseStage.ciApprovalNote ?? "", /6 workflow\(s\) are currently in action_required/);
});

test("F1 Invariant 3 (Controlled Side Consultation Transfer): consult never mutates owner and enters prompt only via inject_consult_note", () => {
  const arbitrator = new ActionArbitrator();
  const work = new WorkCase({
    repo: "openclaw/openclaw",
    number: 202096,
    title: "fix(telegram): thread coercion",
    ownership: { activeOwner: makeLocalOwner() },
  });

  // 1. Consult Robo in isolated side thread
  arbitrator.executeIntent(work, {
    intentId: "int_consult_1",
    caseKey: work.identity.caseKey,
    actionId: "consult_peer_agent",
    messageText: "ci-gate neden bekliyor?",
  });
  const thread = [...work.ownership.consultations.values()][0]!;
  thread.turns[0]!.answer = "Fork workflow'ları action_required durumunda; yama üretmeyin.";

  assert.equal(work.ownership.activeOwner.kind, "local");
  assert.equal(work.contextAttachments.length, 0, "Consult answer must NEVER auto-enter active owner context");

  // 2. Explicitly inject Turn #1 note to active owner
  const injectReceipt = arbitrator.executeIntent(work, {
    intentId: "int_inject_1",
    caseKey: work.identity.caseKey,
    actionId: "inject_consult_note",
    consultId: thread.consultId,
    consultTurnNumber: 1,
  });
  assert.equal(injectReceipt.ok, true);
  assert.equal(work.ownership.activeOwner.kind, "local");
  assert.equal(work.contextAttachments.length, 1);
  assert.match(work.contextAttachments[0]!.sourceLabel, /Robo · Danışma Tur #1/);

  // 3. Send free turn message -> consumes attached consult note chip into active local owner's turn
  arbitrator.executeIntent(work, {
    intentId: "int_chat_1",
    caseKey: work.identity.caseKey,
    actionId: "send_free_turn_message",
    messageText: "Bu danışma tespitine göre PR notunu hazırlayalım.",
  });

  assert.equal(work.contextAttachments.length, 0, "Consumed attachment chips must clear after send");
  const lastTurn = work.turns.at(-1)!;
  assert.equal(lastTurn.speaker, "user");
  assert.equal(lastTurn.ownerKind, "local");
  assert.match(lastTurn.markdownReply, /\[Bağlam Eki · Robo · Danışma Tur #1\]: Fork workflow'ları action_required/);
  assert.match(lastTurn.markdownReply, /Bu danışma tespitine göre PR notunu hazırlayalım\./);
});

test("F1 Invariant 4 (Paused Prior Owners & Shared-Fate Archive/Cleanup): transfer preserves outgoing owner as paused and closure cleans all together", () => {
  const arbitrator = new ActionArbitrator();
  const work = new WorkCase({
    repo: "openclaw/openclaw",
    number: 198572,
    title: "fix(agents): child session registry",
    ownership: { activeOwner: makeLocalOwner({ worktreePath: "state/worktrees/issue-198572" }) },
    gitFacts: {
      worktreePath: "state/worktrees/issue-198572",
      candidateSha: "aaaa1111aaaa1111aaaa1111aaaa1111aaaa1111",
      estimatedBytes: 48_000_000,
    },
  });

  // Add a side consultation too so all 3 roles (active_owner, paused_owner, consultation) exist
  work.ownership.openConsultation({ consultId: "consult_peer_1", peerKind: "robo" });

  // 1. Explicit transfer Local -> Robo
  arbitrator.executeIntent(work, {
    intentId: "int_transfer_to_robo",
    caseKey: work.identity.caseKey,
    actionId: "transfer_ownership",
    nextOwner: makeRoboOwner(),
  });

  assert.equal(work.ownership.activeOwner.kind, "robo");
  assert.equal(work.ownership.pausedOwners.length, 1);
  const pausedLocal = work.ownership.pausedOwners[0]!;
  assert.equal(pausedLocal.owner.kind, "local");
  assert.equal(pausedLocal.owner.handoffId, "hoff_local_1");
  assert.equal(pausedLocal.estimatedBytes, 48_000_000);

  // 2. Resume paused Local owner -> Robo becomes paused, Local becomes active again without data loss
  arbitrator.executeIntent(work, {
    intentId: "int_resume_local",
    caseKey: work.identity.caseKey,
    actionId: "resume_paused_owner",
    pausedId: pausedLocal.pausedId,
  });

  assert.equal(work.ownership.activeOwner.kind, "local");
  assert.equal(work.ownership.activeOwner.handoffId, "hoff_local_1");
  assert.equal(work.ownership.pausedOwners.length, 1);
  assert.equal(work.ownership.pausedOwners[0]!.owner.kind, "robo");

  // 3. Shared-fate Archive & Clean closes active Local + paused Robo + Consultation together
  const closeReceipt = arbitrator.executeIntent(work, {
    intentId: "int_close_all",
    caseKey: work.identity.caseKey,
    actionId: "archive_and_clean",
    cleanDisk: true,
  });

  assert.equal(closeReceipt.ok, true);
  assert.equal(work.archived, true);
  assert.ok(work.cleanedAt);
  const roles = (closeReceipt.sharedFateTargets ?? []).map((t) => t.role).sort();
  assert.deepEqual(roles, ["active_owner", "consultation", "paused_owner"]);
  assert.ok(
    closeReceipt.sharedFateTargets!.every((t) => t.actionTaken === "archived_and_cleaned"),
  );
  assert.equal(work.gitFacts.estimatedBytes, 0);
});

test("F1 Invariant 5 (Publication Scrubber & Allowlisted Sidecar JSON-RPC Broker): blocks leaks, rejects unknown methods, and deduplicates intentId", async () => {
  const store = new WorkCaseStore(":memory:");
  const sidecar = new OdakSahnesiSidecar(store);

  const leakyToken = ["ghp", "1234567890abcdefghij1234567890"].join("_");
  const leakyPath = ["C:", "Users", "alice", "secret.txt"].join("\\");

  const work = new WorkCase({
    repo: "openclaw/openclaw",
    number: 201468,
    title: "fix(gateway): scrub check",
    ownership: { activeOwner: makeLocalOwner() },
    turns: [
      {
        turnId: "turn_local_2",
        handoffId: "hoff_local_1",
        turnNumber: 2,
        speaker: "agent",
        ownerKind: "local",
        ownerLabel: "Yerel · Claude",
        markdownReply: "Taslaklar hazır.",
        nextActionProposal: {
          actionId: "approve_publications",
          rationale: "Yayın onayı",
          responseMode: "draft_approval",
          publications: [
            {
              id: "pub_clean",
              kind: "pr_comment",
              target: "openclaw/openclaw#201741",
              body: "## Evidence\n- Verified ordered frame drain with unit regression test.",
              selected: true,
              scrubClean: true,
              scrubIssues: [],
            },
            {
              id: "pub_dirty",
              kind: "pr_body",
              target: "openclaw/openclaw#201741",
              body: `Log from ${leakyPath} using ${leakyToken}\nCo-Authored-By: Claude <noreply@anthropic.com>`,
              selected: false,
              scrubClean: true,
              scrubIssues: [],
            },
          ],
        },
        createdAt: "2026-12-11T09:30:00.000Z",
      },
    ],
  });
  store.upsertCase(work);

  // 1. Disallowed RPC method is rejected at broker boundary
  const badMethod = await sidecar.handleRequest({
    jsonrpc: "2.0",
    id: 1,
    method: "gh.rawExec" as string,
    params: { args: ["pr", "create"] },
  });
  assert.equal(badMethod.error?.data?.errorCode, "METHOD_NOT_ALLOWLISTED");

  // 2. View projection flags dirty publication with all 3 scrub issues
  const getRes = await sidecar.handleRequest({
    jsonrpc: "2.0",
    id: 2,
    method: "cases.get",
    params: { caseKey: "openclaw/openclaw#201468" },
  });
  const projected = (getRes.result as { case: ReturnType<ActionArbitrator["projectView"]> }).case;
  const dirtyDraft = projected.responseStage.publications?.find((p) => p.id === "pub_dirty");
  assert.equal(dirtyDraft?.scrubClean, false);
  assert.deepEqual(dirtyDraft?.scrubIssues, [
    "local_user_path",
    "credential_token",
    "disallowed_ai_attribution",
  ]);

  // 3. Attempting to approve dirty publication fails closed with PUBLICATION_SCRUB_BLOCKED
  const blockedRes = await sidecar.handleRequest({
    jsonrpc: "2.0",
    id: 3,
    method: "intent.dispatch",
    params: {
      intent: {
        intentId: "int_pub_blocked",
        caseKey: "openclaw/openclaw#201468",
        actionId: "approve_publications" satisfies ActionId,
        selectedPublicationIds: ["pub_dirty"],
      },
    },
  });
  assert.equal(blockedRes.error?.data?.errorCode, "PUBLICATION_SCRUB_BLOCKED");

  // 4. Stale handoff fencing rejects out-of-date UI turn reference
  const staleRes = await sidecar.handleRequest({
    jsonrpc: "2.0",
    id: 4,
    method: "intent.dispatch",
    params: {
      intent: {
        intentId: "int_pub_stale",
        caseKey: "openclaw/openclaw#201468",
        actionId: "approve_publications" satisfies ActionId,
        expectedHandoffId: "hoff_outdated",
        selectedPublicationIds: ["pub_clean"],
      },
    },
  });
  assert.equal(staleRes.error?.data?.errorCode, "STALE_HANDOFF");

  // 5. Clean publication succeeds once and deduplicates on idempotent replay
  const cleanIntent = {
    intentId: "int_pub_clean_1",
    caseKey: "openclaw/openclaw#201468",
    actionId: "approve_publications" satisfies ActionId,
    expectedHandoffId: "hoff_local_1",
    expectedTurnId: "turn_local_2",
    selectedPublicationIds: ["pub_clean"],
  };
  const okFirst = await sidecar.handleRequest({
    jsonrpc: "2.0",
    id: 5,
    method: "intent.dispatch",
    params: { intent: cleanIntent },
  });
  assert.equal((okFirst.result as { idempotentReplay: boolean }).idempotentReplay, false);

  const okReplay = await sidecar.handleRequest({
    jsonrpc: "2.0",
    id: 6,
    method: "intent.dispatch",
    params: { intent: cleanIntent },
  });
  assert.equal((okReplay.result as { idempotentReplay: boolean }).idempotentReplay, true);

  // 6. Verify line-delimited stdio JSON-RPC framing used by WPF SidecarSupervisor
  const input = new PassThrough();
  const output = new PassThrough();
  const rl = sidecar.attachStdio(input, output);
  input.write(JSON.stringify({ jsonrpc: "2.0", id: "ping-1", method: "ping" }) + "\n");
  const [chunk] = (await once(output, "data")) as [Buffer];
  const parsedPing = JSON.parse(chunk.toString("utf8").trim()) as {
    id: string;
    result: { ok: boolean };
  };
  assert.equal(parsedPing.id, "ping-1");
  assert.equal(parsedPing.result.ok, true);
  rl.close();

  store.close();
});

test("F1 Invariant 6 (ExternalReviewDomain): third-party reviewed PRs block branch mutations and run dedicated reviewer flow", () => {
  const arbitrator = new ActionArbitrator();
  const reviewedPr = new WorkCase({
    repo: "openclaw/openclaw",
    number: 207143,
    originKind: "pull_request",
    caseRole: "reviewed_pr",
    prAuthor: "Tosko4",
    title: "fix: load MCP tools their server marks as always-load",
    gitFacts: {
      candidateSha: "9999999999999999999999999999999999999999",
    },
    prFacts: {
      binding: {
        number: 207143,
        url: "https://github.com/openclaw/openclaw/pull/207143",
        branch: "fix/mcp-always-load",
        base: "main",
        fork: "Tosko4/openclaw",
        author: "Tosko4",
      },
      state: "open",
      headSha: "7c41f02a889900112233445566778899aabbccdd",
      mergeState: "DIRTY",
    },
  });

  const view = arbitrator.projectView(reviewedPr);
  assert.equal(view.activeDomain, "external_review");
  assert.equal(view.primaryAction?.actionId, "inspect_reviewed_pr_updates");
  assert.equal(view.responseStage.mode, "guided_decision");
  assert.equal(view.responseStage.options?.length, 3);

  // Author branch-mutating actions MUST be completely locked out on someone else's PR!
  for (const forbidden of [
    "push_pr_update",
    "publish_new_pr",
    "resolve_conflict_with_owner",
    "claim_and_start_local",
    "start_robo_work",
  ] as const) {
    assert.equal(
      view.legalActionIds.includes(forbidden),
      false,
      `Forbidden author action "${forbidden}" leaked onto reviewed_pr`,
    );
    assert.throws(
      () =>
        arbitrator.executeIntent(reviewedPr, {
          intentId: `forbid_${forbidden}`,
          caseKey: reviewedPr.identity.caseKey,
          actionId: forbidden,
        }),
      { code: "ILLEGAL_ACTION_FOR_STATE" },
    );
  }

  // Selecting `prepare_review_comment` transitions cleanly to comment-only `draft_approval`
  const draftReceipt = arbitrator.executeIntent(reviewedPr, {
    intentId: "int_rev_comment_1",
    caseKey: reviewedPr.identity.caseKey,
    actionId: "inspect_reviewed_pr_updates",
    selectedOptionId: "prepare_review_comment",
  });
  assert.equal(draftReceipt.ok, true);

  const afterDraftView = arbitrator.projectView(reviewedPr);
  assert.equal(afterDraftView.responseStage.mode, "draft_approval");
  assert.equal(afterDraftView.responseStage.publications?.length, 1);
  assert.equal(afterDraftView.responseStage.publications?.[0]?.kind, "pr_comment");
  assert.equal(afterDraftView.verdict.stamp, "ONAY BEKLİYOR");
});

test("Atlas v3 CaseVerdict deterministic 1-second diagnosis priority order", () => {
  const arbitrator = new ActionArbitrator();

  // 1. Merge conflict outranks CI failure & recovery on viewer-owned PR
  const conflictCase = new WorkCase({
    repo: "openclaw/openclaw",
    number: 210001,
    originKind: "pull_request",
    title: "fix: conflict priority",
    ownership: { activeOwner: makeLocalOwner() },
    gitFacts: {
      worktreePathMismatch: true,
      checks: [{ command: "pnpm vitest", exitCode: 1 }],
    },
    prFacts: {
      binding: {
        number: 210001,
        url: "https://github.com/openclaw/openclaw/pull/210001",
        branch: "fix/conflict",
        base: "main",
        fork: "MertBasar0/openclaw",
        author: "MertBasar0",
      },
      state: "open",
      mergeState: "DIRTY",
      ciState: "failing",
      failingCheckNames: ["linux-unit", "oxlint"],
    },
  });
  const conflictView = arbitrator.projectView(conflictCase);
  assert.equal(conflictView.verdict.stamp, "ÇAKIŞMA");
  assert.equal(conflictView.verdict.tone, "err");

  // 2. Failing CI checks show exact failure count + tone="err"
  const ciFailCase = new WorkCase({
    repo: "openclaw/openclaw",
    number: 210002,
    originKind: "pull_request",
    title: "fix: ci failure priority",
    ownership: { activeOwner: makeLocalOwner() },
    prFacts: {
      binding: {
        number: 210002,
        url: "https://github.com/openclaw/openclaw/pull/210002",
        branch: "fix/ci",
        base: "main",
        fork: "MertBasar0/openclaw",
        author: "MertBasar0",
      },
      state: "open",
      mergeState: "CLEAN",
      ciState: "failing",
      failingCheckNames: ["linux-unit", "oxlint"],
    },
  });
  const ciFailView = arbitrator.projectView(ciFailCase);
  assert.equal(ciFailView.verdict.stamp, "2 CI HATA");
  assert.equal(ciFailView.verdict.tone, "err");

  // 3. Fork CI action_required -> CI ONAYI (warn, not code error)
  const ciApprovalCase = new WorkCase({
    repo: "openclaw/openclaw",
    number: 202096,
    originKind: "pull_request",
    title: "fix: fork ci approval",
    ownership: { activeOwner: makeLocalOwner() },
    prFacts: {
      binding: {
        number: 202096,
        url: "https://github.com/openclaw/openclaw/pull/202096",
        branch: "fix/fork-ci",
        base: "main",
        fork: "MertBasar0/openclaw",
        author: "MertBasar0",
      },
      state: "open",
      ciState: "action_required",
      actionRequiredWorkflowCount: 3,
    },
  });
  const ciApprovalView = arbitrator.projectView(ciApprovalCase);
  assert.equal(ciApprovalView.verdict.stamp, "CI ONAYI");
  assert.equal(ciApprovalView.verdict.tone, "warn");

  // 4. Reviewed 3rd-party PR with dirty author branch stays İNCELEME (rev), never mistaken for viewer's own broken PR
  const thirdPartyDirty = new WorkCase({
    repo: "openclaw/openclaw",
    number: 210099,
    originKind: "pull_request",
    caseRole: "reviewed_pr",
    prAuthor: "otherdev",
    title: "feat: third party work",
    prFacts: {
      binding: {
        number: 210099,
        url: "https://github.com/openclaw/openclaw/pull/210099",
        branch: "feat/other",
        base: "main",
        fork: "otherdev/openclaw",
        author: "otherdev",
      },
      state: "open",
      mergeState: "DIRTY",
    },
  });
  const thirdPartyView = arbitrator.projectView(thirdPartyDirty);
  assert.equal(thirdPartyView.verdict.stamp, "İNCELEME");
  assert.equal(thirdPartyView.verdict.tone, "rev");

  // 5. Merged PR -> TEMİZ (ok)
  const mergedCase = new WorkCase({
    repo: "openclaw/openclaw",
    number: 210004,
    originKind: "pull_request",
    title: "fix: merged pr",
    ownership: { activeOwner: makeLocalOwner() },
    prFacts: {
      binding: {
        number: 210004,
        url: "https://github.com/openclaw/openclaw/pull/210004",
        branch: "fix/merged",
        base: "main",
        fork: "MertBasar0/openclaw",
        author: "MertBasar0",
      },
      state: "merged",
    },
  });
  const mergedView = arbitrator.projectView(mergedCase);
  assert.equal(mergedView.verdict.stamp, "TEMİZ");
  assert.equal(mergedView.verdict.tone, "ok");
});

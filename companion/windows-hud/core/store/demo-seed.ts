import { OwnershipState } from "../domain/ownership-state.ts";
import { WorkCase } from "../domain/work-case.ts";

/**
 * Builds the 5 canonical empirical WorkCase scenarios (#198572, #201468 -> PR #201741,
 * #216203, #206691, #202096) used when seeding an empty workspace or running F2/F3 studio verification.
 */
export function buildEmpiricalDemoCases(): WorkCase[] {
  // 1) PR #198572: Local Claude active + Paused Robo + isolated Robo consult + Oxlint verification gate
  const own198572 = new OwnershipState({
    activeOwner: {
      kind: "local",
      provider: "claude",
      targetId: "claude-desktop-code",
      label: "Yerel Ajan · Claude Desktop Code",
      shortLabel: "Yerel · Claude",
      handoffId: "hoff_claude_198572",
      requestId: "req_claude_198572",
      turnId: "turn_claude_4",
      turnNumber: 4,
      maxTurns: null,
      worktreePath: "state/worktrees/issue-198572",
    },
    pausedOwners: [
      {
        pausedId: "paused_robo_198572",
        owner: {
          kind: "robo",
          provider: "robo",
          targetId: "robo-url-f9025cb5",
          label: "Robo · collaborate-on-existing-pr",
          shortLabel: "Robo",
          handoffId: "hoff_2972d280",
          turnNumber: 3,
          remoteSessionKey: "chat_198572",
        },
        pausedAt: "2026-12-07T12:14:00.000Z",
        reason: "Yerel test/lint döngüsü için Claude oturumuna devredildi; ortak kapanış adımını bekliyor.",
        lastHeadSha: "cc2339b9a2c40876fea361e021332d2341574e6d",
        estimatedBytes: 48_000_000,
      },
    ],
    consultations: [
      {
        consultId: "consult_robo_198572",
        peerKind: "robo",
        peerLabel: "Robo (İzole Yan Danışma)",
        handoffId: "hoff_consult_198572",
        updatedAt: "2026-12-10T10:10:00.000Z",
        turns: [
          {
            turnNumber: 1,
            turnId: "ct_198572_1",
            operationId: "op_198572_1",
            question: "preserveDeadline alanının kaldırılması worker-task-pool sözleşmesini bozar mı?",
            answer:
              "Bozmaz: `timeoutMs === undefined` olduğunda mevcut keşif zaman aşımı korunuyor; yalnızca advisory receipt çağrılarının süreyi sıfırlaması engellenmiş olur.",
            injectedToActiveOwner: false,
          },
        ],
      },
    ],
  });

  const case198572 = new WorkCase({
    repo: "openclaw/openclaw",
    number: 198572,
    originKind: "pull_request",
    title: "fix(plugins): stop source-receipt warnings during model refresh",
    url: "https://github.com/openclaw/openclaw/pull/198572",
    ownership: own198572,
    gitFacts: {
      worktreePath: "state/worktrees/issue-198572",
      candidateSha: "e8d3ea7fcd20544e125c955ed80eea0150468409",
      baseSha: "924916e8c2f62fa0eb788c4f249e885b35aeacc0",
      verificationState: "verified",
      productionLocDelta: -6,
      testLocDelta: 34,
      estimatedBytes: 410_000_000,
      checks: [
        {
          command: "pnpm vitest run src/agents/worker-task-pool.test.ts",
          exitCode: 0,
          log: "29 passed (29) in 1.42s",
        },
        {
          command: "pnpm oxlint src/agents/prepared-model-catalog.worker.ts",
          exitCode: 1,
          log: "src/agents/prepared-model-catalog.worker.ts:1:1 max-lines: File has 731 lines (allowed: 700).",
        },
      ],
    },
    prFacts: {
      binding: {
        number: 198572,
        url: "https://github.com/openclaw/openclaw/pull/198572",
        branch: "codex/fix-catalog-native-publication",
        base: "main",
        fork: "MertBasar0/openclaw",
        author: "MertBasar0",
      },
      state: "open",
      headSha: "410e7b77c797a041cc474c432e56df5d79b986b5",
      mergeState: "CLEAN",
      ciState: "failing",
      failingCheckNames: ["check-lint-core-5"],
      clawSweeperRating: "gold shrimp",
      changedFiles: 9,
    },
    turns: [
      {
        turnId: "sys_transfer_198572",
        handoffId: "hoff_claude_198572",
        turnNumber: 3,
        speaker: "system",
        ownerKind: "local",
        ownerLabel: "Sahiplik Yönetimi",
        markdownReply:
          "İş açık onayla **Yerel Ajan · Claude Desktop Code** oturumuna devredildi. Önceki Robo oturumu (`hoff_2972d280`) silinmedi; `⏸ Askıda (Paused)` olarak iş sonundaki ortak kapanışı bekliyor.",
        createdAt: "2026-12-10T10:00:00.000Z",
      },
      {
        turnId: "turn_claude_4",
        handoffId: "hoff_claude_198572",
        turnNumber: 4,
        speaker: "agent",
        ownerKind: "local",
        ownerLabel: "Yerel Ajan · Claude Desktop Code",
        markdownReply: [
          "### Aday `e8d3ea7f` Doğrulama Özeti",
          "",
          "| Kontrol | Sonuç | Ayrıntı |",
          "|---|---|---|",
          "| Kapsam | ✓ Temiz | 9 dosya · 1.974 yabancı commit ayıklandı |",
          "| Vitest | ✓ 29/29 | `worker-task-pool` + `source-admission` yeşil |",
          "| Oxlint | ! 1 Kural | `prepared-model-catalog.worker.ts` `max-lines` (731/700) |",
          "",
          "```diff",
          "@@ -112,8 +112,6 @@ export function handleSourceReceipt(msg: SourceReceipt) {",
          "-  pool.extendLease({ preserveDeadline: false, timeoutMs: 0 });",
          "+  pool.recordAdvisoryReceipt(msg.sourceId);",
          " }",
          "```",
        ].join("\n"),
        nextActionProposal: {
          actionId: "request_check_fix_from_owner",
          rationale: "Vitest geçti ve kapsam temiz; 31 satırlık yardımcı ayrıştırması için aktif yerel ajana düzeltme gönderilmeli.",
          responseMode: "verification_gate",
          draftFixPrompt:
            "e8d3ea7f adayındaki davranışı ve 29/29 testi koruyarak prepared-model-catalog.worker.ts içindeki saf yardımcıları ayrı modüle taşı; max-lines <= 700 ve Oxlint 0 hata ile yeni SHA bildir.",
        },
        createdAt: "2026-12-11T08:40:00.000Z",
      },
    ],
    updatedAt: "2026-12-11T08:40:00.000Z",
  });

  // 2) Issue #201468 -> PR #201741: DraftApprovalStageHandler (3 scrubbed GitHub publications + uncut fork CI note)
  const case201468 = new WorkCase({
    repo: "openclaw/openclaw",
    number: 201468,
    originKind: "issue",
    title: "fix(macos): launch alert shows CLI schema refusal instead of generic credential steps",
    url: "https://github.com/openclaw/openclaw/pull/201741",
    ownership: {
      activeOwner: {
        kind: "local",
        provider: "codex",
        targetId: "wsl-openclaw-codex",
        label: "Yerel Ajan · OpenClaw Codex",
        shortLabel: "Yerel · Codex",
        handoffId: "hoff_394ad44f",
        turnId: "turn_41f989e7",
        turnNumber: 7,
        worktreePath: "state/worktrees/issue-201468",
      },
    },
    gitFacts: {
      worktreePath: "state/worktrees/issue-201468",
      candidateSha: "8d899626d0051cd53a1682cf34f139bd3e1305ad",
      verificationState: "verified",
      productionLocDelta: -14,
      testLocDelta: 28,
      estimatedBytes: 385_000_000,
      checks: [{ command: "pnpm vitest run apps/macos/launch-alert.test.ts", exitCode: 0 }],
    },
    prFacts: {
      binding: {
        number: 201741,
        url: "https://github.com/openclaw/openclaw/pull/201741",
        branch: "fix/macos-schema-refusal-alert",
        base: "main",
        fork: "MertBasar0/openclaw",
        author: "MertBasar0",
      },
      state: "open",
      headSha: "8d899626d0051cd53a1682cf34f139bd3e1305ad",
      mergeState: "CLEAN",
      ciState: "action_required",
      actionRequiredWorkflowCount: 6,
      clawSweeperRating: "diamond lobster",
      changedFiles: 3,
    },
    turns: [
      {
        turnId: "turn_41f989e7",
        handoffId: "hoff_394ad44f",
        turnNumber: 7,
        speaker: "agent",
        ownerKind: "local",
        ownerLabel: "Yerel Ajan · OpenClaw Codex",
        markdownReply: [
          "**PR #201741 birleşme öncesi tam durum raporu ve onay bekleyen yayın taslakları:**",
          "",
          "1. **Kod Bulgusu:** ClawSweeper üzerinde açık kod bulgusu kalmadı (`8d899626`).",
          "2. **PR Gövde Başlığı:** `## Verification` başlığı zorunlu `## Evidence` başlığıyla değiştirildi.",
          "3. **Fork CI Yetkilendirmesi:** 6 fork iş akışı kod hatası yüzünden değil, `action_required` maintainer onayı beklediği için duruyor.",
        ].join("\n"),
        nextActionProposal: {
          actionId: "approve_publications",
          rationale: "Ajan doğrudan GitHub'a yazmaz; güvenlik taramasından geçen 3 yayın taslağı onayınızı bekliyor.",
          responseMode: "draft_approval",
          publications: [
            {
              id: "pub_201741_body",
              kind: "pr_body",
              target: "openclaw/openclaw#201741",
              selected: true,
              scrubClean: true,
              scrubIssues: [],
              body: "## Evidence\n- Added CLI schema refusal propagation unit tests (`launch-alert.test.ts`).\n- Preserved credential-step fallback exclusively for auth exit codes.",
            },
            {
              id: "pub_201741_proof",
              kind: "pr_comment",
              target: "openclaw/openclaw#201741",
              selected: true,
              scrubClean: true,
              scrubIssues: [],
              body: "CLI schema refusal regression tests pass locally on `8d899626`. If a contributor on macOS can attach a quick screenshot of the launch alert with an invalid schema key, we can attach visual proof as well.",
            },
            {
              id: "pub_201741_rereview",
              kind: "rereview",
              target: "openclaw/openclaw#201741",
              selected: true,
              scrubClean: true,
              scrubIssues: [],
              body: "@clawsweeper re-review",
            },
          ],
          ciApprovalNote:
            "Could a maintainer approve the pending fork CI workflow runs on #201741 (head 8d899626)? All 6 workflows are currently in action_required with 0 jobs started.",
        },
        createdAt: "2026-12-11T08:25:00.000Z",
      },
    ],
    updatedAt: "2026-12-11T08:25:00.000Z",
  });

  // 3) Issue #216203: GuidedDecisionStageHandler (Duplicate third-party PR #216568, candidateSha: null)
  const case216203 = new WorkCase({
    repo: "openclaw/openclaw",
    number: 216203,
    originKind: "issue",
    title: "cli: preserve custom gateway bind flags during non-interactive service repair",
    ownership: {
      activeOwner: {
        kind: "local",
        provider: "codex",
        targetId: "wsl-openclaw-codex",
        label: "Yerel Ajan · OpenClaw Codex",
        shortLabel: "Yerel · Codex",
        handoffId: "hoff_216203",
        turnId: "turn_216203_2",
        turnNumber: 2,
        worktreePath: "state/worktrees/issue-216203",
      },
    },
    gitFacts: {
      worktreePath: "state/worktrees/issue-216203",
      candidateSha: null,
      estimatedBytes: 340_000_000,
    },
    bridgeFacts: {
      phase: "settled",
      duplicateThirdPartyPrNumber: 216568,
    },
    turns: [
      {
        turnId: "turn_216203_2",
        handoffId: "hoff_216203",
        turnNumber: 2,
        speaker: "agent",
        ownerKind: "local",
        ownerLabel: "Yerel Ajan · OpenClaw Codex",
        markdownReply: [
          "**Çift iş önleme tespiti — yerel worktree bilerek temiz bırakıldı (`candidateSha: null`):**",
          "",
          "- `#216203` için `ccclucky` tarafından açılan **PR `#216568`** aynı kök nedeni CLI kanıtı ve regresyon testiyle çözüyor.",
          "- Mükerrer PR üretmemek için yerel dalda commit oluşturmadım; aşağıdaki 3 yoldan birini seçebilir veya serbest yönlendirme yazabilirsiniz.",
        ].join("\n"),
        createdAt: "2026-12-11T08:10:00.000Z",
      },
    ],
    updatedAt: "2026-12-11T08:10:00.000Z",
  });

  // 4) Issue #206691: SessionRecoveryStageHandler (WSL/Windows .git/worktrees path mismatch, 0 duplicate send)
  const case206691 = new WorkCase({
    repo: "openclaw/openclaw",
    number: 206691,
    originKind: "issue",
    title: "fix(ui): disambiguate Polish Ready/Running/Done workboard column labels",
    ownership: {
      activeOwner: {
        kind: "local",
        provider: "codex",
        targetId: "wsl-openclaw-codex",
        label: "Yerel Ajan · OpenClaw Codex",
        shortLabel: "Yerel · Codex",
        handoffId: "hoff_206691",
        turnId: "turn_206691_1",
        turnNumber: 1,
        worktreePath: "state/worktrees/issue-206691",
      },
    },
    gitFacts: {
      worktreePath: "state/worktrees/issue-206691",
      candidateSha: "96e4cbde00112233445566778899aabbccddeeff",
      verificationState: "pending",
      worktreePathMismatch: true,
      verificationError:
        "Git command failed (rev-parse): fatal: not a git repository: /mnt/e/pr-review-radar-hud/state/worktrees/issue-206691/E:/openclaw/.git/worktrees/issue-206691",
      productionLocDelta: -4,
      testLocDelta: 41,
      estimatedBytes: 360_000_000,
    },
    bridgeFacts: {
      phase: "verification_pending",
    },
    turns: [
      {
        turnId: "turn_206691_1",
        handoffId: "hoff_206691",
        turnNumber: 1,
        speaker: "agent",
        ownerKind: "local",
        ownerLabel: "Yerel Ajan · OpenClaw Codex",
        markdownReply:
          "Lehçe iş panosu sütun etiketlerindeki belirsizlik giderildi ve `96e4cbde` aday commit'i üretildi; Windows/WSL `.git` worktree bağı hizalandıktan sonra PR açılışına hazır.",
        createdAt: "2026-12-11T07:55:00.000Z",
      },
    ],
    updatedAt: "2026-12-11T07:55:00.000Z",
  });

  // 5) PR #202096: FreeConversationStageHandler + 3-turn isolated Robo consultation ready for `+ Bağlam Ekle`
  const case202096 = new WorkCase({
    repo: "openclaw/openclaw",
    number: 202096,
    originKind: "pull_request",
    title: "fix(windows): suppress false scheduled-task warning when Startup-folder login item is active",
    url: "https://github.com/openclaw/openclaw/pull/202096",
    ownership: {
      activeOwner: {
        kind: "local",
        provider: "codex",
        targetId: "win-openclaw-codex",
        label: "Yerel Ajan · Windows Codex",
        shortLabel: "Yerel · Win-Codex",
        handoffId: "hoff_202096",
        turnId: "turn_202096_2",
        turnNumber: 2,
        worktreePath: "state/worktrees/issue-202096",
      },
      consultations: [
        {
          consultId: "consult_robo_202096",
          peerKind: "robo",
          peerLabel: "Robo (İzole Yan Danışma)",
          handoffId: "hoff_consult_202096",
          chatKey: "chat_202096",
          updatedAt: "2026-12-11T07:45:00.000Z",
          turns: [
            {
              turnNumber: 1,
              turnId: "ct_202096_1",
              operationId: "op_202096_1",
              question: "Startup-folder yedeği aktifken schtasks erişim hatası gizlenmeli mi?",
              answer:
                "Hayır: yalnızca görev tanımı bulunamadığında (`ENOENT`) uyarı bastırılmalı; gerçek yetki/sorgu hataları yüzeye çıkmalı.",
              injectedToActiveOwner: false,
            },
            {
              turnNumber: 2,
              turnId: "ct_202096_2",
              operationId: "op_202096_2",
              question: "ci-gate kırmızısı kod hatası mı?",
              answer:
                "Kod hatası değil: 6 fork workflow `action_required` durumunda ve 0 job başlamış; yeni yama üretmeden maintainer CI onayı istenmeli.",
              injectedToActiveOwner: false,
            },
          ],
        },
      ],
    },
    gitFacts: {
      worktreePath: "state/worktrees/issue-202096",
      candidateSha: "336042e311223344556677889900aabbccddeeff",
      verificationState: "verified",
      productionLocDelta: -9,
      testLocDelta: 38,
      estimatedBytes: 310_000_000,
      checks: [{ command: "pnpm vitest run src/daemon/schtasks-probe.test.ts", exitCode: 0 }],
    },
    prFacts: {
      binding: {
        number: 202096,
        url: "https://github.com/openclaw/openclaw/pull/202096",
        branch: "fix/win-startup-login-item",
        base: "main",
        fork: "MertBasar0/openclaw",
        author: "MertBasar0",
      },
      state: "open",
      headSha: "336042e311223344556677889900aabbccddeeff",
      mergeState: "CLEAN",
      ciState: "action_required",
      actionRequiredWorkflowCount: 6,
      clawSweeperRating: "8.5/10",
      changedFiles: 2,
    },
    turns: [
      {
        turnId: "turn_202096_2",
        handoffId: "hoff_202096",
        turnNumber: 2,
        speaker: "agent",
        ownerKind: "local",
        ownerLabel: "Yerel Ajan · Windows Codex",
        markdownReply: [
          "Startup-folder login item durum testi yerelde doğrulandı. Zamanlanmış görev tanımı yokken sahte uyarı bastırılıyor; gerçek `schtasks` sorgu hataları korunuyor.",
          "",
          "```diff",
          "- warn('Service definition inspection failed');",
          "+ if (probe.kind === 'missing_task' && startupItem.enabled) return startupItem;",
          "```",
        ].join("\n"),
        nextActionProposal: {
          actionId: "prepare_ci_approval_request",
          rationale: "6 fork iş akışı action_required durumunda; ajana gereksiz yama ürettirmek yerine onay notunu kullanın.",
          responseMode: "free_conversation",
          quickPrompts: [
            "Başlangıç izi JSON çıktısını PR Evidence bölümüne ekle",
            "schtasks yetki hatası regresyon testini göster",
          ],
        },
        createdAt: "2026-12-11T07:40:00.000Z",
      },
    ],
    updatedAt: "2026-12-11T07:40:00.000Z",
  });

  // 6) PR #207143 (@Tosko4): ExternalReviewDomain — Third-party PR where viewer only left a review!
  const case207143 = new WorkCase({
    repo: "openclaw/openclaw",
    number: 207143,
    originKind: "pull_request",
    caseRole: "reviewed_pr",
    prAuthor: "Tosko4",
    title: "fix: load MCP tools their server marks as always-load during startup handshake",
    url: "https://github.com/openclaw/openclaw/pull/207143",
    prFacts: {
      binding: {
        number: 207143,
        url: "https://github.com/openclaw/openclaw/pull/207143",
        branch: "fix/mcp-always-load-tools",
        base: "main",
        fork: "Tosko4/openclaw",
        author: "Tosko4",
      },
      state: "open",
      headSha: "7c41f02a889900112233445566778899aabbccdd",
      mergeState: "CLEAN",
      ciState: "passing",
      changedFiles: 4,
    },
    turns: [
      {
        turnId: "radar_rev_207143",
        handoffId: "radar_review_watch",
        turnNumber: 1,
        speaker: "system",
        ownerKind: "unassigned",
        ownerLabel: "İnceleyici Radarı (Salt-Okunur)",
        markdownReply: [
          "Bu PR **@Tosko4** tarafından açıldı; siz bu PR'a **inceleyici (reviewer)** olarak yorum bıraktınız.",
          "",
          "- **Güvenlik Kuralı:** Başkasının PR dalına push ve conflict rebase kapalıdır.",
          "- Yazarın ittiği son commit'in (`7c41f02a`) bulgularınızı kapatıp kapatmadığını salt-okunur inceletebilir veya LGTM / takip yorumu hazırlayabilirsiniz.",
        ].join("\n"),
        createdAt: "2026-12-11T07:30:00.000Z",
      },
    ],
    updatedAt: "2026-12-11T07:30:00.000Z",
  });

  return [case198572, case201468, case216203, case206691, case202096, case207143];
}

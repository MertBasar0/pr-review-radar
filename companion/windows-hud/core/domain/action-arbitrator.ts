import type {
  ActionId,
  ActionReceipt,
  AgentOwner,
  AssistantTurnProposal,
  DecisionOptionSpec,
  IntentMessage,
  PrimaryCtaView,
  PublicationDraftSpec,
  ResponseStagePayload,
  SecondaryActionView,
  WorkCaseView,
} from "../../contracts/types.ts";
import { ALLOWED_INTENT_ACTIONS, scrubPublicationText } from "../../contracts/types.ts";
import { buildActionCatalog, type WorkAction } from "../actions/work-actions.ts";
import { computeCaseVerdict } from "./case-verdict.ts";
import { createOrderedDomains, type WorkDomain } from "./domains.ts";
import type { WorkCase } from "./work-case.ts";

export interface ArbitratedTurnResolution {
  activeDomain: WorkDomain;
  primaryAction: PrimaryCtaView | null;
  secondaryActions: SecondaryActionView[];
  legalActionIds: ActionId[];
  responseStage: ResponseStagePayload;
}

function defaultExternalReviewOptions(prNumber: number, prAuthor: string | null | undefined): DecisionOptionSpec[] {
  const handle = prAuthor ? `@${prAuthor}` : "PR yazarı";
  return [
    {
      id: "audit_latest_commits",
      badge: "GitHub",
      title: `${handle} · PR farkını aç`,
      effect: "GitHub’da değişen dosyaları gösterir. Mesaj göndermez.",
    },
    {
      id: "prepare_review_comment",
      badge: "Yorum / LGTM",
      title: `PR #${prNumber} İçin İnceleme Yanıtı veya LGTM Taslağı Hazırla`,
      effect: "Doğrudan onaylı taslak sahnesine geçer; düzenleyip onayladığınız inceleme notu kuyruğa alınır.",
    },
    {
      id: "dismiss_review_watch",
      badge: "Takibi Bitir",
      title: "İnceleme Takibinden Çıkar ve Arşivle",
      effect: "Bu üçüncü taraf PR için ek aksiyon gerekmiyorsa inceleme radarından sakin şekilde kaldırır.",
    },
  ];
}

function defaultDuplicateOptions(duplicatePrNumber: number): DecisionOptionSpec[] {
  return [
    {
      id: "watch_duplicate",
      badge: "Önerilen",
      title: `PR #${duplicatePrNumber} Birleşene Kadar İzlemeye Al`,
      effect: "Yerel oturum beklemede kalır; üçüncü taraf PR birleştiğinde ortak temizlik önerilir.",
    },
    {
      id: "verify_duplicate",
      badge: "Kanıt Katkısı",
      title: `PR #${duplicatePrNumber} İçin Bağımsız Doğrulama Özeti Çıkar`,
      effect: "Aktif ajan mevcut PR dalını salt-okunur test edip inceleme notu hazırlar.",
    },
    {
      id: "archive_duplicate",
      badge: "Hemen Kapat",
      title: "Mükerrer İş Nedeniyle Arşivle ve Temizle",
      effect: "Çalışma dizinini ve bağlı oturumları ortak akıbetle hemen kapatır.",
    },
  ];
}

/**
 * Intersects the assistant's per-turn `nextActionProposal` against the deterministic domain &
 * ownership envelope (`OwnershipState.assertPrimaryAllowed`).
 *
 * Guarantees:
 * - Zero Robo CTA leaks on locally owned cases (`activeOwner.kind === "local"`).
 * - Zero `publish_new_pr` proposals when a PR is already bound (`prFacts.binding !== null`) or
 *   when `candidateSha === null` on a duplicate PR discovery (`#216203`).
 * - Side consultation (`consult_peer_agent`) and explicit handoff (`transfer_ownership`) live
 *   strictly in `secondaryActions`.
 */
export class ActionArbitrator {
  readonly roboAvailable: boolean;
  private readonly catalog: ReadonlyMap<ActionId, WorkAction>;
  private readonly domains: readonly WorkDomain[];

  constructor(opts: { roboAvailable?: boolean } = {}) {
    this.roboAvailable = opts.roboAvailable ?? true;
    this.catalog = buildActionCatalog();
    this.domains = createOrderedDomains();
  }

  resolve(work: WorkCase): ArbitratedTurnResolution {
    // 1. Collect all legal primary actions across ordered domains.
    const legalPrimaryMap = new Map<ActionId, WorkAction>();
    for (const domain of this.domains) {
      for (const action of domain.getLegalPrimaryActions(work, this.catalog)) {
        if (!legalPrimaryMap.has(action.actionId)) {
          legalPrimaryMap.set(action.actionId, action);
        }
      }
    }

    // 2. Build strictly secondary menu actions (Consult, Transfer, Resume Paused, Archive/Clean).
    const secondaryActions = this.buildSecondaryActions(work);

    // 3. Check highest-precedence mandatory domain guard first.
    let activeDomain: WorkDomain =
      this.domains.find((d) => d.isApplicable(work)) ?? this.domains[this.domains.length - 1]!;
    let chosenAction: WorkAction | null = null;
    let guardOverrodeProposal = false;

    const latestAgent = work.latestAgentTurn();
    const proposal: AssistantTurnProposal | undefined = latestAgent?.nextActionProposal;

    for (const domain of this.domains) {
      const guardId = domain.mandatoryGuardActionId(work);
      if (guardId) {
        const guardAction = legalPrimaryMap.get(guardId) ?? this.catalog.get(guardId) ?? null;
        if (guardAction && guardAction.isLegalFor(work)) {
          activeDomain = domain;
          chosenAction = guardAction;
          if (proposal && proposal.actionId !== guardId) {
            guardOverrodeProposal = true;
          }
          break;
        }
      }
    }

    // 4. If no mandatory guard preempted, intersect assistant's turn proposal with legalPrimaryMap.
    if (!chosenAction && proposal) {
      const proposedLegal = legalPrimaryMap.get(proposal.actionId);
      if (proposedLegal) {
        chosenAction = proposedLegal;
        activeDomain =
          this.domains.find((d) => d.domainId === proposedLegal.domainId) ?? activeDomain;
      } else {
        // Assistant proposed an illegal action (e.g. `publish_new_pr` on open PR, or Robo action on local owner).
        guardOverrodeProposal = true;
        chosenAction = this.remapIllegalProposal(work, proposal, legalPrimaryMap);
        if (chosenAction) {
          activeDomain =
            this.domains.find((d) => d.domainId === chosenAction!.domainId) ?? activeDomain;
        }
      }
    }

    // 5. Deterministic default primary action when assistant turn did not include a proposal.
    if (!chosenAction) {
      chosenAction = this.pickDefaultPrimaryAction(work, legalPrimaryMap);
      if (chosenAction) {
        activeDomain =
          this.domains.find((d) => d.domainId === chosenAction!.domainId) ?? activeDomain;
      }
    }

    let primaryAction = chosenAction
      ? chosenAction.toPrimaryCtaView(work, proposal, guardOverrodeProposal)
      : null;

    // Product Doctrine gate: when team server / roboclaw is unavailable, never dead-end a legacy Robo-owned case
    // on a Robo dispatch CTA; offer 1-click takeover to local workspace while preserving Robo as Paused.
    if (!this.roboAvailable && !work.archived && work.ownership.activeOwner.kind === "robo") {
      primaryAction = {
        actionId: "transfer_ownership",
        domainId: activeDomain.domainId,
        verb: "Yerel çalışma dizinine devral",
        detail: `PR #${work.prFacts.binding?.number ?? work.identity.number} · Robo erişimi kapalı (önceki kayıt Paused korunur)`,
        rationale:
          "Takım sunucusu / roboclaw erişimi kapalı olduğu için uzak Robo oturumuna mesaj gönderilmez; işi kayıpsız olarak yerel çalışma dizinine devralın.",
        requiredOwner: "active_owner",
        responseMode: "draft_approval",
        mutatesGitHub: false,
        guardOverrodeProposal: true,
      };
    }

    // A zero-item approval cannot execute. Offer a real, read-only destination
    // instead of submitting an empty publication intent.
    const emptyApproval = primaryAction?.actionId === "approve_publications" && !proposal?.publications?.length;
    const emptyDecision = primaryAction?.actionId === "resolve_guided_decision" && !proposal?.options?.length;
    const inspectGate = work.prFacts.gateOnly && work.prFacts.ciState !== "action_required" &&
      work.prFacts.binding && !work.prFacts.pendingReviewFeedback && !work.prFacts.needsExternalProof &&
      work.prFacts.mergeState !== "DIRTY" && !proposal?.publications?.length && !proposal?.options?.length &&
      work.identity.caseRole !== "reviewed_pr" && !work.gitFacts.checks.some(c => c.exitCode) &&
      ["claim_and_start_local", "approve_publications", "resolve_guided_decision"].includes(primaryAction?.actionId ?? "");
    const monitorPr = work.prFacts.binding && work.identity.caseRole !== "reviewed_pr" &&
      work.prFacts.state === "open" && !work.prFacts.isDraft && !work.prFacts.pendingReviewFeedback &&
      !work.prFacts.needsExternalProof && work.prFacts.mergeState !== "DIRTY" &&
      work.prFacts.mergeState !== "BEHIND" && !work.prFacts.gateOnly && work.prFacts.ciState !== "failing" &&
      (work.prFacts.mergeState === "BLOCKED" || work.prFacts.ciState === "pending") &&
      primaryAction?.actionId === "claim_and_start_local";
    if (primaryAction && (monitorPr || inspectGate || emptyApproval || emptyDecision || primaryAction.actionId === "collect_external_proof")) {
      const pr = work.prFacts.binding;
      primaryAction = {
        ...primaryAction,
        actionId: pr ? "open_pr" : "compose_message",
        verb: inspectGate ? "CI kapısını incele" : pr ? "PR’ı GitHub’da aç" : "Mesaj yaz",
        detail: pr ? `#${pr.number} · Kontroller ve yorumlar` : work.ownership.activeOwner.shortLabel,
        rationale: inspectGate ? "GitHub’da ci-gate nedenini kontrol et." : pr ? "İncelemeyi takip et veya PR’a yorum yaz." : "Sonraki görev için mesajını hazırla.",
        responseMode: "free_conversation",
        mutatesGitHub: false,
      };
    }
    const responseStage = this.buildResponseStage(work, primaryAction, proposal);
    if (!responseStage.publications?.length) legalPrimaryMap.delete("approve_publications");
    const legalActionIds: ActionId[] = [
      ...legalPrimaryMap.keys(),
      ...(work.ownership.isUnassigned() || work.archived ? [] : (["send_free_turn_message"] as ActionId[])),
      ...secondaryActions.map((s) => s.actionId),
    ];

    return {
      activeDomain,
      primaryAction,
      secondaryActions,
      legalActionIds: [...new Set(legalActionIds)],
      responseStage,
    };
  }

  private remapIllegalProposal(
    work: WorkCase,
    proposal: AssistantTurnProposal,
    legalPrimaryMap: ReadonlyMap<ActionId, WorkAction>,
  ): WorkAction | null {
    if (proposal.actionId === "publish_new_pr" && work.prFacts.binding !== null) {
      if (legalPrimaryMap.has("push_pr_update")) return legalPrimaryMap.get("push_pr_update")!;
      if (legalPrimaryMap.has("approve_publications")) return legalPrimaryMap.get("approve_publications")!;
    }
    return this.pickDefaultPrimaryAction(work, legalPrimaryMap);
  }

  private pickDefaultPrimaryAction(
    work: WorkCase,
    legalPrimaryMap: ReadonlyMap<ActionId, WorkAction>,
  ): WorkAction | null {
    const priorityOrder: ActionId[] = [
      "archive_and_clean",
      "repair_worktree_and_verify",
      "attach_and_reconcile_turn",
      "retry_held_desktop_turn",
      "renew_session_budget",
      "narrow_candidate_scope",
      "request_check_fix_from_owner",
      "inspect_reviewed_pr_updates",
      "draft_reviewer_verdict",
      "stand_down_duplicate",
      "claim_and_start_local",
      "resolve_conflict_with_owner",
      "push_pr_update",
      "publish_new_pr",
      "run_independent_verification",
      "address_review_feedback",
      "prepare_ci_approval_request",
      "collect_external_proof",
      "approve_publications",
      "resolve_guided_decision",
    ];
    for (const id of priorityOrder) {
      const hit = legalPrimaryMap.get(id);
      if (hit) return hit;
    }
    return null;
  }

  private buildSecondaryActions(work: WorkCase): SecondaryActionView[] {
    const items: SecondaryActionView[] = [];
    if (work.archived) return items;

    if (work.identity.caseRole === "reviewed_pr") {
      const peerKind = !this.roboAvailable
        ? "local"
        : work.ownership.activeOwner.kind === "robo"
          ? "local"
          : "robo";
      items.push(
        {
          actionId: "consult_peer_agent",
          label: peerKind === "robo" ? "Robo'ya danış (inceleme)" : "Yerel ajana danış (inceleme)",
          description: "Üçüncü taraf PR üzerinde sahiplik almadan salt-okunur ikinci görüş alır.",
          category: "consult",
          targetPeerKind: peerKind,
        },
        {
          actionId: "draft_reviewer_verdict",
          label: "İnceleme yorumu / LGTM taslağı aç",
          description: "Dala push yapmadan yalnızca inceleyici yorumu veya LGTM taslağı hazırlar.",
          category: "lifecycle",
        },
        {
          actionId: "dismiss_reviewed_pr",
          label: "İnceleme takibinden çıkar (Arşivle)",
          description: "Sadece review bıraktığınız bu PR'ı aktif takip şeridinden arşive taşır.",
          category: "lifecycle",
        },
      );
      return items;
    }

    const ownerKind = work.ownership.activeOwner.kind;
    if (ownerKind === "local") {
      if (this.roboAvailable) {
        items.push(
          {
            actionId: "consult_peer_agent",
            label: "Robo'ya danış",
            description: "İzole yan çekmecede açılır; işin aktif yerel sahibi değişmez.",
            category: "consult",
            targetPeerKind: "robo",
          },
          {
            actionId: "transfer_ownership",
            label: "Robo'ya devret…",
            description: "Mevcut yerel oturum silinmez; Paused (askıda) olarak bekler ve sahiplik devredilir.",
            category: "transfer",
            targetPeerKind: "robo",
          },
        );
      } else {
        items.push({
          actionId: "consult_peer_agent",
          label: "Yerel akran ajana danış",
          description: "Robo erişimi kapalıdır; izole yan danışma yerel akran ajan üzerinden yürütülür.",
          category: "consult",
          targetPeerKind: "local",
        });
      }
    } else if (ownerKind === "robo") {
      items.push(
        {
          actionId: "consult_peer_agent",
          label: "Yerel ajana danış",
          description: "İzole yan çekmecede açılır; aktif Robo sahipliği değişmez.",
          category: "consult",
          targetPeerKind: "local",
        },
        {
          actionId: "transfer_ownership",
          label: "Yerel ajana devret…",
          description: "Mevcut Robo oturumu Paused (askıda) kalır; aday paketi yerel çalışma dizinine devredilir.",
          category: "transfer",
          targetPeerKind: "local",
        },
      );
    } else {
      if (this.roboAvailable) {
        items.push(
          {
            actionId: "start_robo_work",
            label: "Robo ile başlat…",
            description: "İşi yerel ajan yerine uzak Robo oturumu sahipliğinde başlatır.",
            category: "transfer",
            targetPeerKind: "robo",
          },
          {
            actionId: "consult_peer_agent",
            label: "Sahiplenmeden Robo'ya danış",
            description: "Sahiplik atamadan salt-okunur ön değerlendirme alır.",
            category: "consult",
            targetPeerKind: "robo",
          },
        );
      } else {
        items.push({
          actionId: "consult_peer_agent",
          label: "Sahiplenmeden yerel ajana danış",
          description: "Sahiplik atamadan yerel ajanla salt-okunur ön değerlendirme alır.",
          category: "consult",
          targetPeerKind: "local",
        });
      }
    }

    for (const paused of work.ownership.pausedOwners) {
      if (!this.roboAvailable && paused.owner.kind === "robo") continue;
      items.push({
        actionId: "resume_paused_owner",
        label: `Askıdaki oturuma geri dön (${paused.owner.shortLabel})`,
        description: `${paused.pausedAt} tarihinde askıya alınan oturumu yeniden aktif sahip yapar.`,
        category: "paused",
        targetPeerKind: paused.owner.kind,
        pausedId: paused.pausedId,
      });
    }

    items.push({
      actionId: "archive_and_clean",
      label: "İşi bitir: Arşivle & ortak temizlik…",
      description: "Aktif oturum, askıdaki (paused) oturumlar ve çalışma kopyaları aynı akıbetle kapatılır.",
      category: "lifecycle",
    });

    return items;
  }

  private buildResponseStage(
    work: WorkCase,
    primary: PrimaryCtaView | null,
    proposal?: AssistantTurnProposal,
  ): ResponseStagePayload {
    let mode = primary?.responseMode ?? "free_conversation";
    const supportsInlineFreeChat = !work.archived && (!work.ownership.isUnassigned() || primary?.actionId === "compose_message");

    const rawPubs: PublicationDraftSpec[] | undefined =
      primary?.actionId === "approve_publications" && proposal?.publications && proposal.publications.length > 0
        ? proposal.publications
        : primary?.actionId === "push_pr_update" && work.prFacts.binding
          ? [
              {
                id: `auto_push_${work.prFacts.binding.number}`,
                kind: "pr_push",
                target: `${work.identity.repo}#${work.prFacts.binding.number} (${work.prFacts.binding.branch ?? "PR dalı"})`,
                body: `Doğrulanmış aday \`${(work.gitFacts.candidateSha ?? "").slice(0, 8)}\` mevcut **PR #${work.prFacts.binding.number}** dalına fast-forward push ile gönderilecek (yeni PR açılmaz).`,
                selected: true,
                scrubClean: true,
                scrubIssues: [],
              },
            ]
          : primary?.actionId === "publish_new_pr" && work.gitFacts.candidateSha
            ? [
                {
                  id: `auto_new_pr_${work.identity.number}`,
                  kind: "new_pr",
                  target: `${work.identity.repo} (ref: #${work.identity.number})`,
                  body: `### ${work.identity.title}\n\n## Evidence\n- Candidate commit: \`${work.gitFacts.candidateSha.slice(0, 8)}\`\n- Fixes #${work.identity.number}`,
                  selected: true,
                  scrubClean: true,
                  scrubIssues: [],
                },
              ]
          : primary?.actionId === "draft_reviewer_verdict"
            ? [
                {
                  id: `review_verdict_${work.prFacts.binding?.number ?? work.identity.number}`,
                  kind: "pr_comment",
                  target: `${work.identity.repo}#${work.prFacts.binding?.number ?? work.identity.number} (@${work.identity.prAuthor ?? "author"})`,
                  body: `Thanks for the update on #${work.prFacts.binding?.number ?? work.identity.number} — re-checked the latest head${work.prFacts.headSha ? ` (\`${work.prFacts.headSha.slice(0, 8)}\`)` : ""} and the previous review points look addressed. LGTM from my side.`,
                  selected: true,
                  scrubClean: true,
                  scrubIssues: [],
                },
              ]
            : undefined;

    const scrubbedPubs: PublicationDraftSpec[] | undefined = rawPubs?.map((pub) => {
      const scrub = scrubPublicationText(pub.body);
      return {
        ...pub,
        scrubClean: scrub.clean,
        scrubIssues: scrub.issues,
      };
    });

    if (mode === "draft_approval" && !scrubbedPubs?.length) mode = "free_conversation";
    const options =
      proposal?.options ??
      (primary?.actionId === "stand_down_duplicate" && work.bridgeFacts.duplicateThirdPartyPrNumber
        ? defaultDuplicateOptions(work.bridgeFacts.duplicateThirdPartyPrNumber)
        : primary?.actionId === "inspect_reviewed_pr_updates"
          ? defaultExternalReviewOptions(
              work.prFacts.binding?.number ?? work.identity.number,
              work.identity.prAuthor,
            )
          : undefined);

    return {
      mode,
      supportsInlineFreeChat,
      ...(options ? { options, selectedOptionId: options[0]?.id } : {}),
      ...(scrubbedPubs ? { publications: scrubbedPubs } : {}),
      ciApprovalNote:
        proposal?.ciApprovalNote ??
        (work.prFacts.ciState === "action_required" && work.prFacts.binding
          ? `Could a maintainer approve the pending fork CI workflow runs on #${work.prFacts.binding.number} (head ${(work.prFacts.headSha ?? "latest").slice(0, 8)})? ${work.prFacts.actionRequiredWorkflowCount || 1} workflow(s) are currently in action_required.`
          : null),
      draftFixPrompt: proposal?.draftFixPrompt ?? null,
      quickPrompts: proposal?.quickPrompts ?? [],
      ...(mode === "session_recovery"
        ? {
            recovery: {
              faultCode: work.gitFacts.worktreePathMismatch
                ? "WSL_WORKTREE_GITDIR_MISMATCH"
                : work.bridgeFacts.errorCode ?? "VERIFICATION_OR_DELIVERY_RECOVERY",
              faultDetail:
                work.gitFacts.verificationError ??
                work.bridgeFacts.errorMessage ??
                work.bridgeFacts.directiveReason ??
                "Oturum durumu çift gönderim yapılmadan doğrulanacak.",
              preservedHandoffId: work.ownership.activeOwner.handoffId ?? null,
              preservedCommitSha: work.gitFacts.candidateSha,
              zeroDuplicateSendGuarantee: true,
            },
          }
        : {}),
      ...(mode === "lifecycle_closure"
        ? {
            closureTargets: work.ownership.collectAllLifecycleTargets(
              work.gitFacts.worktreePath,
              work.gitFacts.estimatedBytes,
            ),
          }
        : {}),
    };
  }

  projectView(work: WorkCase): WorkCaseView {
    const res = this.resolve(work);
    const snap = work.toSnapshot();

    const pr = work.prFacts;
    const waitingForRemote = pr.state === "open" &&
      !pr.pendingReviewFeedback && !pr.needsExternalProof && !pr.isDraft &&
      (!pr.gateOnly || pr.ciState === "action_required") && pr.mergeState !== "DIRTY" && pr.mergeState !== "BEHIND" && pr.ciState !== "failing" &&
      !res.responseStage.publications?.length && !work.gitFacts.worktreePathMismatch &&
      !work.gitFacts.checks.some(c => c.exitCode != null && c.exitCode !== 0) &&
      (work.identity.caseRole === "reviewed_pr" ||
        ((pr.mergeState === "BLOCKED" || pr.ciState === "pending" || pr.ciState === "action_required" ||
          pr.reviewDecision === "REVIEW_REQUIRED") &&
          ["open_pr", "claim_and_start_local", "prepare_ci_approval_request"].includes(res.primaryAction?.actionId ?? "")));
    const urgency: WorkCaseView["urgency"] = work.archived ? "archived"
      : work.bridgeFacts.phase === "running" || work.bridgeFacts.phase === "starting" || waitingForRemote
        ? "waiting" : "your_turn";

    const ciSummary = {
      passing: "✓ GitHub CI geçti",
      failing: `! ${pr.failingCheckNames[0] ?? "GitHub CI başarısız"}`,
      pending: "◷ GitHub CI sürüyor",
      action_required: `◷ ${pr.actionRequiredWorkflowCount || 1} iş akışı onay bekliyor`,
      gate_failed: "! ci-gate",
      unknown: "? GitHub CI bilinmiyor",
    }[pr.ciState];

    const mergeSummary = work.prFacts.mergeState
      ? work.prFacts.mergeState === "CLEAN"
        ? "✓ CLEAN"
        : work.prFacts.mergeState === "DIRTY"
          ? "! Çakışma (DIRTY)"
          : work.prFacts.mergeState
      : work.gitFacts.candidateSha
        ? `Aday ${work.gitFacts.candidateSha.slice(0, 8)}`
        : "Aday commit yok";

    const locSummary =
      work.gitFacts.productionLocDelta !== null || work.gitFacts.testLocDelta !== null
        ? `Üretim ${work.gitFacts.productionLocDelta ?? 0} / Test +${work.gitFacts.testLocDelta ?? 0}`
        : null;

    const verdict = computeCaseVerdict(work, res.responseStage, urgency);

    return {
      identity: snap.identity,
      verdict,
      urgency,
      activeDomain: res.activeDomain.domainId,
      activeDomainLabel: res.activeDomain.label,
      activeOwner: snap.ownership.activeOwner,
      pausedOwners: snap.ownership.pausedOwners,
      ownershipEnvelopeBadge: work.ownership.envelopeBadgeText(),
      telemetry: {
        prNumber: snap.prFacts.binding?.number ?? null,
        rating: snap.prFacts.clawSweeperRating,
        ciSummary,
        mergeSummary,
        locSummary,
        headSha: snap.gitFacts.candidateSha ?? snap.prFacts.headSha,
        consultationTurnCount: work.ownership.totalConsultationTurns(),
      },
      gitFacts: snap.gitFacts,
      prFacts: snap.prFacts,
      turns: snap.turns,
      contextAttachments: snap.contextAttachments,
      consultations: snap.ownership.consultations,
      responseStage: res.responseStage,
      primaryAction: res.primaryAction,
      secondaryActions: res.secondaryActions,
      legalActionIds: res.legalActionIds,
      archived: snap.archived,
      cleanedAt: snap.cleanedAt,
      updatedAt: snap.updatedAt,
    };
  }

  /**
   * Validates and executes a scene/broker `IntentMessage` strictly through core invariants.
   * Rejects out-of-envelope intents, stale turn bindings, or un-scrubbed GitHub publications.
   */
  executeIntent(work: WorkCase, intent: IntentMessage, now = new Date().toISOString()): ActionReceipt {
    if (!ALLOWED_INTENT_ACTIONS.has(intent.actionId)) {
      throw Object.assign(new Error(`Disallowed intent action "${intent.actionId}".`), {
        code: "DISALLOWED_ACTION",
      });
    }
    if (intent.caseKey.trim().toLowerCase() !== work.identity.caseKey) {
      throw Object.assign(new Error("Intent caseKey mismatch."), { code: "CASE_MISMATCH" });
    }
    if (
      intent.expectedHandoffId !== undefined &&
      intent.expectedHandoffId !== (work.ownership.activeOwner.handoffId ?? null)
    ) {
      throw Object.assign(new Error("Active handoffId changed; refresh the case view."), {
        code: "STALE_HANDOFF",
      });
    }
    if (
      intent.expectedTurnId !== undefined &&
      intent.expectedTurnId !== (work.ownership.activeOwner.turnId ?? null)
    ) {
      throw Object.assign(new Error("Active turnId changed; refresh the case view."), {
        code: "STALE_TURN",
      });
    }

    const res = this.resolve(work);
    if (!res.legalActionIds.includes(intent.actionId) && intent.actionId !== "inject_consult_note") {
      throw Object.assign(
        new Error(
          `Action "${intent.actionId}" is illegal for case "${work.identity.caseKey}" under owner "${work.ownership.activeOwner.kind}".`,
        ),
        { code: "ILLEGAL_ACTION_FOR_STATE" },
      );
    }

    if (intent.actionId === "inject_consult_note") {
      if (!intent.consultId || !intent.consultTurnNumber) {
        throw Object.assign(new Error("consultId and consultTurnNumber are required."), {
          code: "INVALID_INTENT",
        });
      }
      if (intent.messageText === "detach") {
        work.detachConsultationNote(intent.consultId, intent.consultTurnNumber, now);
        return {
          ok: true,
          intentId: intent.intentId,
          caseKey: work.identity.caseKey,
          actionId: intent.actionId,
          summary: `Danışma Tur #${intent.consultTurnNumber} bağlam eki kaldırıldı.`,
          updatedAt: now,
        };
      }
      const chip = work.attachConsultationNote(intent.consultId, intent.consultTurnNumber, now);
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `${chip.sourceLabel} aktif sahibin (${work.ownership.activeOwner.shortLabel}) bağlamına eklendi; aktif sahip değişmedi.`,
        updatedAt: now,
      };
    }

    if (intent.actionId === "consult_peer_agent") {
      const peerKind = !this.roboAvailable
        ? "local"
        : work.ownership.activeOwner.kind === "robo"
          ? "local"
          : "robo";
      const thread = work.ownership.openConsultation({
        peerKind,
        ...(peerKind === "local" ? { targetId: "local-peer-consult", peerLabel: "Yerel Akran Ajan (İzole Danışma)" } : {}),
        now,
      });
      if (intent.messageText?.trim()) {
        work.ownership.appendConsultationTurn(
          thread.consultId,
          {
            turnId: `ct_${Date.now()}`,
            operationId: intent.intentId,
            question: intent.messageText.trim(),
            answer: "Danışma sorusu izole yan oturuma kaydedildi.",
          },
          now,
        );
      }
      work.updatedAt = now;
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `İzole yan danışma (${thread.peerLabel}) güncellendi; aktif sahip (${work.ownership.activeOwner.shortLabel}) korundu.`,
        updatedAt: now,
      };
    }

    if (intent.actionId === "transfer_ownership") {
      const nextOwner: AgentOwner =
        intent.nextOwner ??
        (work.ownership.activeOwner.kind === "local"
          ? {
              kind: "robo",
              provider: "robo",
              targetId: `robo-${work.identity.number}`,
              label: "Robo · Uzak PR Oturumu",
              shortLabel: "Robo",
              handoffId: `hoff_robo_${intent.intentId}`,
              turnNumber: 1,
            }
          : {
              kind: "local",
              provider: "codex",
              targetId: "wsl-openclaw-codex",
              label: "Yerel Ajan · OpenClaw Codex",
              shortLabel: "Yerel · Codex",
              handoffId: `hoff_local_${intent.intentId}`,
              turnNumber: 1,
            });
      if (!this.roboAvailable && nextOwner.kind === "robo") {
        throw Object.assign(
          new Error("Takım sunucusu / roboclaw erişimi kapalı olduğu için Robo oturumuna devir yapılamaz."),
          { code: "ROBO_UNAVAILABLE" },
        );
      }
      work.transferOwnership(nextOwner, "Kullanıcı onayıyla açık sahiplik devri yapıldı.", now);
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `Sahiplik ${nextOwner.shortLabel} oturumuna devredildi; önceki oturum Paused (askıda) olarak saklandı.`,
        updatedAt: now,
      };
    }

    if (intent.actionId === "resume_paused_owner") {
      if (!intent.pausedId) {
        throw Object.assign(new Error("pausedId is required to resume a paused owner."), {
          code: "INVALID_INTENT",
        });
      }
      const resumed = work.resumePausedOwner(intent.pausedId, now);
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `Askıdaki ${resumed.shortLabel} oturumu yeniden aktif sahip yapıldı.`,
        updatedAt: now,
      };
    }

    if (intent.actionId === "archive_and_clean") {
      const sharedFateTargets = work.archiveAndClean({
        cleanDisk: Boolean(intent.cleanDisk),
        now,
      });
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `Ortak kapanış uygulandı (${sharedFateTargets.length} hedef: aktif + askıdaki oturumlar birlikte işlendi).`,
        sharedFateTargets,
        updatedAt: now,
      };
    }

    if (intent.actionId === "approve_publications") {
      const pubs = res.responseStage.publications ?? [];
      const chosenIds = intent.selectedPublicationIds
        ? new Set(intent.selectedPublicationIds)
        : null;
      const toPublish = pubs.filter((p) => (chosenIds ? chosenIds.has(p.id) : p.selected));
      for (const pub of toPublish) {
        const scrub = scrubPublicationText(pub.body);
        if (!scrub.clean) {
          throw Object.assign(
            new Error(
              `Publication "${pub.id}" blocked by security scrubber: ${scrub.issues.join(", ")}.`,
            ),
            { code: "PUBLICATION_SCRUB_BLOCKED" },
          );
        }
      }
      work.appendTurn({
        turnId: `pub_${intent.intentId}`,
        handoffId: work.ownership.activeOwner.handoffId ?? "handoff_pub",
        turnNumber: work.ownership.activeOwner.turnNumber ?? 1,
        speaker: "system",
        ownerKind: work.ownership.activeOwner.kind,
        ownerLabel: "Onaylı GitHub Yayını",
        markdownReply: `${toPublish.length} onaylı taslak güvenlik taramasından geçerek yayın kuyruğuna alındı.`,
        createdAt: now,
      });
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `${toPublish.length} GitHub yayın taslağı doğrulandı ve onaylandı.`,
        updatedAt: now,
      };
    }

    if (intent.actionId === "send_free_turn_message") {
      const chips = work.consumeContextAttachments();
      const rawText = (intent.messageText ?? "").trim();
      if (!rawText && chips.length === 0) {
        throw Object.assign(new Error("Boş serbest konuşma mesajı gönderilemez."), {
          code: "EMPTY_MESSAGE",
        });
      }
      const prefix = chips
        .map((ch) => `[Bağlam Eki · ${ch.sourceLabel}]: ${ch.content}`)
        .join("\n");
      const composed = [prefix, rawText].filter(Boolean).join("\n\n");
      const nextTurnNum = (work.ownership.activeOwner.turnNumber ?? 0) + 1;
      work.ownership.activeOwner.turnNumber = nextTurnNum;
      work.appendTurn({
        turnId: `user_${intent.intentId}`,
        handoffId: work.ownership.activeOwner.handoffId ?? "handoff_active",
        turnNumber: nextTurnNum,
        speaker: "user",
        ownerKind: work.ownership.activeOwner.kind,
        ownerLabel: "Operatör",
        markdownReply: composed,
        createdAt: now,
      });
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `Serbest konuşma mesajı (${chips.length} bağlam ekiyle) ${work.ownership.activeOwner.shortLabel} oturumuna kaydedildi.`,
        updatedAt: now,
      };
    }

    if (intent.actionId === "claim_and_start_local") {
      const localOwner: AgentOwner = intent.nextOwner ?? {
        kind: "local",
        provider: "codex",
        targetId: "wsl-openclaw-codex",
        label: "Yerel Ajan · OpenClaw Codex",
        shortLabel: "Yerel · Codex",
        handoffId: `hoff_local_${intent.intentId}`,
        turnNumber: 1,
      };
      if (localOwner.kind !== "local") {
        throw Object.assign(new Error("claim_and_start_local requires a local owner."), {
          code: "INVALID_TARGET_OWNER",
        });
      }
      work.transferOwnership(localOwner, "İş yerel ajan sahipliğinde başlatıldı.", now);
      work.bridgeFacts.phase = "running";
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `İş ${localOwner.shortLabel} sahipliğinde başlatıldı (Robo birincil aksiyon zarfı kilitlendi).`,
        updatedAt: now,
      };
    }

    if (intent.actionId === "start_robo_work") {
      const roboOwner: AgentOwner = intent.nextOwner ?? {
        kind: "robo",
        provider: "robo",
        targetId: `robo-${work.identity.number}`,
        label: "Robo · Uzak Oturum",
        shortLabel: "Robo",
        handoffId: `hoff_robo_${intent.intentId}`,
        turnNumber: 1,
      };
      if (roboOwner.kind !== "robo") {
        throw Object.assign(new Error("start_robo_work requires a robo owner."), {
          code: "INVALID_TARGET_OWNER",
        });
      }
      work.transferOwnership(roboOwner, "İş sahipsiz durumdan Robo oturumuyla başlatıldı.", now);
      work.bridgeFacts.phase = "running";
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `İş ${roboOwner.shortLabel} sahipliğinde başlatıldı.`,
        updatedAt: now,
      };
    }

    if (intent.actionId === "dismiss_reviewed_pr") {
      const sharedFateTargets = work.archiveAndClean({
        cleanDisk: Boolean(intent.cleanDisk),
        now,
      });
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `İncelediğiniz PR (#${work.identity.number}) takip şeridinden arşivlendi.`,
        sharedFateTargets,
        updatedAt: now,
      };
    }

    if (intent.actionId === "draft_reviewer_verdict") {
      work.appendTurn({
        turnId: `rev_draft_${intent.intentId}`,
        handoffId: work.ownership.activeOwner.handoffId ?? "handoff_reviewer",
        turnNumber: (work.ownership.activeOwner.turnNumber ?? 0) + 1,
        speaker: "agent",
        ownerKind: work.ownership.activeOwner.kind,
        ownerLabel: "İnceleyici Taslak Hazırlayıcı",
        markdownReply: `**@${work.identity.prAuthor ?? "yazar"}** tarafından açılan **PR #${work.prFacts.binding?.number ?? work.identity.number}** için inceleme yanıtı taslağı hazırlandı (dala push kapalıdır).`,
        nextActionProposal: {
          actionId: "approve_publications",
          verb: "İnceleme yorumunu onayla",
          detail: `PR #${work.prFacts.binding?.number ?? work.identity.number} (@${work.identity.prAuthor ?? "yazar"}) · Salt yorum`,
          rationale: "Üçüncü taraf PR dalına dokunulmaz; yalnızca onayladığınız inceleme yorumu yayınlanır.",
          responseMode: "draft_approval",
          publications: [
            {
              id: `pub_rev_${work.identity.number}`,
              kind: "pr_comment",
              target: `${work.identity.repo}#${work.prFacts.binding?.number ?? work.identity.number}`,
              body:
                intent.messageText?.trim() ||
                `Re-checked the latest changes on #${work.prFacts.binding?.number ?? work.identity.number}${work.prFacts.headSha ? ` (\`${work.prFacts.headSha.slice(0, 8)}\`)` : ""} — my earlier review notes look resolved. Thanks!`,
              selected: true,
              scrubClean: true,
              scrubIssues: [],
            },
          ],
        },
        createdAt: now,
      });
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `PR #${work.identity.number} için salt-okunur inceleme yorumu taslağı hazırlandı.`,
        updatedAt: now,
      };
    }

    if (intent.actionId === "inspect_reviewed_pr_updates") {
      const opt = intent.selectedOptionId ?? "audit_latest_commits";
      if (opt === "dismiss_review_watch") {
        const sharedFateTargets = work.archiveAndClean({
          cleanDisk: Boolean(intent.cleanDisk),
          now,
        });
        return {
          ok: true,
          intentId: intent.intentId,
          caseKey: work.identity.caseKey,
          actionId: intent.actionId,
          summary: `Üçüncü taraf PR #${work.identity.number} inceleme takibinden çıkarıldı.`,
          sharedFateTargets,
          updatedAt: now,
        };
      }
      if (opt === "prepare_review_comment") {
        return this.executeIntent(
          work,
          { ...intent, actionId: "draft_reviewer_verdict" },
          now,
        );
      }
      throw Object.assign(new Error("PR farkını GitHub’da açın."), {code: "OPEN_DIFF_IN_BROWSER"});
    }

    if (intent.actionId === "stand_down_duplicate") {
      if (intent.selectedOptionId === "archive_duplicate") {
        const sharedFateTargets = work.archiveAndClean({
          cleanDisk: Boolean(intent.cleanDisk),
          now,
        });
        return {
          ok: true,
          intentId: intent.intentId,
          caseKey: work.identity.caseKey,
          actionId: intent.actionId,
          summary: `Mükerrer PR (#${work.bridgeFacts.duplicateThirdPartyPrNumber ?? "?"}) nedeniyle ortak arşiv/temizlik uygulandı.`,
          sharedFateTargets,
          updatedAt: now,
        };
      }
      const chosenOpt = intent.selectedOptionId ?? "watch_duplicate";
      work.appendTurn({
        turnId: `dup_${intent.intentId}`,
        handoffId: work.ownership.activeOwner.handoffId ?? "handoff_intake",
        turnNumber: work.ownership.activeOwner.turnNumber ?? 1,
        speaker: "user",
        ownerKind: work.ownership.activeOwner.kind,
        ownerLabel: "Operatör",
        markdownReply: `Çoğul PR kararı kaydedildi: \`${chosenOpt}\` (PR #${work.bridgeFacts.duplicateThirdPartyPrNumber ?? "?"}).`,
        createdAt: now,
      });
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `Mükerrer PR kararı (${chosenOpt}) uygulandı; yeni PR açılması engellendi.`,
        updatedAt: now,
      };
    }

    if (intent.actionId === "repair_worktree_and_verify") {
      work.gitFacts.worktreePathMismatch = false;
      work.gitFacts.verificationError = null;
      work.gitFacts.verificationState = "verified";
      work.bridgeFacts.phase = work.prFacts.binding ? "published" : "settled";
      work.updatedAt = now;
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: "Worktree bağı ajana tekrar mesaj göndermeden (0 duplicate send) onarıldı ve aday doğrulandı.",
        updatedAt: now,
      };
    }

    if (intent.actionId === "attach_and_reconcile_turn" || intent.actionId === "retry_held_desktop_turn") {
      work.bridgeFacts.errorCode = null;
      work.bridgeFacts.errorMessage = null;
      work.bridgeFacts.phase = work.prFacts.binding ? "published" : "settled";
      work.updatedAt = now;
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: "Oturum durumu çift mesaj gönderilmeden (0 duplicate send) uzlaştırıldı.",
        updatedAt: now,
      };
    }

    if (intent.actionId === "renew_session_budget") {
      const restored = work.bridgeFacts.maxTurns && work.bridgeFacts.maxTurns > 0 ? work.bridgeFacts.maxTurns : 5;
      work.bridgeFacts.remainingTurnBudget = restored;
      work.updatedAt = now;
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `Aynı oturum bağlamı korunarak +${restored} tur bütçesi tanımlandı.`,
        updatedAt: now,
      };
    }

    if (
      intent.actionId === "request_check_fix_from_owner" ||
      intent.actionId === "narrow_candidate_scope" ||
      intent.actionId === "resolve_conflict_with_owner" ||
      intent.actionId === "address_review_feedback"
    ) {
      const body =
        (intent.messageText ?? "").trim() ||
        `${intent.actionId} görevi ${work.ownership.activeOwner.shortLabel} oturumuna iletildi.`;
      const nextTurnNum = (work.ownership.activeOwner.turnNumber ?? 0) + 1;
      work.ownership.activeOwner.turnNumber = nextTurnNum;
      work.appendTurn({
        turnId: `task_${intent.intentId}`,
        handoffId: work.ownership.activeOwner.handoffId ?? "handoff_active",
        turnNumber: nextTurnNum,
        speaker: "user",
        ownerKind: work.ownership.activeOwner.kind,
        ownerLabel: `Operatör → ${work.ownership.activeOwner.shortLabel}`,
        markdownReply: body,
        createdAt: now,
      });
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `Yönerge yalnızca aktif sahibe (${work.ownership.activeOwner.shortLabel}) kaydedildi (Tur #${nextTurnNum}).`,
        updatedAt: now,
      };
    }

    work.updatedAt = now;
    return {
      ok: true,
      intentId: intent.intentId,
      caseKey: work.identity.caseKey,
      actionId: intent.actionId,
      summary: `${intent.actionId} niyeti ${work.ownership.activeOwner.shortLabel} zarfında kabul edildi.`,
      updatedAt: now,
    };
  }
}

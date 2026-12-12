import type {
  ActionId,
  AssistantTurnProposal,
  DomainId,
  OwnerConstraint,
  PrimaryCtaView,
  ResponseMode,
} from "../../contracts/types.ts";
import type { WorkCase } from "../domain/work-case.ts";

export type ActionPlacement = "primary" | "secondary" | "composer";

export interface WorkActionSpec {
  actionId: ActionId;
  domainId: DomainId;
  requiredOwner: OwnerConstraint;
  placement: ActionPlacement;
  responseMode: ResponseMode;
  mutatesGitHub: boolean;
  canExecute: (work: WorkCase) => boolean;
  describePrimary?: (
    work: WorkCase,
    proposal?: AssistantTurnProposal,
  ) => { verb: string; detail: string; rationale: string };
}

/**
 * Polymorphic OOP Action object representing one concrete operational step for a specific case & turn.
 * Enforces `OwnershipState.assertPrimaryAllowed` at construction of any primary CTA view so an
 * out-of-envelope owner action (such as a Robo CTA on locally owned work) is structurally impossible.
 */
export class WorkAction {
  readonly actionId: ActionId;
  readonly domainId: DomainId;
  readonly requiredOwner: OwnerConstraint;
  readonly placement: ActionPlacement;
  readonly responseMode: ResponseMode;
  readonly mutatesGitHub: boolean;
  private readonly predicate: (work: WorkCase) => boolean;
  private readonly presenter?: WorkActionSpec["describePrimary"];

  constructor(spec: WorkActionSpec) {
    this.actionId = spec.actionId;
    this.domainId = spec.domainId;
    this.requiredOwner = spec.requiredOwner;
    this.placement = spec.placement;
    this.responseMode = spec.responseMode;
    this.mutatesGitHub = spec.mutatesGitHub;
    this.predicate = spec.canExecute;
    this.presenter = spec.describePrimary;
  }

  isLegalFor(work: WorkCase): boolean {
    if (this.placement === "primary" && !work.ownership.assertPrimaryAllowed(this.requiredOwner)) {
      return false;
    }
    return this.predicate(work);
  }

  toPrimaryCtaView(
    work: WorkCase,
    proposal?: AssistantTurnProposal,
    guardOverrodeProposal = false,
  ): PrimaryCtaView {
    if (this.placement !== "primary") {
      throw Object.assign(
        new Error(`Action "${this.actionId}" has placement "${this.placement}" and cannot be rendered as Primary CTA.`),
        { code: "ILLEGAL_PRIMARY_PLACEMENT" },
      );
    }
    if (!work.ownership.assertPrimaryAllowed(this.requiredOwner)) {
      throw Object.assign(
        new Error(
          `Ownership invariant violation: action "${this.actionId}" requires "${this.requiredOwner}", active owner is "${work.ownership.activeOwner.kind}".`,
        ),
        { code: "OWNERSHIP_ENVELOPE_VIOLATION" },
      );
    }
    const base = this.presenter
      ? this.presenter(work, proposal)
      : {
          verb: proposal?.verb ?? "Devam et",
          detail: proposal?.detail ?? work.ownership.activeOwner.shortLabel,
          rationale: proposal?.rationale ?? "Aktif sahibin sıradaki adımı.",
        };
    return {
      actionId: this.actionId,
      domainId: this.domainId,
      verb: !guardOverrodeProposal && proposal?.verb ? proposal.verb : base.verb,
      detail: !guardOverrodeProposal && proposal?.detail ? proposal.detail : base.detail,
      rationale: !guardOverrodeProposal && proposal?.rationale ? proposal.rationale : base.rationale,
      requiredOwner: this.requiredOwner,
      responseMode: this.responseMode,
      mutatesGitHub: this.mutatesGitHub,
      guardOverrodeProposal,
    };
  }
}

export function buildActionCatalog(): ReadonlyMap<ActionId, WorkAction> {
  const ownerShort = (w: WorkCase) => w.ownership.activeOwner.shortLabel;

  const list: WorkAction[] = [
    // --- DOMAIN 1: INTAKE ---
    new WorkAction({
      actionId: "claim_and_start_local",
      domainId: "intake",
      requiredOwner: "unassigned",
      placement: "primary",
      responseMode: "draft_approval",
      mutatesGitHub: true,
      canExecute: (w) =>
        w.ownership.isUnassigned() && !w.archived && w.identity.caseRole !== "reviewed_pr",
      describePrimary: (w) =>
        w.prFacts.binding
          ? {
              verb: "Yerel ajanla devral",
              detail: `PR #${w.prFacts.binding.number} · Mevcut dalda yerel oturum başlat`,
              rationale:
                "Mevcut PR dalını izole yerel çalışma dizinine bağla; yeni claim yorumu veya mükerrer PR açılmaz.",
            }
          : {
              verb: "Yerel ajanla başlat",
              detail: `#${w.identity.number} · İzole worktree + claim önizleme`,
              rationale: "5 kapıdan geçen aday için izole yerel çalışma dizini ve claim taslağı hazırla.",
            },
    }),
    new WorkAction({
      actionId: "start_robo_work",
      domainId: "intake",
      requiredOwner: "unassigned",
      placement: "secondary",
      responseMode: "free_conversation",
      mutatesGitHub: false,
      canExecute: (w) => w.ownership.isUnassigned() && !w.archived,
    }),
    new WorkAction({
      actionId: "stand_down_duplicate",
      domainId: "intake",
      requiredOwner: "any",
      placement: "primary",
      responseMode: "guided_decision",
      mutatesGitHub: false,
      canExecute: (w) =>
        !w.archived &&
        !w.gitFacts.candidateSha &&
        !w.prFacts.binding &&
        w.bridgeFacts.duplicateThirdPartyPrNumber !== null,
      describePrimary: (w) => ({
        verb: "Çoğul PR kararını uygula",
        detail: `Mevcut PR #${w.bridgeFacts.duplicateThirdPartyPrNumber} · İzle / Kanıtla / Arşivle`,
        rationale: `Üçüncü taraf PR #${w.bridgeFacts.duplicateThirdPartyPrNumber} açık olduğu için mükerrer PR açılmaz; izlenecek yolu seçin.`,
      }),
    }),

    // --- DOMAIN 2: COLLABORATION ---
    new WorkAction({
      actionId: "send_free_turn_message",
      domainId: "collaboration",
      requiredOwner: "active_owner",
      placement: "composer",
      responseMode: "free_conversation",
      mutatesGitHub: false,
      canExecute: (w) => !w.ownership.isUnassigned() && !w.archived,
    }),
    new WorkAction({
      actionId: "resolve_guided_decision",
      domainId: "collaboration",
      requiredOwner: "active_owner",
      placement: "primary",
      responseMode: "guided_decision",
      mutatesGitHub: false,
      canExecute: (w) => !w.ownership.isUnassigned() && !w.archived,
      describePrimary: (w) => ({
        verb: "Seçili kararı gönder",
        detail: `Seçenek yönlendirmesi → ${ownerShort(w)}`,
        rationale: "Asistanın sunduğu mimari/operasyonel seçeneklerden birini aktif oturuma uygula.",
      }),
    }),
    new WorkAction({
      actionId: "consult_peer_agent",
      domainId: "collaboration",
      requiredOwner: "any",
      placement: "secondary",
      responseMode: "free_conversation",
      mutatesGitHub: false,
      canExecute: (w) => !w.archived,
    }),
    new WorkAction({
      actionId: "inject_consult_note",
      domainId: "collaboration",
      requiredOwner: "active_owner",
      placement: "secondary",
      responseMode: "free_conversation",
      mutatesGitHub: false,
      canExecute: (w) =>
        !w.ownership.isUnassigned() && !w.archived && w.ownership.totalConsultationTurns() > 0,
    }),
    new WorkAction({
      actionId: "transfer_ownership",
      domainId: "collaboration",
      requiredOwner: "active_owner",
      placement: "secondary",
      responseMode: "draft_approval",
      mutatesGitHub: false,
      canExecute: (w) => !w.ownership.isUnassigned() && !w.archived,
    }),
    new WorkAction({
      actionId: "resume_paused_owner",
      domainId: "collaboration",
      requiredOwner: "any",
      placement: "secondary",
      responseMode: "draft_approval",
      mutatesGitHub: false,
      canExecute: (w) => !w.archived && w.ownership.pausedOwners.length > 0,
    }),
    new WorkAction({
      actionId: "renew_session_budget",
      domainId: "collaboration",
      requiredOwner: "local",
      placement: "primary",
      responseMode: "session_recovery",
      mutatesGitHub: false,
      canExecute: (w) =>
        w.ownership.isOwnedByLocal() &&
        !w.archived &&
        w.bridgeFacts.remainingTurnBudget !== null &&
        w.bridgeFacts.remainingTurnBudget <= 0,
      describePrimary: (w) => ({
        verb: "Tur bütçesini yenile",
        detail: `Aynı oturum bağlamıyla devam → ${ownerShort(w)}`,
        rationale: "Otonom tur sınırı doldu; aynı oturum hafızasını koruyarak yeni handoff bütçesi aç.",
      }),
    }),

    // --- DOMAIN 3: RECOVERY ---
    new WorkAction({
      actionId: "repair_worktree_and_verify",
      domainId: "recovery",
      requiredOwner: "local",
      placement: "primary",
      responseMode: "session_recovery",
      mutatesGitHub: false,
      canExecute: (w) =>
        w.ownership.isOwnedByLocal() &&
        !w.archived &&
        (w.bridgeFacts.phase === "verification_pending" || w.gitFacts.worktreePathMismatch),
      describePrimary: (w) => ({
        verb: "Worktree bağını onar",
        detail: `${(w.gitFacts.candidateSha ?? "aday").slice(0, 8)} doğrula · 0 yeni ajan mesajı`,
        rationale:
          "Ajan yanıtı ve commit korundu; ajana tekrar mesaj göndermeden yalnızca WSL/Windows Git doğrulamasını tamamla.",
      }),
    }),
    new WorkAction({
      actionId: "attach_and_reconcile_turn",
      domainId: "recovery",
      requiredOwner: "active_owner",
      placement: "primary",
      responseMode: "session_recovery",
      mutatesGitHub: false,
      canExecute: (w) =>
        !w.ownership.isUnassigned() &&
        !w.archived &&
        (w.bridgeFacts.phase === "uncertain" || w.bridgeFacts.errorCode === "DELIVERY_UNCERTAIN"),
      describePrimary: (w) => ({
        verb: "Belirsiz turu kurtar",
        detail: `Çift gönderimsiz yokla & uzlaştır → ${ownerShort(w)}`,
        rationale: "Teslim sonucu belirsiz; yeniden mesaj göndermeden oturumu yokla ve varsa tamamlanan cevabı kurtar.",
      }),
    }),
    new WorkAction({
      actionId: "retry_held_desktop_turn",
      domainId: "recovery",
      requiredOwner: "local",
      placement: "primary",
      responseMode: "session_recovery",
      mutatesGitHub: false,
      canExecute: (w) =>
        w.ownership.isOwnedByLocal() && !w.archived && w.bridgeFacts.phase === "held_permission",
      describePrimary: (w) => ({
        verb: "Bekletilen teslimi izle",
        detail: `Masaüstü izin uyumu sonrası bağlan → ${ownerShort(w)}`,
        rationale: "Hedef masaüstü oturumunda izin kilidi açıldıktan sonra ek gönderim yapmadan aynı teslimi izle.",
      }),
    }),

    // --- DOMAIN 4: VERIFICATION ---
    new WorkAction({
      actionId: "run_independent_verification",
      domainId: "verification",
      requiredOwner: "active_owner",
      placement: "primary",
      responseMode: "verification_gate",
      mutatesGitHub: false,
      canExecute: (w) =>
        !w.ownership.isUnassigned() &&
        !w.archived &&
        Boolean(w.gitFacts.candidateSha) &&
        w.gitFacts.candidateSha !== w.prFacts.headSha &&
        w.gitFacts.checks.length === 0,
      describePrimary: (w) => ({
        verb: "Bağımsız doğrulamayı çalıştır",
        detail: `Vitest + Oxlint · ${(w.gitFacts.candidateSha ?? "").slice(0, 8)}`,
        rationale: "Aday commit üzerinde henüz doğrulanmış test/lint kanıtı yok; izole doğrulamayı başlat.",
      }),
    }),
    new WorkAction({
      actionId: "request_check_fix_from_owner",
      domainId: "verification",
      requiredOwner: "active_owner",
      placement: "primary",
      responseMode: "verification_gate",
      mutatesGitHub: false,
      canExecute: (w) =>
        !w.ownership.isUnassigned() &&
        !w.archived &&
        (w.gitFacts.checks.some((c) => c.exitCode !== null && c.exitCode !== 0) ||
          w.prFacts.failingCheckNames.length > 0),
      describePrimary: (w) => {
        const failedLocal = w.gitFacts.checks.find((c) => c.exitCode !== null && c.exitCode !== 0);
        const checkTag = failedLocal
          ? failedLocal.command.includes("oxlint")
            ? "Oxlint hatası"
            : "Test hatası"
          : w.prFacts.failingCheckNames[0] ?? "CI hatası";
        return {
          verb: "Düzeltme gönder",
          detail: `${checkTag} → ${ownerShort(w)}`,
          rationale: `Başarısız doğrulama çıktısını yalnızca aktif sahibe (${ownerShort(w)}) tek mesajla ilet.`,
        };
      },
    }),
    new WorkAction({
      actionId: "narrow_candidate_scope",
      domainId: "verification",
      requiredOwner: "active_owner",
      placement: "primary",
      responseMode: "verification_gate",
      mutatesGitHub: false,
      canExecute: (w) =>
        !w.ownership.isUnassigned() && !w.archived && w.gitFacts.scopeDriftDetected,
      describePrimary: (w) => ({
        verb: "Kapsamı daralt",
        detail:
          w.gitFacts.unrelatedUpstreamCommits > 0
            ? `${w.gitFacts.unrelatedUpstreamCommits} yabancı commit temizliği → ${ownerShort(w)}`
            : `Onaylı dosya kapsamına hizala → ${ownerShort(w)}`,
        rationale: "Aday veya PR dalında kapsam kayması tespit edildi; yayın kilitlendi, aktif sahibe temiz taban düzeltmesi gönder.",
      }),
    }),
    new WorkAction({
      actionId: "collect_external_proof",
      domainId: "verification",
      requiredOwner: "active_owner",
      placement: "primary",
      responseMode: "guided_decision",
      mutatesGitHub: false,
      canExecute: (w) =>
        !w.ownership.isUnassigned() && !w.archived && w.prFacts.needsExternalProof,
      describePrimary: (w) => ({
        verb: "Görsel / cihaz kanıtı ekle",
        detail: `PR #${w.prFacts.binding?.number ?? w.identity.number} · Ekran görüntüsü veya canlı kanıt`,
        rationale: "Kod kontrolleri tamamlandı; birleşme için dış görsel/cihaz kanıtı bekleniyor.",
      }),
    }),

    // --- DOMAIN 5: PULL REQUEST (strictly authored / coauthored PRs; never third-party reviewed_pr!) ---
    new WorkAction({
      actionId: "publish_new_pr",
      domainId: "pull_request",
      requiredOwner: "active_owner",
      placement: "primary",
      responseMode: "draft_approval",
      mutatesGitHub: true,
      canExecute: (w) =>
        !w.ownership.isUnassigned() &&
        !w.archived &&
        w.identity.caseRole !== "reviewed_pr" &&
        w.prFacts.binding === null &&
        Boolean(w.gitFacts.candidateSha) &&
        !w.gitFacts.scopeDriftDetected &&
        !w.gitFacts.checks.some((c) => c.exitCode !== null && c.exitCode !== 0),
      describePrimary: (w) => ({
        verb: "Onayla ve yeni PR aç",
        detail: `${(w.gitFacts.candidateSha ?? "").slice(0, 8)} → ${w.identity.repo}`,
        rationale: "Henüz bağlı bir PR yok ve yerel aday temiz; PR başlığı ile ## Evidence taslağını onaylayıp yayınla.",
      }),
    }),
    new WorkAction({
      actionId: "push_pr_update",
      domainId: "pull_request",
      requiredOwner: "active_owner",
      placement: "primary",
      responseMode: "draft_approval",
      mutatesGitHub: true,
      canExecute: (w) =>
        !w.ownership.isUnassigned() &&
        !w.archived &&
        w.identity.caseRole !== "reviewed_pr" &&
        w.prFacts.binding !== null &&
        w.prFacts.state === "open" &&
        Boolean(w.gitFacts.candidateSha) &&
        w.gitFacts.candidateSha !== w.prFacts.headSha &&
        !w.gitFacts.scopeDriftDetected &&
        !w.gitFacts.checks.some((c) => c.exitCode !== null && c.exitCode !== 0),
      describePrimary: (w) => ({
        verb: "Mevcut PR'ı güncelle",
        detail: `${(w.gitFacts.candidateSha ?? "").slice(0, 8)} → PR #${w.prFacts.binding!.number}`,
        rationale: "PR zaten açık olduğu için yeni PR açılmaz; doğrulanmış adayı mevcut PR dalına onaylı push ile gönder.",
      }),
    }),
    new WorkAction({
      actionId: "prepare_ci_approval_request",
      domainId: "pull_request",
      requiredOwner: "active_owner",
      placement: "primary",
      responseMode: "free_conversation",
      mutatesGitHub: false,
      canExecute: (w) =>
        !w.ownership.isUnassigned() &&
        !w.archived &&
        w.identity.caseRole !== "reviewed_pr" &&
        w.prFacts.ciState === "action_required" &&
        w.prFacts.failingCheckNames.length === 0,
      describePrimary: (w) => ({
        verb: "CI onay notunu kopyala",
        detail: `PR #${w.prFacts.binding?.number ?? w.identity.number} · ${w.prFacts.actionRequiredWorkflowCount || 1} fork workflow onay bekliyor`,
        rationale:
          "ci-gate bir kod hatasından değil, fork workflow'ları maintainer onayı (action_required) beklediği için duruyor; ajana boşuna yama ürettirme.",
      }),
    }),
    new WorkAction({
      actionId: "resolve_conflict_with_owner",
      domainId: "pull_request",
      requiredOwner: "active_owner",
      placement: "primary",
      responseMode: "verification_gate",
      mutatesGitHub: false,
      canExecute: (w) =>
        !w.ownership.isUnassigned() &&
        !w.archived &&
        w.identity.caseRole !== "reviewed_pr" &&
        w.prFacts.mergeState === "DIRTY",
      describePrimary: (w) => ({
        verb: "Çakışmayı çözdür",
        detail: `PR #${w.prFacts.binding?.number ?? w.identity.number} main çakışması → ${ownerShort(w)}`,
        rationale: "Hedef dalla çakışma (DIRTY) var; yabancı geçmiş taşımadan güncel tabana uzlaştırma görevini aktif sahibe gönder.",
      }),
    }),
    new WorkAction({
      actionId: "address_review_feedback",
      domainId: "pull_request",
      requiredOwner: "active_owner",
      placement: "primary",
      responseMode: "free_conversation",
      mutatesGitHub: false,
      canExecute: (w) =>
        !w.ownership.isUnassigned() &&
        !w.archived &&
        Boolean(w.prFacts.pendingReviewFeedback),
      describePrimary: (w) => ({
        verb: "İnceleme bulgusunu ilet",
        detail: `PR #${w.prFacts.binding?.number ?? w.identity.number} yorumu → ${ownerShort(w)}`,
        rationale: "Yeni maintainer veya ClawSweeper inceleme yönlendirmesini aktif sahibin oturumuna aktar.",
      }),
    }),
    new WorkAction({
      actionId: "approve_publications",
      domainId: "pull_request",
      requiredOwner: "any",
      placement: "primary",
      responseMode: "draft_approval",
      mutatesGitHub: true,
      canExecute: (w) =>
        !w.archived && (!w.ownership.isUnassigned() || w.identity.caseRole === "reviewed_pr"),
      describePrimary: (w, proposal) => {
        const drafted = proposal?.publications?.filter((p) => p.selected).length ?? proposal?.publications?.length ?? 0;
        if (drafted === 0 && w.prFacts.binding) {
          return {
            verb: "PR dalı güncel · Takip notu gönder",
            detail: `PR #${w.prFacts.binding.number} HEAD hizalı · İsteğe bağlı yorum / @clawsweeper`,
            rationale: "Yerel çalışma dizini ile PR dalı hizalı; ek push gerekmiyor. Onaylı yorum gönderebilir veya alttan serbest mesaj yazabilirsiniz.",
          };
        }
        const count = drafted || 1;
        return {
          verb: "Taslakları onayla & yayınla",
          detail: `${count} doğrulanmış GitHub işlemi · #${w.prFacts.binding?.number ?? w.identity.number}`,
          rationale: "Ajan doğrudan GitHub'a yazmaz; gizli-veri taramasından geçen taslakları operatör kimliğiyle gönder.",
        };
      },
    }),
    new WorkAction({
      actionId: "archive_and_clean",
      domainId: "pull_request",
      requiredOwner: "any",
      placement: "primary",
      responseMode: "lifecycle_closure",
      mutatesGitHub: false,
      canExecute: (w) =>
        w.archived || w.prFacts.state === "merged" || w.prFacts.state === "closed",
      describePrimary: (w) => {
        const pausedCount = w.ownership.pausedOwners.length;
        const suffix = pausedCount > 0 ? `Aktif + ${pausedCount} askıda oturum` : "Aktif oturum ve worktree";
        return {
          verb: "Arşivle ve diski temizle",
          detail: `${suffix} · Ortak kapanış akıbeti`,
          rationale: "PR yaşam döngüsü tamamlandı; aktif oturum, askıdaki oturumlar ve çalışma kopyaları birlikte kapatılır.",
        };
      },
    }),

    // --- DOMAIN 6: EXTERNAL REVIEW (Third-party PRs where viewer only reviewed/commented) ---
    new WorkAction({
      actionId: "inspect_reviewed_pr_updates",
      domainId: "external_review",
      requiredOwner: "any",
      placement: "primary",
      responseMode: "guided_decision",
      mutatesGitHub: false,
      canExecute: (w) => !w.archived && w.identity.caseRole === "reviewed_pr",
      describePrimary: (w) => {
        const authorTag = w.identity.prAuthor ? `@${w.identity.prAuthor}` : "üçüncü taraf yazar";
        return {
          verb: "İnceleme kararını uygula",
          detail: `PR #${w.prFacts.binding?.number ?? w.identity.number} (${authorTag}) · Salt-okunur inceleyici akışı`,
          rationale: `Bu PR size ait değil (${authorTag}); dala push yapılmaz. Yeni commit'leri doğrulayabilir, inceleme notu hazırlayabilir veya takipten çıkarabilirsiniz.`,
        };
      },
    }),
    new WorkAction({
      actionId: "draft_reviewer_verdict",
      domainId: "external_review",
      requiredOwner: "any",
      placement: "primary",
      responseMode: "draft_approval",
      mutatesGitHub: true,
      canExecute: (w) => !w.archived && w.identity.caseRole === "reviewed_pr",
      describePrimary: (w) => ({
        verb: "İnceleme yorumu / LGTM hazırla",
        detail: `PR #${w.prFacts.binding?.number ?? w.identity.number} (@${w.identity.prAuthor ?? "yazar"}) → Onaylı yorum`,
        rationale: "İncelediğiniz üçüncü taraf PR için yalnızca operatör onaylı inceleme yanıtı/LGTM taslağı yayınlanır.",
      }),
    }),
    new WorkAction({
      actionId: "dismiss_reviewed_pr",
      domainId: "external_review",
      requiredOwner: "any",
      placement: "secondary",
      responseMode: "lifecycle_closure",
      mutatesGitHub: false,
      canExecute: (w) => !w.archived && w.identity.caseRole === "reviewed_pr",
    }),
  ];

  return new Map(list.map((a) => [a.actionId, a]));
}

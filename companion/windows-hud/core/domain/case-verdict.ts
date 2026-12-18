import type {
  CaseVerdictView,
  ResponseStagePayload,
} from "../../contracts/types.ts";
import type { WorkCase } from "./work-case.ts";

/**
 * Deterministic 1-Second Case Diagnosis ("Atlas" Verdict Hierarchy).
 * Evaluates a WorkCase in strict priority order so the rail stamp and stage hero banner
 * surface the single most important distinguishing fact of the case at a glance.
 */
export function computeCaseVerdict(
  work: WorkCase,
  responseStage: ResponseStagePayload,
  urgency: "your_turn" | "waiting" | "archived",
): CaseVerdictView {
  const pr = work.prFacts;
  const git = work.gitFacts;
  const owner = work.ownership.activeOwner;

  // 0. Terminal merged / closed states
  if (pr.state === "merged") {
    return {
      stamp: "TEMİZ",
      tone: "ok",
      sentence: "PR birleştirildi — çalışma dizini ve bağlı oturumlar ortak akıbetle temizlenebilir.",
    };
  }
  if (pr.state === "closed") {
    const isPr = Boolean(pr.binding) || work.identity.originKind === "pull_request";
    return {
      stamp: "KAPANDI",
      tone: "run",
      sentence: isPr
        ? "PR kapatıldı — kayıtlar salt-okunur arşive taşınabilir."
        : "Issue GitHub üzerinde kapatıldı — vaka arşive taşındı.",
    };
  }

  // 0.5. Third-party PR where viewer is a reviewer (never conflate author's dirty/failing branch with viewer's own broken PRs)
  const pubs = responseStage.publications ?? [];
  if (work.identity.caseRole === "reviewed_pr") {
    if (responseStage.mode === "draft_approval" && pubs.length > 0) {
      return {
        stamp: "ONAY BEKLİYOR",
        tone: "warn",
        sentence: `${pubs.length} inceleme yorumu taslağı GitHub gönderimi için onayını bekliyor.`,
      };
    }
    const authorTag = work.identity.prAuthor ? `@${work.identity.prAuthor}` : "3. taraf yazar";
    const branchStatus =
      pr.mergeState === "DIRTY"
        ? " (yazar dalında çakışma var)"
        : pr.ciState === "failing"
          ? " (yazar dalında CI hatası var)"
          : "";
    return {
      stamp: "İNCELEME",
      tone: "rev",
      sentence: pr.pendingReviewFeedback
        ? pr.pendingReviewFeedback
        : `${authorTag} PR'ı inceleme takibinde${branchStatus} — dal mutasyonu kilitli, yalnızca yorum/LGTM.`,
    };
  }

  // 1. Merge conflict (DIRTY) on viewer-owned / co-authored PR
  if (pr.mergeState === "DIRTY") {
    return {
      stamp: "ÇAKIŞMA",
      tone: "err",
      sentence: "Birleşme çakışması (DIRTY) — ana dal güncellenip çakışma çözülmeli.",
    };
  }

  // 2. Scope drift or failing local/CI checks (excluding fork action_required)
  if (git.scopeDriftDetected) {
    return {
      stamp: "KAPSAM HATASI",
      tone: "err",
      sentence: `Dalda ${git.unrelatedUpstreamCommits} yabancı commit tespit edildi — yayın öncesi kapsam daraltılmalı.`,
    };
  }

  const failedLocalChecks = git.checks.filter((c) => c.exitCode !== null && c.exitCode !== 0);
  if (pr.gateOnly && pr.ciState !== "action_required" && !failedLocalChecks.length &&
      !pr.pendingReviewFeedback && !pr.needsExternalProof && !pubs.length) {
    return { stamp: "CI KAPISI", tone: "warn",
      sentence: "ci-gate başarısız. Tekil bir test hatası bildirilmedi. GitHub kontrollerini incele." };
  }
  const failedCiNames = pr.ciState !== "action_required" ? pr.failingCheckNames : [];
  const totalFailures = failedLocalChecks.length + failedCiNames.length;
  if (totalFailures > 0 || pr.ciState === "failing") {
    const countLabel = totalFailures > 1 ? `${totalFailures} CI HATA` : "CI HATA";
    const firstNames = [
      ...failedLocalChecks.map((c) => c.command),
      ...failedCiNames,
    ].slice(0, 2);
    const passedLocal = git.checks.filter((c) => c.exitCode === 0);
    const greenSuffix =
      passedLocal.length > 0 ? `; yerel ${passedLocal[0]!.command} yeşil.` : ".";
    return {
      stamp: countLabel,
      tone: "err",
      sentence:
        firstNames.length > 0
          ? `Başarısız kontrol: ${firstNames.join(" ve ")}${greenSuffix}`
          : "CI kontrollerinde hata var — düzeltme gerekiyor.",
    };
  }

  // 2.5. Explicit worker launch / turn failure
  if (work.bridgeFacts.phase === "failed" && work.bridgeFacts.errorMessage) {
    return {
      stamp: "BAŞLATMA HATASI",
      tone: "err",
      sentence: work.bridgeFacts.errorMessage,
    };
  }

  // 3. Lossless session / worktree recovery
  if (responseStage.mode === "session_recovery" || git.worktreePathMismatch) {
    const shaNote = git.candidateSha ? ` (${git.candidateSha.slice(0, 8)})` : "";
    return {
      stamp: "KURTARMA",
      tone: "warn",
      sentence: `Ajan çıktısı korundu${shaNote}, git/oturum bağı takıldı — 0 tekrar mesajla onarılabilir.`,
    };
  }

  // 4. Draft publications ready for operator approval
  if (responseStage.mode === "draft_approval" && pubs.length > 0) {
    return {
      stamp: "ONAY BEKLİYOR",
      tone: "warn",
      sentence: `${pubs.length} GitHub yayın taslağı senin onayını bekliyor.`,
    };
  }

  // 6. Agent asking operator for a guided decision (e.g., duplicate PR #216568)
  if (responseStage.mode === "guided_decision" && responseStage.options?.length) {
    const optCount = responseStage.options?.length ?? 0;
    const dup = work.bridgeFacts.duplicateThirdPartyPrNumber;
    return {
      stamp: "KARAR SORUYOR",
      tone: "sig",
      sentence: dup
        ? `Aynı kök nedeni çözen 3. taraf PR #${dup} açık; ajan yol seçmeni bekliyor.`
        : `Ajan ${optCount || "birden fazla"} seçenek sundu; karar sırası sende.`,
    };
  }

  // 7. Fork CI workflows awaiting maintainer approval (not a code failure)
  if (pr.ciState === "action_required") {
    return {
      stamp: "CI ONAYI",
      tone: "warn",
      sentence: `Test hatası değil: ${pr.actionRequiredWorkflowCount || 1} fork iş akışı maintainer onayı bekliyor.`,
    };
  }

  // 8. Active worker or running CI
  if (
    work.bridgeFacts.phase === "running" ||
    work.bridgeFacts.phase === "starting" ||
    (urgency === "waiting" && !pr.binding)
  ) {
    if (work.bridgeFacts.phase === "starting") {
      return {
        stamp: "BAŞLATILIYOR",
        tone: "sig",
        sentence:
          work.bridgeFacts.directiveReason ||
          `${owner.shortLabel} oturumu ve izole Git worktree hazırlanıyor…`,
      };
    }
    if (work.bridgeFacts.phase === "running") {
      const hoffTag = owner.handoffId ? ` (${owner.handoffId.slice(0, 13)})` : "";
      return {
        stamp: "ÇALIŞIYOR",
        tone: "sig",
        sentence: `${owner.shortLabel} tur #${owner.turnNumber ?? 1} üzerinde çalışıyor${hoffTag}.`,
      };
    }
    return {
      stamp: "BEKLEMEDE",
      tone: "run",
      sentence: "Dış süreç veya CI kontrolü tamamlanmayı bekliyor.",
    };
  }

  if (pr.ciState === "pending") {
    return {
      stamp: "CI KOŞUYOR",
      tone: "run",
      sentence: "GitHub CI iş akışları çalışmaya devam ediyor.",
    };
  }

  // 9. Clean / Ready / Unassigned states
  if (pr.pendingReviewFeedback) {
    return {
      stamp: "YORUM VAR",
      tone: "sig",
      sentence: pr.pendingReviewFeedback,
    };
  }

  if (pr.mergeState === "CLEAN" && pr.ciState === "passing" && !pr.needsExternalProof && pr.reviewDecision !== "REVIEW_REQUIRED") {
    return {
      stamp: "TEMİZ",
      tone: "ok",
      sentence: pr.isDraft
        ? "Kontroller yeşil ve dal temiz (Taslak PR)."
        : "Kontroller yeşil ve dal temiz (CLEAN) — birleşmeye hazır.",
    };
  }

  if (pr.needsExternalProof) {
    return { stamp: "KANIT GEREKLİ", tone: "warn", sentence: "PR için ek kanıt isteniyor." };
  }
  if (pr.binding && pr.ciState === "unknown" && pr.mergeState !== "BEHIND") {
    return { stamp: "CI BELİRSİZ", tone: "run", sentence: "Bu commit için doğrulanmış CI sonucu yok." };
  }
  if (pr.ciState === "passing" && pr.reviewDecision === "REVIEW_REQUIRED") {
    return {
      stamp: "İNCELEME BEKLİYOR",
      tone: "warn",
      sentence: "CI geçti. GitHub inceleme onayı bekliyor.",
    };
  }

  if (pr.mergeState === "BLOCKED") {
    return { stamp: "BİRLEŞME ENGELLİ", tone: "warn", sentence: "GitHub birleşmeyi engelliyor. PR koşullarını kontrol et." };
  }
  if (pr.mergeState === "BEHIND") {
    return {
      stamp: "GERİDE",
      tone: "warn",
      sentence: "PR dalı ana dalın gerisinde (BEHIND).",
    };
  }

  if (work.ownership.isUnassigned()) {
    return {
      stamp: "HAZIR",
      tone: "sig",
      sentence: pr.binding
        ? "Açık PR — yerel bir asistana bağlayarak üzerinde çalışmaya devam edebilirsin."
        : "Henüz yerel asistan atanmadı — sahiplenip başlatılmaya hazır.",
    };
  }

  if (git.candidateSha && !pr.binding) {
    return {
      stamp: "ADAY HAZIR",
      tone: "sig",
      sentence: `Yerel aday commit (${git.candidateSha.slice(0, 8)}) hazır — doğrulama ve PR açılışı bekliyor.`,
    };
  }

  return {
    stamp: "SIRA SENDE",
    tone: "sig",
    sentence: `${owner.shortLabel} oturumu sonraki yönlendirmeni bekliyor.`,
  };
}

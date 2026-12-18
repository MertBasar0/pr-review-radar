import type { ActionId, DomainId } from "../../contracts/types.ts";
import type { WorkAction } from "../actions/work-actions.ts";
import type { WorkCase } from "./work-case.ts";

export abstract class WorkDomain {
  abstract readonly domainId: DomainId;
  abstract readonly label: string;
  abstract readonly precedence: number;

  abstract isApplicable(work: WorkCase): boolean;
  abstract candidateActionIds(): readonly ActionId[];
  abstract mandatoryGuardActionId(work: WorkCase): ActionId | null;

  getLegalPrimaryActions(
    work: WorkCase,
    catalog: ReadonlyMap<ActionId, WorkAction>,
  ): WorkAction[] {
    const out: WorkAction[] = [];
    for (const id of this.candidateActionIds()) {
      const action = catalog.get(id);
      if (action && action.placement === "primary" && action.isLegalFor(work)) {
        out.push(action);
      }
    }
    return out;
  }
}

export class RecoveryDomain extends WorkDomain {
  readonly domainId: DomainId = "recovery";
  readonly label = "Kayıpsız Oturum Kurtarma";
  readonly precedence = 100;

  isApplicable(work: WorkCase): boolean {
    if (work.archived) return false;
    return (
      work.bridgeFacts.phase === "verification_pending" ||
      work.gitFacts.worktreePathMismatch ||
      work.bridgeFacts.phase === "uncertain" ||
      work.bridgeFacts.errorCode === "DELIVERY_UNCERTAIN" ||
      work.bridgeFacts.phase === "held_permission" ||
      (work.bridgeFacts.remainingTurnBudget !== null && work.bridgeFacts.remainingTurnBudget <= 0)
    );
  }

  candidateActionIds(): readonly ActionId[] {
    return [
      "repair_worktree_and_verify",
      "attach_and_reconcile_turn",
      "retry_held_desktop_turn",
      "renew_session_budget",
    ];
  }

  mandatoryGuardActionId(work: WorkCase): ActionId | null {
    if (work.archived) return null;
    if (
      work.ownership.isOwnedByLocal() &&
      (work.bridgeFacts.phase === "verification_pending" || work.gitFacts.worktreePathMismatch)
    ) {
      return "repair_worktree_and_verify";
    }
    if (
      !work.ownership.isUnassigned() &&
      (work.bridgeFacts.phase === "uncertain" || work.bridgeFacts.errorCode === "DELIVERY_UNCERTAIN")
    ) {
      return "attach_and_reconcile_turn";
    }
    if (work.ownership.isOwnedByLocal() && work.bridgeFacts.phase === "held_permission") {
      return "retry_held_desktop_turn";
    }
    if (
      work.ownership.isOwnedByLocal() &&
      work.bridgeFacts.remainingTurnBudget !== null &&
      work.bridgeFacts.remainingTurnBudget <= 0
    ) {
      return "renew_session_budget";
    }
    return null;
  }
}

export class VerificationDomain extends WorkDomain {
  readonly domainId: DomainId = "verification";
  readonly label = "Doğrulama & Kapsam Kapısı";
  readonly precedence = 80;

  isApplicable(work: WorkCase): boolean {
    if (work.archived || work.ownership.isUnassigned()) return false;
    const hasUnpushedUncheckedCandidate =
      Boolean(work.gitFacts.candidateSha) &&
      work.gitFacts.candidateSha !== work.prFacts.headSha &&
      work.gitFacts.checks.length === 0;
    return (
      work.gitFacts.scopeDriftDetected ||
      work.gitFacts.checks.some((c) => c.exitCode !== null && c.exitCode !== 0) ||
      hasUnpushedUncheckedCandidate ||
      work.prFacts.needsExternalProof
    );
  }

  candidateActionIds(): readonly ActionId[] {
    return [
      "narrow_candidate_scope",
      "request_check_fix_from_owner",
      "run_independent_verification",
      "collect_external_proof",
    ];
  }

  mandatoryGuardActionId(work: WorkCase): ActionId | null {
    if (work.archived || work.ownership.isUnassigned()) return null;
    if (work.gitFacts.scopeDriftDetected) {
      return "narrow_candidate_scope";
    }
    if (work.gitFacts.checks.some((c) => c.exitCode !== null && c.exitCode !== 0)) {
      return "request_check_fix_from_owner";
    }
    return null;
  }
}

export class ExternalReviewDomain extends WorkDomain {
  readonly domainId: DomainId = "external_review";
  readonly label = "İncelediğim PR (Salt-Okunur Takip)";
  readonly precedence = 75;

  isApplicable(work: WorkCase): boolean {
    return !work.archived && work.identity.caseRole === "reviewed_pr";
  }

  candidateActionIds(): readonly ActionId[] {
    return ["inspect_reviewed_pr_updates", "draft_reviewer_verdict", "approve_publications"];
  }

  mandatoryGuardActionId(work: WorkCase): ActionId | null {
    if (work.archived || work.identity.caseRole !== "reviewed_pr") return null;
    const proposed = work.latestAgentTurn()?.nextActionProposal?.actionId;
    if (proposed === "approve_publications" || proposed === "draft_reviewer_verdict") {
      return proposed;
    }
    return "inspect_reviewed_pr_updates";
  }
}

export class IntakeDomain extends WorkDomain {
  readonly domainId: DomainId = "intake";
  readonly label = "Keşif & Aday Kararı";
  readonly precedence = 70;

  isApplicable(work: WorkCase): boolean {
    if (work.archived) return false;
    return (
      work.ownership.isUnassigned() ||
      (!work.gitFacts.candidateSha &&
        !work.prFacts.binding &&
        work.bridgeFacts.duplicateThirdPartyPrNumber !== null)
    );
  }

  candidateActionIds(): readonly ActionId[] {
    return ["claim_and_start_local", "stand_down_duplicate"];
  }

  mandatoryGuardActionId(work: WorkCase): ActionId | null {
    if (work.archived) return null;
    if (
      !work.gitFacts.candidateSha &&
      !work.prFacts.binding &&
      work.bridgeFacts.duplicateThirdPartyPrNumber !== null
    ) {
      return "stand_down_duplicate";
    }
    if (work.ownership.isUnassigned()) {
      if (work.prFacts.binding && work.prFacts.ciState === "action_required" &&
          work.prFacts.state === "open" && work.prFacts.mergeState !== "DIRTY" &&
          !work.prFacts.pendingReviewFeedback && work.identity.caseRole !== "reviewed_pr") {
        return "prepare_ci_approval_request";
      }
      return "claim_and_start_local";
    }
    return null;
  }
}

export class PullRequestDomain extends WorkDomain {
  readonly domainId: DomainId = "pull_request";
  readonly label = "PR Yaşam Döngüsü & Yayın";
  readonly precedence = 60;

  isApplicable(work: WorkCase): boolean {
    return (
      work.archived ||
      work.prFacts.binding !== null ||
      Boolean(work.gitFacts.candidateSha)
    );
  }

  candidateActionIds(): readonly ActionId[] {
    return [
      "archive_and_clean",
      "resolve_conflict_with_owner",
      "request_check_fix_from_owner",
      "push_pr_update",
      "publish_new_pr",
      "approve_publications",
      "address_review_feedback",
      "prepare_ci_approval_request",
    ];
  }

  mandatoryGuardActionId(work: WorkCase): ActionId | null {
    if (work.archived || work.prFacts.state === "merged" || work.prFacts.state === "closed") {
      return "archive_and_clean";
    }
    if (!work.ownership.isUnassigned() && work.prFacts.mergeState === "DIRTY") {
      return "resolve_conflict_with_owner";
    }
    return null;
  }
}

export class CollaborationDomain extends WorkDomain {
  readonly domainId: DomainId = "collaboration";
  readonly label = "Aktif Diyalog & Yönlendirme";
  readonly precedence = 40;

  isApplicable(work: WorkCase): boolean {
    return !work.archived && !work.ownership.isUnassigned();
  }

  candidateActionIds(): readonly ActionId[] {
    return ["resolve_guided_decision", "approve_publications", "prepare_ci_approval_request"];
  }

  mandatoryGuardActionId(): ActionId | null {
    return null;
  }
}

export function createOrderedDomains(): readonly WorkDomain[] {
  return [
    new RecoveryDomain(),
    new VerificationDomain(),
    new ExternalReviewDomain(),
    new IntakeDomain(),
    new PullRequestDomain(),
    new CollaborationDomain(),
  ].sort((a, b) => b.precedence - a.precedence);
}

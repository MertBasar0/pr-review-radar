import type {
  AgentOwner,
  AssistantTurnEnvelope,
  BridgeSessionFacts,
  CaseRole,
  ContextAttachment,
  GitWorkspaceFacts,
  PullRequestFacts,
  SharedFateReceiptEntry,
  WorkIdentity,
} from "../../contracts/types.ts";
import { canonicalCaseKey } from "../../contracts/types.ts";
import { OwnershipState, type OwnershipSnapshot } from "./ownership-state.ts";

export interface WorkCaseSnapshot {
  identity: WorkIdentity;
  ownership: OwnershipSnapshot;
  gitFacts: GitWorkspaceFacts;
  bridgeFacts: BridgeSessionFacts;
  prFacts: PullRequestFacts;
  turns: AssistantTurnEnvelope[];
  contextAttachments: ContextAttachment[];
  archived: boolean;
  cleanedAt: string | null;
  updatedAt: string;
}

export function defaultGitFacts(): GitWorkspaceFacts {
  return {
    worktreePath: null,
    candidateSha: null,
    baseSha: null,
    branch: null,
    fork: null,
    verificationState: "unverified",
    verificationError: null,
    worktreePathMismatch: false,
    scopeDriftDetected: false,
    unrelatedUpstreamCommits: 0,
    approvedFileCount: null,
    currentFileCount: null,
    productionLocDelta: null,
    testLocDelta: null,
    checks: [],
    estimatedBytes: 0,
  };
}

export function defaultBridgeFacts(): BridgeSessionFacts {
  return {
    phase: "idle",
    dispatchState: null,
    directiveAction: null,
    directiveReason: null,
    errorCode: null,
    errorMessage: null,
    remainingTurnBudget: null,
    maxTurns: null,
    duplicateThirdPartyPrNumber: null,
  };
}

export function defaultPrFacts(): PullRequestFacts {
  return {
    binding: null,
    state: null,
    isDraft: false,
    headSha: null,
    baseSha: null,
    mergeState: null,
    ciState: "unknown",
    actionRequiredWorkflowCount: 0,
    failingCheckNames: [],
    clawSweeperRating: null,
    needsExternalProof: false,
    pendingReviewFeedback: null,
    changedFiles: null,
  };
}

/**
 * Single Aggregate Root per `(repo, number)` uniting local sessions, Robo work, side consultations,
 * Git/verification facts, and Pull Request lifecycle state.
 */
export class WorkCase {
  identity: WorkIdentity;
  ownership: OwnershipState;
  gitFacts: GitWorkspaceFacts;
  bridgeFacts: BridgeSessionFacts;
  prFacts: PullRequestFacts;
  turns: AssistantTurnEnvelope[];
  contextAttachments: ContextAttachment[];
  archived: boolean;
  cleanedAt: string | null;
  updatedAt: string;

  constructor(init: {
    repo: string;
    number: number;
    originKind?: "issue" | "pull_request";
    caseRole?: CaseRole;
    prAuthor?: string | null;
    title: string;
    url?: string;
    ownership?: OwnershipState | Partial<OwnershipSnapshot>;
    gitFacts?: Partial<GitWorkspaceFacts>;
    bridgeFacts?: Partial<BridgeSessionFacts>;
    prFacts?: Partial<PullRequestFacts>;
    turns?: AssistantTurnEnvelope[];
    contextAttachments?: ContextAttachment[];
    archived?: boolean;
    cleanedAt?: string | null;
    updatedAt?: string;
  }) {
    const caseKey = canonicalCaseKey(init.repo, init.number);
    const originKind = init.originKind ?? "issue";
    const defaultRole: CaseRole =
      init.caseRole ?? (originKind === "pull_request" ? "authored_pr" : "issue_work");
    this.identity = {
      caseKey,
      repo: init.repo.trim().toLowerCase(),
      number: init.number,
      originKind,
      caseRole: defaultRole,
      prAuthor: init.prAuthor ?? init.prFacts?.binding?.author ?? null,
      title: init.title,
      ...(init.url ? { url: init.url } : {}),
    };
    this.ownership =
      init.ownership instanceof OwnershipState
        ? init.ownership
        : new OwnershipState(init.ownership);
    this.gitFacts = { ...defaultGitFacts(), ...init.gitFacts };
    this.bridgeFacts = { ...defaultBridgeFacts(), ...init.bridgeFacts };
    this.prFacts = { ...defaultPrFacts(), ...init.prFacts };
    this.turns = [...(init.turns ?? [])];
    this.contextAttachments = [...(init.contextAttachments ?? [])];
    this.archived = Boolean(init.archived);
    this.cleanedAt = init.cleanedAt ?? null;
    this.updatedAt = init.updatedAt ?? new Date().toISOString();
  }

  latestAgentTurn(): AssistantTurnEnvelope | undefined {
    for (let i = this.turns.length - 1; i >= 0; i -= 1) {
      if (this.turns[i]!.speaker === "agent") return this.turns[i];
    }
    return undefined;
  }

  appendTurn(turn: AssistantTurnEnvelope): void {
    this.turns.push(turn);
    this.updatedAt = turn.createdAt;
  }

  attachConsultationNote(consultId: string, turnNumber: number, now = new Date().toISOString()): ContextAttachment {
    const chip = this.ownership.injectConsultNoteToActiveOwner(consultId, turnNumber, now);
    const existingIdx = this.contextAttachments.findIndex((c) => c.attachmentId === chip.attachmentId);
    if (existingIdx >= 0) {
      this.contextAttachments[existingIdx] = chip;
    } else {
      this.contextAttachments.push(chip);
    }
    this.updatedAt = now;
    return chip;
  }

  detachConsultationNote(consultId: string, turnNumber: number, now = new Date().toISOString()): boolean {
    const attachmentId = `ctx_${consultId}_t${turnNumber}`;
    const before = this.contextAttachments.length;
    this.contextAttachments = this.contextAttachments.filter((c) => c.attachmentId !== attachmentId);
    const thread = this.ownership.consultations.get(consultId);
    const turn = thread?.turns.find((t) => t.turnNumber === turnNumber);
    if (turn) {
      turn.injectedToActiveOwner = false;
    }
    if (this.contextAttachments.length !== before) {
      this.updatedAt = now;
      return true;
    }
    return false;
  }

  consumeContextAttachments(): ContextAttachment[] {
    const attached = [...this.contextAttachments];
    this.contextAttachments = [];
    return attached;
  }

  transferOwnership(
    nextOwner: AgentOwner,
    reason: string,
    now = new Date().toISOString(),
  ): void {
    const outgoing = this.ownership.activeOwner;
    this.ownership.transferOwnership(nextOwner, {
      reason,
      lastHeadSha: this.gitFacts.candidateSha ?? this.prFacts.headSha,
      estimatedBytes: outgoing.kind === "local" ? this.gitFacts.estimatedBytes : 0,
      now,
    });
    if (nextOwner.worktreePath) {
      this.gitFacts.worktreePath = nextOwner.worktreePath;
    }
    this.turns.push({
      turnId: `sys_transfer_${Date.now()}`,
      handoffId: nextOwner.handoffId ?? "handoff_transfer",
      turnNumber: nextOwner.turnNumber ?? 1,
      speaker: "system",
      ownerKind: nextOwner.kind,
      ownerLabel: "Sahiplik Yönetimi",
      markdownReply:
        outgoing.kind === "unassigned"
          ? `İş **${nextOwner.label}** sahipliğinde başlatıldı.`
          : `Açık sahiplik devri tamamlandı: yeni aktif sahip **${nextOwner.label}**. Önceki oturum (**${outgoing.label}**) silinmedi; \`⏸ Askıda (Paused)\` durumuna alındı ve iş sonundaki arşiv/temizlik adımında ortak akıbeti paylaşacak.`,
      createdAt: now,
    });
    this.updatedAt = now;
  }

  resumePausedOwner(pausedId: string, now = new Date().toISOString()): AgentOwner {
    const outgoing = this.ownership.activeOwner;
    const resumed = this.ownership.resumePausedOwner(pausedId, {
      reason: `${outgoing.shortLabel} oturumundan önceki askıdaki oturuma geri dönüldü.`,
      currentLastHeadSha: this.gitFacts.candidateSha ?? this.prFacts.headSha,
      currentEstimatedBytes: outgoing.kind === "local" ? this.gitFacts.estimatedBytes : 0,
      now,
    });
    if (resumed.worktreePath) {
      this.gitFacts.worktreePath = resumed.worktreePath;
    }
    this.turns.push({
      turnId: `sys_resume_${Date.now()}`,
      handoffId: resumed.handoffId ?? "handoff_resume",
      turnNumber: resumed.turnNumber ?? 1,
      speaker: "system",
      ownerKind: resumed.kind,
      ownerLabel: "Sahiplik Yönetimi",
      markdownReply: `Askıdaki **${resumed.label}** oturumu yeniden aktif sahip yapıldı; önceki **${outgoing.label}** oturumu \`⏸ Askıda (Paused)\` listesine alındı.`,
      createdAt: now,
    });
    this.updatedAt = now;
    return resumed;
  }

  /**
   * Executes shared-fate closure across active owner, all paused prior owners, and consultations.
   */
  archiveAndClean(opts: { cleanDisk: boolean; now?: string }): SharedFateReceiptEntry[] {
    const now = opts.now ?? new Date().toISOString();
    const targets = this.ownership.collectAllLifecycleTargets(
      this.gitFacts.worktreePath,
      this.gitFacts.estimatedBytes,
    );
    const actionTaken = opts.cleanDisk ? "archived_and_cleaned" : "archived";
    const receipts: SharedFateReceiptEntry[] = targets.map((t) => ({
      role: t.role,
      label: t.label,
      path: t.path,
      estimatedBytes: t.estimatedBytes,
      actionTaken,
    }));
    this.archived = true;
    if (opts.cleanDisk) {
      this.cleanedAt = now;
      this.gitFacts.estimatedBytes = 0;
      for (const p of this.ownership.pausedOwners) {
        p.estimatedBytes = 0;
      }
    }
    this.updatedAt = now;
    return receipts;
  }

  toSnapshot(): WorkCaseSnapshot {
    return {
      identity: { ...this.identity },
      ownership: this.ownership.toSnapshot(),
      gitFacts: {
        ...this.gitFacts,
        checks: this.gitFacts.checks.map((c) => ({ ...c })),
      },
      bridgeFacts: { ...this.bridgeFacts },
      prFacts: {
        ...this.prFacts,
        ...(this.prFacts.binding ? { binding: { ...this.prFacts.binding } } : {}),
        failingCheckNames: [...this.prFacts.failingCheckNames],
      },
      turns: this.turns.map((t) => ({ ...t })),
      contextAttachments: this.contextAttachments.map((a) => ({ ...a })),
      archived: this.archived,
      cleanedAt: this.cleanedAt,
      updatedAt: this.updatedAt,
    };
  }

  static fromSnapshot(snap: WorkCaseSnapshot): WorkCase {
    return new WorkCase({
      repo: snap.identity.repo,
      number: snap.identity.number,
      originKind: snap.identity.originKind,
      caseRole: snap.identity.caseRole,
      prAuthor: snap.identity.prAuthor,
      title: snap.identity.title,
      url: snap.identity.url,
      ownership: snap.ownership,
      gitFacts: snap.gitFacts,
      bridgeFacts: snap.bridgeFacts,
      prFacts: snap.prFacts,
      turns: snap.turns,
      contextAttachments: snap.contextAttachments,
      archived: snap.archived,
      cleanedAt: snap.cleanedAt,
      updatedAt: snap.updatedAt,
    });
  }
}

import type {
  AgentOwner,
  CleanupTarget,
  ConsultationThread,
  ConsultationTurn,
  ContextAttachment,
  OwnerConstraint,
  PausedOwnerRecord,
} from "../../contracts/types.ts";

const nextUuid = (): string => globalThis.crypto.randomUUID();

export function createUnassignedOwner(): AgentOwner {
  return {
    kind: "unassigned",
    label: "Henüz Sahip Atanmadı",
    shortLabel: "Sahipsiz",
    handoffId: null,
    requestId: null,
    turnId: null,
    turnNumber: null,
    maxTurns: null,
    worktreePath: null,
    remoteSessionKey: null,
    remoteSessionUrl: null,
  };
}

export interface OwnershipSnapshot {
  activeOwner: AgentOwner;
  pausedOwners: PausedOwnerRecord[];
  consultations: ConsultationThread[];
}

/**
 * Encapsulates exclusive active ownership (`activeOwner`), non-destructively paused prior owner
 * sessions (`pausedOwners`), and isolated side consultations (`consultations`).
 *
 * Hard Invariants:
 * 1. While `activeOwner.kind === "local"`, no `requiredOwner === "robo"` action can ever pass
 *    `assertPrimaryAllowed`.
 * 2. Side consultations never mutate `activeOwner` or `pausedOwners`, and only enter the active
 *    owner's context when explicitly injected via `injectConsultNoteToActiveOwner`.
 * 3. Ownership transfer moves the previous assigned owner into `pausedOwners` (`paused`, never
 *    deleted) so it can be resumed or share the final archive/cleanup fate via
 *    `collectAllLifecycleTargets`.
 */
export class OwnershipState {
  activeOwner: AgentOwner;
  pausedOwners: PausedOwnerRecord[];
  consultations: Map<string, ConsultationThread>;

  constructor(initial?: Partial<OwnershipSnapshot>) {
    this.activeOwner = initial?.activeOwner
      ? { ...initial.activeOwner }
      : createUnassignedOwner();
    this.pausedOwners = (initial?.pausedOwners ?? []).map((p) => ({
      ...p,
      owner: { ...p.owner },
    }));
    this.consultations = new Map(
      (initial?.consultations ?? []).map((c) => [
        c.consultId,
        {
          ...c,
          turns: c.turns.map((t) => ({ ...t })),
        },
      ]),
    );
  }

  isUnassigned(): boolean {
    return this.activeOwner.kind === "unassigned";
  }

  isOwnedByLocal(): boolean {
    return this.activeOwner.kind === "local";
  }

  isOwnedByRobo(): boolean {
    return this.activeOwner.kind === "robo";
  }

  /**
   * Enforces the primary-action ownership envelope in the domain core (no UI regex workarounds).
   */
  assertPrimaryAllowed(requiredOwner: OwnerConstraint): boolean {
    switch (requiredOwner) {
      case "any":
        return true;
      case "unassigned":
        return this.activeOwner.kind === "unassigned";
      case "active_owner":
        return this.activeOwner.kind !== "unassigned";
      case "local":
        return this.activeOwner.kind === "local";
      case "robo":
        return this.activeOwner.kind === "robo";
      default:
        return false;
    }
  }

  envelopeBadgeText(): string {
    if (this.activeOwner.kind === "local") {
      return `Birincil aksiyon zarfı: ${this.activeOwner.shortLabel} (Robo sızıntısı kilitli)`;
    }
    if (this.activeOwner.kind === "robo") {
      return "Birincil aksiyon zarfı: Robo oturumu";
    }
    return "Birincil aksiyon zarfı: Sahip seçimi bekleniyor";
  }

  openConsultation(params: {
    consultId?: string;
    peerKind?: "local" | "robo";
    peerLabel?: string;
    targetId?: string;
    handoffId?: string | null;
    chatKey?: string | null;
    now?: string;
  }): ConsultationThread {
    const peerKind: "local" | "robo" =
      params.peerKind ?? (this.activeOwner.kind === "robo" ? "local" : "robo");
    if (this.activeOwner.kind !== "unassigned" && peerKind === this.activeOwner.kind && !params.targetId) {
      throw Object.assign(
        new Error("Yan danışma aktif sahibin kendisi yerine karşı akran ajana açılmalıdır."),
        { code: "INVALID_CONSULT_PEER" },
      );
    }
    const existing = [...this.consultations.values()].find(
      (c) => c.peerKind === peerKind && (!params.consultId || c.consultId === params.consultId),
    );
    if (existing) return existing;

    const consultId = params.consultId ?? `consult_${nextUuid()}`;
    const thread: ConsultationThread = {
      consultId,
      peerKind,
      peerLabel:
        params.peerLabel ??
        (peerKind === "robo" ? "Robo (İzole Yan Danışma)" : "Yerel Ajan (İzole Yan Danışma)"),
      ...(params.targetId ? { targetId: params.targetId } : {}),
      handoffId: params.handoffId ?? null,
      chatKey: params.chatKey ?? null,
      turns: [],
      updatedAt: params.now ?? new Date().toISOString(),
    };
    this.consultations.set(consultId, thread);
    return thread;
  }

  appendConsultationTurn(
    consultId: string,
    turn: Omit<ConsultationTurn, "turnNumber"> & { turnNumber?: number },
    now = new Date().toISOString(),
  ): ConsultationTurn {
    const thread = this.consultations.get(consultId);
    if (!thread) {
      throw Object.assign(new Error(`Consultation thread "${consultId}" not found.`), {
        code: "CONSULT_NOT_FOUND",
      });
    }
    const nextNumber = turn.turnNumber ?? thread.turns.length + 1;
    const saved: ConsultationTurn = {
      turnNumber: nextNumber,
      turnId: turn.turnId ?? null,
      operationId: turn.operationId ?? null,
      question: turn.question,
      answer: turn.answer,
      createdAt: turn.createdAt ?? now,
      injectedToActiveOwner: Boolean(turn.injectedToActiveOwner),
    };
    thread.turns.push(saved);
    thread.updatedAt = now;
    return saved;
  }

  /**
   * Controlled context transfer: extracts one specific consultation answer as an explicit
   * `ContextAttachment` for the active owner without altering `activeOwner`.
   */
  injectConsultNoteToActiveOwner(
    consultId: string,
    turnNumber: number,
    now = new Date().toISOString(),
  ): ContextAttachment {
    if (this.activeOwner.kind === "unassigned") {
      throw Object.assign(
        new Error("Danışma notunu bağlam olarak eklemek için önce aktif bir sahip atanmalıdır."),
        { code: "NO_ACTIVE_OWNER" },
      );
    }
    const thread = this.consultations.get(consultId);
    if (!thread) {
      throw Object.assign(new Error(`Consultation thread "${consultId}" not found.`), {
        code: "CONSULT_NOT_FOUND",
      });
    }
    const turn = thread.turns.find((t) => t.turnNumber === turnNumber);
    if (!turn) {
      throw Object.assign(
        new Error(`Turn #${turnNumber} not found in consultation "${consultId}".`),
        { code: "CONSULT_TURN_NOT_FOUND" },
      );
    }
    turn.injectedToActiveOwner = true;
    const peerName = thread.peerKind === "robo" ? "Robo" : "Yerel Ajan";
    return {
      attachmentId: `ctx_${thread.consultId}_t${turn.turnNumber}`,
      kind: "consult_note",
      sourceLabel: `${peerName} · Danışma Tur #${turn.turnNumber}`,
      consultId: thread.consultId,
      consultTurnNumber: turn.turnNumber,
      content: turn.answer,
      createdAt: now,
    };
  }

  /**
   * Explicit ownership handoff: preserves the outgoing owner in `pausedOwners` (`paused`, never
   * deleted) so it can be resumed or share the final archive/cleanup fate when the work finishes.
   */
  transferOwnership(
    nextOwner: AgentOwner,
    opts: {
      reason: string;
      lastHeadSha?: string | null;
      estimatedBytes?: number;
      now?: string;
    },
  ): PausedOwnerRecord | null {
    if (nextOwner.kind === "unassigned") {
      throw Object.assign(new Error("Cannot transfer ownership to unassigned."), {
        code: "INVALID_TARGET_OWNER",
      });
    }
    const sameIdentity =
      this.activeOwner.kind === nextOwner.kind &&
      (this.activeOwner.handoffId ?? "") === (nextOwner.handoffId ?? "") &&
      (this.activeOwner.targetId ?? "") === (nextOwner.targetId ?? "");
    if (sameIdentity) {
      throw Object.assign(new Error("Target owner is already the active owner."), {
        code: "SAME_ACTIVE_OWNER",
      });
    }

    const now = opts.now ?? new Date().toISOString();
    let pausedRecord: PausedOwnerRecord | null = null;
    if (this.activeOwner.kind !== "unassigned") {
      pausedRecord = {
        pausedId: `paused_${this.activeOwner.kind}_${this.activeOwner.handoffId ?? nextUuid().slice(0, 8)}`,
        owner: { ...this.activeOwner },
        pausedAt: now,
        reason: opts.reason,
        lastHeadSha: opts.lastHeadSha ?? null,
        estimatedBytes: Math.max(0, opts.estimatedBytes ?? 0),
      };
      this.pausedOwners.unshift(pausedRecord);
    }

    // Ensure the newly active owner is not duplicated in pausedOwners.
    this.pausedOwners = this.pausedOwners.filter(
      (p) =>
        p === pausedRecord ||
        !(
          p.owner.kind === nextOwner.kind &&
          ((nextOwner.handoffId && p.owner.handoffId === nextOwner.handoffId) ||
            (nextOwner.targetId && p.owner.targetId === nextOwner.targetId && !p.owner.handoffId))
        ),
    );

    this.activeOwner = { ...nextOwner };
    return pausedRecord;
  }

  resumePausedOwner(
    pausedId: string,
    opts: {
      reason?: string;
      currentLastHeadSha?: string | null;
      currentEstimatedBytes?: number;
      now?: string;
    } = {},
  ): AgentOwner {
    const idx = this.pausedOwners.findIndex((p) => p.pausedId === pausedId);
    if (idx < 0) {
      throw Object.assign(new Error(`Paused owner "${pausedId}" not found.`), {
        code: "PAUSED_OWNER_NOT_FOUND",
      });
    }
    const [targetPaused] = this.pausedOwners.splice(idx, 1);
    const now = opts.now ?? new Date().toISOString();
    if (this.activeOwner.kind !== "unassigned") {
      this.pausedOwners.unshift({
        pausedId: `paused_${this.activeOwner.kind}_${this.activeOwner.handoffId ?? nextUuid().slice(0, 8)}`,
        owner: { ...this.activeOwner },
        pausedAt: now,
        reason: opts.reason ?? "Önceki askıdaki oturuma geri dönüldüğü için askıya alındı.",
        lastHeadSha: opts.currentLastHeadSha ?? null,
        estimatedBytes: Math.max(0, opts.currentEstimatedBytes ?? 0),
      });
    }
    this.activeOwner = { ...targetPaused!.owner };
    return this.activeOwner;
  }

  totalConsultationTurns(): number {
    let count = 0;
    for (const thread of this.consultations.values()) {
      count += thread.turns.length;
    }
    return count;
  }

  /**
   * Collects active owner + all paused owners + all consultation threads so final archive/cleanup
   * applies one shared fate across every session created during the case's lifetime.
   */
  collectAllLifecycleTargets(
    activeWorktreePath: string | null,
    activeEstimatedBytes: number,
  ): CleanupTarget[] {
    const targets: CleanupTarget[] = [];
    if (this.activeOwner.kind !== "unassigned") {
      targets.push({
        role: "active_owner",
        ownerKind: this.activeOwner.kind,
        label: this.activeOwner.label,
        sessionRef: this.activeOwner.handoffId ?? this.activeOwner.remoteSessionKey ?? null,
        path: activeWorktreePath ?? this.activeOwner.worktreePath ?? null,
        estimatedBytes: Math.max(0, activeEstimatedBytes),
      });
    }
    for (const paused of this.pausedOwners) {
      targets.push({
        role: "paused_owner",
        ownerKind: paused.owner.kind,
        label: paused.owner.label,
        sessionRef: paused.owner.handoffId ?? paused.owner.remoteSessionKey ?? paused.pausedId,
        path: paused.owner.worktreePath ?? null,
        estimatedBytes: Math.max(0, paused.estimatedBytes),
      });
    }
    for (const consult of this.consultations.values()) {
      targets.push({
        role: "consultation",
        ownerKind: consult.peerKind,
        label: consult.peerLabel,
        sessionRef: consult.handoffId ?? consult.consultId,
        path: null,
        estimatedBytes: 0,
      });
    }
    return targets;
  }

  toSnapshot(): OwnershipSnapshot {
    return {
      activeOwner: { ...this.activeOwner },
      pausedOwners: this.pausedOwners.map((p) => ({ ...p, owner: { ...p.owner } })),
      consultations: [...this.consultations.values()].map((c) => ({
        ...c,
        turns: c.turns.map((t) => ({ ...t })),
      })),
    };
  }
}

import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ActionReceipt } from "../../contracts/types.ts";
import { WorkCase, type WorkCaseSnapshot } from "../domain/work-case.ts";
import { readLegacyHudState } from "./legacy-state-reader.ts";

/**
 * Canonical SQLite-backed store (`node:sqlite` STRICT tables) for `WorkCase` aggregates and
 * `ActionReceipt` audit records. Write transactions are strictly synchronous commit sections.
 */
export class WorkCaseStore {
  readonly dbPath: string;
  private db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS work_cases (
        case_key TEXT PRIMARY KEY,
        repo TEXT NOT NULL,
        issue_number INTEGER NOT NULL,
        active_owner_kind TEXT NOT NULL,
        archived INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        snapshot_json TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS action_receipts (
        intent_id TEXT PRIMARY KEY,
        case_key TEXT NOT NULL,
        action_id TEXT NOT NULL,
        ok INTEGER NOT NULL,
        updated_at TEXT NOT NULL,
        receipt_json TEXT NOT NULL
      ) STRICT;
    `);
  }

  private runWriteTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const out = fn();
      this.db.exec("COMMIT;");
      return out;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback error if transaction already closed.
      }
      throw err;
    }
  }

  upsertCase(workCase: WorkCase): void {
    const snap = workCase.toSnapshot();
    const json = JSON.stringify(snap);
    const stmt = this.db.prepare(`
      INSERT INTO work_cases (
        case_key, repo, issue_number, active_owner_kind, archived, updated_at, snapshot_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(case_key) DO UPDATE SET
        repo = excluded.repo,
        issue_number = excluded.issue_number,
        active_owner_kind = excluded.active_owner_kind,
        archived = excluded.archived,
        updated_at = excluded.updated_at,
        snapshot_json = excluded.snapshot_json;
    `);
    this.runWriteTx(() => {
      stmt.run(
        snap.identity.caseKey,
        snap.identity.repo,
        snap.identity.number,
        snap.ownership.activeOwner.kind,
        snap.archived ? 1 : 0,
        snap.updatedAt,
        json,
      );
    });
  }

  upsertMany(cases: readonly WorkCase[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO work_cases (
        case_key, repo, issue_number, active_owner_kind, archived, updated_at, snapshot_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(case_key) DO UPDATE SET
        repo = excluded.repo,
        issue_number = excluded.issue_number,
        active_owner_kind = excluded.active_owner_kind,
        archived = excluded.archived,
        updated_at = excluded.updated_at,
        snapshot_json = excluded.snapshot_json;
    `);
    const snapshots = cases.map((c) => c.toSnapshot());
    this.runWriteTx(() => {
      for (const snap of snapshots) {
        stmt.run(
          snap.identity.caseKey,
          snap.identity.repo,
          snap.identity.number,
          snap.ownership.activeOwner.kind,
          snap.archived ? 1 : 0,
          snap.updatedAt,
          JSON.stringify(snap),
        );
      }
    });
  }

  getCase(caseKey: string): WorkCase | null {
    const row = this.db
      .prepare("SELECT snapshot_json FROM work_cases WHERE case_key = ?")
      .get(caseKey.trim().toLowerCase()) as { snapshot_json?: string } | undefined;
    if (!row?.snapshot_json) return null;
    return WorkCase.fromSnapshot(JSON.parse(row.snapshot_json) as WorkCaseSnapshot);
  }

  listCases(opts: { includeArchived?: boolean } = {}): WorkCase[] {
    const sql = opts.includeArchived
      ? "SELECT snapshot_json FROM work_cases ORDER BY updated_at DESC, case_key ASC"
      : "SELECT snapshot_json FROM work_cases WHERE archived = 0 ORDER BY updated_at DESC, case_key ASC";
    const rows = this.db.prepare(sql).all() as Array<{ snapshot_json: string }>;
    return rows.map((r) => WorkCase.fromSnapshot(JSON.parse(r.snapshot_json) as WorkCaseSnapshot));
  }

  recordReceipt(receipt: ActionReceipt): void {
    const stmt = this.db.prepare(`
      INSERT INTO action_receipts (intent_id, case_key, action_id, ok, updated_at, receipt_json)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(intent_id) DO NOTHING;
    `);
    const json = JSON.stringify(receipt);
    this.runWriteTx(() => {
      stmt.run(
        receipt.intentId,
        receipt.caseKey,
        receipt.actionId,
        receipt.ok ? 1 : 0,
        receipt.updatedAt,
        json,
      );
    });
  }

  getReceipt(intentId: string): ActionReceipt | null {
    const row = this.db
      .prepare("SELECT receipt_json FROM action_receipts WHERE intent_id = ?")
      .get(intentId) as { receipt_json?: string } | undefined;
    return row?.receipt_json ? (JSON.parse(row.receipt_json) as ActionReceipt) : null;
  }

  /**
   * Hydrates legacy `state/*` records non-destructively (read-only on legacy JSON files) into SQLite.
   */
  async importFromLegacyHudRoot(hudRoot: string): Promise<WorkCase[]> {
    const imported = await readLegacyHudState(hudRoot);
    this.upsertMany(imported);
    return imported;
  }

  /**
   * Live state synchronization: imports newly discovered PRs and updates live Git/worktree/PR/bridge facts
   * on existing cases while preserving Odak Sahnesi operator turns, paused owners, context chips,
   * and explicit archive decisions stored in SQLite.
   */
  async syncFromLegacyHudRoot(
    hudRoot: string,
    terminalPrUpdates?: ReadonlyMap<string, "merged" | "closed">,
  ): Promise<WorkCase[]> {
    const freshList = await readLegacyHudState(hudRoot);
    const merged: WorkCase[] = [];
    const nowIso = new Date().toISOString();

    for (const fresh of freshList) {
      const existing = this.getCase(fresh.identity.caseKey);
      if (!existing) {
        merged.push(fresh);
        continue;
      }

      // Refresh live Git worktree, bridge worker phase & PR status while preserving active SQLite ownership/archive state
      existing.identity.title = fresh.identity.title || existing.identity.title;
      existing.identity.caseRole = fresh.identity.caseRole;
      existing.identity.prAuthor = fresh.identity.prAuthor ?? existing.identity.prAuthor;

      if (fresh.prFacts.binding !== null || fresh.prFacts.state !== null) {
        existing.prFacts = { ...fresh.prFacts };
      }

      if (fresh.gitFacts.worktreePath) {
        existing.gitFacts.worktreePath = fresh.gitFacts.worktreePath;
        existing.gitFacts.externalWorktree = fresh.gitFacts.externalWorktree;
      }
      if (fresh.gitFacts.branch) {
        existing.gitFacts.branch = fresh.gitFacts.branch;
      }
      if (fresh.gitFacts.candidateSha) {
        existing.gitFacts.candidateSha = fresh.gitFacts.candidateSha;
      }
      if (fresh.gitFacts.verificationState !== "unverified") {
        existing.gitFacts.verificationState = fresh.gitFacts.verificationState;
        existing.gitFacts.verificationError = fresh.gitFacts.verificationError;
      }

      // Reconcile background worker completion/failure from session-issue-*.json into SQLite
      if (
        existing.ownership.activeOwner.kind === "local" &&
        (existing.bridgeFacts.phase === "running" ||
          existing.bridgeFacts.phase === "starting" ||
          fresh.bridgeFacts.phase !== "idle")
      ) {
        existing.bridgeFacts = { ...existing.bridgeFacts, ...fresh.bridgeFacts };
      }

      // Append any newly completed agent/system turns from disk that are not yet in SQLite
      if (fresh.turns.length > 0) {
        const knownTurnIds = new Set(existing.turns.map((t) => t.turnId));
        let addedTurn = false;
        for (const t of fresh.turns) {
          if (!knownTurnIds.has(t.turnId)) {
            existing.turns.push(t);
            knownTurnIds.add(t.turnId);
            addedTurn = true;
          }
        }
        if (addedTurn) {
          existing.updatedAt = nowIso;
        }
      }

      if (existing.ownership.isUnassigned() && !fresh.ownership.isUnassigned()) {
        existing.ownership.activeOwner = { ...fresh.ownership.activeOwner };
      }
      if (fresh.prFacts.state === "merged" || fresh.prFacts.state === "closed") {
        existing.archived = true;
      }

      merged.push(existing);
    }

    if (terminalPrUpdates && terminalPrUpdates.size > 0) {
      const mergedByKey = new Map(merged.map((c) => [c.identity.caseKey, c]));
      for (const active of this.listCases({ includeArchived: false })) {
        const boundPrKey =
          active.prFacts.binding?.number
            ? `${active.identity.repo}#${active.prFacts.binding.number}`.toLowerCase()
            : null;
        const termState =
          terminalPrUpdates.get(active.identity.caseKey) ??
          (boundPrKey ? terminalPrUpdates.get(boundPrKey) : undefined);
        if (!termState) continue;

        const target = mergedByKey.get(active.identity.caseKey) ?? active;
        target.prFacts.state = termState;
        target.archived = true;
        target.updatedAt = nowIso;
        if (!mergedByKey.has(target.identity.caseKey)) {
          merged.push(target);
          mergedByKey.set(target.identity.caseKey, target);
        }
      }
    }

    this.upsertMany(merged);
    return this.listCases({ includeArchived: true });
  }

  close(): void {
    this.db.close();
  }
}

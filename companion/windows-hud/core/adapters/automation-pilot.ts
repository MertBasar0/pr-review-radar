import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  AgentOwner,
  AutomationOpenedPrEntry,
  AutomationOperationEntry,
  AutomationOperationStage,
  AutomationStatusView,
  CandidateIssueView,
} from "../../contracts/types.ts";
import { canonicalCaseKey, scrubPublicationText } from "../../contracts/types.ts";
import { WorkCase } from "../domain/work-case.ts";
import type { WorkCaseStore } from "../store/work-case-store.ts";
import type { ExternalSessionDiscovery } from "./external-session-discovery.ts";
import type { CommandRunner } from "./live-mutation-adapter.ts";
import type { LiveRadarSweepAdapter } from "./live-radar-sweep-adapter.ts";
import type { SurfaceDiscoveryAdapter } from "./surface-discovery-adapter.ts";

const execFileAsync = promisify(execFile);

const SELF_FIX_COOLDOWN_MS = 50 * 60 * 1_000;
const RECENT_CONTRIBUTOR_PR_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;
const MAX_OPERATIONS_LOG = 120;

const STAGE_LABELS: Record<AutomationOperationStage, string> = {
  sweep: "TARAMA",
  claimed: "SAHİPLENİLDİ",
  working: "ÇALIŞIYOR",
  verifying: "DOĞRULAMA",
  pr_opened: "PR AÇILDI",
  skipped: "ATLANDI",
  stopped: "DURDURULDU",
  error: "HATA",
};

function toNativeWinPath(raw: string): string {
  return process.platform === "win32"
    ? raw.replace(/^\/mnt\/([a-z])\//i, (_, d: string) => `${d.toUpperCase()}:/`)
    : raw;
}

function parseGithubSlugFromRemote(url: string): string | null {
  const m =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)\/?(?:\.git)?$/i.exec(
      url.trim(),
    );
  return m?.[1] ?? null;
}

function tryExtractJsonFromError<T>(err: unknown): T | null {
  if (!err || typeof err !== "object") return null;
  const raw = (err as { stdout?: unknown }).stdout;
  if (typeof raw !== "string" || !raw.trim()) return null;
  const first = raw.indexOf("{");
  const last = raw.lastIndexOf("}");
  if (first < 0 || last <= first) return null;
  try {
    return JSON.parse(raw.slice(first, last + 1)) as T;
  } catch {
    return null;
  }
}

export interface AutomationIssueMeta {
  authorLogin: string | null;
  createdAt: string | null;
  state: "OPEN" | "CLOSED";
  hasNoNewFixPr: boolean;
  openForeignPrNumber: number | null;
  authorHasRecentRepoPrs: boolean;
}

export interface AutomationPilotOptions {
  hudRoot: string;
  stateSourceRoot: string;
  store: WorkCaseStore;
  surfaceAdapter: SurfaceDiscoveryAdapter | null;
  radarSweepAdapter: LiveRadarSweepAdapter | null;
  sessionDiscovery: ExternalSessionDiscovery | null;
  runner?: CommandRunner;
  inspectIssueMeta?: (
    repo: string,
    issueNumber: number,
    viewerHandle: string,
  ) => Promise<AutomationIssueMeta>;
  refreshCandidatePool?: (repo: string) => Promise<void>;
}

/**
 * Toggleable End-to-End Autonomous Contributor Pilot ("Otomasyon Pilotu").
 *
 * When explicitly toggled ON by the operator:
 * 1. Scans clean `clawsweeper:queueable-fix` candidates every 60 seconds (skipping recent self-fix
 *    active PR contributors so we don't collide with reporters pushing their own PR right behind).
 * 2. Immediately claims the top clean candidate on GitHub and launches the default OpenClaw
 *    `clawhandoff` worker (`wsl-openclaw:codex` #1 by default) in an isolated Git worktree.
 * 3. Monitors completion, requests a clean commit if edits were left uncommitted, re-verifies zero
 *    third-party PR race, clean git diff, scope cap, and publication scrubber, then opens the PR!
 * 4. Records an operation-by-operation audit trail since automation started (both in the global
 *    Automation Status view and as durable turns on each `WorkCase` card) and emits PR notifications.
 */
export class AutomationPilot {
  readonly hudRoot: string;
  readonly stateSourceRoot: string;
  readonly store: WorkCaseStore;
  readonly surfaceAdapter: SurfaceDiscoveryAdapter | null;
  readonly radarSweepAdapter: LiveRadarSweepAdapter | null;
  readonly sessionDiscovery: ExternalSessionDiscovery | null;

  private readonly run: CommandRunner;
  private readonly customInspectIssueMeta?: AutomationPilotOptions["inspectIssueMeta"];
  private readonly customRefreshCandidatePool?: AutomationPilotOptions["refreshCandidatePool"];

  private enabled = false;
  private targetAgentId = "wsl-openclaw:codex";
  private targetAgentLabel = "OpenClaw · GPT-5.5 Codex · gpt-5.6-sol";
  private intervalSec = 60;
  private timer: ReturnType<typeof setInterval> | null = null;

  private sessionStartedAt: string | null = null;
  private lastTickAt: string | null = null;
  private nextTickAt: string | null = null;
  private tickInProgress = false;
  private activeCaseKey: string | null = null;
  private activeIssueNumber: number | null = null;
  private currentPhaseSummary = "Otomasyon kapalı.";

  private sweepsCount = 0;
  private claimedCount = 0;
  private openedPrCount = 0;
  private skippedOrStoppedCount = 0;

  private openedPrs: AutomationOpenedPrEntry[] = [];
  private operations: AutomationOperationEntry[] = [];
  private attemptedIssueKeys = new Set<string>();
  private deferredSelfFixUntil = new Map<string, number>();
  private commitRetrySent = new Set<string>();

  constructor(opts: AutomationPilotOptions) {
    this.hudRoot = opts.hudRoot;
    this.stateSourceRoot = opts.stateSourceRoot;
    this.store = opts.store;
    this.surfaceAdapter = opts.surfaceAdapter;
    this.radarSweepAdapter = opts.radarSweepAdapter;
    this.sessionDiscovery = opts.sessionDiscovery;
    this.customInspectIssueMeta = opts.inspectIssueMeta;
    this.customRefreshCandidatePool = opts.refreshCandidatePool;
    this.run =
      opts.runner ??
      (async (file, args, runOpts) => {
        const res = await execFileAsync(file, [...args], {
          cwd: runOpts?.cwd ?? this.stateSourceRoot,
          timeout: runOpts?.timeoutMs ?? 240_000,
          windowsHide: true,
          maxBuffer: 12 * 1024 * 1024,
          env: { ...process.env, OPENCLAW_RADAR_WORKSPACE: this.stateSourceRoot },
        });
        return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
      });
  }

  getStatus(): AutomationStatusView {
    return {
      enabled: this.enabled,
      targetAgentId: this.targetAgentId,
      targetAgentLabel: this.targetAgentLabel,
      intervalSec: this.intervalSec,
      sessionStartedAt: this.sessionStartedAt,
      lastTickAt: this.lastTickAt,
      nextTickAt: this.nextTickAt,
      tickInProgress: this.tickInProgress,
      activeCaseKey: this.activeCaseKey,
      activeIssueNumber: this.activeIssueNumber,
      currentPhaseSummary: this.currentPhaseSummary,
      stats: {
        sweepsCount: this.sweepsCount,
        claimedCount: this.claimedCount,
        openedPrCount: this.openedPrCount,
        skippedOrStoppedCount: this.skippedOrStoppedCount,
      },
      openedPrs: [...this.openedPrs],
      operations: [...this.operations],
    };
  }

  private recordOperation(entry: {
    caseKey?: string | null;
    repo?: string;
    issueNumber?: number | null;
    issueTitle?: string | null;
    stage: AutomationOperationStage;
    summary: string;
    prNumber?: number | null;
    prUrl?: string | null;
    alsoAppendCaseTurn?: boolean;
  }): void {
    const now = new Date().toISOString();
    const op: AutomationOperationEntry = {
      operationId: `auto_op_${randomUUID()}`,
      timestamp: now,
      caseKey: entry.caseKey ?? null,
      repo: entry.repo ?? "openclaw/openclaw",
      issueNumber: entry.issueNumber ?? null,
      issueTitle: entry.issueTitle ?? null,
      stage: entry.stage,
      stageLabel: STAGE_LABELS[entry.stage],
      summary: entry.summary,
      prNumber: entry.prNumber ?? null,
      prUrl: entry.prUrl ?? null,
      agentLabel: this.targetAgentLabel,
    };
    this.operations.unshift(op);
    if (this.operations.length > MAX_OPERATIONS_LOG) {
      this.operations.length = MAX_OPERATIONS_LOG;
    }

    if (entry.alsoAppendCaseTurn && entry.caseKey) {
      try {
        const work = this.store.getCase(entry.caseKey);
        if (work) {
          work.appendTurn({
            turnId: op.operationId,
            handoffId: work.ownership.activeOwner.handoffId ?? "automation_pilot",
            turnNumber: work.ownership.activeOwner.turnNumber ?? 1,
            speaker: "system",
            ownerKind: "local",
            ownerLabel: `Otomasyon Pilotu · ${op.stageLabel}`,
            markdownReply: op.prUrl
              ? `**[${op.stageLabel}]** ${op.summary}\n\nBağlantı: [PR #${op.prNumber}](${op.prUrl})`
              : `**[${op.stageLabel}]** ${op.summary}`,
            createdAt: now,
          });
          this.store.upsertCase(work);
        }
      } catch {
        // Ignore if store closed during test teardown.
      }
    }
  }

  private recordIdleSweepSummary(summary: string): void {
    const latest = this.operations[0];
    if (
      latest &&
      latest.stage === "sweep" &&
      latest.issueNumber === null &&
      !latest.summary.startsWith("Otomasyon başlatıldı")
    ) {
      latest.timestamp = new Date().toISOString();
      latest.summary = summary;
      return;
    }
    this.recordOperation({
      stage: "sweep",
      summary,
    });
  }

  private async resolveDefaultOpenClawTarget(preferredId?: string): Promise<{
    id: string;
    label: string;
  }> {
    const targets = this.sessionDiscovery
      ? await this.sessionDiscovery.readDetectedAgentTargets(this.stateSourceRoot, {
          roboAvailable: false,
        })
      : [];
    const workerTargets = targets.filter((t) => t.id !== "antigravity-ide" && t.ready);
    if (preferredId) {
      const exact = workerTargets.find((t) => t.id === preferredId);
      if (exact) return { id: exact.id, label: exact.label };
    }
    const openclawFirst =
      workerTargets.find((t) => t.id === "wsl-openclaw:codex") ??
      workerTargets.find((t) => t.id.includes("openclaw")) ??
      workerTargets[0];
    if (openclawFirst) {
      return { id: openclawFirst.id, label: openclawFirst.label };
    }
    return {
      id: preferredId || "wsl-openclaw:codex",
      label: "OpenClaw · GPT-5.5 Codex · gpt-5.6-sol",
    };
  }

  async configure(params: {
    enabled: boolean;
    targetAgentId?: string;
    intervalSec?: number;
    runImmediateTick?: boolean;
  }): Promise<AutomationStatusView> {
    if (params.intervalSec && Number.isFinite(params.intervalSec)) {
      this.intervalSec = Math.max(20, Math.min(300, Math.trunc(params.intervalSec)));
    }

    const chosen = await this.resolveDefaultOpenClawTarget(
      params.targetAgentId ?? this.targetAgentId,
    );
    this.targetAgentId = chosen.id;
    this.targetAgentLabel = chosen.label;

    if (params.enabled && !this.enabled) {
      this.enabled = true;
      const now = new Date().toISOString();
      this.sessionStartedAt = now;
      this.sweepsCount = 0;
      this.claimedCount = 0;
      this.openedPrCount = 0;
      this.skippedOrStoppedCount = 0;
      this.openedPrs = [];
      this.operations = [];
      this.attemptedIssueKeys.clear();
      this.deferredSelfFixUntil.clear();
      this.commitRetrySent.clear();
      this.currentPhaseSummary = `Otomasyon başlatıldı (${this.targetAgentLabel}) — temiz adaylar taranıyor…`;
      this.recordOperation({
        stage: "sweep",
        summary: `Otomasyon başlatıldı. Varsayılan işçi: ${this.targetAgentLabel} (tarama aralığı: ${this.intervalSec} sn).`,
      });
      this.startIntervalTimer();
      if (params.runImmediateTick !== false) {
        void this.runTick();
      }
    } else if (!params.enabled && this.enabled) {
      this.enabled = false;
      this.stopIntervalTimer();
      this.nextTickAt = null;
      this.currentPhaseSummary = "Otomasyon kullanıcı tarafından durduruldu.";
      this.recordOperation({
        caseKey: this.activeCaseKey,
        issueNumber: this.activeIssueNumber,
        stage: "stopped",
        summary: "Otomasyon durduruldu; yeni aday sahiplenme ve otomatik PR açılışı kapatıldı.",
      });
    } else if (this.enabled) {
      // Target agent or interval updated while already enabled
      this.startIntervalTimer();
    }

    return this.getStatus();
  }

  stop(): void {
    this.enabled = false;
    this.stopIntervalTimer();
  }

  private startIntervalTimer(): void {
    this.stopIntervalTimer();
    this.nextTickAt = new Date(Date.now() + this.intervalSec * 1_000).toISOString();
    this.timer = setInterval(() => {
      if (!this.enabled) return;
      this.nextTickAt = new Date(Date.now() + this.intervalSec * 1_000).toISOString();
      void this.runTick();
    }, this.intervalSec * 1_000);
    this.timer.unref?.();
  }

  private stopIntervalTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private resolveScriptPath(scriptName: string): string | null {
    for (const root of [this.hudRoot, this.stateSourceRoot]) {
      const p = path.join(root, "scripts", scriptName);
      if (existsSync(p)) return p;
    }
    return null;
  }

  private async readHudConfig(): Promise<{
    viewerHandle: string;
    defaultRepo: string;
    localRepoPath: string | null;
  }> {
    for (const root of [this.stateSourceRoot, this.hudRoot]) {
      try {
        const raw = await fs.readFile(path.join(root, "state", "config.json"), "utf8");
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
          viewerHandle?: string;
          repositories?: string[];
          watch?: { repo?: string; localRepoPath?: string };
          handoff?: { localRepoPath?: string };
        };
        const viewerHandle = String(parsed.viewerHandle ?? "").trim().replace(/^@/, "");
        const defaultRepo = (
          parsed.watch?.repo ??
          parsed.repositories?.[0] ??
          "openclaw/openclaw"
        )
          .trim()
          .toLowerCase();
        const localRepoPath =
          parsed.handoff?.localRepoPath ?? parsed.watch?.localRepoPath ?? null;
        return { viewerHandle, defaultRepo, localRepoPath };
      } catch {
        // Try next root.
      }
    }
    return { viewerHandle: "", defaultRepo: "openclaw/openclaw", localRepoPath: null };
  }

  private async inspectLiveIssueMeta(
    repo: string,
    issueNumber: number,
    viewerHandle: string,
  ): Promise<AutomationIssueMeta> {
    if (this.customInspectIssueMeta) {
      return await this.customInspectIssueMeta(repo, issueNumber, viewerHandle);
    }

    const [owner, name] = repo.split("/");
    const normViewer = viewerHandle.trim().toLowerCase();
    const gql = `query($owner: String!, $name: String!, $num: Int!) {
      repository(owner: $owner, name: $name) {
        issue(number: $num) {
          state
          createdAt
          author { login }
          labels(first: 20) { nodes { name } }
          timelineItems(last: 25, itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT]) {
            nodes {
              ... on CrossReferencedEvent {
                source { __typename ... on PullRequest { number state author { login } } }
              }
              ... on ConnectedEvent {
                subject { __typename ... on PullRequest { number state author { login } } }
              }
            }
          }
        }
      }
    }`;
    const { stdout } = await this.run(
      "gh",
      [
        "api",
        "graphql",
        "-f",
        `owner=${owner}`,
        "-f",
        `name=${name}`,
        "-F",
        `num=${issueNumber}`,
        "-f",
        `query=${gql}`,
      ],
      { timeoutMs: 15_000 },
    );
    const parsed = JSON.parse(stdout || "{}") as {
      data?: {
        repository?: {
          issue?: {
            state?: string;
            createdAt?: string;
            author?: { login?: string };
            labels?: { nodes?: Array<{ name?: string } | null> };
            timelineItems?: {
              nodes?: Array<{
                source?: { __typename?: string; number?: number; state?: string; author?: { login?: string } };
                subject?: { __typename?: string; number?: number; state?: string; author?: { login?: string } };
              } | null>;
            };
          };
        };
      };
    };
    const iss = parsed.data?.repository?.issue;
    const state: "OPEN" | "CLOSED" =
      String(iss?.state ?? "").toUpperCase() === "OPEN" ? "OPEN" : "CLOSED";
    const authorLogin = iss?.author?.login?.trim() || null;
    const labels = (iss?.labels?.nodes ?? [])
      .map((l) => String(l?.name ?? "").trim().toLowerCase())
      .filter(Boolean);
    const hasNoNewFixPr = labels.includes("clawsweeper:no-new-fix-pr");

    let openForeignPrNumber: number | null = null;
    for (const ti of iss?.timelineItems?.nodes ?? []) {
      const pr =
        ti?.source?.__typename === "PullRequest"
          ? ti.source
          : ti?.subject?.__typename === "PullRequest"
            ? ti.subject
            : null;
      if (
        pr &&
        typeof pr.number === "number" &&
        String(pr.state ?? "").toUpperCase() === "OPEN" &&
        String(pr.author?.login ?? "").trim().toLowerCase() !== normViewer
      ) {
        openForeignPrNumber = pr.number;
        break;
      }
    }

    let authorHasRecentRepoPrs = false;
    if (authorLogin && authorLogin.toLowerCase() !== normViewer) {
      try {
        const { stdout: prOut } = await this.run(
          "gh",
          [
            "pr",
            "list",
            "--repo",
            repo,
            "--author",
            authorLogin,
            "--state",
            "all",
            "--limit",
            "3",
            "--json",
            "number,createdAt",
          ],
          { timeoutMs: 10_000 },
        );
        const prs = JSON.parse(prOut || "[]") as Array<{ createdAt?: string }>;
        const nowMs = Date.now();
        authorHasRecentRepoPrs = prs.some((p) => {
          const ms = p.createdAt ? Date.parse(p.createdAt) : NaN;
          return Number.isFinite(ms) && nowMs - ms <= RECENT_CONTRIBUTOR_PR_WINDOW_MS;
        });
      } catch {
        authorHasRecentRepoPrs = false;
      }
    }

    return {
      authorLogin,
      createdAt: iss?.createdAt ?? null,
      state,
      hasNoNewFixPr,
      openForeignPrNumber,
      authorHasRecentRepoPrs,
    };
  }

  /**
   * Executes one single-flight automation cycle:
   * - Advances any active automated issue (`working` -> `verifying` -> `pr_opened` / `stopped`)
   * - Otherwise sweeps fresh clean candidates, claims the highest-leverage safe issue, and starts OpenClaw.
   */
  async runTick(): Promise<AutomationStatusView> {
    if (this.tickInProgress) {
      return this.getStatus();
    }
    this.tickInProgress = true;
    this.lastTickAt = new Date().toISOString();
    if (this.enabled) {
      this.nextTickAt = new Date(Date.now() + this.intervalSec * 1_000).toISOString();
    }

    try {
      const cfg = await this.readHudConfig();
      if (!cfg.viewerHandle) {
        this.currentPhaseSummary = "state/config.json içinde viewerHandle eksik.";
        this.recordOperation({
          stage: "error",
          summary: "viewerHandle tanımlı olmadığı için otomasyon taraması yapılamadı.",
        });
        return this.getStatus();
      }

      // 1. Sync latest worker progress from disk into SQLite first
      await this.store.syncFromLegacyHudRoot(this.stateSourceRoot);

      // 2. If we have an active automated issue in progress, advance or monitor it
      if (this.activeCaseKey) {
        const stillBusy = await this.advanceActiveAutomatedCase(this.activeCaseKey, cfg);
        if (stillBusy || !this.enabled) {
          return this.getStatus();
        }
      }

      if (!this.enabled) {
        return this.getStatus();
      }

      // 3. Sweep GitHub for fresh 5-gate candidates + reconcile live timeline PRs & claim comments
      this.sweepsCount += 1;
      this.currentPhaseSummary = `Temiz adaylar taranıyor (Tarama #${this.sweepsCount})…`;

      if (this.customRefreshCandidatePool) {
        await this.customRefreshCandidatePool(cfg.defaultRepo);
      } else {
        const watchScript = this.resolveScriptPath("watch-and-vet-engine.mjs");
        if (watchScript) {
          await this.run(process.execPath, [watchScript, "--mode", "sweep", "--lang", "tr", "--json"], {
            cwd: this.stateSourceRoot,
            timeoutMs: 55_000,
          }).catch(() => undefined);
        }
        if (this.radarSweepAdapter) {
          await this.radarSweepAdapter
            .reconcileIssuesAndDiscoveryState({
              defaultRepo: cfg.defaultRepo,
              viewerHandle: cfg.viewerHandle,
              activeIssues: [],
              sweptAt: new Date().toISOString(),
              terminalUpdates: new Map(),
            })
            .catch(() => undefined);
        }
      }

      if (!this.enabled) {
        return this.getStatus();
      }

      const snap = this.surfaceAdapter ? await this.surfaceAdapter.readSnapshot() : null;
      const candidates: CandidateIssueView[] = snap?.candidates ?? [];

      if (candidates.length === 0) {
        this.currentPhaseSummary = `Temiz aday bulunamadı; ${this.intervalSec} sn sonra yeniden taranacak.`;
        this.recordIdleSweepSummary(
          `Tarama #${this.sweepsCount} tamamlandı: kuyrukta yeni 5-kapı onaylı temiz aday bulunamadı (${this.intervalSec} sn sonra yeniden taranacak).`,
        );
        return this.getStatus();
      }

      // 4. Evaluate candidates in priority order
      for (const cand of candidates) {
        if (!this.enabled) break;
        const cKey = canonicalCaseKey(cand.repo, cand.number);
        if (this.attemptedIssueKeys.has(cKey)) continue;
        if (this.store.getCase(cKey)) {
          this.attemptedIssueKeys.add(cKey);
          continue;
        }
        const deferUntil = this.deferredSelfFixUntil.get(cKey) ?? 0;
        if (deferUntil > Date.now()) {
          continue;
        }

        const meta = await this.inspectLiveIssueMeta(cand.repo, cand.number, cfg.viewerHandle);
        if (meta.state !== "OPEN" || meta.hasNoNewFixPr) {
          this.attemptedIssueKeys.add(cKey);
          this.skippedOrStoppedCount += 1;
          this.recordOperation({
            caseKey: cKey,
            repo: cand.repo,
            issueNumber: cand.number,
            issueTitle: cand.title,
            stage: "skipped",
            summary: `#${cand.number} atlandı: issue kapandı veya no-new-fix-pr etiketi aldı.`,
          });
          continue;
        }
        if (meta.openForeignPrNumber) {
          this.attemptedIssueKeys.add(cKey);
          this.skippedOrStoppedCount += 1;
          this.recordOperation({
            caseKey: cKey,
            repo: cand.repo,
            issueNumber: cand.number,
            issueTitle: cand.title,
            stage: "skipped",
            summary: `#${cand.number} atlandı: zaten açık PR #${meta.openForeignPrNumber} bulunuyor.`,
          });
          continue;
        }

        // Self-fix contributor protection: active repo PR authors often open their own PR within minutes!
        const createdMs = meta.createdAt ? Date.parse(meta.createdAt) : NaN;
        const issueAgeMs = Number.isFinite(createdMs) ? Date.now() - createdMs : Infinity;
        if (meta.authorHasRecentRepoPrs && issueAgeMs < SELF_FIX_COOLDOWN_MS) {
          const waitMins = Math.max(1, Math.ceil((SELF_FIX_COOLDOWN_MS - issueAgeMs) / 60_000));
          this.deferredSelfFixUntil.set(cKey, Date.now() + Math.min(waitMins * 60_000, 15 * 60_000));
          this.skippedOrStoppedCount += 1;
          this.recordOperation({
            caseKey: cKey,
            repo: cand.repo,
            issueNumber: cand.number,
            issueTitle: cand.title,
            stage: "skipped",
            summary: `#${cand.number} geçici ertelendi: issue sahibi @${meta.authorLogin} aktif PR katılımcısı (kendi PR'ını açma penceresi ~${waitMins} dk).`,
          });
          continue;
        }

        // 5. Claim immediately & launch OpenClaw worker!
        const launched = await this.claimAndLaunchCandidate(cand, cfg);
        if (launched) {
          return this.getStatus();
        }
      }

      this.currentPhaseSummary = `Uygun yeni aday yok; ${this.intervalSec} sn sonra tekrar taranacak.`;
      this.recordIdleSweepSummary(
        `Tarama #${this.sweepsCount} tamamlandı (${candidates.length} aday incelendi): sahiplenmeye uygun yeni aday yok.`,
      );
      return this.getStatus();
    } catch (err) {
      const msg = (err as Error).message || "Otomasyon döngüsünde beklenmeyen hata.";
      this.currentPhaseSummary = `Son döngü hatası: ${msg}`;
      this.recordOperation({
        stage: "error",
        summary: msg,
      });
      return this.getStatus();
    } finally {
      this.tickInProgress = false;
    }
  }

  private async claimAndLaunchCandidate(
    cand: CandidateIssueView,
    _cfg: { viewerHandle: string; defaultRepo: string; localRepoPath: string | null },
  ): Promise<boolean> {
    if (!this.enabled) return false;
    const launcherScript = this.resolveScriptPath("handoff-launcher.mjs");
    if (!launcherScript) {
      throw new Error("handoff-launcher.mjs bulunamadı.");
    }

    const cKey = canonicalCaseKey(cand.repo, cand.number);
    this.attemptedIssueKeys.add(cKey);
    const now = new Date().toISOString();

    const workerShortLabel = this.targetAgentId.includes("openclaw")
      ? "Yerel · OpenClaw"
      : `Yerel · ${this.targetAgentLabel.split("·")[0]!.trim()}`;

    const provisionalOwner: AgentOwner = {
      kind: "local",
      provider: this.targetAgentId.startsWith("win-codex") ? "codex" : "acp",
      targetId: this.targetAgentId,
      label: this.targetAgentLabel,
      shortLabel: workerShortLabel,
      handoffId: null,
      turnNumber: 1,
      worktreePath: null,
    };

    const work = new WorkCase({
      repo: cand.repo,
      number: cand.number,
      originKind: "issue",
      caseRole: "issue_work",
      title: cand.title,
      url: cand.url,
      ownership: { activeOwner: provisionalOwner },
      bridgeFacts: {
        phase: "starting",
        directiveReason: `Otomasyon: #${cand.number} sahipleniliyor ve ${this.targetAgentLabel} başlatılıyor…`,
      },
    });
    this.store.upsertCase(work);
    this.activeCaseKey = cKey;
    this.activeIssueNumber = cand.number;
    this.currentPhaseSummary = `#${cand.number} sahipleniliyor ve ${this.targetAgentLabel} başlatılıyor…`;

    const claimText = "I'm investigating this issue and preparing a root-cause fix with a regression test.";
    const claimFile = path.join(os.tmpdir(), `odak-auto-claim-${cand.number}-${randomUUID()}.txt`);
    const promptFile = path.join(os.tmpdir(), `odak-auto-prompt-${cand.number}-${randomUUID()}.txt`);
    const autoPrompt = [
      `Otomasyon görevi: ${cand.repo}#${cand.number} (${cand.title}) kök nedenini çöz ve regresyon testini ekle.`,
      "ÖNEMLİ: Doğrulama tamamlandığında tüm geçici scratch dosyalarını temizle ve değişikliklerini bu izole worktree içinde `fix: ... (#" +
        String(cand.number) +
        ")` başlığıyla TEK BİR TEMİZ GIT COMMIT olarak kaydet (uzak depoya push yapma).",
    ].join("\n");

    await fs.writeFile(claimFile, `${claimText}\n`, "utf8");
    await fs.writeFile(promptFile, `${autoPrompt}\n`, "utf8");

    type LaunchResult = {
      ok?: boolean;
      code?: string;
      message?: string;
      handoffId?: string | null;
      worktreePath?: string | null;
      agentLabel?: string;
      commentPosted?: boolean;
    };

    let parsed: LaunchResult;
    try {
      const { stdout } = await this.run(
        process.execPath,
        [
          launcherScript,
          "--mode",
          "launch",
          "--repo",
          cand.repo,
          "--issue",
          String(cand.number),
          "--agent-id",
          this.targetAgentId,
          "--claim-comment-file",
          claimFile,
          "--prompt-file",
          promptFile,
        ],
        { cwd: this.stateSourceRoot, timeoutMs: 240_000 },
      );
      parsed = JSON.parse(stdout.trim() || "{}") as LaunchResult;
    } catch (err) {
      const extracted = tryExtractJsonFromError<LaunchResult>(err);
      if (extracted) {
        parsed = extracted;
      } else {
        parsed = {
          ok: false,
          code: "LAUNCH_EXCEPTION",
          message: (err as Error).message || "Başlatıcı hatası",
        };
      }
    } finally {
      await fs.rm(claimFile, { force: true }).catch(() => undefined);
      await fs.rm(promptFile, { force: true }).catch(() => undefined);
    }

    if (!parsed.ok) {
      this.skippedOrStoppedCount += 1;
      work.bridgeFacts.phase = "failed";
      work.bridgeFacts.errorCode = parsed.code ?? "AUTO_LAUNCH_FAILED";
      work.bridgeFacts.errorMessage =
        parsed.message ?? `#${cand.number} başlatılamadı.`;
      work.archived = parsed.code === "ALREADY_CLAIMED";
      work.updatedAt = new Date().toISOString();
      this.store.upsertCase(work);
      this.recordOperation({
        caseKey: cKey,
        repo: cand.repo,
        issueNumber: cand.number,
        issueTitle: cand.title,
        stage: parsed.code === "ALREADY_CLAIMED" ? "skipped" : "error",
        summary: `#${cand.number} başlatılmadı: ${work.bridgeFacts.errorMessage}`,
        alsoAppendCaseTurn: true,
      });
      this.activeCaseKey = null;
      this.activeIssueNumber = null;
      return false;
    }

    this.claimedCount += 1;
    work.ownership.activeOwner = {
      kind: "local",
      provider: this.targetAgentId.startsWith("win-codex") ? "codex" : "acp",
      targetId: this.targetAgentId,
      label: parsed.agentLabel ?? this.targetAgentLabel,
      shortLabel: workerShortLabel,
      handoffId: parsed.handoffId ?? null,
      turnNumber: 1,
      worktreePath: parsed.worktreePath ?? null,
    };
    if (parsed.worktreePath) {
      work.gitFacts.worktreePath = parsed.worktreePath;
    }
    work.bridgeFacts.phase = "running";
    work.bridgeFacts.directiveReason = null;
    work.updatedAt = now;
    this.store.upsertCase(work);

    const claimNote = parsed.commentPosted
      ? "GitHub sahiplik bildirimi gönderildi"
      : "Mevcut sahiplik doğrulandı";
    this.currentPhaseSummary = `#${cand.number} üzerinde ${this.targetAgentLabel} çalışıyor…`;
    this.recordOperation({
      caseKey: cKey,
      repo: cand.repo,
      issueNumber: cand.number,
      issueTitle: cand.title,
      stage: "claimed",
      summary: `#${cand.number} sahiplenildi (${claimNote}) ve ${this.targetAgentLabel} izole worktree üzerinde çalışmaya başladı.`,
      alsoAppendCaseTurn: true,
    });
    return true;
  }

  private async advanceActiveAutomatedCase(
    caseKey: string,
    cfg: { viewerHandle: string; defaultRepo: string; localRepoPath: string | null },
  ): Promise<boolean> {
    const work = this.store.getCase(caseKey);
    if (!work || work.archived) {
      this.activeCaseKey = null;
      this.activeIssueNumber = null;
      return false;
    }

    if (work.prFacts.binding) {
      this.activeCaseKey = null;
      this.activeIssueNumber = null;
      return false;
    }

    const phase = work.bridgeFacts.phase;
    if (phase === "starting" || phase === "running") {
      this.currentPhaseSummary = `#${work.identity.number} üzerinde ${work.ownership.activeOwner.label} çalışmaya devam ediyor (Tur #${work.ownership.activeOwner.turnNumber ?? 1})…`;
      return true;
    }

    if (phase === "failed" || phase === "stopped" || phase === "uncertain") {
      this.skippedOrStoppedCount += 1;
      this.recordOperation({
        caseKey,
        repo: work.identity.repo,
        issueNumber: work.identity.number,
        issueTitle: work.identity.title,
        stage: "stopped",
        summary: `#${work.identity.number} üzerinde işçi durdu (${phase}): ${work.bridgeFacts.errorMessage ?? "PR açılmadan durduruldu"}.`,
        alsoAppendCaseTurn: true,
      });
      this.activeCaseKey = null;
      this.activeIssueNumber = null;
      return false;
    }

    if (!this.enabled) {
      this.activeCaseKey = null;
      this.activeIssueNumber = null;
      return false;
    }

    // Worker settled! Verify clean commit, re-check GitHub race, scrub & publish PR!
    this.currentPhaseSummary = `#${work.identity.number} çıktısı doğrulanıyor ve PR hazırlığı kontrol ediliyor…`;
    const rawWt = work.gitFacts.worktreePath ?? work.ownership.activeOwner.worktreePath;
    if (!rawWt) {
      this.stopCaseWithoutPr(work, "İzole worktree yolu bulunamadığı için PR açılışı durduruldu.");
      return false;
    }
    const winWt = toNativeWinPath(rawWt);

    // Ensure `.git` pointer works from Windows git before inspection/push
    await this.repairWorktreeGitdirForWindows(winWt);

    const statusOut = (
      await this.run("git", ["-C", winWt, "status", "--porcelain", "--untracked-files=normal"], {
        timeoutMs: 15_000,
      })
    ).stdout.trim();

    const headSha = (
      await this.run("git", ["-C", winWt, "rev-parse", "HEAD"], { timeoutMs: 10_000 })
    ).stdout
      .trim()
      .toLowerCase();

    const baseBranch = "main";
    // Isolate the pilot from FETCH_HEAD in both the main and linked checkout.
    const upstream = `refs/radar/pilot/${work.identity.repo}/${work.identity.number}/base`;
    await this.run("git", ["-C", winWt, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head",
      `https://github.com/${work.identity.repo}.git`, `+refs/heads/${baseBranch}:${upstream}`],
      {timeoutMs: 25000});
    const mergeBase = (await this.run("git", ["-C", winWt, "merge-base", upstream, headSha],
      {timeoutMs: 10000})).stdout.trim().toLowerCase();

    const hasCommittedChanges = Boolean(mergeBase && mergeBase !== headSha);

    // If agent left edits uncommitted on Turn 1, request ONE commit-finalization turn!
    if (statusOut.length > 0) {
      if (!this.commitRetrySent.has(caseKey)) {
        this.commitRetrySent.add(caseKey);
        const continued = await this.requestCleanCommitFollowup(work);
        if (continued) {
          this.recordOperation({
            caseKey,
            repo: work.identity.repo,
            issueNumber: work.identity.number,
            issueTitle: work.identity.title,
            stage: "working",
            summary: `#${work.identity.number} çalışma dizininde commitlenmemiş düzeltme bulundu; ${this.targetAgentLabel} oturumundan temiz commit oluşturması istendi.`,
            alsoAppendCaseTurn: true,
          });
          return true;
        }
      }
      this.stopCaseWithoutPr(
        work,
        "Çalışma dizininde commitlenmemiş dosya kaldığı için güvenli mod gereği PR açılmadı.",
      );
      return false;
    }

    if (!hasCommittedChanges) {
      this.stopCaseWithoutPr(
        work,
        "Ajan yeni bir commit üretmediği (taban ile HEAD aynı) için PR açılmadı.",
      );
      return false;
    }

    // Check diff cleanliness & file count cap
    try {
      await this.run("git", ["-C", winWt, "diff", "--check", mergeBase, headSha], {
        timeoutMs: 10_000,
      });
    } catch {
      this.stopCaseWithoutPr(
        work,
        "git diff --check hatası (çakışma işaretçisi veya biçim hatası) nedeniyle PR açılmadı.",
      );
      return false;
    }

    const numstatOut = (
      await this.run("git", ["-C", winWt, "diff", "--numstat", mergeBase, headSha], {
        timeoutMs: 10_000,
      })
    ).stdout.trim();
    const numstatLines = numstatOut.split(/\r?\n/).filter(Boolean);
    if (numstatLines.length === 0 || numstatLines.length > 20) {
      this.stopCaseWithoutPr(
        work,
        `Değişen dosya sayısı güvenli sınırın dışında (${numstatLines.length} dosya); incelemeniz için PR açılmadan bırakıldı.`,
      );
      return false;
    }

    let prodAdded = 0;
    let prodDeleted = 0;
    let testAdded = 0;
    let testDeleted = 0;
    for (const line of numstatLines) {
      const [aRaw, dRaw, fpRaw] = line.split("\t");
      const add = Number.parseInt(aRaw ?? "0", 10) || 0;
      const del = Number.parseInt(dRaw ?? "0", 10) || 0;
      const fp = (fpRaw ?? "").trim();
      if (/(\.test\.|\.spec\.|Tests?\.swift|^test\/|\/Tests\/)/i.test(fp)) {
        testAdded += add;
        testDeleted += del;
      } else {
        prodAdded += add;
        prodDeleted += del;
      }
    }

    // Final Zero-Lag GitHub Race Re-Check BEFORE pushing or opening PR!
    const liveMeta = await this.inspectLiveIssueMeta(
      work.identity.repo,
      work.identity.number,
      cfg.viewerHandle,
    );
    if (liveMeta.state !== "OPEN" || liveMeta.hasNoNewFixPr) {
      this.stopCaseWithoutPr(
        work,
        `Çalışma sırasında issue #${work.identity.number} kapandı veya no-new-fix-pr aldı; PR açılmadı.`,
      );
      return false;
    }
    if (liveMeta.openForeignPrNumber) {
      this.stopCaseWithoutPr(
        work,
        `Çalışma sırasında 3. taraf PR #${liveMeta.openForeignPrNumber} açıldığı tespit edildi; mükerrer PR açılmadı.`,
      );
      return false;
    }

    if (!this.enabled) {
      this.activeCaseKey = null;
      this.activeIssueNumber = null;
      return false;
    }

    // Verify authenticated viewer & owned fork push remote
    const viewerLogin = (
      await this.run("gh", ["api", "user", "--jq", ".login"], { timeoutMs: 12_000 })
    ).stdout.trim();
    if (!viewerLogin || viewerLogin.toLowerCase() !== cfg.viewerHandle.toLowerCase()) {
      this.stopCaseWithoutPr(
        work,
        `Aktif gh hesabı (@${viewerLogin || "?"}) beklenen @${cfg.viewerHandle} ile eşleşmediği için PR açılmadı.`,
      );
      return false;
    }

    const remoteSourceDir = cfg.localRepoPath && existsSync(cfg.localRepoPath) ? cfg.localRepoPath : winWt;
    const { remoteUrl, forkSlug } = await this.resolveOwnedForkPushUrl(remoteSourceDir, viewerLogin);

    const commitSubject = (
      await this.run("git", ["-C", winWt, "log", "-1", "--format=%s", headSha], {
        timeoutMs: 10_000,
      })
    ).stdout.trim();
    const prTitle =
      commitSubject && commitSubject.length >= 8
        ? commitSubject
        : `fix: resolve #${work.identity.number}`;

    const latestAgentSummary =
      work.latestAgentTurn()?.markdownReply?.split(/\r?\n/).find((l) => l.trim())?.slice(0, 360) ??
      `Resolves root cause reported in #${work.identity.number} and adds regression coverage.`;
    const prodNet = prodAdded - prodDeleted;
    const prodNetText = prodNet > 0 ? `+${prodNet}` : `${prodNet}`;
    const prBody = [
      `Closes #${work.identity.number}`,
      "",
      "## What Problem This Solves",
      "",
      `Fixes #${work.identity.number} (${work.identity.title.replace(/^\[?Bug\]?:\s*/i, "")}).`,
      "",
      "## Why This Change Was Made",
      "",
      latestAgentSummary,
      "",
      "## Evidence",
      "",
      `- **Production vs. Test LOC delta:** production \`+${prodAdded} / -${prodDeleted}\` (net \`${prodNetText}\`), tests \`+${testAdded} / -${testDeleted}\` across ${numstatLines.length} file(s)`,
      `- \`git diff --check\` -> exit \`0\``,
    ].join("\n");

    const scrub = scrubPublicationText(`${prTitle}\n${prBody}`);
    if (!scrub.clean) {
      this.stopCaseWithoutPr(
        work,
        `PR metni güvenlik tarayıcısına takıldı (${scrub.issues.join(", ")}); PR açılmadı.`,
      );
      return false;
    }

    if (!this.enabled) return false;
    const branchName = `fix/issue-${work.identity.number}`;
    this.recordOperation({
      caseKey,
      repo: work.identity.repo,
      issueNumber: work.identity.number,
      issueTitle: work.identity.title,
      stage: "verifying",
      summary: `#${work.identity.number} doğrulama kapılarından geçti (${headSha.slice(0, 8)}, ${numstatLines.length} dosya); ${forkSlug}:${branchName} dalına gönderiliyor…`,
    });

    await this.run(
      "git",
      ["-C", winWt, "push", remoteUrl, `${headSha}:refs/heads/${branchName}`],
      { timeoutMs: 60_000 },
    );

    const tmpBodyFile = path.join(os.tmpdir(), `odak-auto-pr-${work.identity.number}-${randomUUID()}.md`);
    let createdUrl = "";
    try {
      await fs.writeFile(tmpBodyFile, `${prBody}\n`, "utf8");
      if (!this.enabled) return false;
      const { stdout: prCreateOut } = await this.run(
        "gh",
        [
          "pr",
          "create",
          "--repo",
          work.identity.repo,
          "--head",
          `${viewerLogin}:${branchName}`,
          "--base",
          baseBranch,
          "--title",
          prTitle,
          "--body-file",
          tmpBodyFile,
        ],
        { timeoutMs: 45_000 },
      );
      createdUrl = prCreateOut.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
    } catch (error) {
      // An interrupted response may hide a successful create. Reconcile before retry.
      const result = await this.run("gh", ["pr", "list", "--repo", work.identity.repo,
        "--head", branchName, "--author", viewerLogin, "--state", "open", "--json", "url,headRefOid"]);
      const opened = JSON.parse(result.stdout || "[]") as Array<{url:string; headRefOid:string}>;
      const match = opened.find(item => item.headRefOid === headSha);
      if (!match) throw error;
      createdUrl = match.url;
    } finally {
      await fs.rm(tmpBodyFile, { force: true }).catch(() => undefined);
    }

    const prMatch = /\/pull\/(\d+)\b/.exec(createdUrl);
    const createdPrNum = prMatch?.[1] ? Number(prMatch[1]) : 0;
    if (!createdPrNum) {
      this.stopCaseWithoutPr(work, `gh pr create çıktısından PR numarası okunamadı (${createdUrl}).`);
      return false;
    }

    const openedAt = new Date().toISOString();
    work.identity.caseRole = "authored_pr";
    work.identity.prAuthor = viewerLogin;
    work.gitFacts.candidateSha = headSha;
    work.gitFacts.branch = branchName;
    work.gitFacts.fork = forkSlug;
    work.gitFacts.verificationState = "verified";
    work.gitFacts.productionLocDelta = prodNet;
    work.gitFacts.testLocDelta = testAdded - testDeleted;
    work.prFacts.binding = {
      number: createdPrNum,
      url: createdUrl,
      branch: branchName,
      base: baseBranch,
      fork: forkSlug,
      author: viewerLogin,
    };
    work.prFacts.state = "open";
    work.prFacts.headSha = headSha;
    work.bridgeFacts.phase = "published";
    work.updatedAt = openedAt;
    this.store.upsertCase(work);

    // Update legacy session file so external sweeps stay synchronized
    await this.updateSessionFilePublished(work.identity.number, createdPrNum, createdUrl, branchName, headSha);

    this.openedPrCount += 1;
    this.openedPrs.unshift({
      repo: work.identity.repo,
      issueNumber: work.identity.number,
      issueTitle: work.identity.title,
      prNumber: createdPrNum,
      prUrl: createdUrl,
      branch: branchName,
      headSha,
      openedAt,
      agentLabel: work.ownership.activeOwner.label,
    });
    this.currentPhaseSummary = `PR #${createdPrNum} açıldı (#${work.identity.number})! Sonraki tarama bekleniyor…`;
    this.recordOperation({
      caseKey,
      repo: work.identity.repo,
      issueNumber: work.identity.number,
      issueTitle: work.identity.title,
      stage: "pr_opened",
      summary: `PR #${createdPrNum} başarıyla açıldı (${prTitle} · ${headSha.slice(0, 8)}).`,
      prNumber: createdPrNum,
      prUrl: createdUrl,
      alsoAppendCaseTurn: true,
    });

    this.activeCaseKey = null;
    this.activeIssueNumber = null;
    return false;
  }

  private stopCaseWithoutPr(work: WorkCase, reason: string): void {
    this.skippedOrStoppedCount += 1;
    this.currentPhaseSummary = `#${work.identity.number}: ${reason}`;
    this.recordOperation({
      caseKey: work.identity.caseKey,
      repo: work.identity.repo,
      issueNumber: work.identity.number,
      issueTitle: work.identity.title,
      stage: "stopped",
      summary: reason,
      alsoAppendCaseTurn: true,
    });
    this.activeCaseKey = null;
    this.activeIssueNumber = null;
  }

  private async requestCleanCommitFollowup(work: WorkCase): Promise<boolean> {
    const launcherScript = this.resolveScriptPath("handoff-launcher.mjs");
    if (!launcherScript) return false;
    const statusPath = path.join(
      this.stateSourceRoot,
      "state",
      "handoffs",
      `session-issue-${work.identity.number}.json`,
    );
    let session: { handoffId?: string; requestId?: string; turnId?: string } | null = null;
    try {
      session = JSON.parse((await fs.readFile(statusPath, "utf8")).replace(/^\uFEFF/, ""));
    } catch {
      session = null;
    }
    const handoffId = session?.handoffId ?? work.ownership.activeOwner.handoffId;
    if (!handoffId) return false;

    const tmpPrompt = path.join(os.tmpdir(), `odak-auto-commit-${work.identity.number}-${randomUUID()}.txt`);
    const prompt = [
      `Çalışma dizininde commit edilmemiş değişikliklerin duruyor.`,
      `1. Oluşturduğun geçici scratch klasörlerini (ör. .issue-*) temizle.`,
      `2. İlgili testin geçtiğinden ve \`git diff --check\` çıktısının temiz olduğundan emin ol.`,
      `3. Değişikliklerini \`fix: ... (#${work.identity.number})\` başlığıyla TEK BİR TEMİZ GIT COMMIT olarak kaydet (uzak depoya push yapma).`,
    ].join("\n");
    await fs.writeFile(tmpPrompt, `${prompt}\n`, "utf8");
    try {
      const args = [
        launcherScript,
        "--mode",
        "continue",
        "--repo",
        work.identity.repo,
        "--issue",
        String(work.identity.number),
        "--expected-handoff-id",
        handoffId,
        ...(session?.requestId ? ["--expected-request-id", session.requestId] : []),
        ...(session?.turnId ? ["--expected-turn-id", session.turnId] : []),
        "--prompt-file",
        tmpPrompt,
      ];
      const { stdout } = await this.run(process.execPath, args, {
        cwd: this.stateSourceRoot,
        timeoutMs: 45_000,
      });
      const parsed = JSON.parse(stdout.trim() || "{}") as { ok?: boolean };
      if (!parsed.ok) return false;
      work.bridgeFacts.phase = "running";
      work.ownership.activeOwner.turnNumber = (work.ownership.activeOwner.turnNumber ?? 1) + 1;
      this.store.upsertCase(work);
      return true;
    } catch {
      return false;
    } finally {
      await fs.rm(tmpPrompt, { force: true }).catch(() => undefined);
    }
  }

  private async repairWorktreeGitdirForWindows(winWt: string): Promise<void> {
    const dotGit = path.join(winWt, ".git");
    try {
      const raw = (await fs.readFile(dotGit, "utf8")).trim();
      const m = /^gitdir:\s*(\/mnt\/[a-z]\/.+)$/i.exec(raw);
      if (m?.[1]) {
        const fixed = toNativeWinPath(m[1]).replace(/\\/g, "/");
        const tmp = `${dotGit}.auto-${randomUUID()}`;
        await fs.writeFile(tmp, `gitdir: ${fixed}\n`, "utf8");
        await fs.rename(tmp, dotGit);
      }
    } catch {
      // Non-fatal if already native Windows gitdir.
    }
  }

  private async resolveOwnedForkPushUrl(
    repoDir: string,
    viewerLogin: string,
  ): Promise<{ remoteUrl: string; forkSlug: string }> {
    const { stdout } = await this.run("git", ["-C", repoDir, "remote", "-v"], { timeoutMs: 10_000 });
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^(\S+)\s+(\S+)\s+\(push\)$/.exec(line.trim());
      if (!m) continue;
      const url = m[2]!;
      const slug = parseGithubSlugFromRemote(url);
      if (!slug) continue;
      const owner = slug.split("/")[0] ?? "";
      if (owner.toLowerCase() === viewerLogin.toLowerCase()) {
        return { remoteUrl: url, forkSlug: slug };
      }
    }
    throw new Error(`@${viewerLogin} hesabına ait push fork remote adresi bulunamadı.`);
  }

  private async updateSessionFilePublished(
    issueNumber: number,
    prNumber: number,
    prUrl: string,
    branchName: string,
    headSha: string,
  ): Promise<void> {
    const statusPath = path.join(
      this.stateSourceRoot,
      "state",
      "handoffs",
      `session-issue-${issueNumber}.json`,
    );
    try {
      const cur = JSON.parse((await fs.readFile(statusPath, "utf8")).replace(/^\uFEFF/, "")) as Record<
        string,
        unknown
      >;
      const updated = {
        ...cur,
        phase: "published",
        prNumber,
        prUrl,
        prState: "OPEN",
        prHeadRefName: branchName,
        prHeadSha: headSha,
        headSha,
        verificationState: "verified",
        updatedAt: new Date().toISOString(),
      };
      const tmp = `${statusPath}.tmp-${randomUUID()}`;
      await fs.writeFile(tmp, `${JSON.stringify(updated, null, 2)}\n`, "utf8");
      await fs.rename(tmp, statusPath);
    } catch {
      // Ignore if synthetic test did not create a legacy session file.
    }
  }
}

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { canonicalCaseKey } from "../../contracts/types.ts";

const execFileAsync = promisify(execFile);
const REPO_SLUG_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

export interface ActivePrRef {
  repo: string;
  number: number;
}

export interface LiveRadarSweepResult {
  ok: boolean;
  sweptAt: string;
  durationMs: number;
  repositoriesSwept: string[];
  openPrCount: number;
  closedOrMergedCount: number;
  terminalPrUpdates: Map<string, "merged" | "closed">;
  warning: string | null;
}

interface RadarConfigShape {
  viewerHandle?: string;
  repositories?: string[];
  focusTopic?: string;
}

async function readJsonSafe<T = unknown>(filePath: string): Promise<T | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw.replace(/^\uFEFF/, "")) as T;
  } catch {
    return null;
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  const serialized = typeof data === "string" ? data : `${JSON.stringify(data, null, 2)}\n`;
  await fs.writeFile(tmpPath, serialized, "utf8");
  await fs.rename(tmpPath, filePath);
}

/**
 * Self-contained live GitHub + Radar sweep coordinator for Odak Sahnesi.
 * Replaces the retired PowerShell `Start-BackgroundSweep` job so clicking "Yenile"
 * (or opening/polling the HUD) fetches fresh PR/CI/merge/review slices and watch state
 * directly from GitHub via read-only `gh` queries and bundled radar engines.
 */
export class LiveRadarSweepAdapter {
  readonly hudRoot: string;
  readonly stateRoot: string;
  private inFlightSweep: Promise<LiveRadarSweepResult> | null = null;
  private inFlightWatchSweep: Promise<void> | null = null;
  private lastSweptAt: string | null = null;
  private readonly customRunner?: (activePrs: ActivePrRef[]) => Promise<LiveRadarSweepResult>;

  constructor(opts: {
    hudRoot: string;
    stateSourceRoot?: string | null;
    customRunner?: (activePrs: ActivePrRef[]) => Promise<LiveRadarSweepResult>;
  }) {
    this.hudRoot = path.resolve(opts.hudRoot);
    this.stateRoot = opts.stateSourceRoot ? path.resolve(opts.stateSourceRoot) : this.hudRoot;
    this.customRunner = opts.customRunner;
  }

  isSweeping(): boolean {
    return this.inFlightSweep !== null;
  }

  async getLastSweptAt(): Promise<string | null> {
    if (this.lastSweptAt) return this.lastSweptAt;
    const latestSweep = await readJsonSafe<{ capturedAt?: string }>(
      path.join(this.stateRoot, "state", "latest-sweep.json"),
    );
    if (typeof latestSweep?.capturedAt === "string" && latestSweep.capturedAt) {
      this.lastSweptAt = latestSweep.capturedAt;
      return this.lastSweptAt;
    }
    const watchState = await readJsonSafe<{ updatedAt?: string }>(
      path.join(this.stateRoot, "state", "watch-state.json"),
    );
    if (typeof watchState?.updatedAt === "string" && watchState.updatedAt) {
      this.lastSweptAt = watchState.updatedAt;
      return this.lastSweptAt;
    }
    return null;
  }

  async runLiveSweep(activePrs: ActivePrRef[] = []): Promise<LiveRadarSweepResult> {
    if (this.inFlightSweep) {
      return await this.inFlightSweep;
    }
    const p = this.customRunner
      ? this.customRunner(activePrs)
      : this.executeLiveSweepInternal(activePrs);
    this.inFlightSweep = p;
    try {
      const res = await p;
      this.lastSweptAt = res.sweptAt;
      return res;
    } finally {
      if (this.inFlightSweep === p) {
        this.inFlightSweep = null;
      }
    }
  }

  private resolveScript(scriptName: string): string | null {
    const candidates = [
      path.join(this.hudRoot, "scripts", scriptName),
      path.join(this.stateRoot, "scripts", scriptName),
      path.resolve(
        this.hudRoot,
        "..",
        "..",
        "templates",
        "pr-review-radar",
        "workspace",
        "scripts",
        scriptName,
      ),
    ];
    for (const c of candidates) {
      if (existsSync(c)) return c;
    }
    return null;
  }

  private async runGhJsonArray(args: string[], timeoutMs = 25_000): Promise<unknown[] | null> {
    const { stdout } = await execFileAsync("gh", args, {
      cwd: this.stateRoot,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    const parsed = JSON.parse(stdout.trim() || "[]") as unknown;
    return Array.isArray(parsed) ? parsed : null;
  }

  private async runNodeScript(
    scriptPath: string,
    args: string[],
    timeoutMs = 25_000,
  ): Promise<void> {
    await execFileAsync(process.execPath, [scriptPath, ...args], {
      cwd: this.stateRoot,
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      env: {
        ...process.env,
        OPENCLAW_RADAR_WORKSPACE: this.stateRoot,
      },
    });
  }

  private async queryTerminalStatesForMissingPrs(
    repo: string,
    missingNumbers: number[],
  ): Promise<Map<string, "merged" | "closed">> {
    const terminal = new Map<string, "merged" | "closed">();
    const match = REPO_SLUG_RE.exec(repo);
    if (!match || missingNumbers.length === 0) return terminal;
    const [, owner, name] = match;
    const uniqueNums = [...new Set(missingNumbers.filter((n) => Number.isSafeInteger(n) && n > 0))].slice(
      0,
      30,
    );
    if (uniqueNums.length === 0) return terminal;

    const selections = uniqueNums
      .map((num) => `p${num}: pullRequest(number: ${num}) { number state mergedAt closedAt }`)
      .join(" ");
    const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${selections} } }`;

    try {
      const { stdout } = await execFileAsync(
        "gh",
        ["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `query=${query}`],
        {
          cwd: this.stateRoot,
          timeout: 15_000,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        },
      );
      const parsed = JSON.parse(stdout) as {
        data?: {
          repository?: Record<string, { number?: number; state?: string } | null>;
        };
      };
      const repoNode = parsed?.data?.repository ?? {};
      for (const node of Object.values(repoNode)) {
        if (!node || typeof node.number !== "number") continue;
        const st = String(node.state ?? "").toUpperCase();
        if (st === "MERGED") {
          terminal.set(canonicalCaseKey(repo.toLowerCase(), node.number), "merged");
        } else if (st === "CLOSED") {
          terminal.set(canonicalCaseKey(repo.toLowerCase(), node.number), "closed");
        }
      }
    } catch {
      // Non-fatal if offline or GraphQL rate-limited.
    }
    return terminal;
  }

  private async executeLiveSweepInternal(
    activePrs: ActivePrRef[],
  ): Promise<LiveRadarSweepResult> {
    const t0 = Date.now();
    const stateDir = path.join(this.stateRoot, "state");
    const configPath = path.join(stateDir, "config.json");
    const cursorsPath = path.join(stateDir, "cursors.json");
    await fs.mkdir(stateDir, { recursive: true });

    if (!existsSync(cursorsPath)) {
      await writeJsonAtomic(cursorsPath, { version: 1, updatedAt: null, items: {} });
    }

    const cfg = (await readJsonSafe<RadarConfigShape>(configPath)) ?? {};
    const viewer = String(cfg.viewerHandle ?? "").trim();
    const repositories = (
      Array.isArray(cfg.repositories) && cfg.repositories.length > 0
        ? cfg.repositories
        : ["openclaw/openclaw"]
    ).filter((r) => REPO_SLUG_RE.test(String(r ?? "").trim()));

    if (!viewer) {
      throw Object.assign(
        new Error("state/config.json içinde viewerHandle tanımlı değil; GitHub taraması yapılamadı."),
        { code: "RADAR_CONFIG_MISSING_VIEWER" },
      );
    }

    const resolveMergeScript = this.resolveScript("resolve-mergeability.mjs");
    const prEngineScript = this.resolveScript("pr-radar-engine.mjs");
    const watchEngineScript = this.resolveScript("watch-and-vet-engine.mjs");

    const sliceArgs: string[] = [];
    const terminalPrUpdates = new Map<string, "merged" | "closed">();
    const warnings: string[] = [];
    let totalOpenObserved = 0;

    for (let idx = 0; idx < repositories.length; idx += 1) {
      const repo = repositories[idx]!.trim();
      const slug = repo.replace(/\//g, "__");
      const authoredRel = `state/${slug}-authored.json`;
      const coauthoredRel = `state/${slug}-coauthored.json`;
      const reviewsRel = `state/${slug}-reviews.json`;
      const recentRel = `state/${slug}-recent.json`;
      const focusRel = `state/${slug}-focus.json`;
      const mergeabilityRel = `state/${slug}-mergeability.json`;

      const [authoredList, coauthoredList, reviewsList, recentList] = await Promise.all([
        this.runGhJsonArray([
          "pr",
          "list",
          "--repo",
          repo,
          "--author",
          viewer,
          "--state",
          "open",
          "--limit",
          "25",
          "--json",
          "number,title,url,isDraft,author,headRefName,headRefOid,mergeable,mergeStateStatus,reviewDecision,labels,statusCheckRollup,updatedAt,createdAt",
        ]),
        this.runGhJsonArray([
          "pr",
          "list",
          "--repo",
          repo,
          "--search",
          `${viewer} -author:${viewer}`,
          "--state",
          "open",
          "--limit",
          "25",
          "--json",
          "number,title,url,isDraft,author,headRefName,headRefOid,mergeable,mergeStateStatus,reviewDecision,labels,commits,statusCheckRollup,updatedAt,createdAt",
        ]),
        this.runGhJsonArray([
          "pr",
          "list",
          "--repo",
          repo,
          "--search",
          `review-requested:${viewer}`,
          "--state",
          "open",
          "--limit",
          "25",
          "--json",
          "number,title,url,isDraft,author,headRefName,headRefOid,mergeable,mergeStateStatus,reviewDecision,reviewRequests,labels,statusCheckRollup,updatedAt,createdAt",
        ]),
        this.runGhJsonArray([
          "pr",
          "list",
          "--repo",
          repo,
          "--state",
          "open",
          "--limit",
          "25",
          "--json",
          "number,title,url,isDraft,author,headRefName,headRefOid,labels,files,updatedAt,createdAt",
        ]),
      ]);

      const openNumsInRepo = new Set<number>();
      for (const [rel, arr] of [
        [authoredRel, authoredList],
        [coauthoredRel, coauthoredList],
        [reviewsRel, reviewsList],
        [recentRel, recentList],
      ] as const) {
        if (arr !== null) {
          await writeJsonAtomic(path.join(this.stateRoot, rel), arr);
          if (rel !== recentRel) {
            for (const item of arr) {
              const n = Number((item as { number?: unknown })?.number ?? 0);
              if (Number.isSafeInteger(n) && n > 0) openNumsInRepo.add(n);
            }
          }
        }
      }
      totalOpenObserved += openNumsInRepo.size;

      if (cfg.focusTopic && idx === 0) {
        try {
          const focusList = await this.runGhJsonArray(
            [
              "search",
              "prs",
              "--repo",
              repo,
              "--state",
              "open",
              cfg.focusTopic,
              "--limit",
              "20",
              "--json",
              "number,title,url,isDraft,author,labels,updatedAt,createdAt",
            ],
            15_000,
          );
          if (focusList !== null) {
            await writeJsonAtomic(path.join(this.stateRoot, focusRel), focusList);
          }
        } catch {
          // Optional focus slice search failure is non-fatal.
        }
      }

      if (resolveMergeScript) {
        try {
          await this.runNodeScript(
            resolveMergeScript,
            [
              "--repo",
              repo,
              "--slice",
              authoredRel,
              "--slice",
              coauthoredRel,
              "--slice",
              reviewsRel,
              "--out",
              mergeabilityRel,
            ],
            20_000,
          );
        } catch (err) {
          warnings.push(`mergeability(${repo}): ${(err as Error).message}`);
        }
      }

      for (const rel of [authoredRel, coauthoredRel, reviewsRel, recentRel, mergeabilityRel, focusRel]) {
        if (existsSync(path.join(this.stateRoot, rel))) {
          sliceArgs.push("--slice", `${repo}=${rel}`);
        }
      }

      // Check active SQLite PRs for this repo that vanished from open slices (merged or closed on GitHub!)
      const missingActiveNums = activePrs
        .filter((p) => p.repo.toLowerCase() === repo.toLowerCase() && !openNumsInRepo.has(p.number))
        .map((p) => p.number);
      if (missingActiveNums.length > 0) {
        const resolvedTerminals = await this.queryTerminalStatesForMissingPrs(repo, missingActiveNums);
        for (const [k, st] of resolvedTerminals) {
          terminalPrUpdates.set(k, st);
        }
      }
    }

    if (prEngineScript && sliceArgs.length > 0) {
      try {
        await this.runNodeScript(
          prEngineScript,
          [
            "--mode",
            "score",
            ...sliceArgs,
            "--save-sweep",
            "--input",
            "state/latest-sweep.json",
            "--config",
            "state/config.json",
            "--cursors",
            "state/cursors.json",
            "--json",
          ],
          15_000,
        );
      } catch (err) {
        warnings.push(`pr-radar-engine: ${(err as Error).message}`);
      }
    }

    if (watchEngineScript && !this.inFlightWatchSweep) {
      const watchPromise = this.runNodeScript(
        watchEngineScript,
        ["--mode", "sweep", "--lang", "tr", "--json"],
        60_000,
      )
        .catch(() => {
          // Background candidate-issue vetting timeout/rate-limit never blocks PR slice refresh
        })
        .finally(() => {
          if (this.inFlightWatchSweep === watchPromise) {
            this.inFlightWatchSweep = null;
          }
        });
      this.inFlightWatchSweep = watchPromise;
    }

    const sweptAt = new Date().toISOString();
    return {
      ok: true,
      sweptAt,
      durationMs: Date.now() - t0,
      repositoriesSwept: repositories,
      openPrCount: totalOpenObserved,
      closedOrMergedCount: terminalPrUpdates.size,
      terminalPrUpdates,
      warning: warnings.length > 0 ? warnings.join(" | ") : null,
    };
  }
}

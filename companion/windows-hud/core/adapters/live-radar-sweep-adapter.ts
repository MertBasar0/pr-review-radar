import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { canonicalCaseKey } from "../../contracts/types.ts";
import { isBotLogin, isClaimComment } from "../../scripts/claim-signals.mjs";

const execFileAsync = promisify(execFile);
const REPO_SLUG_RE = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/;

export interface ActivePrRef {
  repo: string;
  number: number;
}

export interface ActiveIssueRef {
  repo: string;
  number: number;
}

export interface LiveGithubNodeFact {
  number: number;
  typename: "Issue" | "PullRequest";
  state: "OPEN" | "CLOSED" | "MERGED";
  title?: string;
  updatedAt?: string;
  commentsCount?: number;
  labels?: string[];
  isDraft?: boolean;
  hasOpenLinkedPr?: boolean;
  claimedByForeign?: string | null;
}

const BLOCKED_CANDIDATE_LABELS = new Set([
  "clawsweeper:no-new-fix-pr",
  "clawsweeper:linked-pr-open",
  "clawsweeper:needs-product-decision",
  "clawsweeper:needs-info",
  "clawsweeper:needs-security-review",
  "clawsweeper:needs-live-repro",
]);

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
  private readonly customRunner?: (
    activePrs: ActivePrRef[],
    activeIssues: ActiveIssueRef[],
  ) => Promise<LiveRadarSweepResult>;

  constructor(opts: {
    hudRoot: string;
    stateSourceRoot?: string | null;
    customRunner?: (
      activePrs: ActivePrRef[],
      activeIssues: ActiveIssueRef[],
    ) => Promise<LiveRadarSweepResult>;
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

  async runLiveSweep(
    activePrs: ActivePrRef[] = [],
    activeIssues: ActiveIssueRef[] = [],
  ): Promise<LiveRadarSweepResult> {
    if (this.inFlightSweep) {
      return await this.inFlightSweep;
    }
    const p = this.customRunner
      ? this.customRunner(activePrs, activeIssues)
      : this.executeLiveSweepInternal(activePrs, activeIssues);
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

  private async queryLiveIssueOrPrFacts(
    repo: string,
    numbers: number[],
    viewerHandle = "",
  ): Promise<Map<number, LiveGithubNodeFact | null>> {
    const out = new Map<number, LiveGithubNodeFact | null>();
    const match = REPO_SLUG_RE.exec(repo);
    if (!match || numbers.length === 0) return out;
    const [, owner, name] = match;
    const normViewer = viewerHandle.trim().replace(/^@/, "").toLowerCase();
    const uniqueNums = [...new Set(numbers.filter((n) => Number.isSafeInteger(n) && n > 0))];
    if (uniqueNums.length === 0) return out;

    for (let offset = 0; offset < uniqueNums.length; offset += 25) {
      const chunk = uniqueNums.slice(offset, offset + 25);
      const selections = chunk
        .map(
          (num) =>
            `n${num}: issueOrPullRequest(number: ${num}) { __typename ... on Issue { number state title updatedAt assignees(first: 5) { nodes { login } } comments(last: 10) { totalCount nodes { author { login } body createdAt } } labels(first: 20) { nodes { name } } timelineItems(last: 15, itemTypes: [CROSS_REFERENCED_EVENT, CONNECTED_EVENT]) { nodes { ... on CrossReferencedEvent { source { __typename ... on PullRequest { number state author { login } } } } ... on ConnectedEvent { subject { __typename ... on PullRequest { number state author { login } } } } } } } ... on PullRequest { number state isDraft title updatedAt } }`,
        )
        .join(" ");
      const query = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${selections} } }`;
      try {
        const { stdout } = await execFileAsync(
          "gh",
          ["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`, "-f", `query=${query}`],
          {
            cwd: this.stateRoot,
            timeout: 18_000,
            maxBuffer: 8 * 1024 * 1024,
            windowsHide: true,
          },
        );
        const parsed = JSON.parse(stdout) as {
          data?: {
            repository?: Record<
              string,
              {
                __typename?: string;
                number?: number;
                state?: string;
                title?: string;
                updatedAt?: string;
                isDraft?: boolean;
                assignees?: { nodes?: Array<{ login?: string } | null> };
                comments?: {
                  totalCount?: number;
                  nodes?: Array<{ author?: { login?: string }; body?: string; createdAt?: string } | null>;
                };
                labels?: { nodes?: Array<{ name?: string } | null> };
                timelineItems?: {
                  nodes?: Array<{
                    source?: { __typename?: string; number?: number; state?: string; author?: { login?: string } };
                    subject?: { __typename?: string; number?: number; state?: string; author?: { login?: string } };
                  } | null>;
                };
              } | null
            >;
          };
        };
        const repoNode = parsed?.data?.repository ?? {};
        for (const num of chunk) {
          const node = repoNode[`n${num}`];
          if (!node || typeof node.number !== "number") {
            out.set(num, null);
            continue;
          }
          const st = String(node.state ?? "").toUpperCase();
          const normState: "OPEN" | "CLOSED" | "MERGED" =
            st === "MERGED" ? "MERGED" : st === "CLOSED" ? "CLOSED" : "OPEN";
          const labels = (node.labels?.nodes ?? [])
            .map((l) => (typeof l?.name === "string" ? l.name.trim() : ""))
            .filter(Boolean);

          let claimedByForeign: string | null = null;
          for (const a of node.assignees?.nodes ?? []) {
            const login = String(a?.login ?? "").trim();
            if (login && login.toLowerCase() !== normViewer) {
              claimedByForeign = login;
              break;
            }
          }
          if (!claimedByForeign) {
            const activeClaimWindowMs = 14 * 24 * 60 * 60 * 1000;
            const nowMs = Date.now();
            for (const c of node.comments?.nodes ?? []) {
              const login = String(c?.author?.login ?? "").trim();
              const createdMs = c?.createdAt ? Date.parse(c.createdAt) : NaN;
              const isStale =
                Number.isFinite(createdMs) && nowMs - createdMs > activeClaimWindowMs;
              if (
                login &&
                !isStale &&
                login.toLowerCase() !== normViewer &&
                !isBotLogin(login) &&
                isClaimComment(c?.body ?? "")
              ) {
                claimedByForeign = login;
                break;
              }
            }
          }

          let hasOpenLinkedPr = false;
          for (const ti of node.timelineItems?.nodes ?? []) {
            const pr =
              ti?.source?.__typename === "PullRequest"
                ? ti.source
                : ti?.subject?.__typename === "PullRequest"
                  ? ti.subject
                  : null;
            if (pr && String(pr.state ?? "").toUpperCase() === "OPEN") {
              hasOpenLinkedPr = true;
              break;
            }
          }
          if (hasOpenLinkedPr && !labels.some((l) => l.toLowerCase() === "clawsweeper:linked-pr-open")) {
            labels.push("clawsweeper:linked-pr-open");
          }

          out.set(num, {
            number: node.number,
            typename: node.__typename === "PullRequest" ? "PullRequest" : "Issue",
            state: normState,
            ...(typeof node.title === "string" ? { title: node.title } : {}),
            ...(typeof node.updatedAt === "string" ? { updatedAt: node.updatedAt } : {}),
            ...(typeof node.comments?.totalCount === "number"
              ? { commentsCount: node.comments.totalCount }
              : {}),
            ...(labels.length > 0 ? { labels } : {}),
            ...(typeof node.isDraft === "boolean" ? { isDraft: node.isDraft } : {}),
            hasOpenLinkedPr,
            claimedByForeign,
          });
        }
      } catch {
        // Non-fatal if offline or GraphQL rate-limited.
      }
    }

    return out;
  }

  /**
   * Deterministic pruning & live update of `surface-brief.json` and `watch-report.json`
   * against fresh GitHub `issueOrPullRequest` facts so closed issues immediately vanish
   * from Yüzey Keşfi (`openIssues`, `contributionOpportunities`, `openPrs`, `activeCandidates`).
   */
  async reconcileIssuesAndDiscoveryState(opts: {
    defaultRepo: string;
    viewerHandle?: string;
    activeIssues: ActiveIssueRef[];
    sweptAt: string;
    terminalUpdates: Map<string, "merged" | "closed">;
    injectedFactsByRepo?: ReadonlyMap<string, ReadonlyMap<number, LiveGithubNodeFact | null>>;
  }): Promise<void> {
    const stateDir = path.join(this.stateRoot, "state");
    const briefPath = path.join(stateDir, "surface-brief.json");
    const reportPath = path.join(stateDir, "watch-report.json");

    const [briefRaw, reportRaw] = await Promise.all([
      readJsonSafe<Record<string, unknown>>(briefPath),
      readJsonSafe<Record<string, unknown>>(reportPath),
    ]);

    const numsByRepo = new Map<string, Set<number>>();
    const addNum = (repoRaw: string, numRaw: unknown) => {
      const repo = repoRaw.trim().toLowerCase();
      const num = Number(numRaw);
      if (!REPO_SLUG_RE.test(repo) || !Number.isSafeInteger(num) || num <= 0) return;
      let set = numsByRepo.get(repo);
      if (!set) {
        set = new Set<number>();
        numsByRepo.set(repo, set);
      }
      set.add(num);
    };

    for (const iss of opts.activeIssues) {
      addNum(iss.repo, iss.number);
    }

    const briefRepo =
      (typeof briefRaw?.repo === "string" && REPO_SLUG_RE.test(briefRaw.repo.trim())
        ? briefRaw.repo.trim()
        : opts.defaultRepo
      ).toLowerCase();

    if (briefRaw && typeof briefRaw === "object") {
      for (const item of Array.isArray(briefRaw.openIssues) ? briefRaw.openIssues : []) {
        addNum(briefRepo, (item as { number?: unknown })?.number);
      }
      for (const item of Array.isArray(briefRaw.openPrs) ? briefRaw.openPrs : []) {
        addNum(briefRepo, (item as { number?: unknown })?.number);
      }
      for (const opp of Array.isArray(briefRaw.contributionOpportunities)
        ? briefRaw.contributionOpportunities
        : []) {
        const refs = Array.isArray((opp as { refs?: unknown })?.refs)
          ? ((opp as { refs: unknown[] }).refs ?? [])
          : [];
        for (const r of refs) {
          const m = /#?(\d{2,7})\b/.exec(String(r ?? ""));
          if (m?.[1]) addNum(briefRepo, Number(m[1]));
        }
      }
    }

    const reportRepo =
      (typeof reportRaw?.repo === "string" && REPO_SLUG_RE.test(reportRaw.repo.trim())
        ? reportRaw.repo.trim()
        : opts.defaultRepo
      ).toLowerCase();

    if (reportRaw && typeof reportRaw === "object") {
      for (const cand of Array.isArray(reportRaw.activeCandidates)
        ? reportRaw.activeCandidates
        : []) {
        const cRepo =
          typeof (cand as { repo?: unknown })?.repo === "string"
            ? String((cand as { repo: string }).repo)
            : reportRepo;
        addNum(cRepo, (cand as { number?: unknown })?.number);
      }
    }

    const factsByRepo = new Map<string, ReadonlyMap<number, LiveGithubNodeFact | null>>();
    for (const [repo, set] of numsByRepo) {
      const injected = opts.injectedFactsByRepo?.get(repo);
      if (injected) {
        factsByRepo.set(repo, injected);
      } else {
        factsByRepo.set(repo, await this.queryLiveIssueOrPrFacts(repo, [...set], opts.viewerHandle ?? ""));
      }
    }

    // 1. Archive active SQLite `issue_work` cases whose GitHub issue is CLOSED / MERGED
    for (const iss of opts.activeIssues) {
      const repo = iss.repo.trim().toLowerCase();
      const repoFacts = factsByRepo.get(repo);
      if (!repoFacts || !repoFacts.has(iss.number)) continue;
      const fact = repoFacts.get(iss.number);
      if (!fact || fact.state === "CLOSED") {
        opts.terminalUpdates.set(canonicalCaseKey(repo, iss.number), "closed");
      } else if (fact.state === "MERGED") {
        opts.terminalUpdates.set(canonicalCaseKey(repo, iss.number), "merged");
      }
    }

    // 2. Prune closed items and refresh live labels/comments in `state/surface-brief.json`
    const briefFacts = factsByRepo.get(briefRepo);
    if (briefRaw && typeof briefRaw === "object" && briefFacts && briefFacts.size > 0) {
      const prevOpenIssues = Array.isArray(briefRaw.openIssues) ? briefRaw.openIssues : [];
      const nextOpenIssues: Record<string, unknown>[] = [];
      for (const raw of prevOpenIssues) {
        if (!raw || typeof raw !== "object") continue;
        const item = { ...(raw as Record<string, unknown>) };
        const num = Number(item.number ?? 0);
        if (briefFacts.has(num)) {
          const fact = briefFacts.get(num);
          if (!fact || fact.state !== "OPEN") {
            continue;
          }
          if (fact.title) item.untrustedTitle = fact.title;
          if (fact.updatedAt) item.updatedAt = fact.updatedAt;
          if (typeof fact.commentsCount === "number") item.commentsCount = fact.commentsCount;
          if (fact.labels) item.labels = fact.labels;
          item.state = "OPEN";
        }
        nextOpenIssues.push(item);
      }

      const prevOpenPrs = Array.isArray(briefRaw.openPrs) ? briefRaw.openPrs : [];
      const nextOpenPrs: Record<string, unknown>[] = [];
      for (const raw of prevOpenPrs) {
        if (!raw || typeof raw !== "object") continue;
        const item = { ...(raw as Record<string, unknown>) };
        const num = Number(item.number ?? 0);
        if (briefFacts.has(num)) {
          const fact = briefFacts.get(num);
          if (!fact || fact.state !== "OPEN") {
            continue;
          }
          if (fact.title) item.untrustedTitle = fact.title;
          if (fact.updatedAt) item.updatedAt = fact.updatedAt;
          if (typeof fact.isDraft === "boolean") item.isDraft = fact.isDraft;
        }
        nextOpenPrs.push(item);
      }

      const prevOpps = Array.isArray(briefRaw.contributionOpportunities)
        ? briefRaw.contributionOpportunities
        : [];
      const nextOpps: Record<string, unknown>[] = [];
      for (const raw of prevOpps) {
        if (!raw || typeof raw !== "object") continue;
        const opp = { ...(raw as Record<string, unknown>) };
        const rawRefs = Array.isArray(opp.refs) ? opp.refs.map((r) => String(r ?? "")) : [];
        if (rawRefs.length === 0) {
          nextOpps.push(opp);
          continue;
        }
        const survivingRefs: string[] = [];
        let hadKnownNumericRef = false;
        for (const ref of rawRefs) {
          const m = /#?(\d{2,7})\b/.exec(ref);
          if (!m?.[1]) {
            survivingRefs.push(ref);
            continue;
          }
          const num = Number(m[1]);
          if (!briefFacts.has(num)) {
            survivingRefs.push(ref);
            continue;
          }
          hadKnownNumericRef = true;
          const fact = briefFacts.get(num);
          if (fact && fact.state === "OPEN") {
            survivingRefs.push(ref);
          }
        }
        if (hadKnownNumericRef && survivingRefs.length === 0) {
          continue;
        }
        opp.refs = survivingRefs;
        nextOpps.push(opp);
      }

      const prevCounts =
        briefRaw.counts && typeof briefRaw.counts === "object"
          ? (briefRaw.counts as Record<string, unknown>)
          : {};
      const updatedBrief = {
        ...briefRaw,
        verifiedAt: opts.sweptAt,
        counts: {
          ...prevCounts,
          openPrs: nextOpenPrs.length,
          openIssues: nextOpenIssues.length,
        },
        openPrs: nextOpenPrs,
        openIssues: nextOpenIssues,
        contributionOpportunities: nextOpps,
      };
      await writeJsonAtomic(briefPath, updatedBrief);
    }

    // 3. Synchronously prune closed or newly blocked-label candidates from `state/watch-report.json`
    if (reportRaw && typeof reportRaw === "object" && Array.isArray(reportRaw.activeCandidates)) {
      let changed = false;
      const nextCandidates: Record<string, unknown>[] = [];
      for (const raw of reportRaw.activeCandidates) {
        if (!raw || typeof raw !== "object") continue;
        const cand = { ...(raw as Record<string, unknown>) };
        const cRepo = (
          typeof cand.repo === "string" && REPO_SLUG_RE.test(cand.repo.trim())
            ? cand.repo.trim()
            : reportRepo
        ).toLowerCase();
        const num = Number(cand.number ?? 0);
        const repoFacts = factsByRepo.get(cRepo);
        if (repoFacts && repoFacts.has(num)) {
          const fact = repoFacts.get(num);
          if (!fact || fact.state !== "OPEN") {
            changed = true;
            continue;
          }
          const liveLabels = fact.labels ?? [];
          if (
            fact.hasOpenLinkedPr ||
            Boolean(fact.claimedByForeign) ||
            liveLabels.some((l) => BLOCKED_CANDIDATE_LABELS.has(l.toLowerCase()))
          ) {
            changed = true;
            continue;
          }
          if (fact.title) cand.untrustedTitle = fact.title;
          if (liveLabels.length > 0) cand.labels = liveLabels;
        }
        nextCandidates.push(cand);
      }
      if (changed || reportRaw.capturedAt !== opts.sweptAt) {
        await writeJsonAtomic(reportPath, {
          ...reportRaw,
          capturedAt: opts.sweptAt,
          activeCandidates: nextCandidates,
        });
      }
    }
  }

  private async executeLiveSweepInternal(
    activePrs: ActivePrRef[],
    activeIssues: ActiveIssueRef[] = [],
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

      const [authoredList, coauthoredList, reviewsList, recentList, approvalHeads] = await Promise.all([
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
        // A missing API permission or a partial page is not evidence of approval.
        this.runGhJsonArray(["api", `repos/${repo}/actions/runs?status=action_required&per_page=100`,
          "--jq", "[.workflow_runs[] | select(.event == \"pull_request\") | .head_sha]"], 6000).catch(() => null),
      ]);
      for (const pr of [...(authoredList ?? []), ...(coauthoredList ?? [])] as Record<string, unknown>[]) {
        if (pr?.headRefOid && approvalHeads) {
          pr.waitingApprovalRuns = approvalHeads.filter(sha => sha === pr.headRefOid).length;
        }
      }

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

    if (this.inFlightWatchSweep) {
      await Promise.race([
        this.inFlightWatchSweep,
        new Promise<void>((resolve) => setTimeout(resolve, 8_000)),
      ]);
    }

    const sweptAt = new Date().toISOString();
    await this.reconcileIssuesAndDiscoveryState({
      defaultRepo: repositories[0] ?? "openclaw/openclaw",
      viewerHandle: viewer,
      activeIssues,
      sweptAt,
      terminalUpdates: terminalPrUpdates,
    });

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

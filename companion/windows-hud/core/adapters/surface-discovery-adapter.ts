import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  CandidateIssueView,
  SurfaceDiscoverySnapshot,
  SurfaceOpenIssueView,
  SurfaceOpportunityView,
} from "../../contracts/types.ts";

type JsonObject = Record<string, unknown>;

function asObj(val: unknown): JsonObject | null {
  return typeof val === "object" && val !== null && !Array.isArray(val)
    ? (val as JsonObject)
    : null;
}

function asStr(val: unknown): string | null {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function asNum(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return Math.trunc(val);
  if (typeof val === "string" && val.trim()) {
    const n = Number(val.trim());
    return Number.isFinite(n) ? Math.trunc(n) : null;
  }
  return null;
}

async function readJsonSafe(filePath: string): Promise<unknown> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    return null;
  }
}

export interface SurfaceDiscoveryOptions {
  hudRoot: string;
  stateSourceRoot?: string | null;
}

/**
 * Reads `surface-brief.json` (target surface opportunities + open surface issues) and
 * `watch-report.json` (`activeCandidates` — 5-gate vetted clean candidate issues), and runs
 * background `scripts/surface-focus-runner.mjs` analysis jobs when triggered by the operator.
 */
export class SurfaceDiscoveryAdapter {
  readonly hudRoot: string;
  readonly stateSourceRoot: string;

  private analysisRunning = false;
  private analysisTopic: string | null = null;
  private analysisError: string | null = null;

  constructor(opts: SurfaceDiscoveryOptions) {
    this.hudRoot = opts.hudRoot;
    this.stateSourceRoot = opts.stateSourceRoot ?? opts.hudRoot;
  }

  isRunning(): boolean {
    return this.analysisRunning;
  }

  async readSnapshot(): Promise<SurfaceDiscoverySnapshot> {
    const stateDir = path.join(this.stateSourceRoot, "state");
    const [rawBrief, rawReport, rawCfg] = await Promise.all([
      readJsonSafe(path.join(stateDir, "surface-brief.json")),
      readJsonSafe(path.join(stateDir, "watch-report.json")),
      readJsonSafe(path.join(stateDir, "config.json")),
    ]);

    const cfgObj = asObj(rawCfg);
    const defaultRepo =
      asStr(asObj(cfgObj?.watch)?.repo) ??
      (Array.isArray(cfgObj?.repositories) ? asStr(cfgObj?.repositories[0]) : null) ??
      "openclaw/openclaw";

    const briefObj = asObj(rawBrief);
    let brief: SurfaceDiscoverySnapshot["brief"] = null;
    if (briefObj && briefObj.ok !== false && (asStr(briefObj.title) || asStr(briefObj.topic))) {
      const repo = asStr(briefObj.repo) ?? defaultRepo;
      const countsObj = asObj(briefObj.counts);

      const opportunities: SurfaceOpportunityView[] = [];
      for (const rawOpp of Array.isArray(briefObj.contributionOpportunities)
        ? briefObj.contributionOpportunities
        : []) {
        const opp = asObj(rawOpp);
        const title = asStr(opp?.title);
        if (!opp || !title) continue;
        const refs = (Array.isArray(opp.refs) ? opp.refs : [])
          .map((r) => asStr(r))
          .filter((r): r is string => Boolean(r));
        let primaryIssueNumber: number | null = null;
        for (const ref of refs) {
          const m = /#?(\d{2,7})\b/.exec(ref);
          if (m?.[1]) {
            primaryIssueNumber = Number(m[1]);
            break;
          }
        }
        opportunities.push({
          title,
          detail: asStr(opp.detail) ?? "",
          refs,
          primaryIssueNumber,
        });
      }

      const openIssues: SurfaceOpenIssueView[] = [];
      for (const rawIss of Array.isArray(briefObj.openIssues) ? briefObj.openIssues : []) {
        const iss = asObj(rawIss);
        const num = asNum(iss?.number);
        const title = asStr(iss?.untrustedTitle) ?? asStr(iss?.title);
        if (!iss || !num || !title) continue;
        const explicitState = asStr(iss.state);
        if (explicitState && explicitState.toUpperCase() !== "OPEN") continue;
        const labels = (Array.isArray(iss.labels) ? iss.labels : [])
          .map((l) => asStr(l))
          .filter((l): l is string => Boolean(l));
        const priority = labels.find((l) => /^P[0-3]$/i.test(l)) ?? null;
        const ratingLabel = labels.find((l) => l.startsWith("issue-rating:")) ?? null;
        const rating = ratingLabel ? ratingLabel.replace(/^issue-rating:\s*/i, "").trim() : null;
        const noNewFixPr = labels.some((l) => l.toLowerCase() === "clawsweeper:no-new-fix-pr");
        const linkedPrOpen = labels.some((l) => l.toLowerCase() === "clawsweeper:linked-pr-open");
        openIssues.push({
          number: num,
          title,
          author: asStr(iss.author),
          commentsCount: asNum(iss.commentsCount) ?? 0,
          labels,
          priority,
          rating,
          noNewFixPr,
          linkedPrOpen,
          updatedAt: asStr(iss.updatedAt),
          url: asStr(iss.url) ?? `https://github.com/${repo}/issues/${num}`,
        });
      }

      const activeDevelopers: Array<{ handle: string; stats: string; roleSummary: string }> = [];
      for (const rawDev of Array.isArray(briefObj.activeDevelopers)
        ? briefObj.activeDevelopers
        : []) {
        const dev = asObj(rawDev);
        const handle = asStr(dev?.handle);
        if (!dev || !handle) continue;
        activeDevelopers.push({
          handle,
          stats: asStr(dev.stats) ?? "",
          roleSummary: asStr(dev.roleSummary) ?? "",
        });
      }

      const generatedAt = asStr(briefObj.generatedAt) ?? new Date().toISOString();
      brief = {
        topic: asStr(briefObj.topic) ?? "",
        title: asStr(briefObj.title) ?? asStr(briefObj.topic) ?? "Odak Yüzeyi",
        repo,
        generatedAt,
        verifiedAt: asStr(briefObj.verifiedAt) ?? generatedAt,
        generatedBy: asStr(briefObj.generatedBy) ?? "openclaw",
        counts: {
          mergedPrsSampled: asNum(countsObj?.mergedPrsSampled) ?? 0,
          openPrs: asNum(countsObj?.openPrs) ?? 0,
          openIssues: openIssues.length,
          localMatchedFiles: asNum(countsObj?.localMatchedFiles) ?? 0,
        },
        statusCommentary: asStr(briefObj.statusCommentary) ?? "",
        watchedPaths: (Array.isArray(briefObj.watchedPaths) ? briefObj.watchedPaths : [])
          .map((p) => asStr(p))
          .filter((p): p is string => Boolean(p)),
        opportunities,
        openIssues,
        activeDevelopers,
      };
    }

    const reportObj = asObj(rawReport);
    const candidates: CandidateIssueView[] = [];
    for (const rawCand of Array.isArray(reportObj?.activeCandidates)
      ? reportObj!.activeCandidates
      : []) {
      const c = asObj(rawCand);
      const num = asNum(c?.number);
      const title = asStr(c?.untrustedTitle) ?? asStr(c?.title);
      if (!c || !num || !title) continue;
      const explicitState = asStr(c.state);
      if (explicitState && explicitState.toUpperCase() !== "OPEN") continue;
      const repo = asStr(c.repo) ?? asStr(reportObj?.repo) ?? defaultRepo;
      candidates.push({
        number: num,
        repo,
        title,
        priorityFocus: Boolean(c.priorityFocus),
        priority: asStr(c.priority),
        issueRating: asStr(c.issueRating)?.replace(/^issue-rating:\s*/i, "") ?? null,
        impactLabels: (Array.isArray(c.impactLabels) ? c.impactLabels : [])
          .map((x) => asStr(x))
          .filter((x): x is string => Boolean(x)),
        extractedPaths: (Array.isArray(c.extractedPaths) ? c.extractedPaths : [])
          .map((x) => asStr(x))
          .filter((x): x is string => Boolean(x)),
        url: asStr(c.url) ?? `https://github.com/${repo}/issues/${num}`,
      });
    }

    return {
      brief,
      candidates,
      candidatesCapturedAt: asStr(reportObj?.capturedAt),
      analysisRunning: this.analysisRunning,
      analysisTopic: this.analysisTopic,
      analysisError: this.analysisError,
    };
  }

  startSurfaceAnalysis(params: { topic: string; agent?: string }): { started: boolean; topic: string } {
    const cleanTopic = params.topic.trim().slice(0, 120);
    if (!cleanTopic) {
      throw Object.assign(new Error("Analiz edilecek hedef yüzey / konu boş olamaz."), {
        code: "EMPTY_SURFACE_TOPIC",
      });
    }
    if (this.analysisRunning) {
      throw Object.assign(
        new Error(`"${this.analysisTopic ?? ""}" için yüzey analizi zaten devam ediyor.`),
        { code: "SURFACE_ANALYSIS_IN_PROGRESS" },
      );
    }

    const runnerCandidates = [
      path.join(this.hudRoot, "scripts", "surface-focus-runner.mjs"),
      path.join(this.stateSourceRoot, "scripts", "surface-focus-runner.mjs"),
    ];
    const runnerScript = runnerCandidates.find((p) => existsSync(p));
    if (!runnerScript) {
      throw Object.assign(new Error("surface-focus-runner.mjs betiği bulunamadı."), {
        code: "MISSING_SURFACE_RUNNER",
      });
    }

    const configPath = path.join(this.stateSourceRoot, "state", "config.json");
    const outPath = path.join(this.stateSourceRoot, "state", "surface-brief.json");

    this.analysisRunning = true;
    this.analysisTopic = cleanTopic;
    this.analysisError = null;

    const child = spawn(
      process.execPath,
      [
        runnerScript,
        "--topic",
        cleanTopic,
        "--agent",
        params.agent?.trim() || "auto",
        "--lang",
        "tr",
        "--config",
        configPath,
        "--out",
        outPath,
        "--json",
      ],
      {
        cwd: this.stateSourceRoot,
        env: { ...process.env, OPENCLAW_RADAR_WORKSPACE: this.stateSourceRoot },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );

    let stderrBuf = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf8").slice(-1_000);
    });
    child.on("error", (err) => {
      this.analysisRunning = false;
      this.analysisError = err.message;
    });
    child.on("close", (code) => {
      this.analysisRunning = false;
      if (code !== 0) {
        this.analysisError =
          stderrBuf.trim() || `Yüzey analizi hata kodu ile sonlandı (exit ${code ?? "?"}).`;
      } else {
        this.analysisError = null;
      }
    });

    return { started: true, topic: cleanTopic };
  }
}

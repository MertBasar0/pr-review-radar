import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  DetectedAgentTargetView,
  PriorAssistantSessionHint,
  WorkCaseView,
} from "../../contracts/types.ts";

export interface ExternalSessionScanPaths {
  antigravityBrainDir?: string;
  agyCliDir?: string | null;
  wslAgyCliDir?: string | null;
  codexSessionsDir?: string;
  claudeProjectsDir?: string;
  wslCodexSessionsDir?: string | null;
  wslClaudeProjectsDir?: string | null;
  winClaudeCliAvailable?: boolean;
  winAgyCliAvailable?: boolean;
  hudRoot?: string;
}

interface IndexedExternalSession {
  assistantKind: "antigravity" | "agy" | "codex" | "claude";
  sessionId: string;
  runtime: "win32" | "wsl" | "ide";
  label: string;
  conversationTitle: string | null;
  summary: string | null;
  windowTitleHint: string | null;
  cwd: string | null;
  cwdNorm: string | null;
  lastActivityAt: string;
  lastActivityMs: number;
  searchBlob: string;
  canContinueInHud: boolean;
}

function extractRefNumbers(text: string | null | undefined): string[] {
  if (!text) return [];
  const matches = text.match(/\b\d{5,6}\b/g);
  return matches ? [...new Set(matches)] : [];
}

function normPath(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  const win = raw
    .trim()
    .replace(/^\/mnt\/([a-z])\//i, (_, d: string) => `${d.toUpperCase()}:/`)
    .replace(/\//g, "\\")
    .replace(/\\+$/, "");
  return win.toLowerCase();
}

function encodeClaudeProjectFolder(winOrPosixPath: string): string {
  return winOrPosixPath
    .replace(/^\/mnt\/([a-z])\//i, (_, d: string) => `${d.toUpperCase()}:/`)
    .replace(/[:\\/.\s]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
}

async function readBoundedHeadAndTail(
  filePath: string,
  headBytes = 8_192,
  tailBytes = 20_480,
): Promise<{ head: string; tail: string; mtimeMs: number } | null> {
  let fh: fs.FileHandle | null = null;
  try {
    fh = await fs.open(filePath, "r");
    const st = await fh.stat();
    if (!st.isFile() || st.size === 0) return null;

    const hLen = Math.min(headBytes, st.size);
    const hBuf = Buffer.allocUnsafe(hLen);
    await fh.read(hBuf, 0, hLen, 0);
    const head = hBuf.toString("utf8");

    if (st.size <= headBytes) {
      return { head, tail: head, mtimeMs: st.mtimeMs };
    }

    const tLen = Math.min(tailBytes, st.size);
    const tOffset = Math.max(0, st.size - tLen);
    const tBuf = Buffer.allocUnsafe(tLen);
    await fh.read(tBuf, 0, tLen, tOffset);
    return { head, tail: tBuf.toString("utf8"), mtimeMs: st.mtimeMs };
  } catch {
    return null;
  } finally {
    await fh?.close().catch(() => undefined);
  }
}

async function listRecentJsonlFiles(dir: string, maxDepth: number, limit: number): Promise<Array<{ filePath: string; mtimeMs: number }>> {
  const collected: Array<{ filePath: string; mtimeMs: number }> = [];

  async function walk(current: string, depth: number): Promise<void> {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(current, ent.name);
      if (ent.isDirectory()) {
        await walk(full, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        try {
          const st = await fs.stat(full);
          collected.push({ filePath: full, mtimeMs: st.mtimeMs });
        } catch {
          // Ignore transient file disappearance.
        }
      }
    }
  }

  await walk(dir, 0);
  collected.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return collected.slice(0, limit);
}

/**
 * Modular Read-Only Session & Activity Discovery Adapter.
 * Shared sensor foundation between `Odak Sahnesi` and `Odak Yardımcısı`:
 * discovers prior work across Antigravity (`brain/`), Codex (`.codex/sessions/`),
 * and Claude Code (`.claude/projects/`) without ever mutating external session files.
 */
export class ExternalSessionDiscovery {
  private readonly antigravityBrainDir: string;
  private readonly explicitAgyCliDir: string | null | undefined;
  private readonly explicitWslAgyCliDir: string | null | undefined;
  private readonly codexSessionsDir: string;
  private readonly claudeProjectsDir: string;
  private readonly explicitWslCodexDir: string | null | undefined;
  private readonly explicitWslClaudeDir: string | null | undefined;
  private readonly scanAutoWsl: boolean;
  private readonly winClaudeCliAvailable: boolean;
  private readonly winAgyCliAvailable: boolean;
  private readonly hudRoot: string | null;

  private wslHomeUncPromise: Promise<string | null> | null = null;
  private cache: { expiresAt: number; sessions: IndexedExternalSession[] } | null = null;
  private readonly cacheTtlMs: number;

  constructor(paths: ExternalSessionScanPaths = {}, cacheTtlMs = 15_000) {
    const home = os.homedir();
    this.antigravityBrainDir =
      paths.antigravityBrainDir ?? path.join(home, ".gemini", "antigravity", "brain");
    this.explicitAgyCliDir = paths.agyCliDir;
    this.explicitWslAgyCliDir = paths.wslAgyCliDir;
    this.codexSessionsDir = paths.codexSessionsDir ?? path.join(home, ".codex", "sessions");
    this.claudeProjectsDir = paths.claudeProjectsDir ?? path.join(home, ".claude", "projects");
    this.explicitWslCodexDir = paths.wslCodexSessionsDir;
    this.explicitWslClaudeDir = paths.wslClaudeProjectsDir;
    // Only auto-probe \\wsl.localhost when caller did not isolate scan dirs for a unit test
    this.scanAutoWsl =
      process.platform === "win32" &&
      paths.codexSessionsDir === undefined &&
      paths.claudeProjectsDir === undefined &&
      paths.antigravityBrainDir === undefined;
    this.winClaudeCliAvailable =
      paths.winClaudeCliAvailable ??
      (paths.claudeProjectsDir !== undefined
        ? true
        : this.detectWinBinaryOnPathSync("claude"));
    this.winAgyCliAvailable =
      paths.winAgyCliAvailable ??
      (paths.agyCliDir !== undefined ? true : this.detectWinBinaryOnPathSync("agy"));
    this.hudRoot = paths.hudRoot ?? null;
    this.cacheTtlMs = cacheTtlMs;
  }

  private detectWinBinaryOnPathSync(baseName: string): boolean {
    const pathEnv = process.env.PATH ?? "";
    for (const seg of pathEnv.split(path.delimiter)) {
      if (!seg) continue;
      if (
        existsSync(path.join(seg, `${baseName}.exe`)) ||
        existsSync(path.join(seg, `${baseName}.cmd`))
      ) {
        return true;
      }
    }
    return false;
  }

  private async resolveWslHomeUnc(): Promise<string | null> {
    if (!this.scanAutoWsl) return null;
    if (!this.wslHomeUncPromise) {
      this.wslHomeUncPromise = (async () => {
        const user = path.basename(os.homedir());
        for (const distro of ["Ubuntu-E", "Ubuntu", "Ubuntu-24.04", "Ubuntu-22.04"]) {
          const candidate = `\\\\wsl.localhost\\${distro}\\home\\${user}`;
          try {
            const st = await fs.stat(candidate);
            if (st.isDirectory()) return candidate;
          } catch {
            // Try next distro name.
          }
        }
        return null;
      })();
    }
    return this.wslHomeUncPromise;
  }

  invalidateCache(): void {
    this.cache = null;
  }

  async readDetectedAgentTargets(
    sourceHudRoot?: string | null,
    opts: { roboAvailable?: boolean } = {},
  ): Promise<DetectedAgentTargetView[]> {
    const targets: DetectedAgentTargetView[] = [];
    const roots = [sourceHudRoot, this.hudRoot].filter((r): r is string => Boolean(r));

    for (const root of roots) {
      try {
        const raw = await fs.readFile(path.join(root, "state", "detected-agents.json"), "utf8");
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
          agents?: Array<{
            id?: string;
            label?: string;
            runtime?: string;
            transport?: string;
            ready?: boolean;
            isRoboBrowser?: boolean;
            supportsWorktree?: boolean;
          }>;
        };
        if (Array.isArray(parsed.agents)) {
          for (const a of parsed.agents) {
            if (!a.id || !a.label) continue;
            if (a.isRoboBrowser && !opts.roboAvailable) continue;
            if (a.isRoboBrowser) continue; // Local agent picker lists local execution runtimes only
            targets.push({
              id: a.id,
              label: a.label,
              runtime: a.runtime === "wsl" ? "wsl" : "win32",
              transport: a.transport === "codex" ? "codex" : "acp",
              ready: Boolean(a.ready),
              supportsWorktree: a.supportsWorktree !== false,
            });
          }
          break;
        }
      } catch {
        // Fallback to next root.
      }
    }

    // Sort preferred daily drivers first: OpenClaw clawhandoff workers #1, then Codex & Claude
    const rank = (id: string): number => {
      if (id === "wsl-openclaw:codex") return 1;
      if (id === "wsl-openclaw:opus") return 2;
      if (id === "wsl-openclaw:main") return 3;
      if (id.startsWith("wsl-openclaw")) return 4;
      if (id === "win-openclaw") return 5;
      if (id === "win-codex") return 6;
      if (id === "wsl-claude") return 7;
      if (id === "wsl-codex") return 8;
      if (id === "wsl-gemini") return 9;
      return 10;
    };
    targets.sort((a, b) => {
      if (a.ready !== b.ready) return a.ready ? -1 : 1;
      return rank(a.id) - rank(b.id);
    });

    // Always append explicit Antigravity / External IDE handoff mode
    targets.push({
      id: "antigravity-ide",
      label: "Antigravity IDE · Dizini Aç & Görev Yönergesini Kopyala",
      runtime: "ide",
      transport: "ide_clipboard",
      ready: true,
      supportsWorktree: true,
    });

    return targets;
  }

  private async buildIndex(): Promise<IndexedExternalSession[]> {
    const now = Date.now();
    if (this.cache && this.cache.expiresAt > now) {
      return this.cache.sessions;
    }

    const wslHome = await this.resolveWslHomeUnc();
    const winAgyCliDir =
      this.explicitAgyCliDir !== undefined
        ? this.explicitAgyCliDir
        : this.scanAutoWsl
          ? path.join(os.homedir(), ".gemini", "antigravity-cli")
          : null;
    const wslAgyCliDir =
      this.explicitWslAgyCliDir !== undefined
        ? this.explicitWslAgyCliDir
        : wslHome
          ? path.join(wslHome, ".gemini", "antigravity-cli")
          : null;
    const wslCodexDir =
      this.explicitWslCodexDir !== undefined
        ? this.explicitWslCodexDir
        : wslHome
          ? path.join(wslHome, ".codex", "sessions")
          : null;
    const wslClaudeDir =
      this.explicitWslClaudeDir !== undefined
        ? this.explicitWslClaudeDir
        : wslHome
          ? path.join(wslHome, ".claude", "projects")
          : null;

    const [agyDesktop, winAgyCli, wslAgyCli, winCodex, wslCodex, winClaude, wslClaude] =
      await Promise.all([
        this.scanAntigravityStore(this.antigravityBrainDir, {
          assistantKind: "antigravity",
          runtime: "ide",
          canContinueInHud: false,
          labelPrefix: "Antigravity",
        }),
        winAgyCliDir
          ? this.scanAntigravityStore(path.join(winAgyCliDir, "brain"), {
              assistantKind: "agy",
              runtime: "win32",
              canContinueInHud: this.winAgyCliAvailable,
              labelPrefix: "Antigravity CLI",
            })
          : Promise.resolve([]),
        wslAgyCliDir
          ? this.scanAntigravityStore(path.join(wslAgyCliDir, "brain"), {
              assistantKind: "agy",
              runtime: "wsl",
              canContinueInHud: true,
              labelPrefix: "Antigravity CLI (WSL)",
            })
          : Promise.resolve([]),
        this.scanCodexSessions(this.codexSessionsDir, "win32"),
        wslCodexDir ? this.scanCodexSessions(wslCodexDir, "wsl") : Promise.resolve([]),
        this.scanClaudeSessions(this.claudeProjectsDir, "win32", this.winClaudeCliAvailable),
        wslClaudeDir ? this.scanClaudeSessions(wslClaudeDir, "wsl", true) : Promise.resolve([]),
      ]);

    const sessions = [
      ...winAgyCli,
      ...wslAgyCli,
      ...agyDesktop,
      ...winCodex,
      ...wslCodex,
      ...wslClaude,
      ...winClaude,
    ].sort((a, b) => b.lastActivityMs - a.lastActivityMs);
    this.cache = { expiresAt: now + this.cacheTtlMs, sessions };
    return sessions;
  }

  private readConversationSummaryMap(brainDir: string): Map<
    string,
    { title: string; nestingDepth: number; killed: boolean }
  > {
    const map = new Map<string, { title: string; nestingDepth: number; killed: boolean }>();
    const dbPath = path.resolve(brainDir, "..", "conversation_summaries.db");
    if (!existsSync(dbPath)) return map;
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      const rows = db
        .prepare(
          "SELECT conversation_id, title, nesting_depth, killed FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 120",
        )
        .all() as Array<{
        conversation_id?: string;
        title?: string;
        nesting_depth?: number;
        killed?: number;
      }>;
      for (const r of rows) {
        if (!r.conversation_id) continue;
        map.set(r.conversation_id, {
          title: String(r.title ?? "").trim(),
          nestingDepth: Number(r.nesting_depth ?? 0),
          killed: Boolean(r.killed),
        });
      }
    } catch {
      // Non-fatal if DB is busy or absent in unit tests.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close error.
      }
    }
    return map;
  }

  private async scanAntigravityStore(
    brainDir: string,
    opts: {
      assistantKind: "antigravity" | "agy";
      runtime: "win32" | "wsl" | "ide";
      canContinueInHud: boolean;
      labelPrefix: string;
    },
  ): Promise<IndexedExternalSession[]> {
    const results: IndexedExternalSession[] = [];
    let dirs;
    try {
      dirs = await fs.readdir(brainDir, { withFileTypes: true });
    } catch {
      return results;
    }

    const summaryMap = this.readConversationSummaryMap(brainDir);

    const candidates: Array<{ id: string; transcriptPath: string; dirPath: string; mtimeMs: number }> = [];
    for (const d of dirs) {
      if (!d.isDirectory() || !/^[0-9a-f-]{20,}$/i.test(d.name)) continue;
      const meta = summaryMap.get(d.name);
      if (meta && (meta.nestingDepth > 0 || meta.killed)) {
        // Skip internal child subagent threads and killed threads!
        continue;
      }
      const dirPath = path.join(brainDir, d.name);
      const transcriptPath = path.join(dirPath, ".system_generated", "logs", "transcript.jsonl");
      try {
        const st = await fs.stat(transcriptPath);
        if (st.isFile()) {
          candidates.push({ id: d.name, transcriptPath, dirPath, mtimeMs: st.mtimeMs });
        }
      } catch {
        // Skip brain folders without transcript.
      }
    }

    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of candidates.slice(0, 35)) {
      const sample = await readBoundedHeadAndTail(item.transcriptPath, 8_192, 24_576);
      if (!sample) continue;

      let artifactNames = "";
      try {
        const files = await fs.readdir(item.dirPath);
        artifactNames = files.filter((f) => f.endsWith(".md")).join(" ");
      } catch {
        // Ignore artifact dir listing error.
      }

      const rawTitle = summaryMap.get(item.id)?.title || null;
      const shortTitle =
        rawTitle && rawTitle.length > 44 ? `${rawTitle.slice(0, 41)}…` : rawTitle;
      const label = shortTitle
        ? `${opts.labelPrefix} · "${shortTitle}"`
        : `${opts.labelPrefix} · ${item.id.slice(0, 8)}`;

      const blob = `${rawTitle ?? ""}\n${sample.head}\n${sample.tail}\n${artifactNames}`.toLowerCase();
      results.push({
        assistantKind: opts.assistantKind,
        sessionId: item.id,
        runtime: opts.runtime,
        label,
        conversationTitle: rawTitle,
        summary: artifactNames ? `Artefaktlar: ${artifactNames.slice(0, 90)}` : rawTitle,
        windowTitleHint: rawTitle,
        cwd: null,
        cwdNorm: null,
        lastActivityAt: new Date(sample.mtimeMs).toISOString(),
        lastActivityMs: sample.mtimeMs,
        searchBlob: blob,
        canContinueInHud: opts.canContinueInHud,
      });
    }
    return results;
  }

  private async scanCodexSessions(
    baseDir: string,
    runtime: "win32" | "wsl",
  ): Promise<IndexedExternalSession[]> {
    const results: IndexedExternalSession[] = [];
    const recentFiles = await listRecentJsonlFiles(baseDir, 4, 25);

    for (const f of recentFiles) {
      const sample = await readBoundedHeadAndTail(f.filePath, 8_192, 16_384);
      if (!sample) continue;

      const firstLine = sample.head.split(/\r?\n/)[0] ?? "";
      let sessionId = path.basename(f.filePath, ".jsonl");
      let cwd: string | null = null;
      try {
        const meta = JSON.parse(firstLine) as {
          payload?: { id?: string; session_id?: string; cwd?: string };
        };
        sessionId = meta.payload?.session_id ?? meta.payload?.id ?? sessionId;
        cwd = meta.payload?.cwd ?? null;
      } catch {
        // Fallback to regex extraction from head.
        const cwdMatch = /"cwd"\s*:\s*"([^"]+)"/.exec(sample.head);
        if (cwdMatch?.[1]) {
          cwd = cwdMatch[1].replace(/\\\\/g, "\\");
        }
      }

      const wtBase = cwd ? path.basename(cwd.replace(/\\/g, "/")) : null;
      results.push({
        assistantKind: "codex",
        sessionId,
        runtime,
        label:
          runtime === "wsl"
            ? `Codex (WSL) · ${sessionId.slice(0, 8)}`
            : `Codex · ${sessionId.slice(0, 8)}`,
        conversationTitle: null,
        summary: wtBase ? `Dizin: ${wtBase}` : null,
        windowTitleHint: wtBase,
        cwd,
        cwdNorm: normPath(cwd),
        lastActivityAt: new Date(sample.mtimeMs).toISOString(),
        lastActivityMs: sample.mtimeMs,
        searchBlob: `${sample.head}\n${sample.tail}`.toLowerCase(),
        canContinueInHud: true,
      });
    }
    return results;
  }

  private async scanClaudeSessions(
    baseDir: string,
    runtime: "win32" | "wsl",
    canContinueInHud: boolean,
  ): Promise<IndexedExternalSession[]> {
    const results: IndexedExternalSession[] = [];
    let projDirs;
    try {
      projDirs = await fs.readdir(baseDir, { withFileTypes: true });
    } catch {
      return results;
    }

    const recentFiles: Array<{ projName: string; filePath: string; mtimeMs: number }> = [];
    for (const d of projDirs) {
      if (!d.isDirectory()) continue;
      const pDir = path.join(baseDir, d.name);
      let files;
      try {
        files = await fs.readdir(pDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
        const full = path.join(pDir, f.name);
        try {
          const st = await fs.stat(full);
          recentFiles.push({ projName: d.name, filePath: full, mtimeMs: st.mtimeMs });
        } catch {
          // Ignore.
        }
      }
    }

    recentFiles.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of recentFiles.slice(0, 25)) {
      const sample = await readBoundedHeadAndTail(item.filePath, 6_144, 16_384);
      if (!sample) continue;

      const sessionId = path.basename(item.filePath, ".jsonl");
      let cwd: string | null = null;
      const cwdMatch = /"cwd"\s*:\s*"([^"]+)"/.exec(sample.head);
      if (cwdMatch?.[1]) {
        cwd = cwdMatch[1].replace(/\\\\/g, "\\");
      }

      const wtBase = cwd ? path.basename(cwd.replace(/\\/g, "/")) : null;
      results.push({
        assistantKind: "claude",
        sessionId,
        runtime,
        label:
          runtime === "wsl"
            ? `Claude Code (WSL) · ${sessionId.slice(0, 8)}`
            : `Claude Desktop · ${sessionId.slice(0, 8)}`,
        conversationTitle: null,
        summary: `Proje: ${item.projName.slice(-42)}`,
        windowTitleHint: wtBase,
        cwd,
        cwdNorm: normPath(cwd) ?? item.projName.toLowerCase(),
        lastActivityAt: new Date(sample.mtimeMs).toISOString(),
        lastActivityMs: sample.mtimeMs,
        searchBlob: `${item.projName}\n${sample.head}\n${sample.tail}`.toLowerCase(),
        canContinueInHud,
      });
    }
    return results;
  }

  async enrichCaseViews(views: WorkCaseView[]): Promise<WorkCaseView[]> {
    if (views.length === 0) return views;
    const sessions = await this.buildIndex();
    if (sessions.length === 0) return views;

    return views.map((v) => {
      const matched: PriorAssistantSessionHint[] = [];
      const seenKinds = new Set<string>();

      const wtNorm = normPath(v.gitFacts.worktreePath);
      const wtBase = v.gitFacts.worktreePath ? path.basename(v.gitFacts.worktreePath).toLowerCase() : null;
      const wtClaudeSlug = v.gitFacts.worktreePath
        ? encodeClaudeProjectFolder(v.gitFacts.worktreePath)
        : null;
      const branch = v.gitFacts.branch?.toLowerCase() ?? v.prFacts.binding?.branch?.toLowerCase() ?? null;
      const numStr = String(v.identity.number);
      const prNumStr = v.prFacts.binding ? String(v.prFacts.binding.number) : null;
      const caseRefNumbers = new Set<string>([
        numStr,
        ...(prNumStr ? [prNumStr] : []),
        ...extractRefNumbers(wtBase),
        ...extractRefNumbers(branch),
      ]);

      const scored: Array<{ hint: PriorAssistantSessionHint; score: number }> = [];

      for (const s of sessions) {
        // Prevent cross-issue false positives when a conversation title explicitly names a DIFFERENT 5-6 digit issue/PR!
        const titleNums = extractRefNumbers(s.conversationTitle);
        if (titleNums.length > 0 && !titleNums.some((tn) => caseRefNumbers.has(tn))) {
          continue;
        }

        let matchedBy: "worktree" | "pr_number" | "branch" | null = null;
        let score = 0;

        if (titleNums.length > 0 && titleNums.some((tn) => caseRefNumbers.has(tn))) {
          matchedBy = "pr_number";
          score = 100;
        } else if (
          wtNorm &&
          (s.cwdNorm === wtNorm || (wtClaudeSlug && s.cwdNorm === wtClaudeSlug))
        ) {
          matchedBy = "worktree";
          score = 90;
        } else if (branch && branch.length >= 8 && branch !== "main" && s.searchBlob.includes(branch)) {
          matchedBy = "branch";
          score = 75;
        } else if (wtBase && wtBase.length >= 6 && s.searchBlob.includes(wtBase)) {
          matchedBy = "worktree";
          score = 55;
        } else {
          for (const refN of caseRefNumbers) {
            if (
              refN.length >= 4 &&
              (s.searchBlob.includes(`#${refN}`) ||
                s.searchBlob.includes(`/${refN}`) ||
                s.searchBlob.includes(`-${refN}`) ||
                s.searchBlob.includes(`issue ${refN}`) ||
                s.searchBlob.includes(`pr ${refN}`))
            ) {
              matchedBy = "pr_number";
              score = 65;
              break;
            }
          }
        }

        // An explicit session directory is stronger evidence than a reference
        // in an unrelated conversation. Do not offer a resume that cannot bind.
        if (matchedBy && wtNorm && s.cwdNorm && s.cwdNorm !== wtNorm &&
            (!wtClaudeSlug || s.cwdNorm !== wtClaudeSlug) && s.canContinueInHud) continue;
        if (matchedBy) {
          const dedupKey = `${s.assistantKind}:${s.sessionId}`;
          if (!seenKinds.has(dedupKey)) {
            seenKinds.add(dedupKey);
            scored.push({
              score: score + (s.canContinueInHud ? 5 : 0),
              hint: {
                assistantKind: s.assistantKind,
                sessionId: s.sessionId,
                runtime: s.runtime,
                label: s.label,
                conversationTitle: s.conversationTitle,
                summary: s.summary,
                windowTitleHint: s.windowTitleHint ?? wtBase,
                cwd: s.cwd,
                matchedBy,
                lastActivityAt: s.lastActivityAt,
                canContinueInHud: s.canContinueInHud,
              },
            });
          }
        }
      }

      scored.sort((a, b) => b.score - a.score);
      for (const item of scored.slice(0, 4)) {
        matched.push(item.hint);
      }

      return matched.length > 0 ? { ...v, priorSessions: matched } : v;
    });
  }
}

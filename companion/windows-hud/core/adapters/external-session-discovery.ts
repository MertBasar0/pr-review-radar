import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  DetectedAgentTargetView,
  PriorAssistantSessionHint,
  WorkCaseView,
} from "../../contracts/types.ts";

export interface ExternalSessionScanPaths {
  antigravityBrainDir?: string;
  codexSessionsDir?: string;
  claudeProjectsDir?: string;
  hudRoot?: string;
}

interface IndexedExternalSession {
  assistantKind: "antigravity" | "codex" | "claude";
  sessionId: string;
  label: string;
  summary: string | null;
  cwd: string | null;
  cwdNorm: string | null;
  lastActivityAt: string;
  lastActivityMs: number;
  searchBlob: string;
  canContinueInHud: boolean;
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
  private readonly codexSessionsDir: string;
  private readonly claudeProjectsDir: string;
  private readonly hudRoot: string | null;

  private cache: { expiresAt: number; sessions: IndexedExternalSession[] } | null = null;
  private readonly cacheTtlMs: number;

  constructor(paths: ExternalSessionScanPaths = {}, cacheTtlMs = 15_000) {
    const home = os.homedir();
    this.antigravityBrainDir =
      paths.antigravityBrainDir ?? path.join(home, ".gemini", "antigravity", "brain");
    this.codexSessionsDir = paths.codexSessionsDir ?? path.join(home, ".codex", "sessions");
    this.claudeProjectsDir = paths.claudeProjectsDir ?? path.join(home, ".claude", "projects");
    this.hudRoot = paths.hudRoot ?? null;
    this.cacheTtlMs = cacheTtlMs;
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

    const [agy, codex, claude] = await Promise.all([
      this.scanAntigravitySessions(),
      this.scanCodexSessions(),
      this.scanClaudeSessions(),
    ]);

    const sessions = [...agy, ...codex, ...claude].sort(
      (a, b) => b.lastActivityMs - a.lastActivityMs,
    );
    this.cache = { expiresAt: now + this.cacheTtlMs, sessions };
    return sessions;
  }

  private async scanAntigravitySessions(): Promise<IndexedExternalSession[]> {
    const results: IndexedExternalSession[] = [];
    let dirs;
    try {
      dirs = await fs.readdir(this.antigravityBrainDir, { withFileTypes: true });
    } catch {
      return results;
    }

    const candidates: Array<{ id: string; transcriptPath: string; dirPath: string; mtimeMs: number }> = [];
    for (const d of dirs) {
      if (!d.isDirectory() || !/^[0-9a-f-]{20,}$/i.test(d.name)) continue;
      const dirPath = path.join(this.antigravityBrainDir, d.name);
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
    for (const item of candidates.slice(0, 25)) {
      const sample = await readBoundedHeadAndTail(item.transcriptPath, 8_192, 24_576);
      if (!sample) continue;

      let artifactNames = "";
      try {
        const files = await fs.readdir(item.dirPath);
        artifactNames = files.filter((f) => f.endsWith(".md")).join(" ");
      } catch {
        // Ignore artifact dir listing error.
      }

      const blob = `${sample.head}\n${sample.tail}\n${artifactNames}`.toLowerCase();
      results.push({
        assistantKind: "antigravity",
        sessionId: item.id,
        label: `Antigravity · ${item.id.slice(0, 8)}`,
        summary: artifactNames ? `Artefaktlar: ${artifactNames.slice(0, 90)}` : null,
        cwd: null,
        cwdNorm: null,
        lastActivityAt: new Date(sample.mtimeMs).toISOString(),
        lastActivityMs: sample.mtimeMs,
        searchBlob: blob,
        canContinueInHud: false,
      });
    }
    return results;
  }

  private async scanCodexSessions(): Promise<IndexedExternalSession[]> {
    const results: IndexedExternalSession[] = [];
    const recentFiles = await listRecentJsonlFiles(this.codexSessionsDir, 4, 25);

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

      results.push({
        assistantKind: "codex",
        sessionId,
        label: `Codex · ${sessionId.slice(0, 8)}`,
        summary: cwd ? `Dizin: ${path.basename(cwd)}` : null,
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

  private async scanClaudeSessions(): Promise<IndexedExternalSession[]> {
    const results: IndexedExternalSession[] = [];
    let projDirs;
    try {
      projDirs = await fs.readdir(this.claudeProjectsDir, { withFileTypes: true });
    } catch {
      return results;
    }

    const recentFiles: Array<{ projName: string; filePath: string; mtimeMs: number }> = [];
    for (const d of projDirs) {
      if (!d.isDirectory()) continue;
      const pDir = path.join(this.claudeProjectsDir, d.name);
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

      results.push({
        assistantKind: "claude",
        sessionId,
        label: `Claude Code · ${sessionId.slice(0, 8)}`,
        summary: `Proje: ${item.projName.slice(-42)}`,
        cwd,
        cwdNorm: normPath(cwd) ?? item.projName.toLowerCase(),
        lastActivityAt: new Date(sample.mtimeMs).toISOString(),
        lastActivityMs: sample.mtimeMs,
        searchBlob: `${item.projName}\n${sample.head}\n${sample.tail}`.toLowerCase(),
        canContinueInHud: true,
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

      for (const s of sessions) {
        let matchedBy: "worktree" | "pr_number" | "branch" | null = null;

        if (
          wtNorm &&
          (s.cwdNorm === wtNorm ||
            (wtClaudeSlug && s.cwdNorm === wtClaudeSlug) ||
            (wtBase && wtBase.length >= 6 && s.searchBlob.includes(wtBase)))
        ) {
          matchedBy = "worktree";
        } else if (branch && branch.length >= 8 && branch !== "main" && s.searchBlob.includes(branch)) {
          matchedBy = "branch";
        } else if (
          (numStr.length >= 4 &&
            (s.searchBlob.includes(`#${numStr}`) ||
              s.searchBlob.includes(`/${numStr}`) ||
              s.searchBlob.includes(`-${numStr}`))) ||
          (prNumStr &&
            prNumStr.length >= 4 &&
            (s.searchBlob.includes(`#${prNumStr}`) || s.searchBlob.includes(`/${prNumStr}`)))
        ) {
          matchedBy = "pr_number";
        }

        if (matchedBy) {
          const dedupKey = `${s.assistantKind}:${s.sessionId}`;
          if (!seenKinds.has(dedupKey)) {
            seenKinds.add(dedupKey);
            matched.push({
              assistantKind: s.assistantKind,
              sessionId: s.sessionId,
              label: s.label,
              summary: s.summary,
              cwd: s.cwd,
              matchedBy,
              lastActivityAt: s.lastActivityAt,
              canContinueInHud: s.canContinueInHud,
            });
          }
        }
        if (matched.length >= 4) break;
      }

      return matched.length > 0 ? { ...v, priorSessions: matched } : v;
    });
  }
}

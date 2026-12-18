import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface DiscoveredGitWorktree {
  worktreePath: string;
  headSha: string | null;
  branch: string | null;
  isManagedHudWorktree: boolean;
}

function normalizePathForCompare(p: string): string {
  const resolved = path.resolve(p.replace(/^\/mnt\/([a-z])\//i, (_, d: string) => `${d.toUpperCase()}:/`));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Checks whether a worktree path lives strictly inside `<hudRoot>/state/worktrees/`.
 * External user worktrees (created directly via Antigravity, Codex, or CLI such as `E:/oc-218446`)
 * return `false` so they are NEVER deleted by HUD cleanup actions.
 */
export function isHudManagedWorktreePath(worktreePath: string, hudRoot: string): boolean {
  if (!worktreePath || !hudRoot) return false;
  const managedRoot = normalizePathForCompare(path.join(hudRoot, "state", "worktrees"));
  const candidate = normalizePathForCompare(worktreePath);
  return candidate.startsWith(managedRoot + path.sep);
}

export function parseGitWorktreePorcelain(
  porcelainOutput: string,
  hudRoot: string,
  mainRepoPath: string,
): DiscoveredGitWorktree[] {
  const mainNorm = normalizePathForCompare(mainRepoPath);
  const blocks = porcelainOutput.trim().split(/\r?\n\r?\n/);
  const discovered: DiscoveredGitWorktree[] = [];

  for (const block of blocks) {
    if (!block.trim()) continue;
    let wtPath: string | null = null;
    let headSha: string | null = null;
    let branch: string | null = null;
    let bare = false;

    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("worktree ")) {
        wtPath = line.slice("worktree ".length).trim();
      } else if (line.startsWith("HEAD ")) {
        headSha = line.slice("HEAD ".length).trim();
      } else if (line.startsWith("branch ")) {
        const ref = line.slice("branch ".length).trim();
        branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
      } else if (line === "bare") {
        bare = true;
      }
    }

    if (!wtPath || bare) continue;
    // Exclude the primary repo root checkout so main checkout isn't bound as a single-PR worktree unless branch matches explicitly
    const isMainRoot = normalizePathForCompare(wtPath) === mainNorm;
    if (isMainRoot && (!branch || branch === "main" || branch === "master")) continue;

    discovered.push({
      worktreePath: wtPath,
      headSha,
      branch,
      isManagedHudWorktree: isHudManagedWorktreePath(wtPath, hudRoot),
    });
  }

  return discovered;
}

/**
 * Read-only discovery of local Git worktrees attached to `localRepoPath` so authored PRs opened
 * directly via Antigravity or Codex outside the HUD automatically bind to their real local worktree
 * instead of appearing unassigned ("Sahipsiz").
 */
export async function discoverLocalWorktrees(
  localRepoPath: string | null | undefined,
  hudRoot: string,
): Promise<DiscoveredGitWorktree[]> {
  if (!localRepoPath || !fs.existsSync(localRepoPath)) return [];
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", localRepoPath, "worktree", "list", "--porcelain"],
      { timeout: 6_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
    );
    return parseGitWorktreePorcelain(stdout, hudRoot, localRepoPath);
  } catch {
    return [];
  }
}

export function matchWorktreeForPr(
  worktrees: readonly DiscoveredGitWorktree[],
  prBranch: string | null | undefined,
  prHeadSha: string | null | undefined,
  prOrIssueNumber?: number,
): DiscoveredGitWorktree | null {
  if (worktrees.length === 0) return null;

  if (prBranch) {
    const byExactBranch = worktrees.find((w) => w.branch === prBranch);
    return byExactBranch ?? null;
  }

  if (prHeadSha && prHeadSha.length >= 12) {
    const prefix = prHeadSha.slice(0, 12).toLowerCase();
    const bySha = worktrees.find((w) => w.headSha?.toLowerCase().startsWith(prefix));
    if (bySha) return bySha;
  }

  if (prOrIssueNumber && Number.isSafeInteger(prOrIssueNumber)) {
    const numToken = String(prOrIssueNumber);
    const byFolderToken = worktrees.find((w) => {
      const base = path.basename(w.worktreePath);
      return new RegExp(`(?:^|[-_])${numToken}(?:$|[-_])`).test(base);
    });
    if (byFolderToken) return byFolderToken;
  }

  return null;
}


/** Re-read the checkout at the boundary; a user can switch branches after a sweep. */
export async function verifyCheckout(
  work: import("../domain/work-case.ts").WorkCase,
  run: import("./live-mutation-adapter.ts").CommandRunner,
  rawPath = work.gitFacts.worktreePath,
  requireCandidate = true,
): Promise<string> {
  if (!rawPath) throw new Error("Çalışma dizini bulunamadı.");
  const dir = normalizePathForCompare(rawPath);
  const git = async (...args: string[]) =>
    (await run("git", ["-C", dir, ...args], { timeoutMs: 10000 })).stdout.trim();
  const [root, branch, head] = await Promise.all([
    git("rev-parse", "--show-toplevel"), git("branch", "--show-current"), git("rev-parse", "HEAD"),
  ]);
  const expectedBranch = work.gitFacts.branch ?? (work.gitFacts.externalWorktree ? work.prFacts.binding?.branch : null);
  const candidate = work.gitFacts.candidateSha;
  if (!root || normalizePathForCompare(root) !== dir || !/^[0-9a-f]{40}$/i.test(head) ||
      (expectedBranch && branch !== expectedBranch) ||
      (requireCandidate && candidate && candidate !== head)) {
    throw Object.assign(new Error(
      `Çalışma dizini değişti. Beklenen: ${expectedBranch ?? "HEAD"} ${candidate?.slice(0,8) ?? ""}. ` +
      `Bulunan: ${branch || "HEAD"} ${head.slice(0,8)}. Yenile ve doğru dalı seç.`,
    ), {code: "CHECKOUT_CHANGED"});
  }
  return head;
}

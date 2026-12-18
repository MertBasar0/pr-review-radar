import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  ActionReceipt,
  IntentMessage,
  PublicationDraftSpec,
  SharedFateReceiptEntry,
} from "../../contracts/types.ts";
import { scrubPublicationText } from "../../contracts/types.ts";
import type { ActionArbitrator } from "../domain/action-arbitrator.ts";
import type { WorkCase } from "../domain/work-case.ts";
import { LocalAgentBridge } from "./local-agent-bridge.ts";
import { verifyCheckout, isHudManagedWorktreePath } from "./local-worktree-discovery.ts";

const execFileAsync = promisify(execFile);

export type CommandRunner = (
  file: string,
  args: readonly string[],
  opts?: { cwd?: string; timeoutMs?: number },
) => Promise<{ stdout: string; stderr: string }>;

const defaultRunner: CommandRunner = async (file, args, opts) => {
  const res = await execFileAsync(file, [...args], {
    cwd: opts?.cwd,
    timeout: opts?.timeoutMs ?? 45_000,
    windowsHide: true,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
};

export interface LiveMutationOptions {
  enabled: boolean;
  hudRoot: string;
  configSourceRoot?: string;
  runner?: CommandRunner;
  agentBridge?: LocalAgentBridge | null;
}

interface HudLiveConfig {
  viewerHandle: string;
  localRepoPath: string | null;
}

function parseGithubSlugFromRemote(url: string): string | null {
  const m =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)\/?(?:\.git)?$/i.exec(
      url.trim(),
    );
  return m?.[1] ?? null;
}

function toNativeWinPath(raw: string): string {
  return process.platform === "win32"
    ? raw.replace(/^\/mnt\/([a-z])\//i, (_, d: string) => `${d.toUpperCase()}:/`)
    : raw;
}

/**
 * F4 Safe External Mutation Adapter.
 * Executes real `gh` / `git` operations ONLY inside the Node Core Sidecar after `ActionArbitrator`
 * validates the intent and `DraftApprovalStageHandler` receives explicit operator confirmation.
 *
 * Security & Data-Safety Guarantees:
 * 1. Every outgoing GitHub body/title passes `scrubPublicationText` before invoking `gh`.
 * 2. Authenticated `gh api user` login must match `config.viewerHandle`.
 * 3. `reviewed_pr` cases can never push branches, create PRs, or edit third-party PR bodies.
 * 4. External user worktrees (outside `<hudRoot>/state/worktrees/`, e.g. Antigravity/Codex folders)
 *    are NEVER deleted on `archive_and_clean`.
 */
export class LiveMutationAdapter {
  readonly enabled: boolean;
  readonly hudRoot: string;
  readonly configSourceRoot: string;
  readonly agentBridge: LocalAgentBridge;
  private readonly run: CommandRunner;

  constructor(opts: LiveMutationOptions) {
    this.enabled = opts.enabled;
    this.hudRoot = opts.hudRoot;
    this.configSourceRoot = opts.configSourceRoot ?? opts.hudRoot;
    this.run = opts.runner ?? defaultRunner;
    this.agentBridge =
      opts.agentBridge ??
      new LocalAgentBridge({
        hudRoot: this.hudRoot,
        stateSourceRoot: this.configSourceRoot,
        runner: this.run,
      });
  }

  private async readLiveConfig(): Promise<HudLiveConfig> {
    for (const root of [this.configSourceRoot, this.hudRoot]) {
      try {
        const raw = await fs.readFile(path.join(root, "state", "config.json"), "utf8");
        const parsed = JSON.parse(raw.replace(/^\uFEFF/, "")) as {
          viewerHandle?: string;
          handoff?: { localRepoPath?: string };
          watch?: { localRepoPath?: string };
        };
        const viewerHandle = String(parsed.viewerHandle ?? "").trim().replace(/^@/, "");
        const localRepoPath =
          parsed.handoff?.localRepoPath ?? parsed.watch?.localRepoPath ?? null;
        if (viewerHandle || localRepoPath) {
          return { viewerHandle, localRepoPath };
        }
      } catch {
        // Try fallback root.
      }
    }
    return { viewerHandle: "", localRepoPath: null };
  }

  private async verifyAuthenticatedViewer(expectedViewer: string): Promise<string> {
    if (!expectedViewer) {
      throw Object.assign(
        new Error("state/config.json içinde viewerHandle tanımlı değil; GitHub mutasyonu durduruldu."),
        { code: "MISSING_VIEWER_CONFIG" },
      );
    }
    const { stdout } = await this.run("gh", ["api", "user", "--jq", ".login"], {
      timeoutMs: 15_000,
    });
    const login = stdout.trim();
    if (!login || login.toLowerCase() !== expectedViewer.toLowerCase()) {
      throw Object.assign(
        new Error(
          `Aktif gh oturumu (@${login || "?"}) beklenen operatör hesabıyla (@${expectedViewer}) eşleşmiyor.`,
        ),
        { code: "VIEWER_ACCOUNT_MISMATCH" },
      );
    }
    return login;
  }

  private async withTempBodyFile<T>(body: string, fn: (bodyFilePath: string) => Promise<T>): Promise<T> {
    const tmpFile = path.join(os.tmpdir(), `odak-pub-${randomUUID()}.md`);
    await fs.writeFile(tmpFile, body, "utf8");
    try {
      return await fn(tmpFile);
    } finally {
      await fs.rm(tmpFile, { force: true }).catch(() => undefined);
    }
  }

  private async resolveOwnedForkRemote(
    wtPath: string,
    viewerLogin: string,
  ): Promise<{ remoteName: string; forkSlug: string }> {
    const { stdout } = await this.run("git", ["-C", wtPath, "remote", "-v"], { timeoutMs: 10_000 });
    const pushRemotes = new Map<string, string>();
    for (const line of stdout.split(/\r?\n/)) {
      const m = /^(\S+)\s+(\S+)\s+\(push\)$/.exec(line.trim());
      if (!m) continue;
      const slug = parseGithubSlugFromRemote(m[2]!);
      if (slug) pushRemotes.set(m[1]!, slug);
    }
    for (const [remoteName, slug] of pushRemotes) {
      const owner = slug.split("/")[0] ?? "";
      if (owner.toLowerCase() === viewerLogin.toLowerCase()) {
        return { remoteName, forkSlug: slug };
      }
    }
    throw Object.assign(
      new Error(
        `Çalışma dizininde @${viewerLogin} hesabına ait doğrulanmış bir push remote (fork) bulunamadı.`,
      ),
      { code: "UNOWNED_PUSH_REMOTE" },
    );
  }

  async executeIfApplicable(
    work: WorkCase,
    intent: IntentMessage,
    arbitrator: ActionArbitrator,
  ): Promise<ActionReceipt | null> {
    if (!this.enabled) return null;

    if (
      intent.actionId === "approve_publications" ||
      intent.actionId === "push_pr_update" ||
      intent.actionId === "publish_new_pr"
    ) {
      return await this.executeApprovedPublicationIntent(work, intent, arbitrator);
    }

    if (intent.actionId === "repair_worktree_and_verify") {
      return await this.executeLiveWorktreeRepair(work, intent);
    }

    if (intent.actionId === "run_independent_verification") {
      return await this.executeLiveIndependentVerification(work, intent);
    }

    if (intent.actionId === "archive_and_clean" && intent.cleanDisk) {
      return await this.executeProtectedCleanup(work, intent);
    }

    if (this.agentBridge.handlesIntent(work, intent)) {
      return await this.agentBridge.execute(work, intent);
    }

    return null;
  }

  private async executeApprovedPublicationIntent(
    work: WorkCase,
    intent: IntentMessage,
    arbitrator: ActionArbitrator,
  ): Promise<ActionReceipt> {
    const res = arbitrator.resolve(work);
    if (!res.legalActionIds.includes(intent.actionId)) {
      throw Object.assign(
        new Error(`Action "${intent.actionId}" is illegal for current case state.`),
        { code: "ILLEGAL_ACTION_FOR_STATE" },
      );
    }

    const stagePubs = res.responseStage.publications ?? [];
    const chosenIds = intent.selectedPublicationIds
      ? new Set(intent.selectedPublicationIds)
      : null;
    const toPublish: PublicationDraftSpec[] = stagePubs.filter((p) =>
      chosenIds ? chosenIds.has(p.id) : p.selected,
    );

    if (toPublish.length === 0) {
      throw Object.assign(new Error("Yayınlanacak seçili bir taslak bulunamadı."), {
        code: "NO_PUBLICATION_SELECTED",
      });
    }

    // 1. Pre-flight scrubber + role lock across ALL selected drafts BEFORE running any gh/git command
    for (const pub of toPublish) {
      const scrub = scrubPublicationText(`${work.identity.title}\n${pub.body}`);
      if (!scrub.clean) {
        throw Object.assign(
          new Error(`Yayın güvenlik tarayıcısına takıldı (${pub.id}): ${scrub.issues.join(", ")}.`),
          { code: "PUBLICATION_SCRUB_BLOCKED" },
        );
      }
      if (work.identity.caseRole === "reviewed_pr" && pub.kind !== "pr_comment") {
        throw Object.assign(
          new Error("İncelediğiniz üçüncü taraf PR üzerinde dal push veya PR gövde düzenlemesi yapılamaz."),
          { code: "REVIEWER_BRANCH_MUTATION_FORBIDDEN" },
        );
      }
    }

    // 2. Verify authenticated GitHub account matches config.viewerHandle
    const cfg = await this.readLiveConfig();
    const viewerLogin = await this.verifyAuthenticatedViewer(cfg.viewerHandle);
    const executedNotes: string[] = [];

    // 3. Execute each approved publication sequentially
    for (const pub of toPublish) {
      if (pub.kind === "pr_push") {
        const wt = work.gitFacts.worktreePath ? toNativeWinPath(work.gitFacts.worktreePath) : null;
        const prNum = work.prFacts.binding?.number;
        const prBranch = work.prFacts.binding?.branch;
        const expectedSha = work.gitFacts.candidateSha;
        if (!wt || !prNum || !prBranch || !expectedSha) {
          throw Object.assign(
            new Error("PR güncellemesi için doğrulanmış worktree, PR dalı ve aday SHA gereklidir."),
            { code: "MISSING_PUSH_CONTEXT" },
          );
        }
        const headOut = await verifyCheckout(work, this.run, wt);
        if (headOut.toLowerCase() !== expectedSha.toLowerCase()) {
          throw Object.assign(
            new Error(`Yerel HEAD (${headOut.slice(0, 8)}) onaylanan aday SHA (${expectedSha.slice(0, 8)}) ile eşleşmiyor.`),
            { code: "CANDIDATE_SHA_MISMATCH" },
          );
        }
        const { remoteName, forkSlug } = await this.resolveOwnedForkRemote(wt, viewerLogin);
        const remotePr = JSON.parse((await this.run("gh", ["api", `repos/${work.identity.repo}/pulls/${prNum}`,
          "--jq", "{state,sha:.head.sha,branch:.head.ref,fork:.head.repo.full_name}"], {timeoutMs:15000})).stdout);
        if (remotePr?.state !== "open" || remotePr.sha !== work.prFacts.headSha || remotePr.branch !== prBranch ||
            remotePr.fork?.toLowerCase() !== forkSlug.toLowerCase()) {
          throw Object.assign(new Error("GitHub PR dalı veya commit’i değişti. Kartı yenile."), {code:"STALE_CHECKOUT"});
        }
        await this.run("git", ["-C", wt, "push", remoteName, `${expectedSha}:refs/heads/${prBranch}`]);
        work.prFacts.headSha = expectedSha;
        executedNotes.push(`PR #${prNum} (${prBranch}) ← ${expectedSha.slice(0, 8)}`);
      } else if (pub.kind === "new_pr") {
        if (work.prFacts.binding !== null) {
          throw Object.assign(new Error("Bu vakaya bağlı bir PR zaten açık."), {
            code: "PR_ALREADY_BOUND",
          });
        }
        const wt = work.gitFacts.worktreePath ? toNativeWinPath(work.gitFacts.worktreePath) : null;
        const expectedSha = work.gitFacts.candidateSha;
        if (!wt || !expectedSha) {
          throw Object.assign(new Error("Yeni PR açmak için doğrulanmış yerel worktree ve SHA gereklidir."), {
            code: "MISSING_NEW_PR_CONTEXT",
          });
        }
        const headOut = await verifyCheckout(work, this.run, wt);
        if (headOut.toLowerCase() !== expectedSha.toLowerCase()) {
          throw Object.assign(new Error("Yerel HEAD onaylanan SHA ile eşleşmiyor."), {
            code: "CANDIDATE_SHA_MISMATCH",
          });
        }
        let branch = (await this.run("git", ["-C", wt, "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
        if (!branch || branch === "HEAD" || branch === "main" || branch === "master") {
          branch = `fix/issue-${work.identity.number}`;
        }
        const { remoteName, forkSlug } = await this.resolveOwnedForkRemote(wt, viewerLogin);
        await this.run("git", ["-C", wt, "push", remoteName, `${expectedSha}:refs/heads/${branch}`]);
        const createdUrl = await this.withTempBodyFile(pub.body, async (bodyFile) => {
          const { stdout } = await this.run("gh", [
            "pr",
            "create",
            "--repo",
            work.identity.repo,
            "--head",
            `${viewerLogin}:${branch}`,
            "--base",
            "main",
            "--title",
            work.identity.title,
            "--body-file",
            bodyFile,
          ]);
          return stdout.trim().split(/\r?\n/).at(-1)?.trim() ?? "";
        });
        const prNumMatch = /\/pull\/(\d+)\b/.exec(createdUrl);
        const createdNum = prNumMatch ? Number(prNumMatch[1]) : null;
        if (createdNum) {
          work.prFacts.binding = {
            number: createdNum,
            url: createdUrl,
            branch,
            base: "main",
            fork: forkSlug,
            author: viewerLogin,
          };
          work.prFacts.state = "open";
          work.prFacts.headSha = expectedSha;
        }
        executedNotes.push(`Yeni PR açıldı: ${createdUrl || branch}`);
      } else if (pub.kind === "pr_comment" || pub.kind === "rereview") {
        const prNum = work.prFacts.binding?.number ?? (work.identity.originKind === "pull_request" ? work.identity.number : null);
        if (!prNum) {
          throw Object.assign(new Error("PR yorumu için bağlı PR numarası bulunamadı."), {
            code: "MISSING_PR_NUMBER",
          });
        }
        await this.withTempBodyFile(pub.body, async (bodyFile) => {
          await this.run("gh", [
            "pr",
            "comment",
            String(prNum),
            "--repo",
            work.identity.repo,
            "--body-file",
            bodyFile,
          ]);
        });
        executedNotes.push(`PR #${prNum} yorumu yayınlandı`);
      } else if (pub.kind === "pr_body") {
        const prNum = work.prFacts.binding?.number;
        if (!prNum) {
          throw Object.assign(new Error("PR gövde güncellemesi için bağlı PR numarası bulunamadı."), {
            code: "MISSING_PR_NUMBER",
          });
        }
        await this.withTempBodyFile(pub.body, async (bodyFile) => {
          await this.run("gh", [
            "pr",
            "edit",
            String(prNum),
            "--repo",
            work.identity.repo,
            "--body-file",
            bodyFile,
          ]);
        });
        executedNotes.push(`PR #${prNum} açıklaması güncellendi`);
      } else if (pub.kind === "issue_comment") {
        await this.withTempBodyFile(pub.body, async (bodyFile) => {
          await this.run("gh", [
            "issue",
            "comment",
            String(work.identity.number),
            "--repo",
            work.identity.repo,
            "--body-file",
            bodyFile,
          ]);
        });
        executedNotes.push(`Issue #${work.identity.number} yorumu yayınlandı`);
      }
    }

    const now = new Date().toISOString();
    work.bridgeFacts.phase = "published";
    work.appendTurn({
      turnId: `live_pub_${intent.intentId}`,
      handoffId: work.ownership.activeOwner.handoffId ?? "live_operator_pub",
      turnNumber: (work.ownership.activeOwner.turnNumber ?? 0) + 1,
      speaker: "system",
      ownerKind: work.ownership.activeOwner.kind,
      ownerLabel: `Canlı GitHub Yayını (@${viewerLogin})`,
      markdownReply: `Operatör onaylı canlı yayın tamamlandı:\n- ${executedNotes.join("\n- ")}`,
      createdAt: now,
    });

    return {
      ok: true,
      intentId: intent.intentId,
      caseKey: work.identity.caseKey,
      actionId: intent.actionId,
      summary: `Canlı GitHub yayını tamamlandı: ${executedNotes.join(" · ")}`,
      updatedAt: now,
    };
  }

  private async executeLiveWorktreeRepair(
    work: WorkCase,
    intent: IntentMessage,
  ): Promise<ActionReceipt> {
    const now = new Date().toISOString();
    const rawWt = work.gitFacts.worktreePath;
    if (rawWt) {
      const winWt = toNativeWinPath(rawWt);
      const dotGit = path.join(winWt, ".git");
      try {
        const rawDot = (await fs.readFile(dotGit, "utf8")).trim();
        const m = /^gitdir:\s*(.+)$/i.exec(rawDot);
        if (m) {
          const nativeMeta = path.resolve(winWt, toNativeWinPath(m[1]!));
          // Ensure Windows git can read the worktree link cleanly
          const tmpDot = `${dotGit}.odak-${randomUUID()}`;
          await fs.writeFile(tmpDot, `gitdir: ${nativeMeta.replace(/\\/g, "/")}\n`, "utf8");
          await fs.rename(tmpDot, dotGit);
        }
      } catch (error) {
        // A main checkout has a .git directory instead of a gitdir file.
        if (!["EISDIR", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    work.gitFacts.candidateSha = await verifyCheckout(work, this.run, rawWt);
    work.gitFacts.worktreePathMismatch = false;
    work.gitFacts.verificationError = null;
    work.gitFacts.verificationState = "verified";
    work.bridgeFacts.phase = work.prFacts.binding ? "published" : "settled";
    work.updatedAt = now;

    return {
      ok: true,
      intentId: intent.intentId,
      caseKey: work.identity.caseKey,
      actionId: intent.actionId,
      summary: `Worktree bağı onarıldı ve HEAD (${(work.gitFacts.candidateSha ?? "korundu").slice(0, 8)}) 0 yeni ajan mesajıyla doğrulandı.`,
      updatedAt: now,
    };
  }

  private async executeLiveIndependentVerification(
    work: WorkCase,
    intent: IntentMessage,
  ): Promise<ActionReceipt> {
    const now = new Date().toISOString();
    const rawWt = work.gitFacts.worktreePath;
    if (!rawWt) {
      throw Object.assign(new Error("Doğrulanacak yerel çalışma dizini bağlı değil."), {
        code: "NO_WORKTREE",
      });
    }
    const winWt = toNativeWinPath(rawWt);
    const headSha = await verifyCheckout(work, this.run, winWt);
    const statusOut = (
      await this.run("git", ["-C", winWt, "status", "--porcelain", "--untracked-files=normal"])
    ).stdout.trim();
    const isClean = statusOut.length === 0;

    work.gitFacts.candidateSha = headSha;
    work.gitFacts.verificationState = isClean ? "verified" : "failed";
    work.gitFacts.checks = [
      {
        command: "git status --porcelain (temiz çalışma ağacı kontrolü)",
        exitCode: isClean ? 0 : 1,
        ...(isClean ? { log: `HEAD ${headSha.slice(0, 8)} temiz.` } : { log: statusOut }),
      },
    ];
    work.updatedAt = now;

    return {
      ok: true,
      intentId: intent.intentId,
      caseKey: work.identity.caseKey,
      actionId: intent.actionId,
      summary: isClean
        ? `Yerel çalışma dizini doğrulandı (${headSha.slice(0, 8)} temiz).`
        : `Çalışma dizininde commit edilmemiş değişiklikler bulundu; yayın öncesi temizlenmeli.`,
      updatedAt: now,
    };
  }

  private async executeProtectedCleanup(
    work: WorkCase,
    intent: IntentMessage,
  ): Promise<ActionReceipt> {
    const now = new Date().toISOString();
    const cfg = await this.readLiveConfig();
    const targets = work.ownership.collectAllLifecycleTargets(
      work.gitFacts.worktreePath,
      work.gitFacts.estimatedBytes,
    );

    const receipts: SharedFateReceiptEntry[] = [];

    for (const t of targets) {
      if (!t.path) {
        receipts.push({
          role: t.role,
          label: t.label,
          path: null,
          estimatedBytes: 0,
          actionTaken: "archived",
        });
        continue;
      }

      const winWt = toNativeWinPath(t.path);
      const managedByCurrentHud = isHudManagedWorktreePath(winWt, this.hudRoot);
      const managedBySourceHud = isHudManagedWorktreePath(winWt, this.configSourceRoot);

      // CRITICAL SAFETY RULE: Never delete external user/Antigravity/Codex worktrees!
      if (!managedByCurrentHud && !managedBySourceHud) {
        receipts.push({
          role: t.role,
          label: `${t.label} (Harici çalışma dizini korundu)`,
          path: t.path,
          estimatedBytes: t.estimatedBytes,
          actionTaken: "archived",
        });
        continue;
      }

      // Managed HUD worktree under state/worktrees/issue-*: verify clean status before removal!
      const exists = await fs
        .stat(winWt)
        .then(() => true)
        .catch(() => false);

      if (!exists) {
        receipts.push({
          role: t.role,
          label: t.label,
          path: t.path,
          estimatedBytes: 0,
          actionTaken: "archived_and_cleaned",
        });
        continue;
      }

      // Repair WSL `/mnt/<drive>/...` gitdir link if present so Windows git status & worktree remove succeed cleanly
      const dotGitPath = path.join(winWt, ".git");
      try {
        const rawDot = (await fs.readFile(dotGitPath, "utf8")).trim();
        const gm = /^gitdir:\s*(\/mnt\/[a-z]\/.+)$/i.exec(rawDot);
        if (gm?.[1]) {
          const repairedMeta = toNativeWinPath(gm[1]).replace(/\\/g, "/");
          const tmpDot = `${dotGitPath}.clean-${randomUUID()}`;
          await fs.writeFile(tmpDot, `gitdir: ${repairedMeta}\n`, "utf8");
          await fs.rename(tmpDot, dotGitPath);
        }
      } catch {
        // Proceed even if .git link is missing or already broken.
      }

      let statusOut = "";
      let gitCheckBroken = false;
      try {
        statusOut = (
          await this.run("git", ["-C", winWt, "status", "--porcelain", "--untracked-files=all"])
        ).stdout.trim();
      } catch {
        gitCheckBroken = true;
      }

      if ((statusOut.length > 0 || gitCheckBroken) && !intent.forceCleanDirty) {
        throw Object.assign(
          new Error(
            `İzole worktree (${path.basename(winWt)}) içinde kaydedilmemiş değişiklikler var; yine de silmek için kapanış penceresinde zorla temizleme seçeneğini işaretleyin.`,
          ),
          { code: "DIRTY_WORKTREE_PRESERVED" },
        );
      }

      if (cfg.localRepoPath) {
        const removeArgs = [
          "-C",
          cfg.localRepoPath,
          "worktree",
          "remove",
          ...(intent.forceCleanDirty ? ["--force"] : []),
          winWt,
        ];
        try {
          await this.run("git", removeArgs);
        } catch {
          if (!intent.forceCleanDirty) {
            throw Object.assign(
              new Error(`git worktree remove başarısız oldu (${path.basename(winWt)}).`),
              { code: "WORKTREE_REMOVE_FAILED" },
            );
          }
          await fs.rm(winWt, { recursive: true, force: true });
          await this.run("git", ["-C", cfg.localRepoPath, "worktree", "prune"]).catch(() => undefined);
        }
      } else {
        await fs.rm(winWt, { recursive: true, force: Boolean(intent.forceCleanDirty) });
      }

      receipts.push({
        role: t.role,
        label: t.label,
        path: t.path,
        estimatedBytes: t.estimatedBytes,
        actionTaken: "archived_and_cleaned",
      });
    }

    work.archived = true;
    work.cleanedAt = now;
    work.gitFacts.estimatedBytes = 0;
    for (const p of work.ownership.pausedOwners) {
      p.estimatedBytes = 0;
    }
    work.updatedAt = now;

    return {
      ok: true,
      intentId: intent.intentId,
      caseKey: work.identity.caseKey,
      actionId: intent.actionId,
      summary: `Ortak kapanış tamamlandı (${receipts.length} oturum hedefi; harici kullanıcı dizinleri korundu).`,
      sharedFateTargets: receipts,
      updatedAt: now,
    };
  }
}

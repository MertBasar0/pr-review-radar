import { verifyCheckout } from "./local-worktree-discovery.ts";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type {
  ActionId,
  ActionReceipt,
  AgentOwner,
  IntentMessage,
  ResumeSessionSpec,
} from "../../contracts/types.ts";
import type { WorkCase } from "../domain/work-case.ts";
import type { CommandRunner } from "./live-mutation-adapter.ts";

const execFileAsync = promisify(execFile);

const AGENT_DISPATCH_ACTIONS: ReadonlySet<ActionId> = new Set<ActionId>([
  "claim_and_start_local",
  "resolve_conflict_with_owner",
  "request_check_fix_from_owner",
  "narrow_candidate_scope",
  "address_review_feedback",
  "send_free_turn_message",
]);

interface DetectedAgentEntry {
  id: string;
  label: string;
  runtime: "win32" | "wsl";
  transport: string;
  ready: boolean;
  isRoboBrowser?: boolean;
  supportsWorktree?: boolean;
  openclawAgentId?: string;
  targetConfig?: Record<string, unknown> & {
    targetId?: string;
    args?: string[];
  };
}

function toWslMountPath(winPath: string): string {
  const resolved = path.resolve(winPath);
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(resolved);
  if (!m) return resolved.replace(/\\/g, "/");
  return `/mnt/${m[1]!.toLowerCase()}/${m[2]!.replace(/\\/g, "/")}`;
}

function toNativeWinPath(raw: string): string {
  return process.platform === "win32"
    ? raw.replace(/^\/mnt\/([a-z])\//i, (_, d: string) => `${d.toUpperCase()}:/`)
    : raw;
}

function shortLocalLabel(targetId: string, label: string): string {
  const src = `${targetId} ${label}`.toLowerCase();
  if (src.includes("claude")) return "Yerel · Claude";
  if (src.includes("win-codex") || src.includes("windows codex")) return "Yerel · Win-Codex";
  if (src.includes("codex")) return "Yerel · Codex";
  if (src.includes("gemini")) return "Yerel · Gemini";
  if (src.includes("local_coder") || src.includes("ollama")) return "Yerel · LocalCoder";
  return "Yerel · OpenClaw";
}

function tryExtractJsonFromExecError<T>(err: unknown): T | null {
  if (!err || typeof err !== "object") return null;
  const rawStdout = (err as { stdout?: unknown }).stdout;
  if (typeof rawStdout !== "string" || !rawStdout.trim()) return null;
  const trimmed = rawStdout.trim();
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace < 0 || lastBrace <= firstBrace) return null;
  try {
    return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) as T;
  } catch {
    return null;
  }
}

export function composeContextualAgentPrompt(work: WorkCase, intent: IntentMessage): string {
  const custom = (intent.messageText ?? "").trim();
  const prNum = work.prFacts.binding?.number ?? (work.identity.originKind === "pull_request" ? work.identity.number : null);
  const branch = work.gitFacts.branch ?? work.prFacts.binding?.branch ?? "HEAD";
  const wt = work.gitFacts.worktreePath ?? "(worktree atanmadı)";

  if (intent.actionId === "resolve_conflict_with_owner") {
    return [
      `Görev: ${work.identity.repo}#${prNum ?? work.identity.number} (${work.identity.title}) dalındaki birleştirme çakışmasını (mergeState: DIRTY) çöz.`,
      `Çalışma dizini: ${wt} (dal: ${branch}).`,
      `1. Yalnızca bu çalışma dizininde çalış; güncel upstream/origin main dalını getir ve ${branch} dalını main üzerine temizce rebase et (veya çakışmaları kök neden ve mevcut mimari sınırları koruyarak çöz).`,
      `2. İlgili birim testlerini ve tip kontrollerini çalıştırıp doğrulamadan bırakma.`,
      `3. Değişiklikleri yerel dalda temiz şekilde tamamla fakat uzaktaki dala zorla push (git push) yapmadan doğrulama özetini raporla.`,
      custom ? `Ek operatör notu: ${custom}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (intent.actionId === "request_check_fix_from_owner") {
    const failing = work.prFacts.failingCheckNames.join(", ") || "başarısız CI kontrolü";
    return [
      `Görev: ${work.identity.repo}#${prNum ?? work.identity.number} üzerindeki başarısız kontrolleri (${failing}) kök neden düzeyinde düzelt.`,
      `Çalışma dizini: ${wt} (dal: ${branch}).`,
      custom || "Başarısız kontrolleri yerel olarak yeniden üret, üretim kodu büyümesini minimumda tutarak düzelt, testleri doğrula ve yerel commit hazırla (push yapmadan raporla).",
    ].join("\n");
  }

  if (intent.actionId === "address_review_feedback") {
    return [
      `Görev: ${work.identity.repo}#${prNum ?? work.identity.number} üzerindeki inceleme geri bildirimlerini karşıla.`,
      `Çalışma dizini: ${wt} (dal: ${branch}).`,
      work.prFacts.pendingReviewFeedback
        ? `İnceleme özeti: ${work.prFacts.pendingReviewFeedback}`
        : "",
      custom || "İnceleme bulgularını ilgili modül ve testlerle birlikte doğrula, düzeltmeyi yerel dalda hazırla ve push öncesi raporla.",
    ]
      .filter(Boolean)
      .join("\n");
  }

  if (intent.actionId === "narrow_candidate_scope") {
    return (
      custom ||
      `Çalışma dizinindeki (${wt}) konu dışı dosya/upstream değişikliklerini temizleyip yalnızca #${work.identity.number} kök neden düzeltmesini ve regresyon testini bırak.`
    );
  }

  return custom || `#${work.identity.number} (${work.identity.title}) üzerinde çalışmaya devam et.`;
}

export interface LocalAgentBridgeOptions {
  hudRoot: string;
  stateSourceRoot: string;
  runner?: CommandRunner;
  onAsyncCaseUpdated?: (work: WorkCase) => void;
  fastLaunchWaitMs?: number;
  spawnDetachedWorker?: (params: {
    runtime: "win32" | "wsl";
    workerScript: string;
    jobFile: string;
    workerLogFile: string;
  }) => Promise<void>;
  spawnResumeWorker?: (params: {
    workerScript: string;
    jobFile: string;
    workerLogFile: string;
  }) => Promise<void>;
}

/**
 * Live Local Agent Execution Bridge.
 * Connects `Odak Sahnesi` user intents directly to real `clawhandoff` agent sessions
 * (`win-codex`, `wsl-claude`, `wsl-openclaw:*`, `win-openclaw`, `wsl-codex`, `wsl-gemini`)
 * or explicit Antigravity IDE handoff — eliminating silent/fake turn logging.
 */
export class LocalAgentBridge {
  readonly hudRoot: string;
  readonly stateSourceRoot: string;
  private readonly run: CommandRunner;
  private readonly customSpawnWorker?: LocalAgentBridgeOptions["spawnDetachedWorker"];
  private readonly customSpawnResumeWorker?: LocalAgentBridgeOptions["spawnResumeWorker"];
  private onAsyncCaseUpdated?: (work: WorkCase) => void;
  private readonly fastLaunchWaitMs: number;

  constructor(opts: LocalAgentBridgeOptions) {
    this.hudRoot = opts.hudRoot;
    this.stateSourceRoot = opts.stateSourceRoot;
    this.customSpawnWorker = opts.spawnDetachedWorker;
    this.customSpawnResumeWorker = opts.spawnResumeWorker;
    this.onAsyncCaseUpdated = opts.onAsyncCaseUpdated;
    this.fastLaunchWaitMs = opts.fastLaunchWaitMs ?? 650;
    this.run =
      opts.runner ??
      (async (file, args, runOpts) => {
        const res = await execFileAsync(file, [...args], {
          cwd: runOpts?.cwd,
          timeout: runOpts?.timeoutMs ?? 90_000,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
          env: { ...process.env, OPENCLAW_RADAR_WORKSPACE: this.stateSourceRoot },
        });
        return { stdout: String(res.stdout ?? ""), stderr: String(res.stderr ?? "") };
      });
  }

  setAsyncCaseUpdateListener(listener: (work: WorkCase) => void): void {
    this.onAsyncCaseUpdated = listener;
  }

  handlesIntent(work: WorkCase, intent: IntentMessage): boolean {
    if (intent.resumeSession) {
      return true;
    }
    if (intent.actionId === "transfer_ownership" && intent.targetAgentId) {
      return true;
    }
    if (!AGENT_DISPATCH_ACTIONS.has(intent.actionId)) return false;
    if (work.ownership.activeOwner.kind === "robo" && !intent.targetAgentId) return false;
    return true;
  }

  private buildResumedOwner(work: WorkCase, spec: ResumeSessionSpec, turnNumber: number): AgentOwner {
    const shortId = spec.sessionId.slice(0, 8);
    const kindTitle =
      spec.assistantKind === "agy"
        ? spec.runtime === "wsl"
          ? "Antigravity CLI (WSL)"
          : "Antigravity CLI"
        : spec.assistantKind === "claude"
          ? spec.runtime === "wsl"
            ? "Claude Code (WSL)"
            : "Claude Code"
          : spec.runtime === "wsl"
            ? "Codex (WSL)"
            : "Codex";
    const label = spec.label?.trim() || `${kindTitle} · ${shortId}`;
    const shortLabel =
      spec.assistantKind === "agy"
        ? `Yerel · AGY CLI (${shortId})`
        : spec.assistantKind === "claude"
          ? `Yerel · Claude (${shortId})`
          : `Yerel · Codex (${shortId})`;
    return {
      kind: "local",
      provider: `${spec.assistantKind}-resume`,
      targetId: `resume:${spec.assistantKind}:${spec.runtime}`,
      label,
      shortLabel,
      handoffId: `resume_${spec.assistantKind}_${spec.sessionId}`,
      turnNumber,
      worktreePath: work.gitFacts.worktreePath ?? spec.cwd ?? null,
    };
  }

  private async preparePrCheckout(work: WorkCase, requestedDir?: string | null): Promise<void> {
    const pr = work.prFacts.binding;
    if (!pr || work.identity.caseRole === "reviewed_pr") return;
    const git = work.gitFacts;
    if (git.worktreePath || requestedDir) {
      const selectedDir = git.worktreePath ?? requestedDir!;
      if (requestedDir && path.resolve(toNativeWinPath(requestedDir)).toLowerCase() !== path.resolve(toNativeWinPath(selectedDir)).toLowerCase()) {
        throw new Error("Seçilen oturum farklı bir çalışma dizinine bağlı.");
      }
      if (!git.worktreePath) {
        git.externalWorktree = true;
        git.branch = pr.branch;
        git.candidateSha = work.prFacts.headSha;
      }
      if (git.externalWorktree && git.branch && pr.branch && git.branch !== pr.branch) {
        throw new Error("Yerel dal PR dalıyla eşleşmiyor. Radar’ı yenile.");
      }
      await verifyCheckout(work, this.run, selectedDir);
      git.worktreePath = selectedDir;
      return;
    }
    const config = await this.readStateJson<{handoff?: {localRepoPath?: string}; watch?: {localRepoPath?: string}}>(
      path.join("state", "config.json"),
    );
    const root = config?.handoff?.localRepoPath ?? config?.watch?.localRepoPath;
    const sha = work.prFacts.headSha;
    if (!root || !sha || !/^[a-f0-9]{40}$/i.test(sha) || !pr.branch) {
      throw new Error("PR dalı ve commit doğrulanamadı. Radar’ı yenile.");
    }
    const repo = work.identity.repo;
    const localBranch = `radar/${repo}/pr-${pr.number}`;
    const dir = path.join(this.stateSourceRoot, "state", "worktrees", repo.replace("/", "__"), `pr-${pr.number}`);
    if (!existsSync(dir)) {
      const ref = `refs/radar/${repo}/pr-${pr.number}`;
      await this.run("git", ["-C", root, "fetch", "--no-tags", "--no-write-fetch-head",
        `https://github.com/${repo}.git`, `+refs/pull/${pr.number}/head:${ref}`], {timeoutMs: 60000});
      const fetched = (await this.run("git", ["-C", root, "rev-parse", ref])).stdout.trim();
      if (fetched !== sha) throw new Error("GitHub PR commit’i değişti. Radar’ı yenile.");
      await fs.mkdir(path.dirname(dir), {recursive: true});
      await this.run("git", ["-C", root, "worktree", "add", "-b", localBranch, dir, sha], {timeoutMs: 90000});
    }
    git.externalWorktree = false;
    git.branch = localBranch;
    git.candidateSha = sha;
    await verifyCheckout(work, this.run, dir);
    git.worktreePath = dir;
  }

  async bindPriorSession(
    work: WorkCase,
    spec: ResumeSessionSpec,
    intentId = `bind_resume_${randomUUID()}`,
  ): Promise<ActionReceipt> {
    if (!/^[A-Za-z0-9._:-]{6,128}$/.test(spec.sessionId)) {
      throw Object.assign(new Error("Geçersiz oturum kimliği (sessionId)."), {
        code: "INVALID_SESSION_ID",
      });
    }
    const now = new Date().toISOString();
    await this.preparePrCheckout(work, spec.cwd);
    const nextTurn = Math.max(1, work.ownership.activeOwner.turnNumber ?? 1);
    const owner = this.buildResumedOwner(work, spec, nextTurn);
    const effectiveCwd = work.gitFacts.worktreePath ?? spec.cwd ?? null;
    const normalizedSpec: ResumeSessionSpec = {
      ...spec,
      cwd: effectiveCwd,
      label: owner.label,
    };

    const handoffsDir = path.join(this.stateSourceRoot, "state", "handoffs");
    await fs.mkdir(handoffsDir, { recursive: true });
    const statusFile = path.join(handoffsDir, `session-issue-${work.identity.number}.json`);
    const prNum =
      work.prFacts.binding?.number ??
      (work.identity.originKind === "pull_request" ? work.identity.number : null);
    const prUrl = work.prFacts.binding?.url ?? work.identity.url ?? null;

    await fs.writeFile(
      statusFile,
      `${JSON.stringify(
        {
          repo: work.identity.repo,
          issueNumber: work.identity.number,
          prNumber: prNum,
          prUrl,
          handoffId: owner.handoffId,
          phase: "settled",
          targetId: owner.targetId,
          targetLabel: owner.label,
          worktreePath: effectiveCwd,
          localBranch: work.gitFacts.branch,
          turnNumber: nextTurn,
          resumeEngine: normalizedSpec,
          updatedAt: now,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    if (
      work.ownership.activeOwner.handoffId &&
      work.ownership.activeOwner.handoffId !== owner.handoffId
    ) {
      work.transferOwnership(
        owner,
        `Mevcut ${owner.label} oturumuna doğrudan resume köprüsü bağlandı.`,
        now,
      );
    } else {
      work.ownership.activeOwner = { ...owner };
    }
    work.bridgeFacts.phase = "settled";
    work.bridgeFacts.errorCode = null;
    work.bridgeFacts.errorMessage = null;
    work.appendTurn({
      turnId: `resume_bind_${intentId}`,
      handoffId: owner.handoffId!,
      turnNumber: nextTurn,
      speaker: "system",
      ownerKind: "local",
      ownerLabel: "Oturum Devam (Resume) Köprüsü",
      markdownReply: `**⇄ ${owner.label}** oturumu bu vakaya bağlandı. Alttaki mesaj kutusuna yazdığınız her mesaj artık doğrudan bu oturum kimliğine (\`${spec.sessionId.slice(0, 12)}…\`) iletilecek.`,
      createdAt: now,
    });
    work.updatedAt = now;

    return {
      ok: true,
      intentId,
      caseKey: work.identity.caseKey,
      actionId: "transfer_ownership",
      summary: `${owner.label} oturumuna resume köprüsü bağlandı; serbest mesajlar doğrudan bu oturuma gidecek.`,
      updatedAt: now,
    };
  }

  private resolveScriptPath(scriptName: string): string {
    const candidates = [
      path.join(this.hudRoot, "scripts", scriptName),
      path.join(this.stateSourceRoot, "scripts", scriptName),
    ];
    const hit = candidates.find((p) => existsSync(p));
    if (!hit) {
      throw Object.assign(new Error(`Gerekli betik bulunamadı: ${scriptName}`), {
        code: "MISSING_HUD_SCRIPT",
      });
    }
    return hit;
  }

  private resolveClawhandoffEntry(config: Record<string, unknown> | null): string {
    const handoffCfg = (config?.handoff ?? null) as { clawhandoffPath?: string } | null;
    const candidates = [
      handoffCfg?.clawhandoffPath
        ? path.join(path.resolve(handoffCfg.clawhandoffPath), "dist", "index.js")
        : "",
      process.env.CLAWHANDOFF_PACKAGE_ROOT
        ? path.join(path.resolve(process.env.CLAWHANDOFF_PACKAGE_ROOT), "dist", "index.js")
        : "",
      path.resolve(this.stateSourceRoot, "..", "clawhandoff", "dist", "index.js"),
      path.resolve(this.hudRoot, "..", "..", "..", "clawhandoff", "dist", "index.js"),
    ].filter(Boolean);

    const hit = candidates.find((p) => existsSync(p));
    if (!hit) {
      throw Object.assign(
        new Error("clawhandoff paketi (dist/index.js) bulunamadı; yerel ajan işçisi başlatılamadı."),
        { code: "MISSING_CLAWHANDOFF_ENTRY" },
      );
    }
    return hit;
  }

  private async readStateJson<T>(relPath: string): Promise<T | null> {
    for (const root of [this.stateSourceRoot, this.hudRoot]) {
      try {
        const raw = await fs.readFile(path.join(root, relPath), "utf8");
        return JSON.parse(raw.replace(/^\uFEFF/, "")) as T;
      } catch {
        // Try next root.
      }
    }
    return null;
  }

  private async findChosenAgent(agentId: string): Promise<DetectedAgentEntry> {
    const detected = await this.readStateJson<{ agents?: DetectedAgentEntry[] }>(
      path.join("state", "detected-agents.json"),
    );
    const hit = detected?.agents?.find((a) => a.id === agentId && !a.isRoboBrowser);
    if (!hit) {
      throw Object.assign(
        new Error(`Seçilen yerel asistan hedefi ("${agentId}") detected-agents.json içinde bulunamadı.`),
        { code: "UNKNOWN_TARGET_AGENT" },
      );
    }
    if (!hit.ready) {
      throw Object.assign(
        new Error(`Seçilen yerel asistan ("${hit.label}") şu an hazır değil.`),
        { code: "AGENT_NOT_READY" },
      );
    }
    return hit;
  }

  private async tryOpenWorktreeInIde(worktreePath: string | null): Promise<string> {
    if (!worktreePath) return "Çalışma dizini atanmamış; yalnızca görev yönergesi kopyalandı.";
    const nativeWt = toNativeWinPath(worktreePath);
    if (!existsSync(nativeWt)) {
      return `Dizin bulunamadı (${nativeWt}); görev yönergesi panoya kopyalandı.`;
    }
    try {
      const child = spawn("cmd.exe", ["/c", "agy", nativeWt], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve());
        child.once("error", reject);
      });
      child.unref();
      return `Çalışma dizini (${path.basename(nativeWt)}) Antigravity ile tetiklendi ve görev yönergesi panoya kopyalandı.`;
    } catch {
      try {
        const explorer = spawn("explorer.exe", [nativeWt], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        });
        explorer.unref();
      } catch {
        // Ignore UI shell launch error in headless tests.
      }
      return `Çalışma dizini (${path.basename(nativeWt)}) açıldı ve görev yönergesi Antigravity'ye yapıştırılmak üzere panoya kopyalandı.`;
    }
  }

  async execute(work: WorkCase, intent: IntentMessage): Promise<ActionReceipt> {
    const now = new Date().toISOString();
    if (intent.targetAgentId !== "antigravity-ide" || work.gitFacts.worktreePath) {
      if (work.prFacts.binding && (intent.targetAgentId || intent.resumeSession || work.gitFacts.worktreePath)) {
        await this.preparePrCheckout(work, intent.resumeSession?.cwd);
      } else if (work.gitFacts.worktreePath && work.gitFacts.branch) {
        await verifyCheckout(work, this.run);
      }
    }
    const promptText = composeContextualAgentPrompt(work, intent);

    // 1. Explicit Antigravity IDE handoff (honest clipboard + directory launch, never fake CLI worker!)
    if (intent.targetAgentId === "antigravity-ide") {
      const openNote = await this.tryOpenWorktreeInIde(work.gitFacts.worktreePath);
      work.appendTurn({
        turnId: `agy_handoff_${intent.intentId}`,
        handoffId: work.ownership.activeOwner.handoffId ?? "antigravity_ide_handoff",
        turnNumber: (work.ownership.activeOwner.turnNumber ?? 0) + 1,
        speaker: "system",
        ownerKind: "local",
        ownerLabel: "Antigravity IDE Devir Paketi",
        markdownReply: `${openNote}\n\n**Panoya Kopyalanan Görev Yönergesi:**\n\`\`\`text\n${promptText}\n\`\`\``,
        createdAt: now,
      });
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: openNote,
        clipboardText: promptText,
        updatedAt: now,
      };
    }

    const handoffsDir = path.join(this.stateSourceRoot, "state", "handoffs");
    const statusFile = path.join(handoffsDir, `session-issue-${work.identity.number}.json`);
    const jobFile = path.join(handoffsDir, `job-issue-${work.identity.number}.json`);

    let existingSession: {
      handoffId?: string;
      requestId?: string;
      turnId?: string;
      phase?: string;
      targetId?: string;
      targetLabel?: string;
      worktreePath?: string;
      repo?: string;
      resumeEngine?: ResumeSessionSpec;
    } | null = null;
    try {
      existingSession = JSON.parse(
        (await fs.readFile(statusFile, "utf8")).replace(/^\uFEFF/, ""),
      );
    } catch {
      existingSession = null;
    }

    if (!intent.targetAgentId && !intent.resumeSession && existingSession?.handoffId &&
        existingSession.handoffId !== work.ownership.activeOwner.handoffId) {
      throw Object.assign(new Error("Kayıtlı oturum değişti. Kartı yenile ve oturumu yeniden seç."), {code: "STALE_HANDOFF"});
    }
    if (!intent.targetAgentId && !intent.resumeSession && existingSession) {
      const sessionDir = existingSession.worktreePath ?? existingSession.resumeEngine?.cwd;
      const sameDir = !sessionDir || (work.gitFacts.worktreePath &&
        path.resolve(toNativeWinPath(sessionDir)).toLowerCase() === path.resolve(toNativeWinPath(work.gitFacts.worktreePath)).toLowerCase());
      if (!sameDir || (existingSession.repo && existingSession.repo.toLowerCase() !== work.identity.repo.toLowerCase())) {
        throw Object.assign(new Error("Oturum deposu veya çalışma dizini değişti."), {code:"STALE_HANDOFF"});
      }
    }
    const activeResumeSpec: ResumeSessionSpec | null =
      intent.resumeSession ?? (!intent.targetAgentId ? (existingSession?.resumeEngine ?? null) : null);

    // 1B. Direct CLI Resume Bridge (`codex exec resume <id>` / `claude --resume <id>`)
    if (activeResumeSpec) {
      return await this.executeResumedSessionTurn(work, intent, activeResumeSpec, promptText, now);
    }

    const hasRealBoundHandoff =
      Boolean(existingSession?.handoffId) &&
      existsSync(jobFile) &&
      !intent.targetAgentId;

    // 2. Continue an ALREADY active real clawhandoff session via canonical `handoff-launcher.mjs --mode continue`
    if (hasRealBoundHandoff && existingSession?.handoffId) {
      const launcherScript = this.resolveScriptPath("handoff-launcher.mjs");
      const tmpPrompt = path.join(os.tmpdir(), `odak-continue-${randomUUID()}.txt`);
      await fs.writeFile(tmpPrompt, promptText, "utf8");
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
          existingSession.handoffId,
          ...(existingSession.requestId
            ? ["--expected-request-id", existingSession.requestId]
            : []),
          ...(existingSession.turnId ? ["--expected-turn-id", existingSession.turnId] : []),
          "--prompt-file",
          tmpPrompt,
        ];
        let parsed: {
          ok?: boolean;
          code?: string;
          message?: string;
          agentLabel?: string;
        };
        try {
          const { stdout } = await this.run(process.execPath, args, {
            cwd: this.stateSourceRoot,
            timeoutMs: 45_000,
          });
          parsed = JSON.parse(stdout.trim() || "{}");
        } catch (err) {
          const fromStdout = tryExtractJsonFromExecError<typeof parsed>(err);
          if (fromStdout) {
            parsed = fromStdout;
          } else {
            throw err;
          }
        }
        if (!parsed.ok) {
          throw Object.assign(
            new Error(parsed.message || "Yerel ajan oturumuna devam talimatı gönderilemedi."),
            { code: parsed.code || "CONTINUE_FAILED" },
          );
        }

        const nextTurn = (work.ownership.activeOwner.turnNumber ?? 0) + 1;
        work.ownership.activeOwner.turnNumber = nextTurn;
        work.bridgeFacts.phase = "running";
        work.appendTurn({
          turnId: `live_cont_${intent.intentId}`,
          handoffId: existingSession.handoffId,
          turnNumber: nextTurn,
          speaker: "user",
          ownerKind: "local",
          ownerLabel: `Operatör → ${parsed.agentLabel ?? work.ownership.activeOwner.shortLabel}`,
          markdownReply: promptText,
          createdAt: now,
        });
        return {
          ok: true,
          intentId: intent.intentId,
          caseKey: work.identity.caseKey,
          actionId: intent.actionId,
          summary: `Talimat gerçek ${parsed.agentLabel ?? work.ownership.activeOwner.shortLabel} işçisine iletildi ve ajan çalışmaya başladı.`,
          updatedAt: now,
        };
      } finally {
        await fs.rm(tmpPrompt, { force: true }).catch(() => undefined);
      }
    }

    // 3. No real clawhandoff session exists yet (external worktree like #153915 OR fresh unassigned issue):
    // REQUIRE an explicit `targetAgentId` instead of silently logging a fake turn!
    if (!intent.targetAgentId) {
      throw Object.assign(
        new Error(
          "Bu vakada bağlı bir canlı ajan işçisi yok; lütfen çalıştırılacak hedef asistanı (ör. Windows Codex, Claude Code veya Antigravity IDE) seçin.",
        ),
        { code: "TARGET_AGENT_REQUIRED" },
      );
    }

    const chosenAgent = await this.findChosenAgent(intent.targetAgentId);

    // 3A. Existing Worktree (e.g. external PR worktree `E:/openclaw-153915`): attach worker directly onto that worktree!
    if (work.gitFacts.worktreePath && existsSync(toNativeWinPath(work.gitFacts.worktreePath))) {
      return await this.attachWorkerToExistingWorktree(work, intent, chosenAgent, promptText, now);
    }

    // 3B. Fresh Issue without existing worktree (from Surface Focus or Candidate Queue):
    // Run `handoff-launcher.mjs --mode launch` with a fast Stage-1 race so multi-second NTFS
    // `git worktree add` + `clawhandoff` worker bootstrap NEVER blocks or times out the UI!
    const launcherScript = this.resolveScriptPath("handoff-launcher.mjs");
    const customNote = (intent.messageText ?? "").trim();
    const tmpLaunchPrompt = customNote
      ? path.join(os.tmpdir(), `odak-launch-${randomUUID()}.txt`)
      : null;
    if (tmpLaunchPrompt) {
      await fs.writeFile(tmpLaunchPrompt, customNote, "utf8");
    }

    const args = [
      launcherScript,
      "--mode",
      "launch",
      "--repo",
      work.identity.repo,
      "--issue",
      String(work.identity.number),
      "--agent-id",
      chosenAgent.id,
      ...(intent.overrideClaimCheck ? ["--override-claim-check"] : []),
      ...(intent.allowAnalysisOnly && !intent.postClaimComment ? ["--allow-analysis-only"] : []),
      ...(intent.postClaimComment ? [] : ["--no-claim"]),
      ...(tmpLaunchPrompt ? ["--prompt-file", tmpLaunchPrompt] : []),
    ];

    type LaunchParsedResult = {
      ok?: boolean;
      code?: string;
      message?: string;
      handoffId?: string | null;
      worktreePath?: string | null;
      agentLabel?: string;
    };

    const launchPromise: Promise<LaunchParsedResult> = this.run(process.execPath, args, {
      cwd: this.stateSourceRoot,
      timeoutMs: 240_000,
    })
      .then(
        ({ stdout }) => JSON.parse(stdout.trim() || "{}") as LaunchParsedResult,
        (err) => {
          const extracted = tryExtractJsonFromExecError<LaunchParsedResult>(err);
          if (extracted) return extracted;
          throw err;
        },
      )
      .finally(() => {
        if (tmpLaunchPrompt) {
          void fs.rm(tmpLaunchPrompt, { force: true }).catch(() => undefined);
        }
      });

    const targetId = chosenAgent.targetConfig?.targetId ?? chosenAgent.id;
    const shortLabel = shortLocalLabel(targetId, chosenAgent.label);

    const applyLaunchSuccess = (parsed: LaunchParsedResult, ts: string) => {
      const owner: AgentOwner = {
        kind: "local",
        provider: chosenAgent.transport,
        targetId,
        label: parsed.agentLabel ?? chosenAgent.label,
        shortLabel,
        handoffId: parsed.handoffId ?? null,
        turnNumber: 1,
        worktreePath: parsed.worktreePath ?? null,
      };
      if (
        work.ownership.activeOwner.kind === "local" &&
        work.ownership.activeOwner.targetId === targetId &&
        !work.ownership.activeOwner.handoffId
      ) {
        work.ownership.activeOwner = { ...owner };
      } else {
        work.transferOwnership(owner, `${chosenAgent.label} oturumu başlatıldı.`, ts);
      }
      if (parsed.worktreePath) {
        work.gitFacts.worktreePath = parsed.worktreePath;
      }
      work.bridgeFacts.phase = "running";
      work.bridgeFacts.errorCode = null;
      work.bridgeFacts.errorMessage = null;
      work.bridgeFacts.directiveReason = null;
      work.updatedAt = ts;
    };

    const raced = await Promise.race([
      launchPromise.then(
        (res) => ({ kind: "settled" as const, res }),
        (err: Error & { code?: string }) => ({ kind: "rejected" as const, err }),
      ),
      delay(this.fastLaunchWaitMs).then(() => ({ kind: "pending" as const })),
    ]);

    if (raced.kind === "rejected") {
      throw raced.err;
    }

    if (raced.kind === "settled") {
      const parsed = raced.res;
      if (!parsed.ok) {
        throw Object.assign(
          new Error(parsed.message || `#${work.identity.number} için yerel ajan başlatılamadı.`),
          { code: parsed.code || "HANDOFF_LAUNCH_FAILED" },
        );
      }
      applyLaunchSuccess(parsed, now);
      if (!work.turns.some((t) => t.turnId === `live_launch_${intent.intentId}`)) {
        work.appendTurn({
          turnId: `live_launch_${intent.intentId}`,
          handoffId: parsed.handoffId ?? `launch_${work.identity.number}`,
          turnNumber: 1,
          speaker: "user",
          ownerKind: "local",
          ownerLabel: `Operatör → ${shortLabel}`,
          markdownReply: promptText,
          createdAt: now,
        });
      }
      return {
        ok: true,
        intentId: intent.intentId,
        caseKey: work.identity.caseKey,
        actionId: intent.actionId,
        summary: `#${work.identity.number} için ${chosenAgent.label} oturumu izole worktree üzerinde başlatıldı.`,
        updatedAt: now,
      };
    }

    // Launch is actively preparing the isolated Git worktree & clawhandoff worker (>650 ms):
    // Transition case immediately to `phase: "starting"` so the UI switches to the case stage at once!
    const provisionalOwner: AgentOwner = {
      kind: "local",
      provider: chosenAgent.transport,
      targetId,
      label: chosenAgent.label,
      shortLabel,
      handoffId: null,
      turnNumber: 1,
      worktreePath: null,
    };
    work.transferOwnership(
      provisionalOwner,
      `${chosenAgent.label} oturumu hazırlanıyor…`,
      now,
    );
    work.bridgeFacts.phase = "starting";
    work.bridgeFacts.errorCode = null;
    work.bridgeFacts.errorMessage = null;
    work.bridgeFacts.directiveReason = `1/4 · #${work.identity.number} için izole Git worktree ve ${chosenAgent.label} işçisi hazırlanıyor…`;
    work.appendTurn({
      turnId: `live_launch_${intent.intentId}`,
      handoffId: `starting_${work.identity.number}`,
      turnNumber: 1,
      speaker: "user",
      ownerKind: "local",
      ownerLabel: `Operatör → ${shortLabel}`,
      markdownReply: promptText,
      createdAt: now,
    });

    void launchPromise
      .then((parsed) => {
        const ts = new Date().toISOString();
        if (!parsed.ok) {
          work.bridgeFacts.phase = "failed";
          work.bridgeFacts.errorCode = parsed.code ?? "HANDOFF_LAUNCH_FAILED";
          work.bridgeFacts.errorMessage =
            parsed.message ?? `#${work.identity.number} için yerel ajan başlatılamadı.`;
          work.appendTurn({
            turnId: `live_launch_err_${intent.intentId}`,
            handoffId: `failed_${work.identity.number}`,
            turnNumber: 1,
            speaker: "system",
            ownerKind: "local",
            ownerLabel: "Başlatma Hatası",
            markdownReply: `**Yerel ajan başlatılamadı (${chosenAgent.label}):** ${work.bridgeFacts.errorMessage}`,
            createdAt: ts,
          });
          work.updatedAt = ts;
        } else {
          applyLaunchSuccess(parsed, ts);
        }
        this.onAsyncCaseUpdated?.(work);
      })
      .catch((err: Error & { code?: string }) => {
        const ts = new Date().toISOString();
        work.bridgeFacts.phase = "failed";
        work.bridgeFacts.errorCode = err.code ?? "HANDOFF_LAUNCH_EXCEPTION";
        work.bridgeFacts.errorMessage = err.message || "Yerel ajan başlatılırken beklenmeyen hata oluştu.";
        work.appendTurn({
          turnId: `live_launch_err_${intent.intentId}`,
          handoffId: `failed_${work.identity.number}`,
          turnNumber: 1,
          speaker: "system",
          ownerKind: "local",
          ownerLabel: "Başlatma Hatası",
          markdownReply: `**Yerel ajan başlatılırken hata oluştu (${chosenAgent.label}):** ${work.bridgeFacts.errorMessage}`,
          createdAt: ts,
        });
        work.updatedAt = ts;
        this.onAsyncCaseUpdated?.(work);
      });

    return {
      ok: true,
      intentId: intent.intentId,
      caseKey: work.identity.caseKey,
      actionId: intent.actionId,
      summary: `#${work.identity.number} için ${chosenAgent.label} devri alındı; izole worktree ve işçi oturumu hazırlanıyor (1/4 → 4/4)…`,
      updatedAt: now,
    };
  }

  private async attachWorkerToExistingWorktree(
    work: WorkCase,
    intent: IntentMessage,
    chosenAgent: DetectedAgentEntry,
    promptText: string,
    now: string,
  ): Promise<ActionReceipt> {
    const config = await this.readStateJson<Record<string, unknown>>(
      path.join("state", "config.json"),
    );
    const clawhandoffEntry = this.resolveClawhandoffEntry(config);
    const workerScript = this.resolveScriptPath("handoff-session-worker.mjs");
    const nativeWt = toNativeWinPath(work.gitFacts.worktreePath!);

    // Resolve current HEAD SHA inside the existing worktree
    const { stdout: shaOut } = await this.run("git", ["-C", nativeWt, "rev-parse", "HEAD"], {
      timeoutMs: 10_000,
    });
    const headSha = shaOut.trim().toLowerCase();

    const runtimeCwd = chosenAgent.runtime === "wsl" ? toWslMountPath(nativeWt) : nativeWt;
    const targetId = chosenAgent.targetConfig?.targetId ?? chosenAgent.id;
    let dataDir = path.join(os.homedir(), ".clawhandoff");
    if (chosenAgent.runtime === "wsl") {
      const { stdout: wslHome } = await this.run(
        "wsl.exe",
        ["-e", "bash", "-lc", 'printf "%s" "$HOME/.clawhandoff"'],
        { timeoutMs: 6_000 },
      );
      dataDir = wslHome.trim() || "/tmp/clawhandoff";
    }

    const targetArgs = [...(chosenAgent.targetConfig?.args ?? [])];
    if (chosenAgent.openclawAgentId) {
      targetArgs.push(
        "--session",
        `agent:${chosenAgent.openclawAgentId}:radar-pr-${work.identity.number}-${String(Date.now()).slice(-6)}`,
      );
    }

    const bridgeConfig = {
      dataDir,
      defaultPublisherOwner: "remote_gated",
      targets: {
        [targetId]: {
          ...(chosenAgent.targetConfig ?? {}),
          targetId,
          args: targetArgs,
          cwd: runtimeCwd,
        },
      },
    };

    const requestId = `odak-wt-${work.identity.number}-${Date.now()}`;
    const prNum =
      work.prFacts.binding?.number ??
      (work.identity.originKind === "pull_request" ? work.identity.number : null);
    const prUrl = work.prFacts.binding?.url ?? work.identity.url ?? null;

    const envelope = {
      schemaVersion: "0.2",
      requestId,
      workspaceId: work.identity.repo,
      title: `${work.identity.repo}#${work.identity.number}: ${work.identity.title}`.slice(0, 155),
      outcome: promptText,
      mode: "implement",
      publisherOwner: "remote_gated",
      gitContext: {
        repoId: work.identity.repo,
        localRepoPath: runtimeCwd,
        remoteUrlOrPath: `https://github.com/${work.identity.repo}.git`,
        pinnedBaseCommitSha: headSha,
      },
      requestedCapabilities: {
        allowCodeEdit: true,
        allowBranchPush: false,
        allowManagedPublishStage: false,
      },
      advisoryInstructions: [
        {
          instruction:
            "Lütfen tüm özet ve açıklama yanıtlarını Türkçe olarak yaz; kod/git tanımlayıcılarını koru.",
          reason: "Operatör arayüz dili Türkçe.",
        },
      ],
      priorEvidence: [
        {
          claim: `Existing worktree ${runtimeCwd} at HEAD ${headSha}`,
          sourceRef: prUrl ?? `github:${work.identity.repo}#${work.identity.number}`,
        },
      ],
      acceptanceCriteria: [
        "Belirtilen görevi mevcut çalışma dizininde tamamla, testleri doğrula ve push yapmadan raporla.",
      ],
    };

    const handoffsDir = path.join(this.stateSourceRoot, "state", "handoffs");
    await fs.mkdir(handoffsDir, { recursive: true });
    const statusFile = path.join(handoffsDir, `session-issue-${work.identity.number}.json`);
    const jobFile = path.join(handoffsDir, `job-issue-${work.identity.number}.json`);
    const indexFile = path.join(handoffsDir, "active-sessions.json");
    const workerLogFile = path.join(handoffsDir, `worker-issue-${work.identity.number}.log`);

    const jobPayload = {
      clawhandoffEntry:
        chosenAgent.runtime === "wsl" ? toWslMountPath(clawhandoffEntry) : clawhandoffEntry,
      bridgeConfig,
      targetId,
      targetLabel: chosenAgent.label,
      issueNumber: work.identity.number,
      repo: work.identity.repo,
      requestedAt: now,
      envelope,
      displayWorktreePath: nativeWt,
      statusFile: chosenAgent.runtime === "wsl" ? toWslMountPath(statusFile) : statusFile,
      indexFile: chosenAgent.runtime === "wsl" ? toWslMountPath(indexFile) : indexFile,
    };

    await fs.writeFile(jobFile, `${JSON.stringify(jobPayload, null, 2)}\n`, "utf8");
    await fs.writeFile(
      statusFile,
      `${JSON.stringify(
        {
          repo: work.identity.repo,
          issueNumber: work.identity.number,
          prNumber: prNum,
          prUrl,
          phase: "starting",
          requestId,
          targetId,
          targetLabel: chosenAgent.label,
          worktreePath: nativeWt,
          localBranch: work.gitFacts.branch,
          requestedAt: now,
          startedAt: now,
          updatedAt: now,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    if (this.customSpawnWorker) {
      await this.customSpawnWorker({
        runtime: chosenAgent.runtime,
        workerScript,
        jobFile,
        workerLogFile,
      });
    } else {
      await this.spawnRealDetachedWorker({
        runtime: chosenAgent.runtime,
        workerScript,
        jobFile,
        workerLogFile,
      });
    }

    // Wait briefly (up to 8s) for initial worker acknowledgment or early failure
    let latest: {
      requestId?: string;
      handoffId?: string;
      turnId?: string;
      phase?: string;
      errorMessage?: string;
    } | null = null;
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      await delay(400);
      try {
        const s = JSON.parse((await fs.readFile(statusFile, "utf8")).replace(/^\uFEFF/, ""));
        if (s && s.requestId === requestId) {
          latest = s;
          if (s.phase === "failed") {
            throw Object.assign(
              new Error(
                `Ajan oturumu başlatılırken hata verdi (${chosenAgent.label}): ${s.errorMessage ?? "worker logunu kontrol edin"}`,
              ),
              { code: "AGENT_WORKER_FAILED" },
            );
          }
          if (s.handoffId || s.phase === "running" || s.phase === "settled") {
            break;
          }
        }
      } catch (err) {
        if ((err as { code?: string }).code === "AGENT_WORKER_FAILED") throw err;
      }
    }

    const newOwner: AgentOwner = {
      kind: "local",
      provider: chosenAgent.transport,
      targetId,
      label: chosenAgent.label,
      shortLabel: shortLocalLabel(targetId, chosenAgent.label),
      handoffId: latest?.handoffId ?? null,
      requestId,
      turnId: latest?.turnId ?? null,
      turnNumber: 1,
      worktreePath: nativeWt,
    };

    if (work.ownership.activeOwner.handoffId || work.ownership.activeOwner.kind === "robo") {
      work.transferOwnership(
        newOwner,
        `Mevcut çalışma dizini üzerinde ${chosenAgent.label} oturumu başlatıldı.`,
        now,
      );
    } else {
      work.ownership.activeOwner = { ...newOwner };
    }
    work.bridgeFacts.phase =
      latest?.phase === "settled" || latest?.phase === "published" ? latest.phase : "running";
    work.appendTurn({
      turnId: `live_start_${intent.intentId}`,
      handoffId: latest?.handoffId ?? requestId,
      turnNumber: 1,
      speaker: "user",
      ownerKind: "local",
      ownerLabel: `Operatör → ${newOwner.shortLabel}`,
      markdownReply: promptText,
      createdAt: now,
    });

    return {
      ok: true,
      intentId: intent.intentId,
      caseKey: work.identity.caseKey,
      actionId: intent.actionId,
      summary: `${chosenAgent.label} işçisi mevcut çalışma dizini (${path.basename(nativeWt)}) üzerinde başlatıldı.`,
      updatedAt: now,
    };
  }

  private async spawnRealDetachedWorker(params: {
    runtime: "win32" | "wsl";
    workerScript: string;
    jobFile: string;
    workerLogFile: string;
  }): Promise<void> {
    let file = process.execPath;
    let args: string[];
    if (params.runtime === "wsl") {
      const setup =
        'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; for d in "$HOME"/.ocm/envs/daily/.openclaw "$HOME"/.ocm/envs/*/.openclaw "$HOME"/.openclaw; do if [ -f "$d/openclaw.json" ]; then export OPENCLAW_STATE_DIR="$d"; break; fi; done; exec node "$@"';
      file = "wsl.exe";
      args = [
        "-e",
        "bash",
        "-lc",
        setup,
        "radar-worker",
        toWslMountPath(params.workerScript),
        "--job-file",
        toWslMountPath(params.jobFile),
      ];
    } else {
      args = [params.workerScript, "--job-file", params.jobFile];
    }

    const logFh = await fs.open(params.workerLogFile, "a");
    try {
      const child = spawn(file, args, {
        detached: true,
        stdio: ["ignore", logFh.fd, logFh.fd],
        windowsHide: true,
      });
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve());
        child.once("error", reject);
      });
      child.unref();
    } finally {
      await logFh.close();
    }
  }

  private async executeResumedSessionTurn(
    work: WorkCase,
    intent: IntentMessage,
    spec: ResumeSessionSpec,
    promptText: string,
    now: string,
  ): Promise<ActionReceipt> {
    if (!/^[A-Za-z0-9._:-]{6,128}$/.test(spec.sessionId)) {
      throw Object.assign(new Error("Geçersiz oturum kimliği (sessionId)."), {
        code: "INVALID_SESSION_ID",
      });
    }

    const workerScript = this.resolveScriptPath("resume-cli-session-worker.mjs");
    const handoffsDir = path.join(this.stateSourceRoot, "state", "handoffs");
    await fs.mkdir(handoffsDir, { recursive: true });

    const nextTurn = (work.ownership.activeOwner.turnNumber ?? 0) + 1;
    const owner = this.buildResumedOwner(work, spec, nextTurn);
    const effectiveCwd = work.gitFacts.worktreePath ?? spec.cwd ?? null;
    const normalizedSpec: ResumeSessionSpec = {
      ...spec,
      cwd: effectiveCwd,
      label: owner.label,
    };

    const turnReplyId = `resume_reply_${work.identity.number}_${nextTurn}_${Date.now()}`;
    const statusFile = path.join(handoffsDir, `session-issue-${work.identity.number}.json`);
    const resumeJobFile = path.join(handoffsDir, `resume-job-issue-${work.identity.number}.json`);
    const workerLogFile = path.join(handoffsDir, `resume-worker-issue-${work.identity.number}.log`);
    const prNum =
      work.prFacts.binding?.number ??
      (work.identity.originKind === "pull_request" ? work.identity.number : null);
    const prUrl = work.prFacts.binding?.url ?? work.identity.url ?? null;

    await fs.writeFile(
      resumeJobFile,
      `${JSON.stringify(
        {
          repo: work.identity.repo,
          issueNumber: work.identity.number,
          handoffId: owner.handoffId,
          turnNumber: nextTurn,
          turnId: turnReplyId,
          assistantKind: normalizedSpec.assistantKind,
          sessionId: normalizedSpec.sessionId,
          runtime: normalizedSpec.runtime,
          cwd: effectiveCwd,
          promptText,
          statusFile,
          requestedAt: now,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    await fs.writeFile(
      statusFile,
      `${JSON.stringify(
        {
          repo: work.identity.repo,
          issueNumber: work.identity.number,
          prNumber: prNum,
          prUrl,
          handoffId: owner.handoffId,
          phase: "running",
          targetId: owner.targetId,
          targetLabel: owner.label,
          worktreePath: effectiveCwd,
          localBranch: work.gitFacts.branch,
          turnNumber: nextTurn,
          resumeEngine: normalizedSpec,
          updatedAt: now,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    if (this.customSpawnResumeWorker) {
      await this.customSpawnResumeWorker({
        workerScript,
        jobFile: resumeJobFile,
        workerLogFile,
      });
    } else {
      const logFh = await fs.open(workerLogFile, "a");
      try {
        const child = spawn(process.execPath, [workerScript, "--job", resumeJobFile], {
          detached: true,
          stdio: ["ignore", logFh.fd, logFh.fd],
          windowsHide: true,
        });
        await new Promise<void>((resolve, reject) => {
          child.once("spawn", () => resolve());
          child.once("error", reject);
        });
        child.unref();
      } finally {
        await logFh.close();
      }
    }

    if (
      work.ownership.activeOwner.handoffId &&
      work.ownership.activeOwner.handoffId !== owner.handoffId
    ) {
      work.transferOwnership(
        owner,
        `Mevcut ${owner.label} oturumuna doğrudan resume turu gönderildi.`,
        now,
      );
    } else {
      work.ownership.activeOwner = { ...owner };
    }
    work.bridgeFacts.phase = "running";
    work.bridgeFacts.errorCode = null;
    work.bridgeFacts.errorMessage = null;
    work.appendTurn({
      turnId: `resume_user_${intent.intentId}`,
      handoffId: owner.handoffId!,
      turnNumber: nextTurn,
      speaker: "user",
      ownerKind: "local",
      ownerLabel: `Operatör → ${owner.shortLabel}`,
      markdownReply: promptText,
      createdAt: now,
    });
    work.updatedAt = now;

    return {
      ok: true,
      intentId: intent.intentId,
      caseKey: work.identity.caseKey,
      actionId: intent.actionId,
      summary: `Mesaj doğrudan mevcut ${owner.label} oturumuna (resume) iletildi ve ajan çalışmaya başladı.`,
      updatedAt: now,
    };
  }
}

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function toWslMountPath(winOrPosixPath) {
  if (!winOrPosixPath) return "";
  const raw = String(winOrPosixPath).trim();
  if (raw.startsWith("/")) return raw;
  const resolved = path.resolve(raw);
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(resolved);
  if (!m) return resolved.replace(/\\/g, "/");
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, "/")}`;
}

function toNativeWinPath(raw) {
  if (!raw) return "";
  return process.platform === "win32"
    ? String(raw).replace(/^\/mnt\/([a-z])\//i, (_, d) => `${d.toUpperCase()}:/`)
    : String(raw);
}

async function locateWindowsCodexExe() {
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation",
      ],
      { windowsHide: true, timeout: 8_000 },
    );
    const root = String(stdout || "").trim();
    if (root && path.isAbsolute(root)) {
      const candidate = path.join(root, "app", "resources", "codex.exe");
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // Fall back to PATH lookup.
  }
  try {
    const { stdout } = await execFileAsync("where.exe", ["codex.exe"], {
      windowsHide: true,
      timeout: 5_000,
    });
    const hit = String(stdout || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .find((s) => s && path.isAbsolute(s) && existsSync(s));
    if (hit) return hit;
  } catch {
    // Not on Win32 PATH.
  }
  return null;
}

async function writeAtomicJson(targetPath, data) {
  const tmp = `${targetPath}.tmp-${randomUUID()}`;
  await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await fs.rename(tmp, targetPath);
}

function runProcessWithStdin(file, args, stdinText, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      cwd: opts.cwd || undefined,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...(opts.env || {}) },
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });

    child.stdin.write(`${stdinText}\n`, "utf8");
    child.stdin.end();
  });
}

function parseClaudeOutput(rawStdout) {
  const trimmed = String(rawStdout || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed.result === "string" && parsed.result.trim()) {
      return parsed.result.trim();
    }
  } catch {
    // Plain text output.
  }
  return trimmed;
}

async function readHeadSha(winCwd) {
  if (!winCwd || !existsSync(winCwd)) return null;
  try {
    const { stdout } = await execFileAsync("git", ["-C", winCwd, "rev-parse", "HEAD"], {
      windowsHide: true,
      timeout: 8_000,
    });
    return String(stdout || "").trim().toLowerCase() || null;
  } catch {
    return null;
  }
}

async function main() {
  const jobIdx = process.argv.indexOf("--job");
  const jobFile = jobIdx >= 0 ? process.argv[jobIdx + 1] : null;
  if (!jobFile) {
    throw new Error("Missing --job <file> argument.");
  }

  const job = JSON.parse((await fs.readFile(jobFile, "utf8")).replace(/^\uFEFF/, ""));
  const {
    statusFile,
    assistantKind,
    sessionId,
    runtime,
    cwd,
    promptText,
    turnId,
    turnNumber,
  } = job;

  if (!/^[A-Za-z0-9._:-]{6,128}$/.test(String(sessionId || ""))) {
    throw new Error(`Invalid sessionId format: "${String(sessionId)}"`);
  }

  const winCwd = cwd ? toNativeWinPath(cwd) : "";
  const effectiveWinCwd = winCwd && existsSync(winCwd) ? winCwd : process.cwd();
  const wslCwd = toWslMountPath(cwd || effectiveWinCwd);

  let exitCode = 1;
  let replyText = "";
  let errorDetail = "";

  try {
    if (assistantKind === "codex") {
      if (runtime === "win32") {
        const codexExe = await locateWindowsCodexExe();
        if (!codexExe) {
          throw new Error("Windows Codex yürütülebilir dosyası (codex.exe) bulunamadı.");
        }
        const outMsgFile = path.join(os.tmpdir(), `odak-codex-resume-${randomUUID()}.txt`);
        try {
          const res = await runProcessWithStdin(
            codexExe,
            ["exec", "resume", sessionId, "-", "--skip-git-repo-check", "-o", outMsgFile],
            promptText,
            { cwd: effectiveWinCwd },
          );
          exitCode = res.code;
          const fileReply = await fs.readFile(outMsgFile, "utf8").catch(() => "");
          replyText = fileReply.trim() || res.stdout.trim();
          errorDetail = (res.stderr || res.stdout || "").trim();
        } finally {
          await fs.rm(outMsgFile, { force: true }).catch(() => undefined);
        }
      } else {
        const wslTmpOut = `/tmp/odak-codex-resume-${randomUUID()}.txt`;
        const script = [
          'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
          'cd "$1" || exit 1',
          'codex exec resume "$2" - --full-auto --skip-git-repo-check -o "$3"',
          'rc=$?',
          'if [ -f "$3" ]; then cat "$3"; rm -f "$3"; fi',
          'exit $rc',
        ].join("\n");
        const res = await runProcessWithStdin(
          "wsl.exe",
          ["-e", "bash", "-lc", script, "--", wslCwd, sessionId, wslTmpOut],
          promptText,
        );
        exitCode = res.code;
        replyText = res.stdout.trim();
        errorDetail = (res.stderr || res.stdout || "").trim();
      }
    } else if (assistantKind === "claude") {
      if (runtime === "win32") {
        const res = await runProcessWithStdin(
          "claude",
          [
            "--resume",
            sessionId,
            "-p",
            "--permission-mode",
            "acceptEdits",
            "--output-format",
            "json",
          ],
          promptText,
          { cwd: effectiveWinCwd },
        );
        exitCode = res.code;
        replyText = parseClaudeOutput(res.stdout);
        errorDetail = (res.stderr || res.stdout || "").trim();
      } else {
        const script = [
          'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
          'cd "$1" || exit 1',
          'claude --resume "$2" -p --permission-mode acceptEdits --output-format json',
        ].join("\n");
        const res = await runProcessWithStdin(
          "wsl.exe",
          ["-e", "bash", "-lc", script, "--", wslCwd, sessionId],
          promptText,
        );
        exitCode = res.code;
        replyText = parseClaudeOutput(res.stdout);
        errorDetail = (res.stderr || res.stdout || "").trim();
      }
    } else if (assistantKind === "agy") {
      if (runtime === "win32") {
        const res = await runProcessWithStdin(
          "agy",
          ["--conversation", sessionId, "--mode", "accept-edits", "-p", promptText],
          "",
          { cwd: effectiveWinCwd },
        );
        exitCode = res.code;
        replyText = res.stdout.trim();
        errorDetail = (res.stderr || res.stdout || "").trim();
      } else {
        const script = [
          'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"',
          'cd "$1" || exit 1',
          'prompt_content="$(cat)"',
          'agy --conversation "$2" --mode accept-edits -p "$prompt_content"',
        ].join("\n");
        const res = await runProcessWithStdin(
          "wsl.exe",
          ["-e", "bash", "-lc", script, "--", wslCwd, sessionId],
          promptText,
        );
        exitCode = res.code;
        replyText = res.stdout.trim();
        errorDetail = (res.stderr || res.stdout || "").trim();
      }
    } else {
      throw new Error(`Unsupported resume assistantKind: "${String(assistantKind)}"`);
    }
  } catch (err) {
    exitCode = 1;
    errorDetail = err instanceof Error ? err.message : String(err);
  }

  let currentStatus = {};
  try {
    currentStatus = JSON.parse((await fs.readFile(statusFile, "utf8")).replace(/^\uFEFF/, ""));
  } catch {
    currentStatus = {};
  }

  const headSha = await readHeadSha(effectiveWinCwd);
  const now = new Date().toISOString();

  if (exitCode === 0) {
    const cleanReply =
      replyText ||
      "Oturumda istenen işlem tamamlandı (metin özeti döndürülmedi; çalışma dizinini kontrol edebilirsiniz).";
    await writeAtomicJson(statusFile, {
      ...currentStatus,
      phase: "settled",
      turnId,
      turnNumber,
      ...(headSha ? { headSha } : {}),
      summary: cleanReply,
      lastReplySummary: cleanReply,
      errorCode: null,
      errorMessage: null,
      updatedAt: now,
    });
  } else {
    await writeAtomicJson(statusFile, {
      ...currentStatus,
      phase: "failed",
      errorCode: `RESUME_EXIT_${exitCode}`,
      errorMessage: (errorDetail || "Harici oturuma devam edilirken hata oluştu.").slice(0, 600),
      updatedAt: now,
    });
  }
}

main().catch(async (err) => {
  const jobIdx = process.argv.indexOf("--job");
  const jobFile = jobIdx >= 0 ? process.argv[jobIdx + 1] : null;
  if (jobFile) {
    try {
      const job = JSON.parse((await fs.readFile(jobFile, "utf8")).replace(/^\uFEFF/, ""));
      if (job.statusFile) {
        const cur = JSON.parse(
          (await fs.readFile(job.statusFile, "utf8").catch(() => "{}")).replace(/^\uFEFF/, ""),
        );
        await writeAtomicJson(job.statusFile, {
          ...cur,
          phase: "failed",
          errorCode: "RESUME_WORKER_CRASH",
          errorMessage: (err instanceof Error ? err.message : String(err)).slice(0, 600),
          updatedAt: new Date().toISOString(),
        });
      }
    } catch {
      // Ignore secondary failure.
    }
  }
  process.exitCode = 1;
});

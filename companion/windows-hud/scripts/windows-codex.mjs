import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const options = { windowsHide: true, timeout: 6000 };

async function locate() {
  // Store updates replace the versioned WindowsApps directory between turns.
  try {
    const { stdout } = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation"], options);
    const root = stdout.trim();
    const exe = path.join(root, "app", "resources", "codex.exe");
    if (path.isAbsolute(root) && existsSync(exe)) return exe;
  } catch {}
  try {
    const { stdout } = await exec("where.exe", ["codex.exe"], options);
    return stdout.split(/\r?\n/).map(s => s.trim()).find(s => path.isAbsolute(s) && existsSync(s));
  } catch { return null; }
}

export async function windowsCodexTarget() {
  if (process.platform !== "win32") return null;
  const exe = await locate();
  if (!exe) return null;
  let ready = false;
  try {
    const { stdout, stderr } = await exec(exe, ["login", "status"], options);
    ready = /^Logged in using\b/im.test((stdout + "\n" + stderr).trim());
  } catch {}
  return {
    id: "win-codex", runtime: "win32", transport: "codex", ready, supportsWorktree: true,
    label: "Windows Codex · GPT-6.2 Sol · medium" + (ready ? "" : " · Giriş gerekli"),
    targetConfig: {
      transport: "codex", targetId: "win-codex", command: process.execPath,
      args: [script, "--app-server"], model: "gpt-6.2-sol", effort: "medium",
      approvalPolicy: "never", sandbox: "workspace-write", rpcTimeoutMs: 60000,
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === script && process.argv[2] === "--app-server") {
  const exe = await locate();
  if (!exe) throw new Error("Windows Codex bulunamadı.");
  const child = spawn(exe, ["app-server"], { stdio: "inherit", windowsHide: true });
  child.on("error", err => { console.error(err.message); process.exitCode = 1; });
  child.on("exit", code => { process.exitCode = code ?? 1; });
}

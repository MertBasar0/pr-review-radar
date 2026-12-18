// First launch of the portable Windows package. Never collect or persist credentials.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { resolve, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function run(file, args) {
  try {
    return execFileSync(file, args, { encoding: "utf8", timeout: 20000,
      windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

export async function configure(root, { ask, command = run, log = console.log }) {
  const config = join(root, "state", "config.json");
  if (existsSync(config)) {
    const prev = JSON.parse(readFileSync(config, "utf8").replace(/^\uFEFF/, ""));
    if (!prev?.viewerHandle?.trim()) throw new Error("Set viewerHandle in state/config.json. Existing settings were preserved.");
    return false;
  }
  const viewer = command("gh", ["api", "--hostname", "github.com", "user", "--jq", ".login"]);
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(viewer)) {
    throw new Error("Cannot read the GitHub account. Check your connection and run gh auth login --hostname github.com first.");
  }
  log("PR Review Radar  |  GitHub @" + viewer);
  const repo = (await ask("Repository (owner/name) [openclaw/openclaw]: ")).trim() || "openclaw/openclaw";
  if (!/^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(repo) || /\/\.{1,2}$/.test(repo)) {
    throw new Error("Use owner/name, for example openclaw/openclaw.");
  }
  const raw = (await ask("Local clone (optional, Enter to skip): ")).trim().replace(/^"(.*)"$/, "$1");
  const handoff = {};
  if (raw) {
    const dir = command("git", ["-C", resolve(raw), "rev-parse", "--show-toplevel"]);
    if (!dir) throw new Error("Cannot find a Git checkout there. Retry with the clone folder or press Enter to skip.");
    const remotes = command("git", ["-C", dir, "remote", "-v"]);
    const matched = remotes.split(/\r?\n/).some(line => {
      const slug = /\s(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)(\S+)\s+\(fetch\)/i.exec(line)?.[1];
      return slug?.replace(/\.git$/i, "").toLowerCase() === repo.toLowerCase();
    });
    if (!matched) throw new Error("No matching GitHub remote. Select a clone with the repository as origin or upstream, or skip the clone.");
    handoff.localRepoPath = dir;
  }
  const settings = {
    setup: { ready: true }, viewerHandle: viewer, repositories: [repo],
    focusTopic: "", watchedPaths: [], watchedLabels: [], watchedKeywords: [], ignoredChecks: [],
    watch: { enabled: true, repo, vetCandidates: true }, handoff,
  };
  mkdirSync(join(root, "state"), {recursive: true});
  writeFileSync(config, JSON.stringify(settings, null, 2) + "\n", {flag: "wx"});
  log("Saved state/config.json. Automation starts off.");
  return true;
}

async function main() {
  const root = fileURLToPath(new URL("../", import.meta.url));
  if (Number(process.versions.node.split(".")[0]) < 24) throw new Error("Install Node.js 24 or newer.");
  if (!existsSync(join(root, "bin", "pr-radar.exe")) ||
      !existsSync(join(root, "bin", "odak-sahnesi", "OdakSahnesiHost.exe"))) {
    throw new Error("Extract the full Windows release ZIP. Source checkouts require a build.");
  }
  const missing = [];
  if (!run("git", ["--version"])) missing.push("Git for Windows (Git.Git)");
  if (!run("gh", ["--version"])) missing.push("GitHub CLI (GitHub.cli)");
  const dotnet = join(process.env.ProgramFiles || "C:\\Program Files", "dotnet", "dotnet.exe");
  if (!/Microsoft\.WindowsDesktop\.App 10\.0\./.test(run(existsSync(dotnet) ? dotnet : "dotnet", ["--list-runtimes"]))) {
    missing.push(".NET 10 Desktop Runtime x64 (Microsoft.DotNet.DesktopRuntime.10)");
  }
  if (missing.length) throw new Error("Install these prerequisites and reopen the launcher:\n- " + missing.join("\n- "));
  const rl = createInterface({input: process.stdin, output: process.stdout});
  try { await configure(root, {ask: message => rl.question(message)}); }
  finally { rl.close(); }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}

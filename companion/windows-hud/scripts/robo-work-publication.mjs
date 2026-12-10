import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { atomicRecord, readRecord } from "./state-files.mjs";
import { githubRemote } from "./publication.mjs";

const execute = promisify(execFile);
const sha40 = /^[a-f0-9]{40}$/i;
const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const same = (a, b) =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
function check(ok, code, message) {
  if (!ok) throw Object.assign(new Error(message), { code });
}

const local = {
  async git(args, env = {}) {
    const processEnv = { ...process.env };
    // This can be launched by an editor opened from a Git hook or worktree.
    // Repository and index selection must only come from the verified HUD paths.
    for (const key of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_NAMESPACE",
    ])
      delete processEnv[key];
    const result = await execute(
      "git",
      [
        "-c",
        "core.longpaths=true",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "core.autocrlf=false",
        "-c",
        "submodule.recurse=false",
        "-c",
        "protocol.allow=never",
        "-c",
        "protocol.https.allow=always",
        ...args,
      ],
      {
        env: { ...processEnv, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", ...env },
        windowsHide: true,
        timeout: 120_000,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    return result.stdout;
  },
  async gh(args) {
    const { stdout } = await execute("gh", ["api", "--hostname", "github.com", ...args], {
      windowsHide: true,
      timeout: 40_000,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    });
    return JSON.parse(stdout);
  },
};

export { local as roboPublicationIO };

function locations(root, w) {
  check(
    /^[\w.-]+\/[\w.-]+$/.test(w.repo) &&
      !w.repo.split("/").some((p) => p === "." || p === "..") &&
      Number.isSafeInteger(w.issueNumber) &&
      w.issueNumber > 0 &&
      w.handoffId &&
      w.turnId,
    "INVALID_WORK",
    "Robo çalışmasının depo, issue veya tur kimliği eksik.",
  );
  const dir = path.join(
    root,
    "state",
    "robo-work-artifacts",
    digest([w.repo.toLowerCase(), w.issueNumber, w.artifactOwnerHandoffId || w.handoffId]),
  );
  return {
    dir,
    gitDir: path.join(dir, "candidate.git"),
    journal: path.join(dir, "publication.json"),
    candidateRef: "refs/radar/candidates/" + digest(w.turnId),
  };
}

function block(raw, tag) {
  const matches = [
    ...String(raw ?? "").matchAll(
      new RegExp("^`{3}" + tag + "[ \\t]*\\r?\\n([\\s\\S]*?)^`{3}[ \\t]*\\r?$", "gm"),
    ),
  ];
  check(
    matches.length === 1,
    "MISSING_ARTIFACT",
    "Robo cevabında tek bir " + tag + " bloğu gerekli.",
  );
  return matches[0][1];
}

export function candidateGitDir(root, work) {
  return path.resolve(locations(root, work).gitDir);
}

async function hasBaseTree(git, baseSha) {
  // A promisor clone can already have the commit and trees but lack some base blobs.
  try {
    const objects = await git(
      ["rev-list", "--objects", "--no-object-names", "--missing=print", baseSha + "^{tree}"],
      { GIT_NO_LAZY_FETCH: "1" },
    );
    return !/^\?/m.test(objects);
  } catch {
    return false;
  }
}

async function addCompleteCache(root, gitDir, baseSha, io) {
  const cfg = await readRecord(path.join(root, "state", "config.json"));
  const repoPath = cfg?.handoff?.localRepoPath || cfg?.watch?.localRepoPath;
  if (!repoPath) return;
  const cachedGit = (args, env) => io.git(["-C", repoPath, ...args], env);
  const meta = await cachedGit(["rev-parse", "--is-shallow-repository", "--path-format=absolute", "--git-path", "objects"]).catch(() => "");
  const [shallow, dir, extra] = meta.trimEnd().split(/\r?\n/);
  if (shallow !== "false" || !dir || extra !== undefined) return;
  const objects = await fs.realpath(dir).catch(() => null);
  if (!objects || /[\r\n]/.test(objects)) return;
  const packs = await fs.readdir(path.join(objects, "pack")).catch(() => []);
  if (packs.some(name => name.endsWith(".promisor")) || !(await hasBaseTree(cachedGit, baseSha))) return;
  // A legacy store may use another alternate for already approved candidate refs.
  try {
    await fs.writeFile(path.join(gitDir, "objects", "info", "alternates"), objects.replaceAll("\\", "/") + "\n", { flag: "wx" });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
}

export function parseRoboArtifact(rawReply) {
  const patch = block(rawReply, "diff");
  const expectedTree = block(rawReply, "robo-tree").trim().toLowerCase();
  check(
    sha40.test(expectedTree) && /^diff --git /m.test(patch),
    "INVALID_ARTIFACT",
    "Aday Git ağacı veya Git yaması eksik.",
  );
  return { patch, expectedTree };
}

/** Apply remote data to a private Git index. No checkout, test command or proposed program runs here. */
export async function prepareCandidate({ root, work, rawReply, io = local }) {
  const { dir, gitDir, candidateRef } = locations(root, work);
  const baseSha = work.baseSha;
  check(sha40.test(baseSha), "INVALID_BASE", "Çalışmanın taban commit kimliği eksik.");
  // A transport CRLF is indistinguishable from literal CRLF file data. Test
  // the unchanged patch first; the reported tree authenticates either form.
  const { patch, expectedTree } = parseRoboArtifact(rawReply);
  await fs.mkdir(dir, { recursive: true });
  await io.git(["init", "--quiet", "--bare", "--template=", gitDir]);
  const git = (args, env) => io.git(["-C", gitDir, ...args], env);
  if (!(await hasBaseTree(git, baseSha))) {
    await addCompleteCache(root, gitDir, baseSha, io);
    if (!(await hasBaseTree(git, baseSha))) {
      // Fetch a complete snapshot without advertising objects from an old partial alternate.
      const sourceRepo = work.originKind === "pull_request" ? work.prBinding?.fork : work.repo;
      check(typeof sourceRepo === "string" && /^[a-z0-9][a-z0-9-]*\/[a-z0-9_.-]+$/i.test(sourceRepo) &&
        ![".", ".."].includes(sourceRepo.split("/")[1]), "INVALID_BASE", "Taban commit için kaynak depo doğrulanamadı.");
      await git([
        "fetch",
        "--refetch",
        "--depth=1",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "https://github.com/" + sourceRepo + ".git",
        baseSha,
      ]);
      check(await hasBaseTree(git, baseSha), "MISSING_GIT_OBJECTS", "Sabit tabanın Git ağacı eksik kaldı.");
    }
  }
  const scratch = await fs.mkdtemp(path.join(dir, "stage-"));
  const env = { GIT_INDEX_FILE: path.join(scratch, "index") };
  const input = path.join(scratch, "candidate.patch");
  try {
    async function apply(bytes) {
      await git(["read-tree", baseSha], env);
      await fs.writeFile(input, bytes);
      await git(["apply", "--cached", "--binary", "--whitespace=nowarn", "--", input], env);
      const tree = (await git(["write-tree"], env)).trim();
      check(
        tree === expectedTree,
        "TREE_MISMATCH",
        "Yamanın yerel Git ağacı Robo’nun bildirdiği ağaçla eşleşmedi.",
      );
      return tree;
    }
    let treeSha;
    try {
      treeSha = await apply(patch);
    } catch (error) {
      if (!patch.includes("\r\n")) throw error;
      treeSha = await apply(patch.replaceAll("\r\n", "\n"));
    }
    const gitDiff = ["diff", "--no-ext-diff", "--no-textconv"];
    const files = (await git([...gitDiff, "--name-only", "-z", baseSha, treeSha, "--"]))
      .split("\0")
      .filter(Boolean);
    check(files.length, "EMPTY_CANDIDATE", "Adayın tabana göre dosya değişikliği yok.");
    let sha;
    try {
      sha = (await git(["rev-parse", "--verify", candidateRef])).trim();
    } catch {
      /* first extraction */
    }
    if (sha) {
      check(
        (await git(["rev-parse", sha + "^{tree}"])).trim() === treeSha &&
          (await git(["rev-parse", sha + "^"])).trim() === baseSha,
        "CANDIDATE_CHANGED",
        "Bu Robo turu daha önce farklı bir adayla kaydedildi.",
      );
    } else {
      sha = (
        await git([
          "-c",
          "user.name=PR Review Radar",
          "-c",
          "user.email=pr-review-radar@users.noreply.github.com",
          "commit-tree",
          treeSha,
          "-p",
          baseSha,
          "-m",
          `Apply Robo candidate for ${work.repo}#${work.issueNumber}`,
        ])
      ).trim();
      await git(["update-ref", candidateRef, sha, "0".repeat(40)]);
    }
    const stat = (await git([...gitDiff, "--stat", baseSha, sha, "--"])).trimEnd();
    const diff = await git([...gitDiff, "--binary", "--full-index", baseSha, sha, "--"]);
    return { sha, treeSha, baseSha, files, stat, diff };
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

function reportedEvidence(work) {
  const lines = [];
  if (work.summary) lines.push(String(work.summary));
  const checks = Array.isArray(work.checks) ? work.checks : [];
  for (const check of checks) {
    const status = Number.isInteger(check.exitCode)
      ? "exit " + check.exitCode
      : "exit code not supplied";
    lines.push(
      `${check.command} — ${status}${check.environment ? " (" + check.environment + ")" : ""}`,
    );
  }
  if (!checks.length) lines.push("No test results supplied.");
  // All reported text is visible literally in the approval preview and the PR.
  // It cannot inject HTML, notifications, or another Markdown section.
  const raw = lines.join("\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, " ");
  let longestRun = 2;
  for (const match of raw.matchAll(/`+/g)) longestRun = Math.max(longestRun, match[0].length);
  const fence = "`".repeat(longestRun + 1);
  return `## Robo-reported work and test results\n\n${fence}text\n${raw}\n${fence}`;
}

async function verifiedFork(io, requested, viewer, repo) {
  if (!same(requested.split("/")[0], viewer)) return null;
  const meta = await io.gh(["repos/" + requested]);
  if (
    !same(meta.full_name, requested) ||
    !same(meta.owner?.login, viewer) ||
    meta.permissions?.push !== true
  )
    return null;
  if (same(meta.full_name, repo)) return meta.full_name;
  if (!meta.fork) return null;
  if (same(meta.parent?.full_name, repo) || same(meta.source?.full_name, repo))
    return meta.full_name;
  if (meta.source?.full_name) {
    const upstream = await io.gh(["repos/" + repo]);
    if (same(upstream.full_name, repo) && same(upstream.source?.full_name, meta.source.full_name))
      return meta.full_name;
  }
  return null;
}

async function selectFork(io, cfg, viewer, repo) {
  const standard = viewer + "/" + repo.split("/")[1];
  const clone = cfg?.handoff?.localRepoPath || cfg?.watch?.localRepoPath;
  if (clone) {
    // An origin is a hint: it can be a renamed fork, another tracked repo, or unavailable.
    const configured = await io
      .git(["-C", clone, "remote", "get-url", "--push", "--all", "origin"])
      .then((value) => githubRemote(value.trim()))
      .catch(() => null);
    if (configured && !same(configured, standard)) {
      const verified = await verifiedFork(io, configured, viewer, repo).catch(() => null);
      if (verified) return verified;
    }
  }
  const fork = await verifiedFork(io, standard, viewer, repo);
  check(
    fork,
    "WRONG_FORK",
    "Operatörün yazabileceği fork ile issue deposunun ilişkisi doğrulanamadı.",
  );
  return fork;
}

async function context({ root, work, action, io = local }) {
  const { gitDir, journal, candidateRef } = locations(root, work);
  check(action === "push" || action === "pr", "INVALID_ACTION", "Yayın işlemi tanınmadı.");
  const c = work.candidate;
  check(
    c && sha40.test(c.sha) && c.baseSha === work.baseSha && sha40.test(c.treeSha),
    "NO_CANDIDATE",
    "Bu turda doğrulanmış bir yerel aday yok.",
  );
  const git = (args) => io.git(["-C", gitDir, ...args]);
  const identity = (await git(["rev-parse", "--verify", candidateRef])).trim();
  check(
    identity === c.sha &&
      (await git(["rev-parse", identity + "^{tree}"])).trim() === c.treeSha &&
      (await git(["rev-parse", identity + "^"])).trim() === work.baseSha,
    "STALE_APPROVAL",
    "Onaylanan aday, taban veya ağaç değişti.",
  );
  const cfg = await readRecord(path.join(root, "state", "config.json"));
  const viewer = String(cfg?.viewerHandle || "").replace(/^@/, "");
  const auth = await io.gh(["user"]);
  check(
    same(auth.login, viewer),
    "WRONG_PUBLISHER",
    "Etkin GitHub kullanıcısı Radar operatörüyle eşleşmedi.",
  );
  const repo = work.repo;
  const fork = await selectFork(io, cfg, viewer, repo);
  const base =
    work.baseBranch || cfg?.handoff?.baseBranch || (await io.gh(["repos/" + repo])).default_branch;
  check(base && !base.startsWith("-"), "INVALID_BASE", "PR taban dalı doğrulanamadı.");
  await git(["check-ref-format", "refs/heads/" + base]);
  const branch = `robo/issue-${work.issueNumber}-${digest(work.handoffId).slice(0, 10)}`;
  check(branch !== base, "INVALID_BASE", "Aday dalı taban dalıyla aynı.");
  const marker =
    "<!-- pr-review-radar-robo:" + digest([repo, work.handoffId, work.turnId, c.sha]) + " -->";
  const title = (
    String(work.title || `Fix #${work.issueNumber}`)
      .replace(/[\x00-\x1f\x7f]/g, " ")
      .trim() || `Fix #${work.issueNumber}`
  ).slice(0, 160);
  const body = `Closes #${work.issueNumber}\n\n${reportedEvidence(work)}\n\n## Evidence\n\nBase: \`${work.baseSha}\`\nCandidate: \`${c.sha}\`\nVerified Git tree: \`${c.treeSha}\`\n\n${marker}`;
  const sha = c.sha;
  const approvalHash = digest([
    action,
    repo,
    work.issueNumber,
    work.handoffId,
    work.turnId,
    sha,
    c.treeSha,
    base,
    branch,
    fork,
    ...(action === "pr" ? [title, body] : []),
  ]);
  const view = {
    ok: true,
    action,
    approvalHash,
    sha,
    treeSha: c.treeSha,
    fork,
    branch,
    base,
    repo,
    title,
    body,
    stat: c.stat,
  };
  const url = "https://github.com/" + fork + ".git";
  const ref = "refs/heads/" + branch;
  // This remote lives in the private candidate store, never in the user's clone.
  const remoteName = "radar-publication";
  await git(["config", "--local", "--replace-all", "remote." + remoteName + ".url", url]);
  const fetchUrl = (await git(["remote", "get-url", "--all", remoteName])).trim();
  const pushUrl = (await git(["remote", "get-url", "--push", "--all", remoteName])).trim();
  check(
    same(githubRemote(fetchUrl), fork) && same(githubRemote(pushUrl), fork),
    "WRONG_FORK",
    "Git yönlendirmesindeki depo onaylanan fork ile eşleşmedi.",
  );
  const getRemote = async () => {
    const out = (await git(["ls-remote", "--refs", remoteName, ref])).trim();
    if (!out) return null;
    const [head, remoteRef, ...other] = out.split(/\s+/);
    check(
      sha40.test(head) && remoteRef === ref && !other.length,
      "UNVERIFIED_HEAD",
      "Uzak dal doğrulanamadı.",
    );
    return head;
  };
  const receipt = await readRecord(journal);
  if (receipt)
    check(
      receipt.sha === sha &&
        receipt.fork === fork &&
        receipt.branch === branch &&
        receipt.repo === repo &&
        receipt.base === base &&
        receipt.turnId === work.turnId,
      "STALE_APPROVAL",
      "Kaydedilmiş yayın niyeti farklı bir aday veya hedefe ait.",
    );
  const remote = await getRemote();
  if (remote)
    check(
      receipt && remote === sha,
      "BRANCH_CONFLICT",
      "Bu uzak dal seçilen yayın adayına ait değil.",
    );
  if (receipt?.pushed || action === "pr")
    check(
      receipt?.pushed && remote === sha,
      "PUSH_REQUIRED",
      "Önce bu adayı onaylayıp fork dalına gönderin.",
    );
  return { view, marker, remoteName, ref, git, getRemote, receipt, journal };
}

export async function previewWorkPublication(options) {
  return (await context(options)).view;
}

async function matchingPr(io, view, marker) {
  const { fork, branch, repo, base, sha } = view;
  const rows = await io.gh([
    "-X",
    "GET",
    `repos/${repo}/pulls`,
    "-f",
    "state=all",
    "-f",
    "head=" + fork.split("/")[0] + ":" + branch,
    "-f",
    "base=" + base,
    "-f",
    "per_page=100",
  ]);
  check(
    Array.isArray(rows) && rows.length <= 1,
    "PR_CONFLICT",
    "Dal için birden fazla PR kaydı bulundu.",
  );
  const pr = rows[0];
  if (!pr) return null;
  check(
    pr.body?.includes(marker) &&
      pr.head?.sha === sha &&
      same(pr.head.repo?.full_name, fork) &&
      pr.head.ref === branch &&
      same(pr.base?.repo?.full_name, repo) &&
      pr.base?.ref === base &&
      Number.isSafeInteger(pr.number) &&
      pr.number > 0 &&
      same(pr.html_url, `https://github.com/${repo}/pull/${pr.number}`),
    "PR_CONFLICT",
    "Bu daldaki PR onaylanan aday veya yayın kaydıyla eşleşmedi.",
  );
  return { prNumber: pr.number, prUrl: pr.html_url };
}

export async function publishWork(options) {
  const { work, approvalHash, io = local } = options;
  const { view, marker, remoteName, ref, git, getRemote, receipt, journal } =
    await context(options);
  check(
    approvalHash && view.approvalHash === approvalHash,
    "STALE_APPROVAL",
    "Onay belirli bir işlem, tur, aday ve hedef için gerekli.",
  );
  const { action, sha, repo, fork, branch, base } = view;
  const saved = receipt || { repo, fork, branch, base, sha, turnId: work.turnId };
  const result = { ok: true, action, sha, fork, branch, pushed: true };
  if (action === "push") {
    if (!receipt) await atomicRecord(journal, saved);
    if (!(await getRemote())) {
      check(!saved.pushed, "BRANCH_CONFLICT", "Daha önce gönderilen dal silinmiş.");
      // A fork can have the upstream parent even when no advertised branch points
      // to it. Negotiate common commits before packing from a partial local cache.
      const push = () => git([
        "-c", "protocol.version=2",
        "-c", "push.negotiate=true",
        "-c", "fetch.negotiationAlgorithm=consecutive",
        "push",
        "--no-verify",
        "--recurse-submodules=no",
        "--force-with-lease=" + ref + ":",
        remoteName,
        sha + ":" + ref,
      ]);
      try {
        await push();
      } catch (err) {
        const detail = String(err.stderr || "");
        const missing = /^fatal: unable to read ([0-9a-f]{40})\b/im.exec(detail);
        if (missing) {
          throw Object.assign(new Error(
            `Git yerel depodaki ${missing[1]} nesnesini okuyamadı. Eksik nesneyi upstream’den tamamlayıp aynı karttan gönderimi tekrar deneyin. Push onayınız kayıtlı.`,
            { cause: err },
          ), { code: "MISSING_GIT_OBJECTS", objectId: missing[1] });
        }
        if (!/\[remote rejected\].*\(shallow update not allowed\)/i.test(detail) ||
            (await git(["rev-parse", "--is-shallow-repository"])).trim() !== "true") throw err;
        // Only a fork missing the snapshot's history needs this larger transfer.
        // The empty lease still protects the approved branch across both attempts.
        await git(["fetch", "--refetch", "--unshallow", "--quiet", "--no-tags", "--no-recurse-submodules",
          "https://github.com/" + repo + ".git", work.baseSha]);
        const remote = await getRemote();
        check(!remote || remote === sha, "BRANCH_CONFLICT", "Onaylanan fork dalı değişti.");
        if (!remote) await push();
      }
    }
    check(
      (await getRemote()) === sha,
      "UNVERIFIED_HEAD",
      "Gönderilen commit uzakta doğrulanamadı.",
    );
    await atomicRecord(journal, { ...saved, pushed: true });
    return result;
  }
  let pr = await matchingPr(io, view, marker);
  if (pr)
    check(
      saved.prIntent === approvalHash,
      "PR_CONFLICT",
      "Var olan PR için bu onaya bağlı bir yayın isteği bulunamadı.",
    );
  if (!pr) {
    check(!saved.prNumber, "PR_CONFLICT", "Yayın kaydındaki PR doğrulanamadı.");
    await atomicRecord(journal, { ...saved, prIntent: approvalHash });
    check((await getRemote()) === sha, "BRANCH_CONFLICT", "Onaylanan dal başı değişti.");
    await io.gh([
      "-X",
      "POST",
      `repos/${repo}/pulls`,
      "-f",
      "head=" + fork.split("/")[0] + ":" + branch,
      "-f",
      "base=" + base,
      "-f",
      "title=" + view.title,
      "-f",
      "body=" + view.body,
      "-F",
      "draft=true",
    ]);
    pr = await matchingPr(io, view, marker);
    check(pr, "PR_PENDING", "PR gönderimi henüz doğrulanamadı. Aynı onayı tekrar kontrol edin.");
  }
  await atomicRecord(journal, { ...saved, prIntent: approvalHash, ...pr });
  return { ...result, ...pr };
}

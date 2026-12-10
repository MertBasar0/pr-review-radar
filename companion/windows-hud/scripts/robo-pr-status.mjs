import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const sha = /^[a-f0-9]{40}$/;
const repoName = /^[a-z0-9-]+\/[a-z0-9_.-]+$/i;
const positive = n => Number.isSafeInteger(n) && n > 0;
const conflict = () => Object.assign(new Error("GitHub PR kaydı bu işin deposu, hedef dalı veya doğrulanmış kaynağıyla eşleşmedi."), { code: "PR_STATUS_CONFLICT" });
function changedBinding(field, before, after) {
  const display = value => String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu," ").slice(0,100);
  return Object.assign(conflict(), {bindingChange:field + " değişti (" + display(before) + " → " + display(after) + ")."});
}

export async function githubGet(endpoint) {
  try {
    const { stdout } = await exec("gh", ["api", "--hostname", "github.com", "--method", "GET", endpoint], {
      windowsHide: true, timeout: 25_000, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: "1" },
    });
    return JSON.parse(stdout);
  } catch {
    throw Object.assign(new Error("PR durumu GitHub’dan okunamadı. Bağlantıyı ve gh erişimini kontrol edip yeniden deneyin."), { code: "PR_STATUS_UNAVAILABLE" });
  }
}

// The raw records include both blob IDs, both modes, change type and exact path
// bytes. A changed base can bring unrelated files without altering these records.
async function readRawPatch(repo, from, to) {
  try {
    const { stdout } = await exec("git", ["--no-replace-objects", "-C", repo, "-c", "core.hooksPath=/dev/null",
      "-c", "protocol.allow=never", "diff-tree", "--no-commit-id", "-r", "-z", "--raw", "--no-abbrev",
      "--no-renames", "--no-relative", "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", from, to, "--"],
      { encoding: "buffer", windowsHide: true, timeout: 25_000, maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" } });
    return stdout;
  } catch {
    throw Object.assign(new Error("Yamayı karşılaştırmak için gereken Git nesneleri belirtilen yerel depodan okunamadı."), { code: "PATCH_OBJECTS_UNAVAILABLE" });
  }
}

async function readPullRequest(work, number, source, get, checkedAt, requireIssue = false, response) {
  const base = work.baseBranch, url = "https://github.com/" + work.repo + "/pull/" + number;
  if (!repoName.test(work.repo) || !base) throw conflict();
  if (!positive(number)) throw conflict();
  const row = response ?? await get("repos/" + work.repo + "/pulls/" + number);
  if (row?.number !== number || !same(row.html_url, url) || !repoName.test(row.base?.repo?.full_name ?? "") || !row.base.ref ||
      !repoName.test(row.head?.repo?.full_name ?? "") ||
      typeof row.head.ref !== "string" || !row.head.ref || !sha.test(row.head.sha) ||
      typeof row.user?.login !== "string" || !row.user.login || !["open", "closed"].includes(row.state) ||
      typeof row.draft !== "boolean" || typeof row.merged !== "boolean" || (row.merged && row.state !== "closed")) throw conflict();
  if (!same(work.repo, row.base.repo.full_name)) throw changedBinding("Hedef depo",work.repo,row.base.repo.full_name);
  if (base !== row.base.ref) throw changedBinding("Hedef dal",base,row.base.ref);
  if (source) {
    if (!same(source.fork,row.head.repo.full_name)) throw changedBinding("Kaynak depo",source.fork,row.head.repo.full_name);
    if (source.branch !== row.head.ref) throw changedBinding("Kaynak dal",source.branch,row.head.ref);
    if (source.author && !same(source.author,row.user.login)) throw changedBinding("PR yazarı",source.author,row.user.login);
    if (source.authorId != null && source.authorId !== row.user.id) {
      if (!positive(row.user.id)) throw conflict();
      throw changedBinding("PR yazarının hesap kimliği",source.authorId,row.user.id);
    }
  }
  if (requireIssue && !mentionsIssue(work, row)) throw conflict();
  return { number, url, state: row.merged ? "merged" : row.state, draft: row.draft,
    mergeable: typeof row.mergeable === "boolean" ? row.mergeable : null,
    headSha: row.head.sha, approvedHead: row.head.sha === work.publication?.sha, author: row.user.login,
    ...(sha.test(row.base.sha) && { baseSha: row.base.sha }),
    ...(positive(row.user.id) && { authorId: row.user.id }),
    ...(Number.isSafeInteger(row.changed_files) && row.changed_files >= 0 && { changedFiles: row.changed_files }),
    base, fork: row.head.repo.full_name, branch: row.head.ref, checkedAt };
}

// Poll the exact PR already verified by readWorkPrStatus, without reading its diff or
// resolving a replacement PR. Each response must still match the bound base, fork,
// branch, author and PR number.
export function rereadBoundPullRequest(work, prior, get = githubGet) {
  return readPullRequest(work, prior.number, prior, get, new Date().toISOString());
}

export async function readOwnedPr(repo, number, viewer, get = githubGet) {
  if (!repoName.test(repo) || !positive(number) || !viewer) throw conflict();
  const [auth, row] = await Promise.all([get("user"), get("repos/" + repo + "/pulls/" + number)]);
  if (!positive(auth?.id) || !same(auth.login, String(viewer).replace(/^@/, "")) ||
      !same(row?.user?.login, auth.login) || row.user.id !== auth.id) {
    throw Object.assign(new Error("PR yazarı, Radar kullanıcısı ve etkin GitHub hesabı eşleşmelidir."), {code:"PR_NOT_OWNED"});
  }
  const base = row.base?.ref;
  const status = await readPullRequest({repo,baseBranch:base}, number, null, get, new Date().toISOString(), false, row);
  if (status.state !== "open") throw Object.assign(new Error("Takip için açık bir PR seçin."), {code:"PR_CLOSED"});
  const {author, authorId, branch, fork, url} = status;
  return {prStatus:status, title:String(row.title || "PR #" + number).slice(0,300),
    prBinding:{number, repo, url, base, branch, fork, author, authorId}};
}

async function readCommitTree(fork, commitSha, get) {
  const commit = await get("repos/" + fork + "/git/commits/" + commitSha);
  if (commit?.sha !== commitSha || !sha.test(commit.tree?.sha)) throw conflict();
  return commit.tree.sha;
}

function mentionsIssue(work, row) {
  const repo = work.repo.replaceAll(".", "\\.");
  const issue = work.issueNumber;
  if (!positive(issue)) return false;
  const reference = new RegExp("(?:^|[^\\w./#-])(?:#|" + repo + "#|https://github\\.com/" + repo + "/issues/)" + issue + "(?![\\w/])", "i");
  return reference.test([row.title, row.body].join("\n"));
}

function sameFiles(actual, expected) {
  if (!Array.isArray(actual) || !Array.isArray(expected) || actual.length !== expected.length) return false;
  const files = new Set(actual);
  return files.size === actual.length && expected.every(file => files.has(file)) && new Set(expected).size === expected.length;
}

async function matchesReviewedPatch(work, pr, expectedPaths, get) {
  if (pr.changedFiles !== expectedPaths.length || !sha.test(pr.baseSha)) return false;
  const api = "repos/" + work.repo;
  const compare = await get(api + "/compare/" + pr.baseSha + "..." + pr.headSha + "?per_page=1");
  if (compare?.base_commit?.sha !== pr.baseSha || !sha.test(compare.merge_base_commit?.sha)) throw conflict();
  if (compare.merge_base_commit.sha !== work.baseSha) return false;
  const files = [];
  for (let page = 1; files.length < pr.changedFiles; page++) {
    const rows = await get(api + "/pulls/" + pr.number + "/files?per_page=100&page=" + page);
    if (!Array.isArray(rows) || rows.length !== Math.min(100, pr.changedFiles - files.length)) throw conflict();
    files.push(...rows.map(row => row?.filename));
  }
  return sameFiles(files, expectedPaths);
}

async function observeRoboPr(work, proof, get, firstLink) {
  if (proof.handoffId !== work.handoffId || proof.turnId !== work.turnId || proof.baseSha !== work.baseSha ||
      proof.repo !== work.repo || proof.issueNumber !== work.issueNumber || !sha.test(proof.baseSha) || !sha.test(proof.tree) ||
      !Array.isArray(proof.files) || !proof.files.length || !proof.files.every(file => typeof file === "string" && file.length > 0)) throw conflict();
  const checkedAt = new Date().toISOString();
  const read = source => readPullRequest(work, proof.number, source, get, checkedAt, firstLink);
  const pr = await read(firstLink ? null : work.prStatus);
  if (!same(pr.author, "roboclaw-bot") || pr.authorId !== 309084314 || (firstLink && pr.state !== "open")) throw conflict();
  const headTreeSha = await readCommitTree(pr.fork, pr.headSha, get);
  const approvedTree = headTreeSha === proof.tree;
  const approvedPatch = approvedTree && await matchesReviewedPatch(work, pr, proof.files, get);
  if (firstLink && !approvedPatch) throw conflict();

  // GitHub's file list spans requests. Detect movement of either ref before linking.
  const latest = await read(pr);
  if (latest.state !== pr.state || latest.headSha !== pr.headSha || latest.baseSha !== pr.baseSha ||
      latest.changedFiles !== pr.changedFiles || latest.draft !== pr.draft) throw conflict();
  const roboProof = firstLink ? { ...proof, verifiedHeadSha: pr.headSha, verifiedAt: checkedAt } : proof;
  return { checkedAt, status: { ...latest, approvedHead: latest.headSha === roboProof.verifiedHeadSha,
    headTreeSha, approvedTree, approvedPatch, roboProof } };
}

export async function verifyRoboPublishedPr(work, { prNumber, expectedTree, expectedPaths }, get = githubGet) {
  const number = Number(prNumber);
  if (!work.handoffId || !work.turnId || !positive(number) || !sha.test(expectedTree) ||
      (work.prStatus && work.prStatus.number !== number) || (work.publication?.prNumber && work.publication.prNumber !== number) ||
      (work.candidate && (work.candidate.treeSha !== expectedTree || !sameFiles(work.candidate.files, expectedPaths)))) throw conflict();
  const proof = { repo: work.repo, issueNumber: work.issueNumber, handoffId: work.handoffId, turnId: work.turnId,
    number, baseSha: work.baseSha, tree: expectedTree, files: expectedPaths };
  return observeRoboPr(work, proof, get, true);
}

// The receipt stays immutable. Observations can follow a newer PR without
// changing which commit, fork and branch the operator originally approved.
export async function readWorkPrStatus(work, opts, get = githubGet) {
  if (work.originKind === "pull_request") {
    const b = work.prBinding;
    if (!b || !positive(b.authorId) || !b.author || !same(b.repo, work.repo) || b.base !== work.baseBranch ||
        b.number !== work.issueNumber || !same(b.url, "https://github.com/" + work.repo + "/pull/" + b.number) ||
        ["prNumber","author","authorId","expectedTree","verifyPatchHead","patchRepo"].some(k => opts[k] != null)) throw conflict();
    const checkedAt = new Date().toISOString();
    return {status:await readPullRequest(work, b.number, b, get, checkedAt), checkedAt};
  }
  if (work.prStatus?.roboProof) {
    if (["prNumber", "author", "authorId", "expectedTree", "verifyPatchHead", "patchRepo"].some(k => opts[k] != null)) throw conflict();
    return observeRoboPr(work, work.prStatus.roboProof, get, false);
  }
  const p = work.publication;
  const base = work.baseBranch;
  if (!p?.pushed || !sha.test(p.sha) || work.candidate?.sha !== p.sha || !repoName.test(p.fork) || !p.branch || !base) {
    throw Object.assign(new Error("PR durumunu sorgulamak için doğrulanmış bir dal gönderimi gerekli."), { code: "PUSH_REQUIRED" });
  }
  const endpoint = "repos/" + work.repo + "/pulls";
  const url = n => "https://github.com/" + work.repo + "/pull/" + n;
  const checkedAt = new Date().toISOString();
  const receiptNumber = p.prNumber;
  if ((receiptNumber != null || p.prUrl != null) && (!positive(receiptNumber) || !same(p.prUrl, url(receiptNumber)))) throw conflict();

  const read = (n, source) => readPullRequest(work, n, source, get, checkedAt);
  const readTree = (fork, id) => readCommitTree(fork, id, get);

  async function observeTree(status) {
    const headTreeSha = await readTree(status.fork, status.headSha);
    return { ...status, headTreeSha, approvedTree: headTreeSha === work.candidate.treeSha };
  }

  const prior = work.prStatus;
  const currentNumber = prior?.number ?? receiptNumber;
  const current = currentNumber == null ? null : await read(currentNumber, prior ?? p);
  async function comparisonBase(status) {
    if (!sha.test(status.baseSha)) throw conflict();
    const comparison = await get("repos/" + work.repo + "/compare/" + status.baseSha + "..." + status.headSha + "?per_page=1");
    if (comparison?.base_commit?.sha !== status.baseSha || !sha.test(comparison.merge_base_commit?.sha)) throw conflict();
    return comparison.merge_base_commit.sha;
  }
  if (opts.verifyPatchHead != null || opts.patchRepo != null) {
    if (!current || current.number !== prior?.number || current.number !== Number(opts.prNumber) || current.state !== "open" ||
        !same(current.author, opts.author) || !positive(current.authorId) || current.authorId !== Number(opts.authorId) ||
        current.headSha !== opts.verifyPatchHead || !path.isAbsolute(opts.patchRepo || "") || opts.expectedTree != null ||
        !sha.test(work.baseSha) || !Array.isArray(work.candidate.files) || !work.candidate.files.length ||
        current.changedFiles !== work.candidate.files.length) throw conflict();
    const mergeBaseSha = await comparisonBase(current);
    const [source, actual] = await Promise.all([
      readRawPatch(opts.patchRepo, work.baseSha, p.sha), readRawPatch(opts.patchRepo, mergeBaseSha, current.headSha)
    ]);
    // With rename detection disabled every entry has one raw header and one path.
    const entries = source.toString("utf8").split("\0");
    const files = entries.filter((_, index) => index % 2 === 1);
    if (!source.equals(actual) || entries.at(-1) !== "" || files.length !== work.candidate.files.length ||
        !work.candidate.files.every(file => files.includes(file))) throw conflict();
    const observed = await observeTree(current);
    const latest = await read(current.number, current);
    if (latest.headSha !== current.headSha || latest.baseSha !== current.baseSha || latest.changedFiles !== files.length ||
        latest.state !== "open") throw conflict();
    const patchProof = { sourceSha: p.sha, sourceBaseSha: work.baseSha, headSha: current.headSha, baseTipSha: current.baseSha,
      mergeBaseSha, files, rawDiffSha256: createHash("sha256").update(source).digest("hex"), verifiedAt: checkedAt };
    return { checkedAt, status: { ...latest, headTreeSha: observed.headTreeSha, approvedTree: observed.approvedTree, approvedPatch: true, patchProof } };
  }
  const useTree = opts.expectedTree != null || opts.authorId != null;
  if (opts.prNumber != null || opts.author != null || useTree) {
    const number = Number(opts.prNumber);
    if (!positive(number) || !opts.author || !receiptNumber || number === receiptNumber) throw conflict();
    const original = currentNumber === receiptNumber ? current : await read(receiptNumber, p);
    if (original.state !== "closed" || (current.number !== number && current.state !== "closed")) throw conflict();
    const replacement = current.number === number ? current : await read(number);
    if (replacement.state !== "open" || !same(replacement.author, opts.author)) throw conflict();
    if (useTree) {
      const authorId = Number(opts.authorId);
      if (!replacement.draft || !positive(authorId) || replacement.authorId !== authorId ||
          !sha.test(opts.expectedTree) || work.candidate.treeSha !== opts.expectedTree) throw conflict();
      if (await readTree(p.fork, p.sha) !== opts.expectedTree) throw conflict();
      const observed = await observeTree(replacement);
      if (!observed.approvedTree) throw conflict();
      const latest = await read(number, replacement);
      if (!latest.draft || latest.state !== "open" || latest.headSha !== observed.headSha) throw conflict();
      return { checkedAt, status: { ...latest, headTreeSha: observed.headTreeSha, approvedTree: true } };
    }
    if (!replacement.approvedHead) throw conflict();
    return { checkedAt, status: replacement };
  }
  if (prior?.headTreeSha) {
    const status = await observeTree(current);
    if (prior.patchProof) {
      const proof = prior.patchProof;
      status.patchProof = proof;
      status.approvedPatch = proof.sourceSha === p.sha && proof.sourceBaseSha === work.baseSha && status.headSha === proof.headSha &&
        status.changedFiles === proof.files.length && (status.baseSha === proof.baseTipSha || await comparisonBase(status) === proof.mergeBaseSha);
    }
    return { checkedAt, status };
  }
  if (current && current.state !== "closed") return { checkedAt, status: current };
  const source = current ?? p;
  const query = new URLSearchParams({ state: "open", head: source.fork.split("/")[0] + ":" + source.branch, base, per_page: "2" });
  const matches = await get(endpoint + "?" + query);
  if (!Array.isArray(matches) || matches.length > 1) throw conflict();
  if (!matches.length) return { checkedAt, status: current };
  const match = await read(matches[0]?.number, { fork: source.fork, branch: source.branch });
  if (match.state !== "open" || !match.approvedHead) throw conflict();
  return { checkedAt, status: match };
}

// Confirm the update independently of a chat reply. The PR author and branch are
// pinned by readWorkPrStatus; publishers may recreate the tested commit object.
export async function verifyFollowupHead(pr, follow, get = githubGet) {
  if (pr.number !== follow.prNumber || pr.state !== "open" || pr.branch !== follow.branch ||
      !same(pr.author, "roboclaw-bot") || pr.authorId !== 309084314 || pr.headSha === follow.baseSha) return false;
  const commit = await get("repos/" + pr.fork + "/git/commits/" + pr.headSha);
  return commit?.sha === pr.headSha && commit.tree?.sha === follow.candidate?.treeSha &&
    commit.parents?.length === 1 && commit.parents[0].sha === follow.baseSha;
}

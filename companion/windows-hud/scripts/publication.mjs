import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  atomicRecord,
  readRecord,
  mergeSession,
  acquireIssueLock,
  findSession,
  listSessions,
} from "./handoff-store.mjs";

const oid = /^[0-9a-f]{40}$/i;
function stop(code, message) {
  throw Object.assign(new Error(message), { code });
}
function insist(condition, code, message) {
  if (!condition) stop(code, message);
}
function same(a, b) {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}
const repoName = /^[\w.-]+\/[\w.-]+$/;

export function githubRemote(url) {
  const m =
    /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+?)\/?(?:\.git)?$/i.exec(
      url,
    );
  insist(m && repoName.test(m[1]), "UNVERIFIED_REMOTE", "GitHub deposunun adresi doğrulanamadı.");
  return m[1];
}

function nativePath(s) {
  return process.platform === "win32"
    ? s.replace(/^\/mnt\/([a-z])\//i, (_, d) => d.toUpperCase() + ":/")
    : s;
}
function pathKey(s) {
  return process.platform === "win32" ? path.resolve(s).toLowerCase() : path.resolve(s);
}

export async function checkedWorktree(session, repoPath) {
  insist(repoPath && session.worktreePath, "NO_WORKTREE", "İzole çalışma dizini bulunamadı.");
  const wt = await fs.realpath(nativePath(session.worktreePath));
  const root = await fs.realpath(repoPath);
  insist(
    pathKey(wt) !== pathKey(root),
    "NO_WORKTREE",
    "Ana çalışma dizini bu işlem için kullanılamaz.",
  );
  const dot = path.join(wt, ".git");
  const link = /^gitdir:\s*(.+)$/i.exec((await fs.readFile(dot, "utf8")).trim());
  insist(link, "NO_WORKTREE", "Bağlı Git worktree kaydı bulunamadı.");
  const meta = await fs.realpath(path.resolve(wt, nativePath(link[1])));
  const worktreesDir = await fs.realpath(path.join(root, ".git", "worktrees"));
  const backlink = nativePath((await fs.readFile(path.join(meta, "gitdir"), "utf8")).trim());
  insist(
    pathKey(path.dirname(meta)) === pathKey(worktreesDir) &&
      pathKey(await fs.realpath(path.resolve(meta, backlink))) === pathKey(await fs.realpath(dot)),
    "WRONG_WORKTREE",
    "Worktree kaydı bu depoya ve çalışma dizinine ait değil.",
  );
  return { wt, meta };
}

const prFields =
  "id number url state isDraft mergeable headRefName headRefOid baseRefName body headRepository { nameWithOwner } repository { nameWithOwner }";
const sourceQuery =
  "query($owner:String!,$name:String!,$issue:Int!,$branch:String!){repository(owner:$owner,name:$name){nameWithOwner issue(number:$issue){closedByPullRequestsReferences(first:100,includeClosedPrs:true){nodes{" +
  prFields +
  "} pageInfo{hasNextPage}}} pullRequests(first:100,headRefName:$branch){nodes{" +
  prFields +
  "} pageInfo{hasNextPage}}}}";
const numberQuery =
  "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){nameWithOwner pullRequest(number:$number){" +
  prFields +
  "}}}";

async function lookup(t, session, readGh, repair = false) {
  const [owner, name] = t.repo.split("/");
  const numbered = !!session.prNumber;
  const args = [
    "api",
    "graphql",
    "-f",
    "query=" + (numbered ? numberQuery : sourceQuery),
    "-f",
    "owner=" + owner,
    "-f",
    "name=" + name,
  ];
  if (numbered) args.push("-F", "number=" + session.prNumber);
  else args.push("-F", "issue=" + t.issue, "-f", "branch=" + t.branch);
  const response = JSON.parse((await readGh(args)).stdout);
  const r = response.data?.repository;
  insist(
    !response.errors && same(r?.nameWithOwner, t.repo),
    "UNVERIFIED_PR",
    "GitHub depo bilgisi doğrulanamadı.",
  );
  if (numbered) {
    const pr = r.pullRequest;
    insist(
      pr && pr.number === Number(session.prNumber) && same(pr.repository?.nameWithOwner, t.repo),
      "UNVERIFIED_BINDING",
      "Bağlı PR doğrulanamadı.",
    );
    return pr;
  }
  const branch = r.pullRequests,
    linked = r.issue?.closedByPullRequestsReferences;
  for (const page of [branch, linked])
    insist(
      Array.isArray(page?.nodes) && page?.pageInfo?.hasNextPage === false,
      "AMBIGUOUS_PR",
      "Tüm PR eşleşmeleri doğrulanamadı.",
    );
  const hits = new Map();
  const byHead =
    repair && !t.branchVerified ? [] : branch.nodes.filter((pr) => pr.headRefName === t.branch);
  for (const pr of [...byHead, ...linked.nodes]) {
    if (
      !same(pr.repository?.nameWithOwner, t.repo) ||
      !same(pr.headRepository?.nameWithOwner, t.fork)
    )
      continue;
    if (pr.headRefName === t.branch && pr.baseRefName !== t.base)
      stop("AMBIGUOUS_PR", "Dal başka bir PR tabanına bağlı.");
    if (pr.baseRefName === t.base) hits.set(pr.id, pr);
  }
  insist(hits.size <= 1, "AMBIGUOUS_PR", "Birden fazla PR eşleşti. Otomatik bağlama durduruldu.");
  return [...hits.values()][0] ?? null;
}

function isOwned(pr, t) {
  return (
    same(pr.repository?.nameWithOwner, t.repo) &&
    same(pr.headRepository?.nameWithOwner, t.fork) &&
    pr.headRefName === t.branch &&
    pr.baseRefName === t.base
  );
}

async function context(opts, config, io, session) {
  const repo = opts.repo || session.repo;
  insist(
    repoName.test(repo) && same(repo, session.repo) && Number(session.issueNumber) === opts.issue,
    "WRONG_SESSION",
    "Oturumun depo ve issue kimliği değişti.",
  );
  const repoPath = config.handoff?.localRepoPath || config.watch?.localRepoPath;
  const { wt, meta } = await checkedWorktree(session, repoPath);
  const git = async (args) => (await io.git(["-C", repoPath, ...args])).stdout.trim();
  const wtGit = async (args) =>
    (
      await io.git(["-c", "core.filemode=false", "--git-dir=" + meta, "--work-tree=" + wt, ...args])
    ).stdout.trim();
  const localSha = await wtGit(["rev-parse", "HEAD"]);
  let branch = await wtGit(["rev-parse", "--abbrev-ref", "HEAD"]);
  const branchVerified = branch !== "HEAD" || !!session.prHeadRefName;
  if (branch === "HEAD") branch = session.prHeadRefName || "fix/issue-" + opts.issue;
  const base = config.handoff?.baseBranch || "main";
  await git(["check-ref-format", "refs/heads/" + branch]);
  await git(["check-ref-format", "refs/heads/" + base]);
  insist(
    branch !== base && !branch.startsWith("-") && !base.startsWith("-"),
    "INVALID_BRANCH",
    "Hedef dal doğrulanamadı.",
  );
  const urls = (await git(["remote", "get-url", "--push", "--all", "origin"])).split(/\r?\n/);
  insist(urls.length === 1, "UNVERIFIED_REMOTE", "Tek bir push adresi gerekiyor.");
  const fork = githubRemote(urls[0]);
  insist(
    same(fork.split("/")[0], String(config.viewerHandle || "").replace(/^@/, "")),
    "UNVERIFIED_REMOTE",
    "Fork sahibi operatör hesabıyla eşleşmedi.",
  );
  if (!same(repo, fork)) {
    const metadata = JSON.parse((await io.readGh(["api", "repos/" + fork])).stdout);
    insist(
      same(metadata.full_name, fork) && metadata.fork === true,
      "UNVERIFIED_REMOTE",
      "Push adresinin bir fork olduğu doğrulanamadı.",
    );
    if (!same(metadata.parent?.full_name, repo) && !same(metadata.source?.full_name, repo)) {
      const baseMetadata = JSON.parse((await io.readGh(["api", "repos/" + repo])).stdout);
      insist(
        same(baseMetadata.full_name, repo) &&
          same(baseMetadata.source?.full_name, metadata.source?.full_name),
        "UNVERIFIED_REMOTE",
        "Fork ve PR tabanı aynı depo ağına ait değil.",
      );
    }
  }
  return {
    repo,
    issue: opts.issue,
    fork,
    base,
    branch,
    branchVerified,
    git,
    wtGit,
    localSha,
    url: urls[0],
  };
}

async function remoteSha(t) {
  const ref = "refs/heads/" + t.branch;
  const rows = (await t.git(["ls-remote", "--refs", t.url, ref])).split(/\r?\n/).filter(Boolean);
  if (!rows.length) return null;
  const [sha, remoteRef] = rows[0].split(/\s+/);
  insist(
    rows.length === 1 && remoteRef === ref && oid.test(sha),
    "UNVERIFIED_REMOTE",
    "Uzak SHA doğrulanamadı.",
  );
  return sha;
}

function checkSession(s, opts) {
  insist(s && s.handoffId && s.requestId, "NO_SESSION", "Sahipli oturum bulunamadı.");
  for (const [field, expected] of [
    ["handoffId", opts.expectedHandoffId],
    ["requestId", opts.expectedRequestId],
    ["turnId", opts.expectedTurnId],
  ]) {
    if (expected)
      insist(s[field] === expected, "STALE_APPROVAL", "Onaylanan oturum veya tur değişti.");
  }
  insist(
    !s.archivedAt && !s.dismissedAt && !["starting", "running", "stopped"].includes(s.phase),
    "SESSION_BUSY",
    "Oturum bu işlem için hazır değil.",
  );
}

async function checkCandidate(t, s, opts, update) {
  const stateOK = update ? ["settled", "published"].includes(s.phase) : s.phase === "settled";
  insist(
    stateOK &&
      s.ok !== false &&
      !s.verificationPending &&
      !s.pendingVerification &&
      !s.checkpoint?.pending &&
      (!s.verificationState || s.verificationState === "verified"),
    "UNVERIFIED_CANDIDATE",
    "Başarılı ve doğrulanmış bir aday turu gerekiyor.",
  );
  insist(
    oid.test(s.headSha || "") && s.headSha === t.localSha,
    "UNVERIFIED_CANDIDATE",
    "Oturumun aday commit’i ile yerel HEAD eşleşmiyor.",
  );
  insist(
    (await t.wtGit(["status", "--porcelain=v1", "--untracked-files=normal"])).length === 0,
    "DIRTY_WORKTREE",
    "Worktree üzerinde commit edilmemiş değişiklik var.",
  );
  if (opts.mode !== "preview-update") {
    insist(
      opts.expectedLocalSha === t.localSha &&
        opts.expectedHandoffId === s.handoffId &&
        (!s.turnId || opts.expectedTurnId === s.turnId),
      "STALE_APPROVAL",
      "İncelenen commit ve handoff kimliğiyle yeniden onaylayın.",
    );
  }
}

async function stillApproved(t, s, io) {
  const now = await readRecord(path.join(io.dir, "session-issue-" + t.issue + ".json"));
  insist(
    now &&
      same(now.repo, t.repo) &&
      now.handoffId === s.handoffId &&
      now.requestId === s.requestId &&
      now.turnId === s.turnId &&
      ["settled", "published"].includes(now.phase) &&
      now.ok !== false &&
      !now.verificationPending &&
      now.headSha === t.localSha &&
      !now.archivedAt &&
      !now.dismissedAt &&
      (await t.wtGit(["rev-parse", "HEAD"])) === t.localSha,
    "STALE_APPROVAL",
    "Yayın onayından sonra oturum veya commit değişti.",
  );
}

async function bind(pr, t, s, io, phase) {
  return mergeSession(
    io.dir,
    t.issue,
    {
      repo: t.repo,
      prNumber: pr.number,
      prUrl: pr.url,
      prState: pr.state,
      prHeadRefName: pr.headRefName,
      prHeadRepository: pr.headRepository.nameWithOwner,
      prBaseRefName: pr.baseRefName,
      prHeadSha: pr.headRefOid,
      phase,
      updatedAt: new Date().toISOString(),
    },
    { expectedHandoffId: s.handoffId, expectedRequestId: s.requestId, expectedTurnId: s.turnId },
  );
}

// Sweep repair never fetches, pushes, opens a PR or changes the agent phase.
// A guessed branch for a detached worktree is insufficient evidence for binding.
export async function repairBindings(repo, config, io) {
  insist(repoName.test(repo), "WRONG_SESSION", "İzlenecek depo geçersiz.");
  const repaired = [],
    errors = [];
  for (const session of await listSessions(io.dir)) {
    const issue = session.issueNumber;
    if (
      !same(session.repo, repo) ||
      session.prNumber ||
      !session.handoffId ||
      !session.requestId ||
      !Number.isSafeInteger(issue)
    )
      continue;
    let lock;
    try {
      const t = await context({ repo, issue }, config, io, session);
      const pr = await lookup(t, session, io.readGh, true);
      if (!pr) continue;
      insist(
        Number.isSafeInteger(pr.number) &&
          pr.number > 0 &&
          oid.test(pr.headRefOid) &&
          pr.url &&
          pr.headRepository?.nameWithOwner,
        "UNVERIFIED_BINDING",
        "PR kimliği ve SHA doğrulanamadı.",
      );
      lock = await acquireIssueLock(io.dir, issue);
      if (!lock.acquired) continue;
      const current = await findSession(io.dir, issue);
      if (
        !current ||
        current.prNumber ||
        current.archivedAt ||
        current.dismissedAt ||
        !same(current.repo, repo) ||
        current.requestId !== session.requestId ||
        current.handoffId !== session.handoffId ||
        current.turnId !== session.turnId
      )
        continue;
      await bind(pr, t, current, io);
      repaired.push({ repo, issueNumber: issue, prNumber: pr.number });
    } catch (e) {
      errors.push({
        issueNumber: issue,
        code: typeof e.code === "string" ? e.code : "LOOKUP_FAILED",
        message: e.message,
      });
    } finally {
      if (lock?.acquired) await lock.release();
    }
  }
  return { ok: errors.length === 0, repaired, errors };
}

async function updateBranch(t, s, pr, opts, io) {
  insist(
    s.prNumber && pr && isOwned(pr, t) && pr.state === "OPEN",
    "INVALID_PR",
    "Açık PR'ın repo, dal ve taban kimliği doğrulanamadı.",
  );
  await checkCandidate(t, s, opts, true);
  const remote = await remoteSha(t);
  insist(
    remote && remote === pr.headRefOid && remote !== t.localSha,
    "UNVERIFIED_REMOTE",
    "Uzak PR başı değişti veya gönderilecek commit yok.",
  );
  await t.git(["merge-base", "--is-ancestor", remote, t.localSha]);
  await t.git(["diff", "--check", remote, t.localSha]);
  const statSummary = await t.git(["diff", "--stat", remote, t.localSha]);
  const commitCount = Number(await t.git(["rev-list", "--count", remote + ".." + t.localSha]));
  const result = {
    ok: true,
    repo: t.repo,
    issueNumber: t.issue,
    prNumber: pr.number,
    prUrl: pr.url,
    fork: t.fork,
    branchName: t.branch,
    handoffId: s.handoffId,
    requestId: s.requestId,
    turnId: s.turnId,
    localSha: t.localSha,
    remoteSha: remote,
    commitCount,
    statSummary,
  };
  if (opts.mode === "preview-update") return result;
  insist(
    Number(opts.expectedPr) === pr.number && opts.expectedRemoteSha === remote,
    "STALE_APPROVAL",
    "İncelenen uzak PR başı değişti.",
  );
  await stillApproved(t, s, io);
  await t.git([
    "push",
    "--force-with-lease=refs/heads/" + t.branch + ":" + remote,
    t.url,
    t.localSha + ":refs/heads/" + t.branch,
  ]);
  return { ...result, updated: true };
}

function matchesIntent(j, t, s) {
  return (
    j &&
    j.requestId === s.requestId &&
    j.handoffId === s.handoffId &&
    j.turnId === (s.turnId || null) &&
    j.issue === t.issue &&
    same(j.repo, t.repo) &&
    same(j.fork, t.fork) &&
    j.branch === t.branch &&
    j.base === t.base &&
    j.sha === t.localSha
  );
}

async function finish(pr, t, s, io, j, jFile) {
  insist(
    isOwned(pr, t) && pr.headRefOid === j.sha && pr.body?.includes(j.marker),
    "UNVERIFIED_PR",
    "Oluşturulan PR bu yayın isteğiyle eşleşmedi.",
  );
  await bind(pr, t, s, io, "published");
  for (
    let attempt = 0;
    attempt < 4 && pr.state === "OPEN" && pr.isDraft && pr.mergeable === "UNKNOWN";
    attempt++
  ) {
    await (io.wait ?? delay)(2000);
    pr = await lookup(t, { ...s, prNumber: pr.number }, io.readGh);
    insist(
      isOwned(pr, t) && pr.headRefOid === j.sha && pr.body?.includes(j.marker),
      "PR_CHANGED",
      "Taslak PR doğrulama sırasında değişti.",
    );
  }
  const ready = pr.state === "OPEN" && pr.isDraft && pr.mergeable === "MERGEABLE";
  if (ready) {
    await stillApproved(t, s, io);
    await io.writeGh(["pr", "ready", String(pr.number), "--repo", t.repo]);
  }
  const pending = pr.state === "OPEN" && pr.isDraft && !ready;
  await atomicRecord(jFile, { ...j, stage: pending ? "draft" : "complete", prNumber: pr.number });
  await io.track(pr.number).catch(() => {});
  return {
    ok: true,
    mode: "publish-pr",
    issueNumber: t.issue,
    repo: t.repo,
    branchName: t.branch,
    headSha: j.sha,
    prNumber: pr.number,
    prUrl: pr.url,
    prState: pr.state,
    isDraft: pending,
    message: pending
      ? "Taslak PR açıldı. Birleştirilebilirlik doğrulandığında tekrar ilerleyebilirsiniz."
      : undefined,
  };
}

export async function publication(opts, config, io) {
  const s = await readRecord(path.join(io.dir, "session-issue-" + opts.issue + ".json"));
  checkSession(s, opts);
  const t = await context(opts, config, io, s);
  const jFile = path.join(io.dir, "publication-issue-" + opts.issue + ".json");
  let j = await readRecord(jFile);
  const pr = await lookup(t, s, io.readGh);
  if (opts.mode !== "publish-pr") return updateBranch(t, s, pr, opts, io);
  if (pr) {
    if (
      matchesIntent(j, t, s) &&
      j.stage !== "complete" &&
      pr.body?.includes(j.marker) &&
      isOwned(pr, t)
    ) {
      await checkCandidate(t, s, opts, true);
      return finish(pr, t, s, io, j, jFile);
    }
    if (!s.prNumber) await bind(pr, t, s, io);
    return {
      ok: false,
      code: "ALREADY_PUBLISHED",
      message: "Bu iş için PR zaten var.",
      prNumber: pr.number,
      prUrl: pr.url,
    };
  }
  await checkCandidate(t, s, opts, false);
  if (j)
    insist(
      matchesIntent(j, t, s) && j.stage !== "complete",
      "STALE_INTENT",
      "Yarım kalan yayın başka bir hedef veya commit için.",
    );
  const remote = await remoteSha(t);
  insist(
    !remote || (j && remote === j.sha),
    "REMOTE_BRANCH_EXISTS",
    "Uzak dalın sahipliği bu yayın için doğrulanamadı.",
  );
  if (!j) {
    const upstream = "https://github.com/" + t.repo + ".git";
    await t.git(["fetch", "--quiet", "--no-tags", upstream, "refs/heads/" + t.base]);
    const baseSha = await t.git(["rev-parse", "FETCH_HEAD"]);
    insist(oid.test(baseSha), "INVALID_BASE", "PR taban commit’i okunamadı.");
    const mergeBase = await t.git(["merge-base", baseSha, t.localSha]);
    insist(
      mergeBase !== t.localSha &&
        (await t.git(["diff", "--name-only", mergeBase, t.localSha])).length > 0,
      "EMPTY_CANDIDATE",
      "Tabana göre yayınlanacak değişiklik yok.",
    );
    await t.git(["diff", "--check", mergeBase, t.localSha]);
    const { title, body } = await io.prepare(t, s);
    const id = randomUUID(),
      marker = "<!-- pr-review-radar:" + id + " -->";
    j = {
      id,
      stage: "prepared",
      issue: t.issue,
      repo: t.repo,
      fork: t.fork,
      branch: t.branch,
      base: t.base,
      sha: t.localSha,
      handoffId: s.handoffId,
      requestId: s.requestId,
      turnId: s.turnId || null,
      title,
      body: body + "\n\n" + marker + "\n",
      marker,
    };
    await atomicRecord(jFile, j);
  }
  if (!remote) {
    insist(
      j.stage === "prepared",
      "BRANCH_DISAPPEARED",
      "Önceden yayınlanmış dal kayboldu. Hedefi kontrol edin.",
    );
    await stillApproved(t, s, io);
    await t.git([
      "push",
      "--force-with-lease=refs/heads/" + t.branch + ":",
      t.url,
      j.sha + ":refs/heads/" + t.branch,
    ]);
  }
  const branchSha = await remoteSha(t);
  insist(branchSha === j.sha, "UNVERIFIED_REMOTE", "Gönderilen dalın SHA değeri değişti.");
  j = { ...j, stage: "pushed" };
  await atomicRecord(jFile, j);
  const reconfirmed = await lookup(t, s, io.readGh);
  if (reconfirmed) {
    if (reconfirmed.body?.includes(j.marker)) return finish(reconfirmed, t, s, io, j, jFile);
    return {
      ok: false,
      code: "PR_APPEARED",
      message: "Başka bir PR bulundu. Yayın durduruldu.",
      prNumber: reconfirmed.number,
    };
  }
  const bodyPath = path.join(io.dir, "publication-body-" + j.id + ".md");
  await fs.writeFile(bodyPath, j.body, "utf8");
  await stillApproved(t, s, io);
  await io.writeGh([
    "pr",
    "create",
    "--repo",
    t.repo,
    "--base",
    t.base,
    "--head",
    t.fork.split("/")[0] + ":" + t.branch,
    "--title",
    j.title,
    "--body-file",
    bodyPath,
    "--draft",
  ]);
  const created = await lookup(t, s, io.readGh);
  insist(
    created,
    "CREATE_PENDING",
    "GitHub yanıtı alındı. PR görünür olduğunda aynı yayın isteğini sürdürün.",
  );
  return finish(created, t, s, io, j, jFile);
}

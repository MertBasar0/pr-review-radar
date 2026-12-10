import { createHash } from "node:crypto";
import { candidateGitDir, roboPublicationIO } from "./robo-work-publication.mjs";

const sha = /^[0-9a-f]{40}$/;
const slug = /^[a-z0-9][a-z0-9-]*\/(?!\.{1,2}$)[a-z0-9._-]+$/i;
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
function ensure(condition, code, message) {
  if (!condition) throw Object.assign(new Error(message), { code });
}

async function updateContext({root, work, candidateWork, pr, githubGet, testedMerge, io = roboPublicationIO}) {
  const b = work.prBinding;
  const c = candidateWork.candidate;
  ensure(work.originKind === "pull_request" && b && slug.test(b.repo) && slug.test(b.fork) &&
    same(b.repo, work.repo) && pr?.state === "open" && pr.number === b.number &&
    same(pr.url, `https://github.com/${b.repo}/pull/${b.number}`) && same(pr.url, b.url) &&
    same(pr.fork, b.fork) && pr.branch === b.branch && pr.base === b.base && pr.authorId === b.authorId &&
    same(pr.author, b.author), "PR_STATUS_CONFLICT", "Açık PR, yazarı veya kaynak dalı değişti.");
  ensure(work.handoffId && work.turnId && candidateWork.handoffId && candidateWork.turnId &&
    same(candidateWork.repo, work.repo) && candidateWork.issueNumber === work.issueNumber &&
    (candidateWork === work || candidateWork.artifactOwnerHandoffId === work.handoffId) &&
    c && sha.test(c.sha) && sha.test(c.treeSha) && sha.test(c.baseSha) && c.baseSha === candidateWork.baseSha,
    "INVALID_CANDIDATE", "Seçilen tur için doğrulanmış bir yama gerekli.");

  const get = githubGet || (endpoint => io.gh(["--method", "GET", endpoint]));
  const [viewer, destination] = await Promise.all([get("user"), get("repos/" + b.fork)]);
  ensure(Number.isSafeInteger(viewer?.id) && viewer.id > 0 && viewer.id === b.authorId && same(viewer.login, b.author) &&
    same(destination?.full_name, b.fork) && destination.permissions?.push === true,
    "NO_PUSH_ACCESS", "GitHub hesabı bu PR’ın yazarı olarak kaynak dala yazma erişimini doğrulayamadı.");

  const gitDir = testedMerge?.gitDir ?? candidateGitDir(root, candidateWork);
  const url = `https://github.com/${b.fork}.git`, remote = "radar-owned-pr", ref = "refs/heads/" + b.branch;
  const git = args => io.git(["-C", gitDir, "-c", `remote.${remote}.mirror=false`, ...args]);
  await git(["check-ref-format", ref]);
  // Configure only the HUD's private bare candidate store, as for first-time publication.
  await git(["config", "--local", "--replace-all", `remote.${remote}.url`, url]);
  const [object, fetchUrl, pushUrl] = await Promise.all([git(["cat-file", "-p", c.sha]),
    git(["remote", "get-url", "--all", remote]), git(["remote", "get-url", "--push", "--all", remote])]);
  const headers = object.split("\n\n", 1)[0].split("\n");
  const parents = headers.filter(line => line.startsWith("parent "));
  ensure(headers[0] === "tree " + c.treeSha,"INVALID_CANDIDATE","Adayın ağacı değişti.");
  if (testedMerge) {
    ensure(testedMerge.main === pr.baseSha && sha.test(pr.baseSha) && [1,2].includes(testedMerge.parents.length) &&
      testedMerge.parents.every((id,i)=>sha.test(id) && parents[i] === "parent "+id) && parents.length === testedMerge.parents.length,
      "INVALID_CANDIDATE","Doğrulanan merge ebeveynleri veya hedef dal değişti.");
    await git(["merge-base","--is-ancestor",c.baseSha,testedMerge.parents[0]]);
  } else {
    ensure(parents.length === 1 && parents[0] === "parent " + c.baseSha,
      "INVALID_CANDIDATE","Yama PR dal ucunu tek ebeveyn olarak taşımalı.");
  }
  ensure(same(fetchUrl.trim(), url) && same(pushUrl.trim(), url), "REMOTE_MISMATCH", "Git gönderim adresi PR’ın kaynak deposuyla eşleşmedi.");

  const approvalHash = createHash("sha256").update(JSON.stringify(["owned-pr-update-v1", work.handoffId, work.turnId,
    candidateWork.handoffId, candidateWork.turnId, b.repo, pr.number, b.base, b.fork, b.branch, viewer.id,
    c.baseSha, c.sha, c.treeSha,...(testedMerge ? [testedMerge.main,testedMerge.proof] : [])])).digest("hex");
  const readRemote = async () => {
    const output = await git(["ls-remote", "--heads", remote, ref]);
    const [oid, branch] = output.trimEnd().split("\t");
    return branch === ref && sha.test(oid) ? oid : null;
  };
  const tip = await readRemote();
  const alreadyPublished = tip === c.sha && candidateWork.updateIntent?.approvalHash === approvalHash;
  ensure((pr.headSha === c.baseSha && tip === c.baseSha) ||
    (alreadyPublished && [c.baseSha, c.sha].includes(pr.headSha)), "STALE_APPROVAL", "PR dalı değişti. Güncel commit üzerinden yeni bir yama hazırlayın.");
  const view = {ok:true, prNumber:pr.number, fork:b.fork, branch:b.branch, identity:viewer.login,
    remoteSha:c.baseSha, sha:c.sha, approvalHash, alreadyPublished};
  return {view, git, ref, remote, readRemote};
}

export async function previewOwnedPrUpdate(options) {
  return (await updateContext(options)).view;
}

export async function publishOwnedPrUpdate(options) {
  const {view, git, ref, remote, readRemote} = await updateContext(options);
  ensure(options.approvalHash === view.approvalHash, "STALE_APPROVAL", "Bu tur ve dal güncellemesi için gösterilen onay gerekli.");
  if (!view.alreadyPublished) {
    // Use the same gh identity as the preview, and update one ref only if its exact old tip still matches.
    try {
      await git(["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "push",
        "--no-verify", "--no-follow-tags", "--recurse-submodules=no", "--force-with-lease=" + ref + ":" + view.remoteSha,
        remote, view.sha + ":" + ref]);
    } catch (err) {
      if (/\[rejected\].*\(stale info\)|cannot lock ref.*but expected/i.test(String(err.stderr))) {
        throw Object.assign(new Error("Gönderimden önce kaynak dal değişti. Güncel PR ucunu yeniden inceleyin."), {code:"BRANCH_CONFLICT"});
      }
      throw err;
    }
  }
  ensure(await readRemote() === view.sha, "UNVERIFIED_HEAD", "Gönderimden sonra PR dalındaki commit doğrulanamadı. Aynı onayın sonucunu kontrol edin.");
  return {...view, pushed:true};
}

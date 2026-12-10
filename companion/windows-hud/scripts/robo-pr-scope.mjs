import { githubGet, readWorkPrStatus } from "./robo-pr-status.mjs";

const sha = /^[0-9a-f]{40}$/;
const stale = () => Object.assign(new Error("PR, dalı veya kayıtlı yayın değişti. Kartın PR durumunu yenileyin."), {code:"STALE_SCOPE"});

// The current PR diff and the changes since Robo's verified publication have different bases.
export async function inspectPrScope(work, opts, get = githubGet) {
  const saved = work?.prStatus, proof = saved?.roboProof;
  if (!proof || !sha.test(proof.verifiedHeadSha) || !sha.test(opts.expectedSha) ||
      saved.headSha !== opts.expectedSha || !work.handoffId || work.handoffId !== opts.expectedHandoffId ||
      !work.turnId || work.turnId !== opts.expectedTurnId ||
      (work.candidate && (work.candidate.treeSha !== proof.tree || work.candidate.baseSha !== proof.baseSha))) throw stale();
  const {status:pr} = await readWorkPrStatus(work, {}, get);
  if (pr.roboProof?.verifiedHeadSha !== proof.verifiedHeadSha || pr.number !== proof.number || pr.headSha !== opts.expectedSha || pr.state !== "open" ||
      !Number.isSafeInteger(pr.changedFiles) || pr.changedFiles < 0) throw stale();
  const prefix = "repos/" + work.repo, endpoint = prefix + "/pulls/" + pr.number;
  const range = proof.verifiedHeadSha + "..." + pr.headSha;
  const compare = await get(prefix + "/compare/" + range + "?per_page=100&page=1");
  if (compare?.base_commit?.sha !== proof.verifiedHeadSha || !sha.test(compare.merge_base_commit?.sha)) throw stale();
  const approved = new Set(proof.files);
  const paths = [];
  for (let page = 1; paths.length < Math.min(3000, pr.changedFiles); page++) {
    const rows = await get(endpoint + "/files?per_page=100&page=" + page);
    if (!Array.isArray(rows) || rows.length !== Math.min(100, pr.changedFiles - paths.length) ||
        rows.some(row => typeof row?.filename !== "string" || !row.filename)) throw stale();
    paths.push(...rows.map(row => row.filename));
  }
  const latest = await get(endpoint);
  if (latest.number !== pr.number || latest.html_url !== pr.url || latest.state !== pr.state ||
      latest.base?.sha !== pr.baseSha || latest.base?.ref !== pr.base || latest.head?.sha !== pr.headSha ||
      latest.head?.ref !== pr.branch || latest.head?.repo?.full_name?.toLowerCase() !== pr.fork.toLowerCase() ||
      latest.user?.id !== pr.authorId || latest.changed_files !== pr.changedFiles || new Set(paths).size !== paths.length) throw stale();
  const names = new Set(paths);
  const direct = compare.merge_base_commit.sha === proof.verifiedHeadSha;
  const files = Array.isArray(compare.files) ? compare.files : [];
  const since = files.flatMap(row => [row.filename, row.previous_filename].filter(Boolean));
  return {number:pr.number, url:pr.url, from:proof.verifiedHeadSha, to:pr.headSha,
    compareUrl:"https://github.com/" + work.repo + "/compare/" + range,
    originalCount:approved.size, currentCount:pr.changedFiles,
    added:paths.filter(name => !approved.has(name)), removed:paths.length === pr.changedFiles ? [...approved].filter(name => !names.has(name)) : null,
    direct, changedOriginal:direct ? [...new Set(since.filter(name => approved.has(name)))] : [],
    historyComplete:direct && Array.isArray(compare.files) && files.length < 300, fileListComplete:paths.length === pr.changedFiles,
    commits:direct ? (compare.commits || []).map(c => ({sha:c.sha, author:c.author?.login || null})).filter(c => sha.test(c.sha)) : [],
    totalCommits:compare.total_commits};
}

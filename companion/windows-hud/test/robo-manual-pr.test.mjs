import test from "node:test";
import assert from "node:assert/strict";
import { readWorkPrStatus, verifyRoboPublishedPr } from "../scripts/robo-pr-status.mjs";

function fixture() {
  const base = "a".repeat(40), tip = "b".repeat(40), head = "c".repeat(40), tree = "d".repeat(40);
  const work = { repo: "openclaw/openclaw", issueNumber: 21, handoffId: "handoff", turnId: "turn", baseSha: base, baseBranch: "main" };
  const options = { prNumber: 22, expectedTree: tree, expectedPaths: ["p/a", "p/b"] };
  const pr = { number: 22, html_url: "https://github.com/openclaw/openclaw/pull/22", state: "open", draft: false, merged: false,
    body: "Closes #21", user: { login: "roboclaw-bot", id: 309084314 }, base: { ref: "main", sha: tip, repo: { full_name: work.repo } },
    head: { ref: "fix-21", sha: head, repo: { full_name: "bot/openclaw" } }, changed_files: 2 };
  const mock = { files: ["p/b","p/a"], tree, mergeBase: base, afterRead() {} };
  const get = async endpoint => {
    if (endpoint === "repos/" + work.repo + "/pulls/22") {
      const result = structuredClone(pr); mock.afterRead(); return result;
    }
    if (endpoint === "repos/bot/openclaw/git/commits/" + pr.head.sha) return { sha: pr.head.sha, tree: { sha: mock.tree } };
    if (endpoint === "repos/" + work.repo + "/compare/" + pr.base.sha + "..." + pr.head.sha + "?per_page=1") {
      return { base_commit: { sha: pr.base.sha }, merge_base_commit: { sha: mock.mergeBase } };
    }
    const page = /^repos\/openclaw\/openclaw\/pulls\/22\/files\?per_page=100&page=(\d+)$/.exec(endpoint)?.[1];
    if (page) return mock.files.slice((page - 1) * 100, page * 100).map(filename => ({ filename }));
    throw Error("unexpected endpoint " + endpoint);
  };
  return { work, options, pr, mock, get };
}

test("a Robo PR can be linked and observed without a prior local push", async () => {
  const { work, options, pr, mock, get } = fixture();
  const linked = await verifyRoboPublishedPr(work, options, get);
  assert.equal(linked.status.authorId, 309084314);
  assert.equal(linked.status.approvedTree, true);
  assert.equal(linked.status.approvedPatch, true);
  assert.equal(linked.status.draft, false);
  work.prStatus = linked.status;
  pr.head.sha = "e".repeat(40); mock.tree = "f".repeat(40);
  const changed = await readWorkPrStatus(work, {}, get);
  assert.equal(changed.status.approvedPatch, false);
  assert.equal(changed.status.approvedTree, false);
  assert.equal(changed.status.approvedHead, false);
  assert.deepEqual(changed.status.roboProof, linked.status.roboProof);
  pr.state = "closed"; pr.merged = true;
  assert.equal((await readWorkPrStatus(work, {}, get)).status.state, "merged");
  assert.equal(work.publication, undefined);
});

test("linking rejects unrelated PRs, branch or actor mismatch, same-path different content, and GitHub races", async () => {
  const cases = [
    ({ pr }) => { pr.user.id = 1; },
    ({ pr }) => { pr.user.login = "someone-else"; },
    ({ pr }) => { pr.base.ref = "other"; },
    ({ pr }) => { pr.base.repo.full_name = "another/repo"; },
    ({ pr }) => { pr.body = "Closes another/repo#21; see #210"; },
    ({ pr }) => { pr.state = "closed"; },
    ({ mock }) => { mock.tree = "f".repeat(40); },
    ({ mock }) => { mock.mergeBase = "e".repeat(40); },
    ({ mock }) => { mock.files[1] = "p/b"; },
    ({ mock }) => { mock.files[1] = "secret"; },
    ({ mock }) => { mock.files.length = 1; },
    ({ pr }) => { pr.changed_files = 3; },
    ({ options }) => { options.expectedPaths[0] = options.expectedPaths[1]; },
    ({ work }) => { work.prStatus = { number: 53 }; },
    ({ work }) => { work.candidate = { treeSha: "9".repeat(40), files: ["p/a","p/b"] }; },
    ({ pr, mock }) => { mock.afterRead = () => { pr.draft = true; }; },
  ];
  for (const alter of cases) {
    const f = fixture(); alter(f);
    await assert.rejects(verifyRoboPublishedPr(f.work, f.options, f.get), { code: "PR_STATUS_CONFLICT" }, String(alter));
  }
});

test("a ready or draft PR with more than one page of files requires every filename", async () => {
  const { work, options, pr, mock, get } = fixture();
  pr.draft = true; pr.body = "https://github.com/openclaw/openclaw/issues/21"; pr.changed_files = 102;
  options.expectedPaths = Array.from({ length: 102 }, (_, i) => "src/" + i);
  mock.files = [...options.expectedPaths].reverse();
  assert.equal((await verifyRoboPublishedPr(work, options, get)).status.draft, true);
  mock.files.pop();
  await assert.rejects(verifyRoboPublishedPr(work, options, get), { code: "PR_STATUS_CONFLICT" });
});

import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import os from "node:os";
import fs from "node:fs/promises";
import { coordinatorAction } from "../scripts/coordinator-actions.mjs";
import { operate } from "../scripts/bridge-operations.mjs";

const h = "a".repeat(40);
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-turn-"));
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });
  const dir = path.join(root, "state", "handoffs");
  const folder = path.join(dir, "turns", "example", "4");
  await fs.mkdir(folder, { recursive: true });
  const replyFile = path.relative(root, path.join(folder, "1.json"));
  const session = {
    repo: "example/project",
    issueNumber: 4,
    prNumber: 9,
    handoffId: "handoff",
    turnId: "turn-7",
    replyFile,
  };
  await fs.writeFile(path.join(dir, "session-issue-4.json"), JSON.stringify(session));
  const publications = [
    { kind: "pr_comment", target: "example/project#9", body: "Evidence from the Mac run" },
    { kind: "issue_comment", target: 4, body: "Thanks for the reproduction." },
    { kind: "pr_comment", target: "unrelated/repo#9", body: "Ignore this destination" },
  ];
  await fs.writeFile(
    path.join(root, replyFile),
    JSON.stringify({
      ...session,
      headSha: h,
      rawReplyText: [
        "\x60\x60\x60handoff-result",
        JSON.stringify({ publications }),
        "\x60\x60\x60",
      ].join("\n"),
    }),
  );
  const remote = { head: h, body:"old body", comments: [], posts: 0, ambiguous: false };
  async function gh(args) {
    if (args.includes("--method")) {
      remote.posts++;
      const body = JSON.parse(await fs.readFile(args.at(-1), "utf8")).body;
      const comment = {
        body,
        user: { login: "reviewer" },
        html_url: "https://github.com/example/project/pull/9#issuecomment-1",
        created_at: new Date().toISOString(),
      };
      remote.comments.push(comment);
      if (remote.ambiguous) throw Error("timeout after server accepted");
      return JSON.stringify(comment);
    }
    if (args.includes("user")) return "reviewer";
    if (args.includes("--paginate")) return JSON.stringify([remote.comments]);
    if (args[1].endsWith("/pulls/9"))
      return JSON.stringify({
        number: 9,
        state: "open",
        base: { repo: { full_name: "example/project" } },
        head: { sha: remote.head },
        body: remote.body,
      });
    if (args[1].endsWith("/issues/4")) return JSON.stringify({ number: 4, state: "open" });
    throw Error("unexpected gh " + args);
  }
  const run = (mode, extra = {}) =>
    coordinatorAction({ mode, repo: session.repo, issue: "4", ...extra }, { root, gh });
  const drafts = (await run("list-drafts")).drafts;
  return { root, dir, remote, run, drafts };
}

test("one selected turn draft survives restart and an ambiguous POST sends exactly once", async (t) => {
  const { dir, run, drafts, remote } = await fixture(t);
  assert.equal(drafts.length, 2);
  const prep = await run("prepare-draft", { id: drafts[0].id });
  assert.equal(prep.headSha, h);
  assert.equal(prep.displayTarget, "example/project#9");
  const approval = { id: prep.id, "approval-hash": prep.approvalHash };
  remote.ambiguous = true;
  await assert.rejects(run("send-draft", approval), { code: "DELIVERY_UNKNOWN" });
  const receipt = await run("send-draft", approval);
  assert.equal(receipt.status, "awaiting_review");
  assert.equal((await run("send-draft", approval)).url, receipt.url);
  assert.equal(remote.posts, 1);
  const card = JSON.parse(await fs.readFile(path.join(dir, "operator-state-issue-4.json")));
  assert.equal(card.turnId, "turn-7");
  assert.equal(card.prNumber, 9);
});
test("edited body, new head and private data require fresh review", async (t) => {
  const { root, run, drafts, remote } = await fixture(t);
  const id = drafts[0].id,
    first = await run("prepare-draft", { id });
  const f = path.join(root, "edit.txt");
  await fs.writeFile(f, "Updated evidence");
  const next = await run("prepare-draft", { id, "body-file": f });
  await assert.rejects(run("send-draft", { id, "approval-hash": first.approvalHash }), {
    code: "APPROVAL_STALE",
  });
  remote.head = "b".repeat(40);
  await assert.rejects(run("send-draft", { id, "approval-hash": next.approvalHash }), {
    code: "APPROVAL_STALE",
  });
  await fs.writeFile(f, "Private file C:\\Users\\person\\work");
  await assert.rejects(run("prepare-draft", { id, "body-file": f }), { code: "REVIEW_TEXT" });
  assert.equal(remote.posts, 0);
});
test("a re-review request is reconciled across a turn change, then new evidence permits a fresh request",async t=>{
  const {dir,run,remote}=await fixture(t);
  const prep=()=>run("prepare-draft",{kind:"rereview",target:"9"});
  const send=p=>run("send-draft",{id:p.id,"approval-hash":p.approvalHash});
  const first=await prep(); remote.ambiguous=true;
  await assert.rejects(send(first),{code:"DELIVERY_UNKNOWN"});
  const f=path.join(dir,"session-issue-4.json");
  const s=JSON.parse(await fs.readFile(f,"utf8")); s.turnId="turn-8";
  await fs.writeFile(f,JSON.stringify(s));
  assert.ok((await send(await prep())).url);
  assert.equal(remote.posts,1);
  assert.equal(remote.comments[0].body,"@clawsweeper re-review");
  assert.equal((await prep()).alreadySent,true);
  remote.ambiguous=false;remote.body="new PR evidence";
  assert.ok((await send(await prep())).url);
  assert.equal(remote.posts,2);
});
test("opening a turn does not attach, consume a turn or authorize work", async () => {
  let retried = 0;
  const snap = {
    handoffId: "h",
    turnId: "t",
    turnNumber: 7,
    verificationPending: true,
    rawReplyText: "two drafts",
    orchestratorDirective: { remainingTurnBudget: 1 },
  };
  const bridge = {
    inspectHandoff: async () => snap,
    retryVerification: async ({ turnId }) => {
      assert.equal(turnId, "t");
      retried++;
      return { ...snap, verificationPending: false };
    },
  };
  const job = { envelope: { requestId: "r" } };
  const cached = async (job, result) => {
    assert.equal(result.rawReplyText, "two drafts");
    return { replyFile: "reply.json" };
  };
  assert.equal(
    (await operate(job, { mode: "inspect-handoff", expectedHandoffId: "h" }, bridge, cached))
      .remainingTurnBudget,
    null,
  );
  assert.equal(retried, 0);
  const stale = await operate(
    job,
    { mode: "retry-verification", expectedHandoffId: "h", expectedTurnId: "old" },
    bridge,
    cached,
  );
  assert.equal(stale.code, "TURN_CHANGED");
  const retry = await operate(
    job,
    { mode: "retry-verification", expectedHandoffId: "h", expectedTurnId: "t" },
    bridge,
    cached,
  );
  assert.equal(retry.verificationPending, false);
  assert.equal(retried, 1);
});

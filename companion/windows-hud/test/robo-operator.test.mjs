import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { operatorPublication } from "../scripts/robo-operator.mjs";

const base = "a".repeat(40), tree = "b".repeat(40);
async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-op-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = { targetId: "r", agentId: "roboclaw", transport: "browser", sessionUrl: "https://team.example/chat/roboclaw/1" };
  const work = { repo: "sample/repo", issueNumber: 17, baseSha: base, baseBranch: "main", targetId: "r",
    chatKey: createHash("sha256").update(target.sessionUrl).digest("hex"), storeKey: "db", requestId: "req", handoffId: "h", turnId: "t" };
  const record = {
    session: { repoId: work.repo, targetId: "r", pinnedBaseCommitSha: base, publisherOwner: "local", lifecycleStatus: "settled",
      remoteSessionUrl: target.sessionUrl, requestId: work.requestId, handoffId: "h" },
    turn: { turnId: "t", kind: "initial", dispatchState: "settled", rawReplyText: ["```diff", "diff --git a/a b/a", "```", "```robo-tree", tree, "```"].join("\n") },
    ledger: { prState: "none" },
  };
  const result = { drafts: "empty", response: [], sends: 0, phases: [] };
  const chat = {
    async observe() { return { health: "ready", draft: result.drafts, busy: false,
      transcript: JSON.stringify({ ready: true, messages: result.response }) }; },
    async send(prompt, claim) {
      assert.equal(result.phases.at(-1), "submitting");
      assert.equal(claim(), true);
      result.sends++; result.prompt = prompt;
      if (result.drop) throw Error("connection dropped after claim");
      return "sent";
    }, async close() {},
  };
  const call = (mode = "operator-publish", opts = {}) => operatorPublication({ root, mode, work, runtime: { storeKey: "db" }, target,
    opts: { prMode: "ready", expectedHandoffId: "h", expectedTurnId: "t", confirmOperator: true, ...opts },
    recorded: (id, detail) => { assert.equal(detail.publicationLedger, true); return id === work.requestId ? record : result.managed; },
    reconstruct: async () => ({ treeSha: tree, sha: "e".repeat(40), baseSha: base, files: ["src/a.js", "tests/a.js"] }),
    write: async () => { result.phases.push(work.operatorPublication.phase); }, openChat: async () => {
      result.connections = (result.connections || 0) + 1;
      return chat;
    },
    waitBudgetMs: result.waitBudgetMs ?? 0, wait: async () => result.onWait?.() });
  return { work, call, result, record };
}

test("explicit operator sends once; uncertainty survives retries and only the marked response can report a PR", async t => {
  const { call, result, work } = await fixture(t);
  result.drop = true;
  await call();
  assert.equal(work.operatorPublication.phase, "uncertain");
  await call(); await call("operator-observe");
  assert.equal(result.sends, 1);
  assert.match(result.prompt, /draft:false/);
  assert.ok(result.prompt.includes(work.operatorPublication.treeSha));
  const key = work.operatorPublication.marker;
  const request = { role: "user", text: "Bridge-Turn: " + key };
  const answer = { role: "assistant", text: "Bridge-Reply: " + key + "\nPR-URL: https://github.com/sample/repo/pull/18" };
  result.response = [answer, request, { role: "user", text: "something else" }, answer];
  await call("operator-observe"); assert.equal(work.operatorPublication.reportedPrUrl, undefined);
  result.response = [request, { ...answer, text: answer.text.replace("/repo/", "/wrong/") }];
  await call("operator-observe"); assert.equal(work.operatorPublication.reportedPrUrl, undefined);
  result.response = [request, answer];
  await call("operator-observe"); assert.equal(work.operatorPublication.phase, "reported");
  assert.equal(work.operatorPublication.reportedPrUrl, "https://github.com/sample/repo/pull/18");
  assert.equal(work.prStatus, undefined);
});

test("an explicit matching approval and a settled source are required, even when no managed HUD record exists", async t => {
  const { call, record, result, work } = await fixture(t);
  for (const opts of [{ confirmOperator: false }, { prMode: undefined }, { expectedTurnId: "stale" }, { expectedTree: "d".repeat(40) }]) {
    await assert.rejects(call("operator-publish", opts), { code: "OPERATOR_PUBLICATION_CONFLICT" });
  }
  record.turn.dispatchState = "dispatched";
  await assert.rejects(call(), { code: "OPERATOR_PUBLICATION_CONFLICT" });
  record.turn.dispatchState = "settled";
  result.managed = { ...record, ledger: { attempted: true, prState: "none" } };
  await assert.rejects(call(), { code: "OPERATOR_PUBLICATION_CONFLICT" });
  assert.equal(result.sends, 0); assert.equal(work.operatorPublication, undefined);
});

test("a pending draft is preserved and a later explicit approval may send after the composer is empty", async t => {
  const { call, result, work } = await fixture(t);
  for (const draft of ["text", "request", "bridge_other"]) {
    result.drafts = draft; await assert.rejects(call(), /taslak/); assert.equal(result.sends, 0);
  }
  assert.equal(work.operatorPublication.phase, "prepared");
  result.drafts = "empty"; await call("operator-observe"); assert.equal(result.sends, 0);
  await call(); assert.equal(result.sends, 1); assert.equal(work.operatorPublication.phase, "sent");
});

test("only a canceled read-only commit-object predecessor permits takeover; poll the same connection for the answer", async t => {
  const { call, record, result, work } = await fixture(t);
  const old = structuredClone(record);
  old.session = { ...old.session, publisherOwner: "remote_gated", mode: "publish_unchanged", expectedTreeSha: tree,
    lifecycleStatus: "aborted", envelope: { priorEvidence: [{ sourceRef: "h/t" }] } };
  old.turn = { turnId: "closed", dispatchState: "aborted", kind: "continue",
    promptText: "Bu tur salt okunur. git cat-file commit HEAD çıktısını RADAR_COMMIT_BASE64 ile ver. Yayın yapma." };
  result.managed = old;
  old.turn.runId = "remote-dispatched";
  await assert.rejects(call(), { code: "OPERATOR_PUBLICATION_CONFLICT" }); delete old.turn.runId;
  old.ledger.attempted = true;
  await assert.rejects(call(), { code: "OPERATOR_PUBLICATION_CONFLICT" }); old.ledger.attempted = false;
  result.waitBudgetMs = 500;
  result.onWait = () => {
    const marker = work.operatorPublication.marker;
    result.response = [{ role: "user", text: "Bridge-Turn: " + marker },
      { role: "assistant", text: "Bridge-Reply: " + marker + "\nPR-URL: https://github.com/sample/repo/pull/19" }];
  };
  await call(); assert.equal(work.operatorPublication.phase, "reported"); assert.equal(result.sends, 1);
});

test("explicit manual handover copies the same prepared instruction offline and excludes automated delivery", async t => {
  const { call, result, work } = await fixture(t);
  await assert.rejects(call("operator-manual"), { code: "OPERATOR_PUBLICATION_CONFLICT" });
  result.drafts = "text"; await assert.rejects(call(), /taslak/);
  const before = result.connections;
  await assert.rejects(call("operator-manual", { confirmOperator: false }), { code: "OPERATOR_PUBLICATION_CONFLICT" });
  const { operatorPrompt } = await call("operator-manual");
  assert.equal(work.operatorPublication.phase, "manual"); assert.ok(operatorPrompt.includes("draft:false"));
  assert.equal((await call("operator-manual")).operatorPrompt, operatorPrompt);
  assert.equal(result.connections, before);
  result.drafts = "empty"; await call();
  await call("operator-observe"); assert.equal(work.operatorPublication.phase, "manual");
  assert.equal(result.sends, 0);
  const marker = work.operatorPublication.marker;
  result.response = [{ role: "user", text: "Bridge-Turn: " + marker },
    { role: "assistant", text: "Bridge-Reply: " + marker + "\nPR-URL: https://github.com/sample/repo/pull/23" }];
  await call("operator-observe"); assert.equal(work.operatorPublication.reportedPrUrl, "https://github.com/sample/repo/pull/23");
  await assert.rejects(call("operator-manual"), { code: "OPERATOR_PUBLICATION_CONFLICT" });
});

test("a claimed automated submission cannot be converted into a new manual instruction", async t => {
  const { call, result, work } = await fixture(t);
  result.drop = true; await call();
  await assert.rejects(call("operator-manual"), { code: "OPERATOR_PUBLICATION_CONFLICT" });
  // A stale prepared projection does not override the independent, non-removable submission receipt.
  work.operatorPublication.phase = "prepared";
  await assert.rejects(call("operator-manual"), { code: "OPERATOR_PUBLICATION_CONFLICT" });
  assert.equal(result.sends, 1);
});

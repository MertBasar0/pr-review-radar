import test from "node:test";
import assert from "node:assert/strict";
import { mergeSweep } from "../../../templates/pr-review-radar/workspace/scripts/watch-store.mjs";
import {
  commentRevisions,
  diffTrackedEntry,
} from "../../../templates/pr-review-radar/workspace/scripts/watch-and-vet-engine.mjs";
const repo = "openclaw/openclaw";
const entry = (number, state) => ({ repo, kind: "pr", number, state });
test("edited review on the same head causes a revision signal only once", () => {
  const comment = {
    id: "C1",
    url: "https://github.com/example/repo/pull/1#issuecomment-42",
    author: { login: "bot" },
    body: "needs proof",
    createdAt: "2025-01-01",
  };
  const snapshot = (c) => ({
    ...entry(1, "OPEN"),
    labels: [],
    commits: [],
    failingChecks: [],
    commentCount: 1,
    headRefOid: "a".repeat(40),
    commentRevisions: commentRevisions([c]),
  });
  const before = snapshot(comment),
    after = snapshot({ ...comment, body: "proof verified" });
  const changes = diffTrackedEntry(before, after, [], [], "reviewer", [], "en");
  assert.ok(changes.some((m) => m.includes("Comment edited")));
  assert.ok(after.latestExternalComment.revision);
  const next = snapshot({ ...comment, body: "proof verified" });
  assert.deepEqual(diffTrackedEntry(after, next, [], [], "reviewer", [], "en"), []);
});
test("archival and reopen preserve concurrent enroll/unenroll operations", () => {
  const old = entry(1, "OPEN"),
    removed = entry(2, "OPEN"),
    fresh = entry(3, "OPEN"),
    closed = entry(4, "CLOSED");
  const before = { tracked: [old, removed], archived: [closed], activeCandidates: [{ number: 7 }] };
  const latest = {
    ...before,
    tracked: [old, fresh],
    activeCandidates: [],
    claimedIssues: [{ number: 7 }],
  };
  const merged = mergeSweep({
    before,
    latest,
    repo,
    requested: [old, removed, closed],
    observed: [entry(1, "MERGED"), removed, entry(4, "OPEN")],
    candidates: [{ number: 7 }],
    examined: [],
    started: "2026-11-24",
  });
  assert.deepEqual(merged.tracked.map((x) => x.number).sort(), [3, 4]);
  assert.deepEqual(
    merged.archived.map((x) => x.number),
    [1],
  );
  assert.deepEqual(merged.activeCandidates, []);
  assert.equal(mergeSweep({ latest: merged, started: "2026-11-23" }), null);
});

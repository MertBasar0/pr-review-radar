import test from "node:test";
import assert from "node:assert/strict";
import { observeTurn } from "../scripts/handoff-session-worker.mjs";

const identity = { handoffId: "h", turnId: "t" };
const running = {
  ...identity,
  lifecycleStatus: "running",
  orchestratorDirective: { action: "POLL_ATTACH" },
};
const done = {
  ...identity,
  lifecycleStatus: "settled",
  orchestratorDirective: { action: "WAIT" },
  rawReplyText: "Result from this turn",
};
const deadline = () => Date.now() + 60_000;
const wait = async () => {};

test("poll transport loss can recover the exact checkpoint without sending another turn", async () => {
  const events = [];
  const bridge = {
    attachHandoff: async (args) => {
      events.push(["attach", args]);
      throw Error("Connection lost");
    },
    inspectHandoff: async (args) => {
      events.push(["inspect", args]);
      return { ...done, verificationPending: true };
    },
  };
  const result = await observeTurn(bridge, "h", "t", deadline(), wait);
  assert.equal(result.rawReplyText, done.rawReplyText);
  assert.equal(result.verificationPending, true);
  assert.deepEqual(
    events.map((e) => e[0]),
    ["attach", "inspect"],
  );
  assert.ok(events.every(([, args]) => args.handoffId === "h" && args.expectedTurnId === "t"));
});
test("an in-flight exact turn retries once and accepts a later attach", async () => {
  let attempts = 0,
    reads = 0;
  const bridge = {
    attachHandoff: async () => {
      if (++attempts === 1) throw Error("Timeout");
      return done;
    },
    inspectHandoff: async () => {
      reads++;
      return running;
    },
  };
  assert.equal(await observeTurn(bridge, "h", "t", deadline(), wait), done);
  assert.equal(attempts, 2);
  assert.equal(reads, 1);
});
test("unavailable observations are bounded; unrelated results and stale contracts are never substituted", async () => {
  let attempts = 0,
    reads = 0;
  const bridge = {
    attachHandoff: async () => {
      attempts++;
      throw Error("Transport down");
    },
    inspectHandoff: async () => {
      reads++;
      return running;
    },
  };
  await assert.rejects(observeTurn(bridge, "h", "t", deadline(), wait), {
    code: "MONITOR_UNAVAILABLE",
  });
  assert.equal(attempts, 3);
  assert.equal(reads, 3);
  bridge.inspectHandoff = async () => ({ ...done, turnId: "another-turn" });
  await assert.rejects(observeTurn(bridge, "h", "t", deadline(), wait), { code: "TURN_CHANGED" });
  bridge.attachHandoff = async () => {
    throw Object.assign(Error("Selection changed"), { code: "INVALID_CONTRACT_CONFLICT" });
  };
  bridge.inspectHandoff = async () => assert.fail("No stale local fallback");
  await assert.rejects(observeTurn(bridge, "h", "t", deadline(), wait), {
    code: "INVALID_CONTRACT_CONFLICT",
  });
});

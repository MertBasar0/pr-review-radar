import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  withStateLock,
  readState,
} from "../../../templates/pr-review-radar/workspace/scripts/watch-store.mjs";
import { atomicRecord } from "../scripts/state-files.mjs";
import { repairCompanionBindings } from "../../../templates/pr-review-radar/workspace/scripts/watch-and-vet-engine.mjs";

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "radar-watch-lock-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 4 }));
  return path.join(dir, "watch-state.json");
}

test("the standalone HUD and installable template use identical ticket and atomic write semantics", async () => {
  const hud = new URL("../scripts/state-files.mjs", import.meta.url);
  const template = new URL(
    "../../../templates/pr-review-radar/workspace/scripts/state-files.mjs",
    import.meta.url,
  );
  assert.equal(await fs.readFile(hud, "utf8"), await fs.readFile(template, "utf8"));
});
test("concurrent watch transactions serialize after foreign and pre-upgrade crashes", async (t) => {
  const file = await setup(t),
    old = new Date(Date.now() - 30 * 60_000);
  const legacy = file + ".write-lock",
    ticket = path.join(file + ".writers", "abandoned.json");
  await atomicRecord(legacy, { platform: "elsewhere", host: "offline", pid: 4242 });
  await fs.mkdir(legacy + ".reclaim");
  await fs.utimes(legacy, old, old);
  await atomicRecord(ticket, { host: "other/kernel", ticket: 1, pid: 4242 });
  await fs.utimes(ticket, old, old);
  await Promise.all(
    Array.from({ length: 6 }, () =>
      withStateLock(file, async () => {
        const value = (await readState(file)) || 0;
        await delay(10);
        await atomicRecord(file, value + 1);
      }),
    ),
  );
  assert.equal(await readState(file), 6);
});
test("an active pre-upgrade writer is respected", async (t) => {
  const file = await setup(t);
  await atomicRecord(file + ".write-lock", {
    platform: process.platform,
    host: os.hostname(),
    pid: process.pid,
  });
  await assert.rejects(
    withStateLock(file, () => assert.fail()),
    /Previous watch writer/,
  );
});

test("standalone sweep skips companion, installed sweep includes independent errors", async (t) => {
  const file = await setup(t),
    root = path.dirname(file);
  await fs.mkdir(path.join(root, "state", "handoffs"), { recursive: true });
  assert.deepEqual(
    await repairCompanionBindings("org/repo", "config.json", root, () => assert.fail()),
    { repaired: [], errors: [] },
  );
  await fs.mkdir(path.join(root, "scripts"));
  await fs.writeFile(path.join(root, "scripts", "handoff-launcher.mjs"), "");
  const returned = {
    repaired: [{ issueNumber: 1, prNumber: 3 }],
    errors: [{ issueNumber: 2, code: "AMBIGUOUS_PR", message: "ambiguous" }],
  };
  const actual = await repairCompanionBindings(
    "org/repo",
    "config.json",
    root,
    async (_file, args) => {
      assert.ok(args.includes("repair-bindings"));
      assert.ok(args.includes("org/repo"));
      return { stdout: JSON.stringify(returned) };
    },
  );
  assert.deepEqual(actual, returned);
});

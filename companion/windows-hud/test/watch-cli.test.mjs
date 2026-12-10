import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";

const run = promisify(execFile);
const watch = fileURLToPath(
  new URL(
    "../../../templates/pr-review-radar/workspace/scripts/watch-and-vet-engine.mjs",
    import.meta.url,
  ),
);
const preload = new URL("./fixtures/watch-cli-preload.mjs", import.meta.url).href;

test("slow CLI sweep preserves concurrent track and untrack, and an incomplete response cannot reopen a closed issue", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-watch-command-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const state = path.join(root, "state"),
    repo = "org/base",
    file = path.join(state, "watch-state.json");
  await fs.mkdir(state);
  await fs.writeFile(
    path.join(state, "config.json"),
    JSON.stringify({ watch: { repo, vetCandidates: false } }),
  );
  const archived = {
    repo,
    kind: "issue",
    number: 99,
    state: "CLOSED",
    verifiedAt: "2020-01-01T00:00:00.000Z",
    title: "Known closed",
  };
  await fs.writeFile(
    file,
    JSON.stringify({
      version: 2,
      repo,
      tracked: [11, 22].map((number) => ({ repo, kind: "issue", number })),
      archived: [archived],
    }),
  );
  async function cli(args) {
    const { stdout } = await run(
      process.execPath,
      ["--import", preload, watch, "--repo", repo, "--json", ...args],
      {
        env: { ...process.env, OPENCLAW_RADAR_WORKSPACE: root },
        timeout: 20_000,
        windowsHide: true,
      },
    );
    return JSON.parse(stdout);
  }
  const sweeping = cli(["--mode", "sweep"]).catch((error) => ({ executionFailure: error }));
  try {
    const deadline = Date.now() + 8_000;
    for (;;) {
      try {
        await fs.access(path.join(root, "sweep-entered"));
        break;
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      assert.ok(
        Date.now() < deadline,
        "sweep read its input and entered the read-only GitHub fixture",
      );
      await delay(10);
    }
    const commands = await Promise.all([
      cli(["--mode", "track", "--track", "issue:33"]),
      cli(["--mode", "untrack", "--untrack", "issue:22"]),
    ]);
    assert.equal(
      commands.every((c) => c.ok),
      true,
    );
  } finally {
    await fs.writeFile(path.join(root, "release-sweep"), "");
  }
  const report = await sweeping;
  if (report.executionFailure) throw report.executionFailure;
  assert.equal(report.ok, false);
  assert.ok(
    report.errors.some((e) => e.includes("#99") && e.includes("Incomplete issue response")),
  );
  const final = JSON.parse(await fs.readFile(file, "utf8"));
  for (const output of [report, final]) {
    assert.deepEqual(
      output.tracked.map((r) => r.number).sort((a, b) => a - b),
      [11, 33],
    );
    assert.deepEqual(output.archived, [archived]);
  }
  assert.ok(final.untracked.includes("org/base#issue#22"));
  assert.deepEqual((await fs.readFile(path.join(root, "reads.txt"), "utf8")).trim().split("\n"), [
    "11",
    "22",
    "99",
  ]);
});

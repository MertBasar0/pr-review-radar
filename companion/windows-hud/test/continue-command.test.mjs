import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { atomicRecord, readRecord } from "../scripts/state-files.mjs";

for (const failure of [false, true])
  test(
    failure
      ? "worker start failure restores the original agent phase"
      : "worker receives an immutable copy of the dialog instruction",
    async (t) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-continue-"));
      t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }));
      const dir = path.join(root, "state", "handoffs"),
        sessionFile = path.join(dir, "session-issue-1.json");
      const s = {
        repo: "org/base",
        issueNumber: 1,
        requestId: "r",
        handoffId: "h",
        turnId: "t",
        turnNumber: 8,
        remainingTurnBudget: 0,
        maxTurns: 8,
        phase: "published",
        prNumber: 4,
        targetId: "test",
      };
      await atomicRecord(sessionFile, s);
      await atomicRecord(path.join(root, "state", "hud-prefs.json"), { lang: "tr" });
      await atomicRecord(path.join(dir, "job-issue-1.json"), {
        repo: s.repo,
        issueNumber: 1,
        envelope: { requestId: "r" },
      });
      const prompt = path.join(root, "hud-input.tmp");
      await fs.writeFile(prompt, "Handle the review");
      const launcher = fileURLToPath(new URL("../scripts/handoff-launcher.mjs", import.meta.url));
      const stub = new URL("./fixtures/continue-cli-preload.mjs", import.meta.url).href;
      const run = spawnSync(
        process.execPath,
        [
          "--import",
          stub,
          launcher,
          "--mode",
          "continue",
          "--issue",
          "1",
          "--repo",
          "org/base",
          "--prompt-file",
          prompt,
          "--expected-handoff-id",
          "h",
          "--expected-request-id",
          "r",
          "--expected-turn-id",
          "t",
        ],
        {
          env: {
            ...process.env,
            OPENCLAW_RADAR_WORKSPACE: root,
            PR_REVIEW_RADAR_HUD_LANG: "",
            TEST_DIALOG_PROMPT: prompt,
            SPAWN_FAIL: failure ? "1" : "0",
          },
          encoding: "utf8",
          timeout: 10000,
        },
      );
      const result = JSON.parse(run.stdout);
      assert.equal(result.ok, !failure, run.stdout + run.stderr);
      assert.equal((await readRecord(sessionFile)).prNumber, 4);
      if (failure) {
        assert.equal(result.code, "WORKER_NOT_STARTED");
        assert.equal((await readRecord(sessionFile)).phase, "published");
      } else {
        const capture = await readRecord(path.join(root, "captured.json"));
        assert.match(capture.body, /full reply to the operator in Turkish/);
        assert.ok(capture.body.endsWith("\n\nHandle the review"));
        assert.notEqual(capture.snapshot, prompt);
        assert.equal(await fs.readFile(capture.snapshot, "utf8"), capture.body);
      }
    },
  );

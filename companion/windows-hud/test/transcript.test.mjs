import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {
  approvedTranscript,
  prepareTranscript,
  renderSessionTranscript,
} from "../scripts/transcript.mjs";

test("publishing uses the exact redacted preview bound to this handoff and commit", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-transcript-"));
  t.after(() => fs.rm(root, { force: true, recursive: true }));
  const session = {
    repo: "org/repo",
    issueNumber: 21,
    requestId: "r",
    handoffId: "hoff_id",
    turnId: "t",
    headSha: "a".repeat(40),
  };
  let markdown = "Review <details> & evidence";
  const calls = [];
  const render = () =>
    renderSessionTranscript(
      session,
      root,
      async (x) => x,
      async (bin, args) => {
        calls.push(args);
        return {
          stdout:
            args.at(-1) === session.handoffId
              ? JSON.stringify([{ reasons: ["hoff_id"], file: "/tmp/input" }])
              : markdown,
        };
      },
    );
  const p = await prepareTranscript(root, session, render);
  assert.match(await fs.readFile(p.previewPath, "utf8"), /Review &lt;details&gt; &amp; evidence/);
  markdown = "Later session activity";
  assert.equal(
    await approvedTranscript(root, session, p.approvalHash),
    "Review <details> & evidence",
  );
  assert.equal(calls.length, 2);
  await assert.rejects(approvedTranscript(root, { ...session, turnId: "another" }, p.approvalHash));
  await assert.rejects(approvedTranscript(root, session, ""));
  await assert.rejects(
    renderSessionTranscript(
      session,
      root,
      async (x) => x,
      async () => ({ stdout: '[{"file":"1"},{"file":"2"}]' }),
    ),
  );
});

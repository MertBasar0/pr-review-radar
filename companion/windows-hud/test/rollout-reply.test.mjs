import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { extractTurnReply } from "../scripts/rollout-reply.mjs";

const session = {
  repo: "org/base",
  issueNumber: 42,
  requestId: "r",
  handoffId: "h",
  turnId: "bridge-turn",
  turnNumber: 7,
  runId: "run",
};
const sessionMeta = { type: "session_meta", payload: { id: "codex-session" } };
const row = (type, payload) => ({ type, timestamp: "2026-01-01T00:00:00Z", payload });
const user = (text) =>
  row("response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
const workingDir = "[Working directory: /worktrees/issue-42]\n\n";
const initial =
  "# Fix #42: issue title\n\nHandoff-ID: `h` | Request-ID: `r` | Mode: `implement`\n\n## Outcome\nFix it\n\n## Pinned Git & Capability Contract\n- Repository: `org/base`\n- Pinned Base Commit SHA: `a`";
const target = "## Handoff Follow-up (Handoff-ID: `h`, Turn 7)\n\nPlease report.";
const started = (id) => row("event_msg", { type: "task_started", turn_id: id });
const complete = (id, text) =>
  row("event_msg", { type: "task_complete", turn_id: id, last_agent_message: text });
const final = (text, phase = "final_answer") =>
  row("response_item", {
    type: "message",
    role: "assistant",
    phase,
    content: [{ type: "output_text", text }],
  });
const original = "Full answer.\n\nFollowing paragraph.\n";
const prefix = [
  sessionMeta,
  user(workingDir + initial),
  started("codex-turn"),
  user(workingDir + target),
];
const valid = [
  ...prefix,
  final("Working", "commentary"),
  final(original),
  complete("codex-turn", original),
];

test("matches the generated user message and the paired Codex completion without changing the answer", async () => {
  const prior = [
    started("other"),
    user("Quoted from yesterday:\n" + target),
    complete("other", "wrong answer"),
  ];
  const rows = [
    sessionMeta,
    ...prior,
    ...valid.slice(1),
    started("later"),
    complete("later", "later answer"),
  ];
  const result = await extractTurnReply(
    rows.map((x) => JSON.stringify(x)),
    session,
  );
  assert.equal(result.rawReplyText, original);
  assert.equal(result.source.sessionId, "codex-session");
  assert.equal(result.source.turnId, "codex-turn");
  assert.equal(result.turnId, "bridge-turn");
  assert.equal(result.runId, "run");
});
test("only a unique final_answer can substitute for a missing last_agent_message", async () => {
  assert.equal(
    (await extractTurnReply([...prefix, final(original), complete("codex-turn", null)], session))
      .rawReplyText,
    original,
  );
  assert.equal(
    (await extractTurnReply([...prefix, complete("codex-turn", original)], session)).rawReplyText,
    original,
  );
  await assert.rejects(
    extractTurnReply(
      [...prefix, final("progress", "commentary"), complete("codex-turn", null)],
      session,
    ),
    { code: "NO_FINAL_REPLY" },
  );
  await assert.rejects(
    extractTurnReply([...prefix, final(original), complete("codex-turn", "mismatch")], session),
    { code: "CONFLICTING_REPLIES" },
  );
  await assert.rejects(
    extractTurnReply(
      [...prefix, final("first"), final("second"), complete("codex-turn", null)],
      session,
    ),
    { code: "AMBIGUOUS_FINAL" },
  );
});
test("rejects quoted handoffs, ambiguous replays, wrong scope, and incomplete or cancelled turns", async () => {
  for (const fake of [
    user("Quoted:\n" + target),
    user("```\n" + target + "\n```"),
    final(target),
    row("response_item", { type: "function_call_output", output: target }),
    row("event_msg", { type: "user_message", message: target }),
  ]) {
    await assert.rejects(
      extractTurnReply([...prefix.slice(0, -1), fake, complete("codex-turn", "stale")], session),
      { code: "TURN_NOT_FOUND" },
    );
  }
  await assert.rejects(
    extractTurnReply(
      [...valid, started("rerun"), user(target), complete("rerun", original)],
      session,
    ),
    { code: "AMBIGUOUS_TURN" },
  );
  await assert.rejects(extractTurnReply([...prefix, complete("wrong", original)], session), {
    code: "COMPLETION_TURN_MISMATCH",
  });
  await assert.rejects(extractTurnReply([...prefix, final(original)], session), {
    code: "TURN_INCOMPLETE",
  });
  await assert.rejects(
    extractTurnReply(
      [
        ...prefix,
        row("event_msg", { type: "turn_aborted", turn_id: "codex-turn" }),
        complete("codex-turn", original),
      ],
      session,
    ),
    { code: "TURN_ABORTED" },
  );
  for (const changed of [{ repo: "org/another" }, { issueNumber: 4 }, { requestId: "other" }]) {
    await assert.rejects(extractTurnReply(valid, { ...session, ...changed }), {
      code: "ROLLOUT_SCOPE_MISMATCH",
    });
  }
});
test("a clipped rollout needs an independently selected exact session ID", async () => {
  const withoutEnvelope = [sessionMeta, ...valid.slice(2)];
  await assert.rejects(extractTurnReply(withoutEnvelope, session), {
    code: "MISSING_INITIAL_ENVELOPE",
  });
  await assert.rejects(
    extractTurnReply(withoutEnvelope, { ...session, expectedRolloutSessionId: "another" }),
    { code: "ROLLOUT_SESSION_MISMATCH" },
  );
  assert.equal(
    (
      await extractTurnReply(withoutEnvelope, {
        ...session,
        expectedRolloutSessionId: "codex-session",
      })
    ).rawReplyText,
    original,
  );
});
test("CLI writes a new archive without modifying the selected session or any existing output", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "radar-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL("../scripts/rollout-reply.mjs", import.meta.url));
  const file = path.join(dir, "rollout.jsonl"),
    state = path.join(dir, "session.json"),
    out = path.join(dir, "reply.json");
  const body = JSON.stringify(session);
  await writeFile(file, valid.map((x) => JSON.stringify(x)).join("\n"));
  await writeFile(state, body);
  const run = (...args) =>
    promisify(execFile)(process.execPath, [cli, "--rollout", file, "--session", state, ...args]);
  assert.equal(JSON.parse((await run()).stdout).rawReplyText, original);
  await run("--output", out);
  const archive = await readFile(out, "utf8");
  assert.equal(JSON.parse(archive).rawReplyText, original);
  await assert.rejects(run("--output", out));
  await assert.rejects(run("--output", state));
  assert.equal(await readFile(out, "utf8"), archive);
  assert.equal(await readFile(state, "utf8"), body);
});

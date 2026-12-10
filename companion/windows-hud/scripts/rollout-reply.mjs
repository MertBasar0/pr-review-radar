import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, link, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

function refuse(code) {
  throw Object.assign(new Error(code), { code });
}

function userPrompt(p) {
  if (p.type !== "message" || p.role !== "user" || p.content?.length !== 1) return null;
  const part = p.content[0];
  if (part.type !== "input_text" || typeof part.text !== "string") return null;
  // ACP prepends this single line. Keep all other prefixes (including quotes,
  // code fences, compaction summaries and forwarded messages) in place.
  return part.text.replace(/\r\n/g, "\n").replace(/^\[Working directory: [^\r\n\]]+\]\n\n/, "");
}

function validateInitial(prompt, session) {
  const match =
    /^# ([^\n]+)\n\nHandoff-ID: `([^`\n]+)` \| Request-ID: `([^`\n]+)` \| Mode: `[^`\n]+`\n\n## Outcome\n/.exec(
      prompt,
    );
  if (!match || match[2] !== session.handoffId) return false;
  const repository = /\n## Pinned Git & Capability Contract\n- Repository: `([^`\n]+)`\n/.exec(
    prompt,
  );
  const issue = new RegExp("#" + session.issueNumber + "(?![0-9])");
  if (
    !issue.test(match[1]) ||
    match[3] !== session.requestId ||
    repository?.[1].toLowerCase() !== session.repo.toLowerCase()
  )
    refuse("ROLLOUT_SCOPE_MISMATCH");
  return true;
}

/** Extract a single completed Codex turn; never call the agent, Git or the bridge. */
export async function extractTurnReply(lines, session) {
  if (
    !session ||
    !Number.isSafeInteger(session.issueNumber) ||
    session.issueNumber < 1 ||
    !Number.isSafeInteger(session.turnNumber) ||
    session.turnNumber < 2 ||
    !/^[\w.-]+\/[\w.-]+$/.test(session.repo || "") ||
    ![session.handoffId, session.requestId, session.turnId].every(
      (x) => typeof x === "string" && x.trim(),
    )
  ) {
    refuse("MISSING_TURN_IDENTITY");
  }
  const heading =
    "## Handoff Follow-up (Handoff-ID: `" +
    session.handoffId +
    "`, Turn " +
    session.turnNumber +
    ")";
  let sessionId,
    scopeVerified = false,
    found = false,
    active,
    completed;
  for await (const line of lines) {
    if (typeof line === "string" && !line.trim()) continue;
    const record = typeof line === "string" ? JSON.parse(line.replace(/^\uFEFF/, "")) : line;
    const p = record?.payload;
    if (!p) continue;
    if (record.type === "session_meta") {
      if (!p.id || (sessionId && sessionId !== p.id)) refuse("ROLLOUT_SESSION_CHANGED");
      sessionId = p.id;
    } else if (record.type === "event_msg" && p.type === "task_started") {
      if (active?.selected || (completed && p.turn_id === completed.turnId))
        refuse("AMBIGUOUS_TURN");
      active = { id: p.turn_id };
    } else if (record.type === "response_item") {
      const prompt = userPrompt(p);
      if (prompt !== null) {
        if (validateInitial(prompt, session)) {
          if (found) refuse("LATE_INITIAL_ENVELOPE");
          scopeVerified = true;
        }
        const firstLine = prompt.split("\n", 1)[0];
        if (firstLine === heading) {
          if (!active?.id || active.selected || found || active.hasBridgePrompt)
            refuse("AMBIGUOUS_TURN");
          found = true;
          active.selected = true;
        } else if (
          active &&
          /^## (?:Handoff Follow-up|Stage-2 Managed Publish Authorization) \(Handoff-ID: /.test(
            firstLine,
          )
        ) {
          if (active.selected) refuse("AMBIGUOUS_TURN");
          active.hasBridgePrompt = true;
        }
      } else if (
        active?.selected &&
        p.type === "message" &&
        p.role === "assistant" &&
        p.phase === "final_answer"
      ) {
        const text = (p.content || [])
          .filter((c) => c.type === "output_text")
          .map((c) => c.text)
          .join("");
        if (active.final !== undefined || typeof text !== "string" || !text.trim())
          refuse("AMBIGUOUS_FINAL");
        active.final = text;
      }
    } else if (record.type === "event_msg" && p.type === "task_complete") {
      if (completed && completed.turnId === p.turn_id) refuse("AMBIGUOUS_COMPLETION");
      if (active?.selected) {
        if (active.id !== p.turn_id) refuse("COMPLETION_TURN_MISMATCH");
        const reported =
          typeof p.last_agent_message === "string" && p.last_agent_message.trim()
            ? p.last_agent_message
            : null;
        if (reported && active.final && reported !== active.final) refuse("CONFLICTING_REPLIES");
        const rawReplyText = reported || active.final;
        if (!rawReplyText) refuse("NO_FINAL_REPLY");
        completed = { turnId: p.turn_id, completedAt: record.timestamp || null, rawReplyText };
      }
      if (active?.id === p.turn_id) active = null;
    } else if (
      record.type === "event_msg" &&
      p.type === "turn_aborted" &&
      active?.id === p.turn_id
    ) {
      if (active.selected) refuse("TURN_ABORTED");
      active = null;
    }
  }
  if (
    !sessionId ||
    (session.expectedRolloutSessionId && sessionId !== session.expectedRolloutSessionId)
  )
    refuse("ROLLOUT_SESSION_MISMATCH");
  if (!scopeVerified && !session.expectedRolloutSessionId) refuse("MISSING_INITIAL_ENVELOPE");
  if (!found || !completed) refuse(found ? "TURN_INCOMPLETE" : "TURN_NOT_FOUND");
  return {
    version: 1,
    repo: session.repo,
    issueNumber: session.issueNumber,
    requestId: session.requestId,
    handoffId: session.handoffId,
    turnId: session.turnId,
    turnNumber: session.turnNumber,
    runId: session.runId || null,
    headSha: session.headSha || null,
    rawReplyText: completed.rawReplyText,
    source: {
      kind: "codex_rollout",
      sessionId,
      turnId: completed.turnId,
      completedAt: completed.completedAt,
      sha256: createHash("sha256").update(completed.rawReplyText).digest("hex"),
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({
      options: {
        rollout: { type: "string" },
        session: { type: "string" },
        output: { type: "string" },
        "expected-session-id": { type: "string" },
      },
    });
    if (!values.rollout || !values.session) refuse("ROLLOUT_AND_SESSION_REQUIRED");
    const session = JSON.parse((await readFile(values.session, "utf8")).replace(/^\uFEFF/, ""));
    const stream = values.rollout === "-" ? process.stdin : createReadStream(values.rollout, { encoding: "utf8" });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    let result;
    try {
      result = await extractTurnReply(lines, {
        ...session,
        expectedRolloutSessionId: values["expected-session-id"],
      });
    } finally {
      lines.close();
      stream.destroy();
    }
    if (values.output) {
      const file = path.resolve(values.output);
      if ([values.session, values.rollout].some((f) => path.relative(file, path.resolve(f)) === ""))
        refuse("OUTPUT_IS_INPUT");
      // Never overwrite an input, existing archive, job, or mutable session record.
      const tmp = file + "." + randomUUID() + ".tmp";
      try {
        await writeFile(tmp, JSON.stringify(result, null, 2) + "\n", { flag: "wx", mode: 0o600 });
        try {
          await link(tmp, file);
        } catch (error) {
          if (!["EPERM", "EOPNOTSUPP", "ENOTSUP", "EXDEV"].includes(error.code)) throw error;
          await copyFile(tmp, file, constants.COPYFILE_EXCL);
        }
      } finally {
        await rm(tmp, { force: true });
      }
    } else {
      process.stdout.write(JSON.stringify(result) + "\n");
    }
  } catch (err) {
    process.stderr.write(JSON.stringify({ ok: false, code: err.code || "INVALID_ROLLOUT" }) + "\n");
    process.exitCode = 1;
  }
}

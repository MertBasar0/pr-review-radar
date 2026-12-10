import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { atomicRecord, readRecord } from "./handoff-store.mjs";

function identity(session) {
  if (
    !session?.repo ||
    !session.issueNumber ||
    !session.handoffId ||
    !session.requestId ||
    !session.headSha
  ) {
    throw Error("Önce oturum ve aday commit doğrulanmalı.");
  }
  return [
    session.repo.toLowerCase(),
    session.issueNumber,
    session.requestId,
    session.handoffId,
    session.turnId || null,
    session.headSha,
  ];
}
const digest = (scope, markdown) =>
  createHash("sha256")
    .update(JSON.stringify([scope, markdown]))
    .digest("hex");
const escapeHtml = (text) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export async function prepareTranscript(dir, session, render) {
  const scope = identity(session);
  const markdown = await render();
  if (!markdown?.trim() || markdown.length > 63000)
    throw Error("Arındırılmış kayıt boş veya GitHub sınırını aşıyor.");
  const approvalHash = digest(scope, markdown);
  const folder = path.join(dir, "transcripts");
  const stem = path.join(folder, approvalHash);
  await atomicRecord(stem + ".json", { scope, markdown });
  const previewPath = stem + ".html";
  await fs.writeFile(
    previewPath,
    '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'"><title>Agent Transcript</title><style>body{max-width:80ch;margin:2em auto;padding:0 1em}pre{white-space:pre-wrap;overflow-wrap:anywhere}</style><h1>Agent Transcript</h1><pre>' +
      escapeHtml(markdown) +
      "</pre>",
  );
  return { ok: true, issueNumber: session.issueNumber, previewPath, approvalHash };
}

export async function approvedTranscript(dir, session, hash) {
  if (!/^[a-f0-9]{64}$/.test(hash || ""))
    throw Error("Oturum kaydını eklemek için önce önizlemeyi açın.");
  const scope = identity(session);
  const frozen = await readRecord(path.join(dir, "transcripts", hash + ".json"));
  if (
    !frozen ||
    JSON.stringify(scope) !== JSON.stringify(frozen.scope) ||
    digest(scope, frozen.markdown) !== hash
  ) {
    throw Error("Oturum kaydı veya aday commit değişti. Önizlemeyi yeniden açın.");
  }
  return frozen.markdown;
}

export async function renderSessionTranscript(session, repoPath, toWslPath, execute) {
  const paths = [await toWslPath(repoPath), await toWslPath(path.dirname(path.resolve(repoPath)))];
  const prelude =
    'export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:$PATH"; for root in "$1" "$2" "$HOME"; do tool="$root/.agents/skills/agent-transcript/scripts/agent-transcript"; [ ! -x "$tool" ] || break; done; [ -x "$tool" ] || exit 2; shift 2; ';
  const wsl = (script, ...args) =>
    execute("wsl.exe", ["-e", "bash", "-lc", prelude + script, "radar", ...paths, ...args], {
      timeout: 35000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
  const { stdout } = await wsl(
    'exec "$tool" find --root "$HOME/.codex" --root "$HOME/.ocm/envs/daily/.openclaw" --since-days 30 --query "$1" --limit 2',
    session.handoffId,
  );
  const entries = JSON.parse(stdout);
  if (
    entries.length !== 1 ||
    !entries[0]?.reasons?.includes(session.handoffId.toLowerCase()) ||
    !entries[0].file
  ) {
    throw Error("Handoff kimliğiyle eşleşen tek bir oturum kaydı bulunamadı.");
  }
  return (await wsl('exec "$tool" render --session "$1"', entries[0].file)).stdout;
}

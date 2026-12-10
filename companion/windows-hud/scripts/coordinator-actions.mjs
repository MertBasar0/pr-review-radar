#!/usr/bin/env node
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";
import { acquireIssueLock, atomicRecord } from "./handoff-store.mjs";
import { discardFollowup, fetchLocalPr, saveFollowup } from "./local-followups.mjs";
import { checkedWorktree } from "./publication.mjs";
import { assertWorkWritable } from "./work-identity.mjs";

const exec = promisify(execFile);
const script = fileURLToPath(import.meta.url);
const sha = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const sameRepo = (a, b) =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const kinds = new Set(["pr_comment", "issue_comment", "rereview", "pr_body"]);
const read = async (f) => JSON.parse((await fs.readFile(f, "utf8")).replace(/^\uFEFF/, ""));
function stop(code, message) {
  throw Object.assign(new Error(message), { code });
}

async function optional(f) {
  try {
    return await read(f);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    return null;
  }
}
async function createOnce(f, data) {
  // Link a finished immutable record. Other readers never observe a partial JSON file.
  const tmp = f + "." + randomUUID() + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(data), "utf8");
  try {
    await fs.link(tmp, f);
    return true;
  } catch (e) {
    if (e.code === "EEXIST") return false;
    throw e;
  } finally {
    await fs.rm(tmp, { force: true });
  }
}
function githubClient() {
  let transport = "gh";
  async function call(bin, args) {
    let argv = args;
    if (bin === "wsl.exe") {
      argv = [
        "-e",
        "gh",
        ...args.map((v, i) =>
          args[i - 1] === "--input"
            ? path
                .resolve(v)
                .replace(/^([a-z]):[\\/]/i, (_, d) => "/mnt/" + d.toLowerCase() + "/")
                .replaceAll("\\", "/")
            : v,
        ),
      ];
    }
    const { stdout } = await exec(bin, argv, {
      timeout: 45_000,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout.trim();
  }
  return async (args) => {
    try {
      return await call(transport, args);
    } catch (e) {
      if (process.platform !== "win32" || transport !== "gh" || args.includes("--method")) throw e;
      const result = await call("wsl.exe", args);
      transport = "wsl.exe";
      return result;
    }
  };
}
function validBody(raw) {
  const body = String(raw ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!body || body.length > 63000)
    stop("INVALID_BODY", "The approved text must contain 1–63000 characters.");
  if (
    /<!--\s*prr:|^\s*(Co-Authored-By:|Generated (by|with) )|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:gh[pousr]_|github_pat_|sk-proj-)[A-Za-z0-9_]{12,}|\b[A-Z]:\\Users\\|\/(?:home|Users)\/[^/\s]+\/|(?:^|\s)(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/im.test(
      body,
    )
  ) {
    stop(
      "REVIEW_TEXT",
      "Review and remove the local path, private address, credential, attribution line or internal marker.",
    );
  }
  return body;
}
function normalizeTarget(input, ctx, kind) {
  if (!kinds.has(kind)) stop("INVALID_KIND", "Unsupported publication kind.");
  const m = /^(?:([a-z0-9_.-]+\/[a-z0-9_.-]+)#)?([1-9]\d*)$/i.exec(String(input));
  const n = Number(m?.[2]);
  if (
    !m ||
    (m[1] && !sameRepo(m[1], ctx.repo)) ||
    n !== Number(kind === "issue_comment" ? ctx.issue : ctx.session.prNumber)
  ) {
    stop("WRONG_TARGET", "The destination is not this work item's issue or confirmed PR.");
  }
  return n;
}
async function loadContext(root, options) {
  const issue = Number(options.issue),
    repo = options.repo;
  if (!Number.isSafeInteger(issue) || issue < 1 || !/^[\w.-]+\/[\w.-]+$/.test(repo || ""))
    stop("BAD_INPUT", "Select a repository and issue.");
  const dir = path.join(root, "state", "handoffs");
  const session = await read(path.join(dir, "session-issue-" + issue + ".json"));
  if (!sameRepo(session.repo, repo) || Number(session.issueNumber) !== issue || !session.handoffId)
    stop("SESSION_CHANGED", "The selected issue has a different session.");
  const scope = sha([repo.toLowerCase(), issue, session.handoffId, session.turnId ?? null]);
  return {
    root,
    dir,
    issue,
    repo,
    session,
    scope,
    draftsDir: path.join(dir, "publications", scope),
  };
}
async function getReply(ctx) {
  const relative = ctx.session.replyFile;
  if (!relative) return null;
  const file = path.resolve(ctx.root, relative);
  const replyRoot = path.join(ctx.dir, "turns");
  const rel = path.relative(replyRoot, file);
  if (rel.startsWith("..") || path.isAbsolute(rel))
    stop("BAD_REPLY", "Reply is outside the turn directory.");
  const reply = await read(file);
  if (
    !sameRepo(reply.repo, ctx.repo) ||
    reply.issueNumber !== ctx.issue ||
    reply.handoffId !== ctx.session.handoffId ||
    !ctx.session.turnId ||
    reply.turnId !== ctx.session.turnId
  )
    stop("STALE_REPLY", "This reply is for another turn.");
  return reply;
}
export function readDrafts(reply, ctx) {
  if (!reply) return [];
  let entries = reply.reported?.publications;
  if (!Array.isArray(entries)) {
    const pattern = /[\x60]{3}handoff-result\s*([\s\S]*?)[\x60]{3}/gi;
    const matches = [...String(reply.rawReplyText || "").matchAll(pattern)];
    try {
      entries = JSON.parse(matches.at(-1)?.[1] || "{}").publications;
    } catch {
      entries = [];
    }
  }
  const result = [];
  const seen = new Set();
  for (const item of Array.isArray(entries) ? entries.slice(0, 32) : []) {
    if (!item || typeof item.body !== "string" || !item.body.trim()) continue;
    let target;
    try {
      target = normalizeTarget(item.target, ctx, item.kind);
    } catch {
      continue;
    }
    const id = sha([ctx.scope, item.kind, target, item.body]);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push({
      id,
      kind: item.kind,
      target,
      displayTarget: ctx.repo + "#" + target,
      body: item.body,
      headSha: reply.headSha || null,
    });
  }
  return result;
}
async function currentTarget(ctx, kind, target, gh) {
  const endpoint = "repos/" + ctx.repo;
  if (kind === "issue_comment") {
    const issue = JSON.parse(await gh(["api", endpoint + "/issues/" + target]));
    if (issue.number !== target || issue.pull_request || issue.state !== "open")
      stop("TARGET_CHANGED", "This issue is no longer open.");
  }
  if (!ctx.session.prNumber && kind === "issue_comment") return { headSha: null };
  const n = Number(ctx.session.prNumber);
  const pr = JSON.parse(await gh(["api", endpoint + "/pulls/" + n]));
  if (
    pr.number !== n ||
    pr.state !== "open" ||
    !sameRepo(pr.base?.repo?.full_name, ctx.repo) ||
    !/^[0-9a-f]{40}$/i.test(pr.head?.sha || "")
  )
    stop("TARGET_CHANGED", "The PR identity or state changed.");
  return { headSha: pr.head.sha, baseBodyHash: ["pr_body","rereview"].includes(kind) ? sha(pr.body || "") : null };
}

export async function coordinatorAction(options, { root, gh = githubClient() } = {}) {
  if (["prepare-draft", "send-draft", "save-followup","discard-followup"].includes(options.mode)) {
    const issue = Number(options.issue);
    if (!Number.isSafeInteger(issue) || issue < 1) stop("BAD_INPUT", "Select a valid issue.");
    const lock = await acquireIssueLock(path.join(root, "state", "handoffs"), issue);
    if (!lock.acquired) stop("BUSY", "Another operation is active.");
    try {
      return await runAction(options, root, gh);
    } finally {
      await lock.release();
    }
  }
  return runAction(options, root, gh);
}
async function runAction(options, root, gh) {
  const ctx = await loadContext(root, options);
  if (options["expected-handoff-id"] && options["expected-handoff-id"] !== ctx.session.handoffId)
    stop("SESSION_CHANGED","Seçilen oturum değişti.");
  if (options.mode==="inspect-pr") {
    if (!ctx.session.prNumber) stop("NO_PR","Bağlı PR bulunamadı.");
    const pr=await fetchLocalPr(root,ctx.repo,ctx.session.prNumber);
    return {ok:true,pr};
  }
  if (options.mode === "save-followup" || options.mode === "discard-followup") {
    await assertWorkWritable(root,ctx.repo,ctx.issue,"local",ctx.session);
    if (options.mode==="discard-followup") return discardFollowup(root,ctx.session,options.id);
    if (ctx.session.archivedAt || ctx.session.dismissedAt || ["CLOSED","MERGED"].includes(ctx.session.prState))
      stop("SESSION_CHANGED","Kapatılan işe görev eklenemez.");
    const selection = await read(options["body-file"]);
    if (selection.prNumber !== ctx.session.prNumber) stop("SESSION_CHANGED","Bağlı PR değişti.");
    const task = await saveFollowup(root,ctx.session,selection);
    return {ok:true,id:task.id,status:task.state};
  }
  if (options.mode === "inspect-local-evidence") {
    const reply = await getReply(ctx);
    const checks = reply?.reported?.claimedChecks || [];
    const config = await read(path.join(root,"state","config.json"));
    const job = await optional(path.join(ctx.dir,"job-issue-"+ctx.issue+".json"));
    const base = job?.envelope?.gitContext?.pinnedBaseCommitSha;
    const candidate = ctx.session.headSha;
    let diff, reason;
    try {
      const {wt,meta} = await checkedWorktree(ctx.session,config.handoff?.localRepoPath || config.watch?.localRepoPath);
      if (![base,candidate].every(s => /^[0-9a-f]{40}$/.test(s||""))) stop("NO_GIT_RANGE","Karşılaştırma için doğrulanmış taban ve aday commit gerekli.");
      const {stdout}=await exec("git",["--git-dir="+meta,"--work-tree="+wt,"diff","--no-ext-diff","--no-textconv",base,candidate,"--"],
        {windowsHide:true,timeout:12000,maxBuffer:8*1024*1024});
      diff=stdout;
    } catch(e) { reason=e.message; }
    return {ok:true,base,candidate,diff,reason,checks,summary:ctx.session.summary};
  }
  if (options.mode === "list-drafts")
    return { ok: true, drafts: readDrafts(await getReply(ctx), ctx) };
  if (
    options.mode === "cleanup-preview" ||
    options.mode === "cleanup-worktree" ||
    options.mode === "sync-worktree"
  ) {
    const { maintainWorktree } = await import("./worktree-maintenance.mjs");
    return maintainWorktree(ctx, options, gh);
  }
  await fs.mkdir(ctx.draftsDir, { recursive: true });
  if (options.mode === "prepare-draft") {
    const source =
      options.id && readDrafts(await getReply(ctx), ctx).find((d) => d.id === options.id);
    if (options.id && !source)
      stop("DRAFT_CHANGED", "This draft no longer belongs to the current turn.");
    const kind = source?.kind || options.kind;
    const target = normalizeTarget(source?.target ?? options.target, ctx, kind);
    const body = validBody(
      options["body-file"] ? await fs.readFile(options["body-file"], "utf8") : (source?.body || (kind === "rereview" ? "@clawsweeper re-review" : "")),
    );
    if (kind === "rereview" && !/^@clawsweeper\s+re-review$/i.test(body))
      stop("INVALID_REREVIEW", "Use the explicit ClawSweeper re-review request.");
    const remote = await currentTarget(ctx, kind, target, gh);
    if (options["expected-remote-sha"] && remote.headSha !== options["expected-remote-sha"])
      stop("STALE_EVIDENCE","PR dalı değişti. Güncel kanıtı inceleyin.");
    if (kind==="rereview") {
      const seen=await optional(path.join(ctx.dir,"operator-state-issue-"+ctx.issue+".json"));
      if (seen?.kind===kind && seen.prNumber===target && seen.headSha===remote.headSha && seen.baseBodyHash===remote.baseBodyHash && sameRepo(seen.repo,ctx.repo))
        return {ok:true,alreadySent:true,url:seen.url,status:"awaiting_review"};
    }
    if (source?.headSha && remote.headSha && source.headSha !== remote.headSha) {
      stop(
        "STALE_EVIDENCE",
        "The draft and the open PR have different commit IDs. Refresh the evidence for this PR.",
      );
    }
    const identity = {
      scope: ctx.scope,
      repo: ctx.repo,
      kind,
      target,
      body,
      headSha: remote.headSha,
      baseBodyHash: remote.baseBodyHash || null,
    };
    const approvalHash = sha(identity);
    const id = source?.id || sha([ctx.scope, kind, target, body]);
    const prepared = { ...identity, id, approvalHash, displayTarget: ctx.repo + "#" + target };
    await createOnce(path.join(ctx.draftsDir, id + "-" + approvalHash + ".json"), prepared);
    await atomicRecord(path.join(ctx.draftsDir, id + ".preview.json"), { approvalHash });
    return { ok: true, ...prepared };
  }
  if (
    options.mode !== "send-draft" ||
    !/^[a-f\d]{64}$/.test(options.id || "") ||
    !/^[a-f\d]{64}$/.test(options["approval-hash"] || "")
  )
    stop("BAD_APPROVAL", "Prepare and approve the exact draft first.");
  const stem = path.join(ctx.draftsDir, options.id);
  const approved = await read(stem + "-" + options["approval-hash"] + ".json");
  const preview = await read(stem + ".preview.json");
  if (preview.approvalHash !== options["approval-hash"])
    stop("APPROVAL_STALE", "A newer revision was prepared.");
  const { kind, target, body, headSha, baseBodyHash } = approved;
  const identity = { scope: ctx.scope, repo: ctx.repo, kind, target, body, headSha, baseBodyHash };
  if (sha(identity) !== options["approval-hash"] || approved.id !== options.id)
    stop("BAD_APPROVAL", "The preview has changed.");
  normalizeTarget(target, ctx, kind);
  // A new local turn may begin before GitHub confirms an earlier request. Bound the
  // external receipt to the reviewed PR evidence, independently of the originating turn.
  let deliveryStem=stem, deliveryKey=approved.approvalHash;
  if (kind==="rereview" && baseBodyHash) {
    if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(ctx.repo) || !/^[\w-]+$/.test(ctx.session.handoffId))
      stop("SESSION_CHANGED","Invalid work identity.");
    const dir=path.join(ctx.dir,"turns",ctx.repo.toLowerCase(),String(ctx.issue),ctx.session.handoffId,"review-receipts");
    await fs.mkdir(dir,{recursive:true});
    deliveryKey=sha([ctx.repo.toLowerCase(),target,headSha,baseBodyHash,body]);
    deliveryStem=path.join(dir,deliveryKey);
  }
  const marker = "<!-- prr:" + approved.approvalHash + " -->";
  const text = kind === "rereview" ? body : body + "\n\n" + marker;
  const endpoint = "repos/" + ctx.repo + "/issues/" + target + "/comments";
  const prEndpoint = "repos/" + ctx.repo + "/pulls/" + target;
  const record = async (url, sentAt) => {
    if (!/^https:\/\/github\.com\//i.test(url || ""))
      stop("UNVERIFIED_RECEIPT", "GitHub did not return a comment or PR URL.");
    const receipt = {
      ok: true,
      status: "awaiting_review",
      url,
      sentAt: sentAt || new Date().toISOString(),
      headSha,
    };
    await createOnce(deliveryStem + ".sent.json", { ...receipt, approvalHash: deliveryKey });
    const stateFile = path.join(ctx.dir, "operator-state-issue-" + ctx.issue + ".json");
    const latest = await optional(stateFile);
    if (latest?.sentAt && Date.parse(latest.sentAt) > Date.parse(receipt.sentAt)) return receipt;
    await atomicRecord(stateFile, {
      ...receipt,
      baseBodyHash,
      repo: ctx.repo,
      issueNumber: ctx.issue,
      prNumber: ctx.session.prNumber || null,
      handoffId: ctx.session.handoffId,
      turnId: ctx.session.turnId || null,
      kind,
      target,
    });
    return receipt;
  };
  const existing = await optional(deliveryStem + ".sent.json");
  if (existing) {
    if (existing.approvalHash !== deliveryKey)
      stop("DRAFT_SENT", "Another revision of this draft was already sent.");
    return record(existing.url, existing.sentAt);
  }
  const attempt = await optional(deliveryStem + ".attempt.json");
  if (attempt) {
    if (attempt.approvalHash !== deliveryKey)
      stop("DELIVERY_UNKNOWN", "A previous revision is being reconciled.");
    if (kind === "pr_body") {
      const pr = JSON.parse(await gh(["api", prEndpoint]));
      if (pr.body === text) return record(pr.html_url, pr.updated_at);
    } else {
      const pages = JSON.parse(
        await gh(["api", "--paginate", "--slurp", endpoint + "?per_page=100"]),
      );
      const found = pages
        .flat()
        .find(
          (c) => c.user?.login?.toLowerCase() === attempt.actor?.toLowerCase() &&
            ((c.body === text && (kind!=="rereview" || Date.parse(c.created_at)>=Date.parse(attempt.at)-1000)) ||
             (kind==="rereview" && !attempt.at && c.body===body+"\n\n"+marker)),
        );
      if (found) return record(found.html_url, found.created_at);
    }
    stop(
      "DELIVERY_UNKNOWN",
      "Delivery is unconfirmed. Check again to look for the original receipt.",
    );
  }
  const current = await currentTarget(ctx, kind, target, gh);
  if (
    current.headSha !== headSha ||
    (baseBodyHash && current.baseBodyHash !== baseBodyHash)
  ) {
    stop("APPROVAL_STALE", "The PR changed after the preview. Review the updated target.");
  }
  if (kind === "pr_body") {
    // GitHub's ordinary body edit has no dependable atomic compare-and-set.
    // Open the native editor for the human rather than overwrite a concurrent maintainer edit.
    return {
      ok: false,
      code: "NATIVE_EDIT_REQUIRED",
      url: "https://github.com/" + ctx.repo + "/pull/" + target,
      body,
      message: "Review the current PR description in GitHub and apply this prepared text there.",
    };
  }
  if (kind==="rereview" && options["expected-remote-sha"]) {
    const pr=await fetchLocalPr(root,ctx.repo,target);
    if (pr.state!=="OPEN" || pr.headRefOid!==headSha || pr.headRefOid!==options["expected-remote-sha"] || pr.ciState!=="passed")
      stop("STALE_EVIDENCE","Güncel PR commit’i ve başarılı GitHub CI yeniden doğrulanmalı.");
  }
  const actor = (await gh(["api", "user", "--jq", ".login"])).trim();
  if (!actor) stop("IDENTITY_UNKNOWN", "Unable to confirm the posting identity.");
  const payloadPath = stem + "-" + approved.approvalHash + ".payload.json";
  await atomicRecord(payloadPath, { body: text });
  if (!(await createOnce(deliveryStem + ".attempt.json", { approvalHash: deliveryKey, actor, at:new Date().toISOString() }))) {
    stop("SENDING", "Another submission is in progress. Check its receipt.");
  }
  try {
    const response = JSON.parse(
      await gh(["api", "--method", "POST", endpoint, "--input", payloadPath]),
    );
    return await record(response.html_url, response.created_at);
  } catch {
    stop(
      "DELIVERY_UNKNOWN",
      "The request may have reached GitHub. Check the receipt before retrying.",
    );
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  try {
    const fields = [
      "mode",
      "repo",
      "issue",
      "id",
      "kind",
      "target",
      "body-file",
      "approval-hash",
      "expected-local-sha",
      "expected-remote-sha",
      "expected-handoff-id",
    ];
    const { values } = parseArgs({
      options: Object.fromEntries(fields.map((k) => [k, { type: "string" }])),
    });
    const root = path.resolve(
      process.env.OPENCLAW_RADAR_WORKSPACE || path.join(path.dirname(script), ".."),
    );
    console.log(JSON.stringify(await coordinatorAction(values, { root })));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, code: e.code || "ACTION_FAILED", message: e.message }));
    process.exitCode = 1;
  }
}

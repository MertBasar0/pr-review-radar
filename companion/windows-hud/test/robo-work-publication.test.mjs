import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  candidateGitDir,
  prepareCandidate,
  previewWorkPublication,
  publishWork,
} from "../scripts/robo-work-publication.mjs";

async function setup(t, { missingBlob = false, sourceRepo = "org/project" } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-robo-pub-"));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const local = path.join(root, "clone"),
    remote = path.join(root, "fork.git");
  const env = {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(root, "no-user-config"),
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@localhost",
    GIT_COMMITTER_EMAIL: "fixture@localhost",
  };
  if (process.platform === "win32") {
    // Sandbox Windows Git transports use native pack processes rather than MSYS pipes.
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 =
      "url.ext::git.exe %s " +
      root.replaceAll("\\", "/").replaceAll("%", "%%").replaceAll(" ", "% ") +
      "/.insteadOf";
    env.GIT_CONFIG_VALUE_0 = root + "\\";
    env.GIT_ALLOW_PROTOCOL = "ext";
    env.GIT_PROTOCOL = "version=2";
  }
  const run = (args, extra = {}) =>
    execFileSync(
      "git",
      [
        "-c",
        "core.longpaths=true",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.autocrlf=false",
        ...args,
      ],
      {
        cwd: root,
        env: { ...env, ...extra },
        encoding: "utf8",
        stdio: "pipe",
      },
    );
  run(["init", "-q", "--bare", remote]);
  run(["init", "-q", local]);
  const inClone = (...args) => run(["-C", local, ...args]).trim();
  if (missingBlob) {
    inClone("commit", "--allow-empty", "-qm", "fork base");
    inClone("push", remote, "HEAD:refs/heads/main");
    await fs.writeFile(path.join(local, "unchanged.txt"), "not in the local blob cache\n");
    inClone("add", "unchanged.txt");
  }
  await fs.writeFile(path.join(local, "a.txt"), "before\n");
  inClone("add", ".");
  inClone("commit", "-qm", "base");
  const baseSha = inClone("rev-parse", "HEAD");
  const url = "https://github.com/me/project.git";
  inClone("remote", "add", "origin", url);
  await fs.writeFile(path.join(local, "a.txt"), "after\n");
  const patch = run(["-C", local, "diff", "--binary", "--full-index"]);
  inClone("add", "a.txt");
  const tree = inClone("write-tree");
  const reply = ["```diff", patch.trimEnd(), "```", "```robo-tree", tree, "```"].join("\n");
  const work = {
    repo: "org/project",
    issueNumber: 42,
    baseSha,
    baseBranch: "main",
    handoffId: "h42",
    turnId: "t1",
    title: "Improve startup",
  };
  await fs.mkdir(path.join(root, "state"));
  await fs.writeFile(
    path.join(root, "state", "config.json"),
    JSON.stringify({ viewerHandle: "me", handoff: { localRepoPath: local } }),
  );
  const forkInfo = {
    full_name: "me/project",
    owner: { login: "me" },
    permissions: { push: true },
    fork: true,
    parent: { full_name: "org/project" },
  };
  const remoteState = { writes: [], rows: [], repos: { "me/project": forkInfo }, baseFetches: [] };
  const io = {
    git: async (args, extra) => {
      if (args.includes("config") && args.includes("--local")) return run(args, extra);
      const sourceUrl = "https://github.com/" + sourceRepo + ".git";
      if (args.includes("fetch") && args.includes(sourceUrl)) {
        remoteState.baseFetches.push(args.at(-1));
        if (remoteState.failFetch) throw Error("simulated interrupted base fetch");
        return run(
          args.map((arg) => (arg === sourceUrl ? remoteState.upstream || local : arg)),
          extra,
        );
      }
      const mapped = args.map((x) =>
        x === "radar-publication" && (args.includes("push") || args.includes("ls-remote"))
          ? remote
          : x,
      );
      assert.ok(
        mapped.every((x) => !/^https?:/.test(x)),
        "Fixture blocks external Git",
      );
      const result = run(mapped, extra);
      if (args.includes("push")) {
        remoteState.writes.push("push");
        if (remoteState.losePush) {
          remoteState.losePush = false;
          throw Error("lost push response");
        }
      }
      return result;
    },
    gh: async (args) => {
      if (args[0] === "user") return { login: "me" };
      if (args[0]?.startsWith("repos/")) {
        const meta = remoteState.repos[args[0].slice(6)];
        if (!meta) throw Error("Unknown repository in fixture.");
        return meta;
      }
      assert.equal(args[2], "repos/org/project/pulls");
      if (args[1] === "GET") return remoteState.rows;
      assert.equal(args[1], "POST");
      assert.ok(args.includes("draft=true"));
      const arg = (key) => args.find((x) => x.startsWith(key + "=")).slice(key.length + 1);
      const head = arg("head").slice(3),
        sha = run(["--git-dir=" + remote, "rev-parse", "refs/heads/" + head]).trim();
      const row = {
        number: 10,
        html_url: "https://github.com/org/project/pull/10",
        body: arg("body"),
        head: { sha, ref: head, repo: { full_name: "me/project" } },
        base: { ref: arg("base"), repo: { full_name: "org/project" } },
      };
      remoteState.rows.push(row);
      remoteState.writes.push("pr");
      if (remoteState.losePr) {
        remoteState.losePr = false;
        throw Error("lost PR response");
      }
      return row;
    },
  };
  const prepare = async (rawReply = reply) => prepareCandidate({ root, work, rawReply, io });
  const preview = (action) => previewWorkPublication({ root, work, io, action });
  const publish = (action, approvalHash) => publishWork({ root, work, io, action, approvalHash });
  return {
    work,
    tree,
    reply,
    prepare,
    preview,
    publish,
    remoteState,
    root,
    local,
    run,
    remote,
    inClone,
  };
}

test("candidate uses a private index, verifies Robo's exact tree and leaves the primary checkout as it was", async (t) => {
  const f = await setup(t);
  const originalTree = f.inClone("write-tree");
  const candidate = await f.prepare(f.reply.replaceAll("\n", "\r\n"));
  assert.equal(candidate.treeSha, f.tree);
  assert.deepEqual(candidate.files, ["a.txt"]);
  assert.match(candidate.diff, /^\+after$/m);
  assert.equal(candidate.sha, (await f.prepare()).sha);
  assert.equal(f.inClone("rev-parse", "HEAD"), f.work.baseSha);
  assert.equal(f.inClone("write-tree"), originalTree);
  assert.deepEqual(f.remoteState.writes, []);
  await assert.rejects(f.prepare(f.reply.replace(f.tree, "a".repeat(40))), {
    code: "TREE_MISMATCH",
  });
  await assert.rejects(f.prepare("Claimed checks passed"), { code: "MISSING_ARTIFACT" });
});

test("push and draft PR have different exact approvals; a lost response reconciles without a second write", async (t) => {
  const f = await setup(t);
  f.work.candidate = await f.prepare();
  const push = await f.preview("push");
  await assert.rejects(f.publish("push", "stale"), { code: "STALE_APPROVAL" });
  await assert.rejects(f.preview("pr"), { code: "PUSH_REQUIRED" });
  assert.deepEqual(f.remoteState.writes, []);
  f.remoteState.losePush = true;
  await assert.rejects(f.publish("push", push.approvalHash), /lost push response/);
  assert.equal((await f.publish("push", push.approvalHash)).sha, push.sha);
  assert.deepEqual(f.remoteState.writes, ["push"]);
  f.work.summary = "The changed defaults are described here.";
  f.work.checks = [
    { command: "npm test\n```\n@octocat", environment: "remote" },
    { command: "npm run check", exitCode: 1 },
  ];
  const pr = await f.preview("pr");
  assert.match(pr.body, /Robo-reported work and test results/);
  assert.match(pr.body, /`{4}text\n/);
  assert.match(pr.body, /@octocat — exit code not supplied/);
  assert.match(pr.body, /npm run check — exit 1/);
  assert.notEqual(pr.approvalHash, push.approvalHash);
  await assert.rejects(f.publish("pr", push.approvalHash), { code: "STALE_APPROVAL" });
  f.work.title = "Changed title";
  await assert.rejects(f.publish("pr", pr.approvalHash), { code: "STALE_APPROVAL" });
  f.work.title = "Improve startup";
  f.remoteState.losePr = true;
  await assert.rejects(f.publish("pr", pr.approvalHash), /lost PR response/);
  assert.equal((await f.publish("pr", pr.approvalHash)).prNumber, 10);
  assert.deepEqual(f.remoteState.writes, ["push", "pr"]);
});

test("rejects an unattributed preexisting branch and an approved branch moved before PR creation", async (t) => {
  const f = await setup(t);
  f.work.candidate = await f.prepare();
  const push = await f.preview("push");
  f.run(["-C", f.local, "push", f.remote, f.work.baseSha + ":refs/heads/" + push.branch]);
  await assert.rejects(f.publish("push", push.approvalHash), { code: "BRANCH_CONFLICT" });
  f.run(["--git-dir=" + f.remote, "update-ref", "-d", "refs/heads/" + push.branch]);
  await f.publish("push", push.approvalHash);
  const pr = await f.preview("pr");
  f.run(["--git-dir=" + f.remote, "update-ref", "refs/heads/" + push.branch, f.work.baseSha]);
  await assert.rejects(f.publish("pr", pr.approvalHash), { code: "BRANCH_CONFLICT" });
  assert.deepEqual(f.remoteState.writes, ["push"]);
});

test("prefers a verified renamed fork, ignores unrelated and foreign clone origins", async (t) => {
  const f = await setup(t);
  f.work.candidate = await f.prepare();
  const repos = f.remoteState.repos;
  repos["me/renamed"] = { ...repos["me/project"], full_name: "me/renamed" };
  f.inClone("remote", "set-url", "origin", "https://github.com/me/renamed.git");
  assert.equal((await f.preview("push")).fork, "me/renamed");
  repos["me/renamed"].parent = { full_name: "org/another" };
  assert.equal((await f.preview("push")).fork, "me/project");
  f.inClone("remote", "set-url", "origin", "https://github.com/foreign/project.git");
  assert.equal((await f.preview("push")).fork, "me/project");
  repos["me/project"].parent = { full_name: "org/another" };
  await assert.rejects(f.preview("push"), { code: "WRONG_FORK" });
  assert.deepEqual(f.remoteState.writes, []);
});

test("an attached PR fetches its pinned parent from its verified head repository", async t => {
  const f = await setup(t, {sourceRepo:"me/project"});
  f.work.originKind = "pull_request";
  f.work.prBinding = {fork:"me/project"};
  await fs.writeFile(path.join(f.root,"state","config.json"), "{}");
  assert.equal((await f.prepare()).treeSha, f.tree);
  assert.deepEqual(f.remoteState.baseFetches, [f.work.baseSha]);
  assert.deepEqual(f.remoteState.writes, []);
});

test("can verify a fetched pinned base and find the issue fork when the configured clone is unavailable", async (t) => {
  const f = await setup(t);
  await fs.writeFile(
    path.join(f.root, "state", "config.json"),
    JSON.stringify({
      viewerHandle: "me",
      handoff: { localRepoPath: path.join(f.root, "unmounted") },
    }),
  );
  f.work.candidate = await f.prepare();
  assert.equal(f.work.candidate.treeSha, f.tree);
  assert.deepEqual(f.remoteState.baseFetches, [f.work.baseSha]);
  assert.equal((await f.preview("push")).fork, "me/project");
  assert.deepEqual(f.remoteState.writes, []);
});

test("an approved push negotiates the pinned base even when no fork ref advertises it and the cache lacks an unchanged blob", async t => {
  const f = await setup(t, { missingBlob: true });
  f.work.candidate = await f.prepare();
  // Fork networks share upstream objects while their named branches may lag behind.
  f.inClone("push", f.remote, "HEAD:refs/heads/seed");
  f.run(["--git-dir=" + f.remote, "update-ref", "-d", "refs/heads/seed"]);
  const blob = f.inClone("rev-parse", "HEAD:unchanged.txt");
  await fs.unlink(path.join(f.local, ".git/objects", blob.slice(0, 2), blob.slice(2)));
  const preview = await f.preview("push");
  const receipt = await f.publish("push", preview.approvalHash);
  assert.equal(receipt.sha, f.work.candidate.sha);
  assert.equal(f.run(["--git-dir=" + f.remote, "rev-parse", "refs/heads/" + preview.branch]).trim(), receipt.sha);
  assert.deepEqual(f.remoteState.writes, ["push"]);
});

test("a retry repairs an incomplete legacy alternate without replacing refs or the publication journal", async t => {
  const f = await setup(t, { missingBlob: true });
  const store = candidateGitDir(f.root, f.work);
  f.run(["init", "--bare", "-q", store]);
  const alternates = path.join(store, "objects", "info", "alternates");
  const objectPath = path.join(f.local, ".git", "objects").replaceAll("\\", "/") + "\n";
  await fs.writeFile(alternates, objectPath);
  f.run(["-C", store, "update-ref", "refs/radar/earlier", f.work.baseSha]);
  const journal = path.join(path.dirname(store), "publication.json");
  await fs.writeFile(journal, '{"preserve":true}');
  const source = path.join(f.root, "upstream.git");
  f.run(["init", "--bare", "-q", source]);
  f.inClone("push", source, "HEAD:refs/heads/main");
  f.remoteState.upstream = source;
  const blob = f.inClone("rev-parse", "HEAD:unchanged.txt");
  await fs.unlink(path.join(f.local, ".git", "objects", blob.slice(0, 2), blob.slice(2)));
  f.remoteState.failFetch = true;
  await assert.rejects(f.prepare(), /interrupted base fetch/);
  f.remoteState.failFetch = false;
  const c = await f.prepare();
  assert.equal(c.treeSha, f.tree);
  assert.ok(f.run(["-C", store, "cat-file", "-e", blob]) === "");
  assert.equal(f.run(["-C", store, "rev-parse", "refs/radar/earlier"]).trim(), f.work.baseSha);
  assert.equal(await fs.readFile(alternates, "utf8"), objectPath);
  assert.equal(await fs.readFile(journal, "utf8"), '{"preserve":true}');
  assert.deepEqual(f.remoteState.baseFetches, [f.work.baseSha, f.work.baseSha]);
});

test("a promisor cache is skipped and the snapshot can be pushed to a fork behind its base", async t => {
  const f = await setup(t, { missingBlob: true });
  f.inClone("repack", "-ad");
  const packs = path.join(f.local, ".git", "objects", "pack");
  const pack = (await fs.readdir(packs)).find(name => name.endsWith(".pack"));
  await fs.writeFile(path.join(packs, pack.replace(/\.pack$/, ".promisor")), "");
  f.work.candidate = await f.prepare();
  const alternate = path.join(candidateGitDir(f.root, f.work), "objects", "info", "alternates");
  await assert.rejects(fs.access(alternate), { code: "ENOENT" });
  assert.deepEqual(f.remoteState.baseFetches, [f.work.baseSha]);
  const preview = await f.preview("push");
  const receipt = await f.publish("push", preview.approvalHash);
  assert.equal(f.run(["-C", f.remote, "rev-parse", "refs/heads/" + preview.branch]).trim(), receipt.sha);
  assert.equal(f.run(["-C", f.remote, "merge-base", "--is-ancestor", "refs/heads/main", receipt.sha]), "");
});

test("when neither peer can supply a required blob, the precise error retains the approval for retry", async t => {
  const f = await setup(t, { missingBlob: true });
  f.work.candidate = await f.prepare();
  const blob = f.inClone("rev-parse", "HEAD:unchanged.txt");
  const file = path.join(f.local, ".git/objects", blob.slice(0, 2), blob.slice(2));
  const original = await fs.readFile(file);
  await fs.unlink(file);
  const {approvalHash, branch} = await f.preview("push");
  await assert.rejects(f.publish("push", approvalHash), error =>
    error.code === "MISSING_GIT_OBJECTS" && error.objectId === blob && error.message.includes(blob));
  assert.equal(f.run(["--git-dir=" + f.remote, "for-each-ref", "refs/heads/" + branch]), "");
  assert.deepEqual(f.remoteState.writes, []);
  await fs.writeFile(file, original);
  const result = await f.publish("push", approvalHash);
  assert.equal(result.sha, f.work.candidate.sha);
  assert.deepEqual(f.remoteState.writes, ["push"]);
});

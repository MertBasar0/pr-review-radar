import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { publication, repairBindings } from "../scripts/publication.mjs";
import { atomicRecord, readRecord, mergeSession, listSessions } from "../scripts/handoff-store.mjs";

// Git runs against two temporary bare repositories. Every GitHub operation is an in-memory fixture.
async function fixture(testContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-pub-"));
  testContext.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: path.join(root, "empty-config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "core.hooksPath",
    GIT_CONFIG_VALUE_0: path.join(root, "no-hooks"),
    GIT_CONFIG_KEY_1: "init.defaultBranch",
    GIT_CONFIG_VALUE_1: "main",
    GIT_ALLOW_PROTOCOL: "file",
    GIT_TERMINAL_PROMPT: "0",
  };
  if (process.platform === "win32") {
    // Invoke native Git pack helpers over pipes without an MSYS shell or network connection.
    env.GIT_CONFIG_COUNT = "3";
    env.GIT_CONFIG_KEY_2 =
      "url.ext::git.exe %s " +
      root.replaceAll("\\", "/").replaceAll("%", "%%").replaceAll(" ", "% ") +
      "/.insteadOf";
    env.GIT_CONFIG_VALUE_2 = root + "\\";
    env.GIT_ALLOW_PROTOCOL = "ext";
  }
  const git = (cwd, ...args) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
  const dir = path.join(root, "state", "handoffs"),
    upstream = path.join(root, "up.git"),
    fork = path.join(root, "origin.git");
  const local = path.join(root, "local"),
    wt = path.join(root, "state", "worktrees", "issue-1");
  git(root, "init", "-q", "--bare", upstream);
  git(root, "init", "-q", "--bare", fork);
  git(root, "init", "-q", local);
  await fs.writeFile(path.join(local, "base"), "base\n");
  git(local, "add", ".");
  git(local, "commit", "-qm", "base");
  git(local, "push", "-q", upstream, "HEAD:refs/heads/main");
  git(local, "worktree", "add", "-q", "-b", "fix/issue-1", wt);
  await fs.writeFile(path.join(wt, "candidate"), "candidate\n");
  git(wt, "add", ".");
  git(wt, "commit", "-qm", "candidate");
  const head = git(wt, "rev-parse", "HEAD");
  const session = {
    repo: "org/base",
    issueNumber: 1,
    phase: "settled",
    headSha: head,
    handoffId: "h1",
    requestId: "r1",
    turnId: "t1",
    ok: true,
    worktreePath: wt,
  };
  const cfg = { viewerHandle: "contributor", handoff: { localRepoPath: local } };
  const options = {
    mode: "publish-pr",
    issue: 1,
    repo: session.repo,
    expectedLocalSha: head,
    expectedHandoffId: "h1",
    expectedRequestId: "r1",
    expectedTurnId: "t1",
  };
  const record = path.join(dir, "session-issue-1.json");
  await atomicRecord(record, session);
  const remotes = {
    "https://github.com/org/base.git": upstream,
    "https://github.com/contributor/base.git": fork,
  };
  const db = {
    prs: [],
    pushes: [],
    writes: [],
    interrupt: null,
    mergeable: "MERGEABLE",
    identity: "https://github.com/contributor/base.git",
    stale: false,
  };
  function ref() {
    try {
      return git(root, "--git-dir=" + fork, "rev-parse", "--verify", "refs/heads/fix/issue-1");
    } catch {
      return null;
    }
  }
  function pr(id = 42) {
    return {
      id: "PR_" + id,
      number: id,
      url: "https://github.com/org/base/pull/" + id,
      repository: { nameWithOwner: "org/base" },
      headRepository: { nameWithOwner: "contributor/base" },
      baseRefName: "main",
      headRefName: "fix/issue-1",
      headRefOid: ref() || head,
      state: "OPEN",
      isDraft: true,
      mergeable: db.mergeable,
      body: "Closes #1",
    };
  }
  const io = {
    dir,
    wait: async () => {},
    track: async () => {},
    prepare: async () => ({ title: "Fix", body: "Closes #1" }),
    git: async (args) => {
      if (args.includes("get-url")) return { stdout: db.identity };
      const clean = args.map((a) => remotes[a] || a);
      assert.ok(
        clean.every((a) => !a.includes("github.com")),
        "external git transport blocked",
      );
      if (clean.includes("push")) db.pushes.push(args);
      return { stdout: git(root, ...clean) };
    },
    readGh: async (args) => {
      assert.equal(args[0], "api");
      if (db.stale) throw Error("GitHub unavailable");
      if (args[1] === "repos/contributor/base")
        return {
          stdout: JSON.stringify({
            full_name: "contributor/base",
            fork: true,
            parent: { full_name: "org/base" },
          }),
        };
      if (args[1] !== "graphql")
        return { stdout: JSON.stringify({ full_name: args[1].slice(6), fork: false }) };
      const page = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
      return {
        stdout: JSON.stringify({
          data: {
            repository: {
              nameWithOwner: "org/base",
              pullRequest: db.prs.find((p) => args.includes("number=" + p.number)) ?? null,
              pullRequests: page(db.prs.filter((p) => p.headRefName === "fix/issue-1")),
              issue: { closedByPullRequestsReferences: page(db.linked === false ? [] : db.prs) },
            },
          },
        }),
      };
    },
    writeGh: async (args) => {
      const cmd = args[1];
      db.writes.push(cmd);
      if (cmd === "create") {
        if (db.interrupt === "after-push") {
          db.interrupt = null;
          throw Error("process stopped before PR create");
        }
        const row = pr();
        row.body = await fs.readFile(args[args.indexOf("--body-file") + 1], "utf8");
        db.prs.push(row);
        if (db.interrupt === "after-create") {
          db.interrupt = null;
          throw Error("process stopped after PR create");
        }
        return { stdout: row.url };
      }
      assert.equal(cmd, "ready");
      db.prs[0].isDraft = false;
      return { stdout: "" };
    },
  };
  return {
    db,
    pr,
    ref,
    session,
    record,
    options,
    local,
    wt,
    head,
    fork,
    git,
    dir,
    root,
    env,
    cfg,
    repair: (repo = "org/base") => repairBindings(repo, cfg, io),
    publish: (overrides = {}) => publication({ ...options, ...overrides }, cfg, io),
  };
}

test("create publishes the reviewed object; a retry leaves a completed PR untouched", async (t) => {
  const f = await fixture(t);
  const result = await f.publish();
  assert.equal(result.prNumber, 42);
  assert.equal(f.ref(), f.head);
  assert.deepEqual(f.db.writes, ["create", "ready"]);
  assert.ok(f.db.pushes[0].includes("--force-with-lease=refs/heads/fix/issue-1:"));
  assert.equal((await f.publish()).code, "ALREADY_PUBLISHED");
  assert.equal(f.db.pushes.length, 1);
  assert.equal((await listSessions(f.dir))[0].prNumber, 42);
});

for (const point of ["after-push", "after-create"])
  test("restart " + point + " reconciles the same publication", async (t) => {
    const f = await fixture(t);
    f.db.interrupt = point;
    await assert.rejects(f.publish(), /process stopped/);
    assert.equal(f.ref(), f.head);
    const result = await f.publish();
    assert.equal(result.prNumber, 42);
    assert.equal(f.db.prs.length, 1);
    assert.equal(f.db.pushes.length, 1);
    assert.equal(f.db.writes.filter((x) => x === "ready").length, 1);
    if (point === "after-create") assert.equal(f.db.writes.filter((x) => x === "create").length, 1);
  });

test("an existing PR is rebound without changes; ambiguous PRs are left alone", async (t) => {
  const f = await fixture(t);
  f.db.prs = [f.pr(41), f.pr(42)];
  await assert.rejects(f.publish(), { code: "AMBIGUOUS_PR" });
  assert.equal((await readRecord(f.record)).prNumber, undefined);
  f.db.prs.pop();
  assert.equal((await f.publish()).prNumber, 41);
  assert.equal((await readRecord(f.record)).prNumber, 41);
  assert.deepEqual(f.db.writes, []);
  assert.deepEqual(f.db.pushes, []);
});

for (const state of ["UNKNOWN", "CONFLICTING"])
  test("new draft stays draft while mergeability is " + state, async (t) => {
    const f = await fixture(t);
    f.db.mergeable = state;
    assert.equal((await f.publish()).isDraft, true);
    assert.deepEqual(f.db.writes, ["create"]);
    assert.equal((await readRecord(f.record)).prNumber, 42);
  });

test("existing remote branch without our journal cannot be claimed", async (t) => {
  const f = await fixture(t);
  f.git(f.wt, "push", f.fork, "HEAD:refs/heads/fix/issue-1");
  await assert.rejects(f.publish(), { code: "REMOTE_BRANCH_EXISTS" });
  assert.deepEqual(f.db.writes, []);
  assert.deepEqual(f.db.pushes, []);
});

test("sweep repairs a uniquely related PR while preserving a failed agent and making zero external changes", async (t) => {
  const f = await fixture(t);
  await atomicRecord(f.record, { ...f.session, phase: "failed", ok: false });
  const related = { ...f.pr(41), headRefName: "different-name" };
  f.db.prs = [related];
  const result = await f.repair();
  assert.equal(result.repaired[0].prNumber, 41);
  assert.deepEqual(f.db.pushes, []);
  assert.deepEqual(f.db.writes, []);
  assert.equal((await readRecord(f.record)).phase, "failed");
  assert.deepEqual((await f.repair()).repaired, []);
});
test("ambiguous refs, missing identity, an unrelated repository or a guessed detached branch never bind", async (t) => {
  const f = await fixture(t),
    original = await fs.readFile(f.record, "utf8");
  f.db.prs = [f.pr(41), f.pr(42)];
  assert.equal((await f.repair()).errors[0].code, "AMBIGUOUS_PR");
  assert.deepEqual((await f.repair("other/base")).repaired, []);
  const other = f.pr(42);
  other.headRepository = { nameWithOwner: "other/base" };
  f.db.prs = [other];
  assert.deepEqual((await f.repair()).repaired, []);
  f.db.prs = [f.pr(41)];
  delete f.db.prs[0].headRefOid;
  assert.equal((await f.repair()).errors[0].code, "UNVERIFIED_BINDING");
  f.db.prs = [f.pr(41)];
  f.db.linked = false;
  f.git(f.wt, "checkout", "--detach", "-q");
  assert.deepEqual((await f.repair()).repaired, []);
  assert.equal(await fs.readFile(f.record, "utf8"), original);
  assert.deepEqual(f.db.writes, []);
  assert.deepEqual(f.db.pushes, []);
});

test("no remote writes on failed lookup, wrong identity, dirty worktree or unverified turn", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.publish({ repo: "other/base" }), { code: "WRONG_SESSION" });
  await assert.rejects(f.publish({ expectedTurnId: "older" }), { code: "STALE_APPROVAL" });
  await assert.rejects(f.publish({ expectedLocalSha: "1".repeat(40) }), { code: "STALE_APPROVAL" });
  f.db.stale = true;
  await assert.rejects(f.publish(), /unavailable/);
  f.db.stale = false;
  f.db.identity = "https://github.com/someone/base.git";
  await assert.rejects(f.publish(), { code: "UNVERIFIED_REMOTE" });
  f.db.identity = "https://github.com/contributor/unrelated.git";
  await assert.rejects(f.publish(), { code: "UNVERIFIED_REMOTE" });
  f.db.identity = "https://github.com/contributor/base.git";
  for (const phase of ["starting", "running", "failed"]) {
    await atomicRecord(f.record, { ...f.session, phase });
    await assert.rejects(f.publish());
  }
  await atomicRecord(f.record, { ...f.session, headSha: null });
  await assert.rejects(f.publish(), { code: "UNVERIFIED_CANDIDATE" });
  await atomicRecord(f.record, f.session);
  await fs.writeFile(path.join(f.wt, "untracked"), "local");
  await assert.rejects(f.publish(), { code: "DIRTY_WORKTREE" });
  assert.deepEqual(f.db.writes, []);
  assert.deepEqual(f.db.pushes, []);
});

test("a subsequent update needs the previewed local and remote SHA and cannot rewrite history", async (t) => {
  const f = await fixture(t);
  await f.publish();
  await fs.appendFile(path.join(f.wt, "candidate"), "feedback\n");
  f.git(f.wt, "add", ".");
  f.git(f.wt, "commit", "-qm", "address feedback");
  const local = f.git(f.wt, "rev-parse", "HEAD");
  await mergeSession(f.dir, 1, { phase: "settled", headSha: local });
  const preview = await f.publish({ mode: "preview-update" });
  assert.equal(preview.remoteSha, f.head);
  assert.equal(preview.localSha, local);
  assert.match(preview.statSummary, /candidate/);
  const approval = {
    mode: "update-pr",
    expectedPr: 42,
    expectedLocalSha: local,
    expectedRemoteSha: f.head,
  };
  await assert.rejects(f.publish({ ...approval, expectedRemoteSha: "0".repeat(40) }), {
    code: "STALE_APPROVAL",
  });
  assert.equal(f.ref(), f.head);
  assert.equal((await f.publish(approval)).updated, true);
  assert.equal(f.ref(), local);
  assert.deepEqual(f.db.writes, ["create", "ready"]);
});

for (const point of ["after-push", "after-create"])
  test("CLI preview, process exit " + point + ", approved retry", async (t) => {
    const f = await fixture(t);
    await atomicRecord(path.join(f.root, "state", "config.json"), f.cfg);
    const script = fileURLToPath(new URL("../scripts/handoff-launcher.mjs", import.meta.url));
    const fake = new URL("./fixtures/publication-cli-preload.mjs", import.meta.url).href;
    function cli(args, interrupt = "") {
      return spawnSync(
        process.execPath,
        ["--import", fake, script, "--repo", "org/base", "--issue", "1", ...args],
        {
          cwd: f.root,
          env: { ...f.env, OPENCLAW_RADAR_WORKSPACE: f.root, RADAR_SIMULATE: interrupt },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
    }
    const preview = cli(["--mode", "inspect-candidate"]);
    assert.equal(preview.status, 0, preview.stderr);
    const inspected = JSON.parse(preview.stdout);
    assert.equal(inspected.headSha, f.head);
    const cmd = [
      "--mode",
      "publish-pr",
      "--expected-handoff-id",
      inspected.handoffId,
      "--expected-request-id",
      inspected.requestId,
      "--expected-turn-id",
      inspected.turnId,
      "--expected-local-sha",
      inspected.headSha,
    ];
    const crash = cli(cmd, point);
    assert.equal(crash.status, 77, crash.stdout + crash.stderr);
    assert.equal(f.ref(), f.head);
    const resumed = cli(cmd);
    assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
    assert.equal(JSON.parse(resumed.stdout).prNumber, 42);
    const after = cli(cmd);
    assert.equal(JSON.parse(after.stdout).code, "ALREADY_PUBLISHED");
    const actions = (await fs.readFile(path.join(f.root, "calls.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map(JSON.parse);
    assert.equal(actions.filter((x) => x === "push").length, 1);
    assert.equal(actions.filter((x) => x === "created").length, 1);
    assert.equal(actions.filter((x) => x === "ready").length, 1);
  });

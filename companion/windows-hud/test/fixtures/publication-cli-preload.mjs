// CLI integration fixture. Unknown programs/gh calls and non-fixture remotes fail closed.
import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";

const root = process.env.OPENCLAW_RADAR_WORKSPACE;
const database = path.join(root, "fake-github.json");
const log = (entry) =>
  fs.appendFileSync(path.join(root, "calls.jsonl"), JSON.stringify(entry) + "\n");
const url = "https://github.com/contributor/base.git";
const real = promisify(child.execFile);
async function execute(file, args, opts) {
  if (file === process.execPath && args.includes("--track")) return { stdout: "{}", stderr: "" };
  if (file === "git") {
    if (args.includes("get-url")) return { stdout: url, stderr: "" };
    const safe = args.map((a) =>
      a === url
        ? path.join(root, "origin.git")
        : a === "https://github.com/org/base.git"
          ? path.join(root, "up.git")
          : a,
    );
    if (safe.some((a) => /github\.com|https?:|^ssh:/i.test(a)))
      throw Error("Real Git transport blocked");
    if (safe.includes("push")) log("push");
    return real(file, safe, opts);
  }
  if (file !== "gh") throw Error("Unexpected program " + file);
  const db = fs.existsSync(database) ? JSON.parse(fs.readFileSync(database, "utf8")) : [];
  const [a, b] = args;
  const q = (value) => ({ stdout: JSON.stringify(value), stderr: "" });
  if (a === "issue" && b === "view") return { stdout: "Fixture issue", stderr: "" };
  if (a === "api" && b === "repos/contributor/base")
    return q({ full_name: "contributor/base", fork: true, parent: { full_name: "org/base" } });
  if (a === "api" && b === "graphql") {
    const page = { nodes: db, pageInfo: { hasNextPage: false } };
    return q({
      data: {
        repository: {
          nameWithOwner: "org/base",
          pullRequests: page,
          pullRequest: db[0] || null,
          issue: { closedByPullRequestsReferences: page },
        },
      },
    });
  }
  if (a === "pr" && b === "create") {
    log("create-attempt");
    if (process.env.RADAR_SIMULATE === "after-push") process.exit(77);
    if (db.length) throw Error("Duplicate create");
    const sha = (
      await real("git", [
        "--git-dir=" + path.join(root, "origin.git"),
        "rev-parse",
        "refs/heads/fix/issue-1",
      ])
    ).stdout.trim();
    const body = fs.readFileSync(args[args.indexOf("--body-file") + 1], "utf8");
    const pr = {
      id: "PR_42",
      number: 42,
      url: "https://github.com/org/base/pull/42",
      repository: { nameWithOwner: "org/base" },
      baseRefName: "main",
      headRefName: "fix/issue-1",
      headRefOid: sha,
      headRepository: { nameWithOwner: "contributor/base" },
      isDraft: true,
      state: "OPEN",
      mergeable: "MERGEABLE",
      body,
    };
    fs.writeFileSync(database, JSON.stringify([pr]));
    log("created");
    if (process.env.RADAR_SIMULATE === "after-create") process.exit(77);
    return { stdout: pr.url, stderr: "" };
  }
  if (a === "pr" && b === "ready" && db[0]?.isDraft) {
    db[0].isDraft = false;
    fs.writeFileSync(database, JSON.stringify(db));
    log("ready");
    return { stdout: "ready", stderr: "" };
  }
  throw Error("Unexpected fake GitHub call " + a + " " + b);
}
function patched(f, a, o, cb) {
  const fn = typeof o === "function" ? o : cb;
  execute(f, a, typeof o === "object" ? o : {}).then(
    (r) => fn?.(null, r.stdout, r.stderr),
    (e) => fn?.(e),
  );
}
patched[promisify.custom] = execute;
child.execFile = patched;
syncBuiltinESMExports();

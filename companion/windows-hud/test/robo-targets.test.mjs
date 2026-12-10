import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { consult, liveRuntime, listedBrowserTargets } from "../scripts/robo-consult.mjs";

const exec = promisify(execFile);
const cli = fileURLToPath(new URL("../scripts/robo-consult.mjs", import.meta.url));
const site = "https://robo.example/ui";
const uuid = "a".repeat(32);
const oldChat = site + "/chat/roboclaw/previous-" + uuid;
const newChat = site + "/chat/roboclaw/fix-" + "b".repeat(32);
const cmdArgs = { repo: "acme/radar", issue: 7 };
const target = (id, url) => ({
  transport: "browser", targetId: id, agentId: "roboclaw", sessionUrl: url,
  browserMcp: { command: "fixture-mcp", args: ["--profile=r"] },
});

// The bridge owns URL parsing. This stand-in implements only the routes used by the fixture.
function fixtureParser(value, basePath, agentId) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== "https:" || url.origin + url.pathname !== value) return null;
  const match = /^(.*?)\/(chat|dashboard)\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (!match || (basePath && (match[1] || "/") !== basePath) || match[3] !== agentId) return null;
  const session = /([a-f\d]{32})$/.exec(match[4])?.[1] || match[4];
  return { identity: [url.origin, match[1], match[2], agentId, session].join("|") };
}

async function fixture(t, { withParser = true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "radar-url-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bridge = path.join(root, "bridge");
  const dist = path.join(bridge, "dist");
  const bridgeFile = path.join(bridge, "targets.json");
  const config = { dataDir: path.join(bridge, "data"), targets: { first: target("first", oldChat) } };
  await fs.mkdir(dist, { recursive: true });
  await fs.mkdir(path.join(root, "state"));
  await fs.writeFile(path.join(root, "state", "config.json"), JSON.stringify({ handoff: { clawhandoffPath: bridge, bridgeConfigPath: bridgeFile } }));
  const save = () => fs.writeFile(bridgeFile, JSON.stringify(config));
  await save();
  await fs.writeFile(path.join(bridge, "package.json"), JSON.stringify({ type: "module" }));
  await fs.writeFile(path.join(dist, "index.js"), [
    'import {readFileSync} from "node:fs";',
    'export const loadBridgeConfig = file => JSON.parse(readFileSync(file,"utf8"));',
    'export class BridgeService { constructor(config){ this.config=config; } }',
    'export class BridgeStore {}',
  ].join("\n"));
  if (withParser) await fs.writeFile(path.join(dist, "config.js"), "export const parseBrowserSessionRoute = " + fixtureParser.toString());
  const resolve = url => consult({ ...cmdArgs, mode: "resolve-target", url }, { root });
  return { root, config, save, resolve, bridgeFile };
}

test("a pasted alias reuses its original id and exact bridge SQLite chat key; new sessions survive restart", async t => {
  const { root, config, resolve, bridgeFile } = await fixture(t);
  const original = await fs.readFile(bridgeFile, "utf8");
  const alias = oldChat.replace("previous-", "renamed-");
  assert.deepEqual(await resolve(alias), { ok: true, targetId: "first" });
  const { targetId } = await resolve(newChat);
  const runtime = await liveRuntime(root);
  assert.equal(runtime.targets.first.sessionUrl, oldChat);
  assert.equal(runtime.open().service.config.targets[targetId].sessionUrl, newChat);
  assert.deepEqual(runtime.targets[targetId].browserMcp, config.targets.first.browserMcp);
  assert.match(listedBrowserTargets(runtime).find(t => t.id === targetId).label, /fix/);
  assert.equal((await resolve(newChat.replace("fix-", "renamed-"))).targetId, targetId);
  assert.equal((await liveRuntime(root)).targets[targetId].sessionUrl, newChat);
  assert.equal(await fs.readFile(bridgeFile, "utf8"), original);
});

test("untrusted origins, mounts, routes and ambiguous profiles fail without selecting another session", async t => {
  const { root, config, resolve, save } = await fixture(t);
  for (const rejected of [
    newChat.replace("https:", "http:"), newChat.replace("robo.example", "robo.example.evil.test"),
    newChat.replace("/ui/", "/other/"), newChat.replace("/roboclaw/", "/main/"), newChat + "?token=x", newChat + "#fragment",
    newChat.replace("https://", "https://secret@"), site,
  ]) await assert.rejects(resolve(rejected), { code: "INVALID_ROBO_URL" });
  config.targets.other = target("other", site + "/chat/roboclaw/other");
  config.targets.other.browserMcp.command = "different-profile";
  await save();
  assert.equal((await resolve(oldChat.replace("previous-", "renamed-"))).targetId, "first");
  await assert.rejects(resolve(newChat), { code: "AMBIGUOUS_ROBO_PROFILE" });
  assert.deepEqual(Object.keys((await liveRuntime(root)).targets), ["first", "other"]);
  config.targets = {};
  await save();
  await assert.rejects(resolve(newChat), { code: "NO_ROBO_PROFILE" });
});

test("a saved target cannot change browser profiles; old bridges keep configured target selection", async t => {
  const { root, config, resolve, save } = await fixture(t);
  const { targetId } = await resolve(newChat);
  config.targets.first.recovery = { maxNudges: 3 };
  config.targets.second = target("second", site + "/chat/roboclaw/another");
  config.targets.second.browserMcp.command = "second-profile";
  await save();
  assert.equal((await resolve(newChat.replace("fix-", "retitled-"))).targetId, targetId);
  assert.deepEqual((await liveRuntime(root)).targets[targetId].recovery, config.targets.first.recovery);
  delete config.targets.second;
  config.targets.first.browserMcp.args = ["--profile=other"];
  await save();
  assert.equal((await liveRuntime(root)).targets[targetId], undefined);
  await assert.rejects(resolve(newChat), { code: "ROBO_PROFILE_CHANGED" });
  const legacy = await fixture(t, { withParser: false });
  assert.deepEqual(listedBrowserTargets(await liveRuntime(legacy.root)), [{ id: "first", label: "first" }]);
  await assert.rejects(legacy.resolve(newChat), { code: "ROBO_URL_UNSUPPORTED" });
});

test("concurrent CLI processes preserve both URLs and give equivalent aliases one target", async t => {
  const { root } = await fixture(t);
  const distinct = site + "/dashboard/roboclaw/different";
  const urls = [newChat, distinct, newChat.replace("fix-", "other-")];
  const replies = await Promise.all(urls.map(async url => {
    const { stdout } = await exec(process.execPath, [cli, "--repo", cmdArgs.repo, "--issue", "7", "--mode", "resolve-target", "--url", url],
      { env: { ...process.env, OPENCLAW_RADAR_WORKSPACE: root }, windowsHide: true });
    return JSON.parse(stdout);
  }));
  const [first, other, alias] = replies;
  assert.deepEqual(first, alias);
  assert.notEqual(first.targetId, other.targetId);
  const { targets } = await liveRuntime(root);
  assert.equal(Object.keys(targets).length, 3);
  assert.ok([newChat, urls[2]].includes(targets[first.targetId].sessionUrl));
  assert.equal(targets[other.targetId].sessionUrl, distinct);
});

const chromeMcpScript = "/tools/node_modules/chrome-devtools-mcp/build/src/bin/chrome-devtools-mcp.js";

test("per-chat Chrome DevTools log files share one browser without redirecting named chats", async t => {
  const { root, config, resolve, save, bridgeFile } = await fixture(t);
  const common = [chromeMcpScript, "--no-usage-statistics", "--no-performance-crux"];
  config.targets.first.browserMcp = { command: process.execPath, args: [...common, "--logFile", "first.log"] };
  config.targets.other = target("other", site + "/chat/roboclaw/other");
  config.targets.other.browserMcp = { command: process.execPath, args: [...common, "--logFile=other.log"] };
  await save();
  const original = await fs.readFile(bridgeFile, "utf8");
  const { targetId } = await resolve(newChat);
  assert.equal((await resolve(newChat.replace("fix-", "renamed-"))).targetId, targetId);
  const { targets } = await liveRuntime(root);
  assert.equal(Object.keys(targets).length, 3);
  assert.equal(targets[targetId].sessionUrl, newChat);
  assert.deepEqual(targets[targetId].browserMcp, { command: process.execPath, args: common });
  assert.deepEqual(targets.first, config.targets.first);
  assert.deepEqual(targets.other, config.targets.other);
  assert.equal(await fs.readFile(bridgeFile, "utf8"), original);
});

test("a legacy launch hash restores the saved chat even alongside a different Chrome profile", async t => {
  const { root, config, resolve, save } = await fixture(t);
  const originalArgs = [chromeMcpScript, "--userDataDir=profile-one", "--logFile", "first.log"];
  config.targets.first.browserMcp = { command: process.execPath, args: originalArgs };
  await save();
  const { targetId } = await resolve(newChat);
  const registryDir = path.join(root, "state", "robo-targets");
  const [registry] = (await fs.readdir(registryDir)).filter(name => name.endsWith(".json"));
  const file = path.join(registryDir, registry);
  const records = JSON.parse(await fs.readFile(file, "utf8"));
  records[0].profile = createHash("sha256").update(JSON.stringify([
    new URL(site).origin, "/ui", process.execPath, originalArgs,
  ])).digest("hex");
  await fs.writeFile(file, JSON.stringify(records));
  config.targets.other = target("other", site + "/chat/roboclaw/second");
  config.targets.other.browserMcp = { command: process.execPath, args: [chromeMcpScript, "--userDataDir=profile-two"] };
  await save();
  assert.equal((await resolve(newChat.replace("fix-", "updated-"))).targetId, targetId);
  const { targets } = await liveRuntime(root);
  assert.equal(targets[targetId].sessionUrl, newChat);
  assert.ok(targets[targetId].browserMcp.args.includes("--userDataDir=profile-one"));
  assert.ok(!targets[targetId].browserMcp.args.includes("--userDataDir=profile-two"));
  config.targets.first.browserMcp.args = [chromeMcpScript, "--userDataDir=profile-one", "--logFile", "rotated.log"];
  await save();
  assert.equal((await liveRuntime(root)).targets[targetId].sessionUrl, newChat);
});

test("connection settings and log-looking arguments for other programs keep profiles distinct", async t => {
  const { config, resolve, save } = await fixture(t);
  config.targets.other = target("other", site + "/chat/roboclaw/other");
  const variants = [
    i => [chromeMcpScript, "--userDataDir=profile-" + i],
    i => [chromeMcpScript, "--browserUrl=http://localhost:" + (9222 + i)],
    i => ["/tools/unrelated-mcp.js", "--logFile", i + ".log"],
    i => [chromeMcpScript, "--chromeArg", "--logFile=" + i + ".log"],
    i => [chromeMcpScript, "--", "--logFile", i + ".log"],
  ];
  for (const makeArgs of variants) {
    config.targets.first.browserMcp = { command: process.execPath, args: makeArgs(1) };
    config.targets.other.browserMcp = { command: process.execPath, args: makeArgs(2) };
    await save();
    await assert.rejects(resolve(newChat), { code: "AMBIGUOUS_ROBO_PROFILE" }, makeArgs(1).join(" "));
  }
});

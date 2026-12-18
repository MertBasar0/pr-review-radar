import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configure } from "../../scripts/setup-hud.mjs";

function setup(t: import("node:test").TestContext) {
  const root = mkdtempSync(join(tmpdir(), "radar first run "));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  return {root, path:join(root, "state", "config.json")};
}
const defaults = {ask: async () => "", command: () => "dev", log: () => {}};
test("Portable first run writes no credentials and never overwrites an existing config",async t=>{
  const {root,path}=setup(t);
  assert.equal(await configure(root,defaults),true);
  const data=readFileSync(path,"utf8");
  assert.equal(JSON.parse(data).viewerHandle,"dev");
  assert.deepEqual(JSON.parse(data).repositories,["openclaw/openclaw"]);
  assert.equal(await configure(root,{...defaults,command:()=>assert.fail(),ask:async()=>assert.fail()}),false);
  assert.equal(readFileSync(path,"utf8"),data);
});
test("Setup rejects invalid repo, missing GitHub login and unrelated directory before writing",async t=>{
  const {root,path}=setup(t);
  await assert.rejects(configure(root,{...defaults,ask:async()=>"../bad"}),/owner/);
  await assert.rejects(configure(root,{...defaults,command:()=>""}),/auth login/);
  await assert.rejects(configure(root,{...defaults,ask:async q=>q.startsWith("Local")?root:""}),/matching/);
  assert.equal(existsSync(path),false);
});
test("Setup accepts upstream remote of a fork and a clone path containing spaces",async t=>{
  const {root,path}=setup(t);
  await configure(root,{...defaults,ask:async q=>q.startsWith("Local")?root:"org/project",
    command:(file,args)=>file==="gh"?"dev":args.includes("remote")?"upstream git@github.com:org/project.git (fetch)":root});
  const config=JSON.parse(readFileSync(path,"utf8"));
  assert.equal(config.handoff.localRepoPath,root);
  assert.equal(config.watch.repo,"org/project");
});

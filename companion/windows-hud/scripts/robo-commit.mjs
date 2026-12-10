import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const sha = /^[0-9a-f]{40}$/;
function requireMatch(ok) {
  if (!ok) throw Object.assign(new Error("Robo’nun commit nesnesi doğrulanmış ağaç, taban veya commit kimliğiyle eşleşmedi."), { code: "INVALID_ROBO_COMMIT" });
}

export function readReportedCommit(rawReply) {
  const lines = [...String(rawReply).matchAll(/^RADAR_COMMIT_BASE64=([A-Za-z0-9+/]+={0,2})[ \t]*\r?$/gm)];
  requireMatch(lines.length === 1 && lines[0][1].length < 256 * 1024);
  const bytes = Buffer.from(lines[0][1], "base64");
  requireMatch(bytes.toString("base64") === lines[0][1]);
  const digest = createHash("sha1").update("commit " + bytes.length + "\0").update(bytes).digest("hex");
  return {bytes, digest};
}

export async function storeRoboCommit({gitDir, rawReply, expectedSha, expectedTree, baseSha}) {
  requireMatch([expectedSha,expectedTree,baseSha].every(s => sha.test(s)) && path.isAbsolute(gitDir));
  const {bytes, digest} = readReportedCommit(rawReply);
  const header = bytes.toString("utf8").split("\n\n",1)[0].split("\n");
  requireMatch(digest === expectedSha && header.filter(line => line.startsWith("tree ")).join() === "tree " + expectedTree &&
    header.filter(line => line.startsWith("parent ")).join() === "parent " + baseSha);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  const git = async (...args) => (await execute("git", ["--no-replace-objects","-c","core.hooksPath=/dev/null","-c","protocol.allow=never","--git-dir",gitDir,...args],
    {env:{...env,GIT_NO_LAZY_FETCH:"1",GIT_TERMINAL_PROMPT:"0"},windowsHide:true,timeout:15000})).stdout.trim();
  requireMatch(await git("rev-parse","--is-bare-repository") === "true");
  await git("cat-file","-e",expectedTree+"^{tree}");
  await git("cat-file","-e",baseSha+"^{commit}");
  const temp = await fs.mkdtemp(path.join(os.tmpdir(),"radar-commit-"));
  const ref = "refs/heads/radar-verified-" + expectedSha;
  try {
    const file = path.join(temp,"commit");
    await fs.writeFile(file,bytes,{flag:"wx"});
    requireMatch(await git("hash-object","-t","commit","-w","--",file) === expectedSha);
    // A retry can only adopt this ref if its full commit identity matches.
    try { await git("update-ref",ref,expectedSha,"0".repeat(40)); }
    catch (err) { if (await git("rev-parse","--verify",ref) !== expectedSha) throw err; }
    return {gitDir,sha:expectedSha,treeSha:expectedTree,ref};
  } finally { await fs.rm(temp,{recursive:true,force:true}); }
}

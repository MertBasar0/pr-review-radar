import child from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const root = process.env.OPENCLAW_RADAR_WORKSPACE;
async function run(file, args) {
  if (!["gh", "gh.exe"].includes(file) || args[0] !== "issue" || args[1] !== "view")
    throw Error("Unexpected external process or GitHub command");
  const n = Number(args[2]);
  await fs.appendFile(path.join(root, "reads.txt"), String(n) + "\n");
  if (n === 11) {
    await fs.writeFile(path.join(root, "sweep-entered"), "");
    const deadline = Date.now() + 10_000;
    for (;;) {
      try {
        await fs.access(path.join(root, "release-sweep"));
        break;
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      if (Date.now() > deadline) throw Error("Fixture barrier timed out");
      await delay(10);
    }
  }
  const row =
    n === 99
      ? { number: n }
      : {
          number: n,
          title: "Fixture " + n,
          state: "OPEN",
          url: "https://github.com/org/base/issues/" + n,
          labels: [],
          comments: [],
        };
  return { stdout: JSON.stringify(row), stderr: "" };
}
function patched(f, a, o, cb) {
  const fn = typeof o === "function" ? o : cb;
  run(f, a).then(
    (r) => fn?.(null, r.stdout, r.stderr),
    (e) => fn?.(e),
  );
}
patched[promisify.custom] = run;
child.execFile = patched;
syncBuiltinESMExports();

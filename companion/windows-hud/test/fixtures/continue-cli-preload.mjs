import child from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";

child.execFile = () => {
  throw Error("External program blocked");
};
child.spawn = (_file, args) => {
  const proc = new EventEmitter();
  proc.unref = () => {};
  process.nextTick(() => {
    if (process.env.SPAWN_FAIL === "1")
      return proc.emit("error", new Error("Fixture launch failure"));
    const snapshot = args[args.indexOf("--continue-message-file") + 1];
    fs.unlinkSync(process.env.TEST_DIALOG_PROMPT);
    fs.writeFileSync(
      path.join(process.env.OPENCLAW_RADAR_WORKSPACE, "captured.json"),
      JSON.stringify({ snapshot, body: fs.readFileSync(snapshot, "utf8") }),
    );
    proc.emit("spawn");
  });
  return proc;
};
syncBuiltinESMExports();

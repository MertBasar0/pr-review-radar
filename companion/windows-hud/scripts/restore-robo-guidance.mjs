import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { roboWorkFile } from "./handoff-store.mjs";
import { liveRuntime } from "./robo-consult.mjs";
import { roboWork } from "./robo-work.mjs";
import { readRecord } from "./state-files.mjs";
import { archiveMarkerFile } from "./work-identity.mjs";

// One local pass when the HUD opens. New turns save their own guidance.
export async function restoreRoboGuidance(root, { getRuntime = liveRuntime, restore = roboWork } = {}) {
  const dir = path.join(root, "state", "robo-work");
  const names = await fs.readdir(dir).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  let changed = 0, unavailable = 0, runtime;
  for (const name of names.filter(name => name.endsWith(".json"))) {
    try {
      const work = await readRecord(path.join(dir, name));
      if (!work?.handoffId || !work.turnId || path.basename(roboWorkFile(root, work.repo, work.issueNumber)) !== name) continue;
      const needsGuidance = [work, ...(work.followups || [])].some(t => t.dispatchState === "settled" &&
        t.requestId && t.turnId && t.handoffId && t.guidanceTurnId !== t.turnId);
      if (!needsGuidance || (await readRecord(archiveMarkerFile(root, work.repo, work.issueNumber, "robo")))?.archivedAt) continue;
      runtime ??= getRuntime(root);
      const result = await restore({mode:"hydrate-guidance", repo:work.repo, issue:work.issueNumber,
        expectedHandoffId:work.handoffId, expectedTurnId:work.turnId}, {root, runtime:await runtime});
      if (result.changed) changed++;
    } catch { unavailable++; }
  }
  return {changed, unavailable};
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const root = path.resolve(process.env.OPENCLAW_RADAR_WORKSPACE || path.join(path.dirname(fileURLToPath(import.meta.url)), ".."));
  console.log(JSON.stringify(await restoreRoboGuidance(root)));
}

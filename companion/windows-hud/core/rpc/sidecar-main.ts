import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AutomationPilot } from "../adapters/automation-pilot.ts";
import { ExternalSessionDiscovery } from "../adapters/external-session-discovery.ts";
import { LiveMutationAdapter } from "../adapters/live-mutation-adapter.ts";
import { LiveRadarSweepAdapter } from "../adapters/live-radar-sweep-adapter.ts";
import { SurfaceDiscoveryAdapter } from "../adapters/surface-discovery-adapter.ts";
import { ActionArbitrator } from "../domain/action-arbitrator.ts";
import { buildEmpiricalDemoCases } from "../store/demo-seed.ts";
import { WorkCaseStore } from "../store/work-case-store.ts";
import { OdakSahnesiSidecar } from "./sidecar-server.ts";

const { values } = parseArgs({
  options: {
    db: { type: "string" },
    "hud-root": { type: "string" },
    "import-legacy": { type: "string" },
    "sync-source": { type: "string" },
    "seed-demo-if-empty": { type: "boolean" },
    "live-mutations": { type: "boolean" },
    "robo-available": { type: "string" },
  },
});

const defaultHudRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const hudRoot = values["hud-root"] ? path.resolve(values["hud-root"]) : defaultHudRoot;
const syncSource = values["sync-source"]
  ? path.resolve(values["sync-source"])
  : values["import-legacy"]
    ? path.resolve(values["import-legacy"])
    : null;

const roboAvailable = values["robo-available"]
  ? !["false", "0", "no", "off"].includes(values["robo-available"].trim().toLowerCase())
  : true;

const dbPath = values.db ?? ":memory:";
const store = new WorkCaseStore(dbPath);

if (values["import-legacy"]) {
  await store.syncFromLegacyHudRoot(path.resolve(values["import-legacy"]));
} else if (syncSource) {
  await store.syncFromLegacyHudRoot(syncSource);
}

if (values["seed-demo-if-empty"] && store.listCases({ includeArchived: true }).length === 0) {
  store.upsertMany(buildEmpiricalDemoCases());
}

const arbitrator = new ActionArbitrator({ roboAvailable });
const liveAdapter = new LiveMutationAdapter({
  enabled: Boolean(values["live-mutations"]),
  hudRoot,
  ...(syncSource ? { configSourceRoot: syncSource } : {}),
});

const sessionDiscovery = new ExternalSessionDiscovery({ hudRoot });
const surfaceAdapter = new SurfaceDiscoveryAdapter({
  hudRoot,
  ...(syncSource ? { stateSourceRoot: syncSource } : {}),
});
const radarSweepAdapter = new LiveRadarSweepAdapter({
  hudRoot,
  stateSourceRoot: syncSource ?? hudRoot,
});
const automationPilot = new AutomationPilot({
  hudRoot,
  stateSourceRoot: syncSource ?? hudRoot,
  store,
  surfaceAdapter,
  radarSweepAdapter,
  sessionDiscovery,
});

const sidecar = new OdakSahnesiSidecar(store, arbitrator, {
  liveAdapter,
  syncSourceRoot: syncSource,
  sessionDiscovery,
  surfaceAdapter,
  radarSweepAdapter,
  automationPilot,
});
const rl = sidecar.attachStdio(process.stdin, process.stdout);

const shutdown = () => {
  automationPilot.stop();
  rl.close();
  store.close();
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

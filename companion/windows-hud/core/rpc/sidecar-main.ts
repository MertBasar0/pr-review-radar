import { parseArgs } from "node:util";
import { buildEmpiricalDemoCases } from "../store/demo-seed.ts";
import { WorkCaseStore } from "../store/work-case-store.ts";
import { OdakSahnesiSidecar } from "./sidecar-server.ts";

const { values } = parseArgs({
  options: {
    db: { type: "string" },
    "import-legacy": { type: "string" },
    "seed-demo-if-empty": { type: "boolean" },
  },
});

const dbPath = values.db ?? ":memory:";
const store = new WorkCaseStore(dbPath);

if (values["import-legacy"]) {
  await store.importFromLegacyHudRoot(values["import-legacy"]);
}

if (values["seed-demo-if-empty"] && store.listCases({ includeArchived: true }).length === 0) {
  store.upsertMany(buildEmpiricalDemoCases());
}

const sidecar = new OdakSahnesiSidecar(store);
const rl = sidecar.attachStdio(process.stdin, process.stdout);

const shutdown = () => {
  rl.close();
  store.close();
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

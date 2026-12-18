import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import type {
  AutomationStatusView,
  DetectedAgentTargetView,
  IntentMessage,
  ResumeSessionSpec,
  SurfaceDiscoverySnapshot,
  WorkCaseView,
} from "../../contracts/types.ts";
import { ALLOWED_INTENT_ACTIONS, canonicalCaseKey } from "../../contracts/types.ts";
import type { AutomationPilot } from "../adapters/automation-pilot.ts";
import { ExternalSessionDiscovery } from "../adapters/external-session-discovery.ts";
import type { LiveMutationAdapter } from "../adapters/live-mutation-adapter.ts";
import type {
  ActiveIssueRef,
  ActivePrRef,
  LiveRadarSweepAdapter,
} from "../adapters/live-radar-sweep-adapter.ts";
import { SurfaceDiscoveryAdapter } from "../adapters/surface-discovery-adapter.ts";
import { ActionArbitrator } from "../domain/action-arbitrator.ts";
import { WorkCase } from "../domain/work-case.ts";
import { WorkCaseStore } from "../store/work-case-store.ts";

export interface RpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface RpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: { errorCode?: string } };
}

const ALLOWED_RPC_METHODS: ReadonlySet<string> = new Set([
  "cases.list",
  "cases.get",
  "cases.importLegacy",
  "radar.sweep",
  "intent.dispatch",
  "surface.get",
  "surface.analyze",
  "surface.startIssue",
  "automation.get",
  "automation.set",
  "automation.tick",
  "session.bindResume",
  "ping",
]);

/**
 * Allowlisted JSON-RPC 2.0 Core Sidecar Broker for Option C (.NET WPF window <-> Node.js Core).
 * Unknown RPC methods are dropped/rejected immediately; the WebView2 scene only ever receives
 * pre-validated `WorkCaseView` projections and submits typed `IntentMessage` requests.
 */
export class OdakSahnesiSidecar {
  readonly store: WorkCaseStore;
  readonly arbitrator: ActionArbitrator;
  readonly liveAdapter: LiveMutationAdapter | null;
  readonly syncSourceRoot: string | null;
  readonly sessionDiscovery: ExternalSessionDiscovery | null;
  readonly surfaceAdapter: SurfaceDiscoveryAdapter | null;
  readonly radarSweepAdapter: LiveRadarSweepAdapter | null;
  readonly automationPilot: AutomationPilot | null;

  constructor(
    store: WorkCaseStore,
    arbitrator = new ActionArbitrator(),
    opts: {
      liveAdapter?: LiveMutationAdapter | null;
      syncSourceRoot?: string | null;
      sessionDiscovery?: ExternalSessionDiscovery | null;
      surfaceAdapter?: SurfaceDiscoveryAdapter | null;
      radarSweepAdapter?: LiveRadarSweepAdapter | null;
      automationPilot?: AutomationPilot | null;
    } = {},
  ) {
    this.store = store;
    this.arbitrator = arbitrator;
    this.liveAdapter = opts.liveAdapter ?? null;
    this.syncSourceRoot = opts.syncSourceRoot ?? null;
    this.sessionDiscovery = opts.sessionDiscovery ?? null;
    this.surfaceAdapter = opts.surfaceAdapter ?? null;
    this.radarSweepAdapter = opts.radarSweepAdapter ?? null;
    this.automationPilot = opts.automationPilot ?? null;
    if (this.liveAdapter?.agentBridge) {
      this.liveAdapter.agentBridge.setAsyncCaseUpdateListener((updatedWork) => {
        try {
          this.store.upsertCase(updatedWork);
        } catch {
          // Store may already be closed after short-lived unit test teardown.
        }
      });
    }
  }

  private async enrichViews(rawViews: WorkCaseView[]): Promise<WorkCaseView[]> {
    if (!this.sessionDiscovery) return rawViews;
    return await this.sessionDiscovery.enrichCaseViews(rawViews);
  }

  private async readAuxState(): Promise<{
    agentTargets: DetectedAgentTargetView[];
    discovery: SurfaceDiscoverySnapshot | null;
    automation: AutomationStatusView | null;
  }> {
    const [agentTargets, discovery] = await Promise.all([
      this.sessionDiscovery
        ? this.sessionDiscovery.readDetectedAgentTargets(this.syncSourceRoot, {
            roboAvailable: this.arbitrator.roboAvailable,
          })
        : Promise.resolve([]),
      this.surfaceAdapter ? this.surfaceAdapter.readSnapshot() : Promise.resolve(null),
    ]);
    const automation = this.automationPilot ? this.automationPilot.getStatus() : null;
    return { agentTargets, discovery, automation };
  }

  private readonly inFlightCases = new Map<string, {intentId: string; result: Promise<RpcResponse>}>();

  async handleRequest(req: RpcRequest): Promise<RpcResponse> {
    const params = req.method === "intent.dispatch" ? req.params?.intent as IntentMessage :
      req.method === "session.bindResume" ? req.params :
      req.method === "surface.startIssue" && req.params ? {
        caseKey: String(req.params.repo ?? "openclaw/openclaw") + "#" + req.params.issueNumber,
        intentId: req.params.intentId,
      } : undefined;
    if (!params?.caseKey || !params.intentId) return this.performRequest(req);
    const key = String(params.caseKey).toLowerCase();
    const intentId = String(params.intentId);
    const pending = this.inFlightCases.get(key);
    if (pending) {
      if (pending.intentId === intentId) return {...await pending.result, id: req.id ?? null};
      return {jsonrpc: "2.0", id: req.id ?? null, error: {code: -32000,
        message: "Bu kartta bir işlem devam ediyor.", data: {errorCode: "CASE_BUSY"}}};
    }
    const result = this.performRequest(req);
    this.inFlightCases.set(key, {intentId, result});
    try {return await result;} finally {this.inFlightCases.delete(key);}
  }

  private async performRequest(req: RpcRequest): Promise<RpcResponse> {
    const id = req.id ?? null;
    if (req.jsonrpc !== "2.0" || !ALLOWED_RPC_METHODS.has(req.method)) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32601,
          message: `Method "${String(req.method)}" is not in the sidecar allowlist.`,
          data: { errorCode: "METHOD_NOT_ALLOWLISTED" },
        },
      };
    }

    try {
      if (req.method === "ping") {
        return { jsonrpc: "2.0", id, result: { ok: true } };
      }

      if (req.method === "cases.list") {
        if (Boolean(req.params?.resync) && this.syncSourceRoot) {
          await this.store.syncFromLegacyHudRoot(this.syncSourceRoot);
        }
        const includeArchived = Boolean(req.params?.includeArchived);
        const projected: WorkCaseView[] = this.store
          .listCases({ includeArchived })
          .map((c) => this.arbitrator.projectView(c));
        const [views, aux, lastSweepAt] = await Promise.all([
          this.enrichViews(projected),
          this.readAuxState(),
          this.radarSweepAdapter ? this.radarSweepAdapter.getLastSweptAt() : Promise.resolve(null),
        ]);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            cases: views,
            agentTargets: aux.agentTargets,
            discovery: aux.discovery,
            automation: aux.automation,
            lastSweepAt,
            sweepInProgress: this.radarSweepAdapter?.isSweeping() ?? false,
          },
        };
      }

      if (req.method === "radar.sweep") {
        if (!this.radarSweepAdapter) {
          throw Object.assign(new Error("Canlı GitHub tarama adaptörü yapılandırılmamış."), {
            code: "RADAR_SWEEP_UNAVAILABLE",
          });
        }
        const activePrs: ActivePrRef[] = [];
        const activeIssues: ActiveIssueRef[] = [];
        for (const c of this.store.listCases({ includeArchived: false })) {
          const prNum =
            c.prFacts.binding?.number ??
            (c.identity.originKind === "pull_request" ? c.identity.number : null);
          if (prNum && prNum > 0) {
            activePrs.push({ repo: c.identity.repo, number: prNum });
          } else if (c.identity.originKind === "issue" && c.identity.number > 0) {
            activeIssues.push({ repo: c.identity.repo, number: c.identity.number });
          }
        }

        const sweepResult = await this.radarSweepAdapter.runLiveSweep(activePrs, activeIssues);
        this.sessionDiscovery?.invalidateCache();
        if (this.syncSourceRoot) {
          await this.store.syncFromLegacyHudRoot(
            this.syncSourceRoot,
            sweepResult.terminalPrUpdates,
          );
        }

        const includeArchived = Boolean(req.params?.includeArchived);
        const projected: WorkCaseView[] = this.store
          .listCases({ includeArchived })
          .map((c) => this.arbitrator.projectView(c));
        const [views, aux] = await Promise.all([
          this.enrichViews(projected),
          this.readAuxState(),
        ]);

        return {
          jsonrpc: "2.0",
          id,
          result: {
            ok: true,
            sweptAt: sweepResult.sweptAt,
            durationMs: sweepResult.durationMs,
            openPrCount: sweepResult.openPrCount,
            closedOrMergedCount: sweepResult.closedOrMergedCount,
            warning: sweepResult.warning,
            cases: views,
            agentTargets: aux.agentTargets,
            discovery: aux.discovery,
            automation: aux.automation,
            lastSweepAt: sweepResult.sweptAt,
            sweepInProgress: false,
          },
        };
      }

      if (req.method === "automation.get") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            ok: true,
            automation: this.automationPilot ? this.automationPilot.getStatus() : null,
          },
        };
      }

      if (req.method === "automation.set") {
        if (!this.automationPilot) {
          throw Object.assign(new Error("Otomasyon pilotu yapılandırılmamış."), {
            code: "AUTOMATION_UNAVAILABLE",
          });
        }
        const automation = await this.automationPilot.configure({
          enabled: Boolean(req.params?.enabled),
          ...(req.params?.targetAgentId
            ? { targetAgentId: String(req.params.targetAgentId) }
            : {}),
          ...(req.params?.intervalSec !== undefined
            ? { intervalSec: Number(req.params.intervalSec) }
            : {}),
          runImmediateTick: req.params?.runImmediateTick !== false,
        });
        return { jsonrpc: "2.0", id, result: { ok: true, automation } };
      }

      if (req.method === "automation.tick") {
        if (!this.automationPilot) {
          throw Object.assign(new Error("Otomasyon pilotu yapılandırılmamış."), {
            code: "AUTOMATION_UNAVAILABLE",
          });
        }
        const automation = await this.automationPilot.runTick();
        return { jsonrpc: "2.0", id, result: { ok: true, automation } };
      }

      if (req.method === "session.bindResume") {
        if (!this.liveAdapter?.agentBridge) {
          throw Object.assign(new Error("Canlı ajan köprüsü yapılandırılmamış."), {
            code: "BRIDGE_UNAVAILABLE",
          });
        }
        const caseKey = String(req.params?.caseKey ?? "").trim().toLowerCase();
        const work = this.store.getCase(caseKey);
        if (!work) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32004,
              message: `Case "${caseKey}" not found.`,
              data: { errorCode: "CASE_NOT_FOUND" },
            },
          };
        }
        const rawSpec = (req.params?.resumeSession ?? {}) as Partial<ResumeSessionSpec>;
        const assistantKind =
          rawSpec.assistantKind === "claude"
            ? "claude"
            : rawSpec.assistantKind === "agy"
              ? "agy"
              : "codex";
        const runtime = rawSpec.runtime === "wsl" ? "wsl" : "win32";
        const sessionId = String(rawSpec.sessionId ?? "").trim();
        const spec: ResumeSessionSpec = {
          assistantKind,
          sessionId,
          runtime,
          ...(rawSpec.cwd ? { cwd: String(rawSpec.cwd) } : {}),
          ...(rawSpec.label ? { label: String(rawSpec.label) } : {}),
        };
        const intentId = String(req.params?.intentId ?? `bind_resume_${Date.now()}`);
        const receipt = await this.liveAdapter.agentBridge.bindPriorSession(work, spec, intentId);
        this.store.upsertCase(work);
        this.store.recordReceipt(receipt);
        const [enriched] = await this.enrichViews([this.arbitrator.projectView(work)]);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            ok: true,
            receipt,
            case: enriched,
          },
        };
      }

      if (req.method === "surface.get") {
        const aux = await this.readAuxState();
        return { jsonrpc: "2.0", id, result: aux };
      }

      if (req.method === "surface.analyze") {
        if (!this.surfaceAdapter) {
          throw Object.assign(new Error("Yüzey analiz adaptörü yapılandırılmamış."), {
            code: "SURFACE_ADAPTER_UNAVAILABLE",
          });
        }
        const topic = String(req.params?.topic ?? "");
        const agent = req.params?.agent ? String(req.params.agent) : "auto";
        this.surfaceAdapter.startSurfaceAnalysis({ topic, agent });
        const discovery = await this.surfaceAdapter.readSnapshot();
        return { jsonrpc: "2.0", id, result: { ok: true, discovery } };
      }

      if (req.method === "surface.startIssue") {
        const repo = String(req.params?.repo ?? "openclaw/openclaw").trim().toLowerCase();
        const issueNumber = Number(req.params?.issueNumber ?? 0);
        const title = String(req.params?.title ?? `#${issueNumber}`).trim();
        const url = req.params?.url ? String(req.params.url) : `https://github.com/${repo}/issues/${issueNumber}`;
        const targetAgentId = String(req.params?.targetAgentId ?? "").trim();
        const postClaimComment = Boolean(req.params?.postClaimComment);
        const allowAnalysisOnly = Boolean(req.params?.allowAnalysisOnly);
        const overrideClaimCheck = Boolean(req.params?.overrideClaimCheck);
        const messageText = req.params?.messageText ? String(req.params.messageText) : undefined;
        const intentId = String(req.params?.intentId ?? `surface_start_${Date.now()}`);

        const caseKey = canonicalCaseKey(repo, issueNumber);
        const previous = this.store.getReceipt(intentId);
        if (previous && previous.caseKey === caseKey) {
          const current = this.store.getCase(caseKey);
          return {jsonrpc:"2.0", id, result:{receipt:previous,
            case:current ? this.arbitrator.projectView(current) : null, idempotentReplay:true}};
        }
        let work = this.store.getCase(caseKey);
        if (!work) {
          work = new WorkCase({
            repo,
            number: issueNumber,
            originKind: "issue",
            caseRole: "issue_work",
            title,
            url,
          });
          this.store.upsertCase(work);
        } else if (work.bridgeFacts.phase === "failed") {
          work.bridgeFacts.phase = "idle";
          work.bridgeFacts.errorCode = null;
          work.bridgeFacts.errorMessage = null;
        }

        const startIntent: IntentMessage = {
          intentId,
          caseKey,
          actionId: "claim_and_start_local",
          ...(targetAgentId ? { targetAgentId } : {}),
          postClaimComment,
          allowAnalysisOnly,
          overrideClaimCheck,
          ...(messageText ? { messageText } : {}),
        };

        const liveReceipt = this.liveAdapter
          ? await this.liveAdapter.executeIfApplicable(work, startIntent, this.arbitrator)
          : null;
        const receipt = liveReceipt ?? this.arbitrator.executeIntent(work, startIntent);
        this.store.upsertCase(work);
        this.store.recordReceipt(receipt);
        const [enriched] = await this.enrichViews([this.arbitrator.projectView(work)]);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            receipt,
            case: enriched,
          },
        };
      }

      if (req.method === "cases.get") {
        const caseKey = String(req.params?.caseKey ?? "");
        const found = this.store.getCase(caseKey);
        if (!found) {
          return {
            jsonrpc: "2.0",
            id,
            error: {
              code: -32004,
              message: `Case "${caseKey}" not found.`,
              data: { errorCode: "CASE_NOT_FOUND" },
            },
          };
        }
        return { jsonrpc: "2.0", id, result: { case: this.arbitrator.projectView(found) } };
      }

      if (req.method === "cases.importLegacy") {
        const hudRoot = String(req.params?.hudRoot ?? "");
        if (!hudRoot) {
          throw Object.assign(new Error("hudRoot is required."), { code: "INVALID_PARAMS" });
        }
        const imported = await this.store.importFromLegacyHudRoot(hudRoot);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            importedCount: imported.length,
            cases: imported.map((c) => this.arbitrator.projectView(c)),
          },
        };
      }

      if (req.method === "intent.dispatch") {
        const intent = req.params?.intent as IntentMessage | undefined;
        if (!intent || typeof intent.intentId !== "string" || typeof intent.caseKey !== "string") {
          throw Object.assign(new Error("Valid intent payload is required."), {
            code: "INVALID_INTENT",
          });
        }
        // Idempotent replay check on intentId
        const existingReceipt = this.store.getReceipt(intent.intentId);
        if (existingReceipt) {
          const current = this.store.getCase(intent.caseKey);
          return {
            jsonrpc: "2.0",
            id,
            result: {
              receipt: existingReceipt,
              case: current ? this.arbitrator.projectView(current) : null,
              idempotentReplay: true,
            },
          };
        }

        const work = this.store.getCase(intent.caseKey);
        if (!work) {
          throw Object.assign(new Error(`Case "${intent.caseKey}" not found.`), {
            code: "CASE_NOT_FOUND",
          });
        }
        if (!ALLOWED_INTENT_ACTIONS.has(intent.actionId)) {
          throw Object.assign(new Error(`Disallowed intent action "${intent.actionId}".`), {
            code: "DISALLOWED_ACTION",
          });
        }
        if (
          intent.expectedHandoffId !== undefined &&
          intent.expectedHandoffId !== (work.ownership.activeOwner.handoffId ?? null)
        ) {
          throw Object.assign(new Error("Active handoffId changed; refresh the case view."), {
            code: "STALE_HANDOFF",
          });
        }
        if (
          intent.expectedTurnId !== undefined &&
          intent.expectedTurnId !== (work.ownership.activeOwner.turnId ?? null)
        ) {
          throw Object.assign(new Error("Active turnId changed; refresh the case view."), {
            code: "STALE_TURN",
          });
        }

        if ((intent.expectedPrHead !== undefined && intent.expectedPrHead !== work.prFacts.headSha) ||
            (intent.expectedCandidateSha !== undefined && intent.expectedCandidateSha !== work.gitFacts.candidateSha)) {
          throw Object.assign(new Error("PR veya yerel aday değişti. Güncel commit’i kontrol et."), {code:"STALE_CHECKOUT"});
        }
        const liveReceipt = this.liveAdapter
          ? await this.liveAdapter.executeIfApplicable(work, intent, this.arbitrator)
          : null;
        const receipt = liveReceipt ?? this.arbitrator.executeIntent(work, intent);
        this.store.upsertCase(work);
        this.store.recordReceipt(receipt);
        const [enriched] = await this.enrichViews([this.arbitrator.projectView(work)]);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            receipt,
            case: enriched,
            idempotentReplay: false,
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Unhandled RPC method." },
      };
    } catch (err) {
      const e = err as Error & { code?: string };
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: e.message || "Sidecar execution error",
          data: { errorCode: e.code ?? "SIDECAR_ERROR" },
        },
      };
    }
  }

  attachStdio(input: Readable = process.stdin, output: Writable = process.stdout): readline.Interface {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed: RpcRequest;
      try {
        parsed = JSON.parse(trimmed) as RpcRequest;
      } catch {
        output.write(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32700, message: "Invalid JSON-RPC payload." },
          }) + "\n",
        );
        return;
      }
      void this.handleRequest(parsed).then((res) => {
        output.write(JSON.stringify(res) + "\n");
      });
    });
    return rl;
  }
}

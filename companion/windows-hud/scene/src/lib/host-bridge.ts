import type {
  ActionReceipt,
  AutomationStatusView,
  DetectedAgentTargetView,
  HarnessWindowKind,
  IntentMessage,
  OpenHarnessWindowInfo,
  ResumeSessionSpec,
  SurfaceDiscoverySnapshot,
  WorkCaseView,
} from "../../../contracts/types.ts";
import { ActionArbitrator } from "../../../core/domain/action-arbitrator.ts";
import type { WorkCase } from "../../../core/domain/work-case.ts";
import { buildEmpiricalDemoCases } from "../../../core/store/demo-seed.ts";

export type LayoutMode = "compact" | "wide";
export type HostThemeId =
  | "atlas"
  | "atlas-gece"
  | "obsidian"
  | "cyberpunk"
  | "light";

export interface HostStatePayload {
  cases: WorkCaseView[];
  agentTargets?: DetectedAgentTargetView[] | null;
  discovery?: SurfaceDiscoverySnapshot | null;
  automation?: AutomationStatusView | null;
  openHarnesses?: OpenHarnessWindowInfo[] | null;
  selectedCaseKey?: string | null;
  layoutMode?: LayoutMode;
  windowWidthDip?: number;
  topmost?: boolean;
  highContrast?: boolean;
  sidecarHealthy?: boolean;
  includeArchived?: boolean;
  sweepInProgress?: boolean;
  lastSweepAt?: string | null;
  sweepNotice?: string | null;
  lastReceipt?: ActionReceipt | null;
  lastError?: string | null;
}

export type SceneToHostEnvelope =
  | { type: "scene.ready"; includeArchived?: boolean }
  | { type: "cases.refresh"; includeArchived?: boolean; liveSweep?: boolean; silent?: boolean }
  | { type: "cases.select"; caseKey: string }
  | { type: "intent.dispatch"; intent: IntentMessage }
  | { type: "surface.analyze"; topic: string; agent?: string }
  | {
      type: "surface.startIssue";
      intentId: string;
      repo: string;
      issueNumber: number;
      title: string;
      url?: string;
      targetAgentId: string;
      postClaimComment?: boolean;
      allowAnalysisOnly?: boolean;
      overrideClaimCheck?: boolean;
      messageText?: string;
    }
  | {
      type: "automation.set";
      enabled: boolean;
      targetAgentId?: string;
      intervalSec?: number;
    }
  | { type: "automation.tick" }
  | {
      type: "session.bindResume";
      intentId: string;
      caseKey: string;
      resumeSession: ResumeSessionSpec;
    }
  | {
      type: "harness.focusWindow";
      harnessKind: HarnessWindowKind;
      worktreeHint?: string | null;
      numberHint?: string | null;
      titleHint?: string | null;
      copyText?: string | null;
    }
  | { type: "window.setLayoutMode"; mode: LayoutMode | "toggle" }
  | { type: "window.setTheme"; theme: HostThemeId }
  | { type: "window.setTopmost"; topmost: boolean }
  | { type: "window.minimizeToTray" }
  | { type: "clipboard.writeText"; text: string; label?: string };

export type HostToSceneEnvelope =
  | { type: "host.state"; payload: HostStatePayload }
  | {
      type: "host.windowMetrics";
      payload: {
        layoutMode: LayoutMode;
        windowWidthDip: number;
        topmost: boolean;
        highContrast: boolean;
      };
    }
  | {
      type: "host.intentResult";
      payload: {
        ok: boolean;
        receipt?: ActionReceipt;
        updatedCase?: WorkCaseView | null;
        idempotentReplay?: boolean;
        error?: string;
        errorCode?: string;
      };
    };

interface WebView2Bridge {
  postMessage: (message: string) => void;
  addEventListener: (
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ) => void;
  removeEventListener: (
    type: "message",
    listener: (event: MessageEvent<unknown>) => void,
  ) => void;
}

declare global {
  interface Window {
    chrome?: {
      webview?: WebView2Bridge;
    };
  }
}

export interface HostBridgeClient {
  readonly isNativeHost: boolean;
  send: (msg: SceneToHostEnvelope) => void;
  subscribe: (handler: (msg: HostToSceneEnvelope) => void) => () => void;
}

/**
 * Option C Typed Scene <-> WPF Host Message Client.
 * - Inside WPF WebView2 (`window.chrome?.webview` present): strictly posts allowlisted JSON intents
 *   to the C# `MessageBroker` and receives `WorkCaseView` projections from the Node sidecar.
 * - Standalone browser preview (`window.chrome?.webview` absent): runs an isolated in-memory demo
 *   using the 5 canonical empirical cases so `F2` can also be inspected standalone offline.
 */
export function createHostBridgeClient(): HostBridgeClient {
  const webview = typeof window !== "undefined" ? window.chrome?.webview : undefined;

  if (webview) {
    return {
      isNativeHost: true,
      send(msg: SceneToHostEnvelope) {
        webview.postMessage(JSON.stringify(msg));
      },
      subscribe(handler: (msg: HostToSceneEnvelope) => void) {
        const listener = (event: MessageEvent<unknown>) => {
          try {
            const parsed =
              typeof event.data === "string"
                ? (JSON.parse(event.data) as HostToSceneEnvelope)
                : (event.data as HostToSceneEnvelope);
            if (parsed && typeof parsed.type === "string") {
              handler(parsed);
            }
          } catch {
            // Ignore malformed host message.
          }
        };
        webview.addEventListener("message", listener);
        return () => webview.removeEventListener("message", listener);
      },
    };
  }

  // Standalone offline browser preview fallback (never active inside WPF WebView2)
  const arbitrator = new ActionArbitrator();
  const demoMap = new Map<string, WorkCase>(
    buildEmpiricalDemoCases().map((c) => [c.identity.caseKey, c]),
  );
  let includeArchived = false;
  let layoutMode: LayoutMode =
    typeof window !== "undefined" && window.innerWidth < 760 ? "compact" : "wide";
  let topmost = true;
  let demoAutomation: AutomationStatusView = {
    enabled: false,
    targetAgentId: "wsl-openclaw:codex",
    targetAgentLabel: "OpenClaw · GPT-5.5 Codex · gpt-5.6-sol",
    intervalSec: 60,
    sessionStartedAt: null,
    lastTickAt: null,
    nextTickAt: null,
    tickInProgress: false,
    activeCaseKey: null,
    activeIssueNumber: null,
    currentPhaseSummary: "Otomasyon kapalı.",
    stats: {
      sweepsCount: 0,
      claimedCount: 0,
      openedPrCount: 0,
      skippedOrStoppedCount: 0,
    },
    openedPrs: [],
    operations: [],
  };
  const listeners = new Set<(msg: HostToSceneEnvelope) => void>();

  const emit = (msg: HostToSceneEnvelope) => {
    for (const fn of listeners) fn(msg);
  };

  const projectAll = (): WorkCaseView[] =>
    [...demoMap.values()]
      .filter((c) => includeArchived || !c.archived)
      .map((c) => arbitrator.projectView(c));

  return {
    isNativeHost: false,
    send(msg: SceneToHostEnvelope) {
      if (msg.type === "scene.ready" || msg.type === "cases.refresh") {
        if (typeof msg.includeArchived === "boolean") {
          includeArchived = msg.includeArchived;
        }
        const nowIso = new Date().toISOString();
        const notice =
          msg.type === "cases.refresh" && msg.liveSweep && !msg.silent
            ? "Demo vakaları yenilendi."
            : null;
        queueMicrotask(() =>
          emit({
            type: "host.state",
            payload: {
              cases: projectAll(),
              automation: demoAutomation,
              layoutMode,
              windowWidthDip: typeof window !== "undefined" ? window.innerWidth : 1160,
              topmost,
              highContrast: false,
              sidecarHealthy: true,
              includeArchived,
              sweepInProgress: false,
              lastSweepAt: nowIso,
              sweepNotice: notice,
            },
          }),
        );
        return;
      }

      if (msg.type === "window.setLayoutMode") {
        layoutMode =
          msg.mode === "toggle" ? (layoutMode === "compact" ? "wide" : "compact") : msg.mode;
        emit({
          type: "host.windowMetrics",
          payload: {
            layoutMode,
            windowWidthDip: layoutMode === "compact" ? 440 : 1160,
            topmost,
            highContrast: false,
          },
        });
        return;
      }

      if (msg.type === "window.setTopmost") {
        topmost = msg.topmost;
        emit({
          type: "host.windowMetrics",
          payload: {
            layoutMode,
            windowWidthDip: layoutMode === "compact" ? 440 : 1160,
            topmost,
            highContrast: false,
          },
        });
        return;
      }

      if (msg.type === "clipboard.writeText") {
        void navigator.clipboard?.writeText(msg.text).catch(() => undefined);
        return;
      }

      if (msg.type === "automation.set" || msg.type === "automation.tick") {
        const nowIso = new Date().toISOString();
        if (msg.type === "automation.set") {
          demoAutomation = {
            ...demoAutomation,
            enabled: msg.enabled,
            targetAgentId: msg.targetAgentId ?? demoAutomation.targetAgentId,
            intervalSec: msg.intervalSec ?? demoAutomation.intervalSec,
            sessionStartedAt: msg.enabled ? nowIso : demoAutomation.sessionStartedAt,
            lastTickAt: nowIso,
            currentPhaseSummary: msg.enabled
              ? "Demo otomasyon açık — her 60 sn temiz aday taraması aktif."
              : "Otomasyon kullanıcı tarafından durduruldu.",
            operations: [
              {
                operationId: `demo_op_${Date.now()}`,
                timestamp: nowIso,
                caseKey: null,
                repo: "openclaw/openclaw",
                issueNumber: null,
                issueTitle: null,
                stage: msg.enabled ? "sweep" : "stopped",
                stageLabel: msg.enabled ? "TARAMA" : "DURDURULDU",
                summary: msg.enabled
                  ? `Otomasyon başlatıldı (${demoAutomation.targetAgentLabel}).`
                  : "Otomasyon durduruldu.",
                prNumber: null,
                prUrl: null,
                agentLabel: demoAutomation.targetAgentLabel,
              },
              ...demoAutomation.operations,
            ],
          };
        }
        emit({
          type: "host.state",
          payload: {
            cases: projectAll(),
            automation: demoAutomation,
            layoutMode,
            topmost,
            sidecarHealthy: true,
            includeArchived,
          },
        });
        return;
      }

      if (msg.type === "intent.dispatch") {
        const work = demoMap.get(msg.intent.caseKey);
        if (!work) {
          emit({
            type: "host.intentResult",
            payload: { ok: false, error: "Vaka bulunamadı.", errorCode: "CASE_NOT_FOUND" },
          });
          return;
        }
        try {
          const receipt = arbitrator.executeIntent(work, msg.intent);
          emit({
            type: "host.intentResult",
            payload: {
              ok: true,
              receipt,
              updatedCase: arbitrator.projectView(work),
              idempotentReplay: false,
            },
          });
          emit({
            type: "host.state",
            payload: {
              cases: projectAll(),
              automation: demoAutomation,
              layoutMode,
              topmost,
              sidecarHealthy: true,
              includeArchived,
              lastReceipt: receipt,
            },
          });
        } catch (err) {
          const e = err as Error & { code?: string };
          emit({
            type: "host.intentResult",
            payload: {
              ok: false,
              error: e.message,
              errorCode: e.code ?? "INTENT_FAILED",
            },
          });
        }
      }
    },
    subscribe(handler: (msg: HostToSceneEnvelope) => void) {
      listeners.add(handler);
      return () => {
        listeners.delete(handler);
      };
    },
  };
}

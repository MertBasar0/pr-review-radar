import type { JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  ActionId,
  ActionReceipt,
  AutomationStatusView,
  CaseRole,
  DetectedAgentTargetView,
  HarnessWindowKind,
  IntentMessage,
  OpenHarnessWindowInfo,
  PriorAssistantSessionHint,
  ResumeSessionSpec,
  SecondaryActionView,
  SurfaceDiscoverySnapshot,
  WorkCaseView,
} from "../../contracts/types.ts";
import { CaseAutomationOperationsCard } from "./components/AutomationPanel.tsx";
import { ConsultationDrawerContent } from "./components/ConsultationDrawer.tsx";
import { FocusDialog } from "./components/FocusDialog.tsx";
import { Icon } from "./components/Icon.tsx";
import {
  SurfaceDiscoveryPane,
  type SurfaceIssuePick,
} from "./components/SurfaceDiscoveryPane.tsx";
import { PolymorphicTurnResponseStage } from "./components/TurnResponseHandlers.tsx";
import {
  createHostBridgeClient,
  type HostThemeId,
  type LayoutMode,
} from "./lib/host-bridge.ts";
import { renderSafeMarkdown } from "./lib/markdown.ts";

type PaletteMode = "std" | "cb" | "mono";
type RoleFilter = "all" | "mine" | "coauthored" | "reviewed" | "issue";

const AGENT_EXECUTION_ACTIONS: ReadonlySet<ActionId> = new Set<ActionId>([
  "claim_and_start_local",
  "resolve_conflict_with_owner",
  "request_check_fix_from_owner",
  "narrow_candidate_scope",
  "address_review_feedback",
  "send_free_turn_message",
]);

type AgentPickerState =
  | {
      kind: "case_intent";
      partial: Omit<IntentMessage, "intentId" | "caseKey">;
      title: string;
    }
  | {
      kind: "surface_issue";
      pick: SurfaceIssuePick;
      title: string;
    };

function nextIntentId(prefix: string): string {
  return `${prefix}_${globalThis.crypto.randomUUID()}`;
}

function formatBytesMb(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 MB";
  return `${Math.round(bytes / 1_000_000)} MB`;
}

/**
 * Shape-coded role signature ("Atlas" §4.2):
 * Solid = my direct responsibility (`■`), Framed = shared (`▣`), Hollow = external/unopened (`○` / `◇`).
 */
function describeCaseRole(
  role: CaseRole,
  author?: string | null,
  hasBoundPr?: boolean,
): { glyph: string; railLabel: string; heroSignature: string; isReviewer: boolean } {
  const cleanAuthor = author ? author.replace(/-bot$/i, "") : null;
  switch (role) {
    case "reviewed_pr":
      return {
        glyph: "○",
        railLabel: cleanAuthor ? `İncelediğim · @${cleanAuthor}` : "İncelediğim PR",
        heroSignature: cleanAuthor ? `İncelediğim PR · @${cleanAuthor}` : "İncelediğim PR",
        isReviewer: true,
      };
    case "coauthored_pr":
      return {
        glyph: "▣",
        railLabel: cleanAuthor ? `Ortak · @${cleanAuthor}` : "Ortak PR",
        heroSignature: cleanAuthor ? `Ortak PR · @${cleanAuthor}` : "Ortak PR",
        isReviewer: false,
      };
    case "authored_pr":
      return {
        glyph: "■",
        railLabel: "Benim PR'ım",
        heroSignature: "Benim PR'ım",
        isReviewer: false,
      };
    case "issue_work":
    default:
      return {
        glyph: "◇",
        railLabel: hasBoundPr ? "Issue → PR" : "Issue",
        heroSignature: hasBoundPr ? "Issue · PR bağlı" : "Issue · PR yok",
        isReviewer: false,
      };
  }
}

const VALID_THEMES: ReadonlySet<HostThemeId> = new Set<HostThemeId>([
  "atlas",
  "atlas-gece",
  "obsidian",
  "cyberpunk",
  "light",
]);

function readStoredTheme(): HostThemeId {
  try {
    const saved = globalThis.localStorage?.getItem("odak_theme_v3");
    if (saved && VALID_THEMES.has(saved as HostThemeId)) {
      return saved as HostThemeId;
    }
  } catch {
    // Ignore storage restriction.
  }
  return "atlas";
}

function extractWorktreeBasename(wt?: string | null): string | null {
  if (!wt) return null;
  const parts = wt.replace(/\\/g, "/").replace(/\/+$/, "").split("/");
  return parts.at(-1) || null;
}

function harnessKindForPriorSession(ps: PriorAssistantSessionHint): HarnessWindowKind {
  if (ps.assistantKind === "antigravity") return "antigravity";
  if (ps.assistantKind === "agy") {
    return ps.runtime === "wsl" ? "openclaw_terminal" : "antigravity";
  }
  if (ps.assistantKind === "claude") return "claude";
  if (ps.assistantKind === "codex") return "codex";
  return "openclaw_terminal";
}

function harnessKindForActiveOwner(
  targetId?: string,
  provider?: string,
  label?: string,
): HarnessWindowKind | null {
  const blob = `${targetId ?? ""} ${provider ?? ""} ${label ?? ""}`.toLowerCase();
  if (!blob.trim() || blob.includes("local-worktree")) return null;
  if (blob.includes("antigravity")) return "antigravity";
  if (blob.includes("openclaw")) return "openclaw_terminal";
  if (blob.includes("claude")) return "claude";
  if (blob.includes("codex")) return "codex";
  return "openclaw_terminal";
}

function formatSweepClock(iso: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toLocaleTimeString("tr-TR", {
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return null;
  }
}

export function App(): JSX.Element {
  const bridge = useMemo(() => createHostBridgeClient(), []);

  const [cases, setCases] = useState<WorkCaseView[]>([]);
  const [agentTargets, setAgentTargets] = useState<DetectedAgentTargetView[]>([]);
  const [discovery, setDiscovery] = useState<SurfaceDiscoverySnapshot | null>(null);
  const [automation, setAutomation] = useState<AutomationStatusView | null>(null);
  const [openHarnesses, setOpenHarnesses] = useState<OpenHarnessWindowInfo[]>([]);
  const [discoveryOpen, setDiscoveryOpen] = useState(false);
  const seenAutoPrsRef = useRef<Set<number>>(new Set());
  const autoPrBootstrappedRef = useRef<boolean>(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() =>
    typeof window !== "undefined" && window.innerWidth < 760 ? "compact" : "wide",
  );
  const [theme, setTheme] = useState<HostThemeId>(readStoredTheme);
  const [palette, setPalette] = useState<PaletteMode>("std");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [sweepInProgress, setSweepInProgress] = useState(false);
  const [lastSweepAt, setLastSweepAt] = useState<string | null>(null);

  const [searchQuery, setSearchQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");

  const [inFlight, setInFlight] = useState(false);
  const [visualBusy, setVisualBusy] = useState(false);
  const busyTimerRef = useRef<number | null>(null);

  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);
  const [consultOpen, setConsultOpen] = useState(false);
  const [transferModalOpen, setTransferModalOpen] = useState(false);
  const [pausedModalOpen, setPausedModalOpen] = useState(false);
  const [closureModalOpen, setClosureModalOpen] = useState(false);

  const [agentPicker, setAgentPicker] = useState<AgentPickerState | null>(null);
  const [chosenAgentId, setChosenAgentId] = useState<string>("wsl-openclaw:codex");
  const [chosenResumeSpec, setChosenResumeSpec] = useState<ResumeSessionSpec | null>(null);
  const [pickerPromptText, setPickerPromptText] = useState<string>("");
  const [pickerPostClaim, setPickerPostClaim] = useState<boolean>(false);
  const [pickerAnalysisOnly, setPickerAnalysisOnly] = useState<boolean>(false);

  const [selectedOptionByCase, setSelectedOptionByCase] = useState<Record<string, string>>({});
  const [selectedPubsByCase, setSelectedPubsByCase] = useState<Record<string, string[]>>({});
  const [fixDraftByCase, setFixDraftByCase] = useState<Record<string, string>>({});
  const [freeChatByCase, setFreeChatByCase] = useState<Record<string, string>>({});
  const [cleanDiskChecked, setCleanDiskChecked] = useState(true);
  const [forceCleanDirtyChecked, setForceCleanDirtyChecked] = useState(true);

  const showToast = (kind: "ok" | "err", text: string) => {
    setToast({ kind, text });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(
      () => setToast(null),
      kind === "err" ? 12_000 : 5_000,
    );
  };

  const beginFlight = () => {
    setInFlight(true);
    if (busyTimerRef.current !== null) window.clearTimeout(busyTimerRef.current);
    busyTimerRef.current = window.setTimeout(() => setVisualBusy(true), 180);
  };

  const endFlight = () => {
    setInFlight(false);
    if (busyTimerRef.current !== null) {
      window.clearTimeout(busyTimerRef.current);
      busyTimerRef.current = null;
    }
    setVisualBusy(false);
  };

  useEffect(() => {
    try {
      globalThis.localStorage?.setItem("odak_theme_v3", theme);
    } catch {
      // Ignore storage restriction.
    }
    if (typeof document !== "undefined") {
      document.documentElement.setAttribute("data-theme", theme);
    }
    bridge.send({ type: "window.setTheme", theme });
  }, [theme, bridge]);

  useEffect(() => {
    if (typeof document !== "undefined") {
      document.documentElement.setAttribute("data-palette", palette);
    }
  }, [palette]);

  useEffect(() => {
    if (!actionsMenuOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setActionsMenuOpen(false);
    };
    const onPointerDown = (e: MouseEvent) => {
      if (actionsMenuRef.current && !actionsMenuRef.current.contains(e.target as Node)) {
        setActionsMenuOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [actionsMenuOpen]);

  useEffect(() => {
    const onResize = () => {
      setLayoutMode(window.innerWidth < 760 ? "compact" : "wide");
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  useEffect(() => {
    const unsub = bridge.subscribe((msg) => {
      if (msg.type === "host.state") {
        const incoming = msg.payload.cases ?? [];
        setCases(incoming);
        if (Array.isArray(msg.payload.agentTargets)) {
          const targets = msg.payload.agentTargets;
          setAgentTargets(targets);
          setChosenAgentId((prev) => {
            if (targets.some((a) => a.id === prev)) return prev;
            const firstOpenClaw = targets.find((a) => a.ready && a.id.includes("openclaw"));
            return firstOpenClaw?.id ?? targets[0]?.id ?? "wsl-openclaw:codex";
          });
        }
        if (msg.payload.discovery !== undefined) {
          setDiscovery(msg.payload.discovery ?? null);
        }
        if (Array.isArray(msg.payload.openHarnesses)) {
          setOpenHarnesses(msg.payload.openHarnesses);
        }
        if (msg.payload.automation !== undefined) {
          const nextAuto = msg.payload.automation ?? null;
          setAutomation(nextAuto);
          if (nextAuto) {
            if (!autoPrBootstrappedRef.current) {
              for (const pr of nextAuto.openedPrs) {
                seenAutoPrsRef.current.add(pr.prNumber);
              }
              autoPrBootstrappedRef.current = true;
            } else {
              for (const pr of nextAuto.openedPrs) {
                if (!seenAutoPrsRef.current.has(pr.prNumber)) {
                  seenAutoPrsRef.current.add(pr.prNumber);
                  showToast(
                    "ok",
                    `Otomasyon yeni PR açtı: PR #${pr.prNumber} (#${pr.issueNumber} — ${pr.issueTitle})`,
                  );
                }
              }
            }
          }
        }
        if (msg.payload.layoutMode) {
          setLayoutMode(msg.payload.layoutMode);
        }
        if (msg.payload.highContrast) {
          setPalette("mono");
        }
        if (typeof msg.payload.includeArchived === "boolean") {
          setIncludeArchived(msg.payload.includeArchived);
        }
        if (typeof msg.payload.sweepInProgress === "boolean") {
          setSweepInProgress(msg.payload.sweepInProgress);
        }
        if (msg.payload.lastSweepAt !== undefined) {
          setLastSweepAt(msg.payload.lastSweepAt ?? null);
        }
        setSelectedKey((prev) => {
          if (
            msg.payload.selectedCaseKey &&
            incoming.some((c) => c.identity.caseKey === msg.payload.selectedCaseKey)
          ) {
            return msg.payload.selectedCaseKey;
          }
          if (prev && incoming.some((c) => c.identity.caseKey === prev)) {
            return prev;
          }
          return incoming[0]?.identity.caseKey ?? null;
        });
        if (msg.payload.lastError) {
          showToast("err", msg.payload.lastError);
        } else if (msg.payload.sweepNotice) {
          showToast("ok", msg.payload.sweepNotice);
        }
        endFlight();
      } else if (msg.type === "host.windowMetrics") {
        setLayoutMode(msg.payload.layoutMode);
        if (msg.payload.highContrast) {
          setPalette("mono");
        }
      } else if (msg.type === "host.intentResult") {
        endFlight();
        if (!msg.payload.ok) {
          showToast("err", msg.payload.error ?? "İşlem çekirdek kuralları tarafından reddedildi.");
          return;
        }
        const rec: ActionReceipt | undefined = msg.payload.receipt;
        if (rec) {
          if (rec.clipboardText) {
            void navigator.clipboard?.writeText(rec.clipboardText).catch(() => undefined);
          }
          showToast("ok", rec.summary);
        }
        if (msg.payload.updatedCase) {
          const updated = msg.payload.updatedCase;
          setCases((prev) => {
            if (!includeArchived && updated.archived) {
              return prev.filter((c) => c.identity.caseKey !== updated.identity.caseKey);
            }
            const exists = prev.some((c) => c.identity.caseKey === updated.identity.caseKey);
            if (!exists) {
              return [updated, ...prev];
            }
            return prev.map((c) =>
              c.identity.caseKey === updated.identity.caseKey ? updated : c,
            );
          });
          setSelectedKey(updated.identity.caseKey);
          setDiscoveryOpen(false);
        }
      }
    });

    bridge.send({ type: "scene.ready", includeArchived: false });
    bridge.send({ type: "window.setTheme", theme });
    return unsub;
  }, [bridge]);

  const roleCounts = useMemo(() => {
    let mine = 0;
    let coauthored = 0;
    let reviewed = 0;
    let issue = 0;
    for (const c of cases) {
      if (c.identity.caseRole === "authored_pr") mine++;
      else if (c.identity.caseRole === "coauthored_pr") coauthored++;
      else if (c.identity.caseRole === "reviewed_pr") reviewed++;
      else issue++;
    }
    return { all: cases.length, mine, coauthored, reviewed, issue };
  }, [cases]);

  const filteredCases = useMemo(() => {
    const q = searchQuery.trim().toLowerCase().replace(/^#/, "");
    return cases.filter((c) => {
      if (roleFilter === "mine" && c.identity.caseRole !== "authored_pr") return false;
      if (roleFilter === "coauthored" && c.identity.caseRole !== "coauthored_pr") return false;
      if (roleFilter === "reviewed" && c.identity.caseRole !== "reviewed_pr") return false;
      if (roleFilter === "issue" && c.identity.caseRole !== "issue_work") return false;

      if (!q) return true;
      const numMatch = String(c.identity.number).includes(q);
      const prMatch = c.prFacts.binding ? String(c.prFacts.binding.number).includes(q) : false;
      const titleMatch = c.identity.title.toLowerCase().includes(q);
      const authorMatch = (c.identity.prAuthor ?? "").toLowerCase().includes(q.replace(/^@/, ""));
      const ownerMatch = c.activeOwner.shortLabel.toLowerCase().includes(q);
      const stampMatch = (c.verdict?.stamp ?? "").toLowerCase().includes(q);
      return numMatch || prMatch || titleMatch || authorMatch || ownerMatch || stampMatch;
    });
  }, [cases, roleFilter, searchQuery]);

  const activeCase: WorkCaseView | null = useMemo(() => {
    if (filteredCases.length === 0) return null;
    return filteredCases.find((c) => c.identity.caseKey === selectedKey) ?? filteredCases[0] ?? null;
  }, [filteredCases, selectedKey]);

  const yourTurnCount = cases.filter((c) => c.urgency === "your_turn").length;
  const waitingCount = cases.filter((c) => c.urgency === "waiting").length;
  const startingCount = cases.filter((c) => c.verdict?.stamp === "BAŞLATILIYOR").length;
  const totalPausedCount = cases.reduce((acc, c) => acc + c.pausedOwners.length, 0);
  const activeIssueNumbers = useMemo(() => {
    const nums = new Set<number>();
    for (const c of cases) {
      nums.add(c.identity.number);
      if (c.prFacts.binding?.number) nums.add(c.prFacts.binding.number);
    }
    return nums;
  }, [cases]);
  const discoveryTotalCount =
    (discovery?.candidates.length ?? 0) + (discovery?.brief?.openIssues.length ?? 0);

  useEffect(() => {
    if (!bridge.isNativeHost) return;
    const autoActive = Boolean(automation?.enabled) || Boolean(automation?.tickInProgress);
    const hasBackgroundWork =
      waitingCount > 0 || Boolean(discovery?.analysisRunning) || autoActive;
    if (!hasBackgroundWork) return;
    const intervalMs = startingCount > 0 ? 2_000 : autoActive ? 3_000 : 4_500;
    const timer = window.setInterval(() => {
      bridge.send({ type: "cases.refresh", includeArchived, liveSweep: false, silent: true });
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [
    bridge,
    waitingCount,
    startingCount,
    discovery?.analysisRunning,
    automation?.enabled,
    automation?.tickInProgress,
    includeArchived,
  ]);

  useEffect(() => {
    if (!bridge.isNativeHost) return;
    const timer = window.setInterval(() => {
      bridge.send({ type: "cases.refresh", includeArchived, liveSweep: true, silent: true });
    }, 4 * 60_000);
    return () => window.clearInterval(timer);
  }, [bridge, includeArchived]);

  const openAgentPickerForCase = (partial: Omit<IntentMessage, "intentId" | "caseKey">) => {
    if (!activeCase) return;
    const resumablePrior = activeCase.priorSessions?.find(
      (s): s is PriorAssistantSessionHint & { assistantKind: "codex" | "claude" | "agy" } =>
        s.canContinueInHud &&
        (s.assistantKind === "codex" ||
          s.assistantKind === "claude" ||
          s.assistantKind === "agy"),
    );
    if (resumablePrior) {
      setChosenResumeSpec({
        assistantKind: resumablePrior.assistantKind,
        sessionId: resumablePrior.sessionId,
        runtime: resumablePrior.runtime === "wsl" ? "wsl" : "win32",
        cwd: activeCase.gitFacts.worktreePath ?? resumablePrior.cwd,
        label: resumablePrior.label,
      });
    } else {
      setChosenResumeSpec(null);
      const hasAgyHint = activeCase.priorSessions?.some((s) => s.assistantKind === "antigravity");
      if (hasAgyHint && agentTargets.some((t) => t.id === "antigravity-ide")) {
        setChosenAgentId((prev) => prev || "antigravity-ide");
      }
    }
    const isNoNewFixFailure = /no-new-fix-pr/i.test(activeCase.verdict?.sentence ?? "");
    setPickerPromptText(partial.messageText ?? "");
    setPickerPostClaim(false);
    setPickerAnalysisOnly(isNoNewFixFailure);
    setAgentPicker({
      kind: "case_intent",
      partial,
      title: `#${activeCase.identity.number} İçin Oturuma Devam Et (Resume) veya Asistan Seç`,
    });
  };

  const isHarnessWindowOpen = (kind: HarnessWindowKind | null): boolean => {
    if (!kind) return false;
    return openHarnesses.some(
      (h) =>
        h.harnessKind === kind ||
        ((kind === "claude" || kind === "codex") && h.harnessKind === "openclaw_terminal"),
    );
  };

  const handleFocusHarnessWindow = (
    kind: HarnessWindowKind,
    opts?: { titleHint?: string | null; copyText?: string | null },
  ) => {
    const wtHint = extractWorktreeBasename(activeCase?.gitFacts.worktreePath);
    const numHint = activeCase
      ? String(activeCase.prFacts.binding?.number ?? activeCase.identity.number)
      : null;
    bridge.send({
      type: "harness.focusWindow",
      harnessKind: kind,
      worktreeHint: wtHint,
      numberHint: numHint,
      titleHint: opts?.titleHint ?? null,
      copyText: opts?.copyText ?? null,
    });
  };

  const handleBindPriorSession = (ps: PriorAssistantSessionHint) => {
    if (!activeCase || inFlight) return;
    if (
      ps.assistantKind !== "codex" &&
      ps.assistantKind !== "claude" &&
      ps.assistantKind !== "agy"
    ) {
      return;
    }
    beginFlight();
    bridge.send({
      type: "session.bindResume",
      intentId: nextIntentId("bind_resume"),
      caseKey: activeCase.identity.caseKey,
      resumeSession: {
        assistantKind: ps.assistantKind,
        sessionId: ps.sessionId,
        runtime: ps.runtime === "wsl" ? "wsl" : "win32",
        cwd: activeCase.gitFacts.worktreePath ?? ps.cwd,
        label: ps.label,
      },
    });
  };

  const dispatchIntent = (partial: Omit<IntentMessage, "intentId" | "caseKey">) => {
    if (!activeCase || inFlight) return;
    const needsAgentChoice =
      bridge.isNativeHost &&
      agentTargets.length > 0 &&
      !partial.targetAgentId &&
      !partial.resumeSession &&
      !activeCase.activeOwner.handoffId &&
      activeCase.activeOwner.kind !== "robo" &&
      AGENT_EXECUTION_ACTIONS.has(partial.actionId);

    if (needsAgentChoice) {
      setActionsMenuOpen(false);
      openAgentPickerForCase(partial);
      return;
    }

    beginFlight();
    setActionsMenuOpen(false);
    bridge.send({
      type: "intent.dispatch",
      intent: {
        intentId: nextIntentId(partial.actionId),
        caseKey: activeCase.identity.caseKey,
        expectedHandoffId: activeCase.activeOwner.handoffId ?? null,
        expectedTurnId: activeCase.activeOwner.turnId ?? null,
        ...partial,
      },
    });
  };

  const handleCopyText = (text: string, label: string) => {
    bridge.send({ type: "clipboard.writeText", text, label });
    showToast("ok", `${label} panoya kopyalandı.`);
  };

  const caseKey = activeCase?.identity.caseKey ?? "";
  const defaultPubIds = useMemo(() => {
    const pubs = activeCase?.responseStage.publications ?? [];
    return pubs.filter((p) => p.selected && p.scrubClean).map((p) => p.id);
  }, [activeCase]);

  const selectedPubSet = useMemo(() => {
    const stored = selectedPubsByCase[caseKey];
    return new Set(stored ?? defaultPubIds);
  }, [selectedPubsByCase, caseKey, defaultPubIds]);

  const fixPromptDraft =
    fixDraftByCase[caseKey] ??
    activeCase?.responseStage.draftFixPrompt ??
    "Başarısız kontrolü kök neden düzeyinde düzeltip testleri yeniden doğrula.";

  const selectedOptionId =
    selectedOptionByCase[caseKey] ??
    activeCase?.responseStage.selectedOptionId ??
    activeCase?.responseStage.options?.[0]?.id;

  const freeChatValue = freeChatByCase[caseKey] ?? "";

  const handlePrimaryCta = () => {
    if (!activeCase?.primaryAction || inFlight) return;
    const act = activeCase.primaryAction;

    if (act.actionId === "prepare_ci_approval_request" && activeCase.responseStage.ciApprovalNote) {
      handleCopyText(activeCase.responseStage.ciApprovalNote, "Fork CI onay notu");
    }

    if (act.actionId === "approve_publications") {
      dispatchIntent({
        actionId: act.actionId,
        selectedPublicationIds: [...selectedPubSet],
      });
      return;
    }

    if (
      act.actionId === "stand_down_duplicate" ||
      act.actionId === "resolve_guided_decision" ||
      act.actionId === "inspect_reviewed_pr_updates"
    ) {
      dispatchIntent({
        actionId: act.actionId,
        selectedOptionId,
        cleanDisk: cleanDiskChecked,
      });
      return;
    }

    if (
      act.actionId === "request_check_fix_from_owner" ||
      act.actionId === "narrow_candidate_scope"
    ) {
      dispatchIntent({
        actionId: act.actionId,
        messageText: fixPromptDraft,
      });
      return;
    }

    if (act.actionId === "archive_and_clean") {
      dispatchIntent({
        actionId: "archive_and_clean",
        cleanDisk: cleanDiskChecked,
        forceCleanDirty: cleanDiskChecked && forceCleanDirtyChecked,
      });
      return;
    }

    dispatchIntent({ actionId: act.actionId });
  };

  const handleFreeChatSubmit = (e?: Event) => {
    e?.preventDefault();
    if (!activeCase || inFlight) return;
    const trimmed = freeChatValue.trim();
    if (!trimmed && activeCase.contextAttachments.length === 0) return;
    dispatchIntent({
      actionId: "send_free_turn_message",
      messageText: trimmed,
    });
    setFreeChatByCase((prev) => ({ ...prev, [caseKey]: "" }));
  };

  const handleSecondarySelect = (sec: SecondaryActionView) => {
    setActionsMenuOpen(false);
    if (sec.actionId === "consult_peer_agent") {
      setConsultOpen(true);
      return;
    }
    if (sec.actionId === "draft_reviewer_verdict" || sec.actionId === "dismiss_reviewed_pr") {
      dispatchIntent({ actionId: sec.actionId });
      return;
    }
    if (sec.actionId === "transfer_ownership" || sec.actionId === "start_robo_work") {
      if (sec.actionId === "start_robo_work") {
        dispatchIntent({ actionId: "start_robo_work" });
      } else {
        setTransferModalOpen(true);
      }
      return;
    }
    if (sec.actionId === "resume_paused_owner" && sec.pausedId) {
      dispatchIntent({ actionId: "resume_paused_owner", pausedId: sec.pausedId });
      return;
    }
    if (sec.actionId === "archive_and_clean") {
      setClosureModalOpen(true);
    }
  };

  const activeRoleMeta = activeCase
    ? describeCaseRole(
        activeCase.identity.caseRole,
        activeCase.identity.prAuthor,
        Boolean(activeCase.prFacts.binding),
      )
    : null;

  const activeDisplayNumber = activeCase
    ? (activeCase.prFacts.binding?.number ?? activeCase.identity.number)
    : 0;

  const activeExternalUrl = activeCase
    ? (activeCase.prFacts.binding?.url ??
      activeCase.identity.url ??
      `https://github.com/${activeCase.identity.repo}/${
        activeCase.identity.originKind === "pull_request" || activeCase.prFacts.binding
          ? "pull"
          : "issues"
      }/${activeDisplayNumber}`)
    : "#";

  const activeOwnerHarnessKind = activeCase
    ? harnessKindForActiveOwner(
        activeCase.activeOwner.targetId,
        activeCase.activeOwner.provider,
        activeCase.activeOwner.label,
      )
    : null;
  const activeOwnerWindowOpen = Boolean(
    activeCase?.activeOwner.handoffId && isHarnessWindowOpen(activeOwnerHarnessKind),
  );

  const sweepClock = formatSweepClock(lastSweepAt);

  return (
    <div
      className="ds-app odak-app"
      data-theme={theme}
      data-palette={palette}
      data-layout={layoutMode}
      data-consult-open={consultOpen && !discoveryOpen && layoutMode === "wide" ? "true" : "false"}
    >
      {/* LAYER 1: Plain-Text Instrument Topbar (Zero Pill Soup, Read-Only Consult Counter) */}
      <header className="ds-topbar telemetry-strip" aria-label="Odak Sahnesi durum ve görünüm şeridi">
        <div className="ds-topbar-left">
          <span className="ds-wordmark">Odak Sahnesi</span>
          <span className="ds-topbar-counts">
            <strong>{yourTurnCount}</strong> sıra sende
            <span className="ds-hide-compact">
              {waitingCount > 0 ? (
                <>
                  {" · "}
                  <strong>{waitingCount}</strong> bekliyor
                </>
              ) : null}
              {roleCounts.reviewed > 0 ? (
                <>
                  {" · "}
                  <strong>{roleCounts.reviewed}</strong> incelediğim
                </>
              ) : null}
              {" · "}
              <strong>{totalPausedCount}</strong> askıda
            </span>
          </span>
        </div>

        <div className="ds-topbar-tools">
          <button
            type="button"
            className="ds-link ds-link-auto"
            data-active={automation?.enabled ? "true" : "false"}
            aria-pressed={discoveryOpen}
            title={
              automation?.enabled
                ? `Otomasyon açık (${automation.targetAgentLabel}) — ${automation.currentPhaseSummary}`
                : "60 sn'lik uçtan uca Otomasyon Pilotu'nu ve işlem özetini aç"
            }
            onClick={() => setDiscoveryOpen(true)}
          >
            <span>
              {automation?.enabled
                ? `● Otomasyon AÇIK${
                    automation.stats.openedPrCount > 0
                      ? ` · ${automation.stats.openedPrCount} PR`
                      : ""
                  }`
                : "○ Otomasyon"}
            </span>
          </button>

          <button
            type="button"
            className="ds-link"
            aria-pressed={discoveryOpen}
            onClick={() => setDiscoveryOpen((v) => !v)}
          >
            <span>
              Yüzey Keşfi{discoveryTotalCount > 0 ? ` ${discoveryTotalCount}` : ""}
            </span>
          </button>

          <button
            type="button"
            className="ds-link ds-hide-compact"
            aria-pressed={includeArchived}
            onClick={() => {
              const next = !includeArchived;
              setIncludeArchived(next);
              bridge.send({ type: "cases.refresh", includeArchived: next, liveSweep: false });
            }}
          >
            <span>Arşiv</span>
          </button>

          <label htmlFor="theme-select" className="sr-only">
            Görünüm teması
          </label>
          <select
            id="theme-select"
            aria-label="Görünüm teması"
            className="ds-select"
            value={theme}
            onChange={(e) => setTheme((e.target as HTMLSelectElement).value as HostThemeId)}
          >
            <option value="atlas">Atlas (Varsayılan)</option>
            <option value="atlas-gece">Atlas Grafit</option>
            <option value="obsidian">Klasik: Obsidian</option>
            <option value="cyberpunk">Klasik: Cyberpunk</option>
            <option value="light">Klasik: Polar</option>
          </select>

          <label htmlFor="palette-select" className="sr-only">
            Erişilebilirlik durum paleti
          </label>
          <select
            id="palette-select"
            aria-label="Erişilebilirlik durum paleti"
            className="ds-select ds-hide-compact"
            value={palette}
            onChange={(e) => setPalette((e.target as HTMLSelectElement).value as PaletteMode)}
          >
            <option value="std">Palet: Standart</option>
            <option value="cb">Palet: Renk Körlüğü</option>
            <option value="mono">Palet: Yüksek Kontrast</option>
          </select>

          <button
            type="button"
            className="ds-link"
            aria-label={
              layoutMode === "compact"
                ? "Geniş stüdyo yerleşimine (1160 DIP) geç"
                : "Kompakt refakatçi yerleşimine (440 DIP) geç"
            }
            onClick={() => bridge.send({ type: "window.setLayoutMode", mode: "toggle" })}
          >
            <span>{layoutMode === "compact" ? "Geniş 1160" : "Kompakt 440"}</span>
          </button>

          <button
            type="button"
            className="ds-link mono"
            aria-label="Vakaları GitHub ve yerelden yenile"
            disabled={sweepInProgress}
            title={
              sweepInProgress
                ? "GitHub PR/CI durumları ve yerel oturumlar taranıyor…"
                : sweepClock
                  ? `Son GitHub taraması: ${sweepClock} — Şimdi yenilemek için tıkla`
                  : "GitHub PR/CI durumlarını ve yerel oturumları şimdi yenile"
            }
            onClick={() => {
              setSweepInProgress(true);
              showToast("ok", "GitHub PR durumları ve yerel çalışma dizinleri taranıyor…");
              bridge.send({ type: "cases.refresh", includeArchived, liveSweep: true });
            }}
          >
            <span className={sweepInProgress ? "spin-icon" : undefined}>
              <Icon name="refresh" size={12} />
            </span>
            <span className="ds-hide-compact">
              {sweepInProgress ? "Taranıyor…" : sweepClock ? `Yenile · ${sweepClock}` : "Yenile"}
            </span>
          </button>
        </div>
      </header>

      <div className="ds-body">
        {/* LAYER 2: Hairline Diagnostic Case Rail (Shape Glyph + #Number + Single Stamp) */}
        <nav className="ds-rail" aria-label="Vaka şeridi ve filtreleme">
          <div className="ds-rail-tools">
            <div className="ds-search-wrap">
              <label htmlFor="case-search-input" className="sr-only">
                PR veya Issue numarası, başlık, durum damgası ya da yazar ara
              </label>
              <input
                id="case-search-input"
                type="search"
                className="ds-search"
                placeholder="#numara, başlık, durum veya @yazar…"
                value={searchQuery}
                onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="ds-search-clear"
                  aria-label="Aramayı temizle"
                  onClick={() => setSearchQuery("")}
                >
                  ×
                </button>
              ) : null}
            </div>

            <div className="ds-roles" role="group" aria-label="Vaka rolü filtresi">
              <button
                type="button"
                className="ds-role-tab"
                aria-pressed={roleFilter === "all"}
                onClick={() => setRoleFilter("all")}
              >
                Tümü {roleCounts.all}
              </button>
              <button
                type="button"
                className="ds-role-tab"
                aria-pressed={roleFilter === "mine"}
                onClick={() => setRoleFilter("mine")}
              >
                Benim {roleCounts.mine}
              </button>
              <button
                type="button"
                className="ds-role-tab"
                aria-pressed={roleFilter === "coauthored"}
                onClick={() => setRoleFilter("coauthored")}
              >
                Ortak {roleCounts.coauthored}
              </button>
              <button
                type="button"
                className="ds-role-tab"
                aria-pressed={roleFilter === "reviewed"}
                onClick={() => setRoleFilter("reviewed")}
              >
                İncelediğim {roleCounts.reviewed}
              </button>
              <button
                type="button"
                className="ds-role-tab"
                aria-pressed={roleFilter === "issue"}
                onClick={() => setRoleFilter("issue")}
              >
                Issue {roleCounts.issue}
              </button>
            </div>
          </div>

          <div
            className="ds-rail-list"
            onWheel={(e) => {
              if (layoutMode === "compact" && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                (e.currentTarget as HTMLDivElement).scrollLeft += e.deltaY;
              }
            }}
          >
            {filteredCases.length === 0 ? (
              <div className="ds-rail-empty">Filtreyle eşleşen vaka yok.</div>
            ) : (
              filteredCases.map((c) => {
                const isSelected = activeCase?.identity.caseKey === c.identity.caseKey;
                const displayNum = c.prFacts.binding?.number ?? c.identity.number;
                const roleMeta = describeCaseRole(
                  c.identity.caseRole,
                  c.identity.prAuthor,
                  Boolean(c.prFacts.binding),
                );
                const verdict = c.verdict ?? {
                  stamp: "AKTİF",
                  tone: "run" as const,
                  sentence: c.activeDomainLabel,
                };
                return (
                  <button
                    key={c.identity.caseKey}
                    type="button"
                    className="ds-case case-card"
                    aria-current={isSelected ? "true" : undefined}
                    aria-label={`${roleMeta.railLabel} #${displayNum}, durum ${verdict.stamp}: ${c.identity.title}`}
                    onClick={() => {
                      setSelectedKey(c.identity.caseKey);
                      setDiscoveryOpen(false);
                      setActionsMenuOpen(false);
                      bridge.send({ type: "cases.select", caseKey: c.identity.caseKey });
                    }}
                  >
                    <span
                      className="ds-case-glyph"
                      data-role={c.identity.caseRole}
                      aria-hidden="true"
                    >
                      {roleMeta.glyph}
                    </span>
                    <span className="ds-case-head">
                      <span className="ds-case-num">#{displayNum}</span>
                      <span className="ds-stamp" data-tone={verdict.tone}>
                        {verdict.stamp}
                      </span>
                    </span>
                    <span className="ds-case-title">{c.identity.title}</span>
                    <span className="ds-case-role">{roleMeta.railLabel}</span>
                  </button>
                );
              })
            )}
          </div>
        </nav>

        {/* CENTER STAGE: Surface Discovery OR 1-Second Diagnostic Hero + Turn Stage + Dock */}
        {discoveryOpen ? (
          <SurfaceDiscoveryPane
            discovery={discovery}
            automation={automation}
            agentTargets={agentTargets}
            busy={visualBusy}
            sweepInProgress={sweepInProgress}
            activeIssueNumbers={activeIssueNumbers}
            onOpenExistingIssue={(issueNumber) => {
              const hit = cases.find(
                (c) =>
                  c.identity.number === issueNumber ||
                  c.prFacts.binding?.number === issueNumber,
              );
              if (hit) {
                setRoleFilter("all");
                setSearchQuery("");
                setSelectedKey(hit.identity.caseKey);
                setDiscoveryOpen(false);
                bridge.send({ type: "cases.select", caseKey: hit.identity.caseKey });
              }
            }}
            onRefreshDiscovery={() => {
              setSweepInProgress(true);
              showToast("ok", "Açık issue ve PR durumları GitHub üzerinden yeniden doğrulanıyor…");
              bridge.send({ type: "cases.refresh", includeArchived, liveSweep: true });
            }}
            onToggleAutomation={(enabled, targetAgentId) => {
              beginFlight();
              showToast(
                "ok",
                enabled
                  ? "Otomasyon Pilotu başlatıldı — her 60 sn temiz adaylar taranacak."
                  : "Otomasyon Pilotu durduruldu.",
              );
              bridge.send({
                type: "automation.set",
                enabled,
                targetAgentId,
                intervalSec: 60,
              });
            }}
            onChangeAutomationAgent={(targetAgentId) => {
              bridge.send({
                type: "automation.set",
                enabled: Boolean(automation?.enabled),
                targetAgentId,
                intervalSec: automation?.intervalSec ?? 60,
              });
            }}
            onRunAutomationTick={() => {
              beginFlight();
              showToast("ok", "Otomasyon tarama döngüsü çalıştırılıyor…");
              bridge.send({ type: "automation.tick" });
            }}
            onCloseDiscovery={() => setDiscoveryOpen(false)}
            onAnalyzeTopic={(topic) => {
              bridge.send({ type: "surface.analyze", topic, agent: "auto" });
              showToast("ok", `"${topic}" yüzeyi için analiz arka planda başlatıldı…`);
            }}
            onPickIssueToStart={(pick) => {
              const defaultOpenClaw =
                agentTargets.find((t) => t.ready && t.id.includes("openclaw"))?.id ??
                agentTargets[0]?.id ??
                "wsl-openclaw:codex";
              setChosenAgentId(defaultOpenClaw);
              setChosenResumeSpec(null);
              setPickerPromptText(pick.suggestedPrompt ?? "");
              setPickerPostClaim(!pick.allowAnalysisOnly);
              setPickerAnalysisOnly(Boolean(pick.allowAnalysisOnly));
              setAgentPicker({
                kind: "surface_issue",
                pick,
                title: pick.allowAnalysisOnly
                  ? `#${pick.issueNumber} — Yerel Analiz / Yeniden Üretim Oturumu Başlat`
                  : `#${pick.issueNumber} — Sahiplen & Yerel Asistanla Başlat`,
              });
            }}
          />
        ) : activeCase && activeRoleMeta ? (
          <main className="ds-stage" aria-label="Aktif vaka odak sahnesi">
            {/* LAYER 3: Pinned 1-Second Case Identity & Verdict Hero */}
            <section className="ds-hero" aria-label="Vaka kimliği ve anlık teşhis">
              <div className="ds-signature-row">
                <span className="ds-signature" data-role={activeCase.identity.caseRole}>
                  {activeRoleMeta.glyph} {activeRoleMeta.heroSignature}
                  <a
                    href={activeExternalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="ds-signature-num"
                    title="GitHub üzerinde aç"
                  >
                    #{activeDisplayNumber} ↗
                  </a>
                </span>
                <span className="ds-repo">{activeCase.identity.repo}</span>
              </div>

              <h1 className="ds-title">{activeCase.identity.title}</h1>

              <div
                className="ds-verdict"
                role="status"
                data-tone={activeCase.verdict?.tone ?? "run"}
              >
                <span className="ds-verdict-stamp">
                  {activeCase.verdict?.stamp ?? "AKTİF"}
                </span>
                <span className="ds-verdict-text">
                  {activeCase.verdict?.sentence ?? activeCase.activeDomainLabel}
                </span>
              </div>

              <div className="ds-plumbing-row">
                <div className="ds-plumbing">
                  <span className="owner-capsule">{activeCase.activeOwner.shortLabel}</span>
                  {activeCase.telemetry.headSha ? (
                    <>
                      <span className="ds-plumbing-sep">·</span>
                      <span>{activeCase.telemetry.headSha.slice(0, 8)}</span>
                    </>
                  ) : null}
                  {activeCase.gitFacts.branch ? (
                    <>
                      <span className="ds-plumbing-sep">·</span>
                      <span>{activeCase.gitFacts.branch}</span>
                    </>
                  ) : null}
                  {activeCase.telemetry.locSummary ? (
                    <>
                      <span className="ds-plumbing-sep">·</span>
                      <span>{activeCase.telemetry.locSummary}</span>
                    </>
                  ) : null}
                  {activeCase.telemetry.rating ? (
                    <>
                      <span className="ds-plumbing-sep">·</span>
                      <span>{activeCase.telemetry.rating}</span>
                    </>
                  ) : null}
                  {activeCase.pausedOwners.length > 0 ? (
                    <>
                      <span className="ds-plumbing-sep">·</span>
                      <button
                        type="button"
                        className="ds-plumbing-btn"
                        onClick={() => setPausedModalOpen(true)}
                      >
                        ⏸ {activeCase.pausedOwners.length} askıda (
                        {activeCase.pausedOwners[0]!.owner.shortLabel})
                      </button>
                    </>
                  ) : null}
                  {activeCase.telemetry.consultationTurnCount > 0 ? (
                    <>
                      <span className="ds-plumbing-sep">·</span>
                      <span>danışma: {activeCase.telemetry.consultationTurnCount} tur</span>
                    </>
                  ) : null}
                </div>

                {!activeCase.archived ? (
                  <div className="ds-hero-tools">
                    {activeOwnerWindowOpen && activeOwnerHarnessKind ? (
                      <button
                        type="button"
                        className="ds-btn"
                        title="Bağlı asistanın açık masaüstü penceresini öne getir"
                        onClick={() => handleFocusHarnessWindow(activeOwnerHarnessKind)}
                      >
                        <span>↗ Oturumu öne getir</span>
                      </button>
                    ) : null}

                    {agentTargets.length > 0 ? (
                      <button
                        type="button"
                        className="ds-btn"
                        onClick={() =>
                          openAgentPickerForCase({
                            actionId:
                              activeCase.primaryAction?.actionId &&
                              AGENT_EXECUTION_ACTIONS.has(activeCase.primaryAction.actionId)
                                ? activeCase.primaryAction.actionId
                                : "send_free_turn_message",
                          })
                        }
                      >
                        <span>
                          {activeCase.activeOwner.handoffId ? "Asistan değiştir" : "Asistan seç"}
                        </span>
                      </button>
                    ) : null}

                    <div ref={actionsMenuRef} className="ds-menu-wrap">
                      <button
                        type="button"
                        className="ds-btn"
                        aria-haspopup="menu"
                        aria-expanded={actionsMenuOpen}
                        onClick={() => setActionsMenuOpen((v) => !v)}
                      >
                        <span>İşlemler ▾</span>
                      </button>

                      {actionsMenuOpen ? (
                        <div className="ds-menu" role="menu" aria-label="İkincil vaka işlemleri">
                          {activeCase.secondaryActions.map((sec) => (
                            <button
                              key={`${sec.actionId}_${sec.pausedId ?? sec.label}`}
                              type="button"
                              role="menuitem"
                              className="ds-menu-item"
                              onClick={() => handleSecondarySelect(sec)}
                            >
                              <span className="ds-menu-item-title">{sec.label}</span>
                              <span className="ds-menu-item-desc">{sec.description}</span>
                            </button>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>

              {!activeCase.archived &&
              activeCase.priorSessions &&
              activeCase.priorSessions.length > 0 ? (
                <div
                  className="ds-session-bar"
                  aria-label="Tespit edilen geçmiş harness oturumları ve köprü aksiyonları"
                >
                  <span className="ds-label mono">Geçmiş oturumlar:</span>
                  {activeCase.priorSessions.map((ps) => {
                    const expectedResumeHandoffId = `resume_${ps.assistantKind}_${ps.sessionId}`;
                    const isBoundHere =
                      activeCase.activeOwner.handoffId === expectedResumeHandoffId;
                    const hKind = harnessKindForPriorSession(ps);
                    const winOpen = isHarnessWindowOpen(hKind);
                    return (
                      <span
                        key={`${ps.assistantKind}_${ps.sessionId}`}
                        className="ds-session-chip"
                      >
                        <span className="mono">{ps.label}</span>
                        {ps.canContinueInHud &&
                        (ps.assistantKind === "codex" ||
                          ps.assistantKind === "claude" ||
                          ps.assistantKind === "agy") ? (
                          isBoundHere ? (
                            <span className="ds-stamp" data-tone="ok">
                              KÖPRÜ BAĞLI
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="ds-session-act"
                              disabled={visualBusy}
                              title={`${ps.label} oturumuna doğrudan resume köprüsü bağla (alttaki mesaj kutusu doğrudan bu oturuma yazar)`}
                              onClick={() => handleBindPriorSession(ps)}
                            >
                              ⇄ Köprü bağla
                            </button>
                          )
                        ) : null}
                        {winOpen ? (
                          <button
                            type="button"
                            className="ds-session-act"
                            title={
                              ps.assistantKind === "antigravity"
                                ? `Antigravity Masaüstü dışarıdan sekme değiştirmeye izin vermez; açık pencereyi öne getirir${
                                    ps.conversationTitle
                                      ? ` ("${ps.conversationTitle}" sohbet başlığını veya yazdığınız mesajı panoya kopyalar)`
                                      : ""
                                  }`
                                : freeChatValue.trim() && !ps.canContinueInHud
                                  ? `Açık ${ps.label} penceresini masaüstünde öne getir ve yazdığınız mesajı panoya kopyala`
                                  : `Açık ${ps.label} penceresini masaüstünde öne getir`
                            }
                            onClick={() => {
                              const draft =
                                !ps.canContinueInHud && freeChatValue.trim()
                                  ? freeChatValue.trim()
                                  : ps.assistantKind === "antigravity" && ps.conversationTitle
                                    ? ps.conversationTitle
                                    : null;
                              handleFocusHarnessWindow(hKind, {
                                titleHint: ps.windowTitleHint,
                                copyText: draft,
                              });
                              if (!ps.canContinueInHud && freeChatValue.trim()) {
                                setFreeChatByCase((prev) => ({ ...prev, [caseKey]: "" }));
                              }
                            }}
                          >
                            ↗ Öne getir
                          </button>
                        ) : null}
                      </span>
                    );
                  })}
                </div>
              ) : null}
            </section>

            {/* LAYER 4A: Scrollable Turn History + Polymorphic TurnResponseHandler */}
            <div className="ds-scroll">
              <CaseAutomationOperationsCard
                automation={automation}
                caseKey={activeCase.identity.caseKey}
                issueNumber={activeCase.identity.number}
                prNumber={activeCase.prFacts.binding?.number ?? null}
                onOpenAutomationPilot={() => setDiscoveryOpen(true)}
              />

              {activeCase.turns.length > 0 ? (
                <div className="ds-turn-list" aria-label="Oturum tur geçmişi">
                  {activeCase.turns.map((turn) => (
                    <article key={turn.turnId} className="ds-turn" data-speaker={turn.speaker}>
                      <div className="ds-turn-by">
                        <span>{turn.ownerLabel}</span>
                        <span className="mono">Tur #{turn.turnNumber}</span>
                      </div>
                      <div
                        className="md-prose"
                        dangerouslySetInnerHTML={{
                          __html: renderSafeMarkdown(turn.markdownReply),
                        }}
                      />
                    </article>
                  ))}
                </div>
              ) : null}

              <PolymorphicTurnResponseStage
                caseView={activeCase}
                selectedOptionId={selectedOptionId}
                onSelectOption={(id) =>
                  setSelectedOptionByCase((prev) => ({ ...prev, [caseKey]: id }))
                }
                selectedPubIds={selectedPubSet}
                onTogglePublication={(pubId) => {
                  const next = new Set(selectedPubSet);
                  if (next.has(pubId)) next.delete(pubId);
                  else next.add(pubId);
                  setSelectedPubsByCase((prev) => ({ ...prev, [caseKey]: [...next] }));
                }}
                fixPromptDraft={fixPromptDraft}
                onChangeFixPromptDraft={(val) =>
                  setFixDraftByCase((prev) => ({ ...prev, [caseKey]: val }))
                }
                cleanDiskChecked={cleanDiskChecked}
                onToggleCleanDisk={setCleanDiskChecked}
                forceCleanDirtyChecked={forceCleanDirtyChecked}
                onToggleForceCleanDirty={setForceCleanDirtyChecked}
                onPickQuickPrompt={(prompt) =>
                  setFreeChatByCase((prev) => ({
                    ...prev,
                    [caseKey]: prev[caseKey] ? `${prev[caseKey]}\n${prompt}` : prompt,
                  }))
                }
                onCopyText={handleCopyText}
              />
            </div>

            {/* LAYER 4B: Sticky Action & Inline Free Conversation Dock */}
            <footer className="ds-dock" aria-label="Aksiyon iskelesi ve serbest konuşma">
              {activeCase.primaryAction ? (
                <div className="ds-dock-why">
                  <span>{activeCase.primaryAction.rationale}</span>
                  {activeCase.primaryAction.guardOverrodeProposal ? (
                    <span className="ds-stamp" data-tone="warn">
                      Çekirdek Koruması
                    </span>
                  ) : null}
                </div>
              ) : null}

              {activeCase.contextAttachments.length > 0 ? (
                <div className="ds-chips" aria-label="Mesaja eklenecek bağlam çipleri">
                  {activeCase.contextAttachments.map((att) => (
                    <span key={att.attachmentId} className="ds-chip">
                      <span>Bağlam eki · {att.sourceLabel}</span>
                      <button
                        type="button"
                        aria-label={`Bağlam ekini kaldır: ${att.sourceLabel}`}
                        onClick={() => {
                          if (att.consultId && att.consultTurnNumber) {
                            dispatchIntent({
                              actionId: "inject_consult_note",
                              consultId: att.consultId,
                              consultTurnNumber: att.consultTurnNumber,
                              messageText: "detach",
                            });
                          }
                        }}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}

              <div className="ds-dock-row">
                {activeCase.primaryAction ? (
                  <button
                    type="button"
                    className="ds-cta btn-primary-cta"
                    disabled={visualBusy}
                    onClick={handlePrimaryCta}
                  >
                    <span className="ds-cta-verb cta-verb">{activeCase.primaryAction.verb}</span>
                    <span className="ds-cta-detail cta-detail">
                      {activeCase.primaryAction.detail}
                    </span>
                  </button>
                ) : null}

                {activeCase.responseStage.supportsInlineFreeChat ? (
                  <form className="ds-chat free-chat-form" onSubmit={handleFreeChatSubmit}>
                    <label htmlFor={`free-chat-${activeCase.identity.number}`} className="sr-only">
                      {activeCase.activeOwner.shortLabel} oturumuna serbest konuşma mesajı
                    </label>
                    <textarea
                      id={`free-chat-${activeCase.identity.number}`}
                      className="ds-chat-input"
                      rows={1}
                      placeholder={
                        activeCase.activeOwner.handoffId
                          ? `Doğrudan ${activeCase.activeOwner.label} oturumuna mesaj gönder… (Ctrl+Enter)`
                          : activeCase.priorSessions?.some((s) => s.canContinueInHud)
                            ? `Mesaj yazıp mevcut oturuma bağlan (Resume) veya asistan seç… (Ctrl+Enter)`
                            : `${activeCase.activeOwner.shortLabel} dizininde asistan seçerek mesaj gönder… (Ctrl+Enter)`
                      }
                      value={freeChatValue}
                      onInput={(e) =>
                        setFreeChatByCase((prev) => ({
                          ...prev,
                          [caseKey]: (e.target as HTMLTextAreaElement).value,
                        }))
                      }
                      onKeyDown={(e) => {
                        if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                          e.preventDefault();
                          handleFreeChatSubmit();
                        }
                      }}
                    />
                    <button
                      type="submit"
                      className="ds-btn ds-btn-strong btn-send-chat"
                      disabled={
                        visualBusy ||
                        (!freeChatValue.trim() && activeCase.contextAttachments.length === 0)
                      }
                    >
                      Gönder
                    </button>
                  </form>
                ) : null}
              </div>
            </footer>
          </main>
        ) : (
          <main className="ds-stage">
            <div className="ds-scroll">
              <p className="ds-label">Filtreyle eşleşen vaka bulunamadı.</p>
            </div>
          </main>
        )}

        {/* LAYER 5 (Wide Inline): Isolated Side Consultation Pane */}
        {activeCase && consultOpen && !discoveryOpen && layoutMode === "wide" ? (
          <aside className="ds-consult" aria-label="İzole yan danışma paneli">
            <ConsultationDrawerContent
              caseView={activeCase}
              busy={visualBusy}
              onClose={() => setConsultOpen(false)}
              onAskPeer={(q) =>
                dispatchIntent({ actionId: "consult_peer_agent", messageText: q })
              }
              onInjectTurn={(consultId, turnNumber) =>
                dispatchIntent({
                  actionId: "inject_consult_note",
                  consultId,
                  consultTurnNumber: turnNumber,
                })
              }
            />
          </aside>
        ) : null}
      </div>

      {/* Floating Non-Shifting Status Toast */}
      {toast ? (
        <div
          className="ds-toast status-toast"
          data-kind={toast.kind}
          role="status"
          aria-live="polite"
        >
          <span>{toast.text}</span>
          <button
            type="button"
            className="ds-toast-close"
            aria-label="Durum bildirimini kapat"
            onClick={() => setToast(null)}
          >
            ×
          </button>
        </div>
      ) : null}

      {/* LAYER 5 (Compact 440 DIP Bottom Sheet): Isolated Side Consultation Dialog */}
      {activeCase ? (
        <FocusDialog
          open={consultOpen && layoutMode === "compact"}
          titleId="dialog-consult-title"
          title="İzole Yan Danışma"
          sheetInCompact
          onClose={() => setConsultOpen(false)}
        >
          <ConsultationDrawerContent
            caseView={activeCase}
            busy={visualBusy}
            onClose={() => setConsultOpen(false)}
            onAskPeer={(q) =>
              dispatchIntent({ actionId: "consult_peer_agent", messageText: q })
            }
            onInjectTurn={(consultId, turnNumber) =>
              dispatchIntent({
                actionId: "inject_consult_note",
                consultId,
                consultTurnNumber: turnNumber,
              })
            }
          />
        </FocusDialog>
      ) : null}

      {/* MODAL 1: Explicit Ownership Transfer (`Paused` Preservation Guarantee) */}
      {activeCase ? (
        <FocusDialog
          open={transferModalOpen}
          titleId="dialog-transfer-title"
          title={
            activeCase.activeOwner.kind === "local"
              ? "Sahipliği Robo Oturumuna Devret"
              : "Sahipliği Yerel Ajana Devret"
          }
          sheetInCompact
          onClose={() => setTransferModalOpen(false)}
          footer={
            <>
              <button
                type="button"
                className="ds-btn"
                onClick={() => setTransferModalOpen(false)}
              >
                Vazgeç
              </button>
              <button
                type="button"
                className="ds-btn ds-btn-strong"
                disabled={visualBusy}
                onClick={() => {
                  setTransferModalOpen(false);
                  dispatchIntent({ actionId: "transfer_ownership" });
                }}
              >
                Onayla ve Devret (Önceki Paused Kalır)
              </button>
            </>
          }
        >
          <p>
            Mevcut aktif oturum (<strong>{activeCase.activeOwner.label}</strong>) kapatılmaz veya
            silinmez; <code>⏸ Askıda (Paused)</code> listesine alınır. İstenirse geri
            devralınabilir ve iş bittiğinde ortak arşiv/temizlik adımında aynı akıbeti paylaşır.
          </p>
        </FocusDialog>
      ) : null}

      {/* MODAL 2: Inspect & Resume Paused Prior Owners */}
      {activeCase ? (
        <FocusDialog
          open={pausedModalOpen}
          titleId="dialog-paused-title"
          title="Askıdaki (Paused) Önceki Oturumlar"
          sheetInCompact
          onClose={() => setPausedModalOpen(false)}
        >
          {activeCase.pausedOwners.map((p) => (
            <div key={p.pausedId} className="ds-panel">
              <div className="ds-panel-body">
                <div className="ds-row-top">
                  <strong>⏸ {p.owner.label}</strong>
                  <span className="mono">{formatBytesMb(p.estimatedBytes)}</span>
                </div>
                <span className="ds-label">{p.reason}</span>
                {p.lastHeadSha ? (
                  <span className="ds-label mono">Son SHA: {p.lastHeadSha.slice(0, 8)}</span>
                ) : null}
                <div>
                  <button
                    type="button"
                    className="ds-btn ds-btn-strong"
                    disabled={visualBusy}
                    onClick={() => {
                      setPausedModalOpen(false);
                      dispatchIntent({ actionId: "resume_paused_owner", pausedId: p.pausedId });
                    }}
                  >
                    Sahipliği bu oturuma geri devral
                  </button>
                </div>
              </div>
            </div>
          ))}
        </FocusDialog>
      ) : null}

      {/* MODAL 3: Shared-Fate Archive & Cleanup */}
      {activeCase ? (
        <FocusDialog
          open={closureModalOpen}
          titleId="dialog-closure-title"
          title="Ortak Yaşam Döngüsü Kapanışı (Aktif + Paused)"
          sheetInCompact
          onClose={() => setClosureModalOpen(false)}
          footer={
            <>
              <button
                type="button"
                className="ds-btn"
                onClick={() => setClosureModalOpen(false)}
              >
                Vazgeç
              </button>
              <button
                type="button"
                className="ds-btn ds-btn-strong"
                disabled={visualBusy}
                onClick={() => {
                  setClosureModalOpen(false);
                  dispatchIntent({
                    actionId: "archive_and_clean",
                    cleanDisk: cleanDiskChecked,
                    forceCleanDirty: cleanDiskChecked && forceCleanDirtyChecked,
                  });
                }}
              >
                Ortak akıbeti uygula
              </button>
            </>
          }
        >
          <p className="ds-label">
            Aktif oturum, askıdaki tüm oturumlar ve yan danışma kayıtları tek atomik işlemde aynı
            kapanış akıbetini paylaşır:
          </p>
          <div className="ds-panel">
            <div className="ds-rows">
              <div className="ds-row">
                <div className="ds-row-top">
                  <strong>✓ Aktif: {activeCase.activeOwner.label}</strong>
                  <span className="mono">{formatBytesMb(activeCase.gitFacts.estimatedBytes)}</span>
                </div>
                <span className="ds-label mono">
                  {activeCase.gitFacts.worktreePath ?? "Uzak oturum"}
                </span>
              </div>
              {activeCase.pausedOwners.map((p) => (
                <div key={p.pausedId} className="ds-row">
                  <div className="ds-row-top">
                    <span>⏸ Askıda: {p.owner.label}</span>
                    <span className="mono">{formatBytesMb(p.estimatedBytes)}</span>
                  </div>
                </div>
              ))}
              {activeCase.consultations.map((c) => (
                <div key={c.consultId} className="ds-row">
                  <div className="ds-row-top">
                    <span>Danışma: {c.peerLabel}</span>
                    <span className="mono">{c.turns.length} tur</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
          <label className="ds-menu-item-title">
            <input
              type="checkbox"
              checked={cleanDiskChecked}
              onChange={(e) => setCleanDiskChecked((e.target as HTMLInputElement).checked)}
            />
            <span>İzole worktree ve geçici paket dizinlerini diskten temizle</span>
          </label>
          {cleanDiskChecked ? (
            <label className="ds-menu-item-title">
              <input
                type="checkbox"
                checked={forceCleanDirtyChecked}
                onChange={(e) =>
                  setForceCleanDirtyChecked((e.target as HTMLInputElement).checked)
                }
              />
              <span>
                Kaydedilmemiş geçici ajan değişiklikleri varsa da izole HUD worktree&apos;sini sil
                (harici kullanıcı dizinlerine dokunulmaz)
              </span>
            </label>
          ) : null}
        </FocusDialog>
      ) : null}

      {/* MODAL 4: Target Local Assistant Picker */}
      <FocusDialog
        open={agentPicker !== null}
        titleId="dialog-agent-picker-title"
        title={agentPicker?.title ?? "Çalışacak Yerel Asistanı Seçin"}
        sheetInCompact
        onClose={() => setAgentPicker(null)}
        footer={
          <>
            <button
              type="button"
              className="ds-btn"
              onClick={() => setAgentPicker(null)}
            >
              Vazgeç
            </button>
            <button
              type="button"
              className="ds-btn ds-btn-strong"
              disabled={visualBusy || (!chosenAgentId && !chosenResumeSpec)}
              onClick={() => {
                if (!agentPicker) return;
                const current = agentPicker;
                setAgentPicker(null);
                if (current.kind === "case_intent" && activeCase) {
                  beginFlight();
                  if (chosenResumeSpec) {
                    showToast(
                      "ok",
                      `#${activeCase.identity.number} için mevcut ${chosenResumeSpec.label ?? chosenResumeSpec.sessionId.slice(0, 8)} oturumuna (resume) görev iletiliyor…`,
                    );
                    bridge.send({
                      type: "intent.dispatch",
                      intent: {
                        intentId: nextIntentId(current.partial.actionId),
                        caseKey: activeCase.identity.caseKey,
                        expectedHandoffId: activeCase.activeOwner.handoffId ?? null,
                        expectedTurnId: activeCase.activeOwner.turnId ?? null,
                        ...current.partial,
                        resumeSession: chosenResumeSpec,
                        ...(pickerPromptText.trim()
                          ? { messageText: pickerPromptText.trim() }
                          : {}),
                      },
                    });
                    return;
                  }
                  const chosenTargetLabel =
                    agentTargets.find((t) => t.id === chosenAgentId)?.label ?? chosenAgentId;
                  showToast(
                    "ok",
                    `#${activeCase.identity.number} için ${chosenTargetLabel} oturumuna görev iletiliyor…`,
                  );
                  bridge.send({
                    type: "intent.dispatch",
                    intent: {
                      intentId: nextIntentId(current.partial.actionId),
                      caseKey: activeCase.identity.caseKey,
                      expectedHandoffId: activeCase.activeOwner.handoffId ?? null,
                      expectedTurnId: activeCase.activeOwner.turnId ?? null,
                      ...current.partial,
                      targetAgentId: chosenAgentId,
                      allowAnalysisOnly: pickerAnalysisOnly,
                      ...(pickerPromptText.trim() ? { messageText: pickerPromptText.trim() } : {}),
                    },
                  });
                } else if (current.kind === "surface_issue") {
                  beginFlight();
                  setRoleFilter("all");
                  setSearchQuery("");
                  const chosenTargetLabel =
                    agentTargets.find((t) => t.id === chosenAgentId)?.label ?? chosenAgentId;
                  showToast(
                    "ok",
                    `#${current.pick.issueNumber} için ${chosenTargetLabel} oturumu ve izole worktree hazırlanıyor…`,
                  );
                  bridge.send({
                    type: "surface.startIssue",
                    intentId: nextIntentId("surface_start"),
                    repo: current.pick.repo,
                    issueNumber: current.pick.issueNumber,
                    title: current.pick.title,
                    url: current.pick.url,
                    targetAgentId: chosenAgentId,
                    postClaimComment: pickerAnalysisOnly ? false : pickerPostClaim,
                    allowAnalysisOnly: pickerAnalysisOnly,
                    ...(pickerPromptText.trim() ? { messageText: pickerPromptText.trim() } : {}),
                  });
                }
              }}
            >
              {chosenResumeSpec
                ? `⇄ Mevcut Oturuma Gönder (${chosenResumeSpec.label ?? "Resume"})`
                : chosenAgentId === "antigravity-ide"
                  ? "Dizini Aç & Görevi Panoya Kopyala"
                  : "Gerçek Asistan Oturumunu Başlat"}
            </button>
          </>
        }
      >
        <p className="ds-label">
          {agentPicker?.kind === "surface_issue"
            ? `${agentPicker.pick.repo}#${agentPicker.pick.issueNumber} (${agentPicker.pick.title}) için izole çalışma oturumunu hangi yerel asistanla başlatmak istiyorsunuz?`
            : "Tespit edilen geçmiş oturuma doğrudan devam edebilir (Resume), açık pencereyi masaüstünde öne getirebilir veya yeni bir yerel işçi başlatabilirsiniz:"}
        </p>

        <div className="ds-option-list" role="radiogroup" aria-label="Hedef yerel asistan listesi">
          {agentPicker?.kind === "case_intent" && activeCase?.priorSessions
            ? activeCase.priorSessions
                .filter(
                  (
                    ps,
                  ): ps is PriorAssistantSessionHint & {
                    assistantKind: "codex" | "claude" | "agy";
                  } =>
                    ps.canContinueInHud &&
                    (ps.assistantKind === "codex" ||
                      ps.assistantKind === "claude" ||
                      ps.assistantKind === "agy"),
                )
                .map((ps) => {
                  const runtime = ps.runtime === "wsl" ? "wsl" : "win32";
                  const checked =
                    chosenResumeSpec?.assistantKind === ps.assistantKind &&
                    chosenResumeSpec?.sessionId === ps.sessionId &&
                    chosenResumeSpec?.runtime === runtime;
                  return (
                    <button
                      key={`resume_${ps.assistantKind}_${runtime}_${ps.sessionId}`}
                      type="button"
                      role="radio"
                      aria-checked={checked}
                      className="ds-option"
                      onClick={() =>
                        setChosenResumeSpec({
                          assistantKind: ps.assistantKind,
                          sessionId: ps.sessionId,
                          runtime,
                          cwd: activeCase.gitFacts.worktreePath ?? ps.cwd,
                          label: ps.label,
                        })
                      }
                    >
                      <strong>⇄ Mevcut Oturuma Devam Et (Resume): {ps.label}</strong>
                      <span className="ds-option-desc mono">
                        {runtime.toUpperCase()} · Oturum ID: {ps.sessionId.slice(0, 14)}… · Sonraki
                        serbest mesajlar doğrudan bu oturuma gider
                      </span>
                    </button>
                  );
                })
            : null}

          {agentTargets.map((target) => {
            const checked = !chosenResumeSpec && chosenAgentId === target.id;
            return (
              <button
                key={target.id}
                type="button"
                role="radio"
                aria-checked={checked}
                className="ds-option"
                onClick={() => {
                  setChosenResumeSpec(null);
                  setChosenAgentId(target.id);
                }}
              >
                <strong>{target.label}</strong>
                <span className="ds-option-desc mono">
                  {target.runtime === "ide"
                    ? "Çalışma dizinini açar ve bağlamlı görev metnini panoya kopyalar"
                    : `${target.runtime.toUpperCase()} · ${target.transport.toUpperCase()} · yeni clawhandoff işçisi`}
                </span>
              </button>
            );
          })}
        </div>

        {agentPicker?.kind === "case_intent" && activeCase?.priorSessions ? (
          <div className="ds-quick">
            {activeCase.priorSessions
              .filter((ps) => isHarnessWindowOpen(harnessKindForPriorSession(ps)))
              .map((ps) => (
                <button
                  key={`focus_modal_${ps.assistantKind}_${ps.sessionId}`}
                  type="button"
                  className="ds-btn"
                  onClick={() => {
                    const draft = pickerPromptText.trim() || null;
                    setAgentPicker(null);
                    handleFocusHarnessWindow(harnessKindForPriorSession(ps), {
                      titleHint: ps.windowTitleHint,
                      copyText: draft,
                    });
                  }}
                >
                  ↗ Açık {ps.label} penceresini öne getir
                  {pickerPromptText.trim() ? " (& notu kopyala)" : ""}
                </button>
              ))}
          </div>
        ) : null}

        <label className="ds-label" htmlFor="agent-picker-note">
          Ek yönerge / görev notu (isteğe bağlı):
        </label>
        <textarea
          id="agent-picker-note"
          className="ds-textarea"
          placeholder="Asistana iletilecek ek bağlam veya özel talimat…"
          value={pickerPromptText}
          onInput={(e) => setPickerPromptText((e.target as HTMLTextAreaElement).value)}
        />

        {chosenAgentId !== "antigravity-ide" ? (
          <label className="ds-menu-item-title">
            <input
              type="checkbox"
              checked={pickerAnalysisOnly}
              onChange={(e) => {
                const next = (e.target as HTMLInputElement).checked;
                setPickerAnalysisOnly(next);
                if (next) setPickerPostClaim(false);
              }}
            />
            <span>
              Analiz / yeniden üretim kipinde başlat (<code>no-new-fix-pr</code> ve fırsat
              issue&apos;larında PR veya sahiplik yorumu açmadan yerelde inceler)
            </span>
          </label>
        ) : null}

        {agentPicker?.kind === "surface_issue" &&
        chosenAgentId !== "antigravity-ide" &&
        !pickerAnalysisOnly ? (
          <label className="ds-menu-item-title">
            <input
              type="checkbox"
              checked={pickerPostClaim}
              onChange={(e) => setPickerPostClaim((e.target as HTMLInputElement).checked)}
            />
            <span>GitHub issue altına sahiplik (claim) yorumu da gönder</span>
          </label>
        ) : null}
      </FocusDialog>
    </div>
  );
}

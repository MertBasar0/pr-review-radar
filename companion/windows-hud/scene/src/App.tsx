import type { JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  ActionId,
  ActionReceipt,
  CaseRole,
  DetectedAgentTargetView,
  IntentMessage,
  SecondaryActionView,
  SurfaceDiscoverySnapshot,
  WorkCaseView,
} from "../../contracts/types.ts";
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

function ciToneClass(summary: string): string {
  if (summary.startsWith("!")) return "tone-err";
  if (summary.startsWith("◷")) return "tone-warn";
  if (summary.startsWith("✓")) return "tone-ok";
  return "tone-neutral";
}

function describeCaseRole(role: CaseRole, author?: string | null): { label: string; tone: string; isReviewer: boolean } {
  switch (role) {
    case "reviewed_pr":
      return {
        label: author ? `İnceleyici · @${author}` : "İncelediğim PR",
        tone: "tone-reviewer",
        isReviewer: true,
      };
    case "coauthored_pr":
      return {
        label: author ? `Ortak · @${author.replace(/-bot$/i, "")}` : "Ortak PR",
        tone: "tone-primary",
        isReviewer: false,
      };
    case "authored_pr":
      return {
        label: "Benim PR'ım",
        tone: "tone-ok",
        isReviewer: false,
      };
    case "issue_work":
    default:
      return {
        label: "Issue",
        tone: "tone-neutral",
        isReviewer: false,
      };
  }
}

function readStoredTheme(): HostThemeId {
  try {
    const saved = globalThis.localStorage?.getItem("odak_theme");
    if (saved === "cyberpunk" || saved === "obsidian" || saved === "light") return saved;
  } catch {
    // Ignore storage restriction.
  }
  return "obsidian";
}

function formatSweepClock(iso: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toLocaleTimeString("tr-TR", {
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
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
  const [discoveryOpen, setDiscoveryOpen] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() =>
    typeof window !== "undefined" && window.innerWidth < 760 ? "compact" : "wide",
  );
  const [theme, setTheme] = useState<HostThemeId>(readStoredTheme);
  const [palette, setPalette] = useState<PaletteMode>("std");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [sweepInProgress, setSweepInProgress] = useState(false);
  const [lastSweepAt, setLastSweepAt] = useState<string | null>(null);

  // Instant search & role filtering (#202096, #198572, Reviewed PRs, etc.)
  const [searchQuery, setSearchQuery] = useState("");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("all");

  // Zero-flicker delayed busy state: fast (<180ms) local sidecar calls never flash disabled!
  const [inFlight, setInFlight] = useState(false);
  const [visualBusy, setVisualBusy] = useState(false);
  const busyTimerRef = useRef<number | null>(null);

  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const toastTimerRef = useRef<number | null>(null);

  // Menus, drawers, and native <dialog> modals
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);
  const [consultOpen, setConsultOpen] = useState(false);
  const [transferModalOpen, setTransferModalOpen] = useState(false);
  const [pausedModalOpen, setPausedModalOpen] = useState(false);
  const [closureModalOpen, setClosureModalOpen] = useState(false);

  // Target Assistant Picker state (prevents fake/silent turns on external worktrees & launches surface issues!)
  const [agentPicker, setAgentPicker] = useState<AgentPickerState | null>(null);
  const [chosenAgentId, setChosenAgentId] = useState<string>("win-codex");
  const [pickerPromptText, setPickerPromptText] = useState<string>("");
  const [pickerPostClaim, setPickerPostClaim] = useState<boolean>(false);

  // Per-case interactive stage state
  const [selectedOptionByCase, setSelectedOptionByCase] = useState<Record<string, string>>({});
  const [selectedPubsByCase, setSelectedPubsByCase] = useState<Record<string, string[]>>({});
  const [fixDraftByCase, setFixDraftByCase] = useState<Record<string, string>>({});
  const [freeChatByCase, setFreeChatByCase] = useState<Record<string, string>>({});
  const [cleanDiskChecked, setCleanDiskChecked] = useState(true);

  const showToast = (kind: "ok" | "err", text: string) => {
    setToast({ kind, text });
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => setToast(null), 4500);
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
      globalThis.localStorage?.setItem("odak_theme", theme);
    } catch {
      // Ignore storage restriction.
    }
    bridge.send({ type: "window.setTheme", theme });
  }, [theme, bridge]);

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
          setAgentTargets(msg.payload.agentTargets);
          setChosenAgentId((prev) =>
            msg.payload.agentTargets!.some((a) => a.id === prev)
              ? prev
              : (msg.payload.agentTargets![0]?.id ?? "antigravity-ide"),
          );
        }
        if (msg.payload.discovery !== undefined) {
          setDiscovery(msg.payload.discovery ?? null);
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

  // Role counts across loaded cases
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

  // Filtered cases by search query (#202096, title, @author, PR number) and Role Tab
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
      return numMatch || prMatch || titleMatch || authorMatch || ownerMatch;
    });
  }, [cases, roleFilter, searchQuery]);

  const activeCase: WorkCaseView | null = useMemo(() => {
    if (filteredCases.length === 0) return null;
    return filteredCases.find((c) => c.identity.caseKey === selectedKey) ?? filteredCases[0] ?? null;
  }, [filteredCases, selectedKey]);

  const yourTurnCount = cases.filter((c) => c.urgency === "your_turn").length;
  const waitingCount = cases.filter((c) => c.urgency === "waiting").length;
  const totalPausedCount = cases.reduce((acc, c) => acc + c.pausedOwners.length, 0);
  const discoveryTotalCount =
    (discovery?.candidates.length ?? 0) + (discovery?.brief?.openIssues.length ?? 0);

  // Quiet background poll ONLY while a local agent worker or surface analysis is actively running (zero button flicker!)
  useEffect(() => {
    if (!bridge.isNativeHost) return;
    const hasBackgroundWork = waitingCount > 0 || Boolean(discovery?.analysisRunning);
    if (!hasBackgroundWork) return;
    const timer = window.setInterval(() => {
      bridge.send({ type: "cases.refresh", includeArchived, liveSweep: false, silent: true });
    }, 4_500);
    return () => window.clearInterval(timer);
  }, [bridge, waitingCount, discovery?.analysisRunning, includeArchived]);

  // Periodic background GitHub sweep every 4 minutes so open PR/CI/merge states stay live automatically
  useEffect(() => {
    if (!bridge.isNativeHost) return;
    const timer = window.setInterval(() => {
      bridge.send({ type: "cases.refresh", includeArchived, liveSweep: true, silent: true });
    }, 4 * 60_000);
    return () => window.clearInterval(timer);
  }, [bridge, includeArchived]);

  const openAgentPickerForCase = (partial: Omit<IntentMessage, "intentId" | "caseKey">) => {
    if (!activeCase) return;
    const hasAgyHint = activeCase.priorSessions?.some((s) => s.assistantKind === "antigravity");
    if (hasAgyHint && agentTargets.some((t) => t.id === "antigravity-ide")) {
      setChosenAgentId((prev) => prev || "antigravity-ide");
    }
    setPickerPromptText(partial.messageText ?? "");
    setPickerPostClaim(false);
    setAgentPicker({
      kind: "case_intent",
      partial,
      title: `#${activeCase.identity.number} İçin Çalışacak Asistanı Seçin`,
    });
  };

  const dispatchIntent = (partial: Omit<IntentMessage, "intentId" | "caseKey">) => {
    if (!activeCase || inFlight) return;
    // Intercept unbound / external-worktree agent turns in live mode so we never record a silent fake turn!
    const needsAgentChoice =
      bridge.isNativeHost &&
      agentTargets.length > 0 &&
      !partial.targetAgentId &&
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
    ? describeCaseRole(activeCase.identity.caseRole, activeCase.identity.prAuthor)
    : null;

  return (
    <div
      className="odak-app"
      data-theme={theme}
      data-palette={palette}
      data-layout={layoutMode}
      data-consult-open={consultOpen && layoutMode === "wide" ? "true" : "false"}
    >
      {/* LAYER 1: Telemetry & View Strip (Craft #2: Consult counter is strictly read-only!) */}
      <header className="telemetry-strip" aria-label="Odak Sahnesi durum ve görünüm şeridi">
        <div className="telemetry-counts">
          <span className="pill-stat tone-primary">
            <Icon name="dot" size={11} />
            <span>{yourTurnCount} Sıra Sende</span>
          </span>
          {waitingCount > 0 ? (
            <span className="pill-stat tone-warn">
              <Icon name="clock" size={12} />
              <span>{waitingCount} Beklemede</span>
            </span>
          ) : null}
          {roleCounts.reviewed > 0 ? (
            <span className="pill-stat tone-reviewer">
              <Icon name="eye" size={12} />
              <span>{roleCounts.reviewed} İncelediğim</span>
            </span>
          ) : null}
          <span className="pill-stat tone-neutral">
            <Icon name="pause" size={12} />
            <span>{totalPausedCount} Askıda</span>
          </span>
          {activeCase && activeCase.telemetry.consultationTurnCount > 0 ? (
            <span
              className="pill-stat tone-ok"
              title="Kayıtlı yan danışma turu (danışma İşlemler ▾ menüsünden açılır)"
            >
              <Icon name="consult" size={12} />
              <span>Danışma: {activeCase.telemetry.consultationTurnCount} tur</span>
            </span>
          ) : null}
        </div>

        <div className="telemetry-controls">
          <button
            type="button"
            className="btn-ghost btn-discovery-toggle"
            aria-pressed={discoveryOpen}
            onClick={() => setDiscoveryOpen((v) => !v)}
          >
            <Icon name="compass" size={13} />
            <span>
              Yüzey Keşfi{discoveryTotalCount > 0 ? ` (${discoveryTotalCount})` : ""}
            </span>
          </button>

          <button
            type="button"
            className="btn-ghost"
            aria-pressed={includeArchived}
            onClick={() => {
              const next = !includeArchived;
              setIncludeArchived(next);
              bridge.send({ type: "cases.refresh", includeArchived: next, liveSweep: false });
            }}
          >
            <Icon name="archive" size={12} />
            <span>Arşiv</span>
          </button>

          <label htmlFor="theme-select" className="sr-only">
            Görünüm teması
          </label>
          <select
            id="theme-select"
            aria-label="Görünüm teması"
            className="ctrl-select"
            value={theme}
            onChange={(e) => setTheme((e.target as HTMLSelectElement).value as HostThemeId)}
          >
            <option value="obsidian">Tema: Obsidian Kokpit</option>
            <option value="cyberpunk">Tema: Cyberpunk // Neon</option>
            <option value="light">Tema: Polar Aydınlık</option>
          </select>

          <label htmlFor="palette-select" className="sr-only">
            Erişilebilirlik durum paleti
          </label>
          <select
            id="palette-select"
            aria-label="Erişilebilirlik durum paleti"
            className="ctrl-select"
            value={palette}
            onChange={(e) => setPalette((e.target as HTMLSelectElement).value as PaletteMode)}
          >
            <option value="std">Palet: Standart</option>
            <option value="cb">Palet: Renk Körlüğü</option>
            <option value="mono">Palet: Yüksek Kontrast</option>
          </select>

          <button
            type="button"
            className="btn-ghost"
            aria-label={
              layoutMode === "compact"
                ? "Geniş stüdyo yerleşimine (1160 DIP) geç"
                : "Kompakt refakatçi yerleşimine (440 DIP) geç"
            }
            onClick={() => bridge.send({ type: "window.setLayoutMode", mode: "toggle" })}
          >
            <Icon name="columns" size={13} />
            <span>{layoutMode === "compact" ? "Geniş Stüdyo" : "Kompakt 440"}</span>
          </button>

          <button
            type="button"
            className="btn-ghost btn-live-refresh"
            aria-label="Vakaları GitHub ve yerelden yenile"
            disabled={sweepInProgress}
            title={
              sweepInProgress
                ? "GitHub PR/CI durumları ve yerel oturumlar taranıyor…"
                : formatSweepClock(lastSweepAt)
                  ? `Son GitHub taraması: ${formatSweepClock(lastSweepAt)} — Şimdi yenilemek için tıklayın`
                  : "GitHub PR/CI durumlarını ve yerel oturumları şimdi yenile"
            }
            onClick={() => {
              setSweepInProgress(true);
              showToast("ok", "GitHub PR durumları ve yerel çalışma dizinleri taranıyor…");
              bridge.send({ type: "cases.refresh", includeArchived, liveSweep: true });
            }}
          >
            <span className={sweepInProgress ? "spin-icon" : undefined}>
              <Icon name="refresh" size={13} />
            </span>
            <span>
              {sweepInProgress
                ? "Taranıyor…"
                : formatSweepClock(lastSweepAt)
                  ? `Yenile · ${formatSweepClock(lastSweepAt)}`
                  : "Yenile"}
            </span>
          </button>
        </div>
      </header>

      <div className="workspace-body">
        {/* LAYER 2: Case Pulse Rail + Instant Search (#202096) + Role Filters */}
        <nav className="case-rail" aria-label="Vaka akışı ve filtreleme">
          <div className="rail-toolbar">
            <div className="search-box-wrap">
              <span className="search-icon-slot">
                <Icon name="search" size={13} />
              </span>
              <label htmlFor="case-search-input" className="sr-only">
                PR veya Issue numarası, başlık ya da yazar ara
              </label>
              <input
                id="case-search-input"
                type="search"
                className="rail-search-input"
                placeholder="#202096, #198572, başlık veya @yazar ara…"
                value={searchQuery}
                onInput={(e) => setSearchQuery((e.target as HTMLInputElement).value)}
              />
              {searchQuery ? (
                <button
                  type="button"
                  className="rail-search-clear"
                  aria-label="Aramayı temizle"
                  onClick={() => setSearchQuery("")}
                >
                  <Icon name="close" size={12} />
                </button>
              ) : null}
            </div>

            <div className="role-filter-row" role="group" aria-label="Vaka sahiplik rolü filtresi">
              <button
                type="button"
                className="filter-tab"
                aria-pressed={roleFilter === "all"}
                onClick={() => setRoleFilter("all")}
              >
                Tümü ({roleCounts.all})
              </button>
              <button
                type="button"
                className="filter-tab"
                aria-pressed={roleFilter === "mine"}
                onClick={() => setRoleFilter("mine")}
              >
                Benim ({roleCounts.mine})
              </button>
              <button
                type="button"
                className="filter-tab"
                aria-pressed={roleFilter === "coauthored"}
                onClick={() => setRoleFilter("coauthored")}
              >
                Ortak ({roleCounts.coauthored})
              </button>
              <button
                type="button"
                className="filter-tab"
                aria-pressed={roleFilter === "reviewed"}
                onClick={() => setRoleFilter("reviewed")}
              >
                İncelediğim ({roleCounts.reviewed})
              </button>
              <button
                type="button"
                className="filter-tab"
                aria-pressed={roleFilter === "issue"}
                onClick={() => setRoleFilter("issue")}
              >
                Issue ({roleCounts.issue})
              </button>
            </div>
          </div>

          <div
            className="case-rail-cards"
            onWheel={(e) => {
              if (layoutMode === "compact" && Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
                (e.currentTarget as HTMLDivElement).scrollLeft += e.deltaY;
              }
            }}
          >
            {filteredCases.map((c) => {
              const isSelected = activeCase?.identity.caseKey === c.identity.caseKey;
              const kindTag = c.prFacts.binding
                ? `PR #${c.prFacts.binding.number}`
                : c.identity.originKind === "pull_request"
                  ? `PR #${c.identity.number}`
                  : `Issue #${c.identity.number}`;
              const roleMeta = describeCaseRole(c.identity.caseRole, c.identity.prAuthor);
              return (
                <button
                  key={c.identity.caseKey}
                  type="button"
                  className="case-card"
                  aria-current={isSelected ? "true" : undefined}
                  onClick={() => {
                    setSelectedKey(c.identity.caseKey);
                    setDiscoveryOpen(false);
                    setActionsMenuOpen(false);
                    bridge.send({ type: "cases.select", caseKey: c.identity.caseKey });
                  }}
                >
                  <div className="case-card-top">
                    <span className="mono">{kindTag}</span>
                    <span className={`role-micro-tag ${roleMeta.tone}`}>
                      {roleMeta.isReviewer ? <Icon name="eye" size={10} /> : null}
                      <span>{roleMeta.label}</span>
                    </span>
                  </div>
                  <div className="case-card-title">{c.identity.title}</div>
                  <div className="case-card-meta">
                    <span>{c.activeOwner.shortLabel}</span>
                    <span>· {c.activeDomainLabel}</span>
                    {c.pausedOwners.length > 0 ? (
                      <span className="mono">· ⏸ {c.pausedOwners.length}</span>
                    ) : null}
                    {c.telemetry.consultationTurnCount > 0 ? (
                      <span className="mono">· Danışma:{c.telemetry.consultationTurnCount}</span>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>
        </nav>

        {/* CENTER COLUMN: Either Surface & Potential Issue Discovery OR Active Case Focus Stage */}
        {discoveryOpen ? (
          <SurfaceDiscoveryPane
            discovery={discovery}
            busy={visualBusy}
            onCloseDiscovery={() => setDiscoveryOpen(false)}
            onAnalyzeTopic={(topic) => {
              bridge.send({ type: "surface.analyze", topic, agent: "auto" });
              showToast("ok", `"${topic}" yüzeyi için analiz arka planda başlatıldı…`);
            }}
            onPickIssueToStart={(pick) => {
              setPickerPromptText(pick.suggestedPrompt ?? "");
              setPickerPostClaim(false);
              setAgentPicker({
                kind: "surface_issue",
                pick,
                title: `#${pick.issueNumber} — Sahiplen & Yerel Asistanla Başlat`,
              });
            }}
          />
        ) : activeCase ? (
          <main className="stage-column" aria-label="Aktif vaka odak sahnesi">
            {/* LAYER 3: Sovereign Ownership Spine */}
            <section className="ownership-spine" aria-label="Egemen sahiplik omurgası">
              <div className="spine-row-main">
                <div className="owner-badges">
                  {activeRoleMeta ? (
                    <span className={`owner-capsule ${activeRoleMeta.tone}`}>
                      <Icon name={activeRoleMeta.isReviewer ? "eye" : "pr"} size={12} />
                      <span>{activeRoleMeta.label}</span>
                    </span>
                  ) : null}

                  <span
                    className={`owner-capsule ${
                      activeCase.activeOwner.kind === "unassigned" ? "tone-warn" : "tone-ok"
                    }`}
                    title={activeCase.ownershipEnvelopeBadge}
                  >
                    <Icon
                      name={activeCase.activeOwner.kind === "unassigned" ? "question" : "dot"}
                      size={11}
                    />
                    <span>{activeCase.activeOwner.shortLabel}</span>
                    {activeCase.telemetry.headSha ? (
                      <span className="mono">· {activeCase.telemetry.headSha.slice(0, 8)}</span>
                    ) : null}
                  </span>

                  {activeCase.pausedOwners.length > 0 ? (
                    <button
                      type="button"
                      className="paused-chip tone-neutral"
                      aria-label={`Askıdaki ${activeCase.pausedOwners.length} önceki oturumu incele`}
                      onClick={() => setPausedModalOpen(true)}
                    >
                      <Icon name="pause" size={12} />
                      <span>
                        {activeCase.pausedOwners.length} Askıda (
                        {activeCase.pausedOwners[0]!.owner.shortLabel})
                      </span>
                    </button>
                  ) : null}
                </div>

                {/* Secondary Actions Menu (`İşlemler ▾` — sole entry point for Consult & Transfer!) */}
                {!activeCase.archived ? (
                  <div className="owner-badges">
                    {agentTargets.length > 0 ? (
                      <button
                        type="button"
                        className="btn-ghost"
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
                        <Icon name="terminal" size={12} />
                        <span>
                          {activeCase.activeOwner.handoffId ? "Asistan Değiştir" : "Asistan Seç"}
                        </span>
                      </button>
                    ) : null}

                  <div ref={actionsMenuRef} className="actions-menu-wrap">
                    <button
                      type="button"
                      className="btn-ghost"
                      aria-haspopup="menu"
                      aria-expanded={actionsMenuOpen}
                      onClick={() => setActionsMenuOpen((v) => !v)}
                    >
                      <span>İşlemler</span>
                      <Icon name="chevronDown" size={12} />
                    </button>

                    {actionsMenuOpen ? (
                      <div className="actions-dropdown" role="menu" aria-label="İkincil vaka işlemleri">
                        {activeCase.secondaryActions.map((sec) => (
                          <button
                            key={`${sec.actionId}_${sec.pausedId ?? sec.label}`}
                            type="button"
                            role="menuitem"
                            className="menu-item-btn"
                            onClick={() => handleSecondarySelect(sec)}
                          >
                            <span className="menu-item-title">
                              <Icon
                                name={
                                  sec.category === "consult"
                                    ? "consult"
                                    : sec.category === "transfer"
                                      ? "transfer"
                                      : sec.category === "paused"
                                        ? "pause"
                                        : "archive"
                                }
                                size={13}
                              />
                              <span>{sec.label}</span>
                            </span>
                            <span className="menu-item-desc">{sec.description}</span>
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                  </div>
                ) : null}
              </div>

              <div className="spine-telemetry-row">
                <span className="meta-chip mono">
                  {activeCase.identity.caseRole === "reviewed_pr"
                    ? "İnceleyici zarfı: Dal mutasyonu / push kilitli"
                    : activeCase.ownershipEnvelopeBadge}
                </span>
                <span className={`pill-stat ${ciToneClass(activeCase.telemetry.ciSummary)}`}>
                  {activeCase.telemetry.ciSummary}
                </span>
                <span className="meta-chip mono">{activeCase.telemetry.mergeSummary}</span>
                {activeCase.telemetry.locSummary ? (
                  <span className="meta-chip mono">{activeCase.telemetry.locSummary}</span>
                ) : null}
                {activeCase.telemetry.rating ? (
                  <span className="meta-chip">Derece: {activeCase.telemetry.rating}</span>
                ) : null}
              </div>

              {activeCase.priorSessions && activeCase.priorSessions.length > 0 ? (
                <div className="prior-sessions-row" aria-label="Tespit edilen geçmiş asistan oturumları">
                  <span className="prior-session-label">
                    <Icon name="spark" size={11} /> Geçmiş Oturumlar:
                  </span>
                  {activeCase.priorSessions.map((ps) => (
                    <span
                      key={`${ps.assistantKind}_${ps.sessionId}`}
                      className="prior-session-chip"
                      title={`${ps.label} · Eşleşme: ${ps.matchedBy}${ps.summary ? ` · ${ps.summary}` : ""}`}
                    >
                      <strong>{ps.label}</strong>
                      <span className="mono">({ps.matchedBy})</span>
                    </span>
                  ))}
                </div>
              ) : null}
            </section>

            {/* LAYER 4A: Scrollable Turn Transcript + Polymorphic TurnResponseHandler */}
            <div className="turn-scroll-stage">
              <div className="case-heading-block">
                <div className="case-heading-eyebrow">
                  <span className="mono">{activeCase.identity.caseKey}</span>
                  <span>·</span>
                  <span>{activeCase.activeDomainLabel}</span>
                </div>
                <h1 className="case-heading-title">{activeCase.identity.title}</h1>
              </div>

              <div className="turn-list" aria-label="Oturum tur geçmişi">
                {activeCase.turns.map((turn) => {
                  const cardClass =
                    turn.speaker === "user"
                      ? "turn-card turn-card-user"
                      : turn.speaker === "system"
                        ? "turn-card turn-card-system"
                        : "turn-card";
                  return (
                    <article key={turn.turnId} className={cardClass}>
                      <div className="turn-card-header">
                        <strong>{turn.ownerLabel}</strong>
                        <span className="mono">Tur #{turn.turnNumber}</span>
                      </div>
                      <div
                        className="md-prose"
                        dangerouslySetInnerHTML={{
                          __html: renderSafeMarkdown(turn.markdownReply),
                        }}
                      />
                    </article>
                  );
                })}
              </div>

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
                onPickQuickPrompt={(prompt) =>
                  setFreeChatByCase((prev) => ({
                    ...prev,
                    [caseKey]: prev[caseKey] ? `${prev[caseKey]}\n${prompt}` : prompt,
                  }))
                }
                onCopyText={handleCopyText}
              />
            </div>

            {/* LAYER 4B: Sticky Primary Action & Context-Chipped Free Conversation Dock */}
            <footer className="action-dock" aria-label="Birincil tur aksiyonu ve serbest konuşma iskelesi">
              {activeCase.primaryAction ? (
                <>
                  <div className="dock-rationale">
                    <span>{activeCase.primaryAction.rationale}</span>
                    {activeCase.primaryAction.guardOverrodeProposal ? (
                      <span className="pill-stat tone-warn">
                        <Icon name="shield" size={11} />
                        <span>Çekirdek Koruması</span>
                      </span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    className="btn-primary-cta"
                    disabled={visualBusy}
                    onClick={handlePrimaryCta}
                  >
                    <span className="cta-verb">
                      <Icon
                        name={
                          activeCase.identity.caseRole === "reviewed_pr"
                            ? "eye"
                            : activeCase.primaryAction.mutatesGitHub
                              ? "pr"
                              : "check"
                        }
                        size={15}
                      />
                      <span>{activeCase.primaryAction.verb}</span>
                    </span>
                    <span className="cta-detail">{activeCase.primaryAction.detail}</span>
                  </button>
                </>
              ) : null}

              {activeCase.contextAttachments.length > 0 ? (
                <div className="context-chip-list" aria-label="Mesaja eklenecek bağlam çipleri">
                  {activeCase.contextAttachments.map((att) => (
                    <span key={att.attachmentId} className="context-chip tone-primary">
                      <Icon name="clip" size={12} />
                      <span>Bağlam eki · {att.sourceLabel}</span>
                      <button
                        type="button"
                        className="chip-remove-btn"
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
                        <Icon name="close" size={12} />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}

              {activeCase.responseStage.supportsInlineFreeChat ? (
                <form className="free-chat-form" onSubmit={handleFreeChatSubmit}>
                  <label htmlFor={`free-chat-${activeCase.identity.number}`} className="sr-only">
                    {activeCase.activeOwner.shortLabel} oturumuna serbest konuşma mesajı
                  </label>
                  <textarea
                    id={`free-chat-${activeCase.identity.number}`}
                    className="free-chat-input"
                    rows={1}
                    placeholder={`${activeCase.activeOwner.shortLabel} oturumuna serbest mesaj… (Ctrl+Enter gönderir)`}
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
                    className="btn-send-chat"
                    disabled={
                      visualBusy ||
                      (!freeChatValue.trim() && activeCase.contextAttachments.length === 0)
                    }
                  >
                    Gönder
                  </button>
                </form>
              ) : null}
            </footer>
          </main>
        ) : (
          <main className="stage-column">
            <div className="turn-scroll-stage">
              <p>Filtreyle eşleşen vaka bulunamadı.</p>
            </div>
          </main>
        )}

        {/* LAYER 5 (Wide Inline): Isolated Side Consultation Pane */}
        {activeCase && consultOpen && layoutMode === "wide" ? (
          <aside className="consult-inline-pane" aria-label="İzole yan danışma paneli">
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
          className={`status-toast ${toast.kind === "ok" ? "tone-ok" : "tone-err"}`}
          role="status"
          aria-live="polite"
        >
          <span>
            <Icon name={toast.kind === "ok" ? "check" : "alert"} size={13} /> {toast.text}
          </span>
          <button
            type="button"
            className="chip-remove-btn"
            aria-label="Durum bildirimini kapat"
            onClick={() => setToast(null)}
          >
            <Icon name="close" size={12} />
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
                className="btn-ghost"
                onClick={() => setTransferModalOpen(false)}
              >
                Vazgeç
              </button>
              <button
                type="button"
                className="btn-send-chat"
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
          <div className="check-row tone-primary">
            <strong>Kayıpsız Askı (Paused) Güvencesi</strong>
            <span>
              Mevcut aktif oturum (<strong>{activeCase.activeOwner.label}</strong>) kapatılmaz veya
              silinmez; <code>⏸ Askıda (Paused)</code> listesine alınır. İstenirse geri
              devralınabilir ve iş bittiğinde ortak arşiv/temizlik adımında aynı akıbeti paylaşır.
            </span>
          </div>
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
            <div key={p.pausedId} className="check-row tone-neutral">
              <div className="option-card-head">
                <strong>
                  <Icon name="pause" /> {p.owner.label}
                </strong>
                <span className="mono">{formatBytesMb(p.estimatedBytes)}</span>
              </div>
              <div>{p.reason}</div>
              {p.lastHeadSha ? (
                <div className="mono">Son SHA: {p.lastHeadSha.slice(0, 8)}</div>
              ) : null}
              <div>
                <button
                  type="button"
                  className="btn-ghost"
                  disabled={visualBusy}
                  onClick={() => {
                    setPausedModalOpen(false);
                    dispatchIntent({ actionId: "resume_paused_owner", pausedId: p.pausedId });
                  }}
                >
                  <Icon name="transfer" size={12} />
                  <span>Sahipliği Bu Oturuma Geri Devral</span>
                </button>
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
                className="btn-ghost"
                onClick={() => setClosureModalOpen(false)}
              >
                Vazgeç
              </button>
              <button
                type="button"
                className="btn-send-chat"
                disabled={visualBusy}
                onClick={() => {
                  setClosureModalOpen(false);
                  dispatchIntent({
                    actionId: "archive_and_clean",
                    cleanDisk: cleanDiskChecked,
                  });
                }}
              >
                Ortak Akıbeti Uygula
              </button>
            </>
          }
        >
          <p>
            Bu vaka için açılmış aktif oturum, askıdaki (<code>paused</code>) tüm oturumlar ve yan
            danışma kayıtları tek atomik işlemde aynı kapanış akıbetini paylaşır:
          </p>
          <div className="check-grid">
            <div className="check-row tone-ok">
              <strong>Aktif Sahip: {activeCase.activeOwner.label}</strong>
              <span className="mono">
                {activeCase.gitFacts.worktreePath ?? "Uzak oturum"} ·{" "}
                {formatBytesMb(activeCase.gitFacts.estimatedBytes)}
              </span>
            </div>
            {activeCase.pausedOwners.map((p) => (
              <div key={p.pausedId} className="check-row tone-neutral">
                <strong>
                  <Icon name="pause" /> Askıda: {p.owner.label}
                </strong>
                <span className="mono">{formatBytesMb(p.estimatedBytes)}</span>
              </div>
            ))}
            {activeCase.consultations.map((c) => (
              <div key={c.consultId} className="check-row tone-neutral">
                <strong>
                  <Icon name="consult" /> {c.peerLabel} ({c.turns.length} tur)
                </strong>
              </div>
            ))}
          </div>
          <label className="menu-item-title">
            <input
              type="checkbox"
              checked={cleanDiskChecked}
              onChange={(e) => setCleanDiskChecked((e.target as HTMLInputElement).checked)}
            />
            <span>İzole worktree ve geçici paket dizinlerini diskten temizle</span>
          </label>
        </FocusDialog>
      ) : null}

      {/* MODAL 4: Target Local Assistant Picker (Codex / Claude Code / OpenClaw / Antigravity IDE) */}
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
              className="btn-ghost"
              onClick={() => setAgentPicker(null)}
            >
              Vazgeç
            </button>
            <button
              type="button"
              className="btn-send-chat"
              disabled={visualBusy || !chosenAgentId}
              onClick={() => {
                if (!agentPicker) return;
                const current = agentPicker;
                setAgentPicker(null);
                if (current.kind === "case_intent" && activeCase) {
                  beginFlight();
                  bridge.send({
                    type: "intent.dispatch",
                    intent: {
                      intentId: nextIntentId(current.partial.actionId),
                      caseKey: activeCase.identity.caseKey,
                      expectedHandoffId: activeCase.activeOwner.handoffId ?? null,
                      expectedTurnId: activeCase.activeOwner.turnId ?? null,
                      ...current.partial,
                      targetAgentId: chosenAgentId,
                      ...(pickerPromptText.trim() ? { messageText: pickerPromptText.trim() } : {}),
                    },
                  });
                } else if (current.kind === "surface_issue") {
                  beginFlight();
                  bridge.send({
                    type: "surface.startIssue",
                    intentId: nextIntentId("surface_start"),
                    repo: current.pick.repo,
                    issueNumber: current.pick.issueNumber,
                    title: current.pick.title,
                    url: current.pick.url,
                    targetAgentId: chosenAgentId,
                    postClaimComment: pickerPostClaim,
                    ...(pickerPromptText.trim() ? { messageText: pickerPromptText.trim() } : {}),
                  });
                }
              }}
            >
              {chosenAgentId === "antigravity-ide"
                ? "Dizini Aç & Görevi Panoya Kopyala"
                : "Gerçek Asistan Oturumunu Başlat"}
            </button>
          </>
        }
      >
        <p>
          {agentPicker?.kind === "surface_issue"
            ? `${agentPicker.pick.repo}#${agentPicker.pick.issueNumber} (${agentPicker.pick.title}) için izole çalışma oturumunu hangi yerel asistanla başlatmak istiyorsunuz?`
            : "Bu çalışma dizininde henüz bağlı bir HUD işçisi yok. Sahte kayıt düşmek yerine görevi gerçek bir yerel asistana bağlayın veya Antigravity IDE devir paketini kopyalayın:"}
        </p>

        <div className="agent-picker-list" role="radiogroup" aria-label="Hedef yerel asistan listesi">
          {agentTargets.map((target) => {
            const checked = chosenAgentId === target.id;
            return (
              <button
                key={target.id}
                type="button"
                role="radio"
                aria-checked={checked}
                className="agent-target-option"
                onClick={() => setChosenAgentId(target.id)}
              >
                <span className="menu-item-title">
                  <Icon name={target.runtime === "ide" ? "spark" : "terminal"} size={13} />
                  <span>{target.label}</span>
                </span>
                <span className="menu-item-desc mono">
                  {target.runtime === "ide"
                    ? "Çalışma dizinini açar ve bağlamlı görev metnini panoya kopyalar"
                    : `${target.runtime.toUpperCase()} · ${target.transport.toUpperCase()} · clawhandoff işçisi`}
                </span>
              </button>
            );
          })}
        </div>

        <label className="menu-item-title" htmlFor="agent-picker-note">
          <span>Ek Yönerge / Görev Notu (isteğe bağlı):</span>
        </label>
        <textarea
          id="agent-picker-note"
          className="agent-picker-textarea"
          placeholder="Asistana iletilecek ek bağlam veya özel talimat…"
          value={pickerPromptText}
          onInput={(e) => setPickerPromptText((e.target as HTMLTextAreaElement).value)}
        />

        {agentPicker?.kind === "surface_issue" && chosenAgentId !== "antigravity-ide" ? (
          <label className="menu-item-title">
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

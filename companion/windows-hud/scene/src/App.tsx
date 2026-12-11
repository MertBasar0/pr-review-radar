import type { JSX } from "preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type {
  ActionReceipt,
  IntentMessage,
  SecondaryActionView,
  WorkCaseView,
} from "../../contracts/types.ts";
import { ConsultationDrawerContent } from "./components/ConsultationDrawer.tsx";
import { FocusDialog } from "./components/FocusDialog.tsx";
import { Icon } from "./components/Icon.tsx";
import { PolymorphicTurnResponseStage } from "./components/TurnResponseHandlers.tsx";
import { createHostBridgeClient, type LayoutMode } from "./lib/host-bridge.ts";
import { renderSafeMarkdown } from "./lib/markdown.ts";

type ThemeMode = "light" | "dark";
type PaletteMode = "std" | "cb" | "mono";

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

export function App(): JSX.Element {
  const bridge = useMemo(() => createHostBridgeClient(), []);

  const [cases, setCases] = useState<WorkCaseView[]>([]);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [layoutMode, setLayoutMode] = useState<LayoutMode>(() =>
    typeof window !== "undefined" && window.innerWidth < 760 ? "compact" : "wide",
  );
  const [theme, setTheme] = useState<ThemeMode>("light");
  const [palette, setPalette] = useState<PaletteMode>("std");
  const [includeArchived, setIncludeArchived] = useState(false);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  // Menus, drawers, and native <dialog> modals
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);
  const actionsMenuRef = useRef<HTMLDivElement | null>(null);
  const [consultOpen, setConsultOpen] = useState(false);
  const [transferModalOpen, setTransferModalOpen] = useState(false);
  const [pausedModalOpen, setPausedModalOpen] = useState(false);
  const [closureModalOpen, setClosureModalOpen] = useState(false);

  // Per-case interactive stage state
  const [selectedOptionByCase, setSelectedOptionByCase] = useState<Record<string, string>>({});
  const [selectedPubsByCase, setSelectedPubsByCase] = useState<Record<string, string[]>>({});
  const [fixDraftByCase, setFixDraftByCase] = useState<Record<string, string>>({});
  const [freeChatByCase, setFreeChatByCase] = useState<Record<string, string>>({});
  const [cleanDiskChecked, setCleanDiskChecked] = useState(true);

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
        if (msg.payload.layoutMode) {
          setLayoutMode(msg.payload.layoutMode);
        }
        if (msg.payload.highContrast) {
          setPalette("mono");
        }
        if (typeof msg.payload.includeArchived === "boolean") {
          setIncludeArchived(msg.payload.includeArchived);
        }
        setSelectedKey((prev) => {
          if (msg.payload.selectedCaseKey && incoming.some((c) => c.identity.caseKey === msg.payload.selectedCaseKey)) {
            return msg.payload.selectedCaseKey;
          }
          if (prev && incoming.some((c) => c.identity.caseKey === prev)) {
            return prev;
          }
          return incoming[0]?.identity.caseKey ?? null;
        });
        if (msg.payload.lastError) {
          setToast({ kind: "err", text: msg.payload.lastError });
        }
        setBusy(false);
      } else if (msg.type === "host.windowMetrics") {
        setLayoutMode(msg.payload.layoutMode);
        if (msg.payload.highContrast) {
          setPalette("mono");
        }
      } else if (msg.type === "host.intentResult") {
        setBusy(false);
        if (!msg.payload.ok) {
          setToast({
            kind: "err",
            text: msg.payload.error ?? "İşlem çekirdek kuralları tarafından reddedildi.",
          });
          return;
        }
        const rec: ActionReceipt | undefined = msg.payload.receipt;
        if (rec) {
          setToast({ kind: "ok", text: rec.summary });
        }
        if (msg.payload.updatedCase) {
          const updated = msg.payload.updatedCase;
          setCases((prev) => {
            if (!includeArchived && updated.archived) {
              return prev.filter((c) => c.identity.caseKey !== updated.identity.caseKey);
            }
            return prev.map((c) =>
              c.identity.caseKey === updated.identity.caseKey ? updated : c,
            );
          });
        }
      }
    });

    bridge.send({ type: "scene.ready", includeArchived: false });
    return unsub;
  }, [bridge]);

  const activeCase: WorkCaseView | null = useMemo(() => {
    if (cases.length === 0) return null;
    return cases.find((c) => c.identity.caseKey === selectedKey) ?? cases[0] ?? null;
  }, [cases, selectedKey]);

  const yourTurnCount = cases.filter((c) => c.urgency === "your_turn").length;
  const waitingCount = cases.filter((c) => c.urgency === "waiting").length;
  const totalPausedCount = cases.reduce((acc, c) => acc + c.pausedOwners.length, 0);

  const dispatchIntent = (partial: Omit<IntentMessage, "intentId" | "caseKey">) => {
    if (!activeCase) return;
    setBusy(true);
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
    setToast({ kind: "ok", text: `${label} panoya kopyalandı.` });
  };

  // Derive current case's selected publications & fix prompt defaults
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
    if (!activeCase?.primaryAction || busy) return;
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

    if (act.actionId === "stand_down_duplicate" || act.actionId === "resolve_guided_decision") {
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
    if (!activeCase || busy) return;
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
          <span className="pill-stat tone-neutral">
            <Icon name="pause" size={12} />
            <span>{totalPausedCount} Askıda</span>
          </span>
          {activeCase && activeCase.telemetry.consultationTurnCount > 0 ? (
            <span
              className="pill-stat tone-neutral"
              title="Yan danışma sayacı (danışma yalnızca İşlemler menüsünden açılır)"
            >
              <Icon name="consult" size={12} />
              <span>Danışma: {activeCase.telemetry.consultationTurnCount} tur</span>
            </span>
          ) : null}
        </div>

        <div className="telemetry-controls">
          <button
            type="button"
            className="btn-ghost"
            aria-pressed={includeArchived}
            onClick={() => {
              const next = !includeArchived;
              setIncludeArchived(next);
              bridge.send({ type: "cases.refresh", includeArchived: next });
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
            onChange={(e) => setTheme((e.target as HTMLSelectElement).value as ThemeMode)}
          >
            <option value="light">Açık Tema</option>
            <option value="dark">Koyu Tema</option>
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
            <option value="cb">Palet: Renk Körlüğü (Mavi/Kehribar)</option>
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
            className="btn-ghost"
            aria-label="Vakaları yenile"
            onClick={() => bridge.send({ type: "cases.refresh", includeArchived })}
          >
            <Icon name="refresh" size={13} />
          </button>
        </div>
      </header>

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

      <div className="workspace-body">
        {/* LAYER 2: Case Pulse Rail (196px horizontal in Compact 440 DIP; vertical span 3 in Wide) */}
        <nav className="case-rail" aria-label="Vaka akışı">
          <div className="case-rail-header">
            <span>Vaka Akışı</span>
            <span className="mono">{cases.length}</span>
          </div>
          {cases.map((c) => {
            const isSelected = activeCase?.identity.caseKey === c.identity.caseKey;
            const kindTag = c.prFacts.binding
              ? `PR #${c.prFacts.binding.number}`
              : c.identity.originKind === "pull_request"
                ? `PR #${c.identity.number}`
                : `Issue #${c.identity.number}`;
            return (
              <button
                key={c.identity.caseKey}
                type="button"
                className="case-card"
                aria-current={isSelected ? "true" : undefined}
                onClick={() => {
                  setSelectedKey(c.identity.caseKey);
                  setActionsMenuOpen(false);
                  bridge.send({ type: "cases.select", caseKey: c.identity.caseKey });
                }}
              >
                <div className="case-card-top">
                  <span className="mono">{kindTag}</span>
                  <span>
                    <Icon
                      name={
                        c.urgency === "archived"
                          ? "archive"
                          : c.urgency === "waiting"
                            ? "clock"
                            : "dot"
                      }
                      size={11}
                    />{" "}
                    {c.activeOwner.shortLabel}
                  </span>
                </div>
                <div className="case-card-title">{c.identity.title}</div>
                <div className="case-card-meta">
                  <span>{c.activeDomainLabel}</span>
                  {c.pausedOwners.length > 0 ? (
                    <span className="mono">· ⏸ {c.pausedOwners.length}</span>
                  ) : null}
                </div>
              </button>
            );
          })}
        </nav>

        {/* CENTER COLUMN: Layer 3 (Ownership Spine) + Layer 4A (Turn Stage) + Layer 4B (Sticky Dock) */}
        {activeCase ? (
          <main className="stage-column" aria-label="Aktif vaka odak sahnesi">
            {/* LAYER 3: Sovereign Ownership Spine */}
            <section className="ownership-spine" aria-label="Egemen sahiplik omurgası">
              <div className="spine-row-main">
                <div className="owner-badges">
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
                ) : null}
              </div>

              <div className="spine-telemetry-row">
                <span className="meta-chip mono">{activeCase.ownershipEnvelopeBadge}</span>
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
                    disabled={busy}
                    onClick={handlePrimaryCta}
                  >
                    <span className="cta-verb">
                      <Icon
                        name={activeCase.primaryAction.mutatesGitHub ? "pr" : "check"}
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
                      busy ||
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
              <p>Görüntülenecek vaka bulunamadı.</p>
            </div>
          </main>
        )}

        {/* LAYER 5 (Wide Inline): Isolated Side Consultation Pane */}
        {activeCase && consultOpen && layoutMode === "wide" ? (
          <aside className="consult-inline-pane" aria-label="İzole yan danışma paneli">
            <ConsultationDrawerContent
              caseView={activeCase}
              busy={busy}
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
            busy={busy}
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
                disabled={busy}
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
                  disabled={busy}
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
                disabled={busy}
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
    </div>
  );
}

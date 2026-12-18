import { ui } from "../language.ts";
import type { JSX } from "preact";
import type {
  AutomationOpenedPrEntry,
  AutomationOperationEntry,
  AutomationOperationStage,
  AutomationStatusView,
  CaseVerdictTone,
  DetectedAgentTargetView,
} from "../../../contracts/types.ts";

function formatClockSec(iso?: string | null): string | null {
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

function stageTone(stage: AutomationOperationStage): CaseVerdictTone {
  switch (stage) {
    case "pr_opened":
      return "ok";
    case "claimed":
    case "working":
    case "verifying":
      return "sig";
    case "skipped":
    case "stopped":
      return "warn";
    case "error":
      return "err";
    case "sweep":
    default:
      return "run";
  }
}

export interface AutomationPanelProps {
  automation: AutomationStatusView | null;
  agentTargets: DetectedAgentTargetView[];
  busy: boolean;
  activeIssueNumbers: ReadonlySet<number>;
  onToggleAutomation: (enabled: boolean, targetAgentId: string) => void;
  onChangeTargetAgent: (targetAgentId: string) => void;
  onRunTickNow: () => void;
  onOpenCaseByNumber: (num: number) => void;
}

export function AutomationPanel({
  automation,
  agentTargets,
  busy,
  activeIssueNumbers,
  onToggleAutomation,
  onChangeTargetAgent,
  onRunTickNow,
  onOpenCaseByNumber,
}: AutomationPanelProps): JSX.Element {
  const workerTargets = agentTargets.filter((t) => t.id !== "antigravity-ide" && t.ready);
  const selectedAgentId =
    automation?.targetAgentId ??
    workerTargets.find((t) => t.id.includes("openclaw"))?.id ??
    workerTargets[0]?.id ??
    "wsl-openclaw:codex";

  const enabled = Boolean(automation?.enabled);
  const tickInProgress = Boolean(automation?.tickInProgress);
  const startedClock = formatClockSec(automation?.sessionStartedAt);
  const lastClock = formatClockSec(automation?.lastTickAt);
  const nextClock = formatClockSec(automation?.nextTickAt);
  const stats = automation?.stats ?? {
    sweepsCount: 0,
    claimedCount: 0,
    openedPrCount: 0,
    skippedOrStoppedCount: 0,
  };
  const openedPrs = automation?.openedPrs ?? [];
  const operations = automation?.operations ?? [];

  return (
    <section className="ds-panel ds-auto-panel" aria-label={ui("Otomasyon Pilotu ve işlem özeti kartı")}>
      <div className="ds-panel-head">
        <div className="ds-disc-meta">
          <span>{ui("OTOMASYON PİLOTU · HER")} {automation?.intervalSec ?? 60} {ui("SN")}</span>
          <span
            className="ds-stamp"
            data-tone={tickInProgress ? "sig" : enabled ? "ok" : "run"}
          >
            {tickInProgress ? "TARANIYOR…" : enabled ? ui("● AÇIK") : "○ KAPALI"}
          </span>
        </div>
        <span className="ds-panel-sub">
          {startedClock ? `Başlangıç ${startedClock}` : ui("Başlatıldığında tam onaylı çalışır")}
          {lastClock ? ` · Son ${lastClock}` : ""}
          {enabled && nextClock ? ` · Sonraki ${nextClock}` : ""}
        </span>
      </div>

      <div className="ds-panel-body">
        <div
          className="ds-verdict"
          data-tone={enabled ? (stats.openedPrCount > 0 ? "ok" : "sig") : "run"}
        >
          <span className="ds-verdict-stamp">
            {enabled ? (stats.openedPrCount > 0 ? `${stats.openedPrCount} PR AÇILDI` : ui("AKTİF")) : ui("HAZIR")}
          </span>
          <span className="ds-verdict-text">
            {automation?.currentPhaseSummary ??
              ui("Otomasyon kapalı. Başlattığınızda her 60 sn temiz adayları tarar, sahiplenir ve sorun yoksa PR açar.")}
          </span>
        </div>

        <div className="ds-auto-controls">
          <div className="ds-auto-field">
            <label htmlFor="auto-worker-select" className="ds-label">
              {ui("Varsayılan clawhandoff işçisi (OpenClaw #1):")}
            </label>
            <select
              id="auto-worker-select"
              className="ds-select"
              value={selectedAgentId}
              onChange={(e) => onChangeTargetAgent((e.target as HTMLSelectElement).value)}
            >
              {workerTargets.length > 0 ? (
                workerTargets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))
              ) : (
                <option value="wsl-openclaw:codex">
                  OpenClaw · GPT-5.5 Codex · gpt-5.6-sol
                </option>
              )}
            </select>
          </div>

          <div className="ds-auto-actions">
            {enabled ? (
              <>
                <button
                  type="button"
                  className="ds-btn"
                  disabled={busy || tickInProgress}
                  onClick={onRunTickNow}
                >
                  {tickInProgress ? ui("Taranıyor…") : ui("Şimdi tara")}
                </button>
                <button
                  type="button"
                  className="ds-btn ds-btn-strong"
                  disabled={busy}
                  onClick={() => onToggleAutomation(false, selectedAgentId)}
                >
                  {ui("Otomasyonu durdur")}
                </button>
              </>
            ) : (
              <button
                type="button"
                className="ds-btn ds-btn-signal"
                disabled={busy}
                onClick={() => onToggleAutomation(true, selectedAgentId)}
              >
                {ui("Otomasyonu başlat (Her 60 sn)")}
              </button>
            )}
          </div>
        </div>

        <p className="ds-label ds-auto-note">
          {ui("Otomasyon açıkken her dakika temiz adayları tarar (aktif PR katılımcılarının kendi issue&apos;ları için kısa self-fix penceresi bırakır); temiz aday bulduğunda ek onay sormadan GitHub sahiplik bildirimi gönderir, seçili OpenClaw işçisiyle izole worktree üzerinde düzeltmeyi hazırlar ve doğrulama kapıları temizse PR açar.")}
        </p>

        <div className="ds-auto-stats" aria-label={ui("Otomasyon oturum sayaçları")}>
          <div className="ds-auto-stat">
            <span className="ds-label">{ui("Tarama")}</span>
            <strong className="mono">{stats.sweepsCount}</strong>
          </div>
          <div className="ds-auto-stat">
            <span className="ds-label">{ui("Sahiplenilen")}</span>
            <strong className="mono">{stats.claimedCount}</strong>
          </div>
          <div className="ds-auto-stat">
            <span className="ds-label">{ui("Açılan PR")}</span>
            <strong className="mono">{stats.openedPrCount}</strong>
          </div>
          <div className="ds-auto-stat">
            <span className="ds-label">{ui("Atlanan / Durdurulan")}</span>
            <strong className="mono">{stats.skippedOrStoppedCount}</strong>
          </div>
        </div>
      </div>

      {/* Opened PRs Banner Ledger */}
      {openedPrs.length > 0 ? (
        <div className="ds-auto-section">
          <div className="ds-panel-head">
            <span>{ui("OTOMASYON TARAFINDAN AÇILAN PR&apos;LAR (")}{openedPrs.length})</span>
            <span className="ds-panel-sub">{ui("Doğrudan incelemeye hazır")}</span>
          </div>
          <div className="ds-rows">
            {openedPrs.map((pr: AutomationOpenedPrEntry) => (
              <div key={`${pr.repo}#pr-${pr.prNumber}`} className="ds-row">
                <div className="ds-row-top">
                  <div className="ds-disc-meta">
                    <span className="ds-stamp" data-tone="ok">
                      {ui("PR AÇILDI")}
                    </span>
                    <a
                      href={pr.prUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="ds-case-num"
                    >
                      PR #{pr.prNumber} ↗
                    </a>
                    <span className="ds-label mono">
                      (#{pr.issueNumber} · {pr.headSha.slice(0, 8)} · {pr.branch})
                    </span>
                  </div>
                  <div className="ds-disc-meta">
                    <span className="ds-label mono">{formatClockSec(pr.openedAt) ?? ""}</span>
                    <button
                      type="button"
                      className="ds-btn ds-btn-strong"
                      onClick={() => onOpenCaseByNumber(pr.prNumber)}
                    >
                      {ui("Kartı aç →")}
                    </button>
                  </div>
                </div>
                <span>
                  <strong>{pr.issueTitle}</strong>{" "}
                  <span className="ds-label">({pr.agentLabel})</span>
                </span>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      {/* Per-Operation Summary Ledger Since Automation Started */}
      <div className="ds-auto-section">
        <div className="ds-panel-head">
          <span>{ui("BAŞLATILDIĞINDAN BERİ İŞLEM BAŞINA ÖZET (")}{operations.length})</span>
          <span className="ds-panel-sub">{ui("Kronolojik otomasyon kaydı")}</span>
        </div>
        {operations.length === 0 ? (
          <div className="ds-panel-body">
            <span className="ds-label">
              {ui("Henüz bu oturumda başlatılmış bir otomasyon işlemi yok. &ldquo;Otomasyonu başlat&rdquo; ile 60 saniyelik tarama döngüsünü devreye alabilirsiniz.")}
            </span>
          </div>
        ) : (
          <div className="ds-rows ds-auto-ledger">
            {operations.map((op: AutomationOperationEntry) => {
              const targetNum = op.prNumber ?? op.issueNumber;
              const hasCard =
                targetNum !== null &&
                (activeIssueNumbers.has(targetNum) ||
                  (op.issueNumber !== null && activeIssueNumbers.has(op.issueNumber)));
              return (
                <div key={op.operationId} className="ds-row">
                  <div className="ds-row-top">
                    <div className="ds-disc-meta">
                      <span className="ds-label mono">{formatClockSec(op.timestamp) ?? ""}</span>
                      <span className="ds-stamp" data-tone={stageTone(op.stage)}>
                        {op.stageLabel}
                      </span>
                      {op.issueNumber ? (
                        <a
                          href={`https://github.com/${op.repo}/issues/${op.issueNumber}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="mono"
                        >
                          #{op.issueNumber} ↗
                        </a>
                      ) : null}
                      {op.prNumber && op.prUrl ? (
                        <a
                          href={op.prUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="ds-case-num"
                        >
                          PR #{op.prNumber} ↗
                        </a>
                      ) : null}
                    </div>
                    {hasCard && targetNum !== null ? (
                      <button
                        type="button"
                        className="ds-btn"
                        onClick={() => onOpenCaseByNumber(op.issueNumber ?? targetNum)}
                      >
                        {ui("Kartı aç →")}
                      </button>
                    ) : null}
                  </div>
                  <span>{op.summary}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
}

export interface CaseAutomationOperationsCardProps {
  automation: AutomationStatusView | null;
  caseKey: string;
  issueNumber: number;
  prNumber: number | null;
  onOpenAutomationPilot: () => void;
}

export function CaseAutomationOperationsCard({
  automation,
  caseKey,
  issueNumber,
  prNumber,
  onOpenAutomationPilot,
}: CaseAutomationOperationsCardProps): JSX.Element | null {
  if (!automation) return null;
  const matchingOps = automation.operations.filter(
    (op) =>
      op.caseKey === caseKey ||
      op.issueNumber === issueNumber ||
      (prNumber !== null && op.prNumber === prNumber),
  );
  if (matchingOps.length === 0) return null;

  return (
    <section className="ds-panel" aria-label={ui("Bu kart için otomasyon işlem özeti")}>
      <div className="ds-panel-head">
        <div className="ds-disc-meta">
          <span>{ui("OTOMASYON İŞLEM ÖZETİ (")}{matchingOps.length})</span>
          <span className="ds-stamp" data-tone={automation.enabled ? "ok" : "run"}>
            {automation.enabled ? ui("PİLOT AÇIK") : ui("PİLOT KAPALI")}
          </span>
        </div>
        <button type="button" className="ds-plumbing-btn" onClick={onOpenAutomationPilot}>
          {ui("Tüm otomasyon kaydı (")}{automation.operations.length}) →
        </button>
      </div>
      <div className="ds-rows">
        {matchingOps.map((op) => (
          <div key={op.operationId} className="ds-row">
            <div className="ds-row-top">
              <div className="ds-disc-meta">
                <span className="ds-label mono">{formatClockSec(op.timestamp) ?? ""}</span>
                <span className="ds-stamp" data-tone={stageTone(op.stage)}>
                  {op.stageLabel}
                </span>
                {op.prNumber && op.prUrl ? (
                  <a
                    href={op.prUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="ds-case-num"
                  >
                    PR #{op.prNumber} ↗
                  </a>
                ) : null}
              </div>
              {op.agentLabel ? <span className="ds-label mono">{op.agentLabel}</span> : null}
            </div>
            <span>{op.summary}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

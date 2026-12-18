import { ui } from "../language.ts";
import type { JSX } from "preact";
import { useState } from "preact/hooks";
import type {
  AutomationStatusView,
  CandidateIssueView,
  DetectedAgentTargetView,
  SurfaceDiscoverySnapshot,
  SurfaceOpenIssueView,
  SurfaceOpportunityView,
} from "../../../contracts/types.ts";
import { AutomationPanel } from "./AutomationPanel.tsx";

export interface SurfaceIssuePick {
  repo: string;
  issueNumber: number;
  title: string;
  url: string;
  suggestedPrompt?: string;
  allowAnalysisOnly?: boolean;
}

export interface SurfaceDiscoveryPaneProps {
  discovery: SurfaceDiscoverySnapshot | null;
  automation: AutomationStatusView | null;
  agentTargets: DetectedAgentTargetView[];
  busy: boolean;
  sweepInProgress: boolean;
  activeIssueNumbers: ReadonlySet<number>;
  onOpenExistingIssue: (issueNumber: number) => void;
  onRefreshDiscovery: () => void;
  onAnalyzeTopic: (topic: string) => void;
  onPickIssueToStart: (pick: SurfaceIssuePick) => void;
  onToggleAutomation: (enabled: boolean, targetAgentId: string) => void;
  onChangeAutomationAgent: (targetAgentId: string) => void;
  onRunAutomationTick: () => void;
  onCloseDiscovery: () => void;
}

function formatShortClock(iso?: string | null): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  try {
    return new Date(ms).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
  } catch {
    return null;
  }
}

export function SurfaceDiscoveryPane({
  discovery,
  automation,
  agentTargets,
  busy,
  sweepInProgress,
  activeIssueNumbers,
  onOpenExistingIssue,
  onRefreshDiscovery,
  onAnalyzeTopic,
  onPickIssueToStart,
  onToggleAutomation,
  onChangeAutomationAgent,
  onRunAutomationTick,
  onCloseDiscovery,
}: SurfaceDiscoveryPaneProps): JSX.Element {
  const brief = discovery?.brief ?? null;
  const candidates = discovery?.candidates ?? [];
  const [topicInput, setTopicInput] = useState<string>(brief?.topic ?? "");
  const verifiedClock = formatShortClock(
    brief?.verifiedAt ?? discovery?.candidatesCapturedAt ?? brief?.generatedAt ?? null,
  );

  const handleAnalyzeSubmit = (e: Event) => {
    e.preventDefault();
    const clean = topicInput.trim();
    if (!clean || discovery?.analysisRunning) return;
    onAnalyzeTopic(clean);
  };

  return (
    <main className="ds-stage" aria-label={ui("Hedef yüzey ve potansiyel issue keşfi")}>
      <div className="ds-discovery">
        <div className="ds-discovery-top">
          <span className="ds-signature">
            {ui("◎ Yüzey keşfi · sahiplenmeden önce")}
            {brief ? ` · ${brief.repo}` : ""}
            {verifiedClock ? ` · doğrulama ${verifiedClock}` : ""}
          </span>
          <div className="ds-hero-tools">
            <button
              type="button"
              className="ds-btn"
              disabled={sweepInProgress}
              onClick={onRefreshDiscovery}
            >
              {sweepInProgress ? ui("GitHub doğrulanıyor…") : ui("Durumları GitHub'dan yenile")}
            </button>
            <button type="button" className="ds-btn" onClick={onCloseDiscovery}>
              {ui("Vaka sahnesine dön")}
            </button>
          </div>
        </div>

        <h1>{ui("Otomasyon pilotu ve hedef yüzey fırsatları")}</h1>

        <AutomationPanel
          automation={automation}
          agentTargets={agentTargets}
          busy={busy}
          activeIssueNumbers={activeIssueNumbers}
          onToggleAutomation={onToggleAutomation}
          onChangeTargetAgent={onChangeAutomationAgent}
          onRunTickNow={onRunAutomationTick}
          onOpenCaseByNumber={onOpenExistingIssue}
        />

        <form className="ds-discovery-form" onSubmit={handleAnalyzeSubmit}>
          <label htmlFor="surface-topic-input" className="sr-only">
            {ui("Analiz edilecek hedef kod yüzeyi veya konu")}
          </label>
          <input
            id="surface-topic-input"
            type="text"
            className="ds-search"
            placeholder={ui("Hedef yüzey ya da konu (ör. sessions_spawn subagents, clawhub templates, gateway auth)…")}
            value={topicInput}
            onInput={(e) => setTopicInput((e.target as HTMLInputElement).value)}
          />
          <button
            type="submit"
            className="ds-btn ds-btn-strong"
            disabled={busy || Boolean(discovery?.analysisRunning) || !topicInput.trim()}
          >
            {discovery?.analysisRunning
              ? `Analiz ediliyor (${discovery.analysisTopic ?? "…"})`
              : ui("Analiz et")}
          </button>
        </form>

        {discovery?.analysisError ? (
          <div className="ds-verdict" data-tone="err">
            <span className="ds-verdict-stamp">{ui("HATA")}</span>
            <span className="ds-verdict-text">{discovery.analysisError}</span>
          </div>
        ) : null}

        {/* 1. 5-Gate Vetted Clean Candidates */}
        <div>
          <h2>{ui("5 kapı onaylı temiz aday issue&apos;lar ·")} {candidates.length}</h2>
          {candidates.length === 0 ? (
            <p className="ds-label">
              {ui("Şu an kuyrukta yeni 5-kapı onaylı aday yok; aşağıdaki yüzey fırsatlarını inceleyebilir veya yukarıdan yeni bir yüzey taratabilirsin.")}
            </p>
          ) : (
            <div className="ds-disc-list">
              {candidates.map((cand: CandidateIssueView) => {
                const alreadyActive = activeIssueNumbers.has(cand.number);
                return (
                  <article key={`${cand.repo}#${cand.number}`} className="ds-disc-item">
                    <div className="ds-disc-meta">
                      <a
                        href={cand.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="ds-case-num"
                      >
                        #{cand.number}
                      </a>
                      <span
                        className="ds-stamp"
                        data-tone={alreadyActive ? "sig" : cand.priorityFocus ? "sig" : "ok"}
                      >
                        {alreadyActive
                          ? ui("YERELDE AKTİF")
                          : cand.priorityFocus
                            ? ui("ÖNCELİKLİ ADAY")
                            : ui("TEMİZ ADAY")}
                      </span>
                      {cand.priority ? (
                        <span className="ds-stamp" data-tone="err">
                          {cand.priority}
                        </span>
                      ) : null}
                    </div>
                    {alreadyActive ? (
                      <button
                        type="button"
                        className="ds-btn ds-btn-strong"
                        onClick={() => onOpenExistingIssue(cand.number)}
                      >
                        {ui("Vakayı aç →")}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="ds-btn ds-btn-strong"
                        disabled={busy}
                        onClick={() =>
                          onPickIssueToStart({
                            repo: cand.repo,
                            issueNumber: cand.number,
                            title: cand.title,
                            url: cand.url,
                          })
                        }
                      >
                        {ui("Sahiplen &amp; başlat")}
                      </button>
                    )}
                    <h3>{cand.title}</h3>
                    {cand.extractedPaths.length > 0 ? (
                      <p className="mono">{cand.extractedPaths.slice(0, 3).join(" · ")}</p>
                    ) : null}
                  </article>
                );
              })}
            </div>
          )}
        </div>

        {/* 2. Surface Focus Brief */}
        {brief ? (
          <>
            <div>
              <h2>
                {ui("Odak raporu:")} {brief.topic} · {brief.counts.openIssues} {ui("açık issue ·")}{" "}
                {brief.counts.localMatchedFiles} {ui("eşleşen dosya")}
              </h2>
              {brief.statusCommentary ? <p>{brief.statusCommentary}</p> : null}

              {brief.opportunities.length > 0 ? (
                <div className="ds-disc-list">
                  {brief.opportunities.map((opp: SurfaceOpportunityView, idx: number) => (
                    <article key={`${opp.title}_${idx}`} className="ds-disc-item">
                      <div className="ds-disc-meta">
                        <span className="ds-stamp" data-tone="ok">
                          {ui("FIRSAT")}
                        </span>
                        <span className="mono">{opp.refs.join(" ")}</span>
                      </div>
                      {opp.primaryIssueNumber ? (
                        <button
                          type="button"
                          className="ds-btn"
                          onClick={() =>
                            onPickIssueToStart({
                              repo: brief.repo,
                              issueNumber: opp.primaryIssueNumber!,
                              title: opp.title,
                              url: `https://github.com/${brief.repo}/issues/${opp.primaryIssueNumber}`,
                              suggestedPrompt: `${brief.repo}#${opp.primaryIssueNumber} için yüzey fırsatı: ${opp.title}\n\nDetay: ${opp.detail}`,
                              allowAnalysisOnly: true,
                            })
                          }
                        >
                          #{opp.primaryIssueNumber} {ui("başlat")}
                        </button>
                      ) : null}
                      <h3>{opp.title}</h3>
                      <p>{opp.detail}</p>
                    </article>
                  ))}
                </div>
              ) : null}
            </div>

            <div>
              <h2>{ui("Yüzeydeki açık issue&apos;lar ·")} {brief.openIssues.length}</h2>
              <div className="ds-disc-list">
                {brief.openIssues.map((iss: SurfaceOpenIssueView) => {
                  const alreadyActive = activeIssueNumbers.has(iss.number);
                  return (
                    <article key={iss.number} className="ds-disc-item">
                      <div className="ds-disc-meta">
                        <a
                          href={iss.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="ds-case-num"
                        >
                          #{iss.number}
                        </a>
                        <span
                          className="ds-stamp"
                          data-tone={
                            alreadyActive
                              ? "sig"
                              : iss.priority === "P0" || iss.priority === "P1"
                                ? "err"
                                : iss.noNewFixPr
                                  ? "warn"
                                  : "run"
                          }
                        >
                          {alreadyActive
                            ? ui("YERELDE AKTİF")
                            : iss.noNewFixPr
                              ? ui("ÖNCE ANALİZ")
                              : iss.priority
                                ? iss.priority
                                : ui("AÇIK ISSUE")}
                        </span>
                        {iss.linkedPrOpen ? (
                          <span className="ds-stamp" data-tone="warn">
                            {ui("AÇIK PR VAR")}
                          </span>
                        ) : null}
                        <span className="ds-label mono">
                          {iss.commentsCount} {ui("yorum")}{iss.author ? ` · @${iss.author}` : ""}
                        </span>
                      </div>
                      {alreadyActive ? (
                        <button
                          type="button"
                          className="ds-btn ds-btn-strong"
                          onClick={() => onOpenExistingIssue(iss.number)}
                        >
                          {ui("Vakayı aç →")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="ds-btn"
                          disabled={busy}
                          onClick={() =>
                            onPickIssueToStart({
                              repo: brief.repo,
                              issueNumber: iss.number,
                              title: iss.title,
                              url: iss.url,
                              ...(iss.noNewFixPr
                                ? {
                                    allowAnalysisOnly: true,
                                    suggestedPrompt: `${brief.repo}#${iss.number} üzerinde 'clawsweeper:no-new-fix-pr' etiketi var. PR açmadan önce kök nedeni ve sahip modül sınırlarını analiz et.`,
                                  }
                                : {}),
                            })
                          }
                        >
                          {ui("Asistanla başlat")}
                        </button>
                      )}
                      <h3>{iss.title}</h3>
                    </article>
                  );
                })}
              </div>
            </div>
          </>
        ) : null}
      </div>
    </main>
  );
}

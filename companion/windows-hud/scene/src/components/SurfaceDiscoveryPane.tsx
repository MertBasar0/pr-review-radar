import type { JSX } from "preact";
import { useState } from "preact/hooks";
import type {
  CandidateIssueView,
  SurfaceDiscoverySnapshot,
  SurfaceOpenIssueView,
  SurfaceOpportunityView,
} from "../../../contracts/types.ts";
import { Icon } from "./Icon.tsx";

export interface SurfaceIssuePick {
  repo: string;
  issueNumber: number;
  title: string;
  url: string;
  suggestedPrompt?: string;
}

export interface SurfaceDiscoveryPaneProps {
  discovery: SurfaceDiscoverySnapshot | null;
  busy: boolean;
  onAnalyzeTopic: (topic: string) => void;
  onPickIssueToStart: (pick: SurfaceIssuePick) => void;
  onCloseDiscovery: () => void;
}

export function SurfaceDiscoveryPane({
  discovery,
  busy,
  onAnalyzeTopic,
  onPickIssueToStart,
  onCloseDiscovery,
}: SurfaceDiscoveryPaneProps): JSX.Element {
  const brief = discovery?.brief ?? null;
  const candidates = discovery?.candidates ?? [];
  const [topicInput, setTopicInput] = useState<string>(brief?.topic ?? "");

  const handleAnalyzeSubmit = (e: Event) => {
    e.preventDefault();
    const clean = topicInput.trim();
    if (!clean || discovery?.analysisRunning) return;
    onAnalyzeTopic(clean);
  };

  return (
    <main className="stage-column discovery-stage" aria-label="Hedef yüzey ve potansiyel issue keşif sahnesi">
      <section className="ownership-spine" aria-label="Yüzey odak analiz çubuğu">
        <div className="spine-row-main">
          <div className="owner-badges">
            <span className="owner-capsule tone-primary">
              <Icon name="compass" size={13} />
              <span>Yüzey & Potansiyel Issue Keşfi</span>
            </span>
            {brief ? (
              <span className="meta-chip mono">
                {brief.repo} · {brief.counts.openIssues} açık issue · {brief.counts.openPrs} açık PR ·{" "}
                {brief.counts.localMatchedFiles} dosya
              </span>
            ) : null}
          </div>

          <button type="button" className="btn-ghost" onClick={onCloseDiscovery}>
            <Icon name="close" size={12} />
            <span>Vaka Sahnesine Dön</span>
          </button>
        </div>

        <form className="surface-analyze-form" onSubmit={handleAnalyzeSubmit}>
          <label htmlFor="surface-topic-input" className="sr-only">
            Analiz edilecek hedef kod yüzeyi veya konu
          </label>
          <input
            id="surface-topic-input"
            type="text"
            className="surface-topic-input"
            placeholder="Hedef yüzeyi yaz (örn: sessions_spawn subagents, clawhub templates, gateway auth)…"
            value={topicInput}
            onInput={(e) => setTopicInput((e.target as HTMLInputElement).value)}
          />
          <button
            type="submit"
            className="btn-send-chat"
            disabled={busy || Boolean(discovery?.analysisRunning) || !topicInput.trim()}
          >
            <Icon name={discovery?.analysisRunning ? "clock" : "spark"} size={13} />
            <span>
              {discovery?.analysisRunning
                ? `Analiz ediliyor (${discovery.analysisTopic ?? "…"})`
                : "Yüzeyi Analiz Et"}
            </span>
          </button>
        </form>

        {discovery?.analysisError ? (
          <div className="check-row tone-err">
            <strong>Yüzey Analizi Hatası:</strong> <span>{discovery.analysisError}</span>
          </div>
        ) : null}
      </section>

      <div className="turn-scroll-stage">
        {/* 1. 5-Gate Vetted Clean Candidate Issues (`watch-report.json` -> `activeCandidates`) */}
        <section className="discovery-section" aria-label="5 kapı onaylı temiz aday issue listesi">
          <div className="discovery-section-head">
            <h2>5 Kapı Onaylı Temiz Aday Issue&apos;lar ({candidates.length})</h2>
            <span className="meta-chip">watch-report · doğrudan sahiplenmeye uygun</span>
          </div>

          {candidates.length === 0 ? (
            <div className="discovery-empty-card">
              Şu an tarayıcı kuyruğunda bekleyen yeni 5-kapı onaylı aday issue yok; aşağıdaki{" "}
              <strong>Hedef Yüzey Raporu</strong> fırsatlarını ve açık yüzey issue&apos;larını
              inceleyebilir veya yukarıdan yeni bir kod yüzeyi taratabilirsiniz.
            </div>
          ) : (
            <div className="discovery-grid">
              {candidates.map((cand: CandidateIssueView) => (
                <article key={`${cand.repo}#${cand.number}`} className="discovery-card">
                  <div className="discovery-card-top">
                    <div className="owner-badges">
                      <a
                        href={cand.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="pill-stat tone-primary mono discovery-link"
                      >
                        #{cand.number}
                      </a>
                      {cand.priorityFocus ? (
                        <span className="pill-stat tone-warn">Öncelikli Alan</span>
                      ) : null}
                      {cand.priority ? (
                        <span className="pill-stat tone-err mono">{cand.priority}</span>
                      ) : null}
                      {cand.issueRating ? (
                        <span className="meta-chip">{cand.issueRating}</span>
                      ) : null}
                    </div>

                    <button
                      type="button"
                      className="btn-send-chat"
                      onClick={() =>
                        onPickIssueToStart({
                          repo: cand.repo,
                          issueNumber: cand.number,
                          title: cand.title,
                          url: cand.url,
                        })
                      }
                    >
                      <Icon name="terminal" size={12} />
                      <span>Asistanla Başlat</span>
                    </button>
                  </div>

                  <h3 className="discovery-card-title">{cand.title}</h3>

                  {cand.extractedPaths.length > 0 ? (
                    <div className="discovery-paths mono">
                      Dosyalar: {cand.extractedPaths.slice(0, 3).join(", ")}
                    </div>
                  ) : null}
                </article>
              ))}
            </div>
          )}
        </section>

        {/* 2. Target Surface Focus Brief (`surface-brief.json`) */}
        {brief ? (
          <>
            <section className="discovery-section" aria-label="Hedef yüzey mevcut durumu ve katkı fırsatları">
              <div className="discovery-section-head">
                <div>
                  <div className="case-heading-eyebrow">
                    <span className="mono">Odak Konusu: {brief.topic}</span>
                    <span>·</span>
                    <span>Üreten: {brief.generatedBy}</span>
                  </div>
                  <h2>{brief.title}</h2>
                </div>
              </div>

              {brief.watchedPaths.length > 0 ? (
                <div className="discovery-paths mono">
                  İzlenen yüzey yolları: {brief.watchedPaths.join(" · ")}
                </div>
              ) : null}

              {brief.statusCommentary ? (
                <article className="turn-card">
                  <div className="turn-card-header">
                    <strong>Alanın Mevcut Durumu & Mimari Yorum</strong>
                    <span className="mono">{brief.counts.mergedPrsSampled} birleşmiş PR örneklendi</span>
                  </div>
                  <p className="discovery-prose">{brief.statusCommentary}</p>
                </article>
              ) : null}

              {brief.opportunities.length > 0 ? (
                <div className="discovery-subsection">
                  <h3>Katkı Sunulabilecek Somut Fırsatlar ({brief.opportunities.length})</h3>
                  <div className="discovery-grid">
                    {brief.opportunities.map((opp: SurfaceOpportunityView, idx: number) => (
                      <article key={`${opp.title}_${idx}`} className="discovery-card tone-opportunity">
                        <div className="discovery-card-top">
                          <div className="owner-badges">
                            <span className="pill-stat tone-ok">
                              <Icon name="spark" size={11} />
                              <span>Katkı Fırsatı</span>
                            </span>
                            {opp.refs.map((r) => {
                              const num = r.replace(/[^0-9]/g, "");
                              return num ? (
                                <a
                                  key={r}
                                  href={`https://github.com/${brief.repo}/issues/${num}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="meta-chip mono discovery-link"
                                >
                                  {r}
                                </a>
                              ) : (
                                <span key={r} className="meta-chip mono">
                                  {r}
                                </span>
                              );
                            })}
                          </div>

                          {opp.primaryIssueNumber ? (
                            <button
                              type="button"
                              className="btn-ghost"
                              onClick={() =>
                                onPickIssueToStart({
                                  repo: brief.repo,
                                  issueNumber: opp.primaryIssueNumber!,
                                  title: opp.title,
                                  url: `https://github.com/${brief.repo}/issues/${opp.primaryIssueNumber}`,
                                  suggestedPrompt: `${brief.repo}#${opp.primaryIssueNumber} için yüzey fırsatı: ${opp.title}\n\nDetay: ${opp.detail}`,
                                })
                              }
                            >
                              <Icon name="terminal" size={12} />
                              <span>#{opp.primaryIssueNumber} Üzerinde Başlat</span>
                            </button>
                          ) : null}
                        </div>

                        <h4 className="discovery-card-title">{opp.title}</h4>
                        <p className="discovery-card-detail">{opp.detail}</p>
                      </article>
                    ))}
                  </div>
                </div>
              ) : null}
            </section>

            {/* 3. Open Potential Issues on This Target Surface */}
            <section className="discovery-section" aria-label="Hedef yüzeydeki açık potansiyel issue listesi">
              <div className="discovery-section-head">
                <h2>Hedef Yüzeydeki Açık Potansiyel Issue&apos;lar ({brief.openIssues.length})</h2>
                <span className="meta-chip mono">{brief.repo}</span>
              </div>

              <div className="discovery-grid">
                {brief.openIssues.map((iss: SurfaceOpenIssueView) => (
                  <article key={iss.number} className="discovery-card">
                    <div className="discovery-card-top">
                      <div className="owner-badges">
                        <a
                          href={iss.url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="pill-stat tone-primary mono discovery-link"
                        >
                          #{iss.number}
                        </a>
                        {iss.priority ? (
                          <span
                            className={`pill-stat mono ${
                              iss.priority === "P0" || iss.priority === "P1"
                                ? "tone-err"
                                : "tone-warn"
                            }`}
                          >
                            {iss.priority}
                          </span>
                        ) : null}
                        {iss.rating ? <span className="meta-chip">{iss.rating}</span> : null}
                        {iss.noNewFixPr ? (
                          <span
                            className="pill-stat tone-warn"
                            title="clawsweeper:no-new-fix-pr etiketi mevcut — doğrudan PR açmadan önce yeniden üretim / kapsam analizi önerilir"
                          >
                            Önce Analiz / Repro
                          </span>
                        ) : null}
                        <span className="meta-chip mono">
                          {iss.commentsCount} yorum{iss.author ? ` · @${iss.author}` : ""}
                        </span>
                      </div>

                      <button
                        type="button"
                        className="btn-send-chat"
                        onClick={() =>
                          onPickIssueToStart({
                            repo: brief.repo,
                            issueNumber: iss.number,
                            title: iss.title,
                            url: iss.url,
                            ...(iss.noNewFixPr
                              ? {
                                  suggestedPrompt: `${brief.repo}#${iss.number} üzerinde 'clawsweeper:no-new-fix-pr' etiketi var. PR açmadan önce kök nedeni, yeniden üretim (repro) matrisini ve sahip modül sınırlarını analiz et.`,
                                }
                              : {}),
                          })
                        }
                      >
                        <Icon name="terminal" size={12} />
                        <span>Asistanla Başlat</span>
                      </button>
                    </div>

                    <h3 className="discovery-card-title">{iss.title}</h3>
                  </article>
                ))}
              </div>
            </section>
          </>
        ) : (
          <div className="discovery-empty-card">
            Henüz kayıtlı bir hedef yüzey raporu yok. Yukarıdaki kutuya ilgilendiğiniz kod alanını
            (ör. <code>sessions_spawn</code>, <code>clawhub templates</code>) yazıp{" "}
            <strong>Yüzeyi Analiz Et</strong> düğmesine basın.
          </div>
        )}
      </div>
    </main>
  );
}

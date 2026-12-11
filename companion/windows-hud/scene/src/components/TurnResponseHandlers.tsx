import type { JSX } from "preact";
import type { WorkCaseView } from "../../../contracts/types.ts";
import { renderSafeMarkdown } from "../lib/markdown.ts";
import { Icon } from "./Icon.tsx";

export interface TurnResponseHandlerProps {
  caseView: WorkCaseView;
  selectedOptionId: string | undefined;
  onSelectOption: (optionId: string) => void;
  selectedPubIds: ReadonlySet<string>;
  onTogglePublication: (pubId: string) => void;
  fixPromptDraft: string;
  onChangeFixPromptDraft: (val: string) => void;
  cleanDiskChecked: boolean;
  onToggleCleanDisk: (checked: boolean) => void;
  onPickQuickPrompt: (prompt: string) => void;
  onCopyText: (text: string, label: string) => void;
}

function formatBytesMb(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 MB";
  return `${Math.round(bytes / 1_000_000)} MB`;
}

export function PolymorphicTurnResponseStage(props: TurnResponseHandlerProps): JSX.Element {
  const mode = props.caseView.responseStage.mode;
  switch (mode) {
    case "verification_gate":
      return <VerificationGateStageHandler {...props} />;
    case "draft_approval":
      return <DraftApprovalStageHandler {...props} />;
    case "guided_decision":
      return <GuidedDecisionStageHandler {...props} />;
    case "session_recovery":
      return <SessionRecoveryStageHandler {...props} />;
    case "lifecycle_closure":
      return <LifecycleClosureStageHandler {...props} />;
    case "free_conversation":
    default:
      return <FreeConversationStageHandler {...props} />;
  }
}

/**
 * Handler 1: FreeConversationStageHandler (`free_conversation`)
 */
function FreeConversationStageHandler({
  caseView,
  onPickQuickPrompt,
  onCopyText,
}: TurnResponseHandlerProps): JSX.Element {
  const stage = caseView.responseStage;
  const quick = stage.quickPrompts ?? [];

  return (
    <section className="handler-panel" aria-label="Serbest diyalog ve CI onay sahnesi">
      <div className="handler-title">
        <span>
          <Icon name="terminal" /> Canlı Diyalog Sahnesi ({caseView.activeOwner.shortLabel})
        </span>
        <span className="meta-chip mono">{caseView.activeDomainLabel}</span>
      </div>

      {stage.ciApprovalNote ? (
        <div className="check-row tone-warn">
          <div className="option-card-head">
            <span>
              <Icon name="clock" /> ◷ Fork CI Onayı Bekliyor (Kod Hatası Değil)
            </span>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => onCopyText(stage.ciApprovalNote!, "CI onay notu")}
            >
              <Icon name="copy" size={12} />
              <span>Kopyala</span>
            </button>
          </div>
          <pre className="uncut-pre-box">{stage.ciApprovalNote}</pre>
        </div>
      ) : null}

      {quick.length > 0 ? (
        <div className="quick-chip-row" role="group" aria-label="Hızlı yönlendirme önerileri">
          {quick.map((q) => (
            <button
              key={q}
              type="button"
              className="quick-chip"
              onClick={() => onPickQuickPrompt(q)}
            >
              ↵ {q}
            </button>
          ))}
        </div>
      ) : null}
    </section>
  );
}

/**
 * Handler 2: GuidedDecisionStageHandler (`guided_decision`)
 */
function GuidedDecisionStageHandler({
  caseView,
  selectedOptionId,
  onSelectOption,
}: TurnResponseHandlerProps): JSX.Element {
  const options = caseView.responseStage.options ?? [];
  const activeId = selectedOptionId ?? caseView.responseStage.selectedOptionId ?? options[0]?.id;

  return (
    <section className="handler-panel" aria-label="Seçenekli operatör karar sahnesi">
      <div className="handler-title">
        <span>
          <Icon name="shield" /> Seçenekli Yönlendirme Kararı
        </span>
        <span className="meta-chip mono">{options.length} seçenek</span>
      </div>
      <div className="option-grid" role="radiogroup" aria-label="Yönlendirme seçenekleri">
        {options.map((opt) => {
          const checked = opt.id === activeId;
          return (
            <button
              key={opt.id}
              type="button"
              role="radio"
              aria-checked={checked}
              className="option-card"
              onClick={() => onSelectOption(opt.id)}
            >
              <div className="option-card-head">
                <span>{opt.title}</span>
                <span className="pill-stat tone-primary">{opt.badge}</span>
              </div>
              <div>{opt.effect}</div>
            </button>
          );
        })}
      </div>
    </section>
  );
}

/**
 * Handler 3: VerificationGateStageHandler (`verification_gate`)
 */
function VerificationGateStageHandler({
  caseView,
  fixPromptDraft,
  onChangeFixPromptDraft,
}: TurnResponseHandlerProps): JSX.Element {
  const { gitFacts } = caseView;

  return (
    <section className="handler-panel" aria-label="Aday doğrulama ve kapsam kapısı">
      <div className="handler-title">
        <span>
          <Icon name="commit" /> Doğrulama & Kapsam Kapısı
        </span>
        <span className="meta-chip mono">
          Aday: {(gitFacts.candidateSha ?? "henüz yok").slice(0, 8)}
        </span>
      </div>

      {gitFacts.scopeDriftDetected ? (
        <div className="check-row tone-err">
          <strong>
            <Icon name="alert" /> ! Kapsam Kayması Tespit Edildi (Yayın Kilitli)
          </strong>
          <span>
            Dalda {gitFacts.unrelatedUpstreamCommits} yabancı upstream commit algılandı; önce aktif
            sahibe kapsam daraltma uygulanmalıdır.
          </span>
        </div>
      ) : null}

      <div className="check-grid">
        {gitFacts.checks.length === 0 ? (
          <div className="check-row tone-neutral">
            <span>
              <Icon name="question" /> ? Henüz kaydedilmiş bağımsız doğrulama koşusu yok.
            </span>
          </div>
        ) : (
          gitFacts.checks.map((chk) => {
            const passed = chk.exitCode === 0;
            return (
              <div
                key={chk.command}
                className={`check-row ${passed ? "tone-ok" : "tone-err"}`}
              >
                <div className="option-card-head">
                  <span className="mono">
                    <Icon name={passed ? "check" : "alert"} /> {passed ? "✓" : "!"} {chk.command}
                  </span>
                  <span className="mono">çıkış: {chk.exitCode ?? "?"}</span>
                </div>
                {chk.log ? <pre className="uncut-pre-box">{chk.log}</pre> : null}
              </div>
            );
          })
        )}
      </div>

      <div>
        <label htmlFor={`fix-draft-${caseView.identity.number}`} className="menu-item-title">
          Aktif sahibe ({caseView.activeOwner.shortLabel}) gidecek düzeltme yönergesi
        </label>
        <textarea
          id={`fix-draft-${caseView.identity.number}`}
          className="free-chat-input"
          rows={3}
          value={fixPromptDraft}
          onInput={(e) => onChangeFixPromptDraft((e.target as HTMLTextAreaElement).value)}
        />
      </div>
    </section>
  );
}

/**
 * Handler 4: DraftApprovalStageHandler (`draft_approval`)
 */
function DraftApprovalStageHandler({
  caseView,
  selectedPubIds,
  onTogglePublication,
  onCopyText,
}: TurnResponseHandlerProps): JSX.Element {
  const pubs = caseView.responseStage.publications ?? [];
  const ciNote = caseView.responseStage.ciApprovalNote;

  return (
    <section className="handler-panel" aria-label="Onaylı GitHub yayın taslakları sahnesi">
      <div className="handler-title">
        <span>
          <Icon name="pr" /> Operatör Onaylı GitHub Yayın Kapısı
        </span>
        <span className="meta-chip">Ajan doğrudan GitHub&apos;a yazmaz</span>
      </div>

      {pubs.length === 0 ? (
        <div className="check-row tone-primary">
          <span>
            <Icon name="shield" /> Bu aksiyon çekirdek güvenlik tarayıcısından geçerek operatör
            onayıyla yürütülecek ({caseView.primaryAction?.detail ?? caseView.identity.caseKey}).
          </span>
        </div>
      ) : (
        <div className="pub-list">
          {pubs.map((pub) => {
            const checked = selectedPubIds.has(pub.id);
            return (
              <div key={pub.id} className="pub-card">
                <div className="pub-card-head">
                  <label className="menu-item-title">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!pub.scrubClean}
                      onChange={() => onTogglePublication(pub.id)}
                    />
                    <span>{pub.kind}</span>
                    <span className="meta-chip mono">{pub.target}</span>
                  </label>
                  <span className={`pill-stat ${pub.scrubClean ? "tone-ok" : "tone-err"}`}>
                    <Icon name={pub.scrubClean ? "check" : "alert"} size={12} />
                    <span>
                      {pub.scrubClean
                        ? "✓ Gizli veri & AI imzası temiz"
                        : `! Engellendi: ${pub.scrubIssues.join(", ")}`}
                    </span>
                  </span>
                </div>
                <div
                  className="md-prose"
                  dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(pub.body) }}
                />
              </div>
            );
          })}
        </div>
      )}

      {ciNote ? (
        <div className="check-row tone-warn">
          <div className="option-card-head">
            <span>
              <Icon name="clock" /> ◷ Maintainer Fork CI Onay Notu (Tam Metin)
            </span>
            <button
              type="button"
              className="btn-ghost"
              onClick={() => onCopyText(ciNote, "CI onay notu")}
            >
              <Icon name="copy" size={12} />
              <span>Kopyala</span>
            </button>
          </div>
          <pre className="uncut-pre-box">{ciNote}</pre>
        </div>
      ) : null}
    </section>
  );
}

/**
 * Handler 5: SessionRecoveryStageHandler (`session_recovery`)
 */
function SessionRecoveryStageHandler({ caseView }: TurnResponseHandlerProps): JSX.Element {
  const rec = caseView.responseStage.recovery;

  return (
    <section className="handler-panel" aria-label="Kayıpsız oturum kurtarma sahnesi">
      <div className="handler-title">
        <span>
          <Icon name="shield" /> Kayıpsız Oturum Kurtarma
        </span>
        <span className="pill-stat tone-ok">
          <Icon name="check" size={12} />
          <span>0 mükerrer ajan mesajı</span>
        </span>
      </div>

      <div className="spine-telemetry-row">
        <span className="meta-chip mono">Kod: {rec?.faultCode ?? "RECOVERY"}</span>
        {rec?.preservedHandoffId ? (
          <span className="meta-chip mono">Handoff: {rec.preservedHandoffId}</span>
        ) : null}
        {rec?.preservedCommitSha ? (
          <span className="meta-chip mono">Korunan SHA: {rec.preservedCommitSha.slice(0, 8)}</span>
        ) : null}
      </div>

      {/* Craft #3: Uncut faultDetail without truncation */}
      <pre className="uncut-pre-box">{rec?.faultDetail ?? "Oturum durumu doğrulanacak."}</pre>
    </section>
  );
}

/**
 * Handler 6: LifecycleClosureStageHandler (`lifecycle_closure`)
 */
function LifecycleClosureStageHandler({
  caseView,
  cleanDiskChecked,
  onToggleCleanDisk,
}: TurnResponseHandlerProps): JSX.Element {
  const targets = caseView.responseStage.closureTargets ?? [];

  return (
    <section className="handler-panel" aria-label="Ortak kapanış ve temizlik sahnesi">
      <div className="handler-title">
        <span>
          <Icon name="archive" /> Ortak Yaşam Döngüsü Kapanışı
        </span>
        <span className="meta-chip">{targets.length} oturum hedefi</span>
      </div>

      <div className="check-grid">
        {targets.map((t) => (
          <div
            key={`${t.role}_${t.sessionRef ?? t.label}`}
            className="check-row tone-neutral"
          >
            <div className="option-card-head">
              <span>
                <Icon name={t.role === "paused_owner" ? "pause" : "check"} /> {t.label}
              </span>
              <span className="mono">{formatBytesMb(t.estimatedBytes)}</span>
            </div>
            <span className="mono">
              Rol: {t.role} {t.path ? `· ${t.path}` : ""}
            </span>
          </div>
        ))}
      </div>

      <label className="menu-item-title">
        <input
          type="checkbox"
          checked={cleanDiskChecked}
          onChange={(e) => onToggleCleanDisk((e.target as HTMLInputElement).checked)}
        />
        <span>İzole worktree ve geçici disk kopyalarını da temizle</span>
      </label>
    </section>
  );
}

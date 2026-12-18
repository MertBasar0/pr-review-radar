import { ui } from "../language.ts";
import type { JSX } from "preact";
import type { WorkCaseView } from "../../../contracts/types.ts";
import { renderSafeMarkdown } from "../lib/markdown.ts";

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
  forceCleanDirtyChecked: boolean;
  onToggleForceCleanDirty: (checked: boolean) => void;
  onPickQuickPrompt: (prompt: string) => void;
  onCopyText: (text: string, label: string) => void;
}

function formatBytesMb(bytes: number): string {
  if (!bytes || bytes <= 0) return "0 MB";
  return `${Math.round(bytes / 1_000_000)} MB`;
}

export function PolymorphicTurnResponseStage(props: TurnResponseHandlerProps): JSX.Element | null {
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

function FreeConversationStageHandler({
  caseView,
  onPickQuickPrompt,
  onCopyText,
}: TurnResponseHandlerProps): JSX.Element | null {
  const stage = caseView.responseStage;
  const quick = stage.quickPrompts ?? [];
  if (!stage.ciApprovalNote && quick.length === 0) {
    return null;
  }

  return (
    <section className="ds-panel" aria-label={ui("Serbest konuşma önerileri ve CI onay notu")}>
      <div className="ds-panel-head">
        <span>{ui("Serbest konuşma · hızlı başlangıç")}</span>
        <span className="ds-panel-sub">{caseView.activeDomainLabel}</span>
      </div>

      {stage.ciApprovalNote ? (
        <div className="ds-pub">
          <div className="ds-pub-head">
            <strong>{ui("◷ Fork CI onay notu")}</strong>
            <span className="ds-pub-target">{ui("kod hatası değil · maintainer onayı")}</span>
            <button
              type="button"
              className="ds-btn"
              onClick={() => onCopyText(stage.ciApprovalNote!, "CI onay notu")}
            >
              {ui("Kopyala")}
            </button>
          </div>
          <pre className="ds-pre">{stage.ciApprovalNote}</pre>
        </div>
      ) : null}

      {quick.length > 0 ? (
        <div className="ds-panel-body">
          <div className="ds-quick" role="group" aria-label={ui("Hızlı yönlendirme önerileri")}>
            {quick.map((q) => (
              <button
                key={q}
                type="button"
                className="ds-btn"
                onClick={() => onPickQuickPrompt(q)}
              >
                ↵ {q}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function GuidedDecisionStageHandler({
  caseView,
  selectedOptionId,
  onSelectOption,
}: TurnResponseHandlerProps): JSX.Element {
  const options = caseView.responseStage.options ?? [];
  const activeId = selectedOptionId ?? caseView.responseStage.selectedOptionId ?? options[0]?.id;

  return (
    <section className="ds-panel" aria-label={ui("Seçenekli operatör karar sahnesi")}>
      <div className="ds-panel-head">
        <span>{ui("Seçenekler ·")} {options.length}</span>
        <span className="ds-panel-sub">{ui("birini seç ya da alta kendi kararını yaz")}</span>
      </div>
      <div className="ds-panel-body">
        <div className="ds-option-list" role="radiogroup" aria-label={ui("Karar seçenekleri")}>
          {options.map((opt, idx) => {
            const checked = opt.id === activeId;
            return (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={checked}
                className="ds-option"
                onClick={() => onSelectOption(opt.id)}
              >
                <div className="ds-option-head">
                  <strong>
                    {idx + 1} · {ui(opt.title ?? "")}
                  </strong>
                  <span className="ds-stamp" data-tone="run">
                    {ui(opt.badge ?? "")}
                  </span>
                </div>
                <span className="ds-option-desc">{ui(opt.effect ?? "")}</span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function VerificationGateStageHandler({
  caseView,
  fixPromptDraft,
  onChangeFixPromptDraft,
}: TurnResponseHandlerProps): JSX.Element {
  const { gitFacts } = caseView;

  return (
    <section className="ds-panel" aria-label={ui("Doğrulama ve kapsam kapısı")}>
      <div className="ds-panel-head">
        <span>{ui("Doğrulama kapısı")}</span>
        <span className="ds-panel-sub">
          {ui("aday")} {(gitFacts.candidateSha ?? "yok").slice(0, 8)}
          {gitFacts.currentFileCount !== null ? ` · ${gitFacts.currentFileCount} dosya` : ""}
        </span>
      </div>

      {gitFacts.scopeDriftDetected ? (
        <div className="ds-row">
          <div className="ds-row-top">
            <strong>{ui("■ Kapsam kayması tespit edildi (yayın kilitli)")}</strong>
            <span className="ds-row-val" data-tone="err">
              +{gitFacts.unrelatedUpstreamCommits} {ui("yabancı commit")}
            </span>
          </div>
          <span className="ds-label">
            {ui("Yayın öncesi aktif sahibe kapsam daraltma uygulanmalıdır.")}
          </span>
        </div>
      ) : null}

      <div className="ds-rows">
        {gitFacts.checks.length === 0 ? (
          <div className="ds-row">
            <span className="ds-label">{ui("Henüz kaydedilmiş bağımsız doğrulama koşusu yok.")}</span>
          </div>
        ) : (
          gitFacts.checks.map((chk) => {
            const passed = chk.exitCode === 0;
            return (
              <div key={chk.command} className="ds-row">
                <div className="ds-row-top">
                  <span className="mono">
                    {passed ? "✓ " : "■ "}
                    {chk.command}
                  </span>
                  <span className="ds-row-val" data-tone={passed ? "ok" : "err"}>
                    {passed ? ui("yeşil") : `çıkış ${chk.exitCode ?? "?"}`}
                  </span>
                </div>
                {chk.log ? <pre className="ds-pre">{chk.log}</pre> : null}
              </div>
            );
          })
        )}
      </div>

      <div className="ds-panel-body">
        <label htmlFor={`fix-draft-${caseView.identity.number}`} className="ds-label">
          {caseView.activeOwner.shortLabel} {ui("oturumuna gidecek düzeltme görevi (düzenlenebilir)")}
        </label>
        <textarea
          id={`fix-draft-${caseView.identity.number}`}
          className="ds-textarea"
          rows={3}
          value={fixPromptDraft}
          onInput={(e) => onChangeFixPromptDraft((e.target as HTMLTextAreaElement).value)}
        />
      </div>
    </section>
  );
}

function DraftApprovalStageHandler({
  caseView,
  selectedPubIds,
  onTogglePublication,
  onCopyText,
}: TurnResponseHandlerProps): JSX.Element {
  const pubs = caseView.responseStage.publications ?? [];
  const ciNote = caseView.responseStage.ciApprovalNote;

  return (
    <section className="ds-panel" aria-label={ui("Yayın taslağı onayı")}>
      <div className="ds-panel-head">
        <span>{ui("Yayın taslakları ·")} {pubs.length}</span>
        <span className="ds-panel-sub">{ui("ajan doğrudan GitHub&apos;a yazmaz")}</span>
      </div>

      {pubs.length === 0 ? (
        <div className="ds-panel-body">
          <span className="ds-label">
            {ui("Bu işlem güvenlik tarayıcısından geçerek senin onayınla yürütülecek (")}
            {caseView.primaryAction?.detail ?? caseView.identity.caseKey}).
          </span>
        </div>
      ) : (
        pubs.map((pub) => {
          const checked = selectedPubIds.has(pub.id);
          return (
            <div key={pub.id} className="ds-pub">
              <div className="ds-pub-head">
                <label>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!pub.scrubClean}
                    onChange={() => onTogglePublication(pub.id)}
                  />
                  <span>{pub.kind}</span>
                </label>
                <span className="ds-pub-target">→ {pub.target}</span>
                <span className="ds-pub-scrub" data-clean={String(pub.scrubClean)}>
                  {pub.scrubClean
                    ? ui("✓ yol/token/AI imzası temiz")
                    : `■ engellendi: ${pub.scrubIssues.join(", ")}`}
                </span>
              </div>
              <div
                className="md-prose"
                dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(pub.body) }}
              />
            </div>
          );
        })
      )}

      {ciNote ? (
        <div className="ds-pub">
          <div className="ds-pub-head">
            <strong>{ui("◷ Fork CI onay notu")}</strong>
            <span className="ds-pub-target">{ui("maintainer onayı")}</span>
            <button
              type="button"
              className="ds-btn"
              onClick={() => onCopyText(ciNote, "CI onay notu")}
            >
              {ui("Kopyala")}
            </button>
          </div>
          <pre className="ds-pre">{ciNote}</pre>
        </div>
      ) : null}
    </section>
  );
}

function SessionRecoveryStageHandler({ caseView }: TurnResponseHandlerProps): JSX.Element {
  const rec = caseView.responseStage.recovery;

  return (
    <section className="ds-panel" aria-label={ui("Kayıpsız oturum kurtarma")}>
      <div className="ds-panel-head">
        <span>{ui("Kayıpsız kurtarma")}</span>
        <span className="ds-panel-sub">{ui("0 mükerrer ajan mesajı")}</span>
      </div>

      <div className="ds-rows">
        {rec?.preservedHandoffId ? (
          <div className="ds-row">
            <div className="ds-row-top">
              <span>{ui("✓ Korunan oturum")}</span>
              <span className="ds-row-val" data-tone="ok">
                {rec.preservedHandoffId}
              </span>
            </div>
          </div>
        ) : null}
        {rec?.preservedCommitSha ? (
          <div className="ds-row">
            <div className="ds-row-top">
              <span>{ui("✓ Korunan aday commit")}</span>
              <span className="ds-row-val" data-tone="ok">
                {rec.preservedCommitSha.slice(0, 8)}
              </span>
            </div>
          </div>
        ) : null}
        <div className="ds-row">
          <div className="ds-row-top">
            <span>{ui("▲ Altyapı teşhis kodu")}</span>
            <span className="ds-row-val" data-tone="warn">
              {rec?.faultCode ?? "RECOVERY"}
            </span>
          </div>
        </div>
      </div>

      <div className="ds-panel-body">
        <pre className="ds-pre">{rec?.faultDetail ?? ui("Oturum durumu doğrulanacak.")}</pre>
      </div>
    </section>
  );
}

function LifecycleClosureStageHandler({
  caseView,
  cleanDiskChecked,
  onToggleCleanDisk,
  forceCleanDirtyChecked,
  onToggleForceCleanDirty,
}: TurnResponseHandlerProps): JSX.Element {
  const targets = caseView.responseStage.closureTargets ?? [];

  return (
    <section className="ds-panel" aria-label={ui("Ortak kapanış ve temizlik")}>
      <div className="ds-panel-head">
        <span>{ui("Ortak akıbet · tek atomik kapanış")}</span>
        <span className="ds-panel-sub">{targets.length} {ui("oturum hedefi")}</span>
      </div>

      <div className="ds-rows">
        {targets.map((t) => (
          <div key={`${t.role}_${t.sessionRef ?? t.label}`} className="ds-row">
            <div className="ds-row-top">
              <span>
                {t.role === "paused_owner" ? "⏸ " : "✓ "}
                {t.label}
              </span>
              <span className="ds-row-val" data-tone="ok">
                {formatBytesMb(t.estimatedBytes)}
              </span>
            </div>
            {t.path ? <span className="ds-label mono">{t.path}</span> : null}
          </div>
        ))}
      </div>

      <div className="ds-panel-body">
        <label className="ds-menu-item-title">
          <input
            type="checkbox"
            checked={cleanDiskChecked}
            onChange={(e) => onToggleCleanDisk((e.target as HTMLInputElement).checked)}
          />
          <span>{ui("İzole worktree ve geçici disk kopyalarını da temizle")}</span>
        </label>
        {cleanDiskChecked ? (
          <label className="ds-menu-item-title">
            <input
              type="checkbox"
              checked={forceCleanDirtyChecked}
              onChange={(e) => onToggleForceCleanDirty((e.target as HTMLInputElement).checked)}
            />
            <span>
              {ui("Kaydedilmemiş geçici ajan değişiklikleri varsa da izole HUD worktree&apos;sini sil (harici kullanıcı dizinlerine dokunulmaz)")}
            </span>
          </label>
        ) : null}
      </div>
    </section>
  );
}

import type { JSX } from "preact";
import { useState } from "preact/hooks";
import type { WorkCaseView } from "../../../contracts/types.ts";
import { renderSafeMarkdown } from "../lib/markdown.ts";
import { Icon } from "./Icon.tsx";

export interface ConsultationDrawerProps {
  caseView: WorkCaseView;
  busy: boolean;
  onClose: () => void;
  onAskPeer: (questionText: string) => void;
  onInjectTurn: (consultId: string, turnNumber: number) => void;
}

export function ConsultationDrawerContent({
  caseView,
  busy,
  onClose,
  onAskPeer,
  onInjectTurn,
}: ConsultationDrawerProps): JSX.Element {
  const [question, setQuestion] = useState("");
  const peerLabel = caseView.activeOwner.kind === "robo" ? "Yerel Ajan" : "Akran Ajan";
  const attachedSet = new Set(
    caseView.contextAttachments
      .filter((a) => a.consultId && a.consultTurnNumber)
      .map((a) => `${a.consultId}:${a.consultTurnNumber}`),
  );

  const handleSubmit = (e: Event) => {
    e.preventDefault();
    const trimmed = question.trim();
    if (!trimmed || busy) return;
    onAskPeer(trimmed);
    setQuestion("");
  };

  return (
    <div className="ds-consult-inner">
      <div className="ds-consult-head">
        <strong>{peerLabel} · Yan Danışma</strong>
        <button
          type="button"
          className="ds-btn"
          aria-label="Yan danışma çekmecesini kapat"
          onClick={onClose}
        >
          Kapat
        </button>
      </div>

      <div className="ds-consult-note">
        İzole oturum: aktif sahip <strong>{caseView.activeOwner.shortLabel}</strong> olarak kalır;
        buradaki notlar yalnız sen eklersen bağlama geçer.
      </div>

      <div className="ds-consult-turns">
        {caseView.consultations.length === 0 ||
        caseView.consultations.every((c) => c.turns.length === 0) ? (
          <p className="ds-label">Henüz yan danışma sorusu yok. Aşağıdan izole bir soru gönder.</p>
        ) : (
          caseView.consultations.map((thread) =>
            thread.turns.map((turn) => {
              const key = `${thread.consultId}:${turn.turnNumber}`;
              const isAttached = attachedSet.has(key) || Boolean(turn.injectedToActiveOwner);
              return (
                <article key={key} className="ds-consult-turn">
                  <div className="ds-consult-q mono">
                    {thread.peerLabel} · Tur #{turn.turnNumber}
                    {turn.question ? ` — "${turn.question}"` : ""}
                  </div>
                  <div
                    className="md-prose"
                    dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(turn.answer) }}
                  />
                  <div>
                    {caseView.activeOwner.kind === "unassigned" ? (
                      <span className="ds-label">Bağlam eklemek için önce sahip ata</span>
                    ) : isAttached ? (
                      <span className="ds-stamp" data-tone="ok">
                        ✓ Aktif sahibin bağlamında
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="ds-btn"
                        disabled={busy}
                        onClick={() => onInjectTurn(thread.consultId, turn.turnNumber)}
                      >
                        <Icon name="clip" size={12} />
                        <span>+ Bu notu {caseView.activeOwner.shortLabel} bağlamına ekle</span>
                      </button>
                    )}
                  </div>
                </article>
              );
            }),
          )
        )}
      </div>

      <form className="ds-consult-form" onSubmit={handleSubmit}>
        <label htmlFor={`consult-q-${caseView.identity.number}`} className="sr-only">
          {peerLabel} yan danışma sorusu
        </label>
        <input
          id={`consult-q-${caseView.identity.number}`}
          className="ds-search"
          placeholder={`${peerLabel} danışma sorusu…`}
          value={question}
          onInput={(e) => setQuestion((e.target as HTMLInputElement).value)}
        />
        <button type="submit" className="ds-btn ds-btn-strong" disabled={busy || !question.trim()}>
          Sor
        </button>
      </form>
    </div>
  );
}

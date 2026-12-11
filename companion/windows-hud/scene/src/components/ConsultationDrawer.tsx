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
  const peerLabel = caseView.activeOwner.kind === "robo" ? "Yerel Ajan" : "Robo";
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
    <div className="consult-container">
      <div className="consult-header">
        <span className="menu-item-title">
          <Icon name="consult" />
          <span>Yan Danışma · {peerLabel}</span>
        </span>
        <button
          type="button"
          className="btn-ghost"
          aria-label="Yan danışma çekmecesini kapat"
          onClick={onClose}
        >
          <Icon name="close" size={13} />
          <span>Kapat</span>
        </button>
      </div>

      <div className="consult-turns">
        <div className="check-row tone-ok">
          <strong>
            <Icon name="shield" /> İzole Yan Danışma
          </strong>
          <span>
            Aktif sahip <strong>{caseView.activeOwner.shortLabel}</strong> olarak kalır; buradaki
            hiçbir yanıt siz bağlam olarak ekleyene kadar aktif oturuma karışmaz.
          </span>
        </div>

        {caseView.consultations.length === 0 ||
        caseView.consultations.every((c) => c.turns.length === 0) ? (
          <div className="check-row tone-neutral">
            <span>Henüz yan danışma turu yok. Aşağıdan izole bir soru gönderebilirsiniz.</span>
          </div>
        ) : (
          caseView.consultations.map((thread) =>
            thread.turns.map((turn) => {
              const key = `${thread.consultId}:${turn.turnNumber}`;
              const isAttached = attachedSet.has(key) || Boolean(turn.injectedToActiveOwner);
              return (
                <article key={key} className="consult-turn-card">
                  <div className="turn-card-header">
                    <span className="mono">
                      {thread.peerLabel} · Tur #{turn.turnNumber}
                    </span>
                  </div>
                  {turn.question ? (
                    <div>
                      <strong>Soru:</strong> {turn.question}
                    </div>
                  ) : null}
                  <div
                    className="md-prose"
                    dangerouslySetInnerHTML={{ __html: renderSafeMarkdown(turn.answer) }}
                  />
                  <div>
                    {caseView.activeOwner.kind === "unassigned" ? (
                      <span className="meta-chip">Bağlam eklemek için önce sahip atayın</span>
                    ) : isAttached ? (
                      <span className="pill-stat tone-ok">
                        <Icon name="check" size={12} />
                        <span>✓ Aktif sahibin bağlamında</span>
                      </span>
                    ) : (
                      <button
                        type="button"
                        className="btn-ghost"
                        disabled={busy}
                        onClick={() => onInjectTurn(thread.consultId, turn.turnNumber)}
                      >
                        <Icon name="clip" size={12} />
                        <span>+ Bu danışma notunu aktif ajana bağlam ekle</span>
                      </button>
                    )}
                  </div>
                </article>
              );
            }),
          )
        )}
      </div>

      <form className="consult-composer" onSubmit={handleSubmit}>
        <label htmlFor={`consult-q-${caseView.identity.number}`} className="sr-only">
          {peerLabel} yan danışma sorusu
        </label>
        <input
          id={`consult-q-${caseView.identity.number}`}
          className="free-chat-input"
          placeholder={`${peerLabel} danışma sorusu…`}
          value={question}
          onInput={(e) => setQuestion((e.target as HTMLInputElement).value)}
        />
        <button type="submit" className="btn-send-chat" disabled={busy || !question.trim()}>
          Sor
        </button>
      </form>
    </div>
  );
}

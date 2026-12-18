import { ui } from "../language.ts";
import type { ComponentChildren, JSX } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { Icon } from "./Icon.tsx";

export interface FocusDialogProps {
  open: boolean;
  titleId: string;
  title: string;
  sheetInCompact?: boolean;
  onClose: () => void;
  children: ComponentChildren;
  footer?: ComponentChildren;
}

/**
 * Craft #5 & #10: Real native `<dialog>` overlay (immediately visible in 440 DIP compact mode as a
 * bottom sheet, with Escape handling, focus trap via showModal(), and accessible close control).
 */
export function FocusDialog({
  open,
  titleId,
  title,
  sheetInCompact = false,
  onClose,
  children,
  footer,
}: FocusDialogProps): JSX.Element | null {
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open && !el.open) {
      el.showModal();
    } else if (!open && el.open) {
      el.close();
    }
  }, [open]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      className={sheetInCompact ? "odak-dialog odak-dialog-sheet" : "odak-dialog"}
      aria-labelledby={titleId}
      aria-modal="true"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) {
          onClose();
        }
      }}
    >
      <div className="dialog-inner">
        <div className="dialog-header">
          <span id={titleId}>{title}</span>
          <button
            type="button"
            className="ds-btn"
            aria-label={`${title} penceresini kapat`}
            onClick={onClose}
          >
            <Icon name="close" size={13} />
            <span>{ui("Kapat")}</span>
          </button>
        </div>
        <div className="dialog-body">{children}</div>
        {footer ? <div className="dialog-footer">{footer}</div> : null}
      </div>
    </dialog>
  );
}

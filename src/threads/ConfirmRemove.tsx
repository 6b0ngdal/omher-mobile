// The small confirm under a thread row's x. Cancel (or Escape, or a press outside) sends nothing; the second
// button stops the thread when it runs and archives it in Hermes (hidden, messages kept, restorable).
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNarrow } from "../app/narrow";
import { t } from "../i18n";

const W = 236;

interface ConfirmProps {
  at: DOMRect;
  running: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
  words?: { ask: string; yes: string };
  pending?: string;
  failure?: string;
  disabled?: boolean;
  testId?: string;
}

export function ConfirmRemove({
  at, running, onCancel, onConfirm, words, pending, failure, disabled, testId = "thread-confirm",
}: ConfirmProps) {
  const [busy, setBusy] = useState(false);
  const progress = busy ? pending : undefined;
  const notice = failure ?? progress;
  const ask = notice ?? words?.ask ?? (running ? t("thread.removeRunning") : t("thread.removeAsk"));
  const yes = words?.yes ?? (running ? t("thread.stopRemove") : t("thread.removeYes"));
  const ref = useRef<HTMLDivElement>(null);
  const dismiss = useRef<HTMLButtonElement>(null);
  const narrow = useNarrow();
  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    dismiss.current?.focus();
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onCancel();
    };
    document.addEventListener("mousedown", onDown);
    return () => {
      document.removeEventListener("mousedown", onDown);
      if (back && document.contains(back)) back.focus();
    };
  }, [onCancel]);
  const left = Math.max(6, Math.min(at.right - W, window.innerWidth - W - 6));
  const top = Math.max(6, Math.min(at.bottom + 4, window.innerHeight - (failure ? 156 : 96)));
  return createPortal(
    <>
      {/* a phone's press outside lands here, so it only cancels (the listener above) and never opens the row under it */}
      {narrow && <div className="th-confirm-catch" />}
      <div
        ref={ref}
        className="th-confirm th-remove-confirm"
        role="alertdialog"
        aria-modal="false"
        aria-label={ask}
        style={narrow ? undefined : { left, top, width: W }}
        data-testid={testId}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            onCancel();
          }
        }}
      >
        <p role={failure ? "alert" : progress ? "status" : undefined}>{ask}</p>
        <div className="th-confirm-b">
          <button type="button" ref={dismiss} onClick={onCancel} data-default data-testid="thread-cancel">
            {t(notice ? "page.close" : "thread.cancel")}
          </button>
          {!notice && <button
            type="button"
            className="danger"
            disabled={busy || disabled}
            data-testid="thread-confirm-remove"
            onClick={async () => {
              dismiss.current?.focus({ preventScroll: true });
              setBusy(true);
              await onConfirm();
            }}
          >
            {yes}
          </button>}
        </div>
      </div>
    </>,
    document.body,
  );
}

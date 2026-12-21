// A quiet copy control: an icon that shows on hover of its row (CSS), copies its text, and says "Copied" for a
// moment. Used on an answer, on a message the person sent, and on each code block, in the bot chat and SESSIONS
// chats alike.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useBackLayer } from "../../app/backLayers";
import { useNarrow } from "../../app/narrow";
import { t } from "../../i18n";
import "./copy.css";

const CopyIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinejoin="round" aria-hidden="true">
    <rect x="8.5" y="8.5" width="11.5" height="11.5" rx="2" />
    <path d="M15.5 8.5V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7.5a2 2 0 0 0 2 2h2.5" />
  </svg>
);
const CheckIcon = () => (
  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m5 12.5 4.5 4.5L19 7.5" />
  </svg>
);

/** Copies `text` (a function: read when clicked, so a code block's text is never held twice). `holdMs`: how long it
 *  says "Copied". */
export function CopyButton({ text, className, testId, holdMs = 1400 }: { text: () => string; className?: string; testId?: string; holdMs?: number }) {
  const [state, setState] = useState<"idle" | "copied" | { manual: string }>("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);
  const done = state === "copied";
  const label = done ? t("copy.done") : t("copy.copy");
  const copy = async () => {
    const value = text();
    if (timer.current) clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
      timer.current = setTimeout(() => setState("idle"), holdMs);
    } catch {
      setState({ manual: value });
    }
  };
  return (
    <>
      <button
        type="button"
        className={`copy-btn${done ? " done" : ""}${className ? ` ${className}` : ""}`}
        aria-label={label}
        title={label}
        data-testid={testId}
        onClick={(e) => {
          e.stopPropagation();
          void copy();
        }}
      >
        {done ? <CheckIcon /> : <CopyIcon />}
      </button>
      {typeof state === "object" && <ManualCopy text={state.manual} close={() => setState("idle")} />}
    </>
  );
}

function ManualCopy({ text, close }: { text: string; close: () => void }) {
  const box = useRef<HTMLDialogElement>(null);
  useBackLayer(useNarrow(), close);
  useLayoutEffect(() => {
    const dialog = box.current!;
    dialog.showModal();
    dialog.querySelector("textarea")?.select();
    return () => dialog.close();
  }, []);
  return createPortal(
    <dialog
      ref={box}
      className="upd-dlg copy-manual"
      role="alertdialog"
      aria-modal="true"
      aria-label={t("files.copyFailed")}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      onCancel={close}
    >
      <label>
        {t("files.copyFailed")}
        <textarea readOnly value={text} rows={5} />
      </label>
      <div className="upd-dlg-f">
        <button type="button" onClick={close}>{t("page.close")}</button>
      </div>
    </dialog>,
    document.body,
  );
}

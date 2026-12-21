import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { ANCHOR_MAX_HEIGHT, popoverPosition } from "./popoverPosition";
import { t } from "../i18n";
import { composing } from "../lib/ime";
import { isTopDialog } from "../lib/topDialog";

/** Visible viewport height for phone bottom-sheet layout, honoring soft-keyboard shrinkage unless pinch-zoomed. */
export function visibleSheetViewportHeight(
  winHeight: number,
  vv?: { height: number; scale?: number } | null,
): number {
  return vv && (vv.scale ?? 1) <= 1.01 && vv.height > 0 ? Math.min(winHeight, vv.height) : winHeight;
}

/** On a phone (`.window.narrow`), promotes popovers taller than half the visible viewport height (accounting for soft
 *  keyboard shrinkage unless pinch-zoomed) to a bottom sheet. */
export function popoverTooTall(
  height: number,
  winHeight: number,
  vv?: { height: number; scale?: number } | null,
): boolean {
  const visibleH = visibleSheetViewportHeight(winHeight, vv);
  return height > visibleH / 2;
}

/** On a phone, whether a short popover drawn in place under its trigger would end below the visible screen's foot
 *  (a trigger low in the drawer, or the soft keyboard covering the foot). Such a popover cannot stay where its trigger
 *  is without hiding its last rows, so it becomes a bottom sheet too. */
export function popoverRunsOff(
  bottom: number,
  winHeight: number,
  vv?: { height: number; scale?: number } | null,
): boolean {
  return bottom > visibleSheetViewportHeight(winHeight, vv);
}

/** Bounds a phone bottom sheet's user-resized height inside `[minH, maxH]` relative to the visible viewport. */
export function clampSheetHeight(
  rawH: number,
  winHeight: number,
  vv?: { height: number; scale?: number } | null,
): number {
  const availH = visibleSheetViewportHeight(winHeight, vv);
  const maxH = Math.max(1, Math.round(availH * 0.94));
  const minH = Math.min(maxH, Math.max(160, Math.min(220, Math.round(availH * 0.35))));
  return Math.max(minH, Math.min(maxH, Math.round(rawH)));
}

/** Whether a downward drag pulled the sheet far enough below the minimum height to dismiss it. */
export function shouldDismissSheetDrag(
  rawH: number,
  startH: number,
  winHeight: number,
  vv?: { height: number; scale?: number } | null,
): boolean {
  const availH = visibleSheetViewportHeight(winHeight, vv);
  const minH = Math.max(160, Math.min(220, Math.round(availH * 0.35)));
  return startH - rawH >= 72 && rawH < Math.min(120, minH - 48);
}

const SHEET_DRAG_IGNORE = [
  "button",
  "a",
  "input",
  "select",
  "textarea",
  "label",
  "[role='button']",
  "[role='menuitem']",
  "[role='menuitemradio']",
  "[role='option']",
  "[role='tab']",
  "[role='switch']",
  "[role='separator']",
  ".ss-scroll",
  ".mp-list",
  ".act-skills-content",
  ".ab-list",
  ".mp-chips",
].join(", ");

const SHEET_KEY_STEP = 24;

/**
 * Anchored popover: render it inside a `position: relative` wrapper next to its trigger.
 * Closes on outside click and on Escape; `onClose` gets which one, so a trigger can take focus back on Escape.
 * On a phone (`.window.narrow`) one taller than half the screen becomes a bottom sheet over the scrim, and so does an
 * in-place one (no `anchor`) that would end below the visible screen.
 */
export function Popover({
  open,
  onClose,
  children,
  align = "right",
  side = "bottom",
  width = 248,
  className,
  label,
  anchor,
  id,
  fit = true,
}: {
  open: boolean;
  onClose: (why: "escape" | "outside") => void;
  children: ReactNode;
  align?: "left" | "right";
  side?: "top" | "bottom";
  /** px, or any CSS width (e.g. a `min()` that keeps a menu inside the sidebar) */
  width?: number | string;
  className?: string;
  label?: string;
  /** Opt-in portal placement for triggers inside scrolling / clipped content. */
  anchor?: RefObject<HTMLElement | null>;
  id?: string;
  /** false for a popover that places itself inside the window */
  fit?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  // Measure the first frame with the same height cap as the final anchored popover.
  const [position, setPosition] = useState<CSSProperties>({ visibility: "hidden", maxHeight: ANCHOR_MAX_HEIGHT });
  const [leaving, setLeaving] = useState(false);
  const [sheet, setSheet] = useState(false);
  const [sheetH, setSheetH] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  const [vpTick, setVpTick] = useState(0);
  const dragRef = useRef<{ pointerId: number; startY: number; startH: number; moved: boolean; passive: boolean; target: HTMLElement | null } | null>(null);
  const [wasOpen, setWasOpen] = useState(open);
  const last = useRef(children);
  if (open) last.current = children;
  else if (!leaving && !wasOpen) last.current = null;
  if (open !== wasOpen) {
    setWasOpen(open);
    setLeaving(!open);
    if (open) {
      setSheet(false);
      setSheetH(null);
      setResizing(false);
      dragRef.current = null;
    }
  }
  useEffect(() => {
    if (!open || !sheet || sheetH === null) return;
    const onResize = () => setVpTick((n) => n + 1);
    addEventListener("resize", onResize);
    window.visualViewport?.addEventListener("resize", onResize);
    return () => {
      removeEventListener("resize", onResize);
      window.visualViewport?.removeEventListener("resize", onResize);
    };
  }, [open, sheet, sheetH]);
  void vpTick;
  const effectiveSheetH = sheet && sheetH !== null ? clampSheetHeight(sheetH, innerHeight, window.visualViewport) : null;
  const beginGripResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!open || !sheet || (e.pointerType === "mouse" && e.button !== 0)) return;
    const startH = ref.current?.getBoundingClientRect().height ?? 360;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture?.(e.pointerId);
    dragRef.current = { pointerId: e.pointerId, startY: e.clientY, startH, moved: false, passive: false, target: e.currentTarget };
    setResizing(true);
  };
  const beginHeaderResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!open || !sheet || (e.pointerType === "mouse" && e.button !== 0)) return;
    if (e.target instanceof Element && e.target.closest(SHEET_DRAG_IGNORE)) return;
    const startH = ref.current?.getBoundingClientRect().height ?? 360;
    dragRef.current = { pointerId: e.pointerId, startY: e.clientY, startH, moved: false, passive: true, target: e.currentTarget };
  };
  const moveResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    const st = dragRef.current;
    if (!st || e.pointerId !== st.pointerId) return;
    const dy = st.startY - e.clientY;
    const threshold = st.passive ? 6 : 3;
    if (!st.moved && Math.abs(dy) < threshold) return;
    if (!st.moved && st.passive) {
      st.target?.setPointerCapture?.(e.pointerId);
      setResizing(true);
    }
    st.moved = true;
    e.preventDefault();
    setSheetH(clampSheetHeight(st.startH + dy, window.innerHeight, window.visualViewport));
  };
  const endResize = (e: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    const st = dragRef.current;
    if (!st || e.pointerId !== st.pointerId) return;
    dragRef.current = null;
    setResizing(false);
    if (!cancelled && st.moved) {
      const rawH = st.startH + (st.startY - e.clientY);
      if (shouldDismissSheetDrag(rawH, st.startH, window.innerHeight, window.visualViewport)) {
        onClose("outside");
        return;
      }
      setSheetH(clampSheetHeight(rawH, window.innerHeight, window.visualViewport));
    }
  };
  // A finger's first target holds its implicit capture; moving it to the sheet past the slop fires lostpointercapture on
  // that child, which bubbles here. Only the element the drag captured on ends it.
  const lostResize = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.target !== dragRef.current?.target) return;
    endResize(e, true);
  };
  const onGripKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!open || !sheet) return;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      const cur = effectiveSheetH ?? ref.current?.getBoundingClientRect().height ?? 360;
      const step = e.shiftKey ? SHEET_KEY_STEP * 3 : SHEET_KEY_STEP;
      setSheetH(clampSheetHeight(cur + (e.key === "ArrowUp" ? step : -step), window.innerHeight, window.visualViewport));
    } else if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      setSheetH(null);
    }
  };
  useLayoutEffect(() => {
    const el = ref.current;
    if (!open || !el) return;
    const update = () => {
      const narrow = document.documentElement.dataset.narrow === "true" || !!el.closest(".window.narrow");
      if (!narrow && sheet) setSheet(false);
      if (narrow && !sheet) {
        const box = el.getBoundingClientRect();
        // an anchored popover is placed inside the window by popoverPosition; an in-place one is not, so its own box decides
        if (popoverTooTall(box.height, innerHeight, window.visualViewport) || (!anchor && popoverRunsOff(box.bottom, innerHeight, window.visualViewport))) setSheet(true);
      }
    };
    update();
    const grows = new ResizeObserver(update);
    if (!sheet) grows.observe(el);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    return () => {
      grows.disconnect();
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, [open, sheet, anchor]);
  useLayoutEffect(() => {
    if (!open || !anchor || sheet) return;
    const update = () => {
      const el = ref.current;
      const trigger = anchor.current;
      if (!el || !trigger) return;
      const a = trigger.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      setPosition({
        position: "fixed", right: "auto", bottom: "auto",
        ...popoverPosition(a, box.width, el.scrollHeight + 2, { width: window.innerWidth, height: window.innerHeight }, side),
      });
    };
    update();
    const observer = new ResizeObserver(update);
    if (ref.current) observer.observe(ref.current);
    if (anchor.current) observer.observe(anchor.current);
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [open, anchor, side, sheet]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el && sheet) el.style.translate = "";
    if (!open || !el || !fit || sheet || anchor) return;
    const place = () => {
      el.style.translate = "";
      const r = el.getBoundingClientRect();
      const edge = 8;
      const room = document.documentElement.clientWidth - edge;
      const shift = r.right > room ? room - r.right : 0;
      const fix = r.left + shift < edge ? edge - r.left : shift;
      if (fix) el.style.translate = `${Math.round(fix)}px 0`;
    };
    place();
    addEventListener("resize", place);
    return () => removeEventListener("resize", place);
  }, [open, align, width, fit, sheet, anchor]);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!open || !sheet || !box) return;
    // Keep an existing child focus. Otherwise enter on the grip, not a search
    // field that would raise the soft keyboard and cover the choices.
    if (isTopDialog(box) && !box.contains(document.activeElement)) {
      box.querySelector<HTMLElement>(".ui-pop-grip")?.focus({ preventScroll: true });
    }
    const wrap = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.defaultPrevented || composing(event) || !isTopDialog(box)) return;
      // Choices may have changed since opening. Leave interior traversal native.
      const stops = [...box.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], [tabindex], [contenteditable=true], summary")]
        .filter(el => el.tabIndex >= 0 && !el.matches(":disabled") && !el.closest("[inert]") && el.getClientRects().length && getComputedStyle(el).visibility === "visible");
      const first = stops[0];
      const last = stops[stops.length - 1];
      if (!first || !last) return;
      if (!box.contains(document.activeElement) || document.activeElement === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }
    };
    document.addEventListener("keydown", wrap);
    return () => document.removeEventListener("keydown", wrap);
  }, [open, sheet]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const el = ref.current;
      const trigger = anchor?.current ?? el?.parentElement;
      if (el && trigger && !el.contains(e.target as Node) && !trigger.contains(e.target as Node)) onClose("outside");
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (sheet && (!isTopDialog(ref.current) || composing(e))) return;
        e.preventDefault();
        e.stopPropagation();
        const focused = document.activeElement;
        const el = ref.current;
        const trigger = anchor?.current ?? el?.parentElement?.querySelector("button[aria-expanded=true]");
        onClose("escape");
        if (el?.contains(focused) && document.activeElement === focused && trigger instanceof HTMLElement && !el.contains(trigger)) {
          trigger.focus({ preventScroll: true });
        }
      }
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, onClose, anchor, sheet]);
  useEffect(() => {
    if (!leaving) return;
    // Hiding an ancestor or disabling animations can cancel the exit without animationend.
    const expiry = setTimeout(() => setLeaving(false), 500);
    return () => clearTimeout(expiry);
  }, [leaving]);
  if (!open && !leaving) return null;
  const content = (
    <>
      {sheet && <div className="ui-pop-scrim" inert={!open} data-closing={open ? undefined : ""} onPointerDown={() => onClose("outside")} />}
      <div
        ref={ref}
        id={id}
        role="dialog"
        aria-modal={sheet ? true : undefined}
        aria-label={label}
        aria-hidden={open ? undefined : true}
        inert={!open}
        data-closing={open ? undefined : ""}
        data-sheet={sheet ? "" : undefined}
        data-resizing={sheet && resizing ? "" : undefined}
        data-sized={sheet && effectiveSheetH !== null ? "" : undefined}
        onAnimationEnd={(e) => e.target === e.currentTarget && !open && setLeaving(false)}
        onPointerDown={sheet ? beginHeaderResize : undefined}
        onPointerMove={sheet ? moveResize : undefined}
        onPointerUp={sheet ? (e) => endResize(e, false) : undefined}
        onPointerCancel={sheet ? (e) => endResize(e, true) : undefined}
        onLostPointerCapture={sheet ? lostResize : undefined}
        className={`ui-pop ui-pop-${side} ui-pop-${align}${className ? ` ${className}` : ""}`}
        style={
          sheet
            ? effectiveSheetH !== null
              ? { height: `${Math.round(effectiveSheetH)}px`, maxHeight: "none" }
              : undefined
            : { width, ...(anchor ? position : {}) }
        }
      >
        {sheet && (
          <div
            className="ui-pop-grip"
            role="separator"
            aria-orientation="horizontal"
            aria-label={label ?? t("ui.resize")}
            aria-valuenow={Math.round(effectiveSheetH ?? 0)}
            tabIndex={0}
            data-testid="sheet-resizer"
            onPointerDown={beginGripResize}
            onPointerMove={moveResize}
            onPointerUp={(e) => endResize(e, false)}
            onPointerCancel={(e) => endResize(e, true)}
            onLostPointerCapture={lostResize}
            onDoubleClick={() => setSheetH(null)}
            onKeyDown={onGripKeyDown}
          />
        )}
        {open ? children : last.current}
      </div>
    </>
  );
  return anchor ? createPortal(content, document.body) : content;
}

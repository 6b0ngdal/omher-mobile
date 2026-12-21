// The Add-bot popover fits the window: its height is capped at what is left below its own top edge, less a margin,
// so its rows scroll inside it and the rows pinned under them stay on screen however many profiles there are.
import { useLayoutEffect, type RefObject } from "react";

/** Space under the popover's bottom edge, px. */
export const FIT_MARGIN = 16;
/** Never smaller than this, px, even in a very short window. */
const FIT_MIN = 160;

/** Cap `pop` for a window `winH` tall; a bottom sheet loses any cap set while it was a popover. */
export function fitPop(pop: Pick<HTMLElement, "matches" | "getBoundingClientRect" | "style">, winH: number): void {
  if (pop.matches("[data-sheet]")) {
    pop.style.maxHeight = "";
    return;
  }
  const top = pop.getBoundingClientRect().top;
  pop.style.maxHeight = `${Math.max(FIT_MIN, Math.floor(winH - top - FIT_MARGIN))}px`;
}

export function useFitWindow(inner: RefObject<HTMLElement | null>, deps: unknown[] = []): void {
  useLayoutEffect(() => {
    const pop = inner.current?.closest<HTMLElement>(".ui-pop");
    if (!pop) return;
    const fit = () => fitPop(pop, window.innerHeight);
    fit();
    window.addEventListener("resize", fit);
    const turns = new MutationObserver(fit);
    turns.observe(pop, { attributes: true, attributeFilter: ["data-sheet"] });
    return () => {
      window.removeEventListener("resize", fit);
      turns.disconnect();
    };
  }, deps);
}

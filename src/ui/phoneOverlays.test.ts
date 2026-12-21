import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import * as useInWindowMod from "./useInWindow";
import * as popoverMod from "./Popover";

describe("mobile overlay positioning and bottom-sheet accessibility", () => {
  it("clampInWindow keeps desktop math unchanged and clamps narrow mobile menus inside visualViewport", () => {
    const clampInWindow = (useInWindowMod as Record<string, unknown>).clampInWindow as
      | ((
          at: { x: number; y: number },
          size: { width: number; height: number },
          vp: { width: number; height: number; vv?: { height: number; offsetTop: number; scale?: number } | null },
          narrow: boolean,
        ) => { dx: number; dy: number })
      | undefined;
    expect(typeof clampInWindow).toBe("function");

    // Desktop (>=700px, narrow=false): ignores visualViewport keyboard shrinkage and keeps exact legacy formula
    expect(
      clampInWindow!(
        { x: 100, y: 500 },
        { width: 200, height: 150 },
        { width: 1200, height: 800, vv: { height: 420, offsetTop: 0, scale: 1 } },
        false,
      ),
    ).toEqual({ dx: 0, dy: 0 });

    // Mobile (narrow=true): lifts a menu that would sit behind the soft keyboard (vv.height = 420)
    expect(
      clampInWindow!(
        { x: 100, y: 360 },
        { width: 200, height: 150 },
        { width: 390, height: 844, vv: { height: 420, offsetTop: 0, scale: 1 } },
        true,
      ),
    ).toEqual({ dx: 0, dy: 420 - 6 - 150 - 360 });

    // Mobile (narrow=true): clamps negative/left-top overflow back inside [edge, vv.offsetTop + edge]
    expect(
      clampInWindow!(
        { x: -12, y: 10 },
        { width: 180, height: 120 },
        { width: 360, height: 800, vv: { height: 500, offsetTop: 60, scale: 1 } },
        true,
      ),
    ).toEqual({ dx: 18, dy: 56 });
  });

  it("Popover promotes tall menus against visualViewport height when soft keyboard is open and sets aria-modal on sheets", () => {
    const popoverTooTall = (popoverMod as Record<string, unknown>).popoverTooTall as
      | ((height: number, innerHeight: number, vv?: { height: number; scale?: number } | null) => boolean)
      | undefined;
    expect(typeof popoverTooTall).toBe("function");
    expect(popoverTooTall!(300, 844, null)).toBe(false);
    expect(popoverTooTall!(450, 844, null)).toBe(true);
    // Soft keyboard shrinks visualViewport to 440px: a 260px popover exceeds half the visible height
    expect(popoverTooTall!(260, 844, { height: 440, scale: 1 })).toBe(true);
    // Pinch zoom ignores visualViewport shrinkage
    expect(popoverTooTall!(260, 844, { height: 440, scale: 2 })).toBe(false);

    const src = readFileSync(new URL("./Popover.tsx", import.meta.url), "utf8");
    expect(src).toMatch(/aria-modal=\{sheet \? true : undefined\}/);
    // Title-drag guard (783fa6a09f): lostpointercapture must be filtered to the captured element
    expect(src).toMatch(/if \(e\.target !== dragRef\.current\?\.target\) return;/);
    expect(src).toMatch(/label \?\? t\("ui\.resize"\)/);
  });

  it("Popover promotes a short in-place menu that would run past the visible screen's foot", () => {
    const popoverRunsOff = (popoverMod as Record<string, unknown>).popoverRunsOff as
      | ((bottom: number, innerHeight: number, vv?: { height: number; scale?: number } | null) => boolean)
      | undefined;
    expect(typeof popoverRunsOff).toBe("function");
    // New terminal opened low in the drawer on a 390x844 phone: its foot at 881 is off the screen
    expect(popoverRunsOff!(881, 844, null)).toBe(true);
    expect(popoverRunsOff!(844, 844, null)).toBe(false);
    expect(popoverRunsOff!(600, 844, null)).toBe(false);
    // the soft keyboard covers the screen's foot: a menu reaching under it is off the visible screen
    expect(popoverRunsOff!(600, 844, { height: 440, scale: 1 })).toBe(true);
    // pinch zoom ignores visualViewport shrinkage, as for tall menus
    expect(popoverRunsOff!(600, 844, { height: 440, scale: 2 })).toBe(false);
    // only a popover without an anchor is judged by its own box: an anchored one is placed by popoverPosition
    const src = readFileSync(new URL("./Popover.tsx", import.meta.url), "utf8");
    expect(src).toMatch(/!anchor && popoverRunsOff\(/);
  });

  it("clampSheetHeight and shouldDismissSheetDrag bound phone bottom-sheet touch resizing against visualViewport", () => {
    const clampSheetHeight = (popoverMod as Record<string, unknown>).clampSheetHeight as
      | ((rawH: number, winHeight: number, vv?: { height: number; scale?: number } | null) => number)
      | undefined;
    const shouldDismissSheetDrag = (popoverMod as Record<string, unknown>).shouldDismissSheetDrag as
      | ((rawH: number, startH: number, winHeight: number, vv?: { height: number; scale?: number } | null) => boolean)
      | undefined;

    expect(typeof clampSheetHeight).toBe("function");
    expect(typeof shouldDismissSheetDrag).toBe("function");

    // 844px phone viewport: minH = 220, maxH = Math.round(844 * 0.94) = 793
    expect(clampSheetHeight!(120, 844, null)).toBe(220);
    expect(clampSheetHeight!(920, 844, null)).toBe(Math.round(844 * 0.94));
    expect(clampSheetHeight!(520, 844, null)).toBe(520);

    // Soft keyboard shrinks visualViewport to 420px: minH = Math.max(160, Math.round(420 * 0.35)) = 160, maxH = Math.round(420 * 0.94) = 395
    expect(clampSheetHeight!(100, 844, { height: 420, scale: 1 })).toBe(160);
    expect(clampSheetHeight!(600, 844, { height: 420, scale: 1 })).toBe(Math.round(420 * 0.94));

    // Deep downward drag dismisses; modest shrink stays open at clamped minH
    expect(shouldDismissSheetDrag!(90, 420, 844, null)).toBe(true);
    expect(shouldDismissSheetDrag!(200, 420, 844, null)).toBe(false);
    expect(shouldDismissSheetDrag!(110, 160, 844, null)).toBe(false);
  });

  it("shields phone bottom-sheet fixed positioning and touch-action pan-x in ui.css and sessions.css", () => {
    const uiCss = readFileSync(new URL("./ui.css", import.meta.url), "utf8");
    expect(uiCss).toMatch(/\.window \.ui-pop\.ui-pop\[data-sheet\]/);
    expect(uiCss).toMatch(/touch-action:\s*pan-x;/);
    expect(uiCss).toMatch(/@media\s*\(hover:\s*hover\)\s*\{\s*\.ui-ib:hover\b/);
    const sessionsCss = readFileSync(new URL("../sessions/sessions.css", import.meta.url), "utf8");
    expect(sessionsCss).toMatch(/\.side-sh-row \.ss-pop\.ui-pop-bottom:not\(\[data-sheet\]\)/);
    expect(sessionsCss).toMatch(/\.side-sh-row \.ss-pop\.ui-pop-top:not\(\[data-sheet\]\)::before/);
    expect(sessionsCss).toMatch(/\.ss-pop:not\(\[data-sheet\]\)/);
  });
});

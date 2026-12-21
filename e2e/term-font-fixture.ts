import { test, expect, type Page } from "@playwright/test";

// Linux Chromium can round a 7.8px advance to 8 even on an offscreen canvas.
// Use a separate browser for the fractional and odd-cell contracts. The same
// scenes also run under the unmodified browser, including its native hinting.
export const fractionalFontTest = test.extend({
  launchOptions: async ({ browserName, launchOptions }, use) => {
    if (browserName !== "chromium" || process.platform !== "linux") return use(launchOptions);
    await use({ ...launchOptions, args: [...(launchOptions.args ?? []), "--font-render-hinting=slight"] });
  },
});

export async function verifyCellMetrics(page: Page, renderer: "gpu" | "standard") {
  const result = await page.evaluate(() => {
    type Term = {
      element?: HTMLElement;
      cols: number;
      _core: { _renderService: { dimensions: { css: { cell: { width: number } } } } };
    };
    const host = document.querySelector('[data-testid="terminal"] .xterm');
    const term = [...(window as unknown as { __omherTerms: Set<Term> }).__omherTerms].find(t => t.element === host)!;
    const ctx = document.createElement("canvas").getContext("2d")!;
    ctx.font = '13px "JetBrains Mono"';
    const faces = Array.from(document.fonts).filter(f => f.family.replace(/"/g, "") === "JetBrains Mono" && f.status === "loaded");
    const width = ctx.measureText("W").width;
    return {
      width, dpr: devicePixelRatio, cols: term.cols,
      faces: faces.map(f => f.weight + " " + f.style).sort(),
      cell: term._core._renderService.dimensions.css.cell.width,
    };
  });
  expect(result.faces).toEqual(["400 italic", "400 normal", "700 italic", "700 normal"]);
  const { width, dpr, cols, cell } = result;
  const expected = renderer === "gpu" ? Math.floor(width * dpr) / dpr : Math.round(width * cols) / cols;
  expect(cell, JSON.stringify(result)).toBeCloseTo(expected, 6);
}

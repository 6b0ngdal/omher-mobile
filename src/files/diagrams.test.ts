import { describe, expect, it, vi } from "vitest";

const mermaidCalls = vi.hoisted(() => ({ init: [] as unknown[], overlap: false }));
vi.mock("mermaid", () => ({
  default: {
    initialize: (config: unknown) => void mermaidCalls.init.push(config),
    render: async (id: string, source: string) => {
      const current = mermaidCalls.init.at(-1);
      await Promise.resolve();
      if (current !== mermaidCalls.init.at(-1)) mermaidCalls.overlap = true;
      if (source.includes("not a diagram")) throw new Error("Parse error on line 1");
      return { svg: `<svg id="${id}"></svg>` };
    },
  },
}));

import { renderMath, renderMermaid, type DiagramColors } from "./diagrams";

const DARK: DiagramColors = { dark: true, bg: "#0b090d", fill: "#1b181e", ink: "#f3eff4", line: "#9a929d", font: "system-ui" };

describe("markdown renders mermaid and katex blocks safely", () => {
  it("draws Mermaid at its strict security level in the page's colours, and a diagram that does not parse rejects so its source stays", async () => {
    expect(await renderMermaid("graph LR\n  A --> B", DARK)).toMatch(/^<svg id="wf-mermaid-\d+"><\/svg>$/);
    expect(mermaidCalls.init.at(-1)).toMatchObject({
      startOnLoad: false,
      securityLevel: "strict",
      suppressErrorRendering: true,
      theme: "base",
      themeVariables: { darkMode: true, background: "#0b090d", primaryColor: "#1b181e", primaryTextColor: "#f3eff4", lineColor: "#9a929d" },
    });
    await expect(renderMermaid("not a diagram", { ...DARK, dark: false })).rejects.toThrow("Parse error");
    expect(mermaidCalls.init.at(-1)).toMatchObject({ themeVariables: { darkMode: false } });
  });

  it("draws KaTeX math with trust off: a link or picture command in the source never becomes one", async () => {
    expect(await renderMath("\\frac{a}{b}")).toContain('class="katex');
    expect(await renderMath("\\href{javascript:alert(1)}{x}")).not.toMatch(/<a\b|href=/);
    expect(await renderMath("\\includegraphics{https://example.com/x.png}")).not.toMatch(/<img\b/);
  });
});

it("keeps Mermaid's global palette stable during overlapping requests and recovers after failure", async () => {
  mermaidCalls.overlap = false;
  const results = await Promise.allSettled([
    renderMermaid("graph LR\n A --> B", DARK),
    renderMermaid("not a diagram", { ...DARK, dark: false }),
    renderMermaid("graph TD\n C --> D", DARK),
  ]);
  expect(results.map(r => r.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  expect(mermaidCalls.overlap).toBe(false);
});

it("only plain phone flowcharts default to the compact layout, leaving explicit layouts intact", async () => {
  for (const [source, compact, layout] of [
    ["graph LR\n A --> B", true, "dagre"],
    ["graph LR\n A --> B", false, undefined],
    ["flowchart-elk TD\n A --> B", true, undefined],
    ["---\nconfig:\n  layout: elk\n---\nflowchart TD\n A --> B", true, undefined],
    ["sequenceDiagram\n A->>B: Ping", true, undefined],
  ] as const) {
    await renderMermaid(source, DARK, { compact });
    expect((mermaidCalls.init.at(-1) as { layout?: string }).layout).toBe(layout);
  }
});

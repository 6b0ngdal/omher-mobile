// Mermaid diagrams and KaTeX math in a Markdown file. Each library loads on first use (both are large) and draws
// safely: Mermaid at its strict security level, where the SVG it returns has been through its sanitizer (no script,
// no click handler, no raw HTML label), and KaTeX with trust off (no link, picture or HTML command from the source).
// A block that does not draw keeps its source on screen (FileViewer.tsx).

type Mermaid = (typeof import("mermaid"))["default"];

let mermaidLoad: Promise<Mermaid> | null = null;
let seq = 0;
let rendering: Promise<void> = Promise.resolve();

/** The page's own colours, read from its tokens where the diagram draws, so a diagram wears the app's theme. */
export interface DiagramColors {
  dark: boolean;
  bg: string;
  fill: string;
  ink: string;
  line: string;
  font: string;
}

export async function renderMermaid(source: string, colors: DiagramColors, options: { compact?: boolean; signal?: AbortSignal } = {}): Promise<string> {
  mermaidLoad ??= import("mermaid").then((m) => m.default).catch((error) => {
    mermaidLoad = null;
    throw error;
  });
  const mermaid = await mermaidLoad;
  // initialize() changes the whole module. Keep that configuration until this SVG has finished, including
  // when another block or a theme change arrives first. Ignore queued requests from a closed document.
  const next = rendering.then(async () => {
    options.signal?.throwIfAborted();
    return draw(mermaid, source, colors, options.compact);
  });
  rendering = next.then(() => undefined, () => undefined);
  return next;
}

async function draw(mermaid: Mermaid, source: string, colors: DiagramColors, compact = false): Promise<string> {
  // Plain phone flowcharts do not need to fetch ELK. Preserve explicit layouts and the other diagram types.
  const plain = /^\s*(?:graph|flowchart)\s+(?:LR|RL|TB|TD|BT)\b/i.test(source) && !source.includes("%%{");
  mermaid.initialize({
    ...(compact && plain ? { layout: "dagre" } : {}),
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: "base",
    themeVariables: {
      darkMode: colors.dark,
      background: colors.bg,
      primaryColor: colors.fill,
      primaryTextColor: colors.ink,
      primaryBorderColor: colors.line,
      lineColor: colors.line,
      textColor: colors.ink,
      fontFamily: colors.font,
    },
  });
  seq += 1;
  const { svg } = await mermaid.render(`wf-mermaid-${seq}`, source);
  return svg;
}

export async function renderMath(source: string): Promise<string> {
  const [{ default: katex }] = await Promise.all([import("katex"), import("katex/dist/katex.min.css")]);
  return katex.renderToString(source, { displayMode: true, throwOnError: false, trust: false, output: "htmlAndMathml" });
}

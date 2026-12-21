// The ONE place that reads src/assets/agents/. These are local wayfinding symbols, not vendor logos.
// Keep file names stable: the harness registry and agent picker both use them.
const RAW = import.meta.glob<string>("../assets/agents/*.svg", { query: "?raw", import: "default", eager: true });
const URL_SVG = import.meta.glob<string>("../assets/agents/*.svg", { import: "default", eager: true });
const URL_PNG = import.meta.glob<string>("../assets/agents/*.png", { import: "default", eager: true });

const SAFE = /^[\w.-]+$/;

/** The SVG text of `file` (a name in src/assets/agents, no folder), or undefined. */
export function assetRaw(file: string): string | undefined {
  return SAFE.test(file) ? RAW[`../assets/agents/${file}`] : undefined;
}

/** A URL for `file` (PNG, or an SVG drawn as an image), or undefined. */
export function assetUrl(file: string): string | undefined {
  if (!SAFE.test(file)) return undefined;
  return URL_PNG[`../assets/agents/${file}`] ?? URL_SVG[`../assets/agents/${file}`];
}

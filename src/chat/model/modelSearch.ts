// Search and vendor categories for the model picker. A model's vendor is the company behind it, taken
// from the same rules as its mark (ModelIcon.markFor); models without a known company fall under "Other".
import type { ModelProvider } from "../../lib/protocol";
import { markFor } from "../../ui/ModelIcon";
import { modelName } from "../../runs/format";

export interface Vendor {
  id: string;
  label: string;
  /** Extra words a search for this vendor should find (company names, slugs). */
  aliases: string;
}

/** Chip order. `id` is the mark id from ModelIcon, except "other". */
export const VENDORS: Vendor[] = [
  { id: "claude", label: "Claude", aliases: "anthropic" },
  { id: "openai", label: "OpenAI", aliases: "gpt chatgpt" },
  { id: "gemini", label: "Gemini", aliases: "google" },
  { id: "deepseek", label: "DeepSeek", aliases: "" },
  { id: "grok", label: "Grok", aliases: "xai x-ai" },
  { id: "kimi", label: "Kimi", aliases: "moonshot" },
  { id: "zhipu", label: "GLM", aliases: "zhipu z-ai" },
  { id: "qwen", label: "Qwen", aliases: "alibaba" },
  { id: "mistral", label: "Mistral", aliases: "" },
  { id: "meta", label: "Llama", aliases: "meta" },
  { id: "other", label: "Other", aliases: "" },
];
const KNOWN = new Set(VENDORS.map((v) => v.id));

/** The vendor chip a model belongs to. Provider-only marks (OpenRouter, Ollama) count as "other". */
export function vendorOf(model: string, provider?: string): string {
  const mark = markFor(model, provider);
  return mark && KNOWN.has(mark) ? mark : "other";
}

export interface ModelEntry {
  model: string;
  label?: string;
  provider: ModelProvider;
  released?: string;
  catalog?: string;
}

export interface ModelRow {
  model: string;
  label: string;
  name: string;
  provider: ModelProvider;
  vendor: string;
  released?: string;
  catalog?: string;
  alias?: string;
}

const tail = (model: string) => model.slice(model.lastIndexOf("/") + 1).trim();
const COMPANY = /^(?:Claude|OpenAI)\s+/i;

function nameOf(e: ModelEntry): string {
  if (e.label && e.label !== e.model) return e.label;
  const n = modelName(e.model);
  const fromCatalog = e.catalog?.replace(COMPANY, "").trim();
  return n === tail(e.model) && fromCatalog ? fromCatalog : n;
}

/** Rows for models from any source, in the order given. */
export function entryRows(entries: ModelEntry[]): ModelRow[] {
  const names = entries.map(nameOf);
  const key = (i: number) => `${entries[i].provider.slug}\0${names[i]}`;
  const count = new Map<string, number>();
  entries.forEach((_, i) => count.set(key(i), (count.get(key(i)) ?? 0) + 1));
  return entries.map((e, i) => ({
    model: e.model,
    label: count.get(key(i)) === 1 ? names[i] : e.model,
    name: names[i],
    provider: e.provider,
    vendor: vendorOf(e.model, `${e.provider.slug} ${e.provider.name}`),
    released: e.released,
    catalog: e.catalog,
    alias: e.label && e.label !== e.model ? e.label : undefined,
  }));
}

/** Every model, flat, in provider order, with its vendor and its label. */
export function modelRows(providers: ModelProvider[]): ModelRow[] {
  return entryRows(
    providers.flatMap((p) =>
      p.models.map((model) => ({ model, provider: p, released: p.info?.[model]?.released, catalog: p.info?.[model]?.name })),
    ),
  );
}

/** Is `row` the model the chat runs? */
export function isCurrent(row: ModelRow, model: string, provider: string): boolean {
  if (row.provider.slug !== provider || !model) return false;
  if (row.model === model) return true;
  if (row.provider.models.includes(model)) return false;
  return row.label === modelName(model);
}

/** Vendors that have at least one model, in chip order. */
export function vendorsPresent(rows: ModelRow[]): Vendor[] {
  const have = new Set(rows.map((r) => r.vendor));
  return VENDORS.filter((v) => have.has(v.id));
}

const compact = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");

export function matchesModel(query: string, row: ModelRow): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const vendor = VENDORS.find((v) => v.id === row.vendor);
  const fields = [
    row.model,
    row.label,
    row.name,
    row.catalog ?? "",
    row.alias ?? "",
    row.provider.slug,
    row.provider.name,
    vendor?.label ?? "",
    vendor?.aliases ?? "",
  ];
  const plain = fields.join(" ").toLowerCase();
  const tight = fields.map(compact);
  return words.every((w) => {
    if (plain.includes(w)) return true;
    const cw = compact(w);
    return cw.length > 0 && tight.some((f) => f.includes(cw));
  });
}

/** Rows that pass both the vendor chip (`"all"` = any) and the search. */
export function filterRows(rows: ModelRow[], query: string, vendor: string): ModelRow[] {
  return rows.filter((r) => (vendor === "all" || r.vendor === vendor) && matchesModel(query, r));
}

/** A model's family: its name without the version number. */
export function familyKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/(?<![a-z0-9.])[vk]?\d+(?:\.\d+)*(?![a-z0-9])/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const versionOf = (name: string): number[] => (/\d+(?:\.\d+)*/.exec(name)?.[0] ?? "").split(".").filter(Boolean).map(Number);
function byVersion(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}
function newer(a: ModelRow, b: ModelRow): number {
  return (a.released ?? "").localeCompare(b.released ?? "") || byVersion(versionOf(a.name), versionOf(b.name));
}

export interface ListRow extends ModelRow {
  older: boolean;
  pinned: boolean;
}

/**
 * Release-ordered model list: newest release first, one newest model per provider+family unless searching or currently
 * in use, and the current model pinned at the top once.
 */
export function modelList(rows: ModelRow[], query: string, vendor: string, isOn: (r: ModelRow) => boolean): ListRow[] {
  const best = new Map<string, ModelRow>();
  const famOf = (r: ModelRow) => `${r.provider.slug}\0${familyKey(r.name)}`;
  for (const r of rows) {
    const top = best.get(famOf(r));
    if (r.released && (!top || newer(r, top) > 0)) best.set(famOf(r), r);
  }
  const older = (r: ModelRow) => !!r.released && newer(best.get(famOf(r))!, r) > 0;
  const searching = query.trim() !== "";
  const out: ListRow[] = [];
  for (const r of filterRows(rows, query, vendor)) {
    const old = older(r);
    const pinned = isOn(r);
    if (old && !searching && !pinned) continue;
    out.push({ ...r, older: old, pinned });
  }
  const order = (a: ListRow, b: ListRow) => (b.released ?? "").localeCompare(a.released ?? "") || a.label.localeCompare(b.label);
  return out.sort((a, b) => Number(b.pinned) - Number(a.pinned) || order(a, b));
}

const PROVIDER_SHORT: Record<string, string> = { "openai-codex": "Codex" };
export function providerLabel(p: { slug: string; name: string }): string {
  return PROVIDER_SHORT[p.slug] ?? p.name.replace(/\s+Subscription$/i, "");
}

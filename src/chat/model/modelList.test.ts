// The list a person sees in the phone model menu: one line, newest release first, one row per family, older versions
// behind a search, the model in use first and once.
import { describe, expect, it } from "vitest";
import { entryRows, providerLabel, familyKey, filterRows, modelList, modelRows, type ModelEntry, type ModelRow } from "./modelSearch";

const P = (slug: string, name: string, models: Record<string, string | undefined>) => ({
  slug,
  name,
  models: Object.keys(models),
  info: Object.fromEntries(Object.entries(models).map(([m, released]) => [m, { released }])),
});
const CATALOG = [
  P("anthropic", "Anthropic", {
    "claude-fable-5-1": "2026-09-01",
    "claude-fable-5-2": "2026-11-09",
    "claude-opus-5-5": "2026-10-01",
  }),
  P("openai", "OpenAI", {
    "gpt-6.1-sol": "2026-09-29",
    "gpt-6.2-sol": "2026-11-17",
    "gpt-6.2-sol-healthcare": "2026-11-24",
    "gpt-6.1-terra": "2026-09-29",
  }),
  P("google", "Google", { "gemini-4-neon": "2026-10-20", "gemini-4-hydrogen": "2026-10-21", "gemini-3-neon": "2026-05-01" }),
  P("local", "Local", { "zeta-1": undefined, "alpha-1": undefined }),
];
const all = modelRows(CATALOG);
const never = () => false;
const labels = (query = "", isOn: (r: ModelRow) => boolean = never, vendor = "all") => modelList(all, query, vendor, isOn).map((r) => r.label);

describe("model list", () => {
  it("keys a family by the name without its version number", () => {
    expect(familyKey("Fable 5.2")).toBe("fable");
    expect(familyKey("GPT-6.2 Sol")).toBe("gpt sol");
    expect(familyKey("GPT-6.2 Sol Healthcare")).toBe("gpt sol healthcare");
    expect(familyKey("Gemini 4 Neon")).toBe("gemini neon");
    expect(familyKey("Kimi K3")).toBe("kimi");
  });

  it("shows only the newest model of a family; models a shared family field would merge stay apart", () => {
    const got = labels();
    expect(got).not.toContain("Fable 5.1");
    expect(got).toContain("Fable 5.2");
    expect(got).not.toContain("GPT-6.1 Sol");
    expect(got).toContain("GPT-6.2 Sol");
    expect(got).toContain("GPT-6.2 Sol Healthcare");
    expect(got).toContain("GPT-6.1 Terra");
    expect(got).toContain("Gemini 4 Neon");
    expect(got).toContain("Gemini 4 Hydrogen");
    expect(got).not.toContain("Gemini 3 Neon");
  });

  it("All is one line by release date, newest first, whatever the provider; rows with no date go last by name", () => {
    expect(labels()).toEqual([
      "GPT-6.2 Sol Healthcare",
      "GPT-6.2 Sol",
      "Fable 5.2",
      "Gemini 4 Hydrogen",
      "Gemini 4 Neon",
      "Opus 5.5",
      "GPT-6.1 Terra",
      "alpha-1",
      "zeta-1",
    ]);
  });

  it("a vendor chip keeps only that vendor's rows, in the same order", () => {
    expect(labels("", never, "claude")).toEqual(["Fable 5.2", "Opus 5.5"]);
    expect(labels("", never, "openai")).toEqual(["GPT-6.2 Sol Healthcare", "GPT-6.2 Sol", "GPT-6.1 Terra"]);
    expect(labels("", never, "gemini")).toEqual(["Gemini 4 Hydrogen", "Gemini 4 Neon"]);
  });

  it("holds the model in use first, once, even an older one", () => {
    const rows = modelList(all, "", "all", (r) => r.model === "claude-opus-5-5");
    expect(rows.map((r) => r.label).slice(0, 3)).toEqual(["Opus 5.5", "GPT-6.2 Sol Healthcare", "GPT-6.2 Sol"]);
    expect(rows.filter((r) => r.model === "claude-opus-5-5")).toHaveLength(1);
    expect(rows[0].pinned).toBe(true);
    expect(rows.slice(1).some((r) => r.pinned)).toBe(false);
    const old = modelList(all, "", "all", (r) => r.model === "claude-fable-5-1");
    expect(old[0]).toMatchObject({ label: "Fable 5.1", pinned: true, older: true });
    expect(old.filter((r) => r.model === "claude-fable-5-1")).toHaveLength(1);
    expect(modelList(all, "gpt", "all", (r) => r.model === "claude-opus-5-5").some((r) => r.pinned)).toBe(false);
    expect(modelList(all, "", "openai", (r) => r.model === "claude-opus-5-5").some((r) => r.pinned)).toBe(false);
  });

  it("judges the same model of two providers apart, each its own row", () => {
    const two = modelRows([
      P("anthropic", "Anthropic", { "claude-fable-5-1": "2026-09-01" }),
      P("nous", "Nous", { "claude-fable-5-2": "2026-11-09", "claude-fable-5-1": "2026-09-01" }),
    ]);
    expect(modelList(two, "", "all", never).map((r) => `${r.provider.slug}:${r.label}`)).toEqual(["nous:Fable 5.2", "anthropic:Fable 5.1"]);
  });

  it("a search looks through the older versions too, and marks them", () => {
    const rows = modelList(all, "fable", "all", never);
    expect(rows.map((r) => [r.label, r.older])).toEqual([
      ["Fable 5.2", false],
      ["Fable 5.1", true],
    ]);
    expect(modelList(all, "gpt 6.1", "all", never).map((r) => r.label)).toEqual(["GPT-6.1 Sol", "GPT-6.1 Terra"]);
  });

  it("a name the naming rules do not know reads as its catalog name without the company, and is searched by it", () => {
    const rows = modelRows([
      { slug: "nous", name: "Nous", models: ["acme-prime-9"], info: { "acme-prime-9": { released: "2026-11-01", name: "Claude Acme Prime 9" } } },
      { slug: "x", name: "X", models: ["zz-1"], info: { "zz-1": { released: "2026-11-02", name: "OpenAI Zed One" } } },
    ]);
    expect(rows.map((r) => r.label)).toEqual(["Acme Prime 9", "Zed One"]);
    expect(filterRows(rows, "zed one", "all").map((r) => r.model)).toEqual(["zz-1"]);
  });

  it("builds rows for an agent's own list, which has no provider catalog", () => {
    const claude = { slug: "", name: "Claude Code", models: [] };
    const entries: ModelEntry[] = [
      { model: "sonnet", label: "Sonnet 5.5", provider: claude },
      { model: "opus", label: "Opus 5.5", provider: claude, released: "2026-10-01" },
    ];
    expect(modelList(entryRows(entries), "", "all", never).map((r) => r.label)).toEqual(["Opus 5.5", "Sonnet 5.5"]);
  });
});

describe("provider label", () => {
  it("says a provider in one or two words, as the desktop's other rows do", () => {
    expect(providerLabel({ slug: "openai-codex", name: "ChatGPT or Codex Subscription" })).toBe("Codex");
    expect(providerLabel({ slug: "nous", name: "Nous Portal Subscription" })).toBe("Nous Portal");
    expect(providerLabel({ slug: "openrouter", name: "OpenRouter" })).toBe("OpenRouter");
    expect(providerLabel({ slug: "anthropic", name: "Claude (proxy)" })).toBe("Claude (proxy)");
  });
});

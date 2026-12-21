import { describe, expect, it, vi } from "vitest";

// A fresh copy of the module, as a page gets it: the shared test setup has already loaded every language into the
// copy other tests use.
async function fresh() {
  vi.resetModules();
  return import("./index");
}

describe("languages load on demand", () => {
  it("starts with English only, so the first download carries one language", async () => {
    const i18n = await fresh();
    expect(Object.keys(i18n.DICT)).toEqual(["en"]);
  });

  it("shows English for a language not loaded yet, and that language once it is", async () => {
    const i18n = await fresh();
    const english = i18n.t("set.general", undefined, "en");
    expect(i18n.t("set.general", undefined, "ko")).toBe(english);
    await i18n.loadLang("ko");
    expect(i18n.t("set.general", undefined, "ko")).toBe("일반");
    // only what was asked for
    expect(Object.keys(i18n.DICT).sort()).toEqual(["en", "ko"]);
  });

  it("loads a language once however often it is asked for", async () => {
    const i18n = await fresh();
    await Promise.all([i18n.loadLang("ja"), i18n.loadLang("ja")]);
    const first = i18n.DICT.ja;
    await i18n.loadLang("ja");
    expect(i18n.DICT.ja).toBe(first);
    await i18n.loadLang("en");
    expect(Object.keys(i18n.DICT).sort()).toEqual(["en", "ja"]);
  });
});

import { describe, expect, it } from "vitest";
import { APPEARANCE_ROWS, resolveSettingsPage, settingsAppPages } from "./Settings.slot";

describe("phone-only Appearance settings tab", () => {
  it("keeps desktop app pages unchanged and adds Appearance beside General only on narrow viewports", () => {
    const desktopIds = settingsAppPages(false).map((p) => p.id);
    const phoneIds = settingsAppPages(true).map((p) => p.id);
    expect(desktopIds).not.toContain("appearance");
    expect(phoneIds.slice(0, 3)).toEqual(["general", "appearance", "usage"]);
    expect(phoneIds.length).toBe(desktopIds.length + 1);
  });

  it("resolves appearance only when narrow and falls back to general on desktop", () => {
    expect(resolveSettingsPage("appearance", false, null, true)).toBe("appearance");
    expect(resolveSettingsPage("appearance", false, null, false)).toBe("general");
    expect(resolveSettingsPage("general", false, null, false)).toBe("general");
    expect(resolveSettingsPage("bot:kami", true, "kami", true)).toBe("bot:kami");
  });

  it("maps all Appearance rows for phone search routing", () => {
    expect(APPEARANCE_ROWS).toContain("look.theme");
    expect(APPEARANCE_ROWS).toContain("layout.view");
  });
});

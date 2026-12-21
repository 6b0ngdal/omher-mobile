import { afterEach, expect, it, vi } from "vitest";
import { openExternal } from "./openExternal";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("checks browser links even when the native opener is absent", async () => {
  const open = vi.fn();
  vi.stubGlobal("window", { open });
  for (const link of [
    "https://user@example.com/", "https://:pass@example.com/", "http:foo", "//example.com",
    "javascript:alert(1)", "https://ex\nample.com", "mailto://name@example.com", "discord://invalid/",
  ]) await openExternal(link);
  expect(open).not.toHaveBeenCalled();
  for (const link of [
    "https://example.com/a", "http://localhost:3000/", "mailto:test@example.com",
    "slack://channel?team=T1&id=C1", "discord://discord.com/channels/1/2",
  ]) {
    await openExternal(link);
    expect(open).toHaveBeenLastCalledWith(link, "_blank", "noopener");
  }
});

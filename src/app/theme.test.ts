import { describe, expect, it } from "vitest";
import { colorSchemeMetaValue } from "./theme";

describe("colorSchemeMetaValue", () => {
  it("reports dark light for system theme and locks explicit light/dark so mobile browsers do not force-invert", () => {
    expect(colorSchemeMetaValue("system", "dark")).toBe("dark light");
    expect(colorSchemeMetaValue("system", "light")).toBe("dark light");
    expect(colorSchemeMetaValue("light", "light")).toBe("only light");
    expect(colorSchemeMetaValue("dark", "dark")).toBe("only dark");
  });
});

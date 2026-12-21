import { readFileSync } from "node:fs";

// Vite copies the manifest identifier and first license file independently.
// These two published tarballs each omit one of those fields.
export function completeLicenses(entries) {
  if (!Array.isArray(entries) || !entries.length) throw Error("Missing Vite inventory");
  const seen = new Set();
  return entries.map((entry) => {
    const { name, version } = entry;
    const key = `${name}@${version}`;
    let { identifier, text } = entry;
    if (key === "khroma@2.1.0" && !identifier && text?.startsWith("The MIT License (MIT)")) {
      identifier = "MIT";
    }
    if (key === "@xterm/addon-serialize@0.15.0-beta.332" && identifier === "MIT" && !text) {
      // Same 2019 xterm.js authors and grant as addon-fit, already attributed together.
      const notices = readFileSync(new URL("../../THIRD_PARTY_NOTICES.md", import.meta.url), "utf8");
      text = notices.split("### @xterm/addon-fit 0.12.0-beta.334 and @xterm/addon-serialize 0.15.0-beta.332")[1]
        ?.split("```")[1]?.trim();
      if (!text?.includes("Copyright (c) 2019, The xterm.js authors") || !text.endsWith("THE SOFTWARE.")) {
        throw Error("Invalid xterm.js MIT notice");
      }
    }
    if (seen.has(key) || ![name, version, identifier, text].every(v => typeof v === "string" && v.trim())) {
      throw Error(`Duplicate or incomplete Vite notice: ${key}`);
    }
    seen.add(key);
    return { ...entry, identifier, text };
  });
}

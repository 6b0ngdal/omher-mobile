import { beforeEach, describe, expect, it } from "vitest";
import { clearDrafts, getDraft, setDraft } from "../app/drafts";
import { appendQuoteToDraft, readChunkedFile } from "./utils";

describe("file excerpts", () => {
  beforeEach(clearDrafts);

  it("keeps the existing draft intact when the whole quote would not fit", () => {
    const text = "a".repeat(19_990);
    setDraft("bot", text);
    expect(appendQuoteToDraft("bot", "a long excerpt")).toBeNull();
    expect(getDraft("bot")).toBe(text);
  });
});

describe("file download consistency", () => {
  const part = {
    kind: "binary" as const, path: "example.bin", mime: "application/octet-stream", size: 2,
    base64: "YQ==", length: 1, offset: 0, eof: false, version: "original",
  };
  const last = { ...part, offset: 1, eof: true };

  it.each([
    { version: "replacement" },
    { version: undefined },
    { path: "other.bin" },
    { size: 3 },
    { offset: 0 },
    { base64: "", length: 0 },
    { base64: "YWI=" },
  ])("rejects a mismatched or incomplete continuation %j", async change => {
    await expect(readChunkedFile(async () => ({ ...last, ...change }), part)).rejects.toMatchObject({ code: "changed" });
  });

  it("rejects a switch from binary to text between chunks", async () => {
    await expect(readChunkedFile(async () => ({
      kind: "text", text: "replacement", path: part.path, mime: "text/plain", size: 11,
      quick_edit_enabled: false, mtime_ns: 7, sha256: "", truncated: false,
    }), part)).rejects.toMatchObject({ code: "changed" });
  });

  it("does not deliver the first chunk as a complete file when EOF is premature", async () => {
    await expect(readChunkedFile(async () => last, { ...part, eof: true })).rejects.toMatchObject({ code: "changed" });
  });
});

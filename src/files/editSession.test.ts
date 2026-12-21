import { describe, expect, it } from "vitest";
import type { FilesReadResult, FilesWriteResult } from "../lib/protocol";
import { FileDocument } from "./editSession";

const file = {
  kind: "text", path: "a.ts", text: "disk", sha256: "a".repeat(64), size: 4, mime: "text/plain",
  mtime_ns: 1700000000123456800, mtime_ns_exact: "1700000000123456789", version: "b".repeat(64),
  truncated: false, quick_edit_enabled: true,
} satisfies FilesReadResult;
const saved = {
  path: file.path, size: 1, sha256: "c".repeat(64), mtime_ns: file.mtime_ns,
  mtime_ns_exact: "1700000000123456790", version: "d".repeat(64),
};
let counter = 0;
const open = (id: string, cwd = "/one") => FileDocument.open(id, { bot: "same", cwd }, file.path);
function editing() {
  const id = String(++counter);
  const doc = open(id);
  doc.read(file);
  doc.begin();
  doc.type("A");
  return { id, doc };
}

async function roundTrip(disk: string, text: string) {
  const doc = open(String(++counter));
  const encoder = new TextEncoder();
  doc.read({ ...file, text: disk, size: encoder.encode(disk).length });
  doc.begin();
  doc.type(text);
  let content = "";
  await doc.save(async params => {
    content = params.content;
    return { ...saved, size: encoder.encode(content).length };
  });
  expect(doc.snapshot()).toMatchObject({ kind: "view", saved: true, file: { text: content } });
  doc.begin();
  expect(doc.snapshot()).toMatchObject({ kind: "editing", original: text, text });
  return content;
}

describe("workspace edits", () => {
  it("reviews only this owner's exact workspace even when cross-session recovery is off", () => {
    const target = { bot: "test", cwd: "/project" };
    const doc = FileDocument.open("mine", target, file.path);
    doc.read(file);
    doc.begin();
    doc.type("my draft");
    const [review] = FileDocument.own("mine", target, null);
    expect(review).toMatchObject({ path: file.path, text: "my draft" });
    expect(FileDocument.own("other", target, null)).toEqual([]);
    expect(FileDocument.own("mine", { ...target, cwd: "/elsewhere" }, null)).toEqual([]);
    expect(FileDocument.own("mine", { bot: target.bot }, null)).toEqual([]);
    expect(FileDocument.own("mine", { ...target, bot: "other" }, null)).toEqual([]);
    expect(FileDocument.own("mine", target, "other-host")).toEqual([]);
    doc.type("another change");
    review.discard();
    const [latest] = FileDocument.own("mine", target, null);
    expect(latest.text).toBe("another change");
    latest.discard();
    expect(FileDocument.own("mine", target, null)).toEqual([]);
  });

  it("offers a read-only review only to a different owner of the same local workspace", () => {
    const target = { bot: "test", cwd: "/same" };
    const doc = FileDocument.open("old", target, file.path, "host");
    doc.read(file);
    doc.begin();
    doc.type("private note");
    expect(FileDocument.open("new", target, file.path, "host").snapshot().file).toBeNull();
    expect(FileDocument.previous("old", target, "host")).toEqual([]);
    expect(FileDocument.previous("new", target, null)).toEqual([]);
    expect(FileDocument.previous("new", target, "other-host")).toEqual([]);
    expect(FileDocument.previous("new", { ...target, bot: "other" }, "host")).toEqual([]);
    expect(FileDocument.previous("new", { ...target, cwd: "/same/child" }, "host")).toEqual([]);
    expect(FileDocument.previous("new", { cwd: "/same" }, "host")).toEqual([]);
    const [review] = FileDocument.previous("new", target, "host");
    expect(review).toMatchObject({ path: file.path, text: "private note" });
    expect(review.current()).toBe(true);
    doc.type("later");
    expect(review.current()).toBe(false);
    review.discard();
    expect(FileDocument.open("old", target, file.path, "host").snapshot()).toMatchObject({ text: "later" });
    const [latest] = FileDocument.previous("new", target, "host");
    latest.discard();
    expect(FileDocument.previous("new", target, "host")).toEqual([]);
    expect(FileDocument.open("old", target, file.path, "host").snapshot().file).toBeNull();
  });

  it.each(["A", "B"])("never discards a pending write and offers only unsaved work after its receipt (%s)", async text => {
    const target = { cwd: "/delayed-" + text };
    const doc = FileDocument.open("old", target, file.path, "host");
    doc.read(file);
    doc.begin();
    doc.type("A");
    const previous = () => FileDocument.previous("new", target, "host");
    const [review] = previous();
    let finish!: (value: FilesWriteResult) => void;
    const saving = doc.save(() => new Promise(resolve => { finish = resolve; }));
    expect(previous()).toEqual([]);
    expect(FileDocument.own("old", target, "host")).toEqual([]);
    review.discard();
    expect(doc.snapshot()).toMatchObject({ status: "saving" });
    doc.type(text);
    finish(saved);
    await saving;
    review.discard();
    expect(previous().map(draft => draft.text)).toEqual(text === "A" ? [] : ["B"]);
  });

  it.each(["A", "B", "", "disk"])("acknowledges A while the reopened file contains %j", async (text) => {
    const { id, doc } = editing();
    let finish!: (value: FilesWriteResult) => void;
    const pending = doc.save(() => new Promise(resolve => { finish = resolve; }));
    const reopened = open(id);
    reopened.type(text);
    expect(open(id, "/two").snapshot().kind).toBe("view");
    expect(open("other").snapshot().kind).toBe("view");
    let duplicates = 0;
    await reopened.save(async () => { duplicates++; return saved; });
    reopened.read(file);
    finish(saved);
    await pending;
    expect(duplicates).toBe(0);
    expect(reopened.snapshot()).toMatchObject({ file: { ...saved, text: "A" } });
    if (text === "A") {
      expect(reopened.snapshot().kind).toBe("view");
      expect(open(id).snapshot().file).toBeNull();
    } else {
      expect(open(id).snapshot()).toMatchObject({ kind: "editing", text, status: "ready" });
    }
  });

  it.each([
    [{ code: "uncertain" }, "uncertain"],
    [{ code: "unknown" }, "uncertain"],
    [{ code: "timeout" }, "uncertain"],
    [{ code: "disconnected" }, "uncertain"],
    [{ code: "disconnected", sent: false }, "ready"],
    [{ code: "changed" }, "conflict"],
    [{ code: "forbidden", message: "no access" }, "ready"],
  ] as const)("classifies %j, never silently retries", async (error, status) => {
    const { doc } = editing();
    await doc.save(async () => { throw error; });
    doc.read(file);
    expect(doc.snapshot()).toMatchObject({ status, text: "A" });
    let count = 0;
    await doc.save(async () => { count++; return saved; });
    expect(count).toBe(status === "ready" ? 1 : 0);
  });

  it.each([{ path: "other.ts" }, { version: undefined }, { size: 5 }, { sha256: "" }, { mtime_ns_exact: " 1700000000123456790" }])(
    "does not accept an invalid save receipt %j", async change => {
      const { doc } = editing();
      await doc.save(async () => ({ ...saved, ...change }));
      expect(doc.snapshot()).toMatchObject({ status: "uncertain", text: "A" });
    },
  );

  it("only discards the version of the draft that was confirmed", () => {
    const { doc } = editing();
    const confirmed = doc.snapshot();
    doc.type("B");
    doc.read({ ...file, version: "e".repeat(64) }, confirmed);
    expect(doc.snapshot()).toMatchObject({ kind: "editing", text: "B", status: "conflict" });
    doc.read(file, doc.snapshot());
    expect(doc.snapshot()).toMatchObject({ kind: "view", file });
  });

  it.each([{ quick_edit_enabled: false }, { truncated: true }])("respects read-only state %j", async patch => {
    const { doc } = editing();
    const next = { ...file, ...patch };
    doc.read(next);
    expect(doc.snapshot()).toMatchObject({ kind: "editing", text: "A", status: "conflict" });
    expect(doc.snapshot()).toMatchObject({ error: expect.any(String) });
    let count = 0;
    await doc.save(async () => { count++; return saved; });
    expect(count).toBe(0);
    doc.read(next, doc.snapshot());
    doc.begin();
    expect(doc.snapshot().kind).toBe("view");
  });

  it("accepts a legacy reply without optional revision fields", async () => {
    const doc = open(String(++counter));
    doc.read({ ...file, mtime_ns_exact: undefined, version: undefined });
    doc.begin();
    doc.type("A");
    await doc.save(async params => {
      expect(params).toMatchObject({ expected_sha256: file.sha256, expected_mtime_ns: file.mtime_ns });
      return { ...saved, mtime_ns_exact: undefined, version: undefined };
    });
    expect(doc.snapshot()).toMatchObject({ kind: "view", saved: true });
  });

  it.each([{ mtime_ns_exact: "1700000000123456789 " }, { size: 2 }, { version: "" }])(
    "keeps a confirmed draft if a malformed reload %j arrives", patch => {
      const { doc } = editing();
      expect(() => doc.read({ ...file, ...patch }, doc.snapshot())).toThrow();
      expect(doc.snapshot()).toMatchObject({ kind: "editing", text: "A" });
    },
  );

  it("does not mistake a replaced file with identical content and timestamp for its predecessor", () => {
    const { doc } = editing();
    doc.read({ ...file, version: "e".repeat(64) });
    expect(doc.snapshot()).toMatchObject({ kind: "editing", text: "A", status: "conflict" });
  });

  it("keeps the original line endings of a Windows file when the browser edits as LF", async () => {
    const doc = open(String(++counter));
    doc.read({ ...file, text: "a\r\nb", size: 4 });
    doc.begin();
    doc.type("a\nc\n");
    let content = "";
    await doc.save(async params => {
      content = params.content;
      return { ...saved, size: 6 };
    });
    expect(content).toBe("a\r\nc\r\n");
    expect(doc.snapshot()).toMatchObject({ kind: "view", saved: true, file: { text: content } });
  });

  it("keeps the blank line when erasing the text between a CR and an LF", async () => {
    await roundTrip("a\rb\nc", "a\n\nc");
  });

  it("keeps the surviving LF lines when deleting a CRLF first line", async () => {
    expect(await roundTrip("a\r\nb\nc\n", "b\nc\n")).toBe("b\nc\n");
  });

  it("keeps unchanged lines and the BOM across multiple edits", async () => {
    const written = await roundTrip("\uFEFF가\r\nb\nc\rd\r\n", "\uFEFF나\nnew\nb\nc\ne\n");
    expect(written.startsWith("\uFEFF나\r\n")).toBe(true);
    expect(written).toContain("b\nc\r");
  });

  it("keeps the original LF of a blank line after an insertion", async () => {
    const written = await roundTrip("a\rb\r\n\nc", "a\nb\nnew\n\nc");
    expect(written.startsWith("a\rb\r\n")).toBe(true);
    expect(written.endsWith("\n\nc")).toBe(true);
  });

  it("keeps the blank line between unchanged neighbors when an earlier blank is removed", async () => {
    const written = await roundTrip("start\r\n\na\n\rb\r\nend\n", "START\na\n\nb\nEND\n");
    expect(written).toContain("a\n\rb\r\n");
  });

  it("does not rewrite mixed endings when the user undoes an edit", async () => {
    const doc = open(String(++counter));
    const disk = "a\r\nb\nc\r";
    doc.read({ ...file, text: disk, size: disk.length });
    doc.begin();
    doc.type("a\n\nc\n");
    doc.type("a\nb\nc\n");
    let writes = 0;
    await doc.save(async () => { writes++; return saved; });
    expect(writes).toBe(0);
    doc.done();
    expect(doc.snapshot()).toMatchObject({ kind: "view", file: { text: disk } });
  });

  it("preserves blank and trailing lines for every combination of CR, LF and CRLF", async () => {
    const breaks = ["\r", "\n", "\r\n"];
    for (const first of breaks) {
      for (const second of breaks) {
        for (const third of breaks) {
          const disk = "a" + first + "b" + second + "c" + third;
          await roundTrip(disk, "a\n\n\n");
          await roundTrip(disk, "\na\n\nb\nc\n\n");
          expect(await roundTrip(disk, "a\nc\n")).toBe("a" + first + "c" + third);
        }
      }
    }
  });
});

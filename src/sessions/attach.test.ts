// Files in a SESSIONS chat: the pure helpers (which pictures go to the agent as its image input, the message that
// names the other files, the shell quoting of a dropped path, the restart book), and the sessions store sending
// files with the mock host, in a running chat and in a draft, failing without sending, and closing removing them.
import { draftRevision, getDraft, setDraft } from "../app/drafts";
import { describe, expect, it, vi } from "vitest";
import { bytesOf, inlinePicture, INLINE_MAX, parseSentFiles, pathsTyped, putSentFiles, shellQuote, wireText } from "./attach";
import { MockHost, type MockCall } from "./host";
import { createSessions } from "./sessions";
import { createStore, type BridgeLike, type OutFile } from "../state/store";

describe("attach helpers", () => {
  it("pictures the agents read themselves, up to 5 MB; everything else is named by path", () => {
    expect(inlinePicture("a.PNG", 10)).toBe(true);
    expect(inlinePicture("shot.jpeg", INLINE_MAX)).toBe(true);
    expect(inlinePicture("shot.jpeg", INLINE_MAX + 1)).toBe(false);
    expect(inlinePicture("logo.svg", 10)).toBe(false);
    expect(inlinePicture("notes.txt", 10)).toBe(false);
    expect(inlinePicture("scan.pdf", 10)).toBe(false);
  });

  it("the message names each saved copy after the text, in plain words", () => {
    expect(wireText("  hi ", [])).toBe("hi");
    expect(wireText("read it", ["/h/.omher/session-files/s1/1-notes.txt"])).toBe(
      "read it\n\nAttached file (a copy omher saved; open it with your tools):\n- /h/.omher/session-files/s1/1-notes.txt",
    );
    expect(wireText("", ["/a/1-x.pdf", "/a/2-y.csv"])).toBe("Attached files (copies omher saved; open them with your tools):\n- /a/1-x.pdf\n- /a/2-y.csv");
  });

  it("a dropped path is typed bare when plain, else quoted for the shell", () => {
    expect(shellQuote("/home/you/.omher/session-files/s1/1-a.png")).toBe("/home/you/.omher/session-files/s1/1-a.png");
    expect(shellQuote("/home/you/My Shots/1-it's.png")).toBe("'/home/you/My Shots/1-it'\\''s.png'");
    expect(shellQuote("/a/$(rm -rf ~).png")).toBe("'/a/$(rm -rf ~).png'");
    expect(shellQuote("C:\\Users\\you\\.omher\\a b.png", true)).toBe('"C:\\Users\\you\\.omher\\a b.png"');
  });

  it("dropped or pasted paths go as a paste when the program turned bracketed paste on (Claude Code reads a picture only then), else typed", () => {
    expect(pathsTyped(["/a/1-image.png"], true)).toBe("\x1b[200~/a/1-image.png \x1b[201~");
    expect(pathsTyped(["/a/1-image.png", "'/a/2-my shot.png'"], true)).toBe("\x1b[200~/a/1-image.png '/a/2-my shot.png' \x1b[201~");
    expect(pathsTyped(["/a/1-image.png", "/a/2-b.txt"], false)).toBe("/a/1-image.png /a/2-b.txt ");
  });

  it("base64 to bytes", () => {
    expect([...bytesOf("AP8Q")]).toEqual([0, 255, 16]);
  });

  it("the restart book keeps well-formed entries only, at most 40 per session", () => {
    const f = { name: "a.png", size: 3, kind: "image" as const, path: "/h/.omher/session-files/s1/1-a.png" };
    expect(parseSentFiles("{not json")).toEqual({});
    expect(parseSentFiles(JSON.stringify({ "../x": { m: { ts: 1, text: "", files: [f] } } }))).toEqual({});
    expect(parseSentFiles(JSON.stringify({ s1: { m: { ts: 1, text: "", files: [{ ...f, kind: "exe" }] } } }))).toEqual({});
    expect(parseSentFiles(JSON.stringify({ s1: { m: { ts: 1, text: "x", files: [f], extra: 1 } } }))).toEqual({ s1: { m: { ts: 1, text: "x", files: [f] } } });
    let book = {};
    for (let i = 0; i < 45; i++) book = putSentFiles(book, "s1", String(i), { ts: i, text: "", files: [f] });
    expect(Object.keys((book as Record<string, object>).s1)).toHaveLength(40);
    expect(Object.keys((book as Record<string, object>).s1)[0]).toBe("5");
  });
});

// ---- the sessions store with the mock host ------------------------------------------------------

function bridgeStub(): BridgeLike {
  return {
    connect: async () => undefined,
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async () => ({})) as BridgeLike["request"],
  };
}

function setup() {
  const g: Record<string, unknown> = { __omherMockAgents: ["claude", "codex", "omo", "omh"] };
  const host = new MockHost(g);
  const store = createStore(bridgeStub());
  const storage = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  };
  const ss = createSessions(host, () => store);
  const calls = () => (g.__omherSessionCalls as MockCall[] | undefined) ?? [];
  return { ss, store, calls, storage, g, host };
}

const out = (name: string, text: string, kind: OutFile["kind"] = "file"): OutFile => ({
  name,
  size: text.length,
  kind,
  url: null,
  attach: kind === "image" ? "image" : "file",
  read: async () => btoa(text),
});

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function running(ss: ReturnType<typeof setup>["ss"], agent: "claude" | "codex" | "omo" = "claude", store?: ReturnType<typeof setup>["store"]) {
  await ss.loadAgents();
  const id = ss.draft(agent);
  ss.setDraft(id, { cwd: "/w/app" });
  await ss.start(id, "/status");
  // the first answer ends (a message sent while a turn runs waits in omher, steer queue sessions)
  for (let k = 0; k < 60 && store?.getState().chats[ss.chatKey(id)!]?.turn; k++) await wait(25);
  await wait(50);
  return id;
}

describe("files in a session chat", () => {
  it("a running chat saves each file in the session's folder; pictures go as images, others by path", async () => {
    const { ss, store, calls } = setup();
    const id = await running(ss, "claude", store);
    await ss.sendFiles(id, "what is this?", [out("shot.png", "PNGDATA", "image"), out("notes.txt", "a\nb\n")]);
    const saves = calls().filter((c) => c.op === "file.save");
    expect(saves.map((c) => [c.session, c.name, c.size])).toEqual([
      [id, "shot.png", 7],
      [id, "notes.txt", 4],
    ]);
    const send = calls().filter((c) => c.op === "chat.input").pop()!;
    expect(send.input).toMatchObject({
      kind: "send",
      text: `what is this?\n\nAttached file (a copy omher saved; open it with your tools):\n- /home/you/.omher/session-files/${id}/1-notes.txt`,
      images: [`/home/you/.omher/session-files/${id}/1-shot.png`],
    });
    // the bubble shows the text as typed and both files
    const user = store.getState().chats[ss.chatKey(id)!].items.filter((i) => i.kind === "user").pop()!;
    expect(user).toMatchObject({ text: "what is this?" });
    expect((user as { files: { name: string }[] }).files.map((f) => f.name)).toEqual(["shot.png", "notes.txt"]);
  });

  it("a draft's first message carries its files: saved before the agent starts, then sent with the first prompt", async () => {
    const { ss, store, calls } = setup();
    await ss.loadAgents();
    const id = ss.draft("codex");
    ss.setDraft(id, { cwd: "/w/app" });
    expect(await ss.start(id, "", undefined, [out("word.png", "PNG", "image")])).toBe(true);
    const ops = calls().map((c) => c.op).filter((o) => o !== "reset");
    expect(ops.slice(0, 3)).toEqual(["file.save", "chat.start", "chat.input"]);
    const send = calls().find((c) => c.op === "chat.input")!;
    expect(send.input).toEqual({ kind: "send", text: "", images: [`/home/you/.omher/session-files/${id}/1-word.png`], id: expect.stringMatching(/^local-/) });
    const user = store.getState().chats[ss.chatKey(id)!].items.find((i) => i.kind === "user")!;
    expect((user as { files: unknown[] }).files).toHaveLength(1);
  });

  it("a file that cannot be saved sends nothing, starts nothing and gives the error back", async () => {
    const { ss, calls, g, store } = setup();
    const id = await running(ss, "claude", store);
    const before = calls().filter((c) => c.op === "chat.input").length;
    g.__omherFileSaveError = "disk full";
    await expect(ss.sendFiles(id, "x", [out("a.txt", "x")])).rejects.toThrow("Couldn't attach a.txt · disk full");
    expect(calls().filter((c) => c.op === "chat.input")).toHaveLength(before);
    // in a draft: the agent does not start and the draft stays
    const d = ss.draft("claude");
    ss.setDraft(d, { cwd: "/w/app" });
    await expect(ss.start(d, "hi", undefined, [out("a.txt", "x")])).rejects.toThrow("disk full");
    expect(ss.getState().list.find((r) => r.id === d)!.status).toBe("draft");
    expect(calls().filter((c) => c.op === "chat.start")).toHaveLength(1);
  });

  it("closing a session removes its saved files and forgets its sent-files record", async () => {
    const { ss, calls, storage, store } = setup();
    const id = await running(ss, "claude", store);
    await ss.sendFiles(id, "", [out("a.txt", "x")]);
    expect(JSON.parse(storage.get("omher.sessions.files")!)[id]).toBeTruthy();
    ss.close(id);
    await wait(20);
    expect(calls().some((c) => c.op === "file.remove" && c.session === id)).toBe(true);
    expect(JSON.parse(storage.get("omher.sessions.files")!)[id]).toBeUndefined();
  });

  it("after a restart a sent bubble shows its files again; folders of sessions that are gone are pruned", async () => {
    const first = setup();
    const id = await running(first.ss, "claude", first.store);
    await first.ss.sendFiles(first.ss.getState().list[0].id, "look", [out("a.png", "PNG", "image")]);
    const book = first.storage.get("omher.sessions.files")!;
    const userMsg = first.store.getState().chats[first.ss.chatKey(id)!].messages.filter((m) => m.role === "user").pop()!;
    // a new page load: the same storage, the snapshot's messages, a host that still has the saved copy
    const again = setup();
    again.storage.set("omher.sessions.files", book);
    const host = again.host as unknown as { files: Map<string, Uint8Array> };
    host.files.set(`/home/you/.omher/session-files/${id}/1-a.png`, new Uint8Array([1, 2]));
    const fresh = createSessions(again.host, () => again.store);
    fresh.restore([{ id, agent: "claude", cwd: "/w/app", startedAt: 1, view: "chat", running: false, messages: [{ ...userMsg, id: userMsg.id }] }]);
    await wait(30);
    const items = again.store.getState().chats[fresh.chatKey(id)!].items.filter((i) => i.kind === "user");
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ text: "look" });
    expect((items[0] as { files: { name: string; url: string | null }[] }).files).toEqual([{ name: "a.png", size: 3, kind: "image", url: expect.stringMatching(/^blob:/) }]);
    expect(again.calls().find((c) => c.op === "file.prune")).toMatchObject({ keep: [id] });
  });
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

describe("a delayed upload belongs to one draft or chat", () => {
  for (const change of ["folder", "agent", "draft"]) {
    it("cancels the first send on a change of " + change, async () => {
      const { ss, calls } = setup();
      await ss.loadAgents();
      const id = ss.draft("claude");
      ss.setDraft(id, { cwd: "/w/a" });
      const key = "agent:" + id;
      setDraft(key, "old");
      const reading = gate();
      const allow = gate();
      const file = out("note.txt", "a");
      const pending = ss.start(id, "old", undefined, [{
        ...file, read: async () => { reading.release(); await allow.wait; return file.read(); },
      }]);
      await reading.wait;
      if (change === "folder") ss.setDraft(id, { cwd: "/w/b" });
      if (change === "agent") ss.setDraft(id, { agent: "codex" });
      if (change === "draft") setDraft(key, "new");
      const revision = draftRevision(key);
      allow.release();
      expect(await pending).toBe(false);
      expect(ss.getState().list[0].status).toBe("draft");
      expect(calls().filter(c => ["chat.start", "chat.input", "file.save"].includes(c.op))).toEqual([]);
      expect(draftRevision(key)).toBe(revision);
      setDraft(key, "");
    });
  }

  it("never saves or sends a previous chat's files to a replacement process", async () => {
    const { ss, calls } = setup();
    await ss.loadAgents();
    const id = ss.draft("claude");
    ss.setDraft(id, { cwd: "/w" });
    await ss.start(id);
    const reading = gate();
    const allow = gate();
    const file = out("note.txt", "a");
    const pending = ss.sendFiles(id, "old", [{
      ...file, read: async () => { reading.release(); await allow.wait; return file.read(); },
    }]);
    await reading.wait;
    await ss.endAgent("claude");
    await ss.restart(id);
    allow.release();
    await expect(pending).rejects.toThrow();
    expect(calls().filter(c => c.op === "chat.input" || c.op === "file.save")).toEqual([]);
  });

  it("keeps a failed Hermes folder prompt in its draft", async () => {
    const { ss } = setup();
    await ss.loadAgents();
    const id = ss.draft("omh");
    ss.setDraft(id, { cwd: "/w" });
    const key = "agent:" + id;
    setDraft(key, "the only copy");
    expect(await ss.start(id, "the only copy")).toBe(false);
    expect(ss.getState().list[0]).toMatchObject({ status: "draft", error: expect.any(String) });
    expect(getDraft(key)).toBe("the only copy");
    setDraft(key, "");
  });

  it("revokes all previews already made when saving another attachment fails", async () => {
    const { ss } = setup();
    await ss.loadAgents();
    const id = ss.draft("claude");
    ss.setDraft(id, { cwd: "/w" });
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    try {
      await expect(ss.start(id, "", undefined, [
        out("a.png", "p", "image"), { ...out("b.txt", "d"), read: async () => { throw new Error("gone"); } },
      ])).rejects.toThrow("gone");
      expect(revoke).toHaveBeenCalledOnce();
    } finally {
      revoke.mockRestore();
    }
  });

  it("leaves a restarted chat inaccessible until the saved permission mode is accepted", async () => {
    const { ss, host } = setup();
    await ss.loadAgents();
    const id = ss.draft("codex");
    ss.setDraft(id, { cwd: "/w" });
    host.chatStart = async (_a, _c, event) => {
      event({ event: "session.info", approval: "old", sandbox: "old" });
      return 61;
    };
    host.chatInput = async () => {};
    await ss.start(id);
    await ss.setMode(id, "read-only");
    await ss.endAgent("codex");
    const applying = gate();
    const finish = gate();
    host.chatStart = async () => 62;
    const inputs: string[] = [];
    const closes: number[] = [];
    host.chatClose = async id => { closes.push(id); };
    host.chatInput = async (_id, i) => {
      inputs.push(i.kind);
      if (i.kind === "mode") {
        applying.release();
        await finish.wait;
        throw new Error("mode unavailable");
      }
    };
    const pending = ss.restart(id);
    await applying.wait;
    const during = ss.getState();
    await ss.send(id, "pending");
    finish.release();
    await pending;
    expect(during.list[0].status).toBe("starting");
    expect(during.live[id]?.approval).toBeUndefined();
    expect(during.live[id]?.sandbox).toBeUndefined();
    expect(inputs).toEqual(["mode"]);
    expect(closes).toEqual([62]);
    expect(ss.getState().list[0]).toMatchObject({ status: "failed", error: "mode unavailable" });
  });
});

describe("a draft stays with the bot, account and process chosen before it waits", () => {
  it("does not start on a different account chosen while a file was read", async () => {
    const { host, store, calls } = setup();
    let active = "one";
    const ss = createSessions(host, () => store, () => [{ cli: "claude", installed: true, active, accounts: [] }]);
    await ss.loadAgents();
    const id = ss.draft("claude");
    ss.setDraft(id, { cwd: "/w" });
    const file = out("note.txt", "a");
    const result = await ss.start(id, "old", undefined, [{
      ...file, read: async () => { active = "two"; return file.read(); },
    }]);
    expect(result).toBe(false);
    expect(calls().filter(c => ["chat.start", "chat.input", "file.save"].includes(c.op))).toEqual([]);
  });

  it("does not open a different Hermes bot when the selection changes during reset", async () => {
    const { ss, store } = setup();
    await ss.loadAgents();
    const id = ss.draft("omh");
    ss.setDraft(id, { cwd: "/w" });
    const open = vi.spyOn(store.actions, "folderOpen").mockRejectedValue(new Error("not called"));
    store.dispatch({ type: "select", bot: "one", keepView: true });
    const pending = ss.start(id, "old");
    store.dispatch({ type: "select", bot: "two", keepView: true });
    await pending;
    expect(open).not.toHaveBeenCalled();
    expect(ss.getState().list[0].status).toBe("draft");
  });

  it("does not close a replacement chat with a recycled id when the original launch returns late", async () => {
    const { ss, host } = setup();
    await ss.loadAgents();
    const id = ss.draft("claude");
    ss.setDraft(id, { cwd: "/w" });
    const starting = gate();
    const release = gate();
    host.chatStart = async () => { starting.release(); await release.wait; return 42; };
    const close = vi.spyOn(host, "chatClose");
    const send = vi.spyOn(host, "chatInput");
    const pending = ss.start(id, "old");
    await starting.wait;
    await ss.endAgent("claude");
    host.chatStart = async () => 42;
    await ss.restart(id);
    release.release();
    await pending;
    expect(close).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect(ss.getState().list[0].status).toBe("running");
  });

  it("ignores an acknowledgement for a permission setting made in the previous process", async () => {
    const { ss, host } = setup();
    await ss.loadAgents();
    const id = ss.draft("codex");
    ss.setDraft(id, { cwd: "/w" });
    let count = 0;
    host.chatStart = async () => ++count;
    await ss.start(id);
    const release = gate();
    host.chatInput = async () => release.wait;
    const pending = ss.setMode(id, "auto");
    await ss.endAgent("codex");
    await ss.restart(id);
    release.release();
    await pending;
    expect(ss.getState().list[0].mode).toBeUndefined();
  });
});

it("releases a failed draft's partial files without removing another message's attachments", async () => {
  const { ss, calls } = setup();
  await ss.loadAgents();
  const id = ss.draft("claude");
  ss.setDraft(id, { cwd: "/w" });
  const first = out("note.txt", "a");
  const bad = { ...out("lost.txt", "b"), read: async () => { throw new Error("gone"); } };
  await expect(ss.start(id, "old", undefined, [first, bad])).rejects.toThrow("gone");
  expect(calls().filter(c => c.op === "file.remove")).toHaveLength(1);
  expect(await ss.start(id, "", undefined, [first])).toBe(true);
  await expect(ss.sendFiles(id, "later", [first, bad])).rejects.toThrow("gone");
  expect(calls().filter(c => c.op === "file.remove")).toHaveLength(1);
});

it("keeps legacy saved chats inactive across host reset", async () => {
  const { ss, host } = setup();
  await ss.loadAgents();
  const gateReset = gate();
  host.reset = () => gateReset.wait;
  const start = vi.spyOn(host, "chatStart");
  ss.restore([{ id: "s71", agent: "claude", cwd: "/w", startedAt: 1, view: "chat", running: true,
    agentSession: "81111111-2222-4333-8444-555555555555" }]);
  expect(ss.getState().list[0].status).toBe("exited");
  gateReset.release();
  await ss.reset();
  await Promise.resolve();
  expect(start).not.toHaveBeenCalled();
  expect(ss.getState().list[0].status).toBe("exited");
});

describe("ending an agent while the next file or permission change is waiting", () => {
  for (const wait of ["turn", "next tick"]) {
    it("leaves a held file visibly unsent after exit during the " + wait, async () => {
      const { ss, host, store } = setup();
      await ss.loadAgents();
      const id = ss.draft("codex");
      ss.setDraft(id, { cwd: "/w" });
      let event!: Parameters<MockHost["chatStart"]>[2];
      let next = 0;
      host.chatStart = async (_a, _c, on) => { event = on; return ++next; };
      const writes: number[] = [];
      host.chatInput = async (pty) => { writes.push(pty); event({ event: "turn.start" }); };
      await ss.start(id, "first");
      await ss.sendFiles(id, "second", [out("note.txt", "a")]);
      const key = ss.chatKey(id)!;
      expect(store.getState().chats[key].queue).toHaveLength(1);
      vi.useFakeTimers();
      try {
        if (wait === "next tick") event({ event: "turn.end", outcome: "done" });
        event({ event: "exit", code: 1 });
        await ss.restart(id);
        await vi.advanceTimersByTimeAsync(1);
        expect(writes).toEqual([1]);
        expect(store.getState().chats[key].items).toContainEqual(expect.objectContaining({ text: "second", wait: "dropped" }));
        expect(store.getState().chats[key].queue ?? []).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  }

  it("releases a chat launched during shutdown before replaying its saved mode", async () => {
    const { onEndNotice } = await import("../app/sessionEnd");
    const { ss, host } = setup();
    await ss.loadAgents();
    const id = ss.draft("codex");
    ss.setDraft(id, { cwd: "/w" });
    host.chatStart = async () => 10;
    host.chatInput = async () => {};
    await ss.start(id);
    await ss.setMode(id, "read-only");
    await ss.endAgent("codex");
    const launch = gate();
    host.chatStart = async () => { await launch.wait; return 20; };
    const close = vi.spyOn(host, "chatClose");
    const input = vi.spyOn(host, "chatInput");
    const pending = ss.restart(id);
    try {
      await onEndNotice({ ending: true, ttlMs: 30000 });
      launch.release();
      await pending;
      expect(input).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledWith(20);
      expect(ss.getState().list[0].status).toBe("exited");
    } finally {
      await onEndNotice({ ending: false, ttlMs: 0 });
    }
  });

  it("does not apply an old reasoning effort acknowledgement to the replacement process", async () => {
    const { ss, host } = setup();
    await ss.loadAgents();
    const id = ss.draft("codex");
    ss.setDraft(id, { cwd: "/w" });
    host.chatStart = async (_a, _c, event) => { event({ event: "session.efforts", levels: ["low"] }); return 10; };
    await ss.start(id);
    const ack = gate();
    host.chatInput = async () => ack.wait;
    const pending = ss.setEffort(id, "low");
    await ss.endAgent("codex");
    host.chatStart = async () => 20;
    await ss.restart(id);
    ack.release();
    await pending;
    expect(ss.getState().list[0].effort).toBeUndefined();
  });

  it("never tries the folder fallback after the pending Resume was closed", async () => {
    const { ss, store } = setup();
    await ss.loadAgents();
    const launch = gate();
    const reject = gate();
    let attempts = 0;
    store.actions.folderResume = async () => {
      if (++attempts === 2) { launch.release(); await reject.wait; }
      throw new Error("unavailable");
    };
    const open = vi.spyOn(store.actions, "folderOpen");
    ss.restore([{ id: "s15", agent: "omh", bot: "one", cwd: "/w", view: "chat", startedAt: 1, running: true,
      agentSession: "stored-folder" }]);
    await store.actions.init();
    await vi.waitFor(() => expect(ss.getState().list[0].paused).toBe(true));
    const pending = ss.resume("s15");
    await launch.wait;
    ss.close("s15");
    reject.release();
    await pending;
    expect(open).not.toHaveBeenCalled();
    expect(ss.getState().list).toEqual([]);
  });
});

it("does not show an old model refusal under the replacement chat", async () => {
  const { ss, host } = setup();
  await ss.loadAgents();
  const id = ss.draft("codex");
  ss.setDraft(id, { cwd: "/w" });
  host.chatStart = async () => 10;
  await ss.start(id);
  const ack = gate();
  host.chatInput = async () => { await ack.wait; throw new Error("old message"); };
  const pending = ss.setModel(id, { id: "demo", label: "Demo" });
  await ss.endAgent("codex");
  host.chatStart = async () => 20;
  await ss.restart(id);
  ack.release();
  await pending;
  expect(ss.getState().notes[id]).toBeUndefined();
});

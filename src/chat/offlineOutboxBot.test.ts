import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { t } from "../i18n";
import { clearDrafts, getDraft, setDraft } from "../app/drafts";
import * as storeModule from "../state/store";
import { createStore, type BridgeLike } from "../state/store";
import {
  OUTBOX_STORAGE_KEY, change, discardBotMarker, editOutbox, enqueueOutbox, listOutbox, makeItem, removeOutbox,
  useOfflineOutbox,
} from "./offlineOutbox";
import { BotOutbox, sendMobile } from "./offlineOutboxBot";

function TermErrorProbe() {
  return createElement("div", null, useOfflineOutbox(true).error ?? "");
}

async function setup() {
  const sent: unknown[] = [];
  let holdSend = false;
  let releaseSend: (() => void) | undefined;
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, params?: Record<string, unknown>) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return {
        bots: [{
          name: "kami", display_name: "Kami", is_default: true, status: "online",
          provider: "p", model: "m", description: "", running: false,
        }],
      };
      if (op === "chat.open") return {
        session_id: "s-kami", messages: [], running: false, lost: [],
        model: "m", provider: "p", reasoning: "high", guarded_send: true,
      };
      if (op === "chat.send") {
        sent.push(params);
        if (holdSend) await new Promise<void>(resolve => { releaseSend = resolve; });
        return { input_id: "in-" + sent.length };
      }
      return {};
    }) as BridgeLike["request"],
  };
  const store = createStore(bridge, { now: () => 1000 });
  await store.actions.init();
  await store.actions.selectBot("kami");
  store.dispatch({ type: "conn", status: "open" });
  vi.spyOn(storeModule, "getStore").mockReturnValue(store);
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
  const bot = store.getState().bots[0];
  return {
    store,
    bot,
    sent,
    holdNext: () => { holdSend = true; },
    release: () => { holdSend = false; releaseSend?.(); },
  };
}

function installWebLocks() {
  vi.stubGlobal("navigator", {
    locks: {
      request: async (_name: string, _opts: unknown, cb: (lock: object) => Promise<unknown>) => cb({}),
    },
  });
}

function stubLocalStorage(storage = new Map<string, string>()) {
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, val: string) => { storage.set(key, val); },
    removeItem: (key: string) => { storage.delete(key); },
  });
  return storage;
}

function makeFakeIndexedDB() {
  let stored: unknown = undefined;
  let failOpen = false;
  let failGet = false;
  let failPut = false;
  let dropOnComplete = false;
  let hangOpen = false;
  let hangRead = false;
  const reads: Array<() => void> = [];
  const commits: Array<() => void> = [];
  let hungClosedCount = 0;
  const hungOpens: Array<() => void> = [];
  const api = {
    setFailOpen(v: boolean) { failOpen = v; },
    setFailGet(v: boolean) { failGet = v; },
    setFailPut(v: boolean) { failPut = v; },
    setDropOnComplete(v: boolean) { dropOnComplete = v; },
    setHangOpen(v: boolean) { hangOpen = v; },
    setHangRead(v: boolean) { hangRead = v; },
    finishReads() { for (const fn of reads.splice(0)) fn(); },
    finishCommits() { for (const fn of commits.splice(0)) fn(); },
    lateClosedCount() { return hungClosedCount; },
    resolveHungOpens() {
      for (const fn of hungOpens.splice(0)) fn();
    },
    open: () => {
      if (failOpen) throw new Error("storage blocked");
      const req: {
        result?: unknown;
        onblocked?: () => void;
        onerror?: () => void;
        onupgradeneeded?: () => void;
        onsuccess?: () => void;
      } = {};
      const wasHung = hangOpen;
      const finishOpen = () => {
        const db = {
          createObjectStore: () => ({}),
          close: () => { if (wasHung) hungClosedCount++; },
          transaction: () => {
            let aborted = false;
            const tx: {
              onabort?: () => void;
              oncomplete?: () => void;
              abort: () => void;
              objectStore: () => {
                get: () => { result?: unknown; onsuccess?: () => void };
                put: (val: unknown) => void;
              };
            } = {
              abort() {
                if (aborted) return;
                aborted = true;
                queueMicrotask(() => tx.onabort?.());
              },
              objectStore: () => ({
                get: () => {
                  const read: { result?: unknown; onsuccess?: () => void } = {
                    result: stored === undefined ? undefined : structuredClone(stored),
                  };
                  const deliver = () => {
                    if (failGet) {
                      tx.abort();
                      return;
                    }
                    read.onsuccess?.();
                    const commit = () => { if (!aborted && !dropOnComplete) tx.oncomplete?.(); };
                    if (!aborted && dropOnComplete) commits.push(commit);
                    else queueMicrotask(commit);
                  };
                  if (hangRead) reads.push(deliver);
                  else queueMicrotask(deliver);
                  return read;
                },
                put: (val: unknown) => {
                  if (failPut) throw new DOMException("full", "QuotaExceededError");
                  stored = structuredClone(val);
                },
              }),
            };
            return tx;
          },
        };
        req.result = db;
        req.onsuccess?.();
      };
      if (wasHung) hungOpens.push(finishOpen);
      else queueMicrotask(finishOpen);
      return req;
    },
  };
  return api;
}

describe("sendMobile resilience", () => {
  afterEach(async () => {
    vi.useRealTimers();
    clearDrafts();
    const idb = makeFakeIndexedDB();
    stubLocalStorage();
    vi.stubGlobal("indexedDB", idb);
    for (const row of await listOutbox().catch(() => [])) await removeOutbox(row).catch(() => {});
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function openedHistory() {
    const f = await setup();
    stubLocalStorage();
    vi.stubGlobal("navigator", {});
    vi.stubGlobal("indexedDB", makeFakeIndexedDB());
    const open = (id: string) => f.store.dispatch({
      type: "chat.opened", bot: "kami", now: 1000, res: {
        session_id: "s-kami", history_id: id, clear_version: id, last_clear_id: id, guarded_send: true,
        messages: [], running: false, model: "m", provider: "p", reasoning: "high",
      },
    });
    open("original");
    return { ...f, clear: () => open("reset"), rows: () => f.store.getState().chats.kami.items };
  }

  it("a reset during file reading keeps an unsent message even after the composer changes", async () => {
    const f = await openedHistory();
    const file = {
      name: "earlier.txt", size: 1, kind: "file", attach: "file", url: null,
      read: async () => { f.clear(); return "YQ=="; },
    } as const;
    await sendMobile(f.bot, "from the previous chat", [file]);
    expect(f.sent).toEqual([]);
    expect(f.rows()).toMatchObject([{ kind: "user", text: "from the previous chat", error: t("sq.changed") }]);
  });

  it("a late acceptance cannot put earlier online text back into a cleared chat", async () => {
    const f = await openedHistory();
    f.holdNext();
    await sendMobile(f.bot, "already accepted");
    f.clear();
    f.release();
    await vi.waitFor(() => expect(f.rows()).toEqual([]));
    expect(f.sent).toEqual([{ bot: "kami", text: "already accepted", expected_session_id: "s-kami", expected_history_id: "original" }]);
  });

  it("a quiet-turn reread of the same conversation during the queue check still sends once", async () => {
    // A busy turn rereads its chat after 3 s of silence. That read rebuilds guardedSend for the same history and
    // conversation; a send waiting on storage at that moment is still bound for the same chat.
    const f = await openedHistory();
    const db = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", db);
    db.setHangRead(true);
    const pending = sendMobile(f.bot, "same chat");
    await vi.waitFor(() => expect(f.store.getState().chats.kami.guardedSend).toBeDefined());
    const before = f.store.getState().chats.kami.guardedSend;
    f.store.dispatch({
      type: "chat.opened", bot: "kami", now: 1000, res: {
        session_id: "s-kami", history_id: "original", clear_version: "original", last_clear_id: "original", guarded_send: true,
        messages: [], running: false, model: "m", provider: "p", reasoning: "high",
      },
    });
    const after = f.store.getState().chats.kami.guardedSend;
    expect(after).not.toBe(before);
    expect(after?.conversation).toBe(before?.conversation);
    db.setHangRead(false);
    db.finishReads();
    expect(await pending).toBeNull();
    expect(f.sent).toEqual([{ bot: "kami", text: "same chat", expected_session_id: "s-kami", expected_history_id: "original" }]);
  });

  it("a reset that lands during the queue check still refuses the send", async () => {
    const f = await openedHistory();
    const db = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", db);
    db.setHangRead(true);
    const pending = sendMobile(f.bot, "old chat");
    await Promise.resolve();
    f.clear();
    db.setHangRead(false);
    db.finishReads();
    expect(await pending).toBe(t("oob.target"));
    expect(f.sent).toEqual([]);
  });

  it("releases a stalled queue read without sending and ignores its late success", async () => {
    const { bot, sent } = await setup();
    stubLocalStorage();
    vi.stubGlobal("navigator", {});
    const db = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", db);
    vi.useFakeTimers();
    db.setHangRead(true);
    let status = "pending";
    const pending = sendMobile(bot, "not sent").then(() => { status = "sent"; }, () => { status = "refused"; });
    await vi.advanceTimersByTimeAsync(10_001);
    try {
      expect(status).toBe("refused");
    } finally {
      db.setHangRead(false);
      db.finishReads();
      await pending;
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([]);
    expect(await listOutbox()).toEqual([]);
    expect(await sendMobile(bot, "next")).toBeNull();
    expect(sent).toHaveLength(1);
  });

  it("does not report a delayed commit as a failed write or repeat an offline enqueue", async () => {
    const { bot, store, sent } = await setup();
    installWebLocks();
    stubLocalStorage();
    const db = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", db);
    store.dispatch({ type: "conn", status: "closed" });
    vi.useFakeTimers();
    db.setDropOnComplete(true);
    let settled = false;
    const pending = sendMobile(bot, "only once").finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(10_001);
    try {
      expect(settled).toBe(false);
      expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toContain(t("oob.slow"));
      expect(sent).toEqual([]);
    } finally {
      db.setDropOnComplete(false);
      db.finishCommits();
    }
    expect(await pending).toBeNull();
    expect((await listOutbox()).map(row => row.text)).toEqual(["only once"]);
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).not.toContain(t("oob.slow"));
  });

  it("A1: does not emit an unhandledRejection when a send without Web Locks rejects", async () => {
    const { bot, sent } = await setup();
    const storage = stubLocalStorage();
    storage.set(OUTBOX_STORAGE_KEY, JSON.stringify([
      { id: "old", kind: "bot", target: "kami", text: "queued first", createdAt: 1 },
    ]));
    vi.stubGlobal("indexedDB", {
      open: () => { throw new Error("storage blocked"); },
    });
    vi.stubGlobal("navigator", {});

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(sendMobile(bot, "blocked without locks")).rejects.toThrow(t("oob.storage"));
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(unhandled).toEqual([]);
      expect(sent).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("A2/A4: refuses a concurrent send immediately without Web Locks instead of waiting forever on a hung ACK", async () => {
    const { store, bot, sent, holdNext, release } = await setup();
    stubLocalStorage();
    vi.stubGlobal("indexedDB", {
      open: () => { throw new Error("storage blocked"); },
    });
    vi.stubGlobal("navigator", {});

    holdNext();
    expect(await sendMobile(bot, "first without locks")).toBeNull();
    expect(sent).toEqual([{ bot: "kami", text: "first without locks", expected_session_id: "s-kami" }]);

    const second = await Promise.race([
      sendMobile(bot, "second while hung"),
      new Promise<string>(resolve => setTimeout(() => resolve("hung"), 40)),
    ]);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(second).toBe(t("oob.sending"));
    expect(sent).toHaveLength(1);

    release();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(await sendMobile(bot, "second after ack")).toBeNull();
    expect(sent).toEqual([
      { bot: "kami", text: "first without locks", expected_session_id: "s-kami" },
      { bot: "kami", text: "second after ack", expected_session_id: "s-kami" },
    ]);

    store.dispatch({ type: "conn", status: "closed" });
    expect(await sendMobile(bot, "offline draft")).toBe(t("oob.locks"));
    expect(sent).toHaveLength(2);
  });

  it("A3: fails closed when IndexedDB read fails after open or when another session committed a row before open fails", async () => {
    const { bot, sent } = await setup();
    installWebLocks();
    const storage = stubLocalStorage();
    const idb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", idb);

    idb.setFailGet(true);
    await expect(sendMobile(bot, "read failed after open")).rejects.toThrow(t("oob.storage"));
    expect(sent).toEqual([]);
    idb.setFailGet(false);

    const queued = makeItem({
      kind: "bot", target: "kami", host: "local", session: "s-kami",
      text: "committed by tab 1", wire: "committed by tab 1", reply: null,
    });
    await enqueueOutbox(queued);
    const savedMarker = new Map(storage);
    await removeOutbox(queued);
    for (const [k, v] of savedMarker) storage.set(k, v);
    stubLocalStorage(storage);

    idb.setFailOpen(true);
    await expect(sendMobile(bot, "must not overtake tab 1 row")).rejects.toThrow(t("oob.storage"));
    expect(sent).toEqual([]);

    for (const corruptBots of ['["kami"', '{"kami":true}', '[123]']) {
      storage.set("omher.outbox.bots", corruptBots);
      await expect(sendMobile(bot, "must fail closed on corrupt bots marker"), corruptBots).rejects.toThrow(t("oob.storage"));
      expect(sent).toEqual([]);
    }
  });

  it("A5/M7: does not publish or leave a storage failure banner on BotOutbox when storage cannot open from startup or during a direct send", async () => {
    const { store, bot, sent } = await setup();
    installWebLocks();
    const storage = stubLocalStorage();
    const idb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", idb);

    idb.setFailOpen(true);
    await expect(listOutbox()).rejects.toThrow(t("oob.storage"));
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toBe("");

    expect(await sendMobile(bot, "direct with broken open")).toBeNull();
    expect(sent).toEqual([{ bot: "kami", text: "direct with broken open", expected_session_id: "s-kami" }]);
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toBe("");

    store.dispatch({ type: "conn", status: "closed" });
    await expect(sendMobile(bot, "offline cannot queue")).rejects.toThrow(t("oob.storage"));
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toContain(t("oob.storage"));

    store.dispatch({ type: "conn", status: "open" });
    await store.actions.refreshMain("kami");
    expect(await sendMobile(bot, "online clears stale open error")).toBeNull();
    expect(sent).toHaveLength(2);
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toBe("");

    idb.setFailOpen(false);
    idb.setFailPut(true);
    storage.set("omher.term.queue.local.v1", JSON.stringify([
      { id: "t1", session_id: "s1", text: "old term prompt", created_at: 1 },
    ]));
    expect(await sendMobile(bot, "direct despite put abort")).toBeNull();
    expect(sent).toHaveLength(3);
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toBe("");
  });

  it("H1/A7: allows online sends when storage cannot open and V1 has only other targets, but fails closed on corrupt V1 values", async () => {
    const { bot, sent } = await setup();
    installWebLocks();
    const storage = stubLocalStorage();
    vi.stubGlobal("indexedDB", {
      open: () => { throw new Error("storage blocked"); },
    });

    expect(await sendMobile(bot, "direct online")).toBeNull();
    expect(sent).toEqual([{ bot: "kami", text: "direct online", expected_session_id: "s-kami" }]);

    storage.set(OUTBOX_STORAGE_KEY, JSON.stringify([
      { id: "other-bot", kind: "bot", target: "friren", text: "for friren", createdAt: 1 },
      { id: "term-row", kind: "term", target: "kami", text: "for term", createdAt: 2 },
    ]));
    expect(await sendMobile(bot, "still direct for kami")).toBeNull();
    expect(sent).toHaveLength(2);

    for (const corrupt of [
      '{"not":"an array"}',
      '[{"id":"cut","kind":"bot","target":"kami"',
      JSON.stringify([{ id: "bad", kind: "bot", target: "   ", text: "hi", createdAt: 1 }]),
      JSON.stringify([{ id: "old", kind: "bot", target: "kami", text: "queued first", createdAt: 1 }]),
    ]) {
      storage.set(OUTBOX_STORAGE_KEY, corrupt);
      await expect(sendMobile(bot, "must fail closed"), corrupt).rejects.toThrow(t("oob.storage"));
      expect(sent).toHaveLength(2);
    }
  });

  it("F1: surfaces the storage warning to terminal outbox subscribers in an unread tab when a terminal row was committed before open fails", async () => {
    const { store, bot } = await setup();
    installWebLocks();
    const storage = stubLocalStorage();
    const idb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", idb);

    const termRow = makeItem({ kind: "term", target: "s1", text: "pwd", scheduledAt: null });
    await enqueueOutbox(termRow);
    const savedMarker = new Map(storage);
    await removeOutbox(termRow);
    for (const [k, v] of savedMarker) storage.set(k, v);
    stubLocalStorage(storage);

    idb.setFailOpen(true);
    await expect(listOutbox()).rejects.toThrow(t("oob.storage"));
    expect(renderToStaticMarkup(createElement(TermErrorProbe))).toContain(t("oob.storage"));
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toBe("");

    idb.setFailOpen(false);
    await enqueueOutbox(termRow);
    await removeOutbox(termRow);
    idb.setFailOpen(true);
    await expect(listOutbox()).rejects.toThrow(t("oob.storage"));
    expect(renderToStaticMarkup(createElement(TermErrorProbe))).toBe("<div></div>");
  });

  it("F2: fails closed when both IndexedDB open and localStorage reads throw so unreadable markers cannot be bypassed", async () => {
    const { store, bot, sent } = await setup();
    installWebLocks();
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new DOMException("denied", "SecurityError"); },
      setItem: () => { throw new DOMException("denied", "SecurityError"); },
      removeItem: () => { throw new DOMException("denied", "SecurityError"); },
    });
    vi.stubGlobal("indexedDB", {
      open: () => { throw new DOMException("denied", "SecurityError"); },
    });

    await expect(listOutbox()).rejects.toThrow(t("oob.storage"));
    expect(renderToStaticMarkup(createElement(TermErrorProbe))).toContain(t("oob.storage"));
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toContain(t("oob.storage"));
    await expect(sendMobile(bot, "unreadable localStorage must fail closed")).rejects.toThrow(t("oob.storage"));
    expect(sent).toEqual([]);
  });

  it("F3: scopes open-failure warnings to bots with known rows so another bot's queue never leaves a failure banner on a delivered send", async () => {
    const { store, bot, sent } = await setup();
    const friren = { ...bot, name: "friren", display_name: "Friren", is_default: false };
    installWebLocks();
    const storage = stubLocalStorage();
    storage.set("omher.outbox.bots", JSON.stringify(["friren"]));
    const idb = makeFakeIndexedDB();
    idb.setFailOpen(true);
    vi.stubGlobal("indexedDB", idb);

    await expect(listOutbox()).rejects.toThrow(t("oob.storage"));
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot: friren, state: store.getState() }))).toContain(t("oob.storage"));
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toBe("");
    expect(renderToStaticMarkup(createElement(TermErrorProbe))).toBe("<div></div>");

    expect(await sendMobile(bot, "kami delivered cleanly")).toBeNull();
    expect(sent).toEqual([{ bot: "kami", text: "kami delivered cleanly", expected_session_id: "s-kami" }]);
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toBe("");
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot: friren, state: store.getState() }))).toContain(t("oob.storage"));
  });

  it("F4: reconciles a stale marker on storage recovery and exposes a confirmed discard escape hatch while open fails without letting hidden rows replay later", async () => {
    const { store, bot, sent } = await setup();
    installWebLocks();
    const storage = stubLocalStorage();
    const idb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", idb);

    storage.set("omher.outbox.bots", JSON.stringify(["kami"]));
    idb.setFailOpen(true);
    await expect(listOutbox()).rejects.toThrow(t("oob.storage"));
    await expect(sendMobile(bot, "blocked by stale marker")).rejects.toThrow(t("oob.storage"));
    const blockedMarkup = renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }));
    expect(blockedMarkup).toContain(t("oob.storage"));
    expect(blockedMarkup).toContain('data-testid="bot-outbox-discard"');

    idb.setFailOpen(false);
    await listOutbox();
    expect(storage.get("omher.outbox.bots")).toBeUndefined();
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toBe("");

    const hiddenKami = makeItem({
      kind: "bot", target: "kami", host: "local", session: "s-kami",
      text: "old hidden kami", wire: "old hidden kami", reply: null,
    });
    const hiddenFriren = makeItem({
      kind: "bot", target: "friren", host: "local", session: "s-friren",
      text: "keep friren", wire: "keep friren", reply: null,
    });
    await enqueueOutbox(hiddenKami);
    await enqueueOutbox(hiddenFriren);
    const savedMarkers = new Map(storage);
    const freshIdb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", freshIdb);
    await listOutbox();
    vi.stubGlobal("indexedDB", idb);
    for (const [k, v] of savedMarkers) storage.set(k, v);

    idb.setFailOpen(true);
    await expect(listOutbox()).rejects.toThrow(t("oob.storage"));

    const confirmSpy = vi.fn(() => false);
    vi.stubGlobal("window", { confirm: confirmSpy });
    expect(discardBotMarker("kami", () => window.confirm("discard?"))).toBe(false);
    await expect(sendMobile(bot, "still blocked after cancel")).rejects.toThrow(t("oob.storage"));
    expect(sent).toEqual([]);

    confirmSpy.mockReturnValue(true);
    expect(discardBotMarker("kami", () => window.confirm("discard?"))).toBe(true);
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toBe("");
    expect(await sendMobile(bot, "sent after confirmed discard")).toBeNull();
    expect(sent).toEqual([{ bot: "kami", text: "sent after confirmed discard", expected_session_id: "s-kami" }]);

    idb.setFailOpen(false);
    const remaining = await listOutbox();
    expect(remaining.map(r => [r.target, r.text])).toEqual([["friren", "keep friren"]]);
  });

  it("N1: keeps a corrupt bots marker fail-closed against a single bot's discard so another bot's real queued rows cannot be overtaken, then rebuilds the marker on recovery", async () => {
    const { store, bot, sent } = await setup();
    installWebLocks();
    const storage = stubLocalStorage();
    const idb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", idb);

    const queuedFriren = makeItem({
      kind: "bot", target: "friren", host: "local", session: "s-friren",
      text: "queued friren 1", wire: "queued friren 1", reply: null,
    });
    await enqueueOutbox(queuedFriren);
    const freshIdb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", freshIdb);
    await listOutbox();
    vi.stubGlobal("indexedDB", idb);

    for (const corrupt of ['["kami","friren"', '{"kami":true}', '[123]']) {
      storage.set("omher.outbox.bots", corrupt);
      idb.setFailOpen(true);
      await expect(listOutbox()).rejects.toThrow(t("oob.storage"));

      const markup = renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }));
      expect(markup).toContain(t("oob.storage"));
      expect(markup).not.toContain('data-testid="bot-outbox-discard"');
      expect(discardBotMarker("kami", () => true)).toBe(false);
      expect(storage.get("omher.outbox.bots")).toBe(corrupt);

      await expect(sendMobile(bot, "cannot bypass corrupt marker")).rejects.toThrow(t("oob.storage"));
      expect(sent).toEqual([]);
    }

    idb.setFailOpen(false);
    const rows = await listOutbox();
    expect(rows.map(r => [r.target, r.text])).toEqual([["friren", "queued friren 1"]]);
    expect(storage.get("omher.outbox.bots")).toBe(JSON.stringify(["friren"]));

    idb.setFailOpen(true);
    expect(await sendMobile(bot, "kami unblocked after marker rebuild")).toBeNull();
    expect(sent).toEqual([{ bot: "kami", text: "kami unblocked after marker rebuild", expected_session_id: "s-kami" }]);
  });

  it("P1a: writes the bot marker ahead of commit so marker-write failures reject offline queueing while preserving online direct sends, drain/discard of queued rows, corrupt-marker protection, and aborted-marker reconciliation", async () => {
    const { store, bot, sent } = await setup();
    installWebLocks();
    const storage = new Map<string, string>();
    let failWrite = true;
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, val: string) => {
        if (failWrite) throw new DOMException("full", "QuotaExceededError");
        storage.set(key, val);
      },
      removeItem: (key: string) => {
        if (failWrite) throw new DOMException("full", "QuotaExceededError");
        storage.delete(key);
      },
    });
    const idb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", idb);

    expect(await sendMobile(bot, "online direct without marker write")).toBeNull();
    expect(sent).toEqual([{ bot: "kami", text: "online direct without marker write", expected_session_id: "s-kami" }]);
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toBe("");

    store.dispatch({ type: "conn", status: "closed" });
    await expect(sendMobile(bot, "offline rejected when marker cannot write")).rejects.toThrow(t("oob.storage"));
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toContain(t("oob.storage"));
    expect(storage.get("omher.outbox.bots")).toBeUndefined();
    expect(await listOutbox()).toEqual([]);

    failWrite = false;
    expect(await sendMobile(bot, "queued first")).toBeNull();
    expect(await sendMobile(bot, "queued second")).toBeNull();
    expect(storage.get("omher.outbox.bots")).toBe(JSON.stringify(["kami"]));

    failWrite = true;
    const queuedRows = await listOutbox();
    expect(queuedRows.map(r => r.text)).toEqual(["queued first", "queued second"]);
    expect(await editOutbox(rows => change(rows, queuedRows[0], "sending"))).toBe(true);
    const [sendingFirst, pendingSecond] = await listOutbox();
    expect(sendingFirst.phase).toBe("sending");
    expect(await editOutbox(rows => change(rows, sendingFirst, null))).toBe(true);
    expect(await removeOutbox(pendingSecond)).toBe(true);
    expect(await listOutbox()).toEqual([]);

    failWrite = false;
    await listOutbox();
    expect(storage.get("omher.outbox.bots")).toBeUndefined();

    storage.set("omher.outbox.bots", '["friren"');
    idb.setFailPut(true);
    await expect(sendMobile(bot, "aborted under corrupt marker")).rejects.toThrow(t("oob.storage"));
    expect(storage.get("omher.outbox.bots")).toBe('["friren"');

    idb.setFailPut(false);
    storage.delete("omher.outbox.bots");
    const frirenRow = makeItem({
      kind: "bot", target: "friren", host: "local", session: "s-friren",
      text: "keep friren", wire: "keep friren", reply: null,
    });
    await enqueueOutbox(frirenRow);
    expect(storage.get("omher.outbox.bots")).toBe(JSON.stringify(["friren"]));

    idb.setFailPut(true);
    await expect(sendMobile(bot, "aborted after ahead marker write")).rejects.toThrow(t("oob.storage"));
    expect(storage.get("omher.outbox.bots")).toBe(JSON.stringify(["friren", "kami"]));
    idb.setFailPut(false);
    expect((await listOutbox()).map(r => r.target)).toEqual(["friren"]);
    expect(storage.get("omher.outbox.bots")).toBe(JSON.stringify(["friren"]));
    await removeOutbox(frirenRow);
    expect(storage.get("omher.outbox.bots")).toBeUndefined();
  });

  it("times out a hung IndexedDB open so sends and outbox callers settle, release locks, close late connections, and never duplicate sends", async () => {
    const { store, bot, sent } = await setup();
    const storage = stubLocalStorage();
    const idb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", idb);
    vi.stubGlobal("navigator", {});
    vi.useFakeTimers();

    const settle = <T>(p: Promise<T>) => {
      const state: { done: boolean; ok?: boolean; value?: T; error?: unknown } = { done: false };
      void p.then(
        value => { state.done = true; state.ok = true; state.value = value; },
        error => { state.done = true; state.ok = false; state.error = error; },
      );
      return state;
    };

    try {
      idb.setHangOpen(true);

      const firstNoLock = settle(sendMobile(bot, "no-lock direct 1"));
      await vi.advanceTimersByTimeAsync(2_999);
      expect(firstNoLock.done).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(firstNoLock).toEqual({ done: true, ok: true, value: null });
      expect(sent).toEqual([{ bot: "kami", text: "no-lock direct 1", expected_session_id: "s-kami" }]);
      expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toBe("");

      const secondNoLock = settle(sendMobile(bot, "no-lock direct 2"));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(secondNoLock).toEqual({ done: true, ok: true, value: null });
      expect(sent).toHaveLength(2);

      storage.set("omher.outbox.bots", JSON.stringify(["kami"]));
      setDraft("kami", "kept draft without locks");
      const blockedNoLock = settle(sendMobile(bot, "kept draft without locks"));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(blockedNoLock.done).toBe(true);
      expect(blockedNoLock.ok).toBe(false);
      expect((blockedNoLock.error as Error).message).toBe(t("oob.storage"));
      expect(getDraft("kami")).toBe("kept draft without locks");
      expect(sent).toHaveLength(2);

      storage.delete("omher.outbox.bots");
      const recoveredNoLock = settle(sendMobile(bot, "no-lock after marker cleared"));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(recoveredNoLock).toEqual({ done: true, ok: true, value: null });
      expect(sent).toHaveLength(3);

      installWebLocks();
      const lockedDirect = settle(sendMobile(bot, "locked direct on hung open"));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(lockedDirect).toEqual({ done: true, ok: true, value: null });
      expect(sent).toHaveLength(4);
      expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toBe("");

      storage.set("omher.outbox.bots", JSON.stringify(["kami"]));
      setDraft("kami", "kept draft with locks");
      const lockedBlocked = settle(sendMobile(bot, "kept draft with locks"));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(lockedBlocked.done).toBe(true);
      expect(lockedBlocked.ok).toBe(false);
      expect((lockedBlocked.error as Error).message).toBe(t("oob.storage"));
      expect(getDraft("kami")).toBe("kept draft with locks");
      expect(sent).toHaveLength(4);
      expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).toContain(t("oob.storage"));

      expect(idb.lateClosedCount()).toBe(0);
      idb.resolveHungOpens();
      expect(idb.lateClosedCount()).toBe(6);

      idb.setHangOpen(false);
      store.dispatch({ type: "conn", status: "closed" });
      expect(await sendMobile(bot, "queued a")).toBeNull();
      expect(await sendMobile(bot, "queued b")).toBeNull();
      const [queuedA] = await listOutbox();

      idb.setHangOpen(true);
      const hungRead = settle(listOutbox());
      await vi.advanceTimersByTimeAsync(3_000);
      expect(hungRead.done && !hungRead.ok && (hungRead.error as Error).message === t("oob.storage")).toBe(true);

      const hungRemove = settle(removeOutbox(queuedA));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(hungRemove.done && !hungRemove.ok && (hungRemove.error as Error).message === t("oob.storage")).toBe(true);

      const hungAdvance = settle(editOutbox(rows => change(rows, queuedA, "sending")));
      await vi.advanceTimersByTimeAsync(3_000);
      expect(hungAdvance.done && !hungAdvance.ok && (hungAdvance.error as Error).message === t("oob.storage")).toBe(true);
      expect(sent).toHaveLength(4);

      idb.resolveHungOpens();
      expect(idb.lateClosedCount()).toBe(9);

      idb.setHangOpen(false);
      const [liveA, liveB] = await listOutbox();
      expect([liveA.text, liveB.text, liveA.phase]).toEqual(["queued a", "queued b", "pending"]);
      expect(await editOutbox(rows => change(rows, liveA, "sending"))).toBe(true);
      const [sendingA] = await listOutbox();
      expect(await editOutbox(rows => change(rows, sendingA, null))).toBe(true);
      expect(await removeOutbox(liveB)).toBe(true);
      expect(await listOutbox()).toEqual([]);
    } finally {
      idb.resolveHungOpens();
      vi.useRealTimers();
    }
  });

  it("hydrates the bot marker on the first successful read of an unmarked row and then blocks overtaking sends when open later fails", async () => {
    const { bot, sent } = await setup();
    installWebLocks();
    const storage = stubLocalStorage();
    const idb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", idb);

    await enqueueOutbox(makeItem({
      kind: "bot", target: "kami", host: "local", session: "s-kami",
      text: "unmarked pre-existing row", wire: "unmarked pre-existing row", reply: null,
    }));
    const emptyIdb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", emptyIdb);
    await listOutbox();
    expect(storage.get("omher.outbox.bots")).toBeUndefined();
    vi.stubGlobal("indexedDB", idb);

    const hydrated = await listOutbox();
    expect(hydrated.map(r => r.text)).toEqual(["unmarked pre-existing row"]);
    expect(storage.get("omher.outbox.bots")).toBe(JSON.stringify(["kami"]));

    const savedMarkers = new Map(storage);
    vi.stubGlobal("indexedDB", emptyIdb);
    await listOutbox();
    for (const [k, v] of savedMarkers) storage.set(k, v);
    vi.stubGlobal("indexedDB", idb);

    idb.setFailOpen(true);
    await expect(sendMobile(bot, "must not overtake after marker hydration")).rejects.toThrow(t("oob.storage"));
    expect(sent).toEqual([]);
  });

  // 알려진 한계: 커밋 전 개발 빌드에서 넘어온 기기만 해당
  it("알려진 한계: 커밋 전 개발 빌드에서 넘어온 기기만 해당 — allows direct send before the first successful read when an unmarked row exists and open fails", async () => {
    const { bot, sent } = await setup();
    installWebLocks();
    const storage = stubLocalStorage();
    const idb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", idb);

    await enqueueOutbox(makeItem({
      kind: "bot", target: "kami", host: "local", session: "s-kami",
      text: "unmarked dev-build row", wire: "unmarked dev-build row", reply: null,
    }));
    const emptyIdb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", emptyIdb);
    await listOutbox();
    expect(storage.get("omher.outbox.bots")).toBeUndefined();
    vi.stubGlobal("indexedDB", idb);

    idb.setFailOpen(true);
    await expect(listOutbox()).rejects.toThrow(t("oob.storage"));
    expect(await sendMobile(bot, "direct send before first successful read")).toBeNull();
    expect(sent).toEqual([{ bot: "kami", text: "direct send before first successful read", expected_session_id: "s-kami" }]);
  });

  it("P1b: blocks a post-reload online send from overtaking a committed offline row when the tab closed before tx.oncomplete and IndexedDB open fails", async () => {
    const { store, bot } = await setup();
    installWebLocks();
    stubLocalStorage();
    const idb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", idb);

    store.dispatch({ type: "conn", status: "closed" });
    idb.setDropOnComplete(true);
    void sendMobile(bot, "committed before tab closed");
    await new Promise(resolve => setTimeout(resolve, 15));

    idb.setDropOnComplete(false);
    vi.resetModules();
    const freshStoreModule = await import("../state/store");
    const freshOutbox = await import("./offlineOutbox");
    const freshOutboxBot = await import("./offlineOutboxBot");
    const reloadedSent: unknown[] = [];
    const reloadedBridge: BridgeLike = {
      connect: async () => {},
      onAny: () => () => {},
      onStatus: () => () => {},
      request: (async (op: string, params?: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return {
          bots: [{
            name: "kami", display_name: "Kami", is_default: true, status: "online",
            provider: "p", model: "m", description: "", running: false,
          }],
        };
        if (op === "chat.open") return {
          session_id: "s-kami", messages: [], running: false, lost: [],
          model: "m", provider: "p", reasoning: "high", guarded_send: true,
        };
        if (op === "chat.send") {
          reloadedSent.push(params);
          return { input_id: "in-" + reloadedSent.length };
        }
        return {};
      }) as BridgeLike["request"],
    };
    const reloadedStore = freshStoreModule.createStore(reloadedBridge, { now: () => 2000 });
    await reloadedStore.actions.init();
    await reloadedStore.actions.selectBot("kami");
    reloadedStore.dispatch({ type: "conn", status: "open" });
    vi.spyOn(freshStoreModule, "getStore").mockReturnValue(reloadedStore);
    const reloadedBot = reloadedStore.getState().bots[0];

    idb.setFailOpen(true);
    await expect(freshOutboxBot.sendMobile(reloadedBot, "online send after reload")).rejects.toThrow(t("oob.storage"));
    expect(reloadedSent).toEqual([]);

    idb.setFailOpen(false);
    const rows = await freshOutbox.listOutbox();
    expect(rows.map(r => [r.target, r.text])).toEqual([["kami", "committed before tab closed"]]);
  });

  it("refuses offline file sends immediately with oob.files without touching IndexedDB or polluting storage errors", async () => {
    const { store, bot, sent } = await setup();
    installWebLocks();
    stubLocalStorage();
    const idb = makeFakeIndexedDB();
    idb.setFailOpen(true);
    vi.stubGlobal("indexedDB", idb);

    store.dispatch({ type: "conn", status: "closed" });
    const file = { name: "note.txt", size: 4, kind: "file" as const, attach: "file" as const, url: null, read: async () => "dGVzdA==" };
    expect(await sendMobile(bot, "offline with file", [file])).toBe(t("oob.files"));
    expect(sent).toEqual([]);
    expect(renderToStaticMarkup(createElement(BotOutbox, { bot, state: store.getState() }))).not.toContain(t("oob.storage"));
  });

  it("reports oob.sending rather than oob.files when an online file send hits an occupied lock on an empty outbox, and oob.files when rows exist", async () => {
    const { bot, sent, holdNext, release } = await setup();
    const held = new Set<string>();
    vi.stubGlobal("navigator", {
      locks: {
        request: async (name: string, opts: { ifAvailable?: boolean }, cb: (lock: object | null) => Promise<unknown>) => {
          if (opts?.ifAvailable && held.has(name)) return cb(null);
          held.add(name);
          try { return await cb({}); } finally { held.delete(name); }
        },
      },
    });
    stubLocalStorage();
    const idb = makeFakeIndexedDB();
    vi.stubGlobal("indexedDB", idb);

    holdNext();
    expect(await sendMobile(bot, "slow direct text")).toBeNull();
    const file = { name: "photo.png", size: 8, kind: "image" as const, attach: "image" as const, url: null, read: async () => "AAAA" };
    await expect(sendMobile(bot, "file during text ack", [file])).rejects.toThrow(t("oob.sending"));
    expect(sent).toHaveLength(1);

    await enqueueOutbox(makeItem({
      kind: "bot", target: "kami", host: "local", session: "s-kami",
      text: "queued behind", wire: "queued behind", reply: null,
    }));
    await expect(sendMobile(bot, "file behind queued row", [file])).rejects.toThrow(t("oob.files"));
    release();
  });
});

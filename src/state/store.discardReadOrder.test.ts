import { afterEach, describe, expect, it, vi } from "vitest";
import type { Bot, ChatOpenResult, LostTurn } from "../lib/protocol";
import type { BridgeStatus } from "../lib/bridge";
import type { ThreadOpenResult } from "../threads/types";
import { CHAT_READ_MS, createStore, folderKey, type BridgeLike, type MessageItem, type Store } from "./store";

const flush = async (turns = 10) => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

const kami: Bot = {
  name: "kami",
  display_name: "Kami",
  is_default: true,
  status: "online",
  provider: "p",
  model: "m",
  description: "",
  running: false,
};

const lostOne: LostTurn = { id: "lost-1", text: "interrupted ask" };
const oldMsgs: ThreadOpenResult["messages"] = [{ id: "m1", role: "user", text: "old-msg", ts: 10 }];
const freshMsgs: ThreadOpenResult["messages"] = [
  { id: "m1", role: "user", text: "old-msg", ts: 10 },
  { id: "m2", role: "assistant", text: "after-discard", ts: 20 },
];

const mainReply = (afterDiscard: boolean): ChatOpenResult => ({
  session_id: "s-kami",
  guarded_send: true,
  messages: afterDiscard ? freshMsgs : oldMsgs,
  running: false,
  lost: afterDiscard ? [] : [lostOne],
  model: "m",
  provider: "p",
  reasoning: "high",
});

const threadReply = (afterDiscard: boolean): ThreadOpenResult => ({
  thread: "th-1",
  session_id: "th-1",
  title: "Thread 1",
  cwd: "",
  messages: afterDiscard ? freshMsgs : oldMsgs,
  running: false,
  lost: afterDiscard ? [] : [lostOne],
  model: "m",
  provider: "p",
  reasoning: "high",
});

interface PendingRead<T> {
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

const snapshot = (store: Store, key: string) => {
  const c = store.getState().chats[key];
  return {
    loaded: !!c?.loaded,
    lost: (c?.lost ?? []).map((l) => l.id),
    texts: (c?.items ?? []).filter((i): i is MessageItem => i.kind === "user" || i.kind === "assistant").map((i) => i.text),
    openError: c?.openError ?? null,
  };
};

async function setupMainRace(fakeTimers = false) {
  let statusCb: (s: BridgeStatus) => void = () => {};
  let intercept = false;
  const pending: PendingRead<ChatOpenResult>[] = [];
  const bridge: BridgeLike = {
    connect: async () => statusCb("open"),
    onAny: () => () => {},
    onStatus: (h) => ((statusCb = h), () => {}),
    request: (async (op: string) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: [kami] };
      if (op === "thread.list") return { threads: [] };
      if (op === "chat.open") {
        if (!intercept) return mainReply(false);
        return new Promise<ChatOpenResult>((resolve, reject) => {
          pending.push({ resolve, reject });
        });
      }
      if (op === "chat.discard") return {};
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 100_000 });
  await store.actions.init();
  expect(snapshot(store, "kami")).toMatchObject({
    loaded: true,
    lost: ["lost-1"],
    texts: ["old-msg"],
  });

  if (fakeTimers) vi.useFakeTimers();
  intercept = true;
  const r1Job = store.actions.refreshMain("kami").catch(() => {});
  await flush();
  expect(pending).toHaveLength(1);

  const discardJob = store.actions.discardLost("kami");
  await flush();
  expect(pending).toHaveLength(2);

  return { store, pending, r1Job, discardJob };
}

async function setupThreadRace(fakeTimers = false) {
  let statusCb: (s: BridgeStatus) => void = () => {};
  let intercept = false;
  const pending: PendingRead<ThreadOpenResult>[] = [];
  const bridge: BridgeLike = {
    connect: async () => statusCb("open"),
    onAny: () => () => {},
    onStatus: (h) => ((statusCb = h), () => {}),
    request: (async (op: string) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: [kami] };
      if (op === "chat.open") return mainReply(true);
      if (op === "thread.list") {
        return {
          threads: [{ thread: "th-1", title: "Thread 1", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 }],
        };
      }
      if (op === "thread.open") {
        if (!intercept) return threadReply(false);
        return new Promise<ThreadOpenResult>((resolve, reject) => {
          pending.push({ resolve, reject });
        });
      }
      if (op === "chat.discard") return {};
      return {};
    }) as BridgeLike["request"],
  };

  const thKey = folderKey("kami", "th-1");
  const store = createStore(bridge, { now: () => 100_000 });
  await store.actions.init();
  await store.actions.openThread("kami", "th-1");
  expect(snapshot(store, thKey)).toMatchObject({
    loaded: true,
    lost: ["lost-1"],
    texts: ["old-msg"],
  });

  if (fakeTimers) vi.useFakeTimers();
  intercept = true;
  const r1Job = store.actions.refreshMain(thKey).catch(() => {});
  await flush();
  expect(pending).toHaveLength(1);

  const discardJob = store.actions.discardLost("kami", "th-1");
  await flush();
  expect(pending).toHaveLength(2);

  return { store, thKey, pending, r1Job, discardJob };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("M135: discardLost direct read vs in-flight readChat/openOnce", () => {
  // Pre-fix behaviour kept on purpose (r2-web-c round 11): the older read that lands last overwrites the newer one.
  it("main (a): #2 resolves first, then #1 resolves: the older reply lands last and its lost turn comes back (pre-fix behaviour)", async () => {
    const { store, pending, r1Job, discardJob } = await setupMainRace();
    pending[1].resolve(mainReply(true));
    await discardJob;
    await flush();
    pending[0].resolve(mainReply(false));
    await r1Job;
    await flush();

    const s = snapshot(store, "kami");
    expect(s.lost).toEqual(["lost-1"]);
    expect(s.texts).toEqual(["old-msg", "after-discard"]);
  });

  it("main (b): #1 resolves first, then #2 resolves", async () => {
    const { store, pending, r1Job, discardJob } = await setupMainRace();
    pending[0].resolve(mainReply(false));
    await r1Job;
    await flush();
    pending[1].resolve(mainReply(true));
    await discardJob;
    await flush();

    const s = snapshot(store, "kami");
    expect(s.lost).toEqual([]);
    expect(s.texts).toEqual(["old-msg", "after-discard"]);
  });

  it("main (c): #2 resolves first, then #1 rejects", async () => {
    const { store, pending, r1Job, discardJob } = await setupMainRace();
    pending[1].resolve(mainReply(true));
    await discardJob;
    await flush();
    pending[0].reject(new Error("boom-r1"));
    await r1Job;
    await flush();

    const s = snapshot(store, "kami");
    expect(s.lost).toEqual([]);
    expect(s.texts).toEqual(["old-msg", "after-discard"]);
  });

  it("main (d): #2 resolves first, then #1 times out after CHAT_READ_MS", async () => {
    const { store, pending, r1Job, discardJob } = await setupMainRace(true);
    pending[1].resolve(mainReply(true));
    await discardJob;
    await flush();
    await vi.advanceTimersByTimeAsync(CHAT_READ_MS);
    await r1Job;
    await flush();

    const s = snapshot(store, "kami");
    expect(s.lost).toEqual([]);
    expect(s.texts).toEqual(["old-msg", "after-discard"]);
  });

  // Pre-fix behaviour kept on purpose (r2-web-c round 11): the older read that lands last overwrites the newer one.
  it("thread (a): #2 resolves first, then #1 resolves: the older reply lands last and its lost turn comes back (pre-fix behaviour)", async () => {
    const { store, thKey, pending, r1Job, discardJob } = await setupThreadRace();
    pending[1].resolve(threadReply(true));
    await discardJob;
    await flush();
    pending[0].resolve(threadReply(false));
    await r1Job;
    await flush();

    const s = snapshot(store, thKey);
    expect(s.lost).toEqual(["lost-1"]);
    expect(s.texts).toEqual(["old-msg", "after-discard"]);
  });

  it("thread (b): #1 resolves first, then #2 resolves", async () => {
    const { store, thKey, pending, r1Job, discardJob } = await setupThreadRace();
    pending[0].resolve(threadReply(false));
    await r1Job;
    await flush();
    pending[1].resolve(threadReply(true));
    await discardJob;
    await flush();

    const s = snapshot(store, thKey);
    expect(s.lost).toEqual([]);
    expect(s.texts).toEqual(["old-msg", "after-discard"]);
  });

  it("thread (c): #2 resolves first, then #1 rejects", async () => {
    const { store, thKey, pending, r1Job, discardJob } = await setupThreadRace();
    pending[1].resolve(threadReply(true));
    await discardJob;
    await flush();
    pending[0].reject(new Error("boom-r1"));
    await r1Job;
    await flush();

    const s = snapshot(store, thKey);
    expect(s.lost).toEqual([]);
    expect(s.texts).toEqual(["old-msg", "after-discard"]);
  });

  it("thread (d): #2 resolves first, then #1 times out after CHAT_READ_MS", async () => {
    const { store, thKey, pending, r1Job, discardJob } = await setupThreadRace(true);
    pending[1].resolve(threadReply(true));
    await discardJob;
    await flush();
    await vi.advanceTimersByTimeAsync(CHAT_READ_MS);
    await r1Job;
    await flush();

    const s = snapshot(store, thKey);
    expect(s.lost).toEqual([]);
    expect(s.texts).toEqual(["old-msg", "after-discard"]);
  });

  it("superseded old-host direct loadChat and loadThread: a failure shows as before the fix, a dropped success reads the new host again, the newer open lands", async () => {
    const makeHost = (h: string) => ({ kind: "ssh" as const, peer: "p", host: h, label: h });
    const oneA: Bot = { ...kami, name: "p:one", host: makeHost("a.example") };
    const twoA: Bot = { ...kami, name: "p:two", is_default: false, host: makeHost("a.example") };
    let curBots: Bot[] = [oneA, twoA];
    let statusCb: (s: BridgeStatus) => void = () => {};
    const twoOpens: PendingRead<ChatOpenResult>[] = [];
    const thOpens: PendingRead<ThreadOpenResult>[] = [];
    let holdThread = false;

    const bridge: BridgeLike = {
      connect: async () => statusCb("open"),
      onAny: () => () => {},
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: curBots };
        if (op === "thread.list") {
          if (params.bot === "p:one") {
            return { threads: [{ thread: "th-1", title: "Thread 1", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 }] };
          }
          return { threads: [] };
        }
        if (op === "chat.open") {
          if (params.bot === "p:two") {
            return new Promise<ChatOpenResult>((resolve, reject) => {
              twoOpens.push({ resolve, reject });
            });
          }
          return { ...mainReply(true), session_id: `s-one-${curBots[0].host?.host}` };
        }
        if (op === "thread.open") {
          if (!holdThread) return threadReply(false);
          return new Promise<ThreadOpenResult>((resolve, reject) => {
            thOpens.push({ resolve, reject });
          });
        }
        if (op === "chat.discard") return {};
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 200_000 });
    store.dispatch({ type: "ui.roster", roster: ["p:one", "p:two"] });
    const booting = store.actions.init();
    await flush(16);
    // Boot issued direct loadChat("p:two") (#1 on host A).
    expect(twoOpens).toHaveLength(1);

    // Host swaps to B and user selects p:two -> readChat("p:two") (#2 on host B) starts while #1 is still in flight.
    curBots = [
      { ...oneA, host: makeHost("b.example") },
      { ...twoA, host: makeHost("b.example") },
    ];
    store.dispatch({ type: "bots", bots: curBots });
    const selectingTwo = store.actions.selectBot("p:two");
    await flush();
    expect(twoOpens).toHaveLength(2);

    // Old direct loadChat #1 rejects on old host A while conn drops momentarily: no retry #3; its failure shows as before the fix.
    statusCb("closed");
    twoOpens[0].reject(new Error("old host A dropped"));
    await booting;
    await flush();
    expect(twoOpens).toHaveLength(2);
    expect(store.getState().chats["p:two"]).toMatchObject({ loaded: true, openError: "old host A dropped" });

    statusCb("open");
    twoOpens[1].resolve({ ...mainReply(true), session_id: "s-two-b.example" });
    await selectingTwo;
    await flush();
    expect(store.getState().chats["p:two"]).toMatchObject({
      loaded: true,
      openError: null,
      sessionId: "s-two-b.example",
    });

    // Thread counterpart: direct loadThread (#1 via discardLost) superseded by newer openOnce (#2) after host swap B -> C.
    const thKey = folderKey("p:one", "th-1");
    await store.actions.openThread("p:one", "th-1");
    holdThread = true;
    const discardingThread = store.actions.discardLost("p:one", "th-1");
    await flush();
    expect(thOpens).toHaveLength(1);

    curBots = curBots.map((b) => ({ ...b, host: makeHost("c.example") }));
    store.dispatch({ type: "bots", bots: curBots });
    const reopeningThread = store.actions.openThread("p:one", "th-1");
    await flush();
    expect(thOpens).toHaveLength(2);

    // Old direct loadThread #1 resolves with the old host B's payload: it never shows, and the thread reads host C again (#3).
    thOpens[0].resolve(threadReply(false));
    await flush();
    expect(thOpens).toHaveLength(3);

    thOpens[1].resolve({ ...threadReply(true), messages: freshMsgs });
    await reopeningThread;
    thOpens[2].resolve({ ...threadReply(true), messages: freshMsgs });
    await discardingThread;
    await flush();
    expect(snapshot(store, thKey)).toMatchObject({
      loaded: true,
      lost: [],
      texts: ["old-msg", "after-discard"],
      openError: null,
    });
  });

  it("removeThread failure recovery direct loadThread is not dropped when an earlier openOnce is still in flight (its late failure shows, pre-fix behaviour)", async () => {
    let statusCb: (s: BridgeStatus) => void = () => {};
    let intercept = false;
    const pending: PendingRead<ThreadOpenResult>[] = [];
    const bridge: BridgeLike = {
      connect: async () => statusCb("open"),
      onAny: () => () => {},
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kami] };
        if (op === "chat.open") return mainReply(true);
        if (op === "thread.list") {
          return {
            threads: [{ thread: "th-1", title: "Thread 1", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 }],
          };
        }
        if (op === "thread.open") {
          if (!intercept) return threadReply(true);
          return new Promise<ThreadOpenResult>((resolve, reject) => {
            pending.push({ resolve, reject });
          });
        }
        if (op === "thread.remove") throw new Error("remove refused");
        return {};
      }) as BridgeLike["request"],
    };

    const thKey = folderKey("kami", "th-1");
    const store = createStore(bridge, { now: () => 300_000 });
    await store.actions.init();
    await store.actions.openThread("kami", "th-1");

    intercept = true;
    const r1Job = store.actions.refreshMain(thKey).catch(() => {});
    await flush();
    expect(pending).toHaveLength(1);

    await expect(store.actions.removeThread("kami", "th-1")).rejects.toThrow("remove refused");
    await flush();
    expect(pending).toHaveLength(2);

    // Recovery direct loadThread (#2) resolves first, then earlier openOnce (#1) rejects.
    pending[1].resolve(threadReply(true));
    await flush();
    pending[0].reject(new Error("boom-r1"));
    await r1Job;
    await flush();

    expect(snapshot(store, thKey)).toMatchObject({
      loaded: true,
      texts: ["old-msg", "after-discard"],
      openError: "boom-r1",
    });
  });

  it("E2 (M137 main f2-err): loaded main chat surfaces earlier direct loadChat rejection after a later readChat times out silently", async () => {
    const { store, pending } = await setupMainRace(true);
    // setupMainRace started #1 = readChat, #2 = direct loadChat. Here we need #1 = direct loadChat, #2 = readChat.
    pending[0].resolve(mainReply(false));
    pending[1].resolve(mainReply(false));
    await flush();

    // Start #1 direct loadChat via discardLost, then #2 background readChat via refreshMain.
    const r1Job = store.actions.discardLost("kami");
    await flush();
    const r2Job = store.actions.refreshMain("kami").catch(() => {});
    await flush();
    expect(pending).toHaveLength(4);

    // #2 (readChat) gives up silently after CHAT_READ_MS on an already-loaded chat; then #1 rejects with a real error.
    await vi.advanceTimersByTimeAsync(CHAT_READ_MS);
    await r2Job;
    await flush();
    pending[2].reject(new Error("err-r1"));
    await r1Job;
    await flush();

    expect(snapshot(store, "kami")).toMatchObject({
      loaded: true,
      texts: ["old-msg"],
      openError: "err-r1",
    });
  });

  it("E2 (M137 thread f2-err): loaded thread surfaces earlier direct loadThread rejection after a later openOnce times out silently", async () => {
    const { store, thKey, pending } = await setupThreadRace(true);
    pending[0].resolve(threadReply(false));
    pending[1].resolve(threadReply(false));
    await flush();

    // Start #1 direct loadThread via discardLost, then #2 background openOnce via refreshMain.
    const r1Job = store.actions.discardLost("kami", "th-1");
    await flush();
    const r2Job = store.actions.refreshMain(thKey).catch(() => {});
    await flush();
    expect(pending).toHaveLength(4);

    await vi.advanceTimersByTimeAsync(CHAT_READ_MS);
    await r2Job;
    await flush();
    pending[2].reject(new Error("err-r1"));
    await r1Job;
    await flush();

    expect(snapshot(store, thKey)).toMatchObject({
      loaded: true,
      texts: ["old-msg"],
      openError: "err-r1",
    });
  });

  it("E2 (unloaded main): earlier readChat rejection surfaces openError instead of sticking in Loading when later boot loadChat hangs, and re-selecting or disconnect unblocks", async () => {
    vi.useFakeTimers();
    const other: Bot = { ...kami, name: "other", display_name: "Other", is_default: false };
    let statusCb: (s: BridgeStatus) => void = () => {};
    const kamiOpens: PendingRead<ChatOpenResult>[] = [];
    const otherOpens: PendingRead<ChatOpenResult>[] = [];
    const bridge: BridgeLike = {
      connect: async () => statusCb("open"),
      onAny: () => () => {},
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kami, other] };
        if (op === "thread.list") return { threads: [] };
        if (op === "chat.open") {
          if (params.bot === "kami") {
            return new Promise<ChatOpenResult>((resolve, reject) => {
              kamiOpens.push({ resolve, reject });
            });
          }
          return new Promise<ChatOpenResult>((resolve, reject) => {
            otherOpens.push({ resolve, reject });
          });
        }
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 400_000 });
    store.dispatch({ type: "ui.roster", roster: ["kami", "other"] });
    const booting = store.actions.init();
    await flush(12);
    expect(kamiOpens).toHaveLength(1);

    // User clicks "other" before boot's first chat finishes -> #1 readChat("other") starts first.
    const selectingOther = store.actions.selectBot("other");
    await flush();
    expect(otherOpens).toHaveLength(1);

    // First bot finishes -> boot proceeds to Promise.allSettled([...toOpen].map(name => loadChat(name))) -> #2 direct loadChat("other") starts second.
    kamiOpens[0].resolve(mainReply(true));
    await flush(16);
    expect(otherOpens).toHaveLength(2);

    // #1 rejects, while #2 never answers even past CHAT_READ_MS.
    otherOpens[0].reject(new Error("err-r1"));
    await selectingOther;
    await flush();
    await vi.advanceTimersByTimeAsync(CHAT_READ_MS);
    await flush();

    // Must NOT stay unloaded ("Loading…"); must surface #1's error just as pre-fix baseline does.
    expect(snapshot(store, "other")).toMatchObject({
      loaded: true,
      texts: [],
      openError: "err-r1",
    });

    // Unblock trigger: clicking "other" again launches a fresh read (#3) and recovers cleanly when #3 resolves.
    const reselecting = store.actions.selectBot("other");
    await flush();
    expect(otherOpens).toHaveLength(3);
    otherOpens[2].resolve({ ...mainReply(true), session_id: "s-other" });
    await reselecting;
    await flush();
    expect(snapshot(store, "other")).toMatchObject({
      loaded: true,
      texts: ["old-msg", "after-discard"],
      openError: null,
    });
    // Settle remaining boot promise cleanly.
    otherOpens[1].reject(new Error("disconnected"));
    await booting;
  });

  it("E2 (unloaded thread): earlier openOnce rejection surfaces openError instead of sticking in Loading when later direct loadThread hangs, and re-opening unblocks", async () => {
    vi.useFakeTimers();
    let statusCb: (s: BridgeStatus) => void = () => {};
    const th2Opens: PendingRead<ThreadOpenResult>[] = [];
    const bridge: BridgeLike = {
      connect: async () => statusCb("open"),
      onAny: () => () => {},
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kami] };
        if (op === "chat.open") return mainReply(true);
        if (op === "thread.list") {
          return {
            threads: [{ thread: "th-2", title: "Thread 2", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 }],
          };
        }
        if (op === "thread.open" && params.thread === "th-2") {
          return new Promise<ThreadOpenResult>((resolve, reject) => {
            th2Opens.push({ resolve, reject });
          });
        }
        if (op === "chat.discard") return {};
        return {};
      }) as BridgeLike["request"],
    };

    const th2Key = folderKey("kami", "th-2");
    const store = createStore(bridge, { now: () => 450_000 });
    await store.actions.init();
    expect(store.getState().chats[th2Key]).toBeUndefined();

    // #1 background openOnce starts first, then #2 direct loadThread (via discardLost) starts second.
    const opening1 = store.actions.openThread("kami", "th-2");
    await flush();
    expect(th2Opens).toHaveLength(1);

    const direct2 = store.actions.discardLost("kami", "th-2");
    await flush();
    expect(th2Opens).toHaveLength(2);

    // #1 rejects while #2 hangs past CHAT_READ_MS.
    th2Opens[0].reject(new Error("err-r1"));
    await opening1;
    await flush();
    await vi.advanceTimersByTimeAsync(CHAT_READ_MS);
    await flush();

    expect(snapshot(store, th2Key)).toMatchObject({
      loaded: true,
      texts: [],
      openError: "err-r1",
    });

    // Unblock trigger: clicking the thread again launches a fresh openOnce (#3) and recovers cleanly.
    const reopening = store.actions.openThread("kami", "th-2");
    await flush();
    expect(th2Opens).toHaveLength(3);
    th2Opens[2].resolve({ ...threadReply(true), thread: "th-2", session_id: "th-2" });
    await reopening;
    await flush();
    expect(snapshot(store, th2Key)).toMatchObject({
      loaded: true,
      texts: ["old-msg", "after-discard"],
      openError: null,
    });
    th2Opens[1].reject(new Error("disconnected"));
    await direct2;
  });

  it("E2: an older direct read rejection landing last shows its reason over a newer unloaded timeout (pre-fix behaviour)", async () => {
    vi.useFakeTimers();
    const other: Bot = { ...kami, name: "other", display_name: "Other", is_default: false };
    let statusCb: (s: BridgeStatus) => void = () => {};
    const otherOpens: PendingRead<ChatOpenResult>[] = [];
    const th2Opens: PendingRead<ThreadOpenResult>[] = [];
    const bridge: BridgeLike = {
      connect: async () => statusCb("open"),
      onAny: () => () => {},
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kami, other] };
        if (op === "thread.list") {
          if (params.bot === "kami") {
            return { threads: [{ thread: "th-2", title: "Thread 2", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 }] };
          }
          return { threads: [] };
        }
        if (op === "chat.open") {
          if (params.bot === "other") {
            return new Promise<ChatOpenResult>((resolve, reject) => {
              otherOpens.push({ resolve, reject });
            });
          }
          return mainReply(true);
        }
        if (op === "thread.open" && params.thread === "th-2") {
          return new Promise<ThreadOpenResult>((resolve, reject) => {
            th2Opens.push({ resolve, reject });
          });
        }
        if (op === "chat.discard") return {};
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 500_000 });
    store.dispatch({ type: "ui.roster", roster: ["kami", "other"] });
    const booting = store.actions.init();
    await flush(16);
    expect(otherOpens).toHaveLength(1); // #1 boot direct loadChat("other")

    const r2Main = store.actions.selectBot("other"); // #2 readChat("other")
    await flush();
    expect(otherOpens).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(CHAT_READ_MS);
    await r2Main;
    await flush();
    expect(snapshot(store, "other").openError).toBe("no answer from Hermes");

    otherOpens[0].reject(new Error("stale-err-r1"));
    await booting;
    await flush();
    expect(snapshot(store, "other").openError).toBe("stale-err-r1");

    // Thread counterpart: #1 direct loadThread, #2 openOnce times out on unloaded thread, then #1 rejects.
    const th2Key = folderKey("kami", "th-2");
    const r1Th = store.actions.discardLost("kami", "th-2");
    await flush();
    const r2Th = store.actions.openThread("kami", "th-2");
    await flush();
    expect(th2Opens).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(CHAT_READ_MS);
    await r2Th;
    await flush();
    expect(snapshot(store, th2Key).openError).toBe("no answer from Hermes");

    th2Opens[0].reject(new Error("stale-th-err-r1"));
    await r1Th;
    await flush();
    expect(snapshot(store, th2Key).openError).toBe("stale-th-err-r1");
  });
});

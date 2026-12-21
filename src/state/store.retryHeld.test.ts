import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import React from "react";
import { createStore, folderKey, type BridgeLike, type MessageItem, type OutFile, type ReplyChip, type Store } from "./store";
import type { Bot, BridgeEvent } from "../lib/protocol";
import type { BridgeStatus } from "../lib/bridge";
import { Timeline } from "../chat/parts/Timeline";

let activeStore: Store | null = null;
vi.mock("./store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./store")>();
  return {
    ...actual,
    getStore: () => activeStore ?? actual.getStore(),
    useStore: () => (activeStore ?? actual.getStore()).getSnapshot(),
  };
});

const kamiBot = (over: Partial<Bot> = {}): Bot => ({
  name: "kami",
  display_name: "Kami",
  is_default: true,
  model: "m",
  provider: "p",
  description: "",
  status: "online",
  running: false,
  ...over,
});

const tick = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => {
  activeStore = null;
  vi.restoreAllMocks();
});

describe("retryMessage before sessionId is known and held cleanup", () => {
  it("shows Retry and retries a failed main-chat message while chat.open is still pending and after it resolves", async () => {
    let finishOpen!: (res: unknown) => void;
    let failSend = true;
    const sends: Record<string, unknown>[] = [];
    let statusCb: ((s: BridgeStatus) => void) | null = null;
    const bridge: BridgeLike = {
      connect: async () => statusCb?.("open"),
      onAny: () => () => {},
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kamiBot()] };
        if (op === "chat.open") {
          return new Promise<unknown>((resolve) => {
            finishOpen = resolve;
          });
        }
        if (op === "chat.send") {
          sends.push(params);
          if (failSend) throw new Error("temporary network error");
          return { input_id: "in-ok" };
        }
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 100_000 });
    activeStore = store;
    const booting = store.actions.init();
    await tick();
    await tick();

    expect(store.getState().chats.kami?.sessionId ?? null).toBeNull();
    await store.actions.send("early hello");
    const row = store.getState().chats.kami?.items.find((i) => i.kind === "user");
    expect(row).toMatchObject({ text: "early hello", error: "temporary network error" });

    expect(store.actions.heldMismatch("kami", row!.id)).toBe(false);
    const html = renderToStaticMarkup(React.createElement(Timeline, { bot: kamiBot(), speak: kamiBot() }));
    expect(html).toContain('data-testid="bubble-retry"');

    failSend = false;
    finishOpen({
      session_id: "s-kami",
      guarded_send: true,
      messages: [],
      running: false,
      lost: [],
      model: "m",
      provider: "p",
      reasoning: "high",
    });
    await booting;
    await tick();

    expect(store.getState().chats.kami?.sessionId).toBe("s-kami");
    expect(store.actions.heldMismatch("kami", row!.id)).toBe(false);

    await store.actions.retryMessage("kami", row!.id);
    await tick();
    expect(sends).toHaveLength(2);
    expect(sends[1]).toMatchObject({ bot: "kami", text: "early hello", expected_session_id: "s-kami", queued: true });

    store.dispatch({ type: "queue.idle", bot: "kami", id: row!.id });
    failSend = true;
    await store.actions.send("bound to s-kami");
    expect(sends).toHaveLength(3);
    const boundRow = store.getState().chats.kami.items.find((i) => i.kind === "user" && i.text === "bound to s-kami")!;
    store.dispatch({
      type: "chat.opened",
      bot: "kami",
      now: 101_000,
      res: { session_id: "s-other", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" },
    });
    expect(store.actions.heldMismatch("kami", boundRow.id)).toBe(true);
    failSend = false;
    await store.actions.retryMessage("kami", boundRow.id);
    await tick();
    expect(sends).toHaveLength(3);
  });

  it("B10: retry after an initial chat.open failure re-opens the chat first and sends only with expected_session_id protection", async () => {
    let failOpen = true;
    let failSend = true;
    let openCalls = 0;
    const sends: Record<string, unknown>[] = [];
    let statusCb: ((s: BridgeStatus) => void) | null = null;
    const bridge: BridgeLike = {
      connect: async () => statusCb?.("open"),
      onAny: () => () => {},
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kamiBot()] };
        if (op === "chat.open") {
          openCalls += 1;
          if (failOpen) throw new Error("gateway starting");
          return { session_id: "s-kami", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "chat.send") {
          sends.push(params);
          if (failSend) throw new Error("gateway starting");
          return { input_id: "in-2" };
        }
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 200_000 });
    await store.actions.init();
    expect(store.getState().chats.kami?.sessionId).toBeNull();
    expect(store.getState().chats.kami?.openError).toBe("gateway starting");
    const opensAfterInit = openCalls;

    await store.actions.send("retry while unopened");
    const first = store.getState().chats.kami.items.find((i) => i.kind === "user" && i.text === "retry while unopened")!;
    expect(store.actions.heldMismatch("kami", first.id)).toBe(false);

    // While chat.open still fails, retrying must NOT emit an unprotected chat.send and must surface the open failure.
    await store.actions.retryMessage("kami", first.id);
    for (let i = 0; i < 4; i++) await tick();
    expect(openCalls).toBe(opensAfterInit + 1);
    expect(sends).toHaveLength(1);
    expect(store.getState().chats.kami.items.find((i) => i.id === first.id)).toMatchObject({
      error: "gateway starting",
    });

    // Once chat.open succeeds, retry opens the conversation first and attaches expected_session_id.
    failOpen = false;
    failSend = false;
    await store.actions.retryMessage("kami", first.id);
    for (let i = 0; i < 5; i++) await tick();
    expect(openCalls).toBe(opensAfterInit + 2);
    expect(store.getState().chats.kami?.sessionId).toBe("s-kami");
    expect(sends).toHaveLength(2);
    expect(sends[1]).toMatchObject({
      bot: "kami",
      text: "retry while unopened",
      expected_session_id: "s-kami",
      queued: true,
    });

    // Another message fails while sessionId is still null, then "kami" moves to a different host -> retry blocked.
    const store2 = createStore(
      {
        ...bridge,
        request: (async (op: string, params: Record<string, unknown>) => {
          if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
          if (op === "bots.list") return { bots: [kamiBot()] };
          if (op === "chat.open") throw new Error("offline");
          if (op === "chat.send") {
            sends.push(params);
            throw new Error("offline");
          }
          return {};
        }) as BridgeLike["request"],
      },
      { now: () => 300_000 },
    );
    await store2.actions.init();
    const countBefore = sends.length;
    await store2.actions.send("for local only");
    const localRow = store2.getState().chats.kami.items.find((i) => i.kind === "user")!;
    store2.dispatch({
      type: "bots",
      bots: [kamiBot({ host: { kind: "ssh", peer: "p", host: "other.example", label: "Other" } })],
    });
    expect(store2.actions.heldMismatch("kami", localRow.id)).toBe(true);
    await store2.actions.retryMessage("kami", localRow.id);
    await tick();
    expect(sends.length).toBe(countBefore + 1);
  });

  it("deletes held entries on send success and chat clear so delivered messages do not leak across session changes", async () => {
    let emit: (ev: BridgeEvent) => void = () => {};
    let statusCb: ((s: BridgeStatus) => void) | null = null;
    let failNext = false;
    const png: OutFile = { name: "a.png", size: 8, kind: "image", attach: "image", url: null, read: async () => "iVBORw0KGgo=" };
    const bridge: BridgeLike = {
      connect: async () => statusCb?.("open"),
      onAny: (h) => ((emit = h), () => {}),
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kamiBot()] };
        if (op === "chat.open") {
          return { session_id: "s-1", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "chat.attach") {
          return { kind: "image", name: "a.png", text: "[image]", ref_text: "", attachment_id: "aid-1" };
        }
        if (op === "chat.send") {
          if (failNext) throw new Error("boom");
          return { input_id: "in-ok" };
        }
        if (op === "chat.clear") return {};
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 400_000 });
    await store.actions.init();

    await store.actions.send("/help");
    const directId = store.getState().chats.kami.items.find((i) => i.kind === "user" && i.text === "/help")!.id;
    store.dispatch({
      type: "chat.opened",
      bot: "kami",
      now: 400_500,
      res: { session_id: "s-2", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" },
    });
    expect(store.actions.heldMismatch("kami", directId)).toBe(false);

    emit({ event: "turn.start", bot: "kami" } as BridgeEvent);
    await store.actions.sendWithFiles("look", [png]);
    const fileId = store.getState().chats.kami.items.find((i) => i.kind === "user" && i.text === "look")!.id;
    emit({ event: "turn.end", bot: "kami", outcome: "done" } as BridgeEvent);
    for (let i = 0; i < 5; i++) await tick();

    store.dispatch({
      type: "chat.opened",
      bot: "kami",
      now: 401_000,
      res: { session_id: "s-3", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" },
    });
    expect(store.actions.heldMismatch("kami", fileId)).toBe(false);

    failNext = true;
    await store.actions.send("will fail then clear");
    const failedId = store.getState().chats.kami.items.find((i) => i.kind === "user" && i.text === "will fail then clear")!.id;
    failNext = false;
    await store.actions.chatClear("kami");
    expect(store.actions.heldMismatch("kami", failedId)).toBe(false);
  });

  it("B8: preserves original target and reply_to if send.unconfirmed marks a row steerUnknown after send.ok", async () => {
    let statusCb: ((s: BridgeStatus) => void) | null = null;
    const sends: Record<string, unknown>[] = [];
    const chip: ReplyChip = { session_id: "ext-thread-1", source: "slack", place: "#ops", kind: "thread" };
    const bridge: BridgeLike = {
      connect: async () => statusCb?.("open"),
      onAny: () => () => {},
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kamiBot()] };
        if (op === "chat.open") {
          return { session_id: "s-1", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "chat.send") {
          sends.push(params);
          return { input_id: `in-${sends.length}` };
        }
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 450_000 });
    await store.actions.init();

    // Send succeeds (send.ok runs), then a relay drop marks the row send.unconfirmed -> steerUnknown: true,
    // and then the session changes to s-2 -> retry MUST be blocked (never bound to s-2 via ?? fallback).
    await store.actions.send("only for s-1");
    const movedRow = store.getState().chats.kami.items.find((i) => i.kind === "user" && i.text === "only for s-1")!;
    store.dispatch({ type: "send.unconfirmed", bot: "kami", id: movedRow.id });
    store.dispatch({
      type: "chat.opened",
      bot: "kami",
      now: 450_500,
      res: { session_id: "s-2", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" },
    });
    expect(store.actions.heldMismatch("kami", movedRow.id)).toBe(true);
    await store.actions.retryMessage("kami", movedRow.id);
    await tick();
    expect(sends).toHaveLength(1);

    // On the SAME session/host (now s-2), retry works and preserves the original reply_to target.
    store.actions.setReplyTo(chip, "kami");
    await store.actions.send("check deployment");
    const sameRow = store.getState().chats.kami.items.find((i) => i.kind === "user" && i.text === "check deployment")!;
    store.dispatch({ type: "send.unconfirmed", bot: "kami", id: sameRow.id });
    expect(store.getState().chats.kami.items.find((i) => i.id === sameRow.id)).toMatchObject({ steerUnknown: true });
    expect(store.actions.heldMismatch("kami", sameRow.id)).toBe(false);
    await store.actions.retryMessage("kami", sameRow.id);
    await tick();
    expect(sends).toHaveLength(3);
    expect(sends[2]).toMatchObject({
      bot: "kami",
      text: "check deployment",
      reply_to: "ext-thread-1",
      expected_session_id: "s-2",
      queued: true,
    });
  });

  it("B11: retryMessage opens an unloaded cold thread directly without re-listing all threads, and never calls chat.open for agent: keys", async () => {
    let statusCb: ((s: BridgeStatus) => void) | null = null;
    let failThreadSend = true;
    const ops: { op: string; params: Record<string, unknown> }[] = [];
    const bridge: BridgeLike = {
      connect: async () => statusCb?.("open"),
      onAny: () => () => {},
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        ops.push({ op, params });
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kamiBot()] };
        if (op === "chat.open") {
          if (params.bot !== "kami") throw new Error(`unexpected chat.open for ${String(params.bot)}`);
          return { session_id: "s-kami", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "thread.list") {
          return {
            threads: [{ thread: "th-cold", title: "Cold thread", cwd: "", started_at: 100, running: false, needs: false, message_count: 1 }],
          };
        }
        if (op === "thread.open") {
          return { thread: "th-cold", messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "chat.send") {
          if (params.session === "th-cold" && failThreadSend) throw new Error("transient failure");
          return { input_id: "th-in-1" };
        }
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 480_000 });
    await store.actions.init();
    const thKey = folderKey("kami", "th-cold");
    expect(store.getState().chats[thKey]?.loaded ?? false).toBe(false);

    // Send directly to the cold unloaded thread -> fails before thread.open ever ran.
    await store.actions.threadSend("kami", "th-cold", "wake cold thread");
    const row = store.getState().chats[thKey].items.find((i): i is MessageItem => i.kind === "user")!;
    expect(row.error).toBe("transient failure");
    expect(store.getState().chats[thKey].loaded).toBe(false);

    failThreadSend = false;
    const listsBefore = ops.filter((c) => c.op === "thread.list").length;
    await store.actions.retryMessage(thKey, row.id);
    for (let i = 0; i < 6; i++) await tick();

    expect(store.getState().chats[thKey].loaded).toBe(true);
    expect(ops.filter((c) => c.op === "thread.list").length).toBe(listsBefore);
    const threadSends = ops.filter((c) => c.op === "chat.send" && c.params.session === "th-cold");
    expect(threadSends).toHaveLength(2);
    expect(threadSends[1].params).toMatchObject({ bot: "kami", session: "th-cold", text: "wake cold thread", queued: true });

    // An unloaded agent:<id> session chat must never trigger a bridge chat.open call on retryMessage.
    store.dispatch({ type: "local.user", bot: "agent:s1", id: "local-a1", text: "agent msg", now: 481_000 });
    store.dispatch({ type: "send.failed", bot: "agent:s1", id: "local-a1", error: "agent error" });
    const chatOpensBefore = ops.filter((c) => c.op === "chat.open").length;
    await store.actions.retryMessage("agent:s1", "local-a1");
    for (let i = 0; i < 3; i++) await tick();
    expect(ops.filter((c) => c.op === "chat.open").length).toBe(chatOpensBefore);
  });

  it("F1a: pressing retry on an open-error chat while disconnected recovers on reconnect and sends with expected_session_id", async () => {
    let statusCb = null as ((s: BridgeStatus) => void) | null;
    let failOpen = true;
    let failSend = true;
    let openCalls = 0;
    let threadOpenCalls = 0;
    const sends: Record<string, unknown>[] = [];
    const bridge: BridgeLike = {
      connect: async () => statusCb?.("open"),
      onAny: () => () => {},
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kamiBot()] };
        if (op === "chat.open") {
          openCalls += 1;
          if (failOpen) throw new Error("gateway offline");
          return { session_id: "s-kami", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "thread.list") {
          return {
            threads: [{ thread: "th-1", title: "Thread 1", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 }],
          };
        }
        if (op === "thread.open") {
          threadOpenCalls += 1;
          if (failOpen) throw new Error("gateway offline");
          return { thread: "th-1", messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "chat.send") {
          sends.push(params);
          if (failSend) throw new Error("gateway offline");
          return { input_id: `in-${sends.length}` };
        }
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 500_000 });
    await store.actions.init();
    const thKey = folderKey("kami", "th-1");
    await store.actions.openThread("kami", "th-1");
    expect(store.getState().chats.kami?.openError).toBe("gateway offline");
    expect(store.getState().chats[thKey]?.openError).toBe("gateway offline");

    await store.actions.send("retry after offline");
    await store.actions.threadSend("kami", "th-1", "thread retry after offline");
    const mainRow = store.getState().chats.kami.items.find((i): i is MessageItem => i.kind === "user")!;
    const thRow = store.getState().chats[thKey].items.find((i): i is MessageItem => i.kind === "user")!;
    expect(mainRow.error).toBe("gateway offline");
    expect(thRow.error).toBe("gateway offline");

    // Socket drops; user presses retry while disconnected.
    statusCb?.("closed");
    const opensBeforeReconnect = openCalls;
    const thOpensBeforeReconnect = threadOpenCalls;
    await store.actions.retryMessage("kami", mainRow.id);
    await store.actions.retryMessage(thKey, thRow.id);

    // Bridge comes back online and chat.open / thread.open now succeed.
    failOpen = false;
    failSend = false;
    sends.length = 0;
    statusCb?.("open");
    for (let i = 0; i < 10; i++) await tick();

    expect(openCalls).toBeGreaterThan(opensBeforeReconnect);
    expect(threadOpenCalls).toBeGreaterThan(thOpensBeforeReconnect);
    expect(store.getState().chats.kami).toMatchObject({ loaded: true, openError: null, sessionId: "s-kami" });
    expect(store.getState().chats[thKey]).toMatchObject({ loaded: true, openError: null, sessionId: "th-1" });
    expect(store.getState().chats.kami.queue ?? []).toEqual([]);
    expect(store.getState().chats[thKey].queue ?? []).toEqual([]);
    expect(sends).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ bot: "kami", text: "retry after offline", expected_session_id: "s-kami", queued: true }),
        expect.objectContaining({ bot: "kami", session: "th-1", text: "thread retry after offline", queued: true }),
      ]),
    );
  });

  it("F1b: pressing retry on an openError chat with no automatic reader (local folder chat) does not strand it in loaded: false", async () => {
    let statusCb: ((s: BridgeStatus) => void) | null = null;
    const sends: Record<string, unknown>[] = [];
    const bridge: BridgeLike = {
      connect: async () => statusCb?.("open"),
      onAny: () => () => {},
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kamiBot()] };
        if (op === "chat.open") return { session_id: "s-kami", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
        if (op === "thread.list") return { threads: [] };
        if (op === "chat.send") {
          sends.push(params);
          return { input_id: `in-${sends.length}` };
        }
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 520_000 });
    await store.actions.init();

    // Local folder session chat (neither herSession nor a listed thread -> no automatic store reader).
    const foldKey = folderKey("kami", "local-folder-1");
    store.dispatch({
      type: "chat.opened",
      bot: foldKey,
      res: { session_id: foldKey, messages: [], running: false, model: "m", provider: "p", reasoning: "high" },
      now: 520_100,
    });
    store.dispatch({ type: "chat.failed", bot: foldKey, message: "transient folder error" });
    store.dispatch({ type: "local.user", bot: foldKey, id: "local-f1", text: "folder retry msg", now: 520_200, sent: "folder retry msg" });
    store.dispatch({ type: "send.failed", bot: foldKey, id: "local-f1", error: "send glitch" });

    await store.actions.retryMessage(foldKey, "local-f1");
    for (let i = 0; i < 6; i++) await tick();

    expect(store.getState().chats[foldKey].loaded).toBe(true);
    expect(store.getState().chats[foldKey].queue ?? []).toEqual([]);
    expect(sends).toContainEqual(expect.objectContaining({ bot: "kami", session: "local-folder-1", text: "folder retry msg", queued: true }));
  });
});

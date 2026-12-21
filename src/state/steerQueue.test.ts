// Steer queue (a bot's main chat): a message typed while a turn runs is steered into it at once (chat.steer, no
// interrupt). Where Hermes refuses the steer it is held in omher and goes out with chat.send when the turn ends, in
// order, exactly once. Holds across a reconnect, a bot switch and Stop.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createStore,
  HELD_QUEUE_KEY,
  heldDrafts,
  initialState,
  readSavedHeldQueues,
  reduce,
  reduceQueue,
  sessionHeldQueueStorage,
  soundOf,
  stripSavedHeldFromDrafts,
  type AppState,
  type BridgeLike,
  type Chat,
} from "./store";
import type { BridgeEvent } from "../lib/protocol";
import type { BridgeStatus } from "../lib/bridge";

const T0 = 1_800_000_000_000;

function touch(s: AppState, c: Chat): AppState {
  return { ...s, chats: { ...s.chats, kami: c } };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

function fake(guarded = false, historyId?: string) {
  let anyH: ((ev: BridgeEvent) => void) | null = null;
  let statusH: ((s: BridgeStatus) => void) | null = null;
  const calls: { op: string; params: Record<string, unknown> }[] = [];
  let running = false;
  let steer: "queued" | "rejected" | "uncertain" | "throw" | "disconnected" | "bot_offline" | "timeout" | "internal" = "queued";
  let botsFail = false;
  const bridge: BridgeLike = {
    connect: async () => statusH?.("open"),
    onAny: (h) => ((anyH = h), () => {}),
    onStatus: (h) => ((statusH = h), () => {}),
    request: (async (op: string, params: Record<string, unknown>) => {
      calls.push({ op, params });
      switch (op) {
        case "hello":
          return { bridge: "mock", version: "0", hermes: { home: "/h" } };
        case "bots.list":
          if (botsFail) throw { code: "disconnected", message: "bridge connection lost" };
          return { bots: ["kami", "friren"].map((name) => ({ name, display_name: name, is_default: false, model: "m", provider: "p", description: "", status: "online", running: false })) };
        case "chat.open":
          return { session_id: `s-${params.bot}`, guarded_send: guarded, history_id: historyId, messages: [], running, model: "m", provider: "p", reasoning: "high" };
        case "elsewhere.list":
          return { sessions: [] };
        case "routines.list":
          return { routines: [] };
        case "models.options":
          return { providers: [], current: { model: "m", provider: "p", reasoning: "high" }, reasoning_levels: [] };
        case "chat.send":
          return { input_id: "i" };
        case "chat.steer":
          if (steer === "throw") throw { code: "gateway_error", message: "agent does not support steer" };
          if (steer !== "queued" && steer !== "rejected" && steer !== "uncertain") throw { code: steer, message: "no answer" };
          return { status: steer };
        default:
          return {};
      }
    }) as BridgeLike["request"],
  };
  return {
    bridge,
    calls,
    refs: () => calls.filter(c => c.op === "chat.steer").map(c => String(c.params.steer_ref)),
    emit: (ev: BridgeEvent) => anyH!(ev),
    status: (s: BridgeStatus) => statusH!(s),
    setRunning: (r: boolean) => (running = r),
    setSteer: (s: typeof steer) => (steer = s),
    setBotsFail: (v: boolean) => (botsFail = v),
    sends: (bot = "kami") => calls.filter((c) => c.op === "chat.send" && c.params.bot === bot).map((c) => c.params.text),
    count: (op: string) => calls.filter((c) => c.op === op).length,
  };
}

/** A store on kami with a turn running, whose steers Hermes refuses: what is typed waits (the fallback). */
async function busy() {
  const f = fake();
  f.setSteer("rejected");
  // a clock that moves: a chat.open asked after a turn ended is newer than that end (applyOpened's `since`)
  let clock = T0;
  const store = createStore(f.bridge, { now: () => (clock += 10) });
  await store.actions.init();
  f.emit({ event: "turn.start", bot: "kami" });
  return { f, store, a: store.actions, chat: () => store.getState().chats.kami };
}
const heldIds = (c: Chat) => c.items.filter((i) => i.kind === "user" && i.held).map((i) => i.id);
const userTexts = (c: Chat) => c.items.flatMap((i) => (i.kind === "user" ? [i.text] : []));
const turn = async (f: ReturnType<typeof fake>, outcome: "done" | "interrupted" = "done") => {
  f.emit({ event: "turn.end", bot: "kami", outcome });
  await tick();
  await tick();
};
const start = async (f: ReturnType<typeof fake>) => {
  f.emit({ event: "turn.start", bot: "kami" });
  await tick();
};

describe("typed during a turn: steered in at once (messenger style)", () => {
  /** A store on kami with a turn running that takes steers (Hermes' default). */
  const steering = async () => {
    const b = await busy();
    b.f.setSteer("queued");
    return b;
  };
  it("one chat.steer right away, no interrupt, never sent again; the row reads as a plain sent message", async () => {
    const { f, a, chat } = await steering();
    await a.send("keep the old timeout too");
    expect(f.calls.filter((c) => c.op === "chat.steer").map((c) => c.params)).toEqual([{ bot: "kami", steer_ref: expect.stringMatching(/^[a-f0-9]{32}\.[1-9][0-9]*$/), text: "keep the old timeout too" }]);
    const row = chat().items.find((i) => i.kind === "user" && i.text === "keep the old timeout too")!;
    expect(row).toMatchObject({ steered: true, readAt: expect.any(Number) });
    expect(row).not.toHaveProperty("held");
    expect(row).not.toHaveProperty("autoSteer");
    expect(chat().queue).toEqual([]);
    await turn(f);
    expect(f.sends()).toEqual([]);
    expect(f.count("chat.interrupt")).toBe(0);
  });
  it("while it is steering it never shows as waiting, and the answer is not kept above it", async () => {
    const f = fake();
    let release: (v: unknown) => void = () => {};
    const plain = f.bridge.request;
    f.bridge.request = (async (op: string, p: Record<string, unknown>) =>
      op === "chat.steer" ? (f.calls.push({ op, params: p }), new Promise<unknown>((r) => (release = r))) : (plain as (o: string, p: Record<string, unknown>) => Promise<unknown>)(op, p)) as BridgeLike["request"];
    const store = createStore(f.bridge, { now: () => T0 });
    await store.actions.init();
    f.emit({ event: "turn.start", bot: "kami" });
    void store.actions.send("and the docs");
    await tick();
    const c = store.getState().chats.kami;
    const row = c.items.find((i) => i.kind === "user" && i.text === "and the docs")!;
    expect(row).toMatchObject({ held: true, autoSteer: true });
    expect(c.turn?.before).toBeUndefined();
    // the live line (dots, activity) sits under it
    expect(c.items[c.items.length - 1]).toMatchObject({ kind: "activity" });
    release({ status: "queued" });
    await tick();
    expect(store.getState().chats.kami.items.find((i) => i.kind === "user" && i.text === "and the docs")).toMatchObject({ steered: true });
  });
  it("a second message typed while the first is steering is steered next, in order", async () => {
    const f = fake();
    const plain = f.bridge.request;
    const pending: ((v: unknown) => void)[] = [];
    f.bridge.request = (async (op: string, p: Record<string, unknown>) =>
      op === "chat.steer" ? (f.calls.push({ op, params: p }), new Promise<unknown>((r) => pending.push(r))) : (plain as (o: string, p: Record<string, unknown>) => Promise<unknown>)(op, p)) as BridgeLike["request"];
    const store = createStore(f.bridge, { now: () => T0 });
    await store.actions.init();
    f.emit({ event: "turn.start", bot: "kami" });
    void store.actions.send("one");
    void store.actions.send("two");
    await tick();
    expect(f.calls.filter((c) => c.op === "chat.steer").map((c) => c.params.text)).toEqual(["one"]);
    pending.shift()!({ status: "queued" });
    await tick();
    expect(f.calls.filter((c) => c.op === "chat.steer").map((c) => c.params.text)).toEqual(["one", "two"]);
    pending.shift()!({ status: "queued" });
    await tick();
    expect(store.getState().chats.kami.items.filter((i) => i.kind === "user" && i.steered).map((i) => i.kind === "user" && i.text)).toEqual(["one", "two"]);
    expect(f.sends()).toEqual([]);
  });
  it("refused: it and the one behind it wait and go out after the turn, in order; nothing is lost", async () => {
    const { f, a, chat } = await busy();
    await a.send("refused");
    await a.send("behind");
    expect(heldIds(chat())).toHaveLength(2);
    expect(chat().items.some((i) => i.kind === "user" && i.autoSteer)).toBe(false);
    expect(chat().turn?.before).toBe(heldIds(chat())[0]);
    await turn(f);
    expect(f.sends()).toEqual(["refused"]);
    await start(f);
    await turn(f);
    expect(f.sends()).toEqual(["refused", "behind"]);
  });
  it("while the bridge comes back (no turn to steer) it waits, and goes out once after the chat is read again", async () => {
    const { f, a, chat } = await steering();
    f.status("closed");
    await tick();
    await a.send("typed while away");
    expect(heldIds(chat())).toHaveLength(1);
    expect(f.count("chat.steer")).toBe(0);
    f.status("open");
    for (let i = 0; i < 6; i++) await tick();
    expect(f.sends()).toEqual(["typed while away"]);
  });
});

describe("CLI receipt: steers left after the last tool batch", () => {
  it("recovers the real incident after tools finished; sends it once after the turn", async () => {
    const { f, a, chat } = await busy();
    f.setSteer("queued");
    const text = "도구가 끝난 뒤에도 이 메시지를 전달해 주세요";
    await a.send(text);
    f.emit({ event: "tool.end", bot: "kami", tool_id: "t", name: "web_search", ok: true, ms: 1 });
    f.emit({ event: "message", bot: "kami", id: "old-answer", text: "the original answer" });
    f.emit({ event: "steer.leftover", bot: "kami", steer_refs: f.refs(), text });
    expect(heldIds(chat())).toHaveLength(1);
    await turn(f);
    expect(f.sends()).toEqual([text]);
    f.emit({ event: "steer.leftover", bot: "kami", steer_refs: f.refs(), text }); // replay is not another send
    await tick();
    expect(f.sends()).toEqual([text]);
  });
  it("two windows with identical input cannot both recover a single unmatched receipt", async () => {
    const windows = await Promise.all([busy(), busy()]);
    for (const { f, a } of windows) {
      f.setSteer("queued");
      await a.send("the same\nwords");
    }
    const refs = windows.flatMap(({ f }) => f.refs());
    for (const { f, chat } of windows) {
      f.emit({ event: "steer.leftover", bot: "kami", steer_refs: refs, text: "the same\nwords" });
      await turn(f);
      expect(f.sends()).toEqual([]);
      expect(chat().items.some(i => i.kind === "user" && i.steerUnknown)).toBe(true);
    }
    expect(new Set(refs).size).toBe(2);
  });

  it("ignores an unrelated old receipt and never replays text without a matching attempt", async () => {
    const { f, a, chat } = await busy();
    f.setSteer("queued");
    await a.send("again");
    f.emit({ event: "steer.leftover", bot: "kami", steer_refs: ["f".repeat(32) + ".9"], text: "again" });
    expect(chat().items.some(i => i.kind === "user" && i.steerPending)).toBe(true);
    f.emit({ event: "steer.leftover", bot: "kami", text: "again" });
    await turn(f);
    expect(f.sends()).toEqual([]);
    expect(chat().items.some(i => i.kind === "user" && i.steerUnknown)).toBe(true);
  });

  it("recovers only the unread suffix, ahead of a refused message", async () => {
    const { f, a, chat } = await busy();
    f.setSteer("queued");
    await a.send("consumed");
    await a.send("unread one");
    await a.send("unread two");
    f.setSteer("rejected");
    await a.send("waiting");
    f.emit({ event: "steer.leftover", bot: "kami", steer_refs: f.refs().slice(0, 3), text: "unread one\nunread two" });
    expect(heldIds(chat()).map((id) => chat().items.flatMap((i) => i.kind === "user" && i.id === id ? [i.text] : [])[0])).toEqual(["unread one", "unread two", "waiting"]);
    await turn(f);
    expect(f.sends()).toEqual(["unread one"]);
    await turn(f);
    expect(f.sends()).toEqual(["unread one", "unread two"]);
  });
  it("an unreadable receipt stays visible, saved in the draft, never resent automatically", async () => {
    const { f, a, chat, store } = await busy();
    f.setSteer("queued");
    await a.send("maybe lost");
    f.emit({ event: "message", bot: "kami", id: "a", text: "not proof of delivery" });
    f.emit({ event: "steer.leftover", bot: "kami", unknown: true });
    await turn(f);
    expect(chat().items.find((i) => i.kind === "user")).toMatchObject({ steerUnknown: true });
    expect(heldDrafts(store.getState(), {})).toEqual({ kami: "maybe lost" });
    expect(f.sends()).toEqual([]);
  });
  it("a failed recovery stays marked and the explicit retry uses the same chat and row", async () => {
    const { f, a, chat } = await busy();
    f.setSteer("queued");
    await a.send("not lost");
    f.emit({ event: "steer.leftover", bot: "kami", unknown: true });
    await turn(f);
    const id = chat().items.find((i) => i.kind === "user")!.id;
    const plain = f.bridge.request;
    f.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      if (op === "chat.send") throw new Error("send failed");
      return plain(op as never, params as never);
    }) as typeof plain;
    await a.retryMessage("kami", id);
    await tick();
    expect(chat().items.find((i) => i.id === id)).toMatchObject({ error: "send failed" });
    f.bridge.request = plain;
    await a.retryMessage("kami", id);
    await tick();
    expect(f.sends()).toEqual(["not lost"]);
    expect(userTexts(chat())).toEqual(["not lost"]);
  });
  it("a receipt that beats the steer reply keeps the row in the FIFO; the late reply never marks it unknown", async () => {
    const { f, a, chat } = await busy();
    let reply!: (v: unknown) => void;
    const plain = f.bridge.request;
    f.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      if (op === "chat.steer") {
        f.calls.push({ op, params });
        return new Promise<never>((res) => (reply = res as (v: unknown) => void));
      }
      return plain(op as never, params as never);
    }) as typeof plain;
    const sending = a.send("late reply");
    await tick();
    f.emit({ event: "steer.leftover", bot: "kami", steer_refs: f.refs(), text: "late reply" });
    f.emit({ event: "turn.end", bot: "kami", outcome: "done" });
    reply({ status: "queued" });
    await sending;
    for (let i = 0; i < 4; i++) await tick();
    f.bridge.request = plain;
    const row = chat().items.find((i) => i.kind === "user" && i.text === "late reply")!;
    expect(row).not.toHaveProperty("steerUnknown");
    expect(f.sends()).toEqual(["late reply"]);
  });
  it("does not jam the chat when an empty receipt beats the RPC answer", async () => {
    const { f, a, chat } = await busy();
    let reply!: (v: unknown) => void;
    const plain = f.bridge.request;
    f.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      if (op === "chat.steer") {
        f.calls.push({ op, params });
        return new Promise<unknown>(res => { reply = res; });
      }
      return plain(op as never, params as never);
    }) as typeof plain;
    const sending = a.send("ack still pending");
    await tick();
    f.emit({ event: "steer.leftover", bot: "kami", steer_refs: f.refs(), text: "" });
    await turn(f);
    reply({ status: "queued" });
    await sending;
    f.bridge.request = plain;
    expect(chat().steering).toBeFalsy();
    expect(chat().items.find(i => i.kind === "user" && i.text === "ack still pending")).toMatchObject({ steerUnknown: true });
    expect(f.sends()).toEqual([]);
    await a.send("next");
    expect(f.sends()).toEqual(["next"]);
  });

  it("accepted but unsettled steers survive an app reload as drafts", async () => {
    const { f, a, store } = await busy();
    f.setSteer("queued");
    await a.send("keep me");
    expect(heldDrafts(store.getState(), {})).toEqual({ kami: "keep me" });
    f.emit({ event: "steer.leftover", bot: "kami", text: "" });
    expect(heldDrafts(store.getState(), {})).toEqual({});
  });
});

describe("steer queue: FIFO", () => {
  it("holds messages typed during a turn and sends them one per turn end, in order", async () => {
    const { f, a, chat } = await busy();
    await a.send("first");
    await a.send("second");
    expect(f.sends()).toEqual([]);
    expect(chat().queue).toEqual(heldIds(chat()));
    expect(heldIds(chat())).toHaveLength(2);
    await turn(f);
    expect(f.sends()).toEqual(["first"]);
    // the second waits for the first's turn to start and end, not just for the turn.end
    await tick();
    expect(f.sends()).toEqual(["first"]);
    await start(f);
    expect(f.sends()).toEqual(["first"]);
    await turn(f);
    expect(f.sends()).toEqual(["first", "second"]);
    expect(chat().queue).toEqual([]);
    expect(heldIds(chat())).toEqual([]);
  });

  it("a message typed while the queue is not empty joins its end, even with no turn running", async () => {
    const { f, a } = await busy();
    await a.send("one");
    await turn(f); // "one" goes out; its turn has not started yet
    await a.send("two");
    expect(f.sends()).toEqual(["one"]);
    await start(f);
    await turn(f);
    expect(f.sends()).toEqual(["one", "two"]);
  });

  it("with no turn running a message goes out at once", async () => {
    const f = fake();
    const store = createStore(f.bridge, { now: () => T0 });
    await store.actions.init();
    await store.actions.send("hi");
    expect(f.sends()).toEqual(["hi"]);
    expect(store.getState().chats.kami.queue ?? []).toEqual([]);
  });
});

describe("steer queue: queueSteer", () => {
  it("Steer: one chat.steer; taken, the row leaves the queue as Steered and is never sent", async () => {
    const { f, a, chat } = await busy();
    await a.send("also check the logs"); // refused at once: it waits
    const [id] = heldIds(chat());
    f.setSteer("queued");
    await a.queueSteer(id);
    expect(f.calls.filter((c) => c.op === "chat.steer").map((c) => c.params)).toEqual([
      { bot: "kami", steer_ref: expect.stringMatching(/^[a-f0-9]{32}\.[1-9][0-9]*$/), text: "also check the logs" },
      { bot: "kami", steer_ref: expect.stringMatching(/^[a-f0-9]{32}\.[1-9][0-9]*$/), text: "also check the logs" },
    ]);
    const row = chat().items.find((i) => i.id === id)!;
    expect(row).toMatchObject({ kind: "user", steered: true });
    expect("held" in row && row.held).toBeFalsy();
    expect(chat().queue).toEqual([]);
    await turn(f);
    expect(f.sends()).toEqual([]);
  });

  it("Steer rejected (or failed): sent normally, first, after the turn", async () => {
    for (const mode of ["rejected", "throw"] as const) {
      const { f, a, chat } = await busy();
      f.setSteer(mode);
      await a.send("x"); // refused at once: it waits, and "y" waits behind it without a steer of its own
      await a.send("y");
      expect(f.count("chat.steer")).toBe(1);
      const [, y] = heldIds(chat());
      await a.queueSteer(y);
      expect(f.count("chat.steer")).toBe(2);
      expect(f.sends()).toEqual([]);
      expect(chat().items.find((i) => i.id === y)).toMatchObject({ held: true });
      expect(chat().queue![0]).toBe(y);
      await turn(f);
      expect(f.sends()).toEqual(["y"]);
    }
  });

  it("Steer after the turn already ended: no chat.steer, it goes out as a normal message", async () => {
    const { f, a, chat } = await busy();
    await a.send("late");
    await a.send("later");
    await turn(f); // "late" goes out; "later" waits for its turn
    const [later] = heldIds(chat());
    expect(f.count("chat.steer")).toBe(1); // "late", refused when it was typed
    await a.queueSteer(later);
    expect(f.count("chat.steer")).toBe(1);
    await start(f);
    await turn(f);
    expect(f.sends()).toEqual(["late", "later"]);
  });

});

describe("steer queue: order and exactly-once", () => {
  it("Stop keeps the waiting messages; they go out after the stopped turn", async () => {
    const { f, a, chat } = await busy();
    await a.send("wait for me");
    await a.interrupt();
    expect(f.count("chat.interrupt")).toBe(1);
    expect(heldIds(chat())).toHaveLength(1);
    await turn(f, "interrupted");
    expect(f.sends()).toEqual(["wait for me"]);
  });

  it("reconnect: nothing goes out while the bridge is away; after the chat is read again, once", async () => {
    const { f, a, chat } = await busy();
    await a.send("survive");
    f.status("closed"); // the lost turn ends as interrupted, but omher does not know what Hermes runs
    await tick();
    expect(chat().turn).toBeNull();
    expect(f.sends()).toEqual([]);
    f.setRunning(true);
    f.status("open"); // resync: chat.open says a turn still runs
    for (let i = 0; i < 5; i++) await tick();
    expect(f.sends()).toEqual([]);
    expect(chat().turn).not.toBeNull();
    await turn(f);
    expect(f.sends()).toEqual(["survive"]);
    f.status("closed");
    f.setRunning(false);
    f.status("open");
    for (let i = 0; i < 5; i++) await tick();
    expect(f.sends()).toEqual(["survive"]);
  });

  it("a bot switch: kami's held message still goes to kami when its turn ends", async () => {
    const { f, a } = await busy();
    await a.send("for kami");
    await a.selectBot("friren");
    await turn(f);
    expect(f.calls.filter((c) => c.op === "chat.send").map((c) => c.params)).toEqual([{ bot: "kami", text: "for kami", queued: true }]);
  });

  it("a send that fails is marked, and the next one still goes out", async () => {
    const { f, a, chat } = await busy();
    const plain = f.bridge.request;
    let fails = 1;
    f.bridge.request = (async (op: string, p: Record<string, unknown>) => {
      if (op === "chat.send" && fails-- > 0) {
        f.calls.push({ op, params: p });
        throw { code: "bot_offline", message: "gone" };
      }
      return (plain as (o: string, p: Record<string, unknown>) => Promise<unknown>)(op, p);
    }) as BridgeLike["request"];
    await a.send("a");
    await a.send("b");
    await turn(f);
    expect(chat().items.find((i) => i.kind === "user" && i.text === "a")).toMatchObject({ error: "gone" });
    expect(f.sends()).toEqual(["a", "b"]);
  });
});

describe("reduceQueue (pure)", () => {
  const base = (): AppState => {
    let s = reduce(initialState(), { type: "local.user", bot: "kami", id: "a", text: "a", now: T0, held: true });
    s = reduce(s, { type: "local.user", bot: "kami", id: "b", text: "b", now: T0 + 1, held: true });
    return s;
  };
  it("take moves the head to the end, unheld, and waits for its turn", () => {
    const c = reduceQueue(base().chats.kami, { type: "queue.take", bot: "kami", id: "a", now: T0 + 5000 });
    expect(c.queue).toEqual(["b"]);
    expect(c.pendingTurn).toBe("a");
    expect(c.items.map((i) => i.id)).toEqual(["b", "a"]);
    expect(c.items[1]).not.toHaveProperty("held");
  });
  it("front, steered and a stale take", () => {
    const c0 = base().chats.kami;
    expect(reduceQueue(c0, { type: "queue.front", bot: "kami", id: "b" }).queue).toEqual(["b", "a"]);
    expect(reduceQueue(c0, { type: "queue.steered", bot: "kami", id: "b", ok: false, now: T0 }).queue).toEqual(["b", "a"]);
    const ok = reduceQueue(c0, { type: "queue.steered", bot: "kami", id: "a", ok: true, now: T0 + 9 });
    expect(ok.queue).toEqual(["b"]);
    expect(ok.items.find((i) => i.id === "a")).toMatchObject({ steered: true });
    // a row no longer in the queue is never taken twice
    const once = reduceQueue(c0, { type: "queue.take", bot: "kami", id: "a", now: T0 });
    expect(reduceQueue(once, { type: "queue.take", bot: "kami", id: "a", now: T0 })).toBe(once);
  });
  it("a message held before any answer shows still reads under that answer", () => {
    const ev = (e: Record<string, unknown>) => ({ bot: "kami", ...e }) as BridgeEvent;
    let s = reduce(initialState(), { type: "local.user", bot: "kami", id: "q", text: "q", now: T0 });
    s = reduce(s, { type: "event", ev: ev({ event: "turn.start" }), now: T0 + 100 });
    s = reduce(s, { type: "local.user", bot: "kami", id: "h", text: "held", now: T0 + 200, held: true });
    for (const e of [ev({ event: "message", id: "a1", text: "Done." }), ev({ event: "turn.end", outcome: "done" })]) s = reduce(s, { type: "event", ev: e, now: T0 + 300 });
    expect(s.chats.kami.items.flatMap((i) => (i.kind === "user" || i.kind === "assistant" ? [i.text] : []))).toEqual(["q", "Done.", "held"]);
  });
  it("with the answer showing: held messages read under it; one steered in moves above it", () => {
    const ev = (e: Record<string, unknown>) => ({ bot: "kami", ...e }) as BridgeEvent;
    const order = (st: AppState) =>
      st.chats.kami.items.flatMap((i) => (i.kind === "user" || i.kind === "assistant" ? [`${i.kind}:${i.text}`] : []));
    let s = reduce(initialState(), { type: "local.user", bot: "kami", id: "q", text: "q", now: T0 });
    for (const e of [ev({ event: "turn.start" }), ev({ event: "delta", text: "Line one.\n" })]) s = reduce(s, { type: "event", ev: e, now: T0 + 100 });
    s = reduce(s, { type: "local.user", bot: "kami", id: "w", text: "wait", now: T0 + 200, held: true });
    s = reduce(s, { type: "local.user", bot: "kami", id: "x", text: "steer", now: T0 + 300, held: true });
    expect(s.chats.kami.turn?.before).toBe("w");
    // steer "w" in: it joined the running turn, so the answer is no longer kept above it
    s = touch(s, reduceQueue(s.chats.kami, { type: "queue.steered", bot: "kami", id: "w", ok: true, now: T0 + 400 }));
    expect(s.chats.kami.turn?.before).toBe("x");
    for (const e of [ev({ event: "message", id: "a1", text: "Line one." }), ev({ event: "turn.end", outcome: "done" })]) s = reduce(s, { type: "event", ev: e, now: T0 + 500 });
    // q, then "wait" (steered into this turn), the answer, and "steer" still waiting under it for the next turn
    expect(order(s)).toEqual(["user:q", "user:wait", "assistant:Line one.", "user:steer"]);
  });
  it("reopens a completed answer above mobile holds, preserving distinct attempts and the retry state", () => {
    let s = initialState();
    for (const id of ["lost", "next"]) {
      s = reduce(s, { type: "local.user", bot: "kami", id, text: "같은 요청", now: T0, held: true, sendHistoryId: "h" });
    }
    s = touch(s, reduceQueue(s.chats.kami, { type: "queue.steered", bot: "kami", id: "lost", ok: false, unknown: true, now: T0 + 1 }));
    // A server copy with the same words could be another phone's. It cannot
    // confirm our local attempt or put that attempt back on the send queue.
    const messages = [
      { id: "server", role: "user" as const, text: "같은 요청", ts: T0 / 1000 + 1 },
      { id: "done", role: "assistant" as const, text: "답변", ts: T0 / 1000 + 2 },
    ];
    for (let n = 0; n < 2; n++) {
      s = reduce(s, { type: "chat.opened", bot: "kami", now: T0 + 3000 + n,
        res: { session_id: "s", history_id: "h", guarded_send: true, messages, running: false, model: "", provider: "", reasoning: "" } });
      const chat = s.chats.kami;
      expect(chat.items.map(i => i.id)).toEqual(["server", "done", "lost", "next"]);
      expect(chat.items[2]).toMatchObject({ held: true, steerUnknown: true });
      expect(chat.queue).toEqual(["next"]);
    }
  });
  it("a held row survives a chat re-read; an idle send stops holding the queue", () => {
    let s = base();
    s = reduce(s, { type: "chat.opened", bot: "kami", res: { session_id: "s", messages: [], running: false, model: "", provider: "", reasoning: "" }, now: T0 + 10 });
    expect(s.chats.kami.queue).toEqual(["a", "b"]);
    expect(s.chats.kami.items.map((i) => i.id)).toEqual(["a", "b"]);
    const c = { ...s.chats.kami, pendingTurn: "x" };
    expect(reduceQueue(c, { type: "queue.idle", bot: "kami", id: "x" }).pendingTurn).toBeNull();
    expect(reduceQueue(c, { type: "queue.idle", bot: "kami", id: "y" }).pendingTurn).toBe("x");
  });
});

describe("steer queue: review fixes", () => {
  it("R2: a steer with no answer (disconnect, bot offline, timeout, internal) or an uncertain one is never sent again on its own", async () => {
    for (const mode of ["disconnected", "bot_offline", "timeout", "internal", "uncertain"] as const) {
      const { f, a, chat } = await busy();
      await a.send("also check the docs");
      await a.send("next");
      f.setSteer(mode);
      const [id] = heldIds(chat());
      await a.queueSteer(id);
      expect(f.count("chat.steer"), mode).toBe(2);
      const row = chat().items.find((i) => i.id === id)!;
      expect(row, mode).toMatchObject({ steerUnknown: true });
      expect(chat().queue, mode).not.toContain(id);
      await turn(f);
      await start(f);
      await turn(f);
      // only "next" went out; the unknown one waits for the person
      expect(f.sends(), mode).toEqual(["next"]);
    }
  });

  it("M2: a held message goes out queued", async () => {
    const { f, a, chat } = await busy();
    await a.send("one");
    await turn(f);
    expect(f.calls.filter((c) => c.op === "chat.send").map((c) => c.params.queued)).toEqual([true]);
    expect(chat().queue).toEqual([]);
  });

  it("M3: Stop before the turn read a steered message: it is marked not used, never lost or resent", async () => {
    {
      const { f, a, chat } = await busy();
      await a.send("A");
      await a.send("B");
      const [A] = heldIds(chat());
      f.setSteer("queued");
      await a.queueSteer(A);
      expect(chat().items.find((i) => i.id === A)).toMatchObject({ steered: true });
      await a.interrupt();
      await turn(f, "interrupted");
      const row = chat().items.find((i) => i.id === A)!;
      expect(row).toMatchObject({ steerUnknown: true, steerUnused: true });
      expect(row).not.toHaveProperty("steered");
      expect(f.sends()).toEqual(["B"]);
      // never sent again on its own
      await start(f);
      await turn(f);
      expect(f.sends()).toEqual(["B"]);
    }
  });

  it("M3: a steered message the turn already read (a tool step ended) stays Steered after a Stop", async () => {
    const { f, a, chat } = await busy();
    await a.send("A");
    const [A] = heldIds(chat());
    f.setSteer("queued");
    await a.queueSteer(A);
    f.emit({ event: "tool.start", bot: "kami", tool_id: "t1", name: "read", detail: "" } as BridgeEvent);
    f.emit({ event: "tool.end", bot: "kami", tool_id: "t1", ok: true } as BridgeEvent);
    await a.interrupt();
    await turn(f, "interrupted");
    expect(chat().items.find((i) => i.id === A)).toMatchObject({ steered: true });
    expect(chat().items.find((i) => i.id === A)).not.toHaveProperty("steerUnknown");
    expect(f.sends()).toEqual([]);
  });

  it("a reconnect whose bots.list failed: the next bots.list success reads the chat again and the queue moves", async () => {
    const { f, a, chat } = await busy();
    await a.send("stuck?");
    f.setBotsFail(true);
    f.status("closed");
    f.status("open");
    for (let i = 0; i < 5; i++) await tick();
    expect(chat().stale).toBe(true);
    expect(f.sends()).toEqual([]);
    f.setBotsFail(false);
    f.emit({ event: "bots.update" } as BridgeEvent);
    for (let i = 0; i < 6; i++) await tick();
    expect(chat().stale).toBe(false);
    expect(f.sends()).toEqual(["stuck?"]);
  });

  it("keeps a typed draft's indentation, blank lines and trailing spaces below held messages", async () => {
    const { a, store } = await busy();
    await a.send("queued");
    const typed = "  keep indentation\n\n  ";
    const drafts = heldDrafts(store.getState(), { kami: typed });
    expect(drafts.kami).toBe("queued\n" + typed);
    expect(stripSavedHeldFromDrafts(drafts, { kami: [{ text: "queued", wire: "queued", tsMs: T0 }] }).kami).toBe(typed);
  });

  it("B2: a reload saves held messages (and unknown steers) into their chat's draft, in order, above what was typed", async () => {
    const { f, a, store } = await busy();
    await a.send("first held");
    await a.send("second held");
    f.setSteer("disconnected");
    await a.send("maybe steered");
    await a.queueSteer(store.getState().chats.kami.queue![2]);
    const drafts = heldDrafts(store.getState(), { kami: "typing this", friren: "other" });
    expect(drafts).toEqual({ kami: "first held\nsecond held\nmaybe steered\ntyping this", friren: "other" });
    expect(heldDrafts(store.getState(), {})).toEqual({ kami: "first held\nsecond held\nmaybe steered" });
  });
});

function stubSessionStorage() {
  const map = new Map<string, string>();
  const storage = {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, String(v));
    },
  } satisfies Storage;
  const prev = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", { value: storage, configurable: true, writable: true });
  return {
    storage,
    restore() {
      if (prev) Object.defineProperty(globalThis, "sessionStorage", prev);
      else delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
    },
  };
}

describe("reload persistence via sessionStorage[HELD_QUEUE_KEY]", () => {
  let cleanup: (() => void) | null = null;
  afterEach(() => {
    cleanup?.();
    cleanup = null;
  });

  const busyPersisted = async (historyId?: string) => {
    const f = fake(true, historyId);
    f.setSteer("rejected");
    let clock = T0;
    const store = createStore(f.bridge, { now: () => (clock += 10), heldQueue: sessionHeldQueueStorage });
    await store.actions.init();
    f.emit({ event: "turn.start", bot: "kami" });
    return { f, store, a: store.actions, chat: () => store.getState().chats.kami };
  };

  it("reserves space for an unsettled steer and refuses a new hold without losing its reply or files", async () => {
    cleanup = stubSessionStorage().restore;
    const { f, a, store, chat } = await busyPersisted();
    f.setSteer("queued");
    await a.send("possibly delivered");
    await tick();
    f.emit({ event: "message", bot: "kami", id: "m", text: "not a receipt" });
    const rows = Array.from({ length: 19 }, (_, i) => "/wait " + i);
    for (const text of rows) await a.send(text);
    await a.send("/status");
    expect(f.count("chat.command")).toBe(1);
    const reply = { session_id: "s-friren", source: "telegram", place: "another place", kind: "thread" } as const;
    a.setReplyTo(reply, "kami");
    await expect(a.send("one too many")).rejects.toThrow(/queue/i);
    await expect(a.sendWithFiles("extra file", [
      { name: "a.png", size: 10, kind: "image", attach: "image", url: null, read: async () => "AA==" },
    ])).rejects.toThrow(/queue/i);
    expect(store.getState().replyTo.kami).toEqual(reply);
    expect(f.count("chat.attach")).toBe(0);
    expect(f.count("chat.steer")).toBe(1);
    expect(f.sends()).toEqual([]);
    expect(readSavedHeldQueues().kami.map(item => item.text)).toEqual(rows);
    expect(heldIds(chat())).toHaveLength(19);
    expect(heldDrafts(store.getState(), { friren: "other" })).toEqual({
      kami: [...rows, "possibly delivered"].join("\n"), friren: "other",
    });
  });

  it("keeps a failed retry manual when the reload queue is full", async () => {
    cleanup = stubSessionStorage().restore;
    const { f, a, store, chat } = await busyPersisted();
    f.setSteer("uncertain");
    await a.send("unconfirmed");
    await tick();
    const id = chat().items.find(row => row.kind === "user")!.id;
    for (let i = 0; i < 20; i++) await a.send("/wait " + i);
    await a.retryMessage("kami", id);
    expect(chat().queue).toHaveLength(20);
    expect(store.getState().lastError).toMatch(/queue/i);
    expect(chat().items.find(row => row.id === id)).toMatchObject({ steerUnknown: true });
    expect(f.sends()).toEqual([]);
    expect(f.count("chat.steer")).toBe(1);
  });

  it.each(["send", "steer"] as const)("requires a successful queue update before a %s can be submitted", async mode => {
    const ss = stubSessionStorage();
    cleanup = ss.restore;
    const { f, a, chat, store } = await busyPersisted("before");
    const text = "send once";
    await a.send(text, "before");
    await tick();
    const [id] = heldIds(chat());
    expect(readSavedHeldQueues().kami).toHaveLength(1);
    const remove = ss.storage.removeItem;
    let failures = 0;
    ss.storage.removeItem = key => {
      if (key === HELD_QUEUE_KEY && failures === 0) {
        failures++;
        throw new Error("storage unavailable");
      }
      remove(key);
    };
    f.calls.length = 0;
    if (mode === "send") await turn(f);
    else await a.queueSteer(id, "kami");
    expect(failures).toBe(1);
    expect(f.sends()).toEqual([]);
    expect(f.count("chat.steer")).toBe(0);
    expect(heldDrafts(store.getState(), {})).toEqual({ kami: text });
    expect(readSavedHeldQueues()).toEqual({});
    expect(chat().items.find(i => i.id === id)).toMatchObject({ error: expect.stringMatching(/queue/i) });
    const reopened = fake(true, "before");
    await createStore(reopened.bridge, { now: () => T0 + 5000, heldQueue: sessionHeldQueueStorage }).actions.init();
    await tick();
    expect(reopened.sends()).toEqual([]);
    expect(reopened.count("chat.steer")).toBe(0);
  });

  it.each(["send again", "token=" + "synthetic"])("retires only the direct message after its receipt (%s)", async text => {
    cleanup = stubSessionStorage().restore;
    const f = fake(true, "before");
    const store = createStore(f.bridge, { now: () => T0, heldQueue: sessionHeldQueueStorage });
    await store.actions.init();
    const request = f.bridge.request;
    let acknowledge!: () => void;
    f.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      if (op === "chat.send") await new Promise<void>(resolve => { acknowledge = resolve; });
      return request(op as never, params as never);
    }) as typeof request;
    const pending = store.actions.send(text, "before");
    await tick();
    const typed = { kami: "send again" };
    expect(heldDrafts(store.getState(), typed)).toEqual(text === typed.kami ? { kami: text + "\n" + text } : typed);
    expect(readSavedHeldQueues()).toEqual({});
    acknowledge();
    await pending;
    expect(heldDrafts(store.getState(), typed)).toEqual(typed);
    expect(f.sends()).toEqual([text]);
    store.dispose();
  });

  it("keeps a held send in the draft until a receipt arrives, even if the answer starts first", async () => {
    cleanup = stubSessionStorage().restore;
    const { f, a, store } = await busyPersisted("before");
    const text = "pending request";
    await a.send(text, "before");
    await tick();
    const request = f.bridge.request;
    let acknowledge!: () => void;
    f.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      if (op === "chat.send") await new Promise<void>(resolve => { acknowledge = resolve; });
      return request(op as never, params as never);
    }) as typeof request;
    await turn(f);
    expect(readSavedHeldQueues()).toEqual({});
    await start(f);
    expect(heldDrafts(store.getState(), { kami: "more" })).toEqual({ kami: text + "\nmore" });
    acknowledge();
    await tick();
    expect(heldDrafts(store.getState(), { kami: "more" })).toEqual({ kami: "more" });
    expect(f.sends()).toEqual([text]);
  });

  it("keeps only recoverable text when a browser cannot identify the navigation before another reload", async () => {
    cleanup = stubSessionStorage().restore;
    const { f, a } = await busyPersisted("before");
    f.setSteer("uncertain");
    await a.send("unconfirmed", "before");
    await tick();
    const text = "/review ordinary change";
    await a.send(text, "before");
    await a.send("/review " + ["token", "synthetic"].join("="), "before");
    expect(readSavedHeldQueues().kami).toMatchObject([{ text, target: expect.any(String) }]);

    vi.stubGlobal("window", { performance: { getEntriesByType: () => [] } });
    try {
      createStore(fake(true, "before").bridge, { heldQueue: sessionHeldQueueStorage });
    } finally {
      vi.unstubAllGlobals();
    }
    const again = fake(true, "before");
    const store = createStore(again.bridge, { now: () => T0 + 5000, heldQueue: sessionHeldQueueStorage });
    await store.actions.init();
    const chat = store.getState().chats.kami;
    expect(userTexts(chat)).toEqual([text]);
    expect(store.actions.heldMismatch("kami", heldIds(chat)[0])).toBe(true);
    expect(again.sends()).toEqual([]);
    expect(again.count("chat.steer")).toBe(0);
  });

  it("retains the phone's history guard on an explicit steer after reload", async () => {
    cleanup = stubSessionStorage().restore;
    const { a } = await busyPersisted("before");
    await a.send("held on my phone", "before");
    await tick();
    expect(readSavedHeldQueues().kami).toHaveLength(1);
    const f = fake(true, "before");
    f.setRunning(true);
    const store = createStore(f.bridge, { now: () => T0 + 5000, heldQueue: sessionHeldQueueStorage });
    await store.actions.init();
    const [id] = heldIds(store.getState().chats.kami);
    await store.actions.queueSteer(id, "kami");
    expect(f.calls.filter(c => c.op === "chat.steer").map(c => c.params)).toMatchObject([
      { text: "held on my phone", expected_session_id: "s-kami", expected_history_id: "before" },
    ]);
  });

  it("another phone's identical text is not a receipt for unsent mobile messages on reload", async () => {
    cleanup = stubSessionStorage().restore;
    const { a } = await busyPersisted("before");
    await a.send("계속", "before");
    await a.send("계속", "before");
    await tick();
    expect(readSavedHeldQueues().kami).toHaveLength(2);
    const f = fake(true, "before");
    const request = f.bridge.request;
    f.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      const result = await (request as (o: string, p: Record<string, unknown>) => Promise<object>)(op, params);
      return op === "chat.open" ? {
        ...result, messages: [{ id: "another-device", role: "user", text: "계속", ts: (T0 + 300) / 1000 }],
      } : result;
    }) as BridgeLike["request"];
    const store = createStore(f.bridge, { now: () => T0 + 5000, heldQueue: sessionHeldQueueStorage });
    await store.actions.init();
    const rows = heldIds(store.getState().chats.kami);
    expect(rows).toHaveLength(2);
    expect(f.sends()).toEqual([]);
    expect(readSavedHeldQueues().kami).toHaveLength(2);
    for (const id of rows) expect(store.actions.heldMismatch("kami", id)).toBe(true);
  });

  it("restores queued messages into the timeline across reload while turn is still running, then sends on turn.end without a phantom chime", async () => {
    const ss = stubSessionStorage();
    cleanup = ss.restore;

    const { a } = await busyPersisted();
    await a.send("queued before reload");
    const saved = readSavedHeldQueues();
    expect(saved.kami).toHaveLength(1);
    expect(saved.kami[0]).toMatchObject({ text: "queued before reload", wire: "queued before reload" });

    // Simulate page reload while the bot's turn is still running
    const f2 = fake(true);
    f2.setRunning(true);
    let clock = T0 + 5_000;
    const chimes: string[] = [];
    const store2 = createStore(f2.bridge, {
      now: () => (clock += 10),
      heldQueue: sessionHeldQueueStorage,
      onAction: (act, st) =>
        soundOf(act, st, {
          offer: (s: string) => {
            chimes.push(s);
            return true;
          },
          opened: () => {},
          settle: () => {},
          unsettle: () => {},
        } as unknown as Parameters<typeof soundOf>[2]),
    });
    await store2.actions.init();

    const chat2 = store2.getState().chats.kami;
    expect(heldIds(chat2)).toHaveLength(1);
    expect(userTexts(chat2)).toEqual(["queued before reload"]);
    expect(chat2.turn?.before).toBe(heldIds(chat2)[0]);
    expect(f2.sends()).toEqual([]);
    expect(chimes).toEqual([]); // silent restore: no spurious send chime

    // Turn ends -> restored item sends automatically and clears sessionStorage
    await turn(f2);
    expect(f2.sends()).toEqual(["queued before reload"]);
    expect(readSavedHeldQueues()).toEqual({});
    expect(ss.storage.getItem(HELD_QUEUE_KEY)).toBeNull();
  });

  it.each(["session", "history", "host", "legacy", "bad binding", "old bridge"])("keeps a %s mismatch for manual recovery without sending it", async (change) => {
    const ss = stubSessionStorage();
    cleanup = ss.restore;
    const { a } = await busyPersisted(change === "history" ? "before" : undefined);
    await a.send("unsubmitted text");
    const saved = JSON.parse(ss.storage.getItem(HELD_QUEUE_KEY)!);
    if (change === "legacy") {
      const { text, wire, tsMs } = saved.kami[0];
      saved.kami = [{ text, wire, tsMs }];
    }
    if (change === "bad binding") saved.kami[0].target = 1;
    ss.storage.setItem(HELD_QUEUE_KEY, JSON.stringify(saved));
    const f = fake(true);
    const orig = f.bridge.request;
    f.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      const res = await (orig as (o: string, p: Record<string, unknown>) => Promise<Record<string, unknown>>)(op, params);
      if (op === "chat.open" && change === "old bridge") return { ...res, guarded_send: false };
      if (op === "chat.open" && change === "session") return { ...res, session_id: "different" };
      if (op === "chat.open" && change === "history") return { ...res, history_id: "after" };
      if (op === "bots.list" && change === "host") {
        return { bots: (res.bots as object[]).map(b => ({ ...b, host: { peer: "p", host: "other" } })) };
      }
      return res;
    }) as BridgeLike["request"];
    const store = createStore(f.bridge, { now: () => T0 + 5000, heldQueue: sessionHeldQueueStorage });
    await store.actions.init();
    await tick();
    expect(f.sends()).toEqual([]);
    const [id] = heldIds(store.getState().chats.kami);
    expect(id).toBeTruthy();
    expect(readSavedHeldQueues().kami[0].text).toBe("unsubmitted text");
    await start(f);
    await store.actions.queueSteer(id, "kami");
    await turn(f);
    expect(f.count("chat.steer")).toBe(0);
    expect(f.sends()).toEqual([]);
    expect(store.actions.heldMismatch("kami", id)).toBe(true);
    store.actions.unqueueChanged("kami", id);
    expect(heldIds(store.getState().chats.kami)).toEqual([]);
    expect(userTexts(store.getState().chats.kami)).toEqual(["unsubmitted text"]);
    expect(readSavedHeldQueues()).toEqual({});
    await store.actions.retryMessage("kami", id);
    expect(f.sends()).toEqual([]);
  });

  it("preserves a long queued message across reload, including its final instruction", async () => {
    const ss = stubSessionStorage();
    cleanup = ss.restore;
    const { a } = await busyPersisted();
    const text = "가".repeat(19_999) + "🙂 final instruction";
    await a.send(text);
    expect(readSavedHeldQueues().kami[0].wire.length).toBe(text.length);
    const f = fake(true);
    await createStore(f.bridge, { now: () => T0 + 5000, heldQueue: sessionHeldQueueStorage }).actions.init();
    expect(f.sends()).toEqual([text]);
  });

  it("flushes multiple restored queued messages in FIFO order when the turn already finished during reload", async () => {
    const ss = stubSessionStorage();
    cleanup = ss.restore;

    const { a } = await busyPersisted();
    await a.send("first queued");
    await a.send("second queued");
    expect(readSavedHeldQueues().kami).toHaveLength(2);

    const f2 = fake(true);
    f2.setRunning(false);
    let clock = T0 + 5_000;
    const store2 = createStore(f2.bridge, { now: () => (clock += 10), heldQueue: sessionHeldQueueStorage });
    await store2.actions.init();
    await tick();

    // First goes out immediately; second waits behind its pendingTurn until turn.start/turn.end
    expect(f2.sends()).toEqual(["first queued"]);
    expect(readSavedHeldQueues().kami?.map((x) => x.text)).toEqual(["second queued"]);

    await start(f2);
    await turn(f2);
    expect(f2.sends()).toEqual(["first queued", "second queued"]);
    expect(readSavedHeldQueues()).toEqual({});
  });

  it("skips restoring an item if the server transcript already contains it, and clears sessionStorage", async () => {
    const ss = stubSessionStorage();
    cleanup = ss.restore;

    const { a } = await busyPersisted();
    await a.send("already delivered");
    expect(readSavedHeldQueues().kami).toHaveLength(1);

    const f2 = fake(true);
    const origReq = f2.bridge.request;
    f2.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      if (op === "chat.open") {
        return {
          session_id: "s-kami", guarded_send: true,
          messages: [{ id: "m-1", role: "user", text: "already delivered", ts: (T0 + 50) / 1000 }],
          running: true,
          model: "m",
          provider: "p",
          reasoning: "high",
        };
      }
      return (origReq as (o: string, p: Record<string, unknown>) => Promise<unknown>)(op, params);
    }) as BridgeLike["request"];

    const store2 = createStore(f2.bridge, { now: () => T0 + 5_000, heldQueue: sessionHeldQueueStorage });
    await store2.actions.init();

    expect(heldIds(store2.getState().chats.kami)).toEqual([]);
    expect(userTexts(store2.getState().chats.kami)).toEqual(["already delivered"]);
    expect(readSavedHeldQueues()).toEqual({});
  });

  const makeThreadBridge = (running: boolean, messages: { id: string; role: string; text: string; ts: number }[] = []) => {
    const f = fake(true);
    const orig = f.bridge.request;
    f.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      if (op === "thread.list") {
        return { threads: [{ thread: "t-1", title: "Work", last: T0 / 1000, running }] };
      }
      if (op === "thread.open") {
        return { thread: "t-1", messages, running, model: "m", provider: "p", reasoning: "high" };
      }
      return (orig as (o: string, p: Record<string, unknown>) => Promise<unknown>)(op, params);
    }) as BridgeLike["request"];
    return f;
  };

  it("restores queued messages inside a thread (fold:<bot>:<thread>) across reload", async () => {
    const ss = stubSessionStorage();
    cleanup = ss.restore;

    const f1 = makeThreadBridge(true);
    f1.setSteer("rejected");
    const store1 = createStore(f1.bridge, { now: () => T0, heldQueue: sessionHeldQueueStorage });
    await store1.actions.init();
    await store1.actions.loadThreads("kami");
    await store1.actions.openThread("kami", "t-1");
    await store1.actions.threadSend("kami", "t-1", "thread follow-up");
    await tick();

    expect(readSavedHeldQueues()["fold:kami:t-1"]?.map((x) => x.text)).toEqual(["thread follow-up"]);

    // Reload while thread is still running: loadThreads automatically restores the thread queue
    const f2 = makeThreadBridge(true);
    const store2 = createStore(f2.bridge, { now: () => T0 + 5_000, heldQueue: sessionHeldQueueStorage });
    await store2.actions.init();
    for (let i = 0; i < 4; i++) await tick();

    const tc = store2.getState().chats["fold:kami:t-1"];
    expect(tc).toBeDefined();
    expect(heldIds(tc)).toHaveLength(1);
    expect(userTexts(tc)).toEqual(["thread follow-up"]);

    f2.emit({ event: "turn.end", bot: "kami", session: "t-1", outcome: "done" });
    await tick();
    await tick();
    expect(f2.calls.filter((c) => c.op === "chat.send" && c.params.session === "t-1").map((c) => c.params.text)).toEqual(["thread follow-up"]);
    expect(readSavedHeldQueues()).toEqual({});
  });

  it("one matching thread message cannot confirm two pending requests after reload", async () => {
    cleanup = stubSessionStorage().restore;
    const f = makeThreadBridge(true);
    f.setSteer("rejected");
    const a = createStore(f.bridge, { now: () => T0, heldQueue: sessionHeldQueueStorage }).actions;
    await a.init();
    await a.loadThreads("kami");
    await a.openThread("kami", "t-1");
    const key = "fold:kami:t-1";
    const text = "계속해 줘";
    for (let i = 0; i < 2; i++) {
      await a.threadSend("kami", "t-1", text);
      await tick();
    }
    expect(readSavedHeldQueues()[key]).toHaveLength(2);
    for (const again of [false, true]) {
      const other = makeThreadBridge(false, again ? [] : [{ id: "another", role: "user", text, ts: T0 / 1000 + 1 }]);
      const store = createStore(other.bridge, { now: () => T0 + 5000, heldQueue: sessionHeldQueueStorage });
      await store.actions.init();
      for (let i = 0; i < 4; i++) await tick();
      const rows = heldIds(store.getState().chats[key]);
      expect(rows).toHaveLength(2);
      expect(other.sends()).toEqual([]);
      expect(readSavedHeldQueues()[key]?.map(r => r.guard)).toEqual(["review", "review"]);
      for (const id of rows) expect(store.actions.heldMismatch(key, id)).toBe(true);
    }
  });

  it("removes a waiting row from automatic reload before even a manual steer can reach the bridge", async () => {
    cleanup = stubSessionStorage().restore;
    const { f, a, chat, store } = await busyPersisted();
    await a.send("manual");
    expect(readSavedHeldQueues().kami).toHaveLength(1);
    let atDispatch;
    const request = f.bridge.request;
    f.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      if (op === "chat.steer") {
        atDispatch = readSavedHeldQueues();
        throw new Error("receipt unavailable");
      }
      return request(op as never, params as never);
    }) as typeof request;
    await a.queueSteer(heldIds(chat())[0]);
    expect(atDispatch).toEqual({});
    expect(readSavedHeldQueues()).toEqual({});
    expect(heldDrafts(store.getState(), {})).toEqual({ kami: "manual" });
  });

  it("does not persist file-bearing held items to sessionStorage (they fall back to heldDrafts)", async () => {
    const ss = stubSessionStorage();
    cleanup = ss.restore;

    const { a, chat } = await busyPersisted();
    await a.sendWithFiles("with photo", [{ name: "a.png", size: 10, kind: "image", attach: "image", url: null, read: async () => "AA==" }]);
    expect(heldIds(chat())).toHaveLength(1);
    expect(readSavedHeldQueues()).toEqual({});
  });

  it("keeps a repeated line inside its file caption when a text row returns to the queue", async () => {
    cleanup = stubSessionStorage().restore;
    const { a, store } = await busyPersisted();
    const caption = "앞\n검토\n뒤";
    await a.sendWithFiles(caption, [{ name: "a.png", size: 10, kind: "image", attach: "image", url: null, read: async () => "AA==" }]);
    await a.send("검토");
    const offsets = new Map<string, Record<string, number>>();
    const drafts = store.resumeDrafts({ kami: "초안" }, offsets);
    expect(drafts).toEqual({ kami: caption + "\n검토\n초안" });
    const saved = readSavedHeldQueues();
    expect(saved.kami.map(item => item.text)).toEqual(["검토"]);
    expect(stripSavedHeldFromDrafts(drafts, saved, offsets)).toEqual({ kami: caption + "\n초안" });
    const elsewhere = { kami: "바뀐 초안\n검토\n다음 줄" };
    expect(stripSavedHeldFromDrafts(elsewhere, saved, new Map())).toEqual(elsewhere);
    expect(stripSavedHeldFromDrafts({ kami: caption }, saved, offsets)).toEqual({ kami: caption });
  });

  it("restores identical multiline rows around attachments without consuming a matching typed draft", async () => {
    cleanup = stubSessionStorage().restore;
    const { a, store } = await busyPersisted();
    const text = "검토\n🙂";
    const file = { name: "a.png", size: 10, kind: "image", attach: "image", url: null, read: async () => "AA==" } as const;
    await a.sendWithFiles("앞\n" + text + "\n뒤", [file]);
    await a.send(text);
    await a.sendWithFiles("token=" + "synthetic", [file]);
    await a.sendWithFiles("다음\n" + text + "\n끝", [file]);
    await a.send(text);
    const offsets = new Map<string, Record<string, number>>();
    const drafts = store.resumeDrafts({ kami: text }, offsets);
    const saved = readSavedHeldQueues();
    expect(saved.kami.map(item => item.text)).toEqual([text, text]);
    expect(stripSavedHeldFromDrafts(drafts, saved, offsets)).toEqual({ kami: "앞\n검토\n🙂\n뒤\n다음\n검토\n🙂\n끝\n검토\n🙂" });
    // The first request may have left after the last complete snapshot.
    const remaining = { kami: saved.kami.slice(1) };
    expect(stripSavedHeldFromDrafts(drafts, remaining, offsets)).toEqual({
      kami: "앞\n검토\n🙂\n뒤\n검토\n🙂\n다음\n검토\n🙂\n끝\n검토\n🙂",
    });
  });

  it("keeps the typed copy through another reload before the chat opens", async () => {
    cleanup = stubSessionStorage().restore;
    const { a } = await busyPersisted();
    await a.send("/wait 검토");
    const next = createStore(fake(true).bridge, { heldQueue: sessionHeldQueueStorage });
    const typed = { kami: "/wait 검토\n  \n마지막" };
    const offsets = new Map<string, Record<string, number>>();
    const drafts = next.resumeDrafts(typed, offsets);
    expect(drafts).toEqual({ kami: "/wait 검토\n/wait 검토\n  \n마지막" });
    expect(stripSavedHeldFromDrafts(drafts, readSavedHeldQueues(), offsets)).toEqual(typed);
    next.dispose();
  });

  it("does not falsely dedupe a legitimate repeated message queued after an identical prompt started the turn", async () => {
    const ss = stubSessionStorage();
    cleanup = ss.restore;

    const f1 = fake(true);
    f1.setSteer("rejected");
    const orig1 = f1.bridge.request;
    f1.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      if (op === "chat.open") {
        return {
          session_id: "s-kami", guarded_send: true,
          messages: [{ id: "m-turn1", role: "user", text: "continue", ts: T0 / 1000 }],
          running: true,
          model: "m",
          provider: "p",
          reasoning: "high",
        };
      }
      return (orig1 as (o: string, p: Record<string, unknown>) => Promise<unknown>)(op, params);
    }) as BridgeLike["request"];

    // User queues "continue" 10 seconds after Turn 1's identical "continue" prompt
    const store1 = createStore(f1.bridge, { now: () => T0 + 10_000, heldQueue: sessionHeldQueueStorage });
    await store1.actions.init();
    await store1.actions.send("continue");
    await tick();
    expect(readSavedHeldQueues().kami?.[0]).toMatchObject({ text: "continue", afterId: "m-turn1" });

    // Reload while Turn 1 is still running: queued "continue" MUST survive (not deduped against m-turn1)
    const f2 = fake(true);
    const orig2 = f2.bridge.request;
    f2.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      if (op === "chat.open") {
        return {
          session_id: "s-kami", guarded_send: true,
          messages: [{ id: "m-turn1", role: "user", text: "continue", ts: T0 / 1000 }],
          running: true,
          model: "m",
          provider: "p",
          reasoning: "high",
        };
      }
      return (orig2 as (o: string, p: Record<string, unknown>) => Promise<unknown>)(op, params);
    }) as BridgeLike["request"];

    const store2 = createStore(f2.bridge, { now: () => T0 + 15_000, heldQueue: sessionHeldQueueStorage });
    await store2.actions.init();

    const chat2 = store2.getState().chats.kami;
    expect(heldIds(chat2)).toHaveLength(1);
    expect(userTexts(chat2)).toEqual(["continue", "continue"]);
    await turn(f2);
    expect(f2.sends()).toEqual(["continue"]);
  });

  it("batch-restores multi-item queues atomically without transiently wiping sessionStorage mid-restore", async () => {
    const ss = stubSessionStorage();
    cleanup = ss.restore;

    const { a } = await busyPersisted();
    await a.send("A");
    await a.send("B");

    const writes: Record<string, unknown>[] = [];
    const tracked = {
      read: sessionHeldQueueStorage.read,
      save: (next: Record<string, { text: string }[]>) => {
        writes.push(Object.fromEntries(Object.entries(next).map(([k, v]) => [k, v.map((x) => x.text)])));
        return sessionHeldQueueStorage.save(next as Parameters<typeof sessionHeldQueueStorage.save>[0]);
      },
    };

    const f2 = fake(true);
    f2.setRunning(false);
    const store2 = createStore(f2.bridge, { now: () => T0 + 5_000, heldQueue: tracked });
    await store2.actions.init();
    await tick();

    // First item A is taken and sent, while B remains saved — sessionStorage was NEVER transiently empty!
    expect(writes).toEqual([{ kami: ["B"] }]);
    expect(f2.sends()).toEqual(["A"]);
  });

  it("prunes orphaned saved queues for removed bots and archived threads, and opens offline non-selected bots with saved queues", async () => {
    const ss = stubSessionStorage();
    cleanup = ss.restore;

    ss.storage.setItem(
      HELD_QUEUE_KEY,
      JSON.stringify({
        ghost: [{ text: "orphan bot", wire: "orphan bot", tsMs: T0 }],
        "fold:kami:gone-thread": [{ text: "orphan thread", wire: "orphan thread", tsMs: T0 }],
        friren: [{ text: "for offline friren", wire: "for offline friren", tsMs: T0 }],
      }),
    );

    const f = fake(true);
    const orig = f.bridge.request;
    f.bridge.request = (async (op: string, params: Record<string, unknown>) => {
      if (op === "bots.list") {
        return {
          bots: [
            { name: "kami", display_name: "kami", is_default: true, model: "m", provider: "p", description: "", status: "online", running: false },
            { name: "friren", display_name: "friren", is_default: false, model: "m", provider: "p", description: "", status: "offline", running: false },
          ],
        };
      }
      if (op === "thread.list") {
        return { threads: [{ thread: "live-thread", title: "Live", last: T0 / 1000, running: false }] };
      }
      if (op === "chat.open" && params.bot === "friren") {
        return { session_id: "s-friren", messages: [], running: true, model: "m", provider: "p", reasoning: "high" };
      }
      return (orig as (o: string, p: Record<string, unknown>) => Promise<unknown>)(op, params);
    }) as BridgeLike["request"];

    const store = createStore(f.bridge, { now: () => T0 + 5_000, heldQueue: sessionHeldQueueStorage });
    await store.actions.init();
    await store.actions.loadThreads("kami");

    // ghost and fold:kami:gone-thread were pruned; offline friren was opened and its queue restored
    expect(Object.keys(readSavedHeldQueues())).toEqual(["friren"]);
    expect(heldIds(store.getState().chats.friren)).toHaveLength(1);
    expect(userTexts(store.getState().chats.friren)).toEqual(["for offline friren"]);
  });

  it("stripSavedHeldFromDrafts removes restored queue items (including mixed file+text queues) without stripping partial substrings", () => {
    const saved = {
      kami: [
        { text: "queued 1", wire: "queued 1", tsMs: T0 },
        { text: "queued 2", wire: "queued 2", tsMs: T0 + 1 },
      ],
      "fold:kami:t-1": [{ text: "only queued", wire: "only queued", tsMs: T0 }],
      mixed: [{ text: "text queued", wire: "text queued", tsMs: T0 }],
      partial: [{ text: "foo", wire: "foo", tsMs: T0 }],
    };
    expect(
      stripSavedHeldFromDrafts(
        {
          kami: "queued 1\nqueued 2\nstill typing",
          "fold:kami:t-1": "only queued",
          mixed: "file caption\ntext queued\nstill typing",
          partial: "foobar",
          friren: "unrelated draft",
        },
        saved,
      ),
    ).toEqual({
      kami: "still typing",
      mixed: "file caption\nstill typing",
      partial: "foobar",
      friren: "unrelated draft",
    });
    // Empty sessionStorage (full quit & reopen) keeps drafts intact
    expect(stripSavedHeldFromDrafts({ kami: "queued 1" }, {})).toEqual({ kami: "queued 1" });
    const repeated = [saved.kami[0], saved.kami[0]];
    expect(stripSavedHeldFromDrafts({ kami: "queued 1\nqueued 1\ntyped" }, { kami: repeated })).toEqual({ kami: "typed" });
  });
});

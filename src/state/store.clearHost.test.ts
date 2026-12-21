import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BridgeStatus } from "../lib/bridge";
import type { Bot, BridgeEvent, ChatOpenResult } from "../lib/protocol";
import { CHAT_READ_MS, createStore, folderKey, heldDrafts, type BridgeLike } from "./store";

const bot = "p:kami";
const thread = "th-1";
const profile = (host: string): Bot => ({
  name: bot, display_name: "Kami", is_default: true, status: "online",
  model: "m", provider: "p", description: "", running: false,
  host: { kind: "ssh", peer: "p", host, label: host },
});
const A = "a.example", B = "b.example";

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const flush = () => vi.advanceTimersByTimeAsync(0);

async function fixture(kind: "main" | "thread" = "main", paused = false) {
  let host = A;
  let listed = true;
  let threadVisible = true;
  let refusal: unknown;
  let archive: "ok" | "failure" | "mismatch" = "ok";
  let emit!: (e: BridgeEvent) => void;
  let status!: (s: BridgeStatus) => void;
  const key = kind === "main" ? bot : folderKey(bot, thread);
  const target = kind === "main" ? "chat.open" : "thread.open";
  const applied: string[] = [];
  const attempts: Record<string, unknown>[] = [];
  const starts: string[] = [];
  const replies: string[] = [];
  const holds = new Map<string, ReturnType<typeof gate>>();
  const cleared = new Set<string>();
  const discarded = new Set<string>();
  const bridge: BridgeLike = {
    connect: async () => status("open"),
    onAny: h => ((emit = h), () => {}),
    onStatus: h => ((status = h), () => {}),
    request: (async (op: string, params: Record<string, unknown>) => {
      const owner = host;
      const label = owner + "/" + op;
      starts.push(label);
      if (op === "chat.clear" || op === "chat.discard") attempts.push(params);
      if (params.expected_peer_host !== undefined && params.expected_peer_host !== owner) {
        throw { code: "changed", message: "peer changed" };
      }
      const pending = holds.get(op);
      if (pending) {
        holds.delete(op);
        await pending.wait;
      }
      replies.push(label);
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: listed ? [profile(owner)] : [] };
      if (op === "thread.list") return { threads: threadVisible && kind === "thread" ? [
        { thread, title: owner, cwd: "", started_at: 10, running: false, needs: false, message_count: 1 },
      ] : [] };
      if (op === "elsewhere.list") {
        if (owner !== host) throw { code: "bot_offline", message: "lost link" };
        return { sessions: [] };
      }
      if (op === "routines.list") return { routines: [] };
      if (op === "automations.list") return { automations: [] };
      if (op === "models.options") return { providers: [], current: { model: "m", provider: "p", reasoning: "" }, reasoning_levels: [] };
      if (params.bot !== bot) return {};
      if (op === "chat.open" || op === "thread.open") {
        const snapshot: ChatOpenResult = {
          session_id: op === "thread.open" ? thread : owner + "-main",
          guarded_send: true, clear_version: owner + "-view", model: "m", provider: "p", reasoning: "", running: false,
          lost: paused && !discarded.has(owner) ? [{ id: owner + "-lost", text: owner + "-paused" }] : [],
          messages: cleared.has(owner) ? [] : [{ id: owner + "-m", role: "assistant", text: owner, ts: owner === A ? 20 : 10 }],
        };
        return op === "thread.open" ? { ...snapshot, thread, cwd: "", title: owner } : snapshot;
      }
      if (op === "chat.attach") return { attachment_id: "attached" };
      if (op === "chat.send" && refusal) {
        const error = refusal;
        refusal = undefined;
        throw error;
      }
      if (op === "thread.remove") {
        if (archive === "failure") throw new Error("archive failed");
        return { thread: archive === "mismatch" ? "other" : thread, archived: true };
      }
      if (op === "chat.clear" || op === "chat.discard") {
        if (params.expected_session_id !== undefined && params.expected_session_id !== owner + "-main") {
          throw { code: "changed", message: "open original Bot Chat" };
        }
        applied.push(label);
        if (op === "chat.clear") { cleared.add(owner); return {}; }
        discarded.add(owner);
        return { discarded: 1 };
      }
      return {};
    }) as BridgeLike["request"],
  };
  const store = createStore(bridge, { now: () => 100_000 });
  await store.actions.init();
  if (kind === "thread") await store.actions.openThread(bot, thread);
  const chat = () => store.getState().chats[key];
  const texts = () => chat().items.flatMap(i => i.kind === "assistant" ? [i.text] : []);
  expect(texts()).toEqual([A]);
  starts.length = replies.length = 0;
  const block = (op: string) => {
    const delay = gate();
    holds.set(op, delay);
    return delay.release;
  };
  const view = () => ({ host: store.getState().bots[0]?.host?.host, texts: chat() ? texts() : [] });
  const snapshots: ReturnType<typeof view>[] = [];
  const errors = new Set<string>();
  store.subscribe(() => {
    snapshots.push(view());
    const error = store.getState().lastError;
    if (error) errors.add(error);
  });
  return {
    store, chat, texts, applied, starts, replies, block, snapshots, target,
    clear: await store.actions.prepareChatClear(profile(host)), attempts, errors,
    listed(on: boolean) { listed = on; },
    threadVisible(on: boolean) { threadVisible = on; },
    archive(result: typeof archive) { archive = result; },
    refuseNextSend(reason: unknown = new Error("refused")) { refusal = reason; },
    removed() { emit({ event: "thread.removed", bot, peer_host: host, thread } as unknown as BridgeEvent); },
    start() { emit({ event: "turn.start", bot, peer_host: host, session: thread }); },
    end() { emit({ event: "turn.end", bot, peer_host: host, session: thread, outcome: "done" } as BridgeEvent); },
    message(text: string) {
      emit({ event: "message", bot, peer_host: host, session: thread, id: "new", text });
    },
    route(next: string) { host = next; },
    async reconnect() {
      status("closed");
      status("open");
      await flush();
    },
    async restart() {
      emit({ event: "bot.restarted", bot, ok: true });
      await flush();
    },
    async refresh() {
      emit({ event: "bots.update", bot: "" });
      await flush();
    },
    async announce() {
      emit({ event: "bots.update", bot: "" });
      emit({ event: "bot.restarted", bot, ok: true });
      await flush();
    },
  };
}

it("preserves a new side question typed on the same host after phone confirmation", async () => {
  const f = await fixture();
  const release = f.block("chat.clear");
  const clearing = f.clear();
  await flush();
  expect(f.starts).toContain(A + "/chat.clear");
  expect(f.applied).toEqual([]);
  f.store.dispatch({ type: "side.edit", bot, text: "new draft on A" });
  expect(f.chat().sideDraft?.text).toBe("new draft on A");
  release();
  await clearing;
  expect(f.applied).toEqual([A + "/chat.clear"]);
  expect(f.attempts).toEqual([{ bot, expected_session_id: A + "-main", expected_peer_host: A, expected_clear_version: A + "-view" }]);
  expect(f.texts()).toEqual([]);
  expect(f.chat().sideDraft?.text).toBe("new draft on A");
});

it("losing A during the phone selection cannot reset B before the roster update arrives", async () => {
  const f = await fixture();
  const closeOld = f.block("elsewhere.list");
  const clearing = f.clear();
  await flush();
  expect(f.starts).toContain(A + "/elsewhere.list");
  expect(f.applied).toEqual([]);
  f.route(B);
  closeOld();
  await clearing;
  expect(f.store.getState().bots[0].host?.host).toBe(A);
  expect([...f.errors].some(e => e.includes("lost link"))).toBe(true);
  expect(f.attempts).toEqual([{ bot, expected_session_id: A + "-main", expected_peer_host: A, expected_clear_version: A + "-view" }]);
  await f.announce();
  expect(f.store.getState().bots[0].host?.host).toBe(B);
  expect(f.applied).toEqual([]);
  expect(f.texts()).toEqual([B]);
});

it("an A lost-turn button cannot discard B's different interruption during peer replacement", async () => {
  const f = await fixture("main", true);
  expect(f.chat().lost?.map(row => row.id)).toEqual([A + "-lost"]);
  f.route(B);
  await expect(f.store.actions.discardLost(bot, null)).rejects.toBeTruthy();
  expect(f.attempts).toEqual([{ bot, expected_peer_host: A, expected_session_id: A + "-main", expected_lost_ids: [A + "-lost"] }]);
  await f.announce();
  expect(f.store.getState().bots[0].host?.host).toBe(B);
  expect(f.applied).toEqual([]);
  expect(f.chat().lost?.map(row => row.id)).toEqual([B + "-lost"]);
});

for (const kind of ["main", "thread"] as const) {
  it(kind + " restart on replacement never mixes a fresh B transcript into A before bots.list returns", async () => {
    const f = await fixture(kind);
    const completeList = f.block("bots.list");
    f.route(B);
    await f.announce();
    expect(f.starts).toContain(B + "/bots.list");
    expect(f.replies).not.toContain(B + "/bots.list");
    expect(f.store.getState().bots[0].host?.host).toBe(A);
    completeList();
    await flush();
    expect(f.replies).toContain(B + "/bots.list");
    expect(f.replies).toContain(B + "/" + f.target);
    expect(f.store.getState().bots[0].host?.host).toBe(B);
    expect(f.texts()).toEqual([B]);
    const leaked = f.snapshots.find(s => (s.host === A && s.texts.includes(B)) || (s.texts.includes(A) && s.texts.includes(B)));
    expect(leaked).toBeUndefined();
  });

  it(kind + " reopens on each step of A to B to A when list and restart finish together", async () => {
    const f = await fixture(kind);
    f.route(B);
    await f.announce();
    expect(f.store.getState().bots[0].host?.host).toBe(B);
    expect(f.texts()).toEqual([B]);
    f.route(A);
    await f.announce();
    expect(f.store.getState().bots[0].host?.host).toBe(A);
    expect(f.texts()).toEqual([A]);
    expect(f.applied).toEqual([]);
  });
}

it("a confirmation callback captured before A to B to A cannot authorize the next generation of A", async () => {
  const f = await fixture();
  const confirm = f.clear;
  f.route(B);
  await f.announce();
  expect(f.texts()).toEqual([B]);
  f.route(A);
  await f.announce();
  expect(f.texts()).toEqual([A]);
  await confirm();
  expect(f.applied).toEqual([]);
});

it("a second tap cannot reuse a confirmation even while the first one is selecting", async () => {
  const f = await fixture();
  const next = f.block("elsewhere.list");
  const jobs = [f.clear(), f.clear()];
  await flush();
  expect(f.attempts).toEqual([]);
  next();
  await Promise.all(jobs);
  await f.clear();
  expect(f.applied).toEqual([A + "/chat.clear"]);
});

it("re-reading the same roster does not invalidate the confirmation", async () => {
  const f = await fixture();
  await f.store.actions.reloadBots();
  await f.clear();
  expect(f.applied).toEqual([A + "/chat.clear"]);
});

it("another main session with the same bot and address needs its own confirmation", async () => {
  const f = await fixture();
  f.store.dispatch({
    type: "chat.opened", bot, now: 100_000,
    res: { session_id: "new", guarded_send: true, model: "m", provider: "p", reasoning: "", running: false, messages: [] },
  });
  await f.clear();
  expect(f.attempts).toEqual([]);
});

it("a stale invitation to discard cannot acknowledge a new interruption", async () => {
  const f = await fixture("main", true);
  const old = f.chat().lost!;
  f.store.dispatch({ type: "chat.lost", bot, lost: [{ id: "another", text: "new" }] });
  await expect(f.store.actions.discardLost(bot, null, old)).rejects.toThrow();
  expect(f.attempts).toEqual([]);
  expect(f.chat().lost?.[0].id).toBe("another");
});

for (const kind of ["main", "thread"] as const) {
  it(kind + " refresh on B does not wait for A or inherit its deadline", async () => {
    const f = await fixture(kind);
    const release = f.block(f.target);
    await f.restart();
    expect(f.starts).toContain(A + "/" + f.target);
    expect(f.replies).not.toContain(A + "/" + f.target);
    await vi.advanceTimersByTimeAsync(CHAT_READ_MS - 10);
    const completeB = f.block(f.target);
    f.route(B);
    await f.refresh();
    expect(f.starts.filter(s => s === B + "/" + f.target)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(25);
    completeB();
    await flush();
    expect(f.texts()).toEqual([B]);
    release();
    await flush();
    expect(f.texts()).toEqual([B]);
    expect(f.starts.filter(s => s === B + "/" + f.target)).toHaveLength(1);
    expect(f.errors.size).toBe(0);
    expect(f.applied).toEqual([]);
  });
}

for (const kind of ["main", "thread"] as const) {
  it(kind + " refresh of the same host joins the previous open", async () => {
    const f = await fixture(kind);
    const release = f.block(f.target);
    await f.restart();
    await f.announce();
    expect(f.starts.filter(s => s === A + "/" + f.target)).toHaveLength(1);
    expect(f.replies).not.toContain(A + "/" + f.target);
    release();
    await flush();
    expect(f.texts()).toEqual([A]);
    expect(f.chat().hostChanged).toBeFalsy();
    expect(f.errors.size).toBe(0);
  });

  it(kind + " first open and its waiters are released when the roster switches", async () => {
    const f = await fixture(kind);
    f.store.dispatch({ type: "chat.forget", bot: kind === "main" ? bot : folderKey(bot, thread) });
    const releaseA = f.block(f.target);
    const open = () => kind === "main" ? f.store.actions.selectBot(bot) : f.store.actions.openThread(bot, thread);
    const finished = vi.fn();
    void Promise.all([open(), open()]).then(finished);
    await flush();
    expect(f.starts.filter(s => s === A + "/" + f.target)).toHaveLength(1);
    expect(finished).not.toHaveBeenCalled();
    const releaseB = f.block(f.target);
    f.route(B);
    await f.refresh();
    expect(f.chat().hostChanged).toBe(true);
    expect(f.starts.filter(s => s === B + "/" + f.target)).toHaveLength(1);
    expect(finished).toHaveBeenCalledTimes(1);
    releaseA();
    await flush();
    expect(f.texts()).toEqual([]);
    releaseB();
    await flush();
    expect(f.texts()).toEqual([B]);
    expect(f.errors.size).toBe(0);
  });

  it(kind + " P to Q to P cannot revive the previous P read or cancel the latest one", async () => {
    const f = await fixture(kind);
    const first = f.block(f.target);
    await f.restart();
    const second = f.block(f.target);
    f.route(B);
    await f.refresh();
    const third = f.block(f.target);
    f.route(A);
    await f.refresh();
    expect(f.starts.filter(s => s.endsWith("/" + f.target))).toEqual([A, B, A].map(h => h + "/" + f.target));
    second();
    first();
    await flush();
    expect(f.chat().hostChanged).toBe(true);
    third();
    await flush();
    expect(f.chat().hostChanged).toBeFalsy();
    expect(f.texts()).toEqual([A]);
    expect(f.errors.size).toBe(0);
  });
}

for (const kind of ["main", "thread"] as const) {
  it(kind + " a lost and restored listing does not rejoin the disappeared server's read", async () => {
    const f = await fixture(kind);
    const release = f.block(f.target);
    await f.restart();
    f.listed(false);
    await f.refresh();
    expect(f.store.getState().bots).toHaveLength(0);
    f.listed(true);
    await f.refresh();
    expect(f.starts.filter(s => s === A + "/" + f.target)).toHaveLength(2);
    expect(f.chat().hostChanged).toBeFalsy();
    release();
    await flush();
    expect(f.texts()).toEqual([A]);
    expect(f.applied).toEqual([]);
  });

  it(kind + " moves an earlier open failure along with its read", async () => {
    const f = await fixture(kind);
    const key = kind === "main" ? bot : folderKey(bot, thread);
    f.store.dispatch({ type: "chat.forget", bot: key });
    f.store.dispatch({ type: "chat.failed", bot: key, message: "lost on A" });
    const release = f.block(f.target);
    const opening = kind === "main" ? f.store.actions.selectBot(bot) : f.store.actions.openThread(bot, thread);
    await flush();
    f.route(B);
    await f.refresh();
    expect(f.texts()).toEqual([B]);
    expect(f.chat().openError).toBeFalsy();
    release();
    await opening;
    expect(f.texts()).toEqual([B]);
    expect(f.applied).toEqual([]);
  });
}

it("the replacement list is required before a thread read and a missing thread stays blocked", async () => {
  const f = await fixture("thread");
  const release = f.block("thread.list");
  f.route(B);
  f.threadVisible(false);
  await f.refresh();
  expect(f.chat().hostChanged).toBe(true);
  expect(f.starts).not.toContain(B + "/thread.open");
  release();
  await flush();
  expect(f.starts).not.toContain(B + "/thread.open");
  expect(f.chat().hostChanged).toBe(true);
  expect(f.chat().openError).toBeTruthy();
  f.threadVisible(true);
  await f.store.actions.refreshMain(folderKey(bot, thread));
  expect(f.texts()).toEqual([B]);
  expect(f.applied).toEqual([]);
});

it("an archive acknowledgement on A cannot remove the replacement thread on B", async () => {
  const f = await fixture("thread");
  const release = f.block("thread.remove");
  const archiving = f.store.actions.removeThread(bot, thread);
  await flush();
  expect(f.starts).toContain(A + "/thread.remove");
  f.route(B);
  await f.refresh();
  await f.store.actions.openThread(bot, thread);
  expect(f.texts()).toEqual([B]);
  release();
  await archiving;
  expect(f.store.getState().threads[bot].map(t => t.title)).toEqual([B]);
  expect(f.texts()).toEqual([B]);
  expect(f.store.getState().ui.thread).toBe(thread);
  expect(f.starts).not.toContain(B + "/thread.remove");
});

it("a stale archive question cannot remove a new thread at the same address", async () => {
  const f = await fixture("thread");
  const confirm = f.store.actions.prepareThreadRemoval(bot, thread);
  f.route(B);
  await f.refresh();
  f.route(A);
  await f.refresh();
  await expect(confirm()).rejects.toThrow();
  expect(f.starts.filter(s => s.endsWith("/thread.remove"))).toEqual([]);
  expect(f.texts()).toEqual([A]);
});

it("an archive receipt belongs only to its own host and confirmation", async () => {
  const f = await fixture("thread");
  const release = f.block("thread.remove");
  const confirm = f.store.actions.prepareThreadRemoval(bot, thread);
  const archiving = confirm();
  await expect(confirm()).rejects.toThrow();
  expect(f.starts.filter(s => s.endsWith("/thread.remove"))).toEqual([A + "/thread.remove"]);
  release();
  await archiving;
  expect(f.store.getState().threads[bot]).toEqual([]);
  f.route(B);
  await f.refresh();
  await f.store.actions.openThread(bot, thread);
  expect(f.texts()).toEqual([B]);
  f.message("new on B");
  expect(f.texts()).toEqual([B, "new on B"]);
});

it("a failed archive preserves unsent text on its original server only", async () => {
  const f = await fixture("thread");
  const text = "/review 아직 처리되지 않은 글";
  f.start();
  await f.store.actions.threadSend(bot, thread, text);
  expect(f.chat().queue).toHaveLength(1);
  const release = f.block("thread.remove");
  const remove = f.store.actions.prepareThreadRemoval(bot, thread);
  f.archive("failure");
  const archiving = remove();
  await flush();
  expect(f.starts).toContain(A + "/thread.remove");
  f.route(B);
  await f.refresh();
  await f.store.actions.openThread(bot, thread);
  expect(f.texts()).toEqual([B]);
  release();
  await expect(archiving).rejects.toThrow();
  expect(JSON.stringify(f.store.getState().chats)).not.toContain(text);
  expect(f.store.getState().ui.draft).toBeFalsy();
  f.route(A);
  await f.refresh();
  await f.store.actions.openThread(bot, thread);
  expect(f.chat().items.filter(i => i.kind === "user" && i.text === text && i.error)).toHaveLength(1);
  expect(f.chat().queue ?? []).toHaveLength(0);
  expect(f.starts.filter(s => /chat\.(send|steer)$/.test(s))).toEqual([]);
  expect(f.starts.filter(s => s.endsWith("/thread.remove"))).toEqual([A + "/thread.remove"]);
});

it("a list effect switching the server during archive setup cannot retarget the operation", async () => {
  const f = await fixture("thread");
  const text = "/review 그대로 보존";
  f.start();
  await f.store.actions.threadSend(bot, thread, text);
  const remove = f.store.actions.prepareThreadRemoval(bot, thread);
  let moved = false;
  f.store.subscribe(() => {
    if (moved || f.chat()) return;
    moved = true;
    f.route(B);
    f.store.dispatch({ type: "bots", bots: [profile(B)] });
  });
  const refused = await remove().then(() => false, () => true);
  expect(moved).toBe(true);
  expect(f.starts.filter(s => s.endsWith("/thread.remove"))).toEqual([]);
  expect(refused).toBe(true);
  expect(JSON.stringify(f.store.getState().chats)).not.toContain(text);
  f.route(A);
  await f.refresh();
  await f.store.actions.openThread(bot, thread);
  expect(f.chat().items.filter(i => i.kind === "user" && i.text === text && i.error)).toHaveLength(1);
  expect(f.starts.filter(s => /chat\.(send|steer)$/.test(s))).toEqual([]);
  await f.store.actions.prepareThreadRemoval(bot, thread)();
  expect(f.starts.filter(s => s.endsWith("/thread.remove"))).toEqual([A + "/thread.remove"]);
});

it("a mismatched archive receipt never removes the row and does not lock out another attempt", async () => {
  const f = await fixture("thread");
  f.archive("mismatch");
  await expect(f.store.actions.prepareThreadRemoval(bot, thread)()).rejects.toThrow();
  expect(f.store.getState().threads[bot]).toHaveLength(1);
  f.archive("ok");
  await f.store.actions.prepareThreadRemoval(bot, thread)();
  expect(f.store.getState().threads[bot]).toEqual([]);
});

it("a late successful archive on A after B and back to A reconciles the active list", async () => {
  const f = await fixture("thread");
  const release = f.block("thread.remove");
  const archiving = f.store.actions.prepareThreadRemoval(bot, thread)();
  await flush();
  f.route(B);
  await f.refresh();
  await f.store.actions.openThread(bot, thread);
  f.route(A);
  await f.refresh();
  expect(f.store.getState().threads[bot]).toHaveLength(1);
  f.threadVisible(false);
  release();
  await archiving;
  expect(f.store.getState().threads[bot]).toEqual([]);
  expect(f.store.getState().ui.thread).toBeNull();
  expect(f.starts.filter(s => s.endsWith("/thread.remove"))).toEqual([A + "/thread.remove"]);
});

for (const kind of ["main", "thread"] as const) {
  it(kind + " a completed error on A before the first successful open cannot be attributed to B", async () => {
    const f = await fixture(kind);
    const key = kind === "main" ? bot : folderKey(bot, thread);
    f.store.dispatch({ type: "chat.forget", bot: key });
    f.store.dispatch({ type: "chat.failed", bot: key, message: "lost on A" });
    f.route(B);
    await f.refresh();
    expect(f.starts).toContain(B + "/" + f.target);
    expect(f.texts()).toEqual([B]);
    expect(f.chat().openError).toBeFalsy();
  });
}

it("a confirmation from the previous bridge connection cannot archive a thread after reconnect", async () => {
  const f = await fixture("thread");
  const confirm = f.store.actions.prepareThreadRemoval(bot, thread);
  const old = f.store.getState().connectionId;
  await f.reconnect();
  expect(f.store.getState().connectionId).toBeGreaterThan(old);
  expect(f.texts()).toEqual([A]);
  const refused = await confirm().then(() => false, () => true);
  expect(f.starts.filter(s => s.endsWith("/thread.remove"))).toEqual([]);
  expect(refused).toBe(true);
  await f.store.actions.prepareThreadRemoval(bot, thread)();
  expect(f.starts.filter(s => s.endsWith("/thread.remove"))).toEqual([A + "/thread.remove"]);
});

it("an archive receipt from an old connection cannot hide a thread still listed after reconnect", async () => {
  const f = await fixture("thread");
  const release = f.block("thread.remove");
  const archiving = f.store.actions.prepareThreadRemoval(bot, thread)();
  await flush();
  expect(f.starts).toContain(A + "/thread.remove");
  await f.reconnect();
  release();
  await archiving;
  expect(f.starts.filter(s => s.endsWith("/thread.remove"))).toEqual([A + "/thread.remove"]);
  expect(f.store.getState().threads[bot].map(t => t.thread)).toEqual([thread]);
  expect(f.store.getState().ui.thread).toBe(thread);
  f.message("after reconnect");
  expect(f.texts()).toEqual([A, "after reconnect"]);
});

it("a listing started before a confirmed archive cannot bring its row back", async () => {
  const f = await fixture("thread");
  const release = f.block("thread.list");
  const listing = f.store.actions.loadThreads(bot);
  await flush();
  expect(f.starts).toContain(A + "/thread.list");
  await f.store.actions.prepareThreadRemoval(bot, thread)();
  expect(f.store.getState().threads[bot]).toEqual([]);
  release();
  await listing;
  expect(f.store.getState().threads[bot]).toEqual([]);
  expect(f.store.getState().ui.thread).toBeNull();
});

it("a thread read started before archive cannot restore a retired chat", async () => {
  const f = await fixture("thread");
  const release = f.block("thread.open");
  const reading = f.store.actions.refreshMain(folderKey(bot, thread));
  await flush();
  expect(f.starts).toContain(A + "/thread.open");
  await f.store.actions.prepareThreadRemoval(bot, thread)();
  expect(f.chat()).toBeUndefined();
  release();
  await reading;
  expect(f.chat()).toBeUndefined();
  expect(f.store.getState().threads[bot]).toEqual([]);
});

it("a listing after a confirmed archive can rediscover a restored thread", async () => {
  const f = await fixture("thread");
  await f.store.actions.prepareThreadRemoval(bot, thread)();
  await f.store.actions.loadThreads(bot);
  await f.store.actions.openThread(bot, thread);
  f.message("restored");
  expect(f.texts()).toEqual([A, "restored"]);
  await f.store.actions.prepareThreadRemoval(bot, thread)();
  expect(f.starts.filter(s => s.endsWith("/thread.remove"))).toHaveLength(2);
});

it("an archive event invalidates the old read and its later receipt cannot hide a restoration", async () => {
  const f = await fixture("thread");
  const release = f.block("thread.remove");
  const removing = f.store.actions.prepareThreadRemoval(bot, thread)();
  await flush();
  const finish = f.block("thread.list");
  const old = f.store.actions.loadThreads(bot);
  await flush();
  f.removed();
  finish();
  await old;
  expect(f.store.getState().threads[bot]).toEqual([]);
  await f.store.actions.loadThreads(bot);
  await f.store.actions.openThread(bot, thread);
  release();
  await removing;
  expect(f.texts()).toEqual([A]);
  expect(f.store.getState().ui.thread).toBe(thread);
});

it("a second question is refused while the archive is active, and failure leaves the other draft alone", async () => {
  const f = await fixture("thread");
  const text = "/review 확인해 줘";
  f.start();
  await f.store.actions.threadSend(bot, thread, text);
  const release = f.block("thread.remove");
  f.archive("failure");
  const archiving = f.store.actions.prepareThreadRemoval(bot, thread)();
  await flush();
  await expect(f.store.actions.prepareThreadRemoval(bot, thread)()).rejects.toThrow();
  f.store.dispatch({ type: "ui.thread", bot, thread: "other" });
  const other = folderKey(bot, "other");
  f.store.dispatch({ type: "ui.draft", bot: other, text: "두 번째 초안" });
  const draft = f.store.getState().ui.draft;
  release();
  await expect(archiving).rejects.toThrow();
  expect(f.store.getState().ui.draft).toEqual(draft);
  expect(f.store.getState().ui.thread).toBe("other");
  expect(f.chat().items.filter(i => i.kind === "user" && i.text === text && i.error)).toHaveLength(1);
  expect(f.starts.filter(s => /chat\.(send|steer)$/.test(s))).toEqual([]);
  expect(f.starts.filter(s => s.endsWith("/thread.remove"))).toEqual([A + "/thread.remove"]);
});

it("neither text nor an attachment leaves a thread while archiving it", async () => {
  const f = await fixture("thread");
  const release = f.block("thread.remove");
  const removing = f.store.actions.prepareThreadRemoval(bot, thread)();
  await flush();
  expect(f.starts).toContain(A + "/thread.remove");
  await f.store.actions.threadSend(bot, thread, "전송을 보류해 줘").catch(() => {});
  const read = vi.fn(async () => "YQ==");
  await f.store.actions.threadSendWithFiles(bot, thread, "첨부 보류", [
    { name: "note.txt", size: 1, kind: "file", attach: "file", url: null, read },
  ]).catch(() => {});
  const writes = f.starts.filter(s => /chat\.(send|attach|command|steer)$/.test(s));
  release();
  await removing;
  expect(writes).toEqual([]);
  expect(read).not.toHaveBeenCalled();
});

it("a failed submission remains available after a failed archive and reread", async () => {
  const f = await fixture("thread");
  const text = "이전 전송 실패 원문";
  f.refuseNextSend();
  await f.store.actions.threadSend(bot, thread, text);
  const failed = () => f.chat().items.filter(i => i.kind === "user" && i.text === text && i.error === "refused");
  expect(failed()).toHaveLength(1);
  f.archive("failure");
  await expect(f.store.actions.prepareThreadRemoval(bot, thread)()).rejects.toThrow();
  await flush();
  expect(f.texts()).toContain(A);
  expect(failed()).toHaveLength(1);
  expect(f.starts.filter(s => s.endsWith("/chat.send"))).toHaveLength(1);
});

it("an archive started between attachments blocks further reads and sends", async () => {
  const f = await fixture("thread");
  const write = f.block("chat.attach");
  const file = (name: string) => ({
    name, kind: "file" as const, attach: "file" as const, size: 1, url: null, read: vi.fn(async () => "YQ=="),
  });
  const first = file("one.txt"), second = file("two.txt");
  const sending = f.store.actions.threadSendWithFiles(bot, thread, "unconfirmed", [first, second])
    .then(() => "sent", () => "rejected");
  await flush();
  expect(f.starts.filter(s => s.endsWith("/chat.attach"))).toHaveLength(1);
  const release = f.block("thread.remove");
  f.archive("failure");
  const removing = f.store.actions.prepareThreadRemoval(bot, thread)();
  await flush();
  write();
  await flush();
  expect(await sending).toBe("rejected");
  expect(f.starts.filter(s => s.endsWith("/chat.attach"))).toHaveLength(1);
  expect(f.starts.filter(s => s.endsWith("/chat.send"))).toHaveLength(0);
  release();
  await expect(removing).rejects.toThrow();
  await flush();
  expect(f.texts()).toContain(A);
  expect(second.read).not.toHaveBeenCalled();
});

function delayedFile() {
  const { wait, release } = gate();
  const file = {
    name: "한글.txt", kind: "file" as const, size: 1, attach: "file" as const, url: null,
    read: vi.fn(async () => { await wait; return "YQ=="; }),
  };
  return { file, release };
}

it("a failed archive cannot restart an earlier attachment read", async () => {
  const f = await fixture("thread");
  const { file, release } = delayedFile();
  const sending = f.store.actions.threadSendWithFiles(bot, thread, "전송 전", [file]);
  await flush();
  expect(file.read).toHaveBeenCalledTimes(1);
  f.archive("failure");
  await expect(f.store.actions.prepareThreadRemoval(bot, thread)()).rejects.toThrow("archive failed");
  release();
  await expect(sending).rejects.toThrow();
  expect(f.starts.filter(s => /chat\.(send|attach)$/.test(s))).toEqual([]);
});

for (const timing of ["before", "after"] as const) {
  it(`a queued file read finishing ${timing} archive rejection needs a fresh manual send`, async () => {
    const f = await fixture("thread");
    const { file, release } = delayedFile();
    const text = "첨부와 함께";
    const key = folderKey(bot, thread);
    const writes = () => f.starts.filter(s => /chat\.(send|attach)$/.test(s));
    f.start();
    await f.store.actions.threadSendWithFiles(bot, thread, text, [file]);
    expect(f.chat().queue).toHaveLength(1);
    f.end();
    await flush();
    expect(file.read).toHaveBeenCalledTimes(1);
    const reject = f.block("thread.remove");
    f.archive("failure");
    const archive = f.store.actions.prepareThreadRemoval(bot, thread)();
    await flush();
    if (timing === "before") { release(); await flush(); }
    reject();
    await expect(archive).rejects.toThrow("archive failed");
    if (timing === "after") release();
    await flush();
    expect(writes()).toEqual([]);
    const recovered = f.chat().items.filter(i => i.kind === "user" && i.text === text && i.files?.[0]?.name === file.name && i.error);
    expect(recovered).toHaveLength(1);
    await f.store.actions.retryMessage(key, recovered[0].id);
    await flush();
    expect(writes()).toEqual([A + "/chat.attach", A + "/chat.send"]);
    expect(file.read).toHaveBeenCalledTimes(2);
  });
}

it("an unresolved submission keeps its row until the server answers, before any archive", async () => {
  const f = await fixture("thread");
  const release = f.block("chat.send");
  f.refuseNextSend();
  const text = "전송을 기다려요";
  const sending = f.store.actions.threadSend(bot, thread, text);
  await flush();
  expect(f.starts).toContain(A + "/chat.send");
  f.archive("failure");
  await expect(f.store.actions.prepareThreadRemoval(bot, thread)()).rejects.toThrow();
  release();
  await sending;
  await flush();
  expect(f.starts).not.toContain(A + "/thread.remove");
  await expect(f.store.actions.prepareThreadRemoval(bot, thread)()).rejects.toThrow("archive failed");
  await flush();
  expect(f.chat().items.filter(i => i.kind === "user" && i.text === text && i.error === "refused")).toHaveLength(1);
  expect(f.starts.filter(s => s.endsWith("/thread.remove"))).toHaveLength(1);
});

it("an unanswered archive keeps safe text for reload until the receipt, then only in this tab", async () => {
  const f = await fixture("thread");
  const key = folderKey(bot, thread);
  const drafts = () => heldDrafts(f.store.getState(), { [key]: "  다음 초안", [bot]: "main" });
  f.refuseNextSend();
  await f.store.actions.threadSend(bot, thread, "전송 실패");
  f.start();
  const queued = "/review 동일한 요청";
  await f.store.actions.threadSend(bot, thread, queued);
  await f.store.actions.threadSend(bot, thread, "/review token=" + "synthetic");
  await f.store.actions.threadSend(bot, thread, queued);
  const release = f.block("thread.remove");
  const removing = f.store.actions.prepareThreadRemoval(bot, thread)();
  await flush();
  expect(f.chat()).toBeUndefined();
  expect(drafts()).toEqual({ [key]: ["전송 실패", queued, queued, "  다음 초안"].join("\n"), [bot]: "main" });
  release();
  await removing;
  expect(drafts()).toEqual({ [key]: "  다음 초안", [bot]: "main" });
  expect(f.starts.filter(s => s.endsWith("/chat.send"))).toEqual([A + "/chat.send"]);
});

it("a failed recovery save leaves the queue in place and never starts the archive", async () => {
  const f = await fixture("thread");
  f.start();
  const queued = "/review 보관 전 저장";
  await f.store.actions.threadSend(bot, thread, queued);
  f.store.onHeldRelease(() => false);
  await expect(f.store.actions.prepareThreadRemoval(bot, thread)()).rejects.toThrow();
  expect(f.starts).not.toContain(A + "/thread.remove");
  expect(f.chat().queue).toHaveLength(1);
  expect(heldDrafts(f.store.getState(), {})).toEqual({ [folderKey(bot, thread)]: queued });
});

it("a failed archive leaves failed and queued inputs in their original order", async () => {
  const f = await fixture("thread");
  f.refuseNextSend();
  await f.store.actions.threadSend(bot, thread, "먼저 실패");
  f.start();
  await f.store.actions.threadSend(bot, thread, "/review 나중 대기");
  f.archive("failure");
  await expect(f.store.actions.prepareThreadRemoval(bot, thread)()).rejects.toThrow("archive failed");
  await flush();
  expect(f.chat().items.flatMap(i => i.kind === "user" && i.error ? [i.text] : [])).toEqual(["먼저 실패", "/review 나중 대기"]);
  expect(heldDrafts(f.store.getState(), {})).toEqual({ [folderKey(bot, thread)]: "먼저 실패\n/review 나중 대기" });
});

for (const kind of ["main", "thread"] as const) {
  it(`a lost ${kind} send receipt is uncertain, while a refusal before sending is final`, async () => {
    const f = await fixture(kind);
    const send = (text: string) => kind === "main" ? f.store.actions.send(text) : f.store.actions.threadSend(bot, thread, text);
    f.refuseNextSend({ code: "disconnected", sent: false, message: "not connected" });
    await send("전송 전");
    expect(f.chat().items.find(i => i.kind === "user" && i.text === "전송 전")).toMatchObject({ error: "not connected" });
    f.refuseNextSend({ code: "disconnected", message: "lost reply" });
    await send("수신 확인 전");
    const rows = () => f.chat().items.filter(i => i.kind === "user" && i.text === "수신 확인 전");
    expect(rows()).toMatchObject([{ steerUnknown: true }]);
    expect(rows()[0]).not.toHaveProperty("error");
    await f.reconnect();
    await flush();
    expect(rows()).toMatchObject([{ steerUnknown: true }]);
    expect(f.starts.filter(s => s.endsWith("/chat.send"))).toHaveLength(2);
  });
}

it("a timeout after a queued attachment submission never enables a file-free retry", async () => {
  const f = await fixture("thread");
  const { file, release } = delayedFile();
  release();
  f.start();
  f.refuseNextSend({ code: "timeout", message: "lost reply" });
  await f.store.actions.threadSendWithFiles(bot, thread, "전달 미확인", [file]);
  f.end();
  await flush();
  const id = f.chat().items.find(i => i.kind === "user" && i.text === "전달 미확인")!.id;
  expect(f.chat().items.find(i => i.id === id)).toMatchObject({ steerUnknown: true });
  const key = folderKey(bot, thread);
  expect(f.store.actions.canRetryFiles(key, id)).toBe(false);
  await f.store.actions.retryMessage(key, id);
  await flush();
  expect(f.starts.filter(s => s.endsWith("/chat.send"))).toHaveLength(1);
  expect(f.starts.filter(s => s.endsWith("/chat.attach"))).toHaveLength(1);
});

it("when another tab archives this thread, its queued input stays manual on restoration", async () => {
  const f = await fixture("thread");
  const text = "/review 이 탭에서만 대기";
  f.start();
  await f.store.actions.threadSend(bot, thread, text);
  expect(f.chat().queue).toHaveLength(1);
  f.removed();
  f.end();
  await flush();
  expect(f.store.getState().threads[bot]).toEqual([]);
  expect(f.chat()).toBeUndefined();
  expect(f.starts.filter(s => s.endsWith("/chat.send"))).toEqual([]);
  await f.store.actions.loadThreads(bot);
  await f.store.actions.openThread(bot, thread);
  await flush();
  expect(f.chat().items.filter(i => i.kind === "user" && i.text === text && i.error)).toHaveLength(1);
  expect(f.starts.filter(s => s.endsWith("/chat.send"))).toEqual([]);
});

for (const delivery of ["event", "receipt", "receipt then event"] as const) {
  it(`restoring this tab's archived thread keeps unsent rows manual (${delivery})`, async () => {
    const f = await fixture("thread");
    f.refuseNextSend();
    await f.store.actions.threadSend(bot, thread, "original failed");
    f.start();
    await f.store.actions.threadSend(bot, thread, "/review still queued");
    expect(f.chat().queue).toHaveLength(1);
    const release = f.block("thread.remove");
    const removing = f.store.actions.prepareThreadRemoval(bot, thread)();
    await flush();
    if (delivery === "event") f.removed();
    release();
    await removing;
    if (delivery === "receipt then event") f.removed();
    f.end();
    await flush();
    expect(f.chat()).toBeUndefined();
    await f.store.actions.loadThreads(bot);
    await f.store.actions.openThread(bot, thread);
    await flush();
    expect(f.starts.filter(s => s.endsWith("/chat.send"))).toEqual([A + "/chat.send"]);
    expect(f.chat().items.flatMap(i => i.kind === "user" && i.error ? [i.text] : []))
      .toEqual(["original failed", "/review still queued"]);
  });
}

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { BridgeStatus } from "../lib/bridge";
import type { Bot, BridgeEvent, ChatOpenResult } from "../lib/protocol";
import { createStore, folderKey, type BridgeLike } from "./store";

const bot = "p:kami";
const thread = "th-1";
const profile = (host: string): Bot => ({
  name: bot, display_name: "Kami", is_default: true, status: "online",
  model: "m", provider: "p", description: "", running: false,
  host: { kind: "ssh", peer: "p", host, label: host },
});

function gate() {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  return { wait, release };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });
const flush = () => vi.advanceTimersByTimeAsync(0);

async function fixture(kind: "main" | "thread" = "main", paused = false, versioned = true) {
  let host = "a.example";
  let emit!: (e: BridgeEvent) => void;
  let status!: (s: BridgeStatus) => void;
  const key = kind === "main" ? bot : folderKey(bot, thread);
  const target = kind === "main" ? "chat.open" : "thread.open";
  const changes: string[] = [];
  const reads: string[] = [];
  const replies: string[] = [];
  const blocked = new Map<string, ReturnType<typeof gate>>();
  const open = new Map<string, Promise<ChatOpenResult>>();
  const cleared = new Set<string>();
  const inputs: string[] = [];
  const resets: Record<string, unknown>[] = [];
  const sent: Record<string, unknown>[] = [];
  const live = {
    running: false, steerRef: "", version: "original", busyOn: "", clearReply: "ok", away: false,
    lost: paused ? ["lost"] : [] as string[],
  };
  const bridge: BridgeLike = {
    connect: async () => status("open"),
    onAny: h => ((emit = h), () => {}),
    onStatus: h => ((status = h), () => {}),
    request: (async (op: string, params: Record<string, unknown>) => {
      const owner = host;
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list" || op === "skills.list" || op === "commands.list") {
        const pending = blocked.get(op);
        blocked.delete(op);
        await pending?.wait;
        if (op === "bots.list") return { bots: [profile(owner)] };
        if (op === "commands.list") return { commands: [{ name: owner }] };
        return { skills: [{ name: owner }] };
      }
      if (op === "thread.list") return { threads: kind === "thread" ? [
        { thread, title: "Test", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 },
      ] : [] };
      if (op === "elsewhere.list") {
        const away = live.away;
        const pending = blocked.get(op);
        blocked.delete(op);
        await pending?.wait;
        return { sessions: away ? [{ id: "shared-away-id", source: "channel", label: owner, title: owner,
          started_at: 20, last_active: 100, message_count: 1, running: false, reply_target: "channel:" + owner }] : [] };
      }
      if (op === "routines.list") return { routines: [] };
      if (op === "automations.list") return { automations: [] };
      if (op === "models.options") return { providers: [], current: { model: "m", provider: "p", reasoning: "" }, reasoning_levels: [] };
      if (op === "chat.open" || op === "thread.open") {
        const name = owner + "/" + op;
        const id = name + "/" + (reads.length + 1);
        reads.push(id);
        // As in Bridge._coalesce_open, overlapping reads share the first snapshot.
        let pending = open.get(name);
        if (!pending) {
          const snapshot: ChatOpenResult = {
            session_id: op === "thread.open" ? thread : owner + "-main",
            guarded_send: true, model: "m", provider: "p", reasoning: "", running: live.running,
            ...(versioned ? { clear_version: live.version } : {}),
            ...(cleared.has(owner) ? { last_clear_id: "reset-1" } : {}),
            lost: op === target ? live.lost.map(id => ({ id, text: "interrupted" })) : [],
            messages: cleared.has(owner) ? [] : [{ id: "m1", role: "assistant", text: owner, ts: 10 }],
          };
          const delay = blocked.get(op);
          if (delay) blocked.delete(op);
          pending = (delay?.wait ?? Promise.resolve()).then(() => snapshot).finally(() => open.delete(name));
          open.set(name, pending);
        }
        const result = await pending;
        replies.push(id);
        return op === "thread.open" ? { ...result, thread, cwd: "", title: "Test" } : result;
      }
      if (op === "chat.clear" || op === "chat.discard" || op === "chat.steer" || op === "chat.send") {
        changes.push([owner, op, params.bot, params.session ?? "main"].join("/"));
        if (op === "chat.send") sent.push(params);
        if (op === "chat.send" || op === "chat.steer") inputs.push(op + "/" + params.text);
        if (op === "chat.clear") {
          resets.push(params);
          if (versioned && params.expected_clear_version !== live.version) throw { code: "changed", message: "old view" };
          if (live.clearReply !== "lost") {
            cleared.add(owner);
            live.version = "new";
          }
        }
        await blocked.get(op)?.wait;
        if (op === "chat.clear") {
          if (live.clearReply !== "ok") throw { code: "timeout", message: "no reply" };
          return {};
        }
        if (op === "chat.discard") {
          if (JSON.stringify(params.expected_lost_ids) !== JSON.stringify(live.lost)) {
            throw { code: "changed", message: "the interrupted turns changed" };
          }
          const discarded = live.lost.length;
          while (live.lost.length) {
            if (live.lost[0] === live.busyOn) throw { code: "session_busy" };
            live.lost.shift();
          }
          return { discarded };
        }
        if (op === "chat.steer") {
          if (!live.running) throw { code: "gateway_error", message: "refused" };
          live.steerRef = String(params.steer_ref);
          return { status: "queued" };
        }
        return { input_id: "ok" };
      }
      return {};
    }) as BridgeLike["request"],
  };
  const store = createStore(bridge, { now: () => 100_000 });
  await store.actions.init();
  if (kind === "thread") await store.actions.openThread(bot, thread);
  const chat = () => store.getState().chats[key];
  const texts = () => chat().items.flatMap(i => i.kind === "assistant" ? [i.text] : []);
  expect(texts()).toEqual(["a.example"]);
  expect(chat().lost?.length).toBe(paused ? 1 : 0);
  expect(reads).toEqual(replies);
  reads.length = replies.length = 0;
  const block = (op: string) => {
    const delay = gate();
    blocked.set(op, delay);
    return delay.release;
  };
  return {
    store, chat, texts, changes, reads, replies, block, emit, status, live, inputs, resets, sent,
    async restart() {
      const release = block(target);
      emit({ event: "bot.restarted", bot, ok: true });
      await flush();
      expect(reads.filter(r => r.includes(target))).toHaveLength(1);
      expect(replies.filter(r => r.includes(target))).toHaveLength(0);
      return release;
    },
    clear: await store.actions.prepareChatClear(profile(host)),
    resetElsewhere() {
      cleared.add(host);
      live.version = "elsewhere";
    },
    discard: () => store.actions.discardLost(bot, kind === "thread" ? thread : null),
    replace(restart = false) {
      host = "b.example";
      const job = store.actions.reloadBots();
      if (restart) emit({ event: "bot.restarted", bot, ok: true });
      return job;
    },
  };
}

it("phone Clear after restart cannot revive the transcript on a delayed open, even after reselecting", async () => {
  const f = await fixture();
  const release = await f.restart();
  const clearing = f.clear();
  await flush();
  expect(f.changes).toEqual(["a.example/chat.clear/p:kami/main"]);
  expect(f.texts()).toEqual([]);
  const shown: string[] = [];
  const unsubscribe = f.store.subscribe(() => shown.push(...f.texts()));
  release();
  await clearing;
  await f.store.actions.selectBot(bot);
  unsubscribe();
  expect(f.replies).toEqual(f.reads);
  expect(f.chat()).toMatchObject({ loaded: true, openError: null, sessionId: "a.example-main" });
  expect(f.reads).toHaveLength(2);
  expect(shown).toEqual([]);
  expect(f.texts()).toEqual([]);
});

for (const kind of ["main", "thread"] as const) {
  it(kind + " Discard must not reuse a pending pre-discard snapshot after an acknowledged lost turn", async () => {
    const f = await fixture(kind, true);
    const release = await f.restart();
    const discarding = f.discard();
    await flush();
    expect(f.changes).toEqual(["a.example/chat.discard/p:kami/" + (kind === "thread" ? thread : "main")]);
    release();
    await discarding;
    await flush();
    expect(f.replies).toEqual(f.reads);
    expect(f.reads.filter(r => r.includes(kind === "thread" ? "thread.open" : "chat.open"))).toHaveLength(2);
    expect(f.texts()).toEqual(["a.example"]);
    expect(f.chat().lost).toEqual([]);
  });
  it(kind + " Discard reflects the acknowledged lost turn with no concurrent reads", async () => {
    const f = await fixture(kind, true);
    await f.discard();
    expect(f.chat().lost).toEqual([]);
    expect(f.texts()).toEqual(["a.example"]);
  });
}

it("an A clear receipt cannot discard a side question typed on fully reopened B", async () => {
  const f = await fixture();
  const release = f.block("chat.clear");
  const clearing = f.clear();
  await flush();
  expect(f.changes).toEqual(["a.example/chat.clear/p:kami/main"]);
  await f.replace();
  expect(f.texts()).toEqual(["b.example"]);
  f.store.dispatch({ type: "side.edit", bot, text: "draft on B" });
  expect(f.chat().sideDraft?.text).toBe("draft on B");
  release();
  await clearing;
  expect(f.texts()).toEqual(["b.example"]);
  expect(f.chat().sideDraft?.text).toBe("draft on B");
});

it("confirming Clear on A cannot clear B when selection metadata returns after replacement", async () => {
  const f = await fixture();
  const release = f.block("elsewhere.list");
  const clearing = f.clear();
  await flush();
  expect(f.changes).toEqual([]);
  await f.replace();
  expect(f.texts()).toEqual(["b.example"]);
  release();
  await clearing;
  expect(f.changes).toEqual([]);
  expect(f.texts()).toEqual(["b.example"]);
});

it("same-host phone Clear succeeds without a concurrent open", async () => {
  const f = await fixture();
  await f.clear();
  expect(f.changes).toEqual(["a.example/chat.clear/p:kami/main"]);
  expect(f.texts()).toEqual([]);
  expect(f.chat()).toMatchObject({ loaded: true, sessionId: "a.example-main" });
});

it.each([false, true])("records refused steer attempts before failure, replaced host %s", async changed => {
  const f = await fixture();
  f.emit({ event: "turn.start", bot });
  expect(f.chat().turn).toBeTruthy();
  if (changed) f.store.dispatch({ type: "bots", bots: [profile("b.example")] });
  await f.store.actions.send("steer");
  await flush();
  expect(f.changes).toEqual(changed ? [] : ["a.example/chat.steer/p:kami/main"]);
});

it.each(["clear", "main discard", "thread discard"])("%s cannot strand a new host on the retired read", async op => {
  const f = await fixture(op === "thread discard" ? "thread" : "main", op !== "clear");
  const release = await f.restart();
  const changing = op === "clear" ? f.clear() : f.discard();
  await flush();
  expect(f.changes).toHaveLength(1);
  expect(f.chat().lost ?? []).toEqual([]);
  const moving = f.replace(true);
  await flush();
  release();
  await Promise.all([changing, moving]);
  await flush();
  expect(f.chat()).toMatchObject({ loaded: true, openError: null });
  expect(f.texts()).toEqual(["b.example"]);
  expect(f.changes).toHaveLength(1);
});

it.each([false, true])("a steer is submitted once when a late clear lands before its reply (clear %s)", async reset => {
  const f = await fixture();
  const acknowledge = f.block("chat.clear");
  const clearing = reset ? f.clear() : Promise.resolve();
  await flush();
  expect(f.resets).toHaveLength(reset ? 1 : 0);
  f.live.running = true;
  f.emit({ event: "turn.start", bot });
  const queued = f.block("chat.steer");
  await f.store.actions.send("later");
  await flush();
  expect(f.inputs).toEqual(["chat.steer/later"]);
  acknowledge();
  await clearing;
  expect(f.chat().turn).toBeTruthy();
  queued();
  await flush();
  expect(f.inputs).toEqual(["chat.steer/later"]);
  expect(f.live.steerRef).toBeTruthy();
  f.emit({ event: "steer.leftover", bot, steer_refs: [f.live.steerRef], text: "" });
  f.emit({ event: "message", bot, id: "m2", text: "done" });
  f.live.running = false;
  f.emit({ event: "turn.end", bot, outcome: "done" });
  await flush();
  expect(f.inputs).toEqual(["chat.steer/later"]);
  expect(f.texts()).toContain("done");
});

it.each(["reconnect", "turn", "both"])("delayed selection cannot clear after %s", async change => {
  const f = await fixture();
  const ready = f.block("elsewhere.list");
  const clearing = f.clear();
  await flush();
  expect(f.changes).toEqual([]);
  if (change !== "turn") {
    const old = f.store.getState().connectionId;
    f.status("closed");
    f.status("open");
    await flush();
    expect(f.store.getState().connectionId).toBeGreaterThan(old);
  }
  if (change !== "reconnect") {
    await f.store.actions.send("next");
    f.emit({ event: "turn.start", bot });
    f.emit({ event: "message", bot, id: "m2", text: "fresh answer" });
    f.emit({ event: "turn.end", bot, outcome: "done" });
    expect(f.texts()).toContain("fresh answer");
  }
  ready();
  await clearing;
  expect(f.resets).toEqual([]);
  expect(f.texts()).toContain(change === "reconnect" ? "a.example" : "fresh answer");
});

it("partial discard failure updates what the next Discard click acknowledges", async () => {
  const f = await fixture();
  f.live.lost.push("one", "two");
  f.live.busyOn = "two";
  await f.store.actions.refreshMain(bot);
  const shown = () => f.chat().lost?.map(x => x.id);
  expect(shown()).toEqual(["one", "two"]);
  await expect(f.discard()).rejects.toMatchObject({ code: "session_busy" });
  expect(f.changes).toHaveLength(1);
  expect(shown()).toEqual(["two"]);
  f.live.busyOn = "";
  await f.discard();
  expect(f.changes).toHaveLength(2);
  expect(shown()).toEqual([]);
});

it("refreshes an interruption settled on another device without a second write", async () => {
  const f = await fixture("main", true);
  f.live.lost = [];
  await expect(f.discard()).rejects.toMatchObject({ code: "changed" });
  expect(f.changes).toHaveLength(1);
  expect(f.chat().lost).toEqual([]);
});

it("a stale clear refreshes the version without retrying until the user confirms again", async () => {
  const f = await fixture("main", false, true);
  f.live.version = "elsewhere";
  await f.clear();
  const target = { bot, expected_session_id: "a.example-main", expected_peer_host: "a.example" };
  expect(f.resets).toEqual([{ ...target, expected_clear_version: "original" }]);
  expect(f.reads).toHaveLength(1);
  expect(f.texts()).toEqual(["a.example"]);
  expect(f.store.getState().lastError).toBeTruthy();
  const next = await f.store.actions.prepareChatClear(profile("a.example"));
  await next();
  expect(f.resets).toHaveLength(2);
  expect(f.resets[1]).toEqual({ ...target, expected_clear_version: "elsewhere" });
  expect(f.texts()).toEqual([]);
});

it("a live answer before opening the confirmation gets its own fresh version", async () => {
  const f = await fixture("main", false, true);
  f.emit({ event: "turn.start", bot });
  f.emit({ event: "message", bot, id: "m2", text: "fresh answer" });
  f.emit({ event: "turn.end", bot, outcome: "done" });
  f.live.version = "answered";
  const next = await f.store.actions.prepareChatClear(profile("a.example"));
  expect(f.reads).toHaveLength(1);
  expect(f.resets).toEqual([]);
  await next();
  expect(f.resets).toMatchObject([{ expected_clear_version: "answered" }]);
  expect(f.texts()).toEqual([]);
});

it("a later open with a different version cannot upgrade a pending confirmation", async () => {
  const f = await fixture("main", false, true);
  f.live.version = "elsewhere";
  await f.store.actions.refreshMain(bot);
  await f.clear();
  expect(f.resets).toEqual([]);
  expect(f.texts()).toEqual(["a.example"]);
});

it.each(["applied", "lost", "reconnect"] as const)("reconciles an unknown clear reply (%s) with a fresh read and no replay", async outcome => {
  const f = await fixture();
  f.live.clearReply = outcome;
  const release = f.block("chat.clear");
  const clearing = f.clear();
  await flush();
  expect(f.resets).toHaveLength(1);
  f.store.dispatch({ type: "side.edit", bot, text: "pending question" });
  if (outcome === "reconnect") f.status("closed");
  release();
  await clearing;
  if (outcome === "reconnect") {
    f.status("open");
    await flush();
  }
  expect(f.chat().sideDraft?.text).toBe("pending question");
  expect(f.inputs).toEqual([]);
  expect(f.reads.length).toBeGreaterThan(0);
  expect(f.texts()).toEqual(outcome === "lost" ? ["a.example"] : []);
  expect(f.resets).toHaveLength(1);
});

it("another phone can reset a read transcript without removing a later local failure or a draft", async () => {
  const f = await fixture();
  const id = "local-not-sent";
  f.store.dispatch({ type: "local.user", bot, id, text: "later", now: 101_000 });
  f.store.dispatch({ type: "send.failed", bot, id, error: "offline" });
  f.store.dispatch({ type: "side.edit", bot, text: "pending question" });
  f.resetElsewhere();
  await f.store.actions.refreshMain(bot);
  expect(f.resets).toEqual([]);
  expect(f.texts()).toEqual([]);
  expect(f.chat().sideDraft?.text).toBe("pending question");
  expect(f.chat().items).toContainEqual(expect.objectContaining({ id, text: "later", error: "offline" }));
  expect(f.inputs).toEqual([]);
});

it("a reused wire row number must not borrow a previous message's local text", async () => {
  const f = await fixture();
  f.store.dispatch({ type: "local.user", bot, id: "local-1", text: "private skill", sent: "wire", now: 100_000 });
  const read = (text: string, version: string) => f.store.dispatch({
    type: "chat.opened", bot, now: 102_000,
    res: { session_id: "a.example-main", clear_version: version, guarded_send: true,
      model: "m", provider: "p", reasoning: "", running: false,
      messages: [{ role: "user", id: "r1", ts: 100, text }] },
  });
  read("wire", "first");
  read("wire", "same rows");
  expect(f.chat().messages.map(m => m.text)).toEqual(["private skill"]);
  read("unrelated", "new transcript");
  expect(f.chat().messages.map(m => m.text)).toEqual(["unrelated"]);
});

const replyToA = { session_id: "shared-away-id", source: "channel", place: "place on A", kind: "thread" } as const;

it("a reply selected on A cannot accompany text for a replacement that reuses the same session id", async () => {
  const f = await fixture();
  f.store.actions.setReplyTo(replyToA, bot);
  await f.replace();
  expect(f.texts()).toEqual(["b.example"]);
  await f.store.actions.send("only for A");
  expect(f.inputs).toEqual([]);
  expect(f.changes).toEqual([]);
  f.store.actions.setReplyTo(null, bot);
  await f.store.actions.send("separate message for B");
  expect(f.inputs).toEqual(["chat.send/separate message for B"]);
});

it("a refresh of the same host retains the explicit reply destination", async () => {
  const f = await fixture();
  f.store.actions.setReplyTo(replyToA, bot);
  await f.store.actions.reloadBots();
  await f.store.actions.send("reply");
  expect(f.sent).toMatchObject([{ bot, reply_to: replyToA.session_id, expected_peer_host: "a.example" }]);
});

it("a late list cannot restore A's reply destinations under B", async () => {
  const f = await fixture();
  f.live.away = true;
  await f.store.actions.loadElsewhere(bot);
  expect(f.store.getState().elsewhere[bot]?.[0].title).toBe("a.example");
  const release = f.block("elsewhere.list");
  const list = f.store.actions.loadElsewhere(bot);
  await f.replace();
  release();
  await list;
  expect(f.store.getState().elsewhere[bot] ?? []).not.toContainEqual(expect.objectContaining({ title: "a.example" }));
  await f.store.actions.loadElsewhere(bot);
  expect(f.store.getState().elsewhere[bot]?.[0].title).toBe("b.example");
});

it("the next server never inherits a title, folder, split marker or activity from a reused thread number", async () => {
  const f = await fixture("thread");
  const row = f.store.getState().threads[bot][0];
  const known = { ...row, cwd: "/a/work", title: "from A", last: 220, split: true };
  const blank = { ...row, cwd: "", title: "" };
  f.store.dispatch({ type: "threads", bot, threads: [known] });
  f.store.dispatch({ type: "threads", bot, threads: [blank] });
  expect(f.store.getState().threads[bot][0]).toMatchObject({ cwd: "/a/work", last: 220, split: true });
  f.store.dispatch({ type: "bots", bots: [profile("b.example")] });
  f.store.dispatch({ type: "threads", bot, threads: [blank] });
  expect(f.store.getState().threads[bot]).toEqual([blank]);
});

it("when a peer is absent its late replies and menu results cannot follow its alias", async () => {
  const f = await fixture();
  f.live.away = true;
  const releases = ["elsewhere.list", "skills.list", "commands.list"].map(f.block);
  const pending = [
    f.store.actions.loadElsewhere(bot),
    f.store.actions.skills(bot),
    f.store.actions.slashCommands(bot),
  ];
  f.store.dispatch({ type: "bots", bots: [] });
  releases.forEach(release => release());
  const [, skills, commands] = await Promise.all(pending);
  expect(f.store.getState().elsewhere[bot] ?? []).toEqual([]);
  expect([skills, commands]).toEqual([[], []]);
  await f.replace();
  expect(f.store.getState().elsewhere[bot] ?? []).not.toContainEqual(expect.objectContaining({ title: "a.example" }));
  expect(await f.store.actions.skills(bot)).toEqual([{ name: "b.example" }]);
  expect(await f.store.actions.slashCommands(bot)).toEqual([{ name: "b.example" }]);
});

it("an older roster response cannot roll the selected peer back after its replacement was read", async () => {
  const f = await fixture();
  const release = f.block("bots.list");
  const pending = f.store.actions.reloadBots();
  await f.replace();
  expect(f.texts()).toEqual(["b.example"]);
  release();
  await pending;
  expect(f.store.getState().bots[0]?.host?.host).toBe("b.example");
  expect(f.texts()).toEqual(["b.example"]);
});

it("a confirmed reset replaces finished live rows as well as the last saved history", async () => {
  const f = await fixture();
  f.emit({ event: "turn.start", bot });
  f.emit({ event: "message", bot, id: "m2", text: "earlier live reply" });
  f.emit({ event: "turn.end", bot, outcome: "done" });
  expect(f.texts()).toContain("earlier live reply");
  f.resetElsewhere();
  await f.store.actions.refreshMain(bot);
  expect(f.texts()).toEqual([]);
  expect(f.chat().lastTurn).toBeFalsy();
  expect(f.inputs).toEqual([]);
});

it("a live answer arriving during the first read of a reset survives that read", async () => {
  const f = await fixture();
  f.resetElsewhere();
  const release = f.block("chat.open");
  const read = f.store.actions.refreshMain(bot);
  await flush();
  f.emit({ event: "turn.start", bot });
  f.emit({ event: "message", bot, id: "m2", text: "later live reply" });
  f.emit({ event: "turn.end", bot, outcome: "done" });
  release();
  await read;
  expect(f.texts()).toEqual(["later live reply"]);
  expect(f.chat().lastTurn).toBeTruthy();
  await f.store.actions.refreshMain(bot);
  expect(f.texts()).toEqual(["later live reply"]);
});

it("a new transcript cannot inherit expanded text with the same wire row, timestamp and words", async () => {
  const f = await fixture();
  f.store.dispatch({ type: "local.user", bot, id: "local-1", text: "private token", sent: "wire", now: 100_000 });
  const read = (marker: string) => f.store.dispatch({
    type: "chat.opened", bot, now: 102_000,
    res: { session_id: "a.example-main", clear_version: marker, guarded_send: true,
      ...(marker === "first" ? {} : { last_clear_id: "reset-1" }),
      model: "m", provider: "p", reasoning: "", running: false,
      messages: [{ role: "user", id: "r1", ts: 100, text: "wire" }] },
  });
  read("first");
  expect(f.chat().messages.map(m => m.text)).toEqual(["private token"]);
  read("new transcript");
  expect(f.chat().messages.map(m => m.text)).toEqual(["wire"]);
});

it("opening Clear on an unopened bot cannot create its first conversation", async () => {
  const calls: unknown[] = [];
  const store = createStore({
    request: (async (op: string, params: Record<string, unknown>) => {
      calls.push({ op, params });
      if (op === "chat.open" && params.existing_only) throw { code: "not_found" };
      return { session_id: "created", clear_version: "v", guarded_send: true, messages: [], running: false };
    }) as BridgeLike["request"],
    connect: async () => {}, onAny: () => () => {}, onStatus: () => () => {},
  });
  const owner = profile("a.example");
  store.dispatch({ type: "conn", status: "open" });
  store.dispatch({ type: "bots", bots: [owner] });
  await expect(store.actions.prepareChatClear(owner)).rejects.toThrow("no chat history");
  expect(calls).toEqual([{ op: "chat.open", params: { bot, expected_peer_host: "a.example", existing_only: true } }]);
  expect(store.getState().chats[bot]).toBeUndefined();
  expect(store.getState().selectedBot).toBeNull();
});

it("a replacement peer's live message cannot land in the previous peer's visible chat", async () => {
  const f = await fixture();
  const reply = (host: string, text: string) => {
    const source = { bot, peer_host: host };
    f.emit({ event: "turn.start", ...source });
    f.emit({ event: "message", ...source, id: "m2", text });
    f.emit({ event: "turn.end", ...source, outcome: "done" });
  };
  reply("b.example", "early B");
  expect(f.texts()).toEqual(["a.example"]);
  await f.replace();
  reply("a.example", "late A");
  expect(f.texts()).toEqual(["b.example"]);
  reply("b.example", "current B");
  expect(f.texts()).toEqual(["b.example", "current B"]);
});

it("a reply list already replaced by a newer read cannot reintroduce a removed destination", async () => {
  const f = await fixture();
  f.live.away = true;
  const release = f.block("elsewhere.list");
  const pending = f.store.actions.loadElsewhere(bot);
  f.live.away = false;
  await f.store.actions.loadElsewhere(bot);
  expect(f.store.getState().elsewhere[bot]).toEqual([]);
  release();
  await pending;
  expect(f.store.getState().elsewhere[bot]).toEqual([]);
});

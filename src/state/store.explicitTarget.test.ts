import { readFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { sendOnce } from "../addbot/pending";
import * as storeModule from "./store";
import { clearDrafts, setDraft } from "../app/drafts";
import { noteServerMode } from "../app/remote";
import { REMOTE_OPS } from "../lib/remoteOps";
import { localBot } from "../peers/peerKey";
import { MockHost } from "../sessions/host";
import { createSessions } from "../sessions/sessions";
import { createStore, folderKey, selectUnreadTotal, setChatRoute, type ApprovalItem, type BridgeLike, type ClarifyItem, type MessageItem, type OutFile, type ReplyChip } from "./store";
import type { Bot, BridgeEvent, OpMap } from "../lib/protocol";
import type { BridgeStatus } from "../lib/bridge";
import type { ThreadOps } from "../threads/types";

const chip: ReplyChip = { source: "telegram", session_id: "another-chat", place: "Elsewhere", kind: "thread" };
const tick = () => new Promise((r) => setTimeout(r, 0));

async function fixture(refuseSend = false) {
  const calls: unknown[] = [];
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  let waiting = false;
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, p: { bot: string }) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: ["one", "two"].map(name => ({
        name, display_name: name, is_default: name === "one", status: "online", provider: "p", model: "m", description: "", running: false,
      })) };
      if (op === "chat.open") return { session_id: "s-" + p.bot, history_id: "initial", messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high", guarded_send: true };
      if (op === "chat.send") {
        calls.push(p);
        if (refuseSend) throw new Error("could not send");
        return { input_id: "request" };
      }
      if (waiting && p?.bot === "two") await delayed;
      return {};
    }) as BridgeLike["request"],
  };
  const store = createStore(bridge, { now: () => 123456 });
  await store.actions.init();
  await store.actions.selectBot("one");
  return { ...store, store, calls, delay: () => { waiting = true; }, release };
}

afterEach(() => {
  vi.restoreAllMocks();
  clearDrafts();
});

it("a missing bot cannot receive a setup message or replace the active chat", async () => {
  const f = await fixture();
  vi.spyOn(storeModule, "getStore").mockReturnValue(f.store);
  expect(await sendOnce("removed", "apply my template")).toBe(false);
  expect(f.calls).toEqual([]);
  expect(f.getState().selectedBot).toBe("one");
  expect(f.getState().chats.removed).toBeUndefined();
});

it("uses the send outcome even if trimming changed the setup text", async () => {
  const f = await fixture(true);
  vi.spyOn(storeModule, "getStore").mockReturnValue(f.store);
  expect(await sendOnce("one", "  remember my style  ")).toBe(false);
  expect(f.calls).toEqual([{ bot: "one", text: "remember my style", expected_session_id: "s-one" }]);
});

it("accepts a setup message once, including when a busy chat queues the next one", async () => {
  const f = await fixture();
  vi.spyOn(storeModule, "getStore").mockReturnValue(f.store);
  expect(await sendOnce("one", "hello")).toBe(true);
  f.dispatch({ type: "event", ev: { event: "turn.start", bot: "one" }, now: 123457 });
  expect(await sendOnce("one", "/apply template")).toBe(true);
  expect(f.calls).toHaveLength(1);
  expect(f.getState().chats.one.queue).toHaveLength(1);
});

it("an explicit action stays with the original bot while another chat opens", async () => {
  const f = await fixture();
  f.actions.setReplyTo(chip, "one");
  f.delay();
  const sending = f.actions.sendTo("two", "run this in two");
  expect(f.getState().selectedBot).toBe("two");
  await f.actions.selectBot("one");
  f.release();
  await sending;
  expect(f.getState().selectedBot).toBe("one");
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]).toMatchObject({ bot: "two", text: "run this in two" });
  expect(f.calls[0]).not.toHaveProperty("reply_to");
  expect(f.getState().replyTo.one).toEqual(chip);
});

it("an explicit action cannot consume a Reply there chip on the same bot", async () => {
  const f = await fixture();
  f.actions.setReplyTo(chip, "one");
  await f.actions.sendTo("one", "report");
  expect(f.calls).toHaveLength(1);
  expect(f.calls[0]).not.toHaveProperty("reply_to");
  expect(f.getState().replyTo.one).toEqual(chip);
});

it("plan and setup suggestions leave the original draft and indentation intact", async () => {
  const f = await fixture();
  const draft = "  def choice():\n    return '서울'  ";
  setDraft("one", draft);
  f.actions.prefill("start this plan");
  const combined = draft + "\nstart this plan";
  expect(f.getState().ui.draft).toMatchObject({ bot: "one", text: combined });
  setDraft("one", combined);
  f.actions.prefill("start this plan");
  expect(f.getState().ui.draft?.text).toBe(combined);
  expect(f.calls).toEqual([]);
});

it("only replaces the untouched suggestion for one plan, never the person's draft", async () => {
  const f = await fixture();
  const plan = { bot: "one", run: "dag:s/task" };
  const draft = "   참고 사항\n  들여쓰기  ";
  setDraft("one", draft);
  f.actions.prefill("start", plan);
  expect(f.getState().ui.draft?.text).toBe(draft + "\nstart");
  setDraft("one", draft + "\nstart");
  f.actions.prefill("edit", plan);
  expect(f.getState().ui.draft?.text).toBe(draft + "\nedit");
  setDraft("one", draft + "\nedit!");
  setDraft("one", draft + "\nedit");
  f.actions.prefill("start", plan);
  expect(f.getState().ui.draft?.text).toBe(draft + "\nedit\nstart");
  const latest = f.getState().ui.draft;
  f.actions.prefill("wrong bot", { ...plan, bot: "two" });
  expect(f.getState().ui.draft).toBe(latest);
  expect(f.calls).toEqual([]);
});

it("an outbox receipt or retry cannot cross a reset that kept the same session ID", async () => {
  const f = await fixture();
  f.dispatch({ type: "conn", status: "open" });
  const msg = { kind: "bot", target: "one", host: "local", session: "s-one",
    text: "earlier", wire: "earlier", reply: null } as const;
  expect(await f.actions.submitOutbox(msg)).toBe("failed");
  const original = { ...msg, historyId: "initial" };
  const sent = f.actions.submitOutbox(original);
  f.dispatch({ type: "chat.opened", bot: "one", now: 123457, res: {
    session_id: msg.session, history_id: "fresh", guarded_send: true, messages: [],
    running: false, lost: [], model: "m", provider: "p", reasoning: "high",
  } });
  expect(await sent).toBe("accepted");
  expect(await f.actions.submitOutbox(original)).toBe("failed");
  expect(f.calls).toEqual([{ bot: "one", text: "earlier", queued: true,
    expected_session_id: "s-one", expected_history_id: "initial" }]);
  expect(f.getState().chats.one.messages).toEqual([]);
});

for (const stage of ["before turn", "streaming", "answered", "ended"] as const) {
  it(`places a confirmed outbox row before its answer when acceptance arrives ${stage}`, async () => {
    const f = await fixture();
    f.dispatch({ type: "conn", status: "open" });
    const sending = f.actions.submitOutbox({ kind: "bot", target: "one", host: "local", session: "s-one", historyId: "initial",
      text: "question", wire: "question", reply: null });
    const emit = (ev: BridgeEvent) => f.dispatch({ type: "event", ev, now: 123457 });
    const settle = async () => { expect(await sending).toBe("accepted"); };
    if (stage === "before turn") await settle();
    emit({ event: "turn.start", bot: "one" });
    emit({ event: "delta", bot: "one", text: "answer" });
    if (stage === "streaming") await settle();
    emit({ event: "message", bot: "one", id: "final", text: "answer" });
    if (stage === "answered") await settle();
    emit({ event: "turn.end", bot: "one", outcome: "done" });
    if (stage === "ended") await settle();
    const chat = f.getState().chats.one;
    expect(chat.messages.map(m => m.text)).toEqual(["question", "answer"]);
    expect(chat.items.map(it => it.kind)).toEqual(["user", "activity", "assistant"]);
    expect(chat.items[0]).toMatchObject({ inputId: "request" });
    expect(storeModule.heldDrafts(f.getState(), {})).toEqual({});
    expect(f.calls).toHaveLength(1);
  });
}

for (const opened of ["unchanged", "already saved", "new session", "away and back"] as const) {
  it(`a delayed receipt after a second read of the same host respects the transcript (${opened})`, async () => {
    const f = await fixture();
    f.dispatch({ type: "conn", status: "open" });
    const sending = f.actions.submitOutbox({ kind: "bot", target: "one", host: "local", session: "s-one", historyId: "initial",
      text: "question", wire: "question", reply: null });
    const read = (session_id: string) => f.dispatch({ type: "chat.opened", bot: "one", now: 123457, res: {
      session_id, history_id: "initial", running: false, lost: [], model: "m", provider: "p", reasoning: "high", guarded_send: true,
      messages: opened === "already saved" ? [{ role: "user", id: "saved", text: "question", ts: 124 }] : [],
    } });
    if (opened === "away and back") read("s-two");
    read(opened === "new session" ? "s-two" : "s-one");
    expect(await sending).toBe("accepted");
    expect(f.calls).toHaveLength(1);
    const messages = f.getState().chats.one.messages;
    expect(messages.map(m => m.text)).toEqual(opened === "unchanged" || opened === "already saved" ? ["question"] : []);
    if (opened === "already saved") expect(messages[0].id).toBe("saved");
    expect(storeModule.heldDrafts(f.getState(), {})).toEqual({});
  });
}

it("an older message with the same words cannot absorb a newly confirmed question", async () => {
  const f = await fixture();
  f.dispatch({ type: "conn", status: "open" });
  const read = (ids: string[]) => f.dispatch({ type: "chat.opened", bot: "one", now: 123457, res: {
    session_id: "s-one", history_id: "initial", running: false, lost: [], model: "m", provider: "p", reasoning: "high", guarded_send: true,
    messages: ids.map((id, i) => ({ role: "user", id, text: "again", ts: 120 + 4 * i })),
  } });
  read(["old"]);
  const sending = f.actions.submitOutbox({ kind: "bot", target: "one", host: "local", session: "s-one", historyId: "initial",
    text: "again", wire: "again", reply: null });
  read(["old"]);
  expect(await sending).toBe("accepted");
  const rows = () => f.getState().chats.one.items.filter((m): m is MessageItem => m.kind === "user");
  expect(rows().map(m => m.text)).toEqual(["again", "again"]);
  read(["old"]);
  expect(rows().map(m => m.text)).toEqual(["again", "again"]);
  read(["old", "new"]);
  expect(rows().map(m => [m.id, m.inputId])).toEqual([["old", undefined], ["new", "request"]]);
  expect(f.calls).toHaveLength(1);
});

it("a late receipt settles the outbox without reviving a question removed by Clear", async () => {
  const f = await fixture();
  f.dispatch({ type: "conn", status: "open" });
  const result = f.actions.submitOutbox({ kind: "bot", target: "one", host: "local", session: "s-one", historyId: "initial",
    text: "cleared question", wire: "cleared question", reply: null });
  f.dispatch({ type: "event", ev: { event: "turn.start", bot: "one" }, now: 123457 });
  f.dispatch({ type: "event", ev: { event: "message", bot: "one", id: "final", text: "cleared answer" }, now: 123458 });
  f.dispatch({ type: "event", ev: { event: "turn.end", bot: "one", outcome: "done" }, now: 123459 });
  const chat = f.getState().chats.one;
  f.dispatch({ type: "chat.cleared", bot: "one", previous: new Set(chat.items.map(it => it.id)), turn: chat.turnSeq });
  expect(await result).toBe("accepted");
  expect(f.getState().chats.one.items).toEqual([]);
  expect(f.calls).toHaveLength(1);
});

it("a watch sent during a running answer stays between the old and new replies", async () => {
  const f = await fixture();
  f.dispatch({ type: "conn", status: "open" });
  const emit = (ev: BridgeEvent) => f.dispatch({ type: "event", ev, now: 123457 });
  emit({ event: "turn.start", bot: "one" });
  const result = f.actions.sendWatch("one", "s-one", "watch question");
  for (const id of ["old", "new"]) {
    if (id === "new") emit({ event: "turn.start", bot: "one" });
    emit({ event: "message", bot: "one", id, text: id });
    emit({ event: "turn.end", bot: "one", outcome: "done" });
  }
  expect(await result).toBe("accepted");
  expect(f.getState().chats.one.messages.map(m => m.text)).toEqual(["old", "watch question", "new"]);
  expect(f.calls).toHaveLength(1);
});

it("a late outbox acknowledgement never inserts its text into a replacement host", async () => {
  const f = await fixture();
  f.dispatch({ type: "conn", status: "open" });
  const sending = f.actions.submitOutbox({ kind: "bot", target: "one", host: "local", session: "s-one", historyId: "initial",
    text: "sent to A", wire: "sent to A", reply: null });
  f.dispatch({ type: "bots", bots: f.getState().bots.map(bot => bot.name === "one" ? {
    ...bot, host: { kind: "ssh", host: "replacement", peer: "p", label: "B" },
  } : bot) });
  expect(await sending).toBe("accepted");
  expect(f.calls).toHaveLength(1);
  expect(f.getState().chats.one.items.filter(it => it.kind === "user")).toEqual([]);
});

it("rejects an already replaced owner and keeps a late receipt out of a new connection", async () => {
  const f = await fixture();
  f.dispatch({ type: "conn", status: "open" });
  const msg = { kind: "bot", target: "one", host: "local", session: "s-one", historyId: "initial",
    text: "original", wire: "original", reply: null } as const;
  expect(await f.actions.submitOutbox({ ...msg, host: "past" })).toBe("failed");
  expect(f.calls).toEqual([]);
  const sending = f.actions.submitOutbox(msg);
  f.dispatch({ type: "conn", status: "closed" });
  f.dispatch({ type: "conn", status: "open" });
  expect(await sending).toBe("accepted");
  expect(f.calls).toHaveLength(1);
  expect(f.getState().chats.one.items.filter(it => it.kind === "user")).toEqual([]);
});

it("sendWatch refuses a replacement host whose chat has not reopened yet (via chat.host check while guardedSend stays intact)", async () => {
  const f = await fixture();
  f.dispatch({ type: "conn", status: "open" });
  f.dispatch({ type: "bots", bots: f.getState().bots.map(bot => bot.name === "one" ? {
    ...bot, host: { kind: "ssh", host: "replacement", peer: "p", label: "B" },
  } : bot) });
  expect(f.getState().chats.one.guardedSend).toBeDefined();
  expect(await f.actions.sendWatch("one", "s-one", "Watch feedback")).toBe("failed");
  expect(f.calls).toEqual([]);
  expect(f.getState().chats.one.items.filter(it => it.kind === "user")).toEqual([]);
});

it("B1: refuses sends to a replacement host before reopen (keeping user text with target-changed error) and never drops expected_session_id", async () => {
  const f = await fixture();
  f.dispatch({ type: "conn", status: "open" });
  f.dispatch({ type: "bots", bots: f.getState().bots.map(bot => bot.name === "one" ? {
    ...bot, host: { kind: "ssh", host: "replacement", peer: "p", label: "B" },
  } : bot) });

  // Normal send must NOT go out without expected_session_id to the new host; text is kept with target-changed notice.
  await f.actions.send("must not reach B unprotected");
  expect(f.calls).toEqual([]);
  const kept = f.getState().chats.one.items.find(i => i.kind === "user" && i.text === "must not reach B unprotected");
  expect(kept).toMatchObject({ text: "must not reach B unprotected" });
  expect(kept && "error" in kept ? kept.error : "").toBeTruthy();

  // File send also refuses before attaching or sending to B.
  const png: OutFile = { name: "a.png", size: 8, kind: "image", attach: "image", url: null, read: async () => "iVBORw0KGgo=" };
  await expect(f.actions.sendWithFiles("pic for A", [png])).rejects.toThrow();
  expect(f.calls).toEqual([]);
});

it("B1 & B2: a bot that briefly drops from bots.list and returns on the SAME host keeps guardedSend, expected_session_id, outbox readiness, and WatchLine", async () => {
  let emit: (ev: BridgeEvent) => void = () => {};
  let botsList: Bot[] = [{
    name: "one", display_name: "one", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false,
  }];
  const sends: Record<string, unknown>[] = [];
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: (h) => ((emit = h), () => {}),
    onStatus: () => () => {},
    request: (async (op: string, p: Record<string, unknown>) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: botsList };
      if (op === "chat.open") return { session_id: "s-one", history_id: "initial", messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high", guarded_send: true };
      if (op === "chat.send") {
        sends.push(p);
        return { input_id: `in-${sends.length}` };
      }
      return {};
    }) as BridgeLike["request"],
  };
  const store = createStore(bridge, { now: () => 150_000 });
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });
  await store.actions.selectBot("one");
  setDraft("one", "my unsent draft");

  // Bot briefly vanishes from bots.list (e.g. peer re-register / resync) while socket stays open, then returns on the same host.
  const savedBots = botsList;
  botsList = [];
  emit({ event: "bots.update", bot: "" } as BridgeEvent);
  await tick();
  await tick();
  botsList = savedBots;
  emit({ event: "bots.update", bot: "" } as BridgeEvent);
  await tick();
  await tick();
  await store.actions.selectBot("one");

  // guardedSend must still be intact (required for phone outbox `ready`), sends keep expected_session_id, and WatchLine / submitOutbox succeed.
  expect(store.getState().chats.one.guardedSend).toBeDefined();
  await store.actions.send("protected after brief drop");
  expect(sends[0]).toMatchObject({ bot: "one", text: "protected after brief drop", expected_session_id: "s-one" });

  expect(await store.actions.sendWatch("one", "s-one", "watch feedback")).toBe("accepted");
  expect(await store.actions.submitOutbox({
    kind: "bot", target: "one", host: "local", session: "s-one", historyId: "initial",
    text: "queued on phone", wire: "queued on phone", reply: null,
  })).toBe("accepted");
  expect(store.getState().chats.one.items.flatMap(i => i.kind === "user" ? [i.text] : [])).toEqual([
    "protected after brief drop",
    "watch feedback",
    "queued on phone",
  ]);
});

it("a late outbox or watch acknowledgement does not land after a real host round-trip (A -> B -> A)", async () => {
  const f = await fixture();
  f.dispatch({ type: "conn", status: "open" });
  const originalBots = f.getState().bots;
  const movedBots: typeof originalBots = originalBots.map(bot => bot.name === "one" ? {
    ...bot, host: { kind: "ssh" as const, host: "replacement", peer: "p", label: "B" },
  } : bot);

  const outboxSend = f.actions.submitOutbox({
    kind: "bot", target: "one", host: "local", session: "s-one", historyId: "initial",
    text: "outbox before host swap", wire: "outbox before host swap", reply: null,
  });
  f.dispatch({ type: "bots", bots: movedBots });
  f.dispatch({ type: "bots", bots: originalBots });
  expect(await outboxSend).toBe("accepted");
  expect(f.getState().chats.one.items.filter(it => it.kind === "user")).toEqual([]);
});

it("drops a late chat.open from an old host after a same-named bot moves to a new host", async () => {
  let resolveOldOpen!: (v: unknown) => void;
  let interceptOpen = false;
  const sends: unknown[] = [];
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, p: { bot: string }) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: [{
        name: "one", display_name: "one", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false,
      }] };
      if (op === "chat.open") {
        if (interceptOpen) {
          interceptOpen = false;
          return new Promise<unknown>(resolve => { resolveOldOpen = resolve; });
        }
        return { session_id: "s-local", messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high", guarded_send: true };
      }
      if (op === "chat.send") {
        sends.push(p);
        return { input_id: "in-1" };
      }
      return {};
    }) as BridgeLike["request"],
  };
  const store = createStore(bridge, { now: () => 200_000 });
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });

  interceptOpen = true;
  const oldRead = store.actions.refreshMain("one");
  store.dispatch({
    type: "bots",
    bots: [{
      name: "one", display_name: "one", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false,
      host: { kind: "ssh", host: "replacement", peer: "p", label: "B" },
    }],
  });

  resolveOldOpen({
    session_id: "s-stale-local",
    messages: [{ id: "w-2", role: "assistant", text: "Late old host message", ts: 150 }],
    running: false, lost: [], model: "m", provider: "p", reasoning: "high", guarded_send: true,
  });
  await oldRead;

  expect(store.getState().chats.one.sessionId).not.toBe("s-stale-local");
  expect(store.getState().chats.one.items.filter(i => i.kind === "assistant")).toEqual([]);
  expect(await store.actions.sendWatch("one", "s-stale-local", "feedback")).toBe("failed");
  expect(sends).toEqual([]);
});

it("B7 & B6: clears old-host server rows, settles in-flight steers, and preserves turnSeq, sideDraft, and mismatched held user rows on reopen", async () => {
  let steerResolve!: (v: unknown) => void;
  const sends: unknown[] = [];
  let nextSession = "s-local";
  let nextMessages: unknown[] = [{ id: "w-1", role: "assistant", text: "Old host watch alert", ts: 100, watch: { name: "daily", ts: 100 } }];
  let nextRunning = true;
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, p: Record<string, unknown>) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: [{
        name: "one", display_name: "one", is_default: true, status: "online", provider: "p", model: "m", description: "", running: true,
      }] };
      if (op === "chat.open") {
        return { session_id: nextSession, messages: nextMessages, running: nextRunning, lost: [{ id: "lost-1", text: "old lost" }], model: "m", provider: "p", reasoning: "high", guarded_send: true };
      }
      if (op === "chat.steer") {
        return new Promise<unknown>(r => { steerResolve = r; });
      }
      if (op === "chat.send") {
        sends.push(p);
        return { input_id: "in-1" };
      }
      return {};
    }) as BridgeLike["request"],
  };
  const store = createStore(bridge, { now: () => 210_000 });
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });
  const firstTurnId = store.getState().chats.one.turn?.id;
  expect(firstTurnId).toBe("one-t1");

  // Add an old-host approval card, sideDraft, an in-flight steer, and a waiting held row behind it.
  store.dispatch({
    type: "event",
    ev: { event: "approval.request", bot: "one", request_id: "req-old", title: "Run rm", command: "rm -rf /tmp/x", choices: ["once", "deny"] },
    now: 210_050,
  });
  store.dispatch({ type: "side.edit", bot: "one", text: "side question draft" });
  await store.actions.send("in-flight steer to A");
  await store.actions.send("held behind steer for A");
  await tick();

  // Move "one" to replacement host B and reopen with running: true, empty messages.
  store.dispatch({
    type: "bots",
    bots: [{
      name: "one", display_name: "one", is_default: true, status: "online", provider: "p", model: "m", description: "", running: true,
      host: { kind: "ssh", host: "replacement", peer: "p", label: "B" },
    }],
  });
  nextSession = "s-new-host";
  nextMessages = [];
  nextRunning = true;
  await store.actions.refreshMain("one");

  // Late steer ACK from old host A arrives now: must NOT mark the row as steered/read on host B.
  steerResolve({ status: "queued" });
  await tick();

  const chatB = store.getState().chats.one;
  expect(chatB.sessionId).toBe("s-new-host");
  // Old-host server rows and approval cards are gone; turnSeq incremented monotonically to one-t2 (not reset to one-t1).
  expect(chatB.items.filter(i => i.kind === "assistant" || i.kind === "approval")).toEqual([]);
  expect(chatB.turn?.id).toBe("one-t2");
  expect(chatB.sideDraft).toEqual({ text: "side question draft" });

  const userRows = chatB.items.filter((i): i is MessageItem => i.kind === "user");
  expect(userRows.map(r => r.text)).toEqual(["in-flight steer to A", "held behind steer for A"]);
  expect(userRows[0]).toMatchObject({ steerUnknown: true });
  expect(userRows[0]).not.toHaveProperty("steered");
  expect(userRows[0]).not.toHaveProperty("autoSteer");
  expect(userRows[1]).toMatchObject({ held: true });
  expect(userRows[1]).not.toHaveProperty("autoSteer");
  expect(store.actions.heldMismatch("one", userRows[0].id)).toBe(true);
  expect(store.actions.heldMismatch("one", userRows[1].id)).toBe(true);

  // Even after host B's turn ends, old-host held message must never auto-send to host B.
  store.dispatch({ type: "event", ev: { event: "turn.end", bot: "one", outcome: "done" }, now: 211_000 });
  await tick();
  expect(sends).toEqual([]);
});

it("B3: chat.opened without a.host while bot list is momentarily empty never overwrites a known host with undefined", async () => {
  const f = await fixture();
  f.dispatch({ type: "conn", status: "open" });
  const originalBots = f.getState().bots;
  expect(f.getState().chats.one.host).toBe("local");

  // Bot list empties briefly while a chat.opened without a.host is dispatched.
  f.dispatch({ type: "bots", bots: [] });
  f.dispatch({
    type: "chat.opened",
    bot: "one",
    now: 125_000,
    res: {
      session_id: "s-one",
      guarded_send: true,
      messages: [{ id: "m-local", role: "assistant", text: "Local answer", ts: 120 }],
      running: false,
      lost: [],
      model: "m",
      provider: "p",
      reasoning: "high",
    },
  });
  expect(f.getState().chats.one.host).toBe("local");

  // Bot returns on the same host -> sendWatch succeeds without needing another open.
  f.dispatch({ type: "bots", bots: originalBots });
  expect(await f.actions.sendWatch("one", "s-one", "watch ok")).toBe("accepted");

  // Later move to a new host -> known "local" host was preserved, so reopen clears old local history.
  const moved = originalBots.map(b => b.name === "one" ? { ...b, host: { kind: "ssh" as const, peer: "p", host: "other", label: "B" } } : b);
  f.dispatch({ type: "bots", bots: moved });
  f.dispatch({
    type: "chat.opened",
    bot: "one",
    now: 126_000,
    res: { session_id: "s-b", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" },
  });
  expect(f.getState().chats.one.items.filter(i => i.kind === "assistant")).toEqual([]);
});

it("B4: first open of an SSH bot before bots.list arrives and reconnect read across a host swap recover without sticking in Loading or stale", async () => {
  let statusCb = null as ((s: BridgeStatus) => void) | null;
  let resolveFirstOpen!: (v: unknown) => void;
  let openPhase: "first-ssh" | "reconnect-old" | "reconnect-new" = "first-ssh";
  let resolveOldReconnect!: (v: unknown) => void;
  const sends: Record<string, unknown>[] = [];
  const sshA: Bot = {
    name: "p:kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false,
    host: { kind: "ssh", peer: "p", host: "host-a.example", label: "A" },
  };
  const sshB: Bot = {
    ...sshA,
    host: { kind: "ssh", peer: "p", host: "host-b.example", label: "B" },
  };
  let listedBots: Bot[] = [sshA];

  const bridge: BridgeLike = {
    connect: async () => statusCb?.("open"),
    onAny: () => () => {},
    onStatus: (h) => ((statusCb = h), () => {}),
    request: (async (op: string, p: Record<string, unknown>) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: listedBots };
      if (op === "chat.open") {
        if (openPhase === "first-ssh") return new Promise<unknown>(r => { resolveFirstOpen = r; });
        if (openPhase === "reconnect-old") return new Promise<unknown>(r => { resolveOldReconnect = r; });
        return { session_id: "s-host-b", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      if (op === "chat.send") {
        sends.push(p);
        return { input_id: "in-b" };
      }
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 300_000 });
  store.dispatch({ type: "conn", status: "open" });

  // 1) Start selecting/reading an SSH bot BEFORE bots are populated in state.bots.
  const firstSelect = store.actions.selectBot("p:kami");
  await tick();
  store.dispatch({ type: "bots", bots: [sshA] });
  resolveFirstOpen({ session_id: "s-host-a", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" });
  await firstSelect;
  await tick();
  expect(store.getState().chats["p:kami"]?.loaded).toBe(true);
  expect(store.getState().chats["p:kami"]?.sessionId).toBe("s-host-a");

  // 2) Reconnect marks chat stale; while re-read is in flight on host A, bot moves to host B and old reply resolves.
  openPhase = "reconnect-old";
  await store.actions.init();
  statusCb?.("closed");
  expect(store.getState().chats["p:kami"].stale).toBe(true);
  statusCb?.("open");
  await tick();
  await tick();

  listedBots = [sshB];
  openPhase = "reconnect-new";
  store.dispatch({ type: "bots", bots: [sshB] });
  resolveOldReconnect({ session_id: "s-host-a-stale", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" });
  for (let i = 0; i < 6; i++) await tick();

  expect(store.getState().chats["p:kami"].stale).toBe(false);
  expect(store.getState().chats["p:kami"].sessionId).toBe("s-host-b");
  await store.actions.send("goes out to host B after reopen");
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ bot: "p:kami", text: "goes out to host B after reopen", expected_session_id: "s-host-b" });
});

it("B5: drops late thread.open, thread.list, and her.open responses from an old host so old-host messages never mix under the new host", async () => {
  let resolveOldThreadOpen!: (v: unknown) => void;
  let resolveOldHerOpen!: (v: unknown) => void;
  let interceptOld = true;
  const botA: Bot = {
    name: "p:kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false,
    host: { kind: "ssh", peer: "p", host: "host-a.example", label: "A" },
  };
  const botB: Bot = {
    ...botA,
    host: { kind: "ssh", peer: "p", host: "host-b.example", label: "B" },
  };
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: [botA] };
      if (op === "chat.open") return { session_id: "s-a", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      if (op === "thread.list") return { threads: [{ thread: "th-1", title: "Shared id", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 }] };
      if (op === "thread.open") {
        if (interceptOld) return new Promise<unknown>(r => { resolveOldThreadOpen = r; });
        return { thread: "th-1", messages: [{ id: "b-msg", role: "assistant", text: "From host B thread", ts: 200 }], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      if (op === "her.open") {
        if (interceptOld) return new Promise<unknown>(r => { resolveOldHerOpen = r; });
        return { session: "her-shared", session_id: "her-shared", messages: [{ id: "b-her", role: "assistant", text: "From host B her", ts: 200 }], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 350_000 });
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });

  const openingThread = store.actions.openThread("p:kami", "th-1");
  const openingHer = store.actions.openHer("p:kami");
  await tick();

  // Bot moves to host B while thread.open and her.open for host A are still in flight.
  interceptOld = false;
  store.dispatch({ type: "bots", bots: [botB] });

  resolveOldThreadOpen({
    thread: "th-1",
    messages: [{ id: "a-msg", role: "assistant", text: "OLD HOST A THREAD SECRET", ts: 100 }],
    running: false, lost: [], model: "m", provider: "p", reasoning: "high",
  });
  resolveOldHerOpen({
    session: "her-shared",
    session_id: "her-shared",
    messages: [{ id: "a-her", role: "assistant", text: "OLD HOST A HER SECRET", ts: 100 }],
    running: false, lost: [], model: "m", provider: "p", reasoning: "high",
  });
  await openingThread;
  await openingHer;
  for (let i = 0; i < 5; i++) await tick();

  // Now ensure host B opens cleanly and zero old-host messages remain in either conversation.
  await store.actions.openThread("p:kami", "th-1");
  await store.actions.openHer("p:kami");
  const thItems = store.getState().chats[folderKey("p:kami", "th-1")]?.items ?? [];
  const herItems = store.getState().chats[folderKey("p:kami", "her-shared")]?.items ?? [];
  expect(thItems.flatMap(i => i.kind === "assistant" ? [i.text] : [])).toEqual(["From host B thread"]);
  expect(herItems.flatMap(i => i.kind === "assistant" ? [i.text] : [])).toEqual(["From host B her"]);
});

it("F2: a host swap during an in-flight refresh of an already-open main, thread, or her chat re-opens on the new host instead of locking hostChanged forever", async () => {
  let emit: (ev: BridgeEvent) => void = () => {};
  let resolveOldMain!: (v: unknown) => void;
  let resolveOldThread!: (v: unknown) => void;
  let resolveOldHer!: (v: unknown) => void;
  let holdOldReads = false;
  const botA: Bot = {
    name: "p:kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false,
    host: { kind: "ssh", peer: "p", host: "host-a.example", label: "A" },
  };
  const botB: Bot = {
    ...botA,
    host: { kind: "ssh", peer: "p", host: "host-b.example", label: "B" },
  };
  let currentBots: Bot[] = [botA];
  const sends: Record<string, unknown>[] = [];

  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: (h) => ((emit = h), () => {}),
    onStatus: () => () => {},
    request: (async (op: string, params: Record<string, unknown>) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: currentBots };
      if (op === "thread.list") {
        return { threads: [{ thread: "th-1", title: "Shared", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 }] };
      }
      if (op === "chat.open") {
        if (holdOldReads) return new Promise<unknown>((r) => { resolveOldMain = r; });
        const onB = currentBots[0]?.host?.host === "host-b.example";
        return {
          session_id: onB ? "s-host-b" : "s-host-a",
          guarded_send: true,
          messages: [{ id: onB ? "mb" : "ma", role: "assistant", text: onB ? "Host B main" : "Host A main", ts: onB ? 200 : 100 }],
          running: false, lost: [], model: "m", provider: "p", reasoning: "high",
        };
      }
      if (op === "thread.open") {
        if (holdOldReads) return new Promise<unknown>((r) => { resolveOldThread = r; });
        const onB = currentBots[0]?.host?.host === "host-b.example";
        return {
          thread: "th-1",
          messages: [{ id: onB ? "tb" : "ta", role: "assistant", text: onB ? "Host B thread" : "Host A thread", ts: onB ? 200 : 100 }],
          running: false, lost: [], model: "m", provider: "p", reasoning: "high",
        };
      }
      if (op === "her.open") {
        if (holdOldReads) return new Promise<unknown>((r) => { resolveOldHer = r; });
        const onB = currentBots[0]?.host?.host === "host-b.example";
        return {
          session: onB ? "her-b" : "her-a",
          session_id: onB ? "her-b" : "her-a",
          messages: [{ id: onB ? "hb" : "ha", role: "assistant", text: onB ? "Host B her" : "Host A her", ts: onB ? 200 : 100 }],
          running: false, lost: [], model: "m", provider: "p", reasoning: "high",
        };
      }
      if (op === "chat.send") {
        sends.push(params);
        return { input_id: `in-${sends.length}` };
      }
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 400_000 });
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });
  await store.actions.selectBot("p:kami");
  await store.actions.openThread("p:kami", "th-1");
  await store.actions.openHer("p:kami");
  const thKey = folderKey("p:kami", "th-1");
  expect(store.getState().chats["p:kami"].loaded).toBe(true);
  expect(store.getState().chats[thKey].loaded).toBe(true);

  // Start routine refreshes on already-open chats while still on host A.
  holdOldReads = true;
  const mainRefresh = store.actions.refreshMain("p:kami");
  // Move herSessionchat to stale-free in-flight her.open and thread open:
  store.dispatch({ type: "chat.failed", bot: thKey, message: "refreshing" });
  const thRefresh = store.actions.openThread("p:kami", "th-1");
  const herRefresh = store.actions.openHer("p:kami");
  await tick();

  // Host changes to B via bots.update while old host A reads are still in flight.
  holdOldReads = false;
  currentBots = [botB];
  emit({ event: "bots.update", bot: "" } as BridgeEvent);
  for (let i = 0; i < 4; i++) await tick();

  // Complete late old-host responses.
  resolveOldMain?.({
    session_id: "s-host-a",
    guarded_send: true,
    messages: [{ id: "ma-late", role: "assistant", text: "Late host A main", ts: 110 }],
    running: false, lost: [], model: "m", provider: "p", reasoning: "high",
  });
  resolveOldThread?.({
    thread: "th-1",
    messages: [{ id: "ta-late", role: "assistant", text: "Late host A thread", ts: 110 }],
    running: false, lost: [], model: "m", provider: "p", reasoning: "high",
  });
  resolveOldHer?.({
    session: "her-a",
    session_id: "her-a",
    messages: [{ id: "ha-late", role: "assistant", text: "Late host A her", ts: 110 }],
    running: false, lost: [], model: "m", provider: "p", reasoning: "high",
  });
  await Promise.allSettled([mainRefresh, thRefresh, herRefresh]);
  for (let i = 0; i < 8; i++) await tick();

  expect(store.getState().chats["p:kami"].hostChanged).toBeFalsy();
  expect(store.getState().chats["p:kami"].sessionId).toBe("s-host-b");
  expect(store.getState().chats[thKey].hostChanged).toBeFalsy();
  expect(store.getState().herSession["p:kami"]).toBe("her-b");

  // Sending on the main chat and thread now succeeds against host B instead of refusing with oob.target forever.
  await store.actions.selectBot("p:kami");
  await store.actions.send("hello host B");
  await store.actions.threadSend("p:kami", "th-1", "hello thread B");
  expect(sends).toEqual([
    expect.objectContaining({ bot: "p:kami", text: "hello host B", expected_session_id: "s-host-b" }),
    expect.objectContaining({ bot: "p:kami", session: "th-1", text: "hello thread B" }),
  ]);
});

it("F3: after a host round-trip (A -> B -> A) before reopen, refused and waiting rows report heldMismatch instead of deadlocking on retry, and reopen unblocks sending", async () => {
  const botA: Bot = {
    name: "p:kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: true,
    host: { kind: "ssh", peer: "p", host: "host-a.example", label: "A" },
  };
  const botB: Bot = {
    ...botA,
    host: { kind: "ssh", peer: "p", host: "host-b.example", label: "B" },
  };
  let runningOnOpen = true;
  let sessionOnOpen = "s-host-a";
  const steers: Record<string, unknown>[] = [];
  const sends: Record<string, unknown>[] = [];
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, params: Record<string, unknown>) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: [botA] };
      if (op === "chat.open") {
        return { session_id: sessionOnOpen, guarded_send: true, messages: [], running: runningOnOpen, lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      if (op === "chat.steer") {
        steers.push(params);
        throw new Error("steer refused");
      }
      if (op === "chat.send") {
        sends.push(params);
        return { input_id: `in-${sends.length}` };
      }
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 420_000 });
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });
  await store.actions.selectBot("p:kami");

  // Queue a held message while a turn runs on host A.
  await store.actions.send("queued before roundtrip");
  await tick();
  const queuedRow = store.getState().chats["p:kami"].items.find((i): i is MessageItem => i.kind === "user" && i.text === "queued before roundtrip")!;
  expect(queuedRow.held).toBe(true);
  expect(steers).toMatchObject([{ bot: "p:kami", text: "queued before roundtrip" }]);

  // Host round-trips A -> B -> A before any reopen completes.
  store.dispatch({ type: "bots", bots: [botB] });
  store.dispatch({ type: "bots", bots: [botA] });
  expect(store.getState().chats["p:kami"].hostChanged).toBe(true);

  // Existing queued row must report heldMismatch so the user can unqueue it before reopen.
  expect(store.actions.heldMismatch("p:kami", queuedRow.id)).toBe(true);
  store.actions.unqueueChanged("p:kami", queuedRow.id);
  expect(store.getState().chats["p:kami"].queue ?? []).toEqual([]);

  // Sending before reopen is refused; the refused row must also report heldMismatch and must NOT enter a stuck held queue on retryMessage.
  await store.actions.send("after roundtrip");
  expect(sends).toEqual([]);
  const refused = store.getState().chats["p:kami"].items.find((i): i is MessageItem => i.kind === "user" && i.text === "after roundtrip")!;
  expect(refused.error).toBeTruthy();
  expect(store.actions.heldMismatch("p:kami", refused.id)).toBe(true);
  await store.actions.retryMessage("p:kami", refused.id);
  await tick();
  const afterRetry = store.getState().chats["p:kami"].items.find((i): i is MessageItem => i.kind === "user" && i.id === refused.id)!;
  expect(Boolean(afterRetry.held)).toBe(false);
  expect(store.getState().chats["p:kami"].queue ?? []).toEqual([]);
  expect(steers).toHaveLength(1);

  // Unblocking event: re-opening the chat clears hostChanged and restores protected sending.
  runningOnOpen = false;
  sessionOnOpen = "s-host-a-reopened";
  await store.actions.refreshMain("p:kami");
  expect(store.getState().chats["p:kami"].hostChanged).toBeFalsy();
  await store.actions.send("sent after reopen");
  expect(sends).toEqual([
    expect.objectContaining({ bot: "p:kami", text: "sent after reopen", expected_session_id: "s-host-a-reopened" }),
  ]);
});

it("F4: answerRoute refuses to send a thread move suggestion card from old host A to replacement host B", async () => {
  const botA: Bot = {
    name: "p:kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false,
    host: { kind: "ssh", peer: "p", host: "host-a.example", label: "A" },
  };
  const botB: Bot = {
    ...botA,
    host: { kind: "ssh", peer: "p", host: "host-b.example", label: "B" },
  };
  const sends: Record<string, unknown>[] = [];
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, params: Record<string, unknown>) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: [botA] };
      if (op === "chat.open") return { session_id: "s-a", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      if (op === "thread.list") {
        return {
          threads: [
            { thread: "th-1", title: "Open thread", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 },
            { thread: "th-cold", title: "Cold thread", cwd: "", started_at: 11, running: false, needs: false, message_count: 1 },
          ],
        };
      }
      if (op === "thread.open") {
        return { thread: String(params.thread), messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      if (op === "chat.send") {
        sends.push(params);
        return { input_id: `in-${sends.length}` };
      }
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 440_000 });
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });
  await store.actions.selectBot("p:kami");
  await store.actions.openThread("p:kami", "th-1");

  // Seed two route suggestion cards in host A's main chat: one for already-open th-1, one for unopened th-cold.
  store.dispatch({ type: "local.user", bot: "p:kami", id: "u-1", text: "secret for host A thread", now: 440_100 });
  store.dispatch({
    type: "thread.note",
    bot: "p:kami",
    message: "u-1",
    item: { kind: "threadRoute", id: "route-1", ts: 440.1, bot: "p:kami", thread: "th-1", title: "Open thread", text: "secret for host A thread" },
  });
  store.dispatch({
    type: "thread.note",
    bot: "p:kami",
    message: "u-1",
    item: { kind: "threadRoute", id: "route-2", ts: 440.2, bot: "p:kami", thread: "th-cold", title: "Cold thread", text: "secret for host A cold thread" },
  });

  // Bot moves to host B before main chat re-opens.
  store.dispatch({ type: "bots", bots: [botB] });

  await store.actions.answerRoute("p:kami", "route-1", "send");
  await store.actions.answerRoute("p:kami", "route-2", "send");
  expect(sends).toEqual([]);
  const card1 = store.getState().chats["p:kami"].items.find((i) => i.kind === "threadRoute" && i.id === "route-1");
  const card2 = store.getState().chats["p:kami"].items.find((i) => i.kind === "threadRoute" && i.id === "route-2");
  expect(card1 && "error" in card1 ? card1.error : "").toBeTruthy();
  expect(card2 && "error" in card2 ? card2.error : "").toBeTruthy();

  // Unblocking events: user can dismiss via "keep", and re-opening on host B clears old-host route cards.
  await store.actions.answerRoute("p:kami", "route-1", "keep");
  expect(store.getState().chats["p:kami"].items.find((i) => i.kind === "threadRoute" && i.id === "route-1")).toMatchObject({ done: "kept" });
});

it("F5: drops late thread.list and thread.create responses from an old host after a host swap", async () => {
  let resolveOldList!: (v: unknown) => void;
  let resolveOldCreate!: (v: unknown) => void;
  let holdList = false;
  const botA: Bot = {
    name: "p:kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false,
    host: { kind: "ssh", peer: "p", host: "host-a.example", label: "A" },
  };
  const botB: Bot = {
    ...botA,
    host: { kind: "ssh", peer: "p", host: "host-b.example", label: "B" },
  };
  let emit: (ev: BridgeEvent) => void = () => {};
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: (h) => ((emit = h), () => {}),
    onStatus: () => () => {},
    request: (async (op: string) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: [botA] };
      if (op === "chat.open") return { session_id: "s-a", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      if (op === "thread.list") {
        if (holdList) return new Promise<unknown>((r) => { resolveOldList = r; });
        return { threads: [] };
      }
      if (op === "thread.create") {
        return new Promise<unknown>((r) => { resolveOldCreate = r; });
      }
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 460_000 });
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });

  // Trigger an in-flight thread.list (via bot.restarted) and an in-flight thread.create on old host A.
  holdList = true;
  emit({ event: "bot.restarted", bot: "p:kami", ok: true } as BridgeEvent);
  const creating = store.actions.newThread("p:kami");
  await tick();

  // Swap to host B without starting a newer thread.list, then resolve old host A's thread.list and thread.create.
  store.dispatch({ type: "bots", bots: [botB] });
  resolveOldList({
    threads: [{ thread: "th-old-a-list", title: "Old host A listed", cwd: "", started_at: 50, running: false, needs: false, message_count: 2 }],
  });
  resolveOldCreate({
    thread: "th-old-a-created",
    title: "Old host A created",
    cwd: "",
    started_at: 60,
    running: false,
    needs: false,
    message_count: 0,
    model: "m",
    provider: "p",
    reasoning: "high",
  });
  const createdId = await creating;
  for (let i = 0; i < 4; i++) await tick();

  expect(createdId).toBeNull();
  expect(store.getState().threads["p:kami"] ?? []).toEqual([]);
  expect(store.getState().chats[folderKey("p:kami", "th-old-a-created")]).toBeUndefined();
});

it("C1: respondApproval, respondClarify, interrupt, and threadInterrupt refuse to send to a replacement host before reopen and after chat.failed", async () => {
  const botA: Bot = {
    name: "p:kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: true,
    host: { kind: "ssh", peer: "p", host: "host-a.example", label: "A" },
  };
  const botB: Bot = {
    ...botA,
    host: { kind: "ssh", peer: "p", host: "host-b.example", label: "B" },
  };
  let hostBOffline = false;
  let sessionTag = "s-a";
  const sent: { op: string; params: Record<string, unknown> }[] = [];
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, params: Record<string, unknown>) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: [botA] };
      if (op === "chat.open") {
        if (hostBOffline) throw new Error("host B unreachable");
        return { session_id: sessionTag, guarded_send: true, messages: [], running: sessionTag === "s-a", lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      if (op === "thread.list") {
        return { threads: [{ thread: "th-1", title: "Thread 1", cwd: "", started_at: 10, running: sessionTag === "s-a", needs: false, message_count: 1 }] };
      }
      if (op === "thread.open") {
        if (hostBOffline) throw new Error("host B unreachable");
        return { thread: String(params.thread), messages: [], running: sessionTag === "s-a", lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      if (op === "approval.respond" || op === "clarify.respond" || op === "chat.interrupt") {
        sent.push({ op, params });
        return {};
      }
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 500_000 });
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });
  await store.actions.selectBot("p:kami");
  await store.actions.openThread("p:kami", "th-1");
  await store.actions.openThread("p:kami", null);

  const thKey = folderKey("p:kami", "th-1");
  store.dispatch({
    type: "event",
    ev: { event: "approval.request", bot: "p:kami", request_id: "ap-main", title: "Run rm?", command: "rm -rf /tmp/x", choices: ["deny", "once"] },
    now: 500_100,
  });
  store.dispatch({
    type: "event",
    ev: { event: "clarify.request", bot: "p:kami", request_id: "cl-main", question: "Which region?", choices: ["Seoul", "Tokyo"] },
    now: 500_200,
  });
  store.dispatch({
    type: "event",
    ev: { event: "approval.request", bot: "p:kami", session: "th-1", request_id: "ap-th", title: "Deploy?", command: "deploy", choices: ["deny", "once"] },
    now: 500_300,
  });
  store.dispatch({
    type: "event",
    ev: { event: "clarify.request", bot: "p:kami", session: "th-1", request_id: "cl-th", question: "Target env?", choices: ["staging", "prod"] },
    now: 500_400,
  });

  // Bot moves to host B while old-host cards and live turns are still on screen.
  store.dispatch({ type: "bots", bots: [botB] });

  await store.actions.respondApproval("ap-main", "once", "p:kami");
  await store.actions.respondClarify("cl-main", "Seoul", "p:kami");
  await store.actions.interrupt();
  await store.actions.respondApproval("ap-th", "once", thKey);
  await store.actions.respondClarify("cl-th", "staging", thKey);
  await store.actions.threadInterrupt("p:kami", "th-1");

  expect(sent).toEqual([]);
  const mainItems = store.getState().chats["p:kami"].items;
  expect(mainItems.find((i) => i.kind === "approval" && i.request_id === "ap-main")).toMatchObject({
    delivery: { kind: "refused", choice: "once", reason: expect.stringMatching(/\S/) },
  });
  expect(mainItems.find((i) => i.kind === "clarify" && i.request_id === "cl-main")).toMatchObject({
    delivery: { kind: "refused", choice: "Seoul", reason: expect.stringMatching(/\S/) },
  });
  expect(mainItems.some((i) => i.kind === "system" && i.text.trim().length > 0)).toBe(true);
  expect(store.getState().lastError).toMatch(/\S/);

  const thItems = store.getState().chats[thKey].items;
  expect(thItems.find((i) => i.kind === "approval" && i.request_id === "ap-th")).toMatchObject({
    delivery: { kind: "refused", choice: "once", reason: expect.stringMatching(/\S/) },
  });
  expect(thItems.find((i) => i.kind === "clarify" && i.request_id === "cl-th")).toMatchObject({
    delivery: { kind: "refused", choice: "staging", reason: expect.stringMatching(/\S/) },
  });

  // Even after re-open attempts against an offline replacement host fail with chat.failed, old-host actions stay blocked.
  hostBOffline = true;
  await store.actions.refreshMain("p:kami").catch(() => {});
  await store.actions.openThread("p:kami", "th-1");
  await store.actions.openThread("p:kami", null);
  expect(store.getState().chats["p:kami"].openError).toBe("host B unreachable");
  expect(store.getState().chats[thKey].openError).toBe("host B unreachable");

  await store.actions.respondApproval("ap-main", "deny", "p:kami");
  await store.actions.respondClarify("cl-main", "Tokyo", "p:kami");
  await store.actions.interrupt();
  await store.actions.respondApproval("ap-th", "deny", thKey);
  await store.actions.respondClarify("cl-th", "prod", thKey);
  await store.actions.threadInterrupt("p:kami", "th-1");
  expect(sent).toEqual([]);

  // Unblocking event: once replacement host B comes up and re-opens, old-host cards and temporary notes are cleared.
  hostBOffline = false;
  sessionTag = "s-b";
  await store.actions.refreshMain("p:kami");
  await store.actions.openThread("p:kami", "th-1");
  expect(store.getState().chats["p:kami"].hostChanged).toBeFalsy();
  expect(store.getState().chats["p:kami"].items).toEqual([]);
  expect(store.getState().chats[thKey].hostChanged).toBeFalsy();
  expect(store.getState().chats[thKey].items).toEqual([]);
});

it("C2: local bot X and remote bot X:n do not misclassify X:n threads or Her chats as hostChanged on bots updates", async () => {
  const localMini: Bot = {
    name: "mini", display_name: "Local Mini", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false,
  };
  const remoteMiniKami: Bot = {
    name: "mini:kami", display_name: "Remote Kami", is_default: false, status: "online", provider: "p", model: "m", description: "", running: false,
    host: { kind: "ssh", peer: "mini", host: "mini-box.example", label: "Mini Box" },
  };
  const sends: Record<string, unknown>[] = [];
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, params: Record<string, unknown>) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: [localMini, remoteMiniKami] };
      if (op === "chat.open") return { session_id: `s-${String(params.bot)}`, guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      if (op === "thread.list") {
        if (params.bot === "mini:kami") {
          return { threads: [{ thread: "th-1", title: "Remote thread", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 }] };
        }
        return { threads: [] };
      }
      if (op === "thread.open") {
        return { thread: String(params.thread), messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      if (op === "her.open") {
        return { session: "her-1", session_id: "her-1", messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      if (op === "chat.send") {
        sends.push(params);
        return { input_id: `in-${sends.length}` };
      }
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 520_000 });
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });
  await store.actions.selectBot("mini:kami");
  await store.actions.openThread("mini:kami", "th-1");
  await store.actions.openHer("mini:kami");

  const thKey = folderKey("mini:kami", "th-1");
  const herKey = folderKey("mini:kami", "her-1");

  // Unchanged bots list arrives (local "mini" listed before remote "mini:kami", matching bridge op_bots_list).
  store.dispatch({ type: "bots", bots: [localMini, remoteMiniKami] });
  expect(store.getState().chats[thKey].hostChanged).toBeFalsy();
  expect(store.getState().chats[herKey].hostChanged).toBeFalsy();

  await store.actions.threadSend("mini:kami", "th-1", "hello remote");
  expect(sends).toEqual([{ bot: "mini:kami", session: "th-1", text: "hello remote", expected_peer_host: "mini-box.example" }]);

  // Even if the remote peer briefly drops out of bots.list leaving only local "mini", X:n chats must not be rebound to local "mini".
  store.dispatch({ type: "bots", bots: [localMini] });
  expect(store.getState().chats[thKey].hostChanged).toBeFalsy();
  expect(store.getState().chats[herKey].hostChanged).toBeFalsy();
});

it("C3: first-time main chat and thread opens that cannot immediately retry after a host swap show openError instead of infinite Loading and auto-recover on reconnect or bots.update", async () => {
  const makeHost = (h: string) => ({ kind: "ssh" as const, peer: "p", host: h, label: h });
  const oneA: Bot = {
    name: "p:one", display_name: "One", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false,
    host: makeHost("a.example"),
  };
  const twoA: Bot = {
    name: "p:two", display_name: "Two", is_default: false, status: "offline", provider: "p", model: "m", description: "", running: false,
    host: makeHost("a.example"),
  };
  const threeA: Bot = {
    name: "p:three", display_name: "Three", is_default: false, status: "offline", provider: "p", model: "m", description: "", running: false,
    host: makeHost("a.example"),
  };
  let listedBots: Bot[] = [oneA, twoA, threeA];
  let statusCb: (s: BridgeStatus) => void = () => {};
  let emit: (ev: BridgeEvent) => void = () => {};
  let rejectTwoOpen!: (e: Error) => void;
  let rejectThreadOpen!: (e: Error) => void;
  const threeResolvers: ((v: unknown) => void)[] = [];
  let holdFirstTwo = false;
  let holdFirstThread = false;
  let holdThreeCount = 0;

  const bridge: BridgeLike = {
    connect: async () => statusCb("open"),
    onAny: (h) => ((emit = h), () => {}),
    onStatus: (h) => ((statusCb = h), () => {}),
    request: (async (op: string, params: Record<string, unknown>) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: listedBots };
      if (op === "chat.open") {
        if (params.existing_only) return { session_id: "peek", messages: [], running: false };
        if (params.bot === "p:two" && holdFirstTwo) {
          holdFirstTwo = false;
          return new Promise<unknown>((_, rej) => { rejectTwoOpen = rej; });
        }
        if (params.bot === "p:three" && holdThreeCount > 0) {
          holdThreeCount -= 1;
          return new Promise<unknown>((res) => { threeResolvers.push(res); });
        }
        const cur = listedBots.find((b) => b.name === params.bot);
        return {
          session_id: `s-${String(params.bot)}-${cur?.host?.host ?? "none"}`,
          guarded_send: true,
          messages: [],
          running: false,
          lost: [],
          model: "m",
          provider: "p",
          reasoning: "high",
        };
      }
      if (op === "thread.list") {
        if (params.bot === "p:one") {
          return { threads: [{ thread: "th-cold", title: "Cold", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 }] };
        }
        return { threads: [] };
      }
      if (op === "thread.open") {
        if (params.bot === "p:one" && params.thread === "th-cold" && holdFirstThread) {
          holdFirstThread = false;
          return new Promise((_, rej) => { rejectThreadOpen = rej; });
        }
        return { thread: String(params.thread), messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 540_000 });
  await store.actions.init();

  // Start first-time opens of thread th-cold and main chat p:two on host A.
  holdFirstTwo = true;
  holdFirstThread = true;
  const openingThread = store.actions.openThread("p:one", "th-cold");
  const openingTwo = store.actions.selectBot("p:two");
  await tick();

  const thKey = folderKey("p:one", "th-cold");
  expect(store.getState().chats["p:two"]).toBeUndefined();
  expect(store.getState().chats[thKey]).toBeUndefined();

  // Host swaps to B, then bridge socket drops before old-host opens fail -> shouldRetryNewHost() is false (conn !== "open").
  listedBots = [
    { ...oneA, host: makeHost("b.example") },
    { ...twoA, status: "online", host: makeHost("b.example") },
    { ...threeA, status: "online", host: makeHost("b.example") },
  ];
  store.dispatch({ type: "bots", bots: listedBots });
  statusCb("closed");
  rejectTwoOpen(new Error("socket dropped"));
  rejectThreadOpen(new Error("socket dropped"));
  await Promise.allSettled([openingThread, openingTwo]);
  for (let i = 0; i < 4; i++) await tick();

  // Neither first-time chat may stay unloaded ("Loading…" with no explanation).
  expect(store.getState().chats["p:two"]?.loaded).toBe(true);
  expect(store.getState().chats["p:two"]?.openError).toMatch(/\S/);
  expect(store.getState().chats[thKey]?.loaded).toBe(true);
  expect(store.getState().chats[thKey]?.openError).toMatch(/\S/);

  // Automatic recovery 1: bridge reconnect (resync) opens both on host B without the user clicking the bot/thread again.
  statusCb("open");
  for (let i = 0; i < 8; i++) await tick();
  expect(store.getState().chats["p:two"]).toMatchObject({
    loaded: true,
    openError: null,
    sessionId: "s-p:two-b.example",
  });
  expect(store.getState().chats["p:two"].hostChanged).toBeFalsy();
  expect(store.getState().chats[thKey]).toMatchObject({
    loaded: true,
    openError: null,
    sessionId: "th-cold",
  });
  expect(store.getState().chats[thKey].hostChanged).toBeFalsy();

  // Part 2: first-time open of p:three exhausts its 2 retries across rapid host swaps (B -> C -> D -> E) while online.
  holdThreeCount = 3;
  const openingThree = store.actions.selectBot("p:three");
  await tick();
  for (const nextH of ["c.example", "d.example", "e.example"]) {
    listedBots = listedBots.map((b) => (b.name === "p:three" ? { ...b, host: makeHost(nextH) } : b));
    store.dispatch({ type: "bots", bots: listedBots });
    const res = threeResolvers.shift()!;
    res({ session_id: "stale", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" });
    for (let i = 0; i < 3; i++) await tick();
  }
  await openingThree;
  expect(store.getState().chats["p:three"]?.loaded).toBe(true);
  expect(store.getState().chats["p:three"]?.openError).toMatch(/\S/);

  // Automatic recovery 2: arriving bots.update (reloadBots) automatically re-opens p:three on host E without user click.
  emit({ event: "bots.update", bot: "" } as BridgeEvent);
  for (let i = 0; i < 8; i++) await tick();
  expect(store.getState().chats["p:three"]).toMatchObject({
    loaded: true,
    openError: null,
    sessionId: "s-p:three-e.example",
  });
  expect(store.getState().chats["p:three"].hostChanged).toBeFalsy();
});

it("C4: rotating her.session on the same host preserves prior transcript and unread count like live while still carrying held rows, and purges old transcript only on host change", async () => {
  const botA: Bot = {
    name: "p:kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false,
    host: { kind: "ssh", peer: "p", host: "host-a.example", label: "A" },
  };
  const botB: Bot = {
    ...botA,
    host: { kind: "ssh", peer: "p", host: "host-b.example", label: "B" },
  };
  let curBots: Bot[] = [botA];
  let herSession = "her-1";
  let herRunning = false;
  const steers: Record<string, unknown>[] = [];
  let herMessages = [
    { id: "m1", role: "user" as const, text: "hello her-1", ts: 10 },
    { id: "m2", role: "assistant" as const, text: "reply her-1", ts: 11 },
  ];
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, params: Record<string, unknown>) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: curBots };
      if (op === "chat.open") return { session_id: "s-main", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      if (op === "her.open") {
        return { session: herSession, session_id: herSession, messages: herMessages, running: herRunning, lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      if (op === "chat.steer") {
        steers.push(params);
        throw { code: "gateway_error", message: "refused steer" };
      }
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 560_000 });
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });
  await store.actions.openHer("p:kami");

  const key1 = folderKey("p:kami", "her-1");
  store.dispatch({
    type: "event",
    ev: { event: "message", bot: "p:kami", session: "her-1", id: "m3", text: "background ping" },
    now: 560_100,
  });
  expect(store.getState().unread[key1]).toBe(1);
  expect(selectUnreadTotal(store.getState())).toBe(1);

  // Same host: her.open rotates session to her-2 (running: true so we can also queue a held row).
  herSession = "her-2";
  herRunning = true;
  herMessages = [{ id: "m2-1", role: "assistant", text: "welcome her-2", ts: 20 }];
  await store.actions.openHer("p:kami");

  // Live parity on the same server: prior session transcript and unread count must remain intact.
  expect(store.getState().chats[key1]?.items.filter((i): i is MessageItem => i.kind === "user" || i.kind === "assistant").map((i) => i.text)).toEqual([
    "hello her-1",
    "reply her-1",
    "background ping",
  ]);
  expect(store.getState().unread[key1]).toBe(1);
  expect(selectUnreadTotal(store.getState())).toBe(1);

  // Queue a held message on busy her-2, then rotate on the SAME host to her-3: held row moves to her-3 while her-2 keeps its confirmed transcript.
  const key2 = folderKey("p:kami", "her-2");
  await store.actions.sendHer("p:kami", "held on her-2");
  await tick();
  expect(steers).toMatchObject([{ bot: "p:kami", session: "her-2", text: "held on her-2" }]);
  herSession = "her-3";
  herRunning = false;
  herMessages = [];
  await store.actions.openHer("p:kami");

  const key3 = folderKey("p:kami", "her-3");
  expect(store.getState().chats[key2]?.queue ?? []).toEqual([]);
  expect(store.getState().chats[key2]?.items.filter((i): i is MessageItem => i.kind === "assistant").map((i) => i.text)).toEqual(["welcome her-2"]);
  expect(store.getState().chats[key3]?.items.some((i) => i.kind === "user" && i.text === "held on her-2" && i.held)).toBe(true);

  // Host changes to B and openHer rotates to her-b1: old-host Her session chat & unread are purged.
  store.dispatch({
    type: "event",
    ev: { event: "message", bot: "p:kami", session: "her-3", id: "m3-1", text: "old host ping" },
    now: 560_200,
  });
  expect(store.getState().unread[key3]).toBe(1);
  curBots = [botB];
  store.dispatch({ type: "bots", bots: curBots });
  herSession = "her-b1";
  herMessages = [];
  await store.actions.openHer("p:kami");

  expect(store.getState().chats[key3]).toBeUndefined();
  expect(store.getState().unread[key3]).toBeUndefined();
  expect(steers).toHaveLength(1);
});

async function hostSwapActionFixture() {
  const botA: Bot = {
    name: "p:kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: true,
    host: { kind: "ssh", peer: "p", host: "host-a.example", label: "A" },
  };
  const botB: Bot = {
    ...botA,
    host: { kind: "ssh", peer: "p", host: "host-b.example", label: "B" },
  };
  let curBots: Bot[] = [botA];
  let hostBOffline = false;
  let sessionTag = "s-a";
  const sent: { op: string; params: Record<string, unknown> }[] = [];
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, params: Record<string, unknown>) => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: curBots };
      if (op === "chat.open") {
        if (hostBOffline) throw new Error("host B unreachable");
        return {
          session_id: sessionTag,
          guarded_send: true,
          messages: [{ id: "m-old", role: "assistant", text: "old host transcript", ts: 10 }],
          running: sessionTag === "s-a",
          lost: sessionTag === "s-a" ? [{ id: "lost-1", text: "interrupted on A", ts: 9 }] : [],
          model: "m",
          provider: "p",
          reasoning: "high",
        };
      }
      if (op === "thread.list") {
        return {
          threads: [
            { thread: "th-1", title: "Thread 1", cwd: "", started_at: 10, running: sessionTag === "s-a", needs: false, message_count: 1 },
            { thread: "th-2", title: "Thread 2", cwd: "", started_at: 11, running: false, needs: false, message_count: 1 },
          ],
        };
      }
      if (op === "thread.open") {
        if (hostBOffline) throw new Error("host B unreachable");
        return {
          thread: String(params.thread),
          messages: [{ id: "tm-1", role: "assistant", text: "old thread reply", ts: 10 }],
          running: sessionTag === "s-a" && params.thread === "th-1",
          lost: sessionTag === "s-a" ? [{ id: "tlost-1", text: "thread lost on A", ts: 9 }] : [],
          model: "m",
          provider: "p",
          reasoning: "high",
        };
      }
      if (op === "her.open") {
        if (hostBOffline) throw new Error("host B unreachable");
        return {
          session: sessionTag === "s-a" ? "her-1" : "her-b1",
          session_id: sessionTag === "s-a" ? "her-1" : "her-b1",
          messages: [],
          running: false,
          lost: sessionTag === "s-a" ? [{ id: "hlost-1", text: "her lost on A", ts: 9 }] : [],
          model: "m",
          provider: "p",
          reasoning: "high",
        };
      }
      sent.push({ op, params });
      if (op === "chat.steer") throw { code: "gateway_error", message: "refused steer" };
      if (op === "chat.send") return { input_id: `in-${sent.length}` };
      if (op === "chat.discard") return { discarded: 1 };
      if (op === "chat.compress") return { output: "compressed" };
      if (op === "chat.btw") return { task_id: "btw-12345678" };
      if (op === "chat.branch") return { session_id: "br-1", stored_session_id: "br-1", title: "Branch", message_count: 1 };
      if (op === "rollback.restore") {
        return { success: true, restored_to: "abc1234", reason: "ok", restored_files: [], history_removed: 0, error: "" };
      }
      if (op === "thread.remove") return { thread: String(params.thread), archived: true };
      if (op === "subagents.interrupt") return { found: true, subagent_id: String(params.subagent_id) };
      if (op === "subagents.steer") return { status: "queued", subagent_id: String(params.subagent_id) };
      if (op === "session.context") {
        return { model: "m", context_used: 10, context_max: 100, context_percent: 10, estimated_total: 10, categories: [], prompt_cache: null };
      }
      if (op === "rollback.list") return { enabled: true, checkpoints: [], undo_hint: "" };
      if (op === "rollback.diff") return { stat: "1 file", diff: "+ok" };
      if (op === "subagents.list") return { subagents: [] };
      if (op === "subagents.tail") return { subagent_id: String(params.subagent_id), available: true, text: "log", truncated: false };
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 600_000 });
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });
  await store.actions.selectBot("p:kami");
  await store.actions.openThread("p:kami", "th-1");
  await store.actions.openHer("p:kami");
  await store.actions.openThread("p:kami", null);
  sent.length = 0;

  return {
    store,
    sent,
    thKey: folderKey("p:kami", "th-1"),
    herKey: folderKey("p:kami", "her-1"),
    swapToHostB() {
      curBots = [botB];
      store.dispatch({ type: "bots", bots: curBots });
    },
    async failReopenOnHostB() {
      hostBOffline = true;
      await store.actions.refreshMain("p:kami").catch(() => {});
      await store.actions.openThread("p:kami", "th-1");
      await store.actions.openHer("p:kami");
      await store.actions.openThread("p:kami", null);
      expect(store.getState().chats["p:kami"].openError).toBe("host B unreachable");
      sent.length = 0;
    },
    async reopenOnHostB() {
      hostBOffline = false;
      sessionTag = "s-b";
      await store.actions.refreshMain("p:kami");
      await store.actions.openThread("p:kami", "th-1");
      await store.actions.openHer("p:kami");
      await store.actions.openThread("p:kami", null);
      sent.length = 0;
    },
  };
}

it("F7-1: chatClear refuses to clear replacement host chat before reopen and after chat.failed, and reports reason", async () => {
  const f = await hostSwapActionFixture();
  f.swapToHostB();

  await f.store.actions.chatClear("p:kami");
  expect(f.sent).toEqual([]);
  expect(f.store.getState().chats["p:kami"].items.some((i) => i.kind === "assistant" && i.text === "old host transcript")).toBe(true);
  expect(f.store.getState().chats["p:kami"].items.some((i) => i.kind === "system" && i.text.trim().length > 0)).toBe(true);
  expect(f.store.getState().lastError).toMatch(/\S/);

  await f.failReopenOnHostB();
  await f.store.actions.chatClear("p:kami");
  expect(f.sent).toEqual([]);
});

it("F7-2: discardLost refuses to discard lost turns on replacement host before reopen and after chat.failed", async () => {
  const f = await hostSwapActionFixture();
  f.swapToHostB();

  await expect(f.store.actions.discardLost("p:kami")).rejects.toThrow(/\S/);
  await expect(f.store.actions.discardLost("p:kami", "th-1")).rejects.toThrow(/\S/);
  await expect(f.store.actions.discardLost("p:kami", "her-1")).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
  expect(f.store.getState().lastError).toMatch(/\S/);

  await f.failReopenOnHostB();
  await expect(f.store.actions.discardLost("p:kami")).rejects.toThrow(/\S/);
  await expect(f.store.actions.discardLost("p:kami", "th-1")).rejects.toThrow(/\S/);
  await expect(f.store.actions.discardLost("p:kami", "her-1")).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
});

it("F7-3: chatCompress refuses to compact replacement host chat or thread before reopen and after chat.failed", async () => {
  const f = await hostSwapActionFixture();
  f.swapToHostB();

  await expect(f.store.actions.chatCompress("p:kami")).rejects.toThrow(/\S/);
  await expect(f.store.actions.chatCompress("p:kami", "th-1")).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
  expect(f.store.getState().lastError).toMatch(/\S/);

  await f.failReopenOnHostB();
  await expect(f.store.actions.chatCompress("p:kami")).rejects.toThrow(/\S/);
  await expect(f.store.actions.chatCompress("p:kami", "th-1")).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
});

it("F7-4: rollbackRestore refuses to roll back replacement host files/history before reopen and after chat.failed", async () => {
  const f = await hostSwapActionFixture();
  f.swapToHostB();

  await expect(f.store.actions.rollbackRestore("p:kami", "deadbeef")).rejects.toThrow(/\S/);
  await expect(f.store.actions.rollbackRestore("p:kami", "deadbeef", { session: "th-1" })).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
  expect(f.store.getState().lastError).toMatch(/\S/);

  await f.failReopenOnHostB();
  await expect(f.store.actions.rollbackRestore("p:kami", "deadbeef")).rejects.toThrow(/\S/);
  await expect(f.store.actions.rollbackRestore("p:kami", "deadbeef", { session: "th-1" })).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
});

it("F7-5: removeThread refuses to remove thread on replacement host before reopen and after chat.failed while preserving local held rows", async () => {
  const f = await hostSwapActionFixture();
  // Queue a held message on busy th-1 on host A before swapping.
  await f.store.actions.threadSend("p:kami", "th-1", "held in thread");
  await tick();
  expect(f.store.getState().chats[f.thKey]?.queue).toHaveLength(1);
  expect(f.sent.map(c => c.op)).toEqual(["chat.steer"]);
  f.sent.length = 0;

  f.swapToHostB();
  await expect(f.store.actions.removeThread("p:kami", "th-1")).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
  expect(f.store.getState().chats[f.thKey]?.queue).toHaveLength(1);
  expect(f.store.getState().lastError).toMatch(/\S/);

  await f.failReopenOnHostB();
  await expect(f.store.actions.removeThread("p:kami", "th-1")).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
  expect(f.store.getState().chats[f.thKey]?.queue).toHaveLength(1);
});

it("F7-6: subagentsInterrupt refuses to stop subagents on replacement host before reopen and after chat.failed", async () => {
  const f = await hostSwapActionFixture();
  f.swapToHostB();

  await expect(f.store.actions.subagentsInterrupt("p:kami", "sa-1")).rejects.toThrow(/\S/);
  await expect(f.store.actions.subagentsInterrupt("p:kami", "sa-1", "th-1")).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
  expect(f.store.getState().lastError).toMatch(/\S/);

  await f.failReopenOnHostB();
  await expect(f.store.actions.subagentsInterrupt("p:kami", "sa-1")).rejects.toThrow(/\S/);
  await expect(f.store.actions.subagentsInterrupt("p:kami", "sa-1", "th-1")).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
});

it("F7-7: subagentsSteer refuses to inject instructions into subagents on replacement host before reopen and after chat.failed", async () => {
  const f = await hostSwapActionFixture();
  f.swapToHostB();

  await expect(f.store.actions.subagentsSteer("p:kami", "sa-1", "do this")).rejects.toThrow(/\S/);
  await expect(f.store.actions.subagentsSteer("p:kami", "sa-1", "do this", "th-1")).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
  expect(f.store.getState().lastError).toMatch(/\S/);

  await f.failReopenOnHostB();
  await expect(f.store.actions.subagentsSteer("p:kami", "sa-1", "do this")).rejects.toThrow(/\S/);
  await expect(f.store.actions.subagentsSteer("p:kami", "sa-1", "do this", "th-1")).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
});

it("F7-8: chatBtw and chatBranch refuse to send old-host side questions or fork on replacement host before reopen and after chat.failed", async () => {
  const f = await hostSwapActionFixture();
  f.swapToHostB();

  await expect(f.store.actions.chatBtw("p:kami", "what happened?")).rejects.toThrow(/\S/);
  await expect(f.store.actions.chatBtw("p:kami", "what happened?", "th-1")).rejects.toThrow(/\S/);
  await expect(f.store.actions.chatBranch("p:kami")).rejects.toThrow(/\S/);
  await expect(f.store.actions.chatBranch("p:kami", { session: "th-1" })).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
  expect(f.store.getState().lastError).toMatch(/\S/);

  await f.failReopenOnHostB();
  await expect(f.store.actions.chatBtw("p:kami", "what happened?")).rejects.toThrow(/\S/);
  await expect(f.store.actions.chatBranch("p:kami")).rejects.toThrow(/\S/);
  expect(f.sent).toEqual([]);
});

type HasBotParam<P> = string extends keyof P ? false : "bot" extends keyof P ? true : false;
type BotScopedOp =
  | { [K in keyof OpMap]: HasBotParam<OpMap[K]["params"]> extends true ? K : never }[keyof OpMap]
  | keyof ThreadOps;

const BOT_OP_CLASSIFICATION = {
  // Transcript-driven state-changing operations (must be blocked when chatHostMismatch is true):
  "chat.send": "transcript-write",
  "chat.attach": "transcript-write",
  "chat.steer": "transcript-write",
  "chat.command": "transcript-write",
  "chat.interrupt": "transcript-write",
  "approval.respond": "transcript-write",
  "clarify.respond": "transcript-write",
  "chat.clear": "transcript-write",
  "chat.discard": "transcript-write",
  "chat.compress": "transcript-write",
  "chat.btw": "transcript-write",
  "chat.branch": "transcript-write",
  "rollback.restore": "transcript-write",
  "thread.remove": "transcript-write",
  "subagents.interrupt": "transcript-write",
  "subagents.steer": "transcript-write",
  // Read-only queries and chat/thread/Her openers (must NOT be blocked so chats can inspect and re-open):
  "chat.open": "read-or-open",
  "thread.list": "read-or-open",
  "thread.open": "read-or-open",
  "thread.prs": "read-or-open",
  "her.open": "read-or-open",
  "session.context": "read-or-open",
  "rollback.list": "read-or-open",
  "rollback.diff": "read-or-open",
  "subagents.list": "read-or-open",
  "subagents.tail": "read-or-open",
  "elsewhere.list": "read-or-open",
  "routines.list": "read-or-open",
  "tasks.linear": "read-or-open",
  "inbox.list": "read-or-open",
  "rooms.list": "read-or-open",
  "rooms.state": "read-or-open",
  "rooms.log": "read-or-open",
  "rooms.attachDownload": "read-or-open",
  "display.status": "read-or-open",
  "display.thumbnail": "read-or-open",
  "plugins.audit": "read-or-open",
  "skills.detail": "read-or-open",
  "plugins.list": "read-or-open",
  "plugins.catalog": "read-or-open",
  "plugins.inspect": "read-or-open",
  "bots.restart_scope": "read-or-open",
  "apps.list": "read-or-open",
  "computer.bot": "read-or-open",
  "voice.info": "read-or-open",
  "voice.transcribe": "read-or-open",
  "voice.speak": "read-or-open",
  "fallback.get": "read-or-open",
  "models.options": "read-or-open",
  "bots.ready": "read-or-open",
  "bots.avatar": "read-or-open",
  "bots.info": "read-or-open",
  "bots.page": "read-or-open",
  "bots.routes": "read-or-open",
  "skills.list": "read-or-open",
  "commands.list": "read-or-open",
  "links.places": "read-or-open",
  "panel.terminal": "read-or-open",
  "panel.worktrees": "read-or-open",
  "panel.diff": "read-or-open",
  "panel.diff_ext": "read-or-open",
  "panel.git_log": "read-or-open",
  "panel.session_terminal": "read-or-open",
  "panel.pr_view": "read-or-open",
  "panel.pr_check_log": "read-or-open",
  "panel.pr_threads": "read-or-open",
  "files.tree": "read-or-open",
  "files.search": "read-or-open",
  "files.read": "read-or-open",
  "media.read": "read-or-open",
  "runs.list": "read-or-open",
  "runs.get": "read-or-open",
  "runs.session_list": "read-or-open",
  "runs.session_get": "read-or-open",
  "runs.prs": "read-or-open",
  "runs.node_session_sub": "read-or-open",
  "accounts.pool": "read-or-open",
  // Non-transcript settings, management, local-folder, rooms, or separately host-checked operations:
  "thread.create": "outside-transcript",
  "folder.open": "outside-transcript",
  "folder.close": "outside-transcript",
  "folder.resume": "outside-transcript",
  "automations.add": "outside-transcript",
  "automations.pause": "outside-transcript",
  "automations.resume": "outside-transcript",
  "automations.remove": "outside-transcript",
  "inbox.read": "outside-transcript",
  "rooms.create": "outside-transcript",
  "rooms.send": "outside-transcript",
  "rooms.stop": "outside-transcript",
  "rooms.rename": "outside-transcript",
  "rooms.disband": "outside-transcript",
  "rooms.context": "outside-transcript",
  "rooms.continue": "outside-transcript",
  "rooms.approve": "outside-transcript",
  "rooms.retry": "outside-transcript",
  "rooms.discard": "outside-transcript",
  "rooms.attachUpload": "outside-transcript",
  "plugins.install": "outside-transcript",
  "plugins.toggle": "outside-transcript",
  "plugins.update": "outside-transcript",
  "plugins.reload": "outside-transcript",
  "plugins.remove": "outside-transcript",
  "bots.restart": "outside-transcript",
  "apps.install": "outside-transcript",
  "apps.login": "outside-transcript",
  "apps.remove": "outside-transcript",
  "computer.toggle": "outside-transcript",
  "fallback.set": "outside-transcript",
  "chat.set_model": "outside-transcript",
  "bots.rename": "outside-transcript",
  "bots.set_avatar": "outside-transcript",
  "bots.delete": "outside-transcript",
  "bots.routes_set": "outside-transcript",
  "panel.pr_merge": "outside-transcript",
  "files.write": "outside-transcript",
} as const satisfies Record<BotScopedOp, "transcript-write" | "read-or-open" | "outside-transcript">;

type TranscriptWriteOp = {
  [K in keyof typeof BOT_OP_CLASSIFICATION]: (typeof BOT_OP_CLASSIFICATION)[K] extends "transcript-write" ? K : never;
}[keyof typeof BOT_OP_CLASSIFICATION];

it.each(["same", "swapped", "failed"] as const)("F7-9: a busy chat steers only on its original host (%s)", async (phase) => {
  const f = await hostSwapActionFixture();
  if (phase !== "same") f.swapToHostB();
  if (phase === "failed") await f.failReopenOnHostB();

  const text = "steer attempt";
  await f.store.actions.send(text);
  await f.store.actions.threadSend("p:kami", "th-1", text);
  await tick();
  if (phase === "same") {
    expect(f.sent).toMatchObject([
      { op: "chat.steer", params: { bot: "p:kami", expected_session_id: "s-a", expected_peer_host: "host-a.example", text } },
      { op: "chat.steer", params: { bot: "p:kami", session: "th-1", expected_peer_host: "host-a.example", text } },
    ]);
  } else {
    expect(f.sent).toEqual([]);
  }
  for (const key of ["p:kami", f.thKey]) {
    const chat = f.store.getState().chats[key];
    const rows = chat.items.filter((item): item is MessageItem => item.kind === "user" && item.text === text);
    expect(rows).toHaveLength(1);
    if (phase === "same") {
      expect(chat.queue).toEqual([rows[0].id]);
      expect(rows[0].held).toBe(true);
    } else {
      expect(chat.queue ?? []).toEqual([]);
      expect(rows[0].error).toMatch(/\S/);
    }
  }
});

it("F7-9: protocol registry reconciliation and exhaustive transcript-write action sweep send zero requests across a host swap", async () => {
  const schema = JSON.parse(readFileSync(new URL("../../api/protocol.json", import.meta.url), "utf8")) as {
    ops: Record<string, { params: Record<string, unknown> }>;
  };
  const schemaBotOps = Object.entries(schema.ops)
    .filter(([, spec]) => "bot" in spec.params)
    .map(([op]) => op);
  const threadBotOps: (keyof ThreadOps)[] = ["thread.create", "thread.list", "thread.open", "thread.remove", "thread.prs"];
  const allBotOps = [...new Set([...schemaBotOps, ...threadBotOps])].sort();
  expect(Object.keys(BOT_OP_CLASSIFICATION).sort()).toEqual(allBotOps);

  const f = await hostSwapActionFixture();
  f.store.dispatch({
    type: "event",
    ev: { event: "approval.request", bot: "p:kami", request_id: "ap-g", title: "Allow?", command: "ls", choices: ["deny", "once"] },
    now: 600_100,
  });
  f.store.dispatch({
    type: "event",
    ev: { event: "clarify.request", bot: "p:kami", request_id: "cl-g", question: "Where?", choices: ["A", "B"] },
    now: 600_200,
  });
  f.store.dispatch({
    type: "event",
    ev: { event: "approval.request", bot: "p:kami", session: "th-1", request_id: "ap-th-g", title: "Allow?", command: "ls", choices: ["deny", "once"] },
    now: 600_300,
  });
  f.store.dispatch({
    type: "event",
    ev: { event: "clarify.request", bot: "p:kami", session: "th-1", request_id: "cl-th-g", question: "Where?", choices: ["A", "B"] },
    now: 600_400,
  });

  const sampleFile: OutFile = { name: "note.txt", size: 2, kind: "file", url: null, attach: "file", read: async () => "aGk=" };
  const triggers: Record<TranscriptWriteOp, () => Promise<unknown>> = {
    "chat.send": async () => {
      await f.store.actions.send("hello");
      await f.store.actions.threadSend("p:kami", "th-1", "hello thread");
    },
    "chat.attach": async () => {
      await f.store.actions.sendWithFiles("with file", [sampleFile]).catch(() => {});
      await f.store.actions.threadSendWithFiles("p:kami", "th-1", "with file", [sampleFile]).catch(() => {});
    },
    "chat.steer": async () => {
      await f.store.actions.send("steer attempt");
    },
    "chat.command": async () => {
      await f.store.actions.send("/status");
      await f.store.actions.threadSend("p:kami", "th-1", "/status");
    },
    "chat.interrupt": async () => {
      await f.store.actions.interrupt();
      await f.store.actions.threadInterrupt("p:kami", "th-1");
    },
    "approval.respond": async () => {
      await f.store.actions.respondApproval("ap-g", "once", "p:kami");
      await f.store.actions.respondApproval("ap-th-g", "once", f.thKey);
    },
    "clarify.respond": async () => {
      await f.store.actions.respondClarify("cl-g", "A", "p:kami");
      await f.store.actions.respondClarify("cl-th-g", "A", f.thKey);
    },
    "chat.clear": () => f.store.actions.chatClear("p:kami"),
    "chat.discard": async () => {
      await f.store.actions.discardLost("p:kami").catch(() => {});
      await f.store.actions.discardLost("p:kami", "th-1").catch(() => {});
      await f.store.actions.discardLost("p:kami", "her-1").catch(() => {});
    },
    "chat.compress": async () => {
      await f.store.actions.chatCompress("p:kami").catch(() => {});
      await f.store.actions.chatCompress("p:kami", "th-1").catch(() => {});
    },
    "chat.btw": async () => {
      await f.store.actions.chatBtw("p:kami", "btw?").catch(() => {});
      await f.store.actions.chatBtw("p:kami", "btw?", "th-1").catch(() => {});
    },
    "chat.branch": async () => {
      await f.store.actions.chatBranch("p:kami").catch(() => {});
      await f.store.actions.chatBranch("p:kami", { session: "th-1" }).catch(() => {});
    },
    "rollback.restore": async () => {
      await f.store.actions.rollbackRestore("p:kami", "abc1234").catch(() => {});
      await f.store.actions.rollbackRestore("p:kami", "abc1234", { session: "th-1" }).catch(() => {});
    },
    "thread.remove": () => f.store.actions.removeThread("p:kami", "th-1").catch(() => {}),
    "subagents.interrupt": async () => {
      await f.store.actions.subagentsInterrupt("p:kami", "sa-1").catch(() => {});
      await f.store.actions.subagentsInterrupt("p:kami", "sa-1", "th-1").catch(() => {});
    },
    "subagents.steer": async () => {
      await f.store.actions.subagentsSteer("p:kami", "sa-1", "next").catch(() => {});
      await f.store.actions.subagentsSteer("p:kami", "sa-1", "next", "th-1").catch(() => {});
    },
  };

  f.swapToHostB();
  f.sent.length = 0;
  for (const [op, run] of Object.entries(triggers)) {
    await run();
    expect(f.sent, op).toEqual([]);
  }
  await tick();
  expect(f.sent).toEqual([]);
});

it("F7-10: unchanged host executes all C1 and F7 actions normally, and host-swapped state still permits read-only queries and chat re-opens", async () => {
  const f = await hostSwapActionFixture();
  f.store.dispatch({
    type: "event",
    ev: { event: "approval.request", bot: "p:kami", request_id: "ap-ok", title: "Allow?", command: "ls", choices: ["deny", "once"] },
    now: 610_100,
  });
  f.store.dispatch({
    type: "event",
    ev: { event: "clarify.request", bot: "p:kami", request_id: "cl-ok", question: "Where?", choices: ["Seoul", "Tokyo"] },
    now: 610_200,
  });
  f.sent.length = 0;

  // Same-host normal operation (Invariant 5): all C1 + F7 actions go through identically to baseline.
  await f.store.actions.respondApproval("ap-ok", "once", "p:kami");
  await f.store.actions.respondClarify("cl-ok", "Seoul", "p:kami");
  await f.store.actions.interrupt();
  await f.store.actions.threadInterrupt("p:kami", "th-1");
  expect(await f.store.actions.chatCompress("p:kami")).toEqual({ output: "compressed" });
  expect(await f.store.actions.chatBtw("p:kami", "quick note")).toEqual({ task_id: "btw-12345678" });
  expect(await f.store.actions.chatBranch("p:kami")).toMatchObject({ session_id: "br-1" });
  expect(await f.store.actions.rollbackRestore("p:kami", "abc1234")).toMatchObject({ success: true });
  expect(await f.store.actions.subagentsInterrupt("p:kami", "sa-1")).toEqual({ found: true, subagent_id: "sa-1" });
  expect(await f.store.actions.subagentsSteer("p:kami", "sa-1", "go")).toEqual({ status: "queued", subagent_id: "sa-1" });
  await f.store.actions.discardLost("p:kami");
  await f.store.actions.removeThread("p:kami", "th-2");
  await f.store.actions.chatClear("p:kami");

  const executedOps = f.sent.map((c) => c.op);
  for (const op of [
    "approval.respond",
    "clarify.respond",
    "chat.interrupt",
    "chat.compress",
    "chat.btw",
    "chat.branch",
    "rollback.restore",
    "subagents.interrupt",
    "subagents.steer",
    "chat.discard",
    "thread.remove",
    "chat.clear",
  ]) {
    expect(executedOps).toContain(op);
  }

  // While hostChanged is active (Invariant 3): read-only queries and re-opening chats are NOT blocked, lifting the lock.
  f.swapToHostB();
  f.sent.length = 0;
  await f.store.actions.sessionContext("p:kami");
  await f.store.actions.rollbackList("p:kami");
  await f.store.actions.rollbackDiff("p:kami", "abc1234");
  await f.store.actions.subagentsList("p:kami");
  await f.store.actions.subagentsTail("p:kami", "sa-1");
  expect(f.sent.map((c) => c.op)).toEqual([
    "session.context",
    "rollback.list",
    "rollback.diff",
    "subagents.list",
    "subagents.tail",
  ]);

  await f.reopenOnHostB();
  expect(f.store.getState().chats["p:kami"].hostChanged).toBeFalsy();
  expect(await f.store.actions.chatCompress("p:kami")).toEqual({ output: "compressed" });
});

it("F8-1 (Invariant 5): removeThread on an unchanged server sends only thread.remove (no extra list/open/wait) for idle, running, and approval-waiting threads", async () => {
  let emit: (ev: BridgeEvent) => void = () => {};
  let onStatus: (s: BridgeStatus) => void = () => {};
  const calls: { op: string; params: Record<string, unknown> }[] = [];
  const threads = [
    { thread: "th-idle", title: "Idle", cwd: "/w", started_at: 100, running: false, needs: false, message_count: 1, last: 100 },
    { thread: "th-done", title: "Done", cwd: "/w", started_at: 200, running: false, needs: false, message_count: 1, last: 200 },
    { thread: "th-run", title: "Running", cwd: "/w", started_at: 300, running: false, needs: false, message_count: 0, last: 300 },
    { thread: "th-ask", title: "Needs approval", cwd: "/w", started_at: 400, running: false, needs: false, message_count: 0, last: 400 },
  ];
  const bridge: BridgeLike = {
    connect: async () => onStatus("open"),
    onAny: (h) => ((emit = h), () => {}),
    onStatus: (h) => ((onStatus = h), () => {}),
    request: (async (op: string, params: Record<string, unknown>) => {
      calls.push({ op, params });
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") {
        return {
          bots: [{ name: "kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false }],
        };
      }
      if (op === "chat.open") return { session_id: "main-kami", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      if (op === "thread.list") return { threads: [...threads] };
      if (op === "thread.remove") return { thread: String(params.thread), archived: true };
      if (op === "elsewhere.list") return { sessions: [] };
      if (op === "routines.list") return { routines: [] };
      if (op === "automations.list") return { automations: [] };
      if (op === "models.options") return { providers: [], current: { model: "m", provider: "p", reasoning: "high", reasoning_levels: [] } };
      if (op === "bots.platforms") return { available: true, bots: {} };
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => 200_000 });
  await store.actions.init();
  emit({ event: "turn.start", bot: "kami", session: "th-run" } as BridgeEvent);
  emit({ event: "turn.start", bot: "kami", session: "th-ask" } as BridgeEvent);
  emit({
    event: "approval.request",
    bot: "kami",
    session: "th-ask",
    request_id: "ap-th-ask",
    title: "Run command",
    command: "pnpm build",
    choices: ["once", "deny"],
  } as unknown as BridgeEvent);

  calls.length = 0;
  await store.actions.removeThread("kami", "th-done");
  expect(calls).toEqual([{ op: "thread.remove", params: { bot: "kami", thread: "th-done" } }]);

  calls.length = 0;
  await store.actions.removeThread("kami", "th-run");
  expect(calls).toEqual([{ op: "thread.remove", params: { bot: "kami", thread: "th-run" } }]);

  calls.length = 0;
  await store.actions.removeThread("kami", "th-ask");
  expect(calls).toEqual([{ op: "thread.remove", params: { bot: "kami", thread: "th-ask" } }]);

  expect(store.getState().threads.kami.map((r) => r.thread)).toEqual(["th-idle"]);
  expect(storeModule.selectAsks(store.getState())).toEqual([]);
});

it("F8-2 (Invariant 5): boot chat open, thread open, main send, and thread send on an unchanged server emit the exact baseline request counts", async () => {
  let onStatus: (s: BridgeStatus) => void = () => {};
  const calls: { op: string; params: Record<string, unknown> }[] = [];
  const bridge: BridgeLike = {
    connect: async () => onStatus("open"),
    onAny: () => () => {},
    onStatus: (h) => ((onStatus = h), () => {}),
    request: (async (op: string, params: Record<string, unknown>) => {
      calls.push({ op, params });
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") {
        return {
          bots: [
            { name: "kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false },
            { name: "friren", display_name: "Friren", is_default: false, status: "online", provider: "p", model: "m", description: "", running: false },
          ],
        };
      }
      if (op === "chat.open") return { session_id: `main-${String(params.bot)}`, guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      if (op === "thread.list") {
        return {
          threads:
            params.bot === "kami"
              ? [{ thread: "th-1", title: "Thread 1", cwd: "/w", started_at: 100, running: false, needs: false, message_count: 1, last: 100 }]
              : [],
        };
      }
      if (op === "thread.open") return { thread: String(params.thread), title: "Thread 1", cwd: "/w", messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      if (op === "chat.send") return { input_id: `in-${calls.length}` };
      if (op === "elsewhere.list") return { sessions: [] };
      if (op === "routines.list") return { routines: [] };
      if (op === "automations.list") return { automations: [] };
      if (op === "models.options") return { providers: [], current: { model: "m", provider: "p", reasoning: "high", reasoning_levels: [] } };
      if (op === "bots.platforms") return { available: true, bots: {} };
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, {
    now: () => 210_000,
    resume: () => ({
      v: 1,
      at: 200_000,
      bot: "kami",
      view: "chat",
      session: null,
      panelOpen: false,
      panelTab: "details",
      runsFull: false,
      runId: null,
      drafts: {},
      sessions: [],
    }),
  });
  store.actions.listBot("kami", true);
  store.actions.listBot("friren", true);

  // 1. Page boot / initial chat open: exactly 1 chat.open and 1 thread.list per listed bot, 0 duplicate opens.
  await store.actions.init();
  expect(calls.filter((c) => c.op === "hello")).toHaveLength(1);
  expect(calls.filter((c) => c.op === "bots.list")).toHaveLength(1);
  expect(calls.filter((c) => c.op === "chat.open").map((c) => c.params)).toEqual([{ bot: "kami" }, { bot: "friren" }]);
  expect(calls.filter((c) => c.op === "thread.list").map((c) => c.params)).toEqual([{ bot: "kami" }, { bot: "friren" }]);
  expect(calls.filter((c) => c.op === "thread.open")).toEqual([]);

  // 2. Main chat send: exactly 1 chat.send with expected_session_id, 0 extra open/list requests.
  calls.length = 0;
  await store.actions.send("hello main");
  expect(calls).toEqual([{ op: "chat.send", params: { bot: "kami", text: "hello main", expected_session_id: "main-kami" } }]);

  // 3. Thread open: exactly 1 thread.open on first open, 0 requests when opening an already-loaded healthy thread.
  calls.length = 0;
  await store.actions.openThread("kami", "th-1");
  expect(calls).toEqual([{ op: "thread.open", params: { bot: "kami", thread: "th-1" } }]);
  calls.length = 0;
  await store.actions.openThread("kami", "th-1");
  expect(calls).toEqual([]);

  // 4. Thread send: exactly 1 chat.send scoped to the thread session, 0 extra open/list requests.
  calls.length = 0;
  await store.actions.threadSend("kami", "th-1", "hello thread");
  expect(calls).toEqual([{ op: "chat.send", params: { bot: "kami", session: "th-1", text: "hello thread" } }]);
});

it("D1 (preconditions & Invariant 5): folder chats reject SSH/remote-only targets by boundary guards and emit exact baseline requests on a local bot", async () => {
  const local: Bot = { name: "kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false };
  const ssh: Bot = {
    name: "p:kami",
    display_name: "Kami SSH",
    is_default: false,
    status: "online",
    provider: "p",
    model: "m",
    description: "",
    running: false,
    host: { kind: "ssh", peer: "p", label: "A", host: "a.example" },
  };

  // Precondition 1 (Rule 31): localBot never selects a namespaced SSH peer bot.
  expect(localBot("p:kami", [ssh])).toBeUndefined();
  expect(localBot("p:kami", [ssh, local])).toBe("kami");

  // Precondition 2 (Rule 47): REMOTE_OPS blocks all folder.* lifecycle ops on a remote-only server.
  expect(REMOTE_OPS["folder.open"].send).toBe("never");
  expect(REMOTE_OPS["folder.resume"].send).toBe("never");
  expect(REMOTE_OPS["folder.close"].send).toBe("never");

  const calls: { op: string; params: Record<string, unknown> }[] = [];
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, params: Record<string, unknown>) => {
      calls.push({ op, params });
      if (op === "folder.open") return { session: "f-1", stored: "stored-f-1", model: "m", recorded: true };
      if (op === "folder.resume") return { session: "f-1", stored: "stored-f-1", messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      if (op === "chat.send") return { input_id: "in-f-1" };
      if (op === "chat.set_model") return { model: String(params.model), provider: "p", reasoning: "high", reasoning_levels: [] };
      return {};
    }) as BridgeLike["request"],
  };
  const store = createStore(bridge, { now: () => 700_000 });

  // Precondition 3 (Rule 47): store.actions.folderOpen and folderResume refuse before touching the bridge in remote-only mode.
  noteServerMode({ mode: "remote", host: "demo@vps" });
  try {
    await expect(store.actions.folderOpen("kami", "/work/app")).rejects.toThrow();
    await expect(store.actions.folderResume("kami", "/work/app", "stored-f-1")).rejects.toThrow();
    expect(calls).toEqual([]);
  } finally {
    noteServerMode({ mode: "local" });
  }

  // Baseline request counts (Invariant 5): folder chat open, send, approve, clarify, interrupt, setModel, close on an unchanged local bot.
  await store.actions.folderOpen("kami", "/work/app");
  expect(calls).toEqual([{ op: "folder.open", params: { bot: "kami", cwd: "/work/app" } }]);

  calls.length = 0;
  await store.actions.folderSend("kami", "f-1", "hello folder");
  expect(calls).toEqual([{ op: "chat.send", params: { bot: "kami", session: "f-1", text: "hello folder" } }]);

  calls.length = 0;
  await store.actions.folderApprove("kami", "f-1", "ap-f1", "once");
  expect(calls).toEqual([{ op: "approval.respond", params: { bot: "kami", session: "f-1", request_id: "ap-f1", choice: "once" } }]);

  calls.length = 0;
  await store.actions.folderClarify("kami", "f-1", "cl-f1", "yes");
  expect(calls).toEqual([{ op: "clarify.respond", params: { bot: "kami", session: "f-1", request_id: "cl-f1", answer: "yes" } }]);

  calls.length = 0;
  await store.actions.folderInterrupt("kami", "f-1");
  expect(calls).toEqual([{ op: "chat.interrupt", params: { bot: "kami", session: "f-1" } }]);

  calls.length = 0;
  await store.actions.folderClose("kami", "f-1");
  expect(calls).toEqual([{ op: "folder.close", params: { bot: "kami", session: "f-1" } }]);
});

it("D2: respondApproval and respondClarify enforce assertChatHost before delegating to a registered ChatRoute while keeping agent: and local folder routes unblocked", async () => {
  const f = await hostSwapActionFixture();
  const extKey = folderKey("p:kami", "ext-1");
  const agentKey = "agent:s-d2";
  const localFolderKey = folderKey("kami", "f-local");
  const routeCalls: string[] = [];

  try {
    // 1. External route registered via public setChatRoute on an SSH bot chat key (and stale global route from an earlier store instance).
    setChatRoute(extKey, {
      label: "ext",
      open: () => {},
      send: async () => { routeCalls.push("ext:send"); },
      interrupt: async () => { routeCalls.push("ext:interrupt"); },
      approve: async (id, choice) => { routeCalls.push(`ext:approve:${id}:${choice}`); },
      clarify: async (id, ans) => { routeCalls.push(`ext:clarify:${id}:${String(ans)}`); },
    });
    f.store.dispatch({
      type: "chat.opened",
      bot: extKey,
      res: { session_id: extKey, messages: [], running: true, lost: [], model: "m", provider: "p", reasoning: "high" },
      now: 600_050,
      host: JSON.stringify(["p", "host-a.example"]),
    });
    f.store.dispatch({
      type: "event",
      ev: { event: "approval.request", bot: "p:kami", session: "ext-1", request_id: "ap-ext", title: "Run?", command: "rm -rf /tmp/x", choices: ["deny", "once"] },
      now: 600_060,
    });
    f.store.dispatch({
      type: "event",
      ev: { event: "clarify.request", bot: "p:kami", session: "ext-1", request_id: "cl-ext", question: "Target?", choices: ["A", "B"] },
      now: 600_070,
    });

    // Also verify cross-store global chatRoutes: a fresh store2 whose p:kami thread moved to host B before store2 re-registered threadRoute.
    const sent2: { op: string; params: Record<string, unknown> }[] = [];
    const store2 = createStore({
      connect: async () => {},
      onAny: () => () => {},
      onStatus: () => () => {},
      request: (async (op: string, params: Record<string, unknown>) => {
        sent2.push({ op, params });
        return {};
      }) as BridgeLike["request"],
    }, { now: () => 610_000 });
    store2.dispatch({
      type: "bots",
      bots: [{ name: "p:kami", display_name: "Kami", is_default: false, status: "online", provider: "p", model: "m", description: "", running: true, host: { kind: "ssh", peer: "p", label: "A", host: "a.example" } }],
    });
    store2.dispatch({
      type: "chat.opened",
      bot: f.thKey,
      res: { session_id: "th-1", messages: [], running: true, lost: [], model: "m", provider: "p", reasoning: "high" },
      now: 610_010,
      host: JSON.stringify(["p", "a.example"]),
    });
    store2.dispatch({
      type: "event",
      ev: { event: "approval.request", bot: "p:kami", session: "th-1", request_id: "ap-stale-route", title: "Allow?", command: "ls", choices: ["deny", "once"] },
      now: 610_020,
    });
    // Now store2's p:kami moves to host B while store1's still-on-host-A threadRoute remains in module-global chatRoutes!
    store2.dispatch({
      type: "bots",
      bots: [{ name: "p:kami", display_name: "Kami", is_default: false, status: "online", provider: "p", model: "m", description: "", running: false, host: { kind: "ssh", peer: "p", label: "B", host: "b.example" } }],
    });
    f.sent.length = 0;
    await store2.actions.respondApproval("ap-stale-route", "once", f.thKey);
    expect(f.sent).toEqual([]);
    expect(sent2).toEqual([]);

    // Now swap store1 to host B as well: external route on extKey must be blocked before route.approve / route.clarify run.
    f.swapToHostB();
    f.sent.length = 0;
    await f.store.actions.respondApproval("ap-ext", "once", extKey);
    await f.store.actions.respondClarify("cl-ext", "A", extKey);
    expect(routeCalls).toEqual([]);
    expect(f.sent).toEqual([]);

    const extItems = f.store.getState().chats[extKey].items;
    const apCard = extItems.find((i): i is ApprovalItem => i.kind === "approval" && i.request_id === "ap-ext");
    const clCard = extItems.find((i): i is ClarifyItem => i.kind === "clarify" && i.request_id === "cl-ext");
    expect(apCard?.resolved).toBeUndefined();
    expect(apCard?.delivery).toMatchObject({ kind: "refused", choice: "once", reason: expect.stringMatching(/\S/) });
    expect(clCard?.answer).toBeUndefined();
    expect(clCard?.delivery).toMatchObject({ kind: "refused", choice: "A", reason: expect.stringMatching(/\S/) });

    // 2. Unblocking trigger (Invariant 3): once extKey re-opens on replacement host B, answers succeed through the route.
    f.store.dispatch({
      type: "chat.opened",
      bot: extKey,
      res: { session_id: extKey, messages: [], running: true, lost: [], model: "m", provider: "p", reasoning: "high" },
      now: 620_000,
      host: JSON.stringify(["p", "host-b.example"]),
    });
    f.store.dispatch({
      type: "event",
      ev: { event: "approval.request", bot: "p:kami", session: "ext-1", request_id: "ap-ext-b", title: "Run B?", command: "pwd", choices: ["deny", "once"] },
      now: 620_010,
    });
    f.store.dispatch({
      type: "event",
      ev: { event: "clarify.request", bot: "p:kami", session: "ext-1", request_id: "cl-ext-b", question: "Where B?", choices: ["X", "Y"] },
      now: 620_020,
    });
    await f.store.actions.respondApproval("ap-ext-b", "once", extKey);
    await f.store.actions.respondClarify("cl-ext-b", "X", extKey);
    expect(routeCalls).toEqual(["ext:approve:ap-ext-b:once", "ext:clarify:cl-ext-b:X"]);

    // 3. Invariant 5: agent: routes and local-bot folder chat routes never block on respondApproval / respondClarify.
    routeCalls.length = 0;
    for (const k of [agentKey, localFolderKey]) {
      setChatRoute(k, {
        label: k,
        open: () => {},
        send: async () => {},
        interrupt: async () => {},
        approve: async (id, choice) => { routeCalls.push(`${k}:approve:${id}:${choice}`); },
        clarify: async (id, ans) => { routeCalls.push(`${k}:clarify:${id}:${String(ans)}`); },
      });
      f.store.dispatch({
        type: "chat.opened",
        bot: k,
        res: { session_id: k, messages: [], running: true, lost: [], model: "m", provider: "p", reasoning: "high" },
        now: 630_000,
      });
      f.store.dispatch({
        type: "event",
        ev: { event: "approval.request", bot: k, request_id: `ap-${k}`, title: "Allow?", command: "echo ok", choices: ["deny", "once"] },
        now: 630_010,
      });
      f.store.dispatch({
        type: "event",
        ev: { event: "clarify.request", bot: k, request_id: `cl-${k}`, question: "Pick?", choices: ["1", "2"] },
        now: 630_020,
      });
      await f.store.actions.respondApproval(`ap-${k}`, "once", k);
      await f.store.actions.respondClarify(`cl-${k}`, "1", k);
    }
    expect(routeCalls).toEqual([
      `${agentKey}:approve:ap-${agentKey}:once`,
      `${agentKey}:clarify:cl-${agentKey}:1`,
      `${localFolderKey}:approve:ap-${localFolderKey}:once`,
      `${localFolderKey}:clarify:cl-${localFolderKey}:1`,
    ]);
  } finally {
    setChatRoute(extKey, null);
    setChatRoute(agentKey, null);
    setChatRoute(localFolderKey, null);
    setChatRoute(f.thKey, null);
  }
});

/** Every direct `bridge.request("<transcript-write-op>", ...)` call site in `src/state/store.ts` outside `chatRequest`,
 *  with the exact count and its host-binding guard or boundary exemption. Adding a new unguarded direct call fails D4. */
const ALLOWED_DIRECT_TRANSCRIPT_WRITES: Record<string, { count: number; guard: string }> = {
  "chat.attach": {
    count: 1,
    guard: "prepareFiles checks the delivery, connection and target before and after each read for both sendHeld and sendFiles",
  },
  "chat.send": {
    count: 9,
    guard:
      "sendHeld (sameTarget + delivery), sendFiles (delivery + sendGuard), submitBound (stillBound), sendMain (chatHostMismatch + sendGuard), folderSend (E1 remoteOnly() refusal + D1 local-only bot), threadSend (chatHostMismatch + delivery), sendHer x2 (chatHostMismatch -> openHer), answerRoute (chatHostMismatch + captureHost)",
  },
  "chat.command": {
    count: 1,
    guard: "D3: runNow is reachable only from sendMain and threadSend after their leading chatHostMismatch checks",
  },
  "chat.steer": {
    count: 1,
    guard: "queueSteer checks sameTarget(heldTarget) + sendGuard before bridge.request",
  },
  "chat.interrupt": {
    count: 1,
    guard: "E1/D1: folderInterrupt refuses when remoteOnly() and is reachable only for local-bot folder chats (localBot + PEER_REFUSED)",
  },
  "approval.respond": {
    count: 1,
    guard: "E1/D1: folderApprove refuses when remoteOnly() and is reachable only for local-bot folder chats (localBot + PEER_REFUSED)",
  },
  "clarify.respond": {
    count: 1,
    guard: "E1/D1: folderClarify refuses when remoteOnly() and is reachable only for local-bot folder chats (localBot + PEER_REFUSED)",
  },
};

it("D4: audits every direct bridge.request of a transcript-write op in store.ts against the guarded allowlist", () => {
  const src = readFileSync(new URL("./store.ts", import.meta.url), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
  const writeOps = new Set<string>(
    Object.entries(BOT_OP_CLASSIFICATION)
      .filter(([, kind]) => kind === "transcript-write")
      .map(([op]) => op),
  );
  const counts: Record<string, number> = {};
  for (const m of src.matchAll(/\bbridge\.request\(\s*["']([^"']+)["']/g)) {
    const op = m[1];
    if (writeOps.has(op)) counts[op] = (counts[op] ?? 0) + 1;
  }
  const expected = Object.fromEntries(Object.entries(ALLOWED_DIRECT_TRANSCRIPT_WRITES).map(([op, v]) => [op, v.count]));
  expect(counts).toEqual(expected);
  const files = src.split("  const prepareFiles = ")[1].split("  const attachmentIds = ")[0];
  expect(files).toMatch(/check\(\);\s*const data_base64 = await f\.read\(\);\s*check\(\);\s*results\.push\(await bridge\.request\("chat\.attach"/);
  expect(files).toContain("if (remoteOnly()) throw");
  expect(src.match(/\bprepareFiles\([^;\n]+delivery\.check\)/g)).toHaveLength(2);
});

it("E1: already-open folder chat refuses send, interrupt, approve, clarify, and setModel without touching the bridge once noteServerMode switches to remote, preserving user text and asks while keeping close unblocked", async () => {
  const calls: { op: string; params: Record<string, unknown> }[] = [];
  const kami: Bot = { name: "kami", display_name: "Kami", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false };
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, params: Record<string, unknown> = {}) => {
      calls.push({ op, params });
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: [kami] };
      if (op === "chat.open") return { session_id: "s-kami", messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high", guarded_send: true };
      if (op === "models.options") return { providers: [{ slug: "p", name: "P", models: ["m", "m2"] }], model: "m", provider: "p" };
      if (op === "folder.open") return { session: "f-1", stored: "stored-f-1", model: "m", recorded: true };
      if (op === "folder.resume") return { session: "f-live", stored: String(params.stored ?? "stored-s1"), cwd: params.cwd, messages: [], running: true, lost: [], model: "m", provider: "p", reasoning: "high" };
      if (op === "chat.send") return { input_id: "in-f-1" };
      if (op === "chat.set_model") return { model: String(params.model), provider: "p", reasoning: "high", reasoning_levels: [] };
      return {};
    }) as BridgeLike["request"],
  };

  noteServerMode({ mode: "local" });
  try {
    const store = createStore(bridge, { now: () => 800_000 });
    const ss = createSessions(new MockHost({}), () => store);
    ss.restore([
      {
        id: "s-e1",
        linkId: "abcdefgh23",
        agent: "omh",
        cwd: "/work/app",
        startedAt: 800_000,
        view: "chat",
        running: true,
        bot: "kami",
        agentSession: "stored-s1",
        messages: [],
      },
    ]);
    await store.actions.init();
    await new Promise((r) => setTimeout(r, 20));
    const key = ss.chatKey("s-e1")!;
    expect(key).toBe("fold:kami:f-live");

    // Open direct folder chat as well and seed an open approval + clarify card on the live session folder chat.
    await store.actions.folderOpen("kami", "/work/app");
    store.dispatch({
      type: "event",
      ev: { event: "approval.request", bot: "kami", session: "f-live", request_id: "ap-e1", title: "Run ls?", command: "ls", choices: ["once", "deny"] },
      now: 800_100,
    });
    store.dispatch({
      type: "event",
      ev: { event: "clarify.request", bot: "kami", session: "f-live", request_id: "cl-e1", question: "proceed?" },
      now: 800_200,
    });

    // Server mode switches to remote without a page reload (e.g. BridgeGate poll).
    noteServerMode({ mode: "remote", host: "demo@vps" });
    calls.length = 0;

    // 1. Direct store folder actions must refuse before bridge.request, and folderClose must not touch the remote bridge or block cleanup.
    await expect(store.actions.folderSend("kami", "f-1", "hi")).rejects.toThrow(/server/i);
    await expect(store.actions.folderInterrupt("kami", "f-1")).rejects.toThrow(/server/i);
    await expect(store.actions.folderApprove("kami", "f-1", "ap-1", "once")).rejects.toThrow(/server/i);
    await expect(store.actions.folderClarify("kami", "f-1", "cl-1", "yes")).rejects.toThrow(/server/i);
    await expect(store.actions.folderSetModel("kami", "f-1", { model: "m2", provider: "p" })).rejects.toThrow(/server/i);
    await expect(store.actions.folderClose("kami", "f-1")).resolves.toBeUndefined();
    expect(calls).toEqual([]);

    // 2. Caller path (sessions.ts + store ask actions) preserves user bubble text, open cards, shows refusal reason, and closes cleanly.
    await ss.send("s-e1", "keep my folder prompt");
    store.dispatch({ type: "error", message: null });
    await ss.interrupt("s-e1");
    expect(store.getState().lastError).toMatch(/server/i);
    await store.actions.respondApproval("ap-e1", "once", key);
    await store.actions.respondClarify("cl-e1", "my answer", key);
    await ss.setModel("s-e1", { id: "m2", label: "M2", provider: "p" });
    expect(calls).toEqual([]);

    const chat = store.getState().chats[key]!;
    const userBubble = chat.items.find((i): i is MessageItem => i.kind === "user" && i.text === "keep my folder prompt");
    expect(userBubble).toBeDefined();
    expect(userBubble?.error).toMatch(/server/i);
    const interruptNote = chat.items.find((i) => i.kind === "system" && /server/i.test(i.text));
    expect(interruptNote).toBeDefined();

    const apCard = chat.items.find((i): i is ApprovalItem => i.kind === "approval" && i.request_id === "ap-e1");
    expect(apCard?.resolved).toBeUndefined();
    expect(apCard?.delivery).toMatchObject({ kind: "refused", choice: "once", reason: expect.stringMatching(/server/i) });

    const clCard = chat.items.find((i): i is ClarifyItem => i.kind === "clarify" && i.request_id === "cl-e1");
    expect(clCard?.answer).toBeUndefined();
    expect(clCard?.delivery).toMatchObject({ kind: "refused", choice: "my answer", reason: expect.stringMatching(/server/i) });
    expect(ss.getState().notes["s-e1"]).toMatch(/server/i);

    ss.close("s-e1");
    await new Promise((r) => setTimeout(r, 20));
    expect(ss.getState().list).toEqual([]);
    expect(calls).toEqual([]);
  } finally {
    noteServerMode({ mode: "local" });
  }
});


// The bot leaves the list while a first read is out, the read lands, and the bot comes back on another host. The
// chat holds host A's transcript, so nothing typed or answered in it may reach host B before it is read again.
function droppedReadFixture(held: "chat.open" | "thread.open" | "thread.create" | "her.open") {
  const home: Bot = { name: "one", display_name: "One", is_default: true, status: "online", provider: "p", model: "m", description: "", running: false };
  // offline at boot, so init leaves its chat unread and selectBot makes the first read
  const botA: Bot = {
    name: "p:kami", display_name: "Kami", is_default: false, status: "offline", provider: "p", model: "m", description: "", running: false,
    host: { kind: "ssh", peer: "p", host: "host-a.example", label: "A" },
  };
  const botB: Bot = { ...botA, status: "online", host: { kind: "ssh", peer: "p", host: "host-b.example", label: "B" } };
  const calls: { op: string; params: Record<string, unknown> }[] = [];
  let answer!: () => void;
  const answered = new Promise<void>((r) => { answer = r; });
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: (async (op: string, params: Record<string, unknown> = {}) => {
      calls.push({ op, params });
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: [home, botA] };
      if (op === held && params.bot === "p:kami" && !params.existing_only) await answered;
      if (op === "chat.open") {
        return { session_id: "s-" + String(params.bot), guarded_send: true, messages: [{ id: "a-main", role: "assistant", text: "From host A", ts: 100 }], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      if (op === "thread.list") return { threads: [{ thread: "th-1", title: "Thread 1", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 }] };
      if (op === "thread.open") {
        return { thread: String(params.thread), messages: [{ id: "a-th", role: "assistant", text: "From host A thread", ts: 100 }], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
      }
      if (op === "thread.create") return { thread: "th-new", title: "", cwd: "", started_at: 20, running: false, needs: false, message_count: 0, model: "m", provider: "p", reasoning: "high" };
      if (op === "her.open") return { session: "her-1", messages: [], running: false, model: "m", provider: "p", reasoning: "high" };
      if (op === "chat.send") return { input_id: "in-1" };
      return {};
    }) as BridgeLike["request"],
  };
  const store = createStore(bridge, { now: () => 600_000 });
  const writes = () => calls.filter((c) => c.op === "chat.send" || c.op === "approval.respond");
  return { store, calls, writes, answer, home, botB, hostA: storeModule.botHostKey(botA) };
}

it("G1: a first main-chat read that lands while its bot is off the list stays host A's, so the bot's return on host B sends nothing", async () => {
  const { store, calls, writes, answer, home, botB, hostA } = droppedReadFixture("chat.open");
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });

  const opening = store.actions.selectBot("p:kami");
  await tick();
  expect(calls.some((c) => c.op === "chat.open" && c.params.bot === "p:kami")).toBe(true);
  store.dispatch({ type: "bots", bots: [home] });
  answer();
  await opening;
  expect(store.getState().chats["p:kami"]).toMatchObject({ loaded: true, openError: null, host: hostA });
  expect(store.getState().chats["p:kami"].items.some((i) => i.kind === "assistant" && i.text === "From host A")).toBe(true);
  store.dispatch({
    type: "event",
    ev: { event: "approval.request", bot: "p:kami", request_id: "ap-main", title: "Run rm?", command: "rm -rf /tmp/x", choices: ["deny", "once"] },
    now: 600_100,
  });

  store.dispatch({ type: "bots", bots: [home, botB] });
  expect(store.getState().selectedBot).toBe("p:kami");
  await store.actions.send("must not reach host B");
  await store.actions.respondApproval("ap-main", "once", "p:kami");

  expect(writes()).toEqual([]);
  const items = store.getState().chats["p:kami"].items;
  const kept = items.find((i): i is MessageItem => i.kind === "user" && i.text === "must not reach host B");
  expect(kept?.error).toMatch(/\S/);
  expect(items.find((i) => i.kind === "approval" && i.request_id === "ap-main")).toMatchObject({
    delivery: { kind: "refused", choice: "once", reason: expect.stringMatching(/\S/) },
  });
});

it("G2: a first thread read that lands while its bot is off the list stays host A's, so the bot's return on host B sends nothing", async () => {
  const { store, calls, writes, answer, home, botB, hostA } = droppedReadFixture("thread.open");
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });
  await store.actions.selectBot("p:kami");

  const opening = store.actions.openThread("p:kami", "th-1");
  await tick();
  expect(calls.some((c) => c.op === "thread.open" && c.params.bot === "p:kami")).toBe(true);
  store.dispatch({ type: "bots", bots: [home] });
  answer();
  await opening;
  const thKey = folderKey("p:kami", "th-1");
  expect(store.getState().chats[thKey]).toMatchObject({ loaded: true, openError: null, host: hostA });
  expect(store.getState().chats[thKey].items.some((i) => i.kind === "assistant" && i.text === "From host A thread")).toBe(true);
  store.dispatch({
    type: "event",
    ev: { event: "approval.request", bot: "p:kami", session: "th-1", request_id: "ap-th", title: "Deploy?", command: "deploy", choices: ["deny", "once"] },
    now: 600_100,
  });

  store.dispatch({ type: "bots", bots: [home, botB] });
  await store.actions.threadSend("p:kami", "th-1", "must not reach host B");
  await store.actions.respondApproval("ap-th", "once", thKey);

  expect(writes()).toEqual([]);
  const items = store.getState().chats[thKey].items;
  const kept = items.find((i): i is MessageItem => i.kind === "user" && i.text === "must not reach host B");
  expect(kept?.error).toMatch(/\S/);
  expect(items.find((i) => i.kind === "approval" && i.request_id === "ap-th")).toMatchObject({
    delivery: { kind: "refused", choice: "once", reason: expect.stringMatching(/\S/) },
  });
});

it.each(["thread.create", "her.open"] as const)("G3: %s keeps its original owner even when the bot leaves the roster before the reply", async op => {
  const { store, calls, writes, answer, home, botB, hostA } = droppedReadFixture(op);
  await store.actions.init();
  store.dispatch({ type: "conn", status: "open" });
  const bot = "p:kami";
  const opening = op === "thread.create" ? store.actions.newThread(bot) : store.actions.openHer(bot);
  await tick();
  expect(calls.filter(c => c.op === op)).toMatchObject([{ params: { bot, expected_peer_host: "host-a.example" } }]);
  store.dispatch({ type: "bots", bots: [home] });
  answer();
  const session = op === "thread.create" ? "th-new" : "her-1";
  expect(await opening).toBe(session);
  const key = folderKey(bot, session);
  expect(store.getState().chats[key]).toMatchObject({ loaded: true, host: hostA });
  store.dispatch({
    type: "event",
    ev: { event: "approval.request", bot, session, request_id: "ap-host", title: "Deploy?", command: "deploy", choices: ["deny", "once"] },
    now: 600_100,
  });
  store.dispatch({ type: "bots", bots: [home, botB] });
  await store.actions.respondApproval("ap-host", "once", key);
  expect(writes()).toEqual([]);
  expect(store.getState().chats[key].items.find(i => i.kind === "approval")).toMatchObject({
    delivery: { kind: "refused", choice: "once", reason: expect.stringMatching(/\S/) },
  });
});

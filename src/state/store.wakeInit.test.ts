import { afterEach, expect, it, vi } from "vitest";
import type { ResumeSnap } from "../app/resume";
import { BridgeClient } from "../lib/bridge";
import { NOTE_CLICK_MESSAGE, setNotificationSessions, workerMessage } from "../lib/notifyClick";
import { createStore } from "./store";

type Frame = { id: string; op: string; bot?: string; existing_only?: boolean };
let socket: Socket;
class Socket {
  readyState = 1;
  frames: Frame[] = [];
  onopen?: () => void;
  onclose?: () => void;
  onmessage?: (message: { data: string }) => void;
  constructor() { socket = this; }
  close() { this.readyState = 3; }
  send(data: string) {
    const frame: Frame = JSON.parse(data);
    this.frames.push(frame);
    if (frame.op === "hello" || frame.op === "bots.list") return;
    const result = frame.op === "chat.open"
      ? { session_id: "s-" + frame.bot, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "" }
      : { threads: [], automations: [], sessions: [], routines: [] };
    queueMicrotask(() => this.reply(frame, result));
  }
  reply({ id }: Frame, result: unknown) {
    this.onmessage?.({ data: JSON.stringify({ id, ok: true, result }) });
  }
}

const roster = (...names: string[]) => ({ bots: names.map((name, i) => ({
  name, is_default: !i, display_name: name, status: "online", provider: "p", model: "m", description: "", running: false,
})) });

afterEach(() => {
  setNotificationSessions(() => []);
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([false, true])("opens phone Home before and after the roster, with saved workspace: %s", async saved => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { __OMHER_RELAY__: "wss://omher.example/relay" });
  const client = new BridgeClient({ url: "ws://localhost", WebSocketImpl: Socket as unknown as typeof WebSocket });
  const store = createStore(client, {
    startAtHome: true,
    resume: () => saved ? {
      v: 1, at: 100, bot: "saved", view: "session", session: "s1", panelOpen: true, panelTab: "details",
      runsFull: true, runId: null, drafts: {}, sessions: [],
    } : null,
  });
  try {
    expect(store.getState().ui.view).toBe("home");
    const boot = store.actions.init();
    socket.onopen!();
    await vi.advanceTimersByTimeAsync(0);
    socket.reply(socket.frames[0], { bridge: "mock", version: "test", hermes: { home: "/scratch" } });
    await vi.advanceTimersByTimeAsync(0);
    const profiles = roster("default", "saved", "omh-tui");
    profiles.bots[0].display_name = "Hermes";
    profiles.bots[1].display_name = "My assistant";
    profiles.bots[2].display_name = "Omh-tui";
    socket.reply(socket.frames.find(f => f.op === "bots.list")!, profiles);
    await vi.advanceTimersByTimeAsync(0);
    await boot;
    expect(store.getState()).toMatchObject({
      selectedBot: saved ? "saved" : "default", ui: { view: "home", panelOpen: false, panelMax: false },
    });
    expect(store.getState().ui.roster).toEqual(saved ? ["saved"] : ["default", "omh-tui"]);
    expect(store.getState().bots.map(b => b.display_name)).toEqual(["Hermes Agent", "My assistant", "Oh My Hermes"]);
    workerMessage({ type: NOTE_CLICK_MESSAGE, bot: "saved" });
    expect(store.getState()).toMatchObject({ selectedBot: "saved", ui: { view: "chat" } });
  } finally {
    store.dispose();
    client.close();
  }
});

it.each(["held", "fresh"])("resumes once with the current roster when a wake replaces the first link (%s list first)", async first => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { __OMHER_RELAY__: "wss://omher.example/relay" });
  const client = new BridgeClient({ url: "ws://localhost", WebSocketImpl: Socket as unknown as typeof WebSocket });
  const resume = vi.fn((): ResumeSnap => ({
    v: 1, at: 100, bot: "saved", view: "chat", session: null, panelOpen: true, panelTab: "details",
    runsFull: false, runId: null, drafts: {}, sessions: [],
  }));
  const settled = vi.fn();
  const store = createStore(client, { resume, onSettled: settled });
  try {
    const resumed = vi.fn();
    void store.resumed.then(resumed);
    const boot = store.actions.init();
    const initial = socket;
    initial.onopen!();
    await vi.advanceTimersByTimeAsync(0);
    client.wake();
    initial.reply(initial.frames[0], { bridge: "mock", version: "test", hermes: { home: "/scratch" } });
    await vi.advanceTimersByTimeAsync(1500);
    expect(initial.frames.map(f => f.op)).toEqual(["hello", "hello"]);
    expect(socket).not.toBe(initial);
    socket.onopen!();
    const [held, fresh] = socket.frames.filter(f => f.op === "bots.list");
    if (first === "held") {
      socket.reply(held, roster("removed"));
      await vi.advanceTimersByTimeAsync(0);
      expect(store.getState().botsRead).toBe(false);
      expect(resumed).not.toHaveBeenCalled();
    }
    socket.reply(fresh, roster("default", "saved"));
    await vi.advanceTimersByTimeAsync(0);
    if (first === "fresh") {
      socket.reply(held, roster("removed"));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect.soft(resumed).toHaveBeenCalledOnce();
    expect.soft(resume).toHaveBeenCalledOnce();
    expect.soft(settled).toHaveBeenCalledOnce();
    await boot;
    expect(store.getState().selectedBot).toBe("saved");
    expect(store.getState()).toMatchObject({ ui: { panelOpen: true }, chats: { saved: { sessionId: "s-saved" } } });
    expect(socket.frames.some(f => f.bot === "removed")).toBe(false);
    expect(socket.frames.filter(f => f.op === "chat.open" && !f.existing_only).map(f => f.bot)).toEqual(["saved"]);
    expect(socket.frames.filter(f => f.op === "thread.list").map(f => f.bot)).toEqual(["saved"]);
    setNotificationSessions(() => [{ id: "s1", linkId: "abcdef2345" }]);
    workerMessage({ type: NOTE_CLICK_MESSAGE, session: "abcdef2345" });
    expect(store.getState().ui.session).toBe("s1");
    workerMessage({ type: NOTE_CLICK_MESSAGE, bot: "default" });
    expect(store.getState().selectedBot).toBe("default");
  } finally {
    store.dispose();
    client.close();
  }
});

it.each(["hello", "bots.list"])("preserves startup state if the link closes before the first %s reply", async op => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { __OMHER_RELAY__: "wss://omher.example/relay" });
  const client = new BridgeClient({ url: "ws://localhost", WebSocketImpl: Socket as unknown as typeof WebSocket });
  const settled = vi.fn();
  const store = createStore(client, {
    onSettled: settled,
    resume: () => ({
      v: 1, at: 100, bot: "saved", view: "chat", session: null, panelOpen: true, panelTab: "details",
      runsFull: false, runId: null, drafts: {}, sessions: [],
    }),
  });
  const hello = { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
  try {
    const resumed = vi.fn();
    void store.resumed.then(resumed);
    const boot = store.actions.init();
    const first = socket;
    first.onopen!();
    await vi.advanceTimersByTimeAsync(0);
    if (op === "bots.list") {
      first.reply(first.frames[0], hello);
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(first.frames.at(-1)?.op).toBe(op);
    first.close();
    first.onclose!();
    await vi.advanceTimersByTimeAsync(250);
    expect(socket).not.toBe(first);
    expect.soft(resumed).not.toHaveBeenCalled();
    socket.onopen!();
    await vi.advanceTimersByTimeAsync(0);
    for (const frame of socket.frames.filter(f => f.op === "hello")) socket.reply(frame, hello);
    await vi.advanceTimersByTimeAsync(0);
    const lists = socket.frames.filter(f => f.op === "bots.list");
    expect(lists).toHaveLength(1);
    socket.reply(lists[0], roster("default", "saved"));
    await vi.advanceTimersByTimeAsync(0);
    expect(resumed).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledOnce();
    await boot;
    expect(store.getState()).toMatchObject({ hello, selectedBot: "saved", ui: { panelOpen: true } });
  } finally {
    store.dispose();
    client.close();
  }
});

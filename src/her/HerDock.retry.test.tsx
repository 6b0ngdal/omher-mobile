import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { createStore, folderKey, type BridgeLike, type MessageItem, type Store } from "../state/store";
import type { Bot, BridgeEvent } from "../lib/protocol";
import type { BridgeStatus } from "../lib/bridge";
import { HerTab } from "./HerDock";

let activeStore: Store | null = null;
vi.mock("../state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/store")>();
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

describe("HerDock MiniChat retry target mismatch parity with Timeline", () => {
  it("hides the dead Retry button on an uncertain steer when heldMismatch is true, while keeping identical markup when nothing mismatches", async () => {
    let emit: (ev: BridgeEvent) => void = () => {};
    let statusCb: ((s: BridgeStatus) => void) | null = null;
    const sends: Record<string, unknown>[] = [];
    const bridge: BridgeLike = {
      connect: async () => statusCb?.("open"),
      onAny: (h) => ((emit = h), () => {}),
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kamiBot()] };
        if (op === "chat.open") {
          return { session_id: "s-kami", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "her.open") {
          return { session: "her-1", session_id: "her-1", messages: [], running: true, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "chat.steer") throw { code: "disconnected", message: "lost during steer" };
        if (op === "chat.send") {
          sends.push(params);
          return { input_id: "her-ok" };
        }
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 500_000 });
    activeStore = store;
    await store.actions.init();
    await store.actions.openHer("kami");
    const chatKey = folderKey("kami", "her-1");

    await store.actions.sendHer("kami", "hello her");
    await tick();
    emit({ event: "turn.end", bot: "kami", session: "her-1", outcome: "done" } as BridgeEvent);
    await tick();

    const row = store.getState().chats[chatKey].items.find((i) => i.kind === "user")!;
    expect(row).toMatchObject({ text: "hello her", steerUnknown: true });
    expect(store.actions.heldMismatch(chatKey, row.id)).toBe(false);
    const matchedHtml = renderToStaticMarkup(<HerTab bot={kamiBot()} open={false} />);
    expect(matchedHtml).toContain('class="her-retry"');
    expect(matchedHtml).not.toContain('data-testid="her-unqueue"');

    const movedBot = kamiBot({ host: { kind: "ssh", peer: "p", host: "other.example", label: "Other" } });
    store.dispatch({ type: "bots", bots: [movedBot] });
    expect(store.actions.heldMismatch(chatKey, row.id)).toBe(true);

    const movedHtml = renderToStaticMarkup(<HerTab bot={movedBot} open={false} />);
    expect(movedHtml).not.toContain('class="her-retry"');

    await store.actions.retryMessage(chatKey, row.id);
    await tick();
    expect(sends).toEqual([]);
  });

  it("retains target binding on failed queued and direct Her sends so host changes hide Retry and block resend", async () => {
    let emit: (ev: BridgeEvent) => void = () => {};
    let statusCb: ((s: BridgeStatus) => void) | null = null;
    let failSend = true;
    const sends: Record<string, unknown>[] = [];
    const bridge: BridgeLike = {
      connect: async () => statusCb?.("open"),
      onAny: (h) => ((emit = h), () => {}),
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kamiBot()] };
        if (op === "chat.open") {
          return { session_id: "s-kami", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "her.open") {
          return { session: "her-1", session_id: "her-1", messages: [], running: true, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "chat.steer") throw { code: "gateway_error", message: "refused steer" };
        if (op === "chat.send") {
          sends.push(params);
          if (failSend) throw new Error("companion send failed");
          return { input_id: "her-ok" };
        }
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 500_000 });
    activeStore = store;
    await store.actions.init();
    await store.actions.openHer("kami");
    const chatKey = folderKey("kami", "her-1");

    await store.actions.sendHer("kami", "queued her");
    await tick();
    emit({ event: "turn.end", bot: "kami", session: "her-1", outcome: "done" } as BridgeEvent);
    await tick();
    await tick();

    await store.actions.sendHer("kami", "direct her");
    const [queuedRow, directRow] = store.getState().chats[chatKey].items.filter((i) => i.kind === "user");

    const movedBot = kamiBot({ host: { kind: "ssh", peer: "p", host: "other.example", label: "Other" } });
    store.dispatch({ type: "bots", bots: [movedBot] });
    expect(store.actions.heldMismatch(chatKey, queuedRow.id)).toBe(true);
    expect(store.actions.heldMismatch(chatKey, directRow.id)).toBe(true);
    expect(renderToStaticMarkup(<HerTab bot={movedBot} open={false} />)).not.toContain('class="her-retry"');

    const before = sends.length;
    failSend = false;
    await store.actions.retryMessage(chatKey, queuedRow.id);
    await store.actions.retryMessage(chatKey, directRow.id);
    await tick();
    expect(sends.length).toBe(before);
  });

  it("B9: openHer session swap carries held messages into the new Her session as target-changed with unqueue, never dropping silently or auto-sending", async () => {
    let statusCb: ((s: BridgeStatus) => void) | null = null;
    let herSession = "her-1";
    let herRunning = true;
    const sends: Record<string, unknown>[] = [];
    const bridge: BridgeLike = {
      connect: async () => statusCb?.("open"),
      onAny: () => () => {},
      onStatus: (h) => ((statusCb = h), () => {}),
      request: (async (op: string, params: Record<string, unknown>) => {
        if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
        if (op === "bots.list") return { bots: [kamiBot()] };
        if (op === "chat.open") {
          return { session_id: "s-kami", guarded_send: true, messages: [], running: false, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "her.open") {
          return { session: herSession, session_id: herSession, messages: [], running: herRunning, lost: [], model: "m", provider: "p", reasoning: "high" };
        }
        if (op === "chat.steer") throw { code: "gateway_error", message: "refused steer" };
        if (op === "chat.send") {
          sends.push(params);
          return { input_id: "her-ok" };
        }
        return {};
      }) as BridgeLike["request"],
    };

    const store = createStore(bridge, { now: () => 600_000 });
    activeStore = store;
    await store.actions.init();
    await store.actions.openHer("kami");

    // Queue a message while her-1 is busy.
    await store.actions.sendHer("kami", "waiting for her-1");
    await tick();
    const oldKey = folderKey("kami", "her-1");
    const heldRow = store.getState().chats[oldKey].items.find((i) => i.kind === "user")!;
    expect(heldRow).toMatchObject({ text: "waiting for her-1", held: true });

    // Now openHer rotates the companion session to her-2 (idle).
    herSession = "her-2";
    herRunning = false;
    await store.actions.openHer("kami");
    await tick();

    const newKey = folderKey("kami", "her-2");
    expect(sends).toEqual([]);
    const carried = store.getState().chats[newKey]?.items.find((i) => i.kind === "user" && i.id === heldRow.id);
    expect(carried).toMatchObject({ text: "waiting for her-1", held: true });
    expect(store.actions.heldMismatch(newKey, heldRow.id)).toBe(true);

    const html = renderToStaticMarkup(<HerTab bot={kamiBot()} open={false} />);
    expect(html).toContain("waiting for her-1");
    expect(html).toContain('data-testid="her-unqueue"');

    // Unqueue detaches the mismatched row keeping its text visible, and unblocks new sends to her-2.
    store.actions.unqueueChanged(newKey, heldRow.id);
    await store.actions.sendHer("kami", "fresh for her-2");
    await tick();
    expect(sends).toEqual([{ bot: "kami", session: "her-2", text: "fresh for her-2" }]);
    expect(store.getState().chats[newKey].items.filter((i): i is MessageItem => i.kind === "user").map((i) => i.text)).toEqual([
      "waiting for her-1",
      "fresh for her-2",
    ]);
  });
});

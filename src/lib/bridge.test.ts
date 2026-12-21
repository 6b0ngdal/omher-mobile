// A bridge that died and came back listens on a new port with a new token: the client asks for the URL again before
// every dial instead of retrying the one it had.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const invoke = vi.fn<(cmd: string) => Promise<string>>();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (cmd: string) => invoke(cmd) }));

import { BridgeClient, PHONE_SCOPE_FRAME_KEY, prepareLocalPhoneBridgeUrl } from "./bridge";

class FakeSocket {
  static all: FakeSocket[] = [];
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((m: { data: string }) => void) | null = null;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  drop() {
    this.readyState = 3;
    this.onclose?.();
  }
}

const OLD = "ws://127.0.0.1:51001/?token=aaa";
const NEW = "ws://127.0.0.1:51002/?token=bbb";
const win = globalThis as unknown as { window?: Record<string, unknown> };

beforeAll(async () => {
  // load the mocked module once, so the client's dynamic import of it resolves within a few microtasks
  await import("@tauri-apps/api/core");
});

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  invoke.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
  delete win.window;
});

const client = () => new BridgeClient({ WebSocketImpl: FakeSocket as unknown as typeof WebSocket, minDelay: 10, maxDelay: 40 });

describe("reconnect after the bridge comes back", () => {
  it("in the app: asks the shell's bridge_url again and dials the new port, not the dead one", async () => {
    win.window = { __TAURI_INTERNALS__: {} };
    invoke.mockResolvedValueOnce(OLD);
    const b = client();
    const opened = b.connect();
    await vi.waitFor(() => expect(FakeSocket.all.map((s) => s.url)).toEqual([OLD]));
    FakeSocket.all[0].open();
    await opened;

    // the bridge dies; while omher starts it again the shell says so, then names the new port
    invoke.mockRejectedValueOnce("the bridge is still starting").mockResolvedValueOnce(NEW);
    const seen: string[] = [];
    b.onStatus((s) => seen.push(s));
    FakeSocket.all[0].drop();
    expect(b.status).toBe("closed");
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(10);
      expect(FakeSocket.all.map((s) => s.url)).toEqual([OLD, NEW]);
    });
    expect(invoke.mock.calls.map((c) => c[0])).toEqual(["bridge_url", "bridge_url", "bridge_url"]);

    FakeSocket.all[1].open();
    expect(b.status).toBe("open");
    expect(seen).toContain("open");
    // requests go to the new bridge
    void b.request("bots.list").catch(() => {});
    expect(FakeSocket.all[1].sent).toHaveLength(1);
    expect(FakeSocket.all[0].sent).toHaveLength(0);
    b.close();
  });

  it("in the e2e page: asks the __OMHER_BRIDGE_URL__ stand-in again", async () => {
    let url = OLD;
    const standIn = vi.fn(async () => url);
    win.window = { __OMHER_BRIDGE_URL__: standIn };
    const b = client();
    const opened = b.connect();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.all[0].open();
    await opened;
    url = NEW;
    FakeSocket.all[0].drop();
    await vi.advanceTimersByTimeAsync(50);
    expect(standIn).toHaveBeenCalledTimes(2);
    expect(FakeSocket.all.map((s) => s.url)).toEqual([OLD, NEW]);
    b.close();
  });

  it("a fixed URL option stays fixed (peers, tests)", async () => {
    const b = new BridgeClient({ url: OLD, WebSocketImpl: FakeSocket as unknown as typeof WebSocket, minDelay: 10, maxDelay: 40 });
    const opened = b.connect();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.all[0].open();
    await opened;
    FakeSocket.all[0].drop();
    await vi.advanceTimersByTimeAsync(50);
    expect(FakeSocket.all.map((s) => s.url)).toEqual([OLD, OLD]);
    b.close();
  });
});

describe("a request the client refuses before the socket", () => {
  it("is marked sent: false; one lost with the socket is not", async () => {
    const b = new BridgeClient({ url: OLD, WebSocketImpl: FakeSocket as unknown as typeof WebSocket, minDelay: 10, maxDelay: 40 });
    await expect(b.request("bots.list")).rejects.toEqual({ code: "disconnected", message: "bridge is not connected", sent: false });
    const opened = b.connect();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.all[0].open();
    await opened;
    const lost = b.request("bots.list");
    FakeSocket.all[0].drop();
    const err = await lost.catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "disconnected" });
    expect((err as { sent?: unknown }).sent).toBeUndefined();
    b.close();
  });
});

// Doriterm's link handling, as src/lib/bridge.ts states it: backoff, waking, and the requests held meanwhile.
describe("a link that drops at once, and a page that wakes", () => {
  const fixed = (o: { minDelay?: number; maxDelay?: number } = {}) =>
    new BridgeClient({ url: OLD, WebSocketImpl: FakeSocket as unknown as typeof WebSocket, minDelay: 10, maxDelay: 40, ...o });
  const opened = async (b: BridgeClient) => {
    const p = b.connect();
    await vi.advanceTimersByTimeAsync(0);
    FakeSocket.all.at(-1)!.open();
    await p;
  };
  /** The ms from now until the client dials again. */
  const untilDial = async () => {
    const n = FakeSocket.all.length;
    for (let ms = 0; ms <= 10_000; ms += 1) {
      if (FakeSocket.all.length > n) return ms;
      await vi.advanceTimersByTimeAsync(1);
    }
    return Infinity;
  };
  const sentOps = (s: FakeSocket) => s.sent.map((x) => (JSON.parse(x) as { op: string }).op);
  const answer = (s: FakeSocket, i: number, result: unknown = {}) => {
    const id = (JSON.parse(s.sent[i]) as { id: string }).id;
    s.onmessage?.({ data: JSON.stringify({ id, ok: true, result }) });
  };

  it("a link that opens and drops at once backs off instead of redialing at the shortest delay forever", async () => {
    const b = fixed();
    await opened(b);
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      FakeSocket.all.at(-1)!.drop();
      waits.push(await untilDial());
      FakeSocket.all.at(-1)!.open();
    }
    expect(waits).toEqual([10, 20, 40, 40]);
    b.close();
  });

  it("a link that held ten seconds starts the backoff over", async () => {
    const b = fixed();
    await opened(b);
    FakeSocket.all.at(-1)!.drop();
    await untilDial();
    FakeSocket.all.at(-1)!.open();
    await vi.advanceTimersByTimeAsync(10_000);
    FakeSocket.all.at(-1)!.drop();
    expect(await untilDial()).toBe(10);
    b.close();
  });

  it("coming back to the page dials at once instead of waiting out the backoff", async () => {
    const b = fixed({ maxDelay: 5000, minDelay: 5000 });
    await opened(b);
    FakeSocket.all.at(-1)!.drop();
    const n = FakeSocket.all.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(FakeSocket.all.length).toBe(n);
    b.wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.all.length).toBe(n + 1);
    // one dial, not two: the timer it replaced does not dial again
    await vi.advanceTimersByTimeAsync(6000);
    expect(FakeSocket.all.length).toBe(n + 1);
    b.close();
  });

  it("waking an open link asks once whether it still answers; one that answers keeps the screen as it was", async () => {
    const b = fixed();
    await opened(b);
    const s = FakeSocket.all.at(-1)!;
    const seen: string[] = [];
    b.onStatus((x) => seen.push(x));
    b.wake();
    b.wake();
    expect(sentOps(s)).toEqual(["hello"]);
    answer(s, 0);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(FakeSocket.all.at(-1)).toBe(s);
    expect(seen).toEqual([]);
    b.close();
  });

  it("a link that stays silent after waking is closed and dialed again", async () => {
    const b = fixed();
    await opened(b);
    const s = FakeSocket.all.at(-1)!;
    b.wake();
    await vi.advanceTimersByTimeAsync(1499);
    expect(FakeSocket.all.at(-1)).toBe(s);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(10);
    expect(FakeSocket.all.at(-1)).not.toBe(s);
    b.close();
  });

  it("a request made while the wake question is out waits for its answer, then goes on the same link", async () => {
    const b = fixed();
    await opened(b);
    const s = FakeSocket.all.at(-1)!;
    b.wake();
    const r = b.request("bots.list");
    expect(sentOps(s)).toEqual(["hello"]);
    answer(s, 0);
    await vi.advanceTimersByTimeAsync(0);
    expect(sentOps(s)).toEqual(["hello", "bots.list"]);
    answer(s, 1, { bots: [] });
    await expect(r).resolves.toEqual({ bots: [] });
    b.close();
  });

  it.each(["chat.clear", "chat.discard"] as const)("%s never follows a confirmation to another socket", async op => {
    const b = fixed();
    await opened(b);
    const s = FakeSocket.all.at(-1)!;
    b.wake();
    const result = b.request(op, { bot: "kami" }).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1510);
    const next = FakeSocket.all.at(-1)!;
    next.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentOps(s)).toEqual(["hello"]);
    expect(sentOps(next)).toEqual([]);
    await expect(result).resolves.toMatchObject({ code: "disconnected", sent: false });
    b.close();
  });

  it("when the link proves dead, a held request goes once on the next link instead of being lost", async () => {
    const b = fixed();
    await opened(b);
    const s = FakeSocket.all.at(-1)!;
    b.wake();
    const r = b.request("bots.list");
    await vi.advanceTimersByTimeAsync(1500 + 10);
    const next = FakeSocket.all.at(-1)!;
    expect(next).not.toBe(s);
    expect(sentOps(s)).toEqual(["hello"]);
    next.open();
    await vi.advanceTimersByTimeAsync(0);
    expect(sentOps(next)).toEqual(["bots.list"]);
    answer(next, 0, { bots: [] });
    await expect(r).resolves.toEqual({ bots: [] });
    b.close();
  });

  it("a held request whose link does not come back within ten seconds is refused as never sent", async () => {
    const b = fixed();
    await opened(b);
    b.wake();
    const r = b.request("bots.list").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1500 + 10_000);
    expect(await r).toMatchObject({ code: "disconnected", sent: false });
    b.close();
  });

  it("a held request is refused once the next link fails too, and the requests after it are not held", async () => {
    const b = fixed();
    await opened(b);
    b.wake();
    const r = b.request("bots.list").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1500 + 10);
    // the redial finds nobody either: what waited for it is answered now, not ten seconds later
    FakeSocket.all.at(-1)!.drop();
    await vi.advanceTimersByTimeAsync(0);
    expect(await r).toMatchObject({ code: "disconnected", sent: false });
    const later = b.request("bots.list").catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(await later).toMatchObject({ code: "disconnected", sent: false });
    b.close();
  });

  it("a link lost while the wake question is out lets the next link be asked at the next wake", async () => {
    const b = fixed();
    await opened(b);
    b.wake();
    FakeSocket.all.at(-1)!.drop();
    await untilDial();
    const next = FakeSocket.all.at(-1)!;
    next.open();
    b.wake();
    expect(sentOps(next)).toEqual(["hello"]);
    b.close();
  });
});

describe("the page tells the client it woke", () => {
  it("shown again, back online or restored from the cache: a link waiting out its backoff dials at once", async () => {
    const doc = new EventTarget() as EventTarget & { visibilityState: string };
    doc.visibilityState = "hidden";
    const page = new EventTarget();
    const g = globalThis as unknown as { document?: unknown };
    g.document = doc;
    win.window = page as unknown as Record<string, unknown>;
    try {
      const b = new BridgeClient({ url: OLD, WebSocketImpl: FakeSocket as unknown as typeof WebSocket, minDelay: 5000, maxDelay: 5000 });
      const p = b.connect();
      await vi.advanceTimersByTimeAsync(0);
      FakeSocket.all.at(-1)!.open();
      await p;
      const dialsAfter = async (fire: () => void) => {
        FakeSocket.all.at(-1)!.drop();
        const n = FakeSocket.all.length;
        fire();
        await vi.advanceTimersByTimeAsync(0);
        const dialed = FakeSocket.all.length - n;
        FakeSocket.all.at(-1)!.open();
        return dialed;
      };
      expect(await dialsAfter(() => doc.dispatchEvent(new Event("visibilitychange")))).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      FakeSocket.all.at(-1)!.open();
      doc.visibilityState = "visible";
      expect(await dialsAfter(() => doc.dispatchEvent(new Event("visibilitychange")))).toBe(1);
      expect(await dialsAfter(() => page.dispatchEvent(new Event("online")))).toBe(1);
      // every load fires pageshow; only one restored from the cache counts
      expect(await dialsAfter(() => page.dispatchEvent(new Event("pageshow")))).toBe(0);
      await vi.advanceTimersByTimeAsync(5000);
      FakeSocket.all.at(-1)!.open();
      expect(await dialsAfter(() => page.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true })))).toBe(1);
      b.close();
      const n = FakeSocket.all.length;
      page.dispatchEvent(new Event("online"));
      await vi.advanceTimersByTimeAsync(0);
      expect(FakeSocket.all.length).toBe(n);
    } finally {
      delete g.document;
    }
  });
});

it("a lost chat receipt on an open socket expires once and a late reply cannot resolve a later send", async () => {
  const b = new BridgeClient({ url: OLD, WebSocketImpl: FakeSocket as unknown as typeof WebSocket });
  const opened = b.connect();
  await vi.advanceTimersByTimeAsync(0);
  const ws = FakeSocket.all[0];
  ws.open();
  await opened;
  const results: string[] = [];
  const submit = (text: string) => b.request("chat.send", { bot: "kami", session: "th-1", text })
    .then(() => results.push("ok"), e => results.push(e.sent === false ? "not sent" : e.code));
  void submit("first");
  expect(ws.sent).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(299_999);
  expect(results).toEqual([]);
  await vi.advanceTimersByTimeAsync(1);
  expect(results).toEqual(["timeout"]);
  void submit("second");
  expect(ws.sent).toHaveLength(2);
  const reply = (index: number) => ws.onmessage?.({ data: JSON.stringify({ id: JSON.parse(ws.sent[index]).id, ok: true, result: { input_id: String(index) } }) });
  reply(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(results).toEqual(["timeout"]);
  reply(1);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(results).toEqual(["timeout", "ok"]);
  b.close();
});

describe("one-time local phone owner-scope upgrade metadata", () => {
  it("opts in only for a local phone /bridge URL, never for desktop, ?link= peers, or other origins", () => {
    // Desktop / no phone globals: never opt in
    expect(prepareLocalPhoneBridgeUrl("ws://127.0.0.1:5308/?token=dev")).toEqual({
      url: "ws://127.0.0.1:5308/?token=dev",
      optIn: false,
    });
    win.window = {
      __OMHER_RELAY__: "wss://omher.example/relay",
      __OMHER_REMOTE_BRIDGE__: "wss://omher.example/bridge",
    };
    expect(prepareLocalPhoneBridgeUrl("wss://omher.example/bridge")).toEqual({
      url: "wss://omher.example/bridge?scope=1",
      optIn: true,
    });
    expect(prepareLocalPhoneBridgeUrl("wss://omher.example/bridge?link=54321")).toEqual({
      url: "wss://omher.example/bridge?link=54321",
      optIn: false,
    });
    expect(prepareLocalPhoneBridgeUrl("wss://other.example/bridge")).toEqual({
      url: "wss://other.example/bridge",
      optIn: false,
    });
  });

  it("consumes only the first metadata frame on an opted-in socket, rejects spoofs, and clears on close", async () => {
    const scopeA = "a".repeat(64);
    const scopeSpoof = "f".repeat(64);
    const seen: { settled: boolean; scope: string | null }[] = [];
    const events: unknown[] = [];
    const b = new BridgeClient({
      url: "wss://omher.example/bridge",
      phoneScope: true,
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
      minDelay: 10,
      maxDelay: 40,
    });
    b.onOwnerScope((a) => seen.push(a));
    b.onAny((ev) => events.push(ev));
    const p = b.connect();
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeSocket.all[0];
    expect(ws.url).toBe("wss://omher.example/bridge?scope=1");
    ws.open();
    await p;
    expect(b.ownerScope()).toEqual({ settled: false, scope: null });

    // First frame is consumed as one-time metadata and never forwarded as an application event.
    ws.onmessage?.({ data: JSON.stringify({ [PHONE_SCOPE_FRAME_KEY]: scopeA }) });
    expect(b.ownerScope()).toEqual({ settled: true, scope: scopeA });
    expect(events).toHaveLength(0);

    // Any later metadata frame from upstream is ignored completely.
    ws.onmessage?.({ data: JSON.stringify({ [PHONE_SCOPE_FRAME_KEY]: scopeSpoof }) });
    expect(b.ownerScope()).toEqual({ settled: true, scope: scopeA });

    // Closing clears previous scope immediately so a replacement socket cannot inherit stale state.
    ws.drop();
    expect(b.ownerScope()).toEqual({ settled: true, scope: null });
    await vi.advanceTimersByTimeAsync(20);
    const ws2 = FakeSocket.all[1];
    ws2.open();
    expect(b.ownerScope()).toEqual({ settled: false, scope: null });

    // Older server sending an ordinary event first settles fail-closed (null) and still delivers the event.
    ws2.onmessage?.({ data: JSON.stringify({ event: "bots.update", bots: [] }) });
    expect(b.ownerScope()).toEqual({ settled: true, scope: null });
    expect(events).toHaveLength(1);
    expect(seen.at(-1)).toEqual({ settled: true, scope: null });
    b.close();
  });

  it("ignores metadata frames on non-opted-in sockets (desktop, old clients, linked peers)", async () => {
    const b = new BridgeClient({
      url: "wss://omher.example/bridge?link=5555",
      phoneScope: true,
      WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    });
    const p = b.connect();
    await vi.advanceTimersByTimeAsync(0);
    const ws = FakeSocket.all[0];
    expect(ws.url).toBe("wss://omher.example/bridge?link=5555");
    ws.open();
    await p;
    expect(b.ownerScope()).toEqual({ settled: true, scope: null });
    ws.onmessage?.({ data: JSON.stringify({ [PHONE_SCOPE_FRAME_KEY]: "a".repeat(64) }) });
    expect(b.ownerScope()).toEqual({ settled: true, scope: null });
    b.close();
  });
});

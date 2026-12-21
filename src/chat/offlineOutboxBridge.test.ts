import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BridgeClient } from "../lib/bridge";

let current: Socket;
class Socket {
  readyState = 1;
  sent: string[] = [];
  onopen?: () => void;
  onmessage?: (e: { data: string }) => void;
  constructor() { current = this; }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; }
  acknowledge(index: number, socket = this) {
    const { id } = JSON.parse(this.sent[index]);
    socket.onmessage?.({ data: JSON.stringify({ id, ok: true, result: { input_id: "accepted" } }) });
  }
}

const options = { immediate: true, timeoutMs: 200 } as const;
let client: BridgeClient;
beforeEach(async () => {
  vi.useFakeTimers();
  client = new BridgeClient({ url: "ws://localhost", WebSocketImpl: Socket as unknown as typeof WebSocket });
  const connected = client.connect();
  await vi.advanceTimersByTimeAsync(0);
  current.onopen!();
  await connected;
});
afterEach(() => {
  client.close();
  vi.useRealTimers();
});

it("never puts a guarded send into the wake buffer", async () => {
  client.wake();
  const refused = client.request("chat.send", { bot: "a", text: "earlier", expected_session_id: "expected" }, options);
  await expect(refused).rejects.toMatchObject({ sent: false });
  current.acknowledge(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(current.sent).toHaveLength(1);
});

it("a late acceptance cannot acknowledge the next request", async () => {
  const result = client.request("chat.send", { bot: "a", text: "one" }, options);
  const timedOut = expect(result).rejects.toMatchObject({ code: "timeout" });
  await vi.advanceTimersByTimeAsync(options.timeoutMs);
  await timedOut;
  const accepted = vi.fn();
  const retry = client.request("chat.send", { bot: "a", text: "two" }, options).then(accepted);
  current.acknowledge(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(accepted).not.toHaveBeenCalled();
  current.acknowledge(1);
  await retry;
  expect(accepted).toHaveBeenCalledOnce();
});

it("a replaced socket cannot acknowledge a new mutation", async () => {
  const first = current;
  client.wake();
  await vi.advanceTimersByTimeAsync(10000);
  expect(first).not.toBe(current);
  current.onopen!();
  const accepted = vi.fn();
  const latest = client.request("term_queue.cancel", { item_id: "t1" }, options).then(accepted);
  current.acknowledge(0, first);
  await vi.advanceTimersByTimeAsync(0);
  expect(accepted).not.toHaveBeenCalled();
  current.acknowledge(0);
  await latest;
  expect(accepted).toHaveBeenCalledOnce();
});

it("never buffers an approval or question while the gateway is being checked", async () => {
  client.wake();
  const a = client.request("approval.respond", { bot: "kami", request_id: "a", choice: "once" });
  const q = client.request("clarify.respond", { bot: "kami", request_id: "q", answer: "A" });
  const results = Promise.allSettled([a, q]);
  current.acknowledge(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(current.sent).toHaveLength(1);
  expect(await results).toMatchObject([
    { status: "rejected", reason: { sent: false } },
    { status: "rejected", reason: { sent: false } },
  ]);
});

it("answers on a half-open connection time out without claiming a positive receipt", async () => {
  const result = client.request("approval.respond", { bot: "kami", request_id: "a", choice: "once" });
  const settled = vi.fn();
  void result.catch(settled);
  await vi.advanceTimersByTimeAsync(30000);
  expect(settled).toHaveBeenCalledWith(expect.objectContaining({ code: "timeout" }));
  current.acknowledge(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(current.sent).toHaveLength(1);
});

function voiceRequests() {
  return [
    client.request("voice.info", { bot: "a" }),
    client.request("voice.transcribe", { bot: "a", mime: "audio/webm", data_base64: "YWJj" }),
    client.request("voice.speak", { bot: "a", text: "대화", part: 0 }),
  ];
}

it("does not queue a recording or an answer while reconnecting", async () => {
  client.wake();
  const results = Promise.allSettled(voiceRequests());
  current.acknowledge(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(current.sent).toHaveLength(1);
  for (const result of await results) expect(result).toMatchObject({ status: "rejected", reason: { sent: false } });
});

it("times out stalled speech requests without repeating any of them", async () => {
  const rejections = vi.fn();
  const results = voiceRequests().map(task => task.catch(rejections));
  await vi.advanceTimersByTimeAsync(15_000);
  expect(rejections).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(85_000);
  expect(rejections).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(90_000);
  expect(rejections).toHaveBeenCalledTimes(3);
  await Promise.all(results);
  for (const [e] of rejections.mock.calls) expect(e).toMatchObject({ code: "timeout" });
  expect(current.sent).toHaveLength(3);
  for (const i of [1, 0, 2]) current.acknowledge(i);
  expect(current.sent).toHaveLength(3);
});

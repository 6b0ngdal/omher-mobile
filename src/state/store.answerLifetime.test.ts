import { expect, it, vi } from "vitest";
import { createStore, selectAsks, type BridgeLike } from "./store";
import type { BridgeEvent } from "../lib/protocol";
import { t } from "../i18n";

const bot = "kami";
const approval = {
  event: "approval.request", bot, request_id: "one", title: "Test", command: "echo A", choices: ["once", "deny"],
} satisfies BridgeEvent;

function fixture() {
  const request = vi.fn<(op: string, params: unknown) => Promise<unknown>>(async () => ({}));
  const bridge: BridgeLike = {
    connect: async () => {},
    onAny: () => () => {},
    onStatus: () => () => {},
    request: request as BridgeLike["request"],
  };
  const store = createStore(bridge);
  const event = (ev: BridgeEvent) => store.dispatch({ type: "event", ev, now: Date.now() });
  event({ event: "turn.start", bot });
  event(approval);
  return {
    request, event, store, actions: store.actions,
    card: () => store.getState().chats[bot].items.find(i => i.kind === "approval"),
    answer: () => store.actions.respondApproval("one", "once", bot),
  };
}

it("two rapid approvals and a late tap after ACK reach one gateway call", async () => {
  const f = fixture();
  const first = f.answer();
  const next = f.actions.respondApproval("one", "deny", bot);
  expect(f.card()).toMatchObject({ delivery: { kind: "sending", choice: "once" } });
  await Promise.all([first, next]);
  await f.answer();
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.card()).toMatchObject({ resolved: "once" });
});

it("expired or unavailable options send nothing", async () => {
  const f = fixture();
  await f.actions.respondApproval("one", "always", bot);
  f.event({ event: "prompt.expired", bot, request_id: "one", reason: "timeout" });
  await f.answer();
  expect(f.request).not.toHaveBeenCalled();
  expect(f.card()).toMatchObject({ expired: "timeout" });
});

it.each(["disconnected", "timeout", "uncertain", "lost"])("a missing ACK survives re-render after %s", async code => {
  const f = fixture();
  f.request.mockRejectedValueOnce({ code });
  await f.answer();
  f.event({ event: "turn.end", bot, outcome: "done" });
  await f.answer();
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.card()).toMatchObject({ delivery: { kind: "unconfirmed", choice: "once" } });
});

it("an explicit local refusal allows one subsequent answer", async () => {
  const f = fixture();
  f.request.mockRejectedValueOnce({ code: "disconnected", message: "offline", sent: false });
  await f.answer();
  expect(f.card()).toMatchObject({ delivery: { kind: "refused" } });
  await f.answer();
  expect(f.request).toHaveBeenCalledTimes(2);
  expect(f.card()).toMatchObject({ resolved: "once" });
});

const question = {
  event: "clarify.request", bot, request_id: "question", question: "Which region?", choices: ["Seoul", "Tokyo"],
} satisfies BridgeEvent;
const draft = { picks: { q: { chosen: ["Seoul"], other: "" } }, done: [] };

it("never resends an answer or drops the warning while a late receipt is still possible", async () => {
  const f = fixture();
  f.request.mockRejectedValueOnce({ code: "timeout" });
  await f.answer();
  f.event(approval);
  await f.answer();
  await f.actions.respondApproval("one", "deny", bot);
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.card()).toMatchObject({ delivery: { kind: "unconfirmed", choice: "once" } });
});

it("an ambiguous interview can't be retried from the second surface", async () => {
  const f = fixture();
  f.event(question);
  f.request.mockRejectedValueOnce({ code: "uncertain" });
  await f.actions.respondClarify("question", "Seoul", bot);
  await f.actions.respondClarify("question", "Tokyo", bot);
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.store.getState().chats[bot].items.find(i => i.kind === "clarify"))
    .toMatchObject({ delivery: { kind: "unconfirmed", choice: "Seoul" } });
});

it.each([false, true])("a reused question id never carries old picks, including after a disconnect (%s)", lost => {
  const f = fixture();
  f.event(question);
  f.actions.draftClarify("question", draft, bot);
  const card = () => f.store.getState().chats[bot].items.find(i => i.kind === "clarify");
  const old = card();
  f.event(question);
  expect(card()?.draft).toEqual(draft);
  if (lost) {
    const now = Date.now();
    f.store.dispatch({ type: "conn", status: "closed", now: now + 1 });
    f.store.dispatch({ type: "conn", status: "open", now: now + 2 });
    f.event({ event: "turn.start", bot });
  }
  f.event({ ...question, question: "Which system?", choices: ["Linux", "Windows"] });
  expect(card()?.question).toBe("Which system?");
  expect(card()?.draft).toBeUndefined();
  expect(card()?.id).not.toBe(old?.id);
});

it("an old receipt can't mark its replacement approved, even with a recycled request id", async () => {
  const f = fixture();
  let resolve!: (value: object) => void;
  f.request.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  const first = f.answer();
  const id = f.card()?.id;
  f.event({ ...approval, command: "echo B" });
  resolve({});
  await first;
  expect(f.card()?.command).toBe("echo B");
  expect(f.card()?.id).not.toBe(id);
  expect(f.card()?.delivery).toBeUndefined();
  expect(f.card()?.resolved).toBeUndefined();
});

it("a stale reply closes the card, with no second call and no stale error code in the UI", async () => {
  const f = fixture();
  f.request.mockRejectedValueOnce({ code: "stale_prompt", message: "stale_prompt" });
  await f.answer();
  await f.answer();
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.card()?.expired).toBe("gone");
  expect(f.store.getState().lastError ?? "").not.toContain("stale_prompt");
  expect(f.card()?.delivery).toBeUndefined();
});

it("a legacy peer dropping its link after accepting an answer is unconfirmed", async () => {
  const f = fixture();
  f.store.dispatch({ type: "bots", bots: [{
    name: "peer:mini", display_name: "Mini", is_default: true, status: "online", model: "m", provider: "p", description: "", running: true,
    host: { kind: "ssh", peer: "peer", host: "mini.example", label: "Mini" },
  }] });
  f.event({ ...approval, bot: "peer:mini" });
  f.request.mockRejectedValueOnce({ code: "bot_offline", message: "peer link lost" });
  await f.actions.respondApproval("one", "once", "peer:mini");
  expect(f.request.mock.calls[0]?.[1]).toMatchObject({ bot: "peer:mini", expected_peer_host: "mini.example" });
  expect(f.store.getState().chats["peer:mini"].items.find(i => i.kind === "approval"))
    .toMatchObject({ delivery: { kind: "unconfirmed", choice: "once" } });
});

it.each(["term:mini", "term:s1", "kanban:mini"])("opens the chat for legitimate %s requests even when their name has a reserved prefix", async peer => {
  const f = fixture();
  f.event({ ...approval, bot: peer });
  const item = f.store.getState().chats[peer].items.find(i => i.kind === "approval")!;
  await f.actions.jumpToAsk(peer, item.id);
  expect(f.store.getState().selectedBot).toBe(peer);
  expect(f.store.getState().ui.focusAsk).toEqual({ bot: peer, id: item.id, seq: 1 });
});

it.each(["done", "interrupted", null] as const)("a prompt belongs to the turn that showed it even in one clock tick (end %s)", end => {
  const f = fixture();
  const other = "friren";
  const send = (ev: BridgeEvent) => f.store.dispatch({ type: "event", ev, now: 1234 });
  send({ event: "turn.start", bot: other });
  send({ ...approval, bot: other });
  if (end) send({ event: "turn.end", bot: other, outcome: end });
  send({ event: "turn.start", bot: other });
  const here = () => selectAsks(f.store.getState()).filter(i => i.bot === other);
  expect(here()).toHaveLength(0);
  send({ ...approval, bot: other });
  expect(here()).toHaveLength(end ? 0 : 1);
});

it("an explicit replay reconnects a request overtaken by a late turn.start without resending the first attempt", async () => {
  const f = fixture();
  const send = (ev: BridgeEvent) => f.store.dispatch({ type: "event", ev, now: Date.now() + 1000 });
  f.request.mockRejectedValueOnce({ code: "timeout" });
  await f.answer();
  send({ event: "turn.start", bot });
  expect(selectAsks(f.store.getState())).toHaveLength(0);
  send(approval);
  expect(selectAsks(f.store.getState())).toHaveLength(1);
  await f.answer();
  expect(f.request).toHaveBeenCalledTimes(1);
  expect(f.card()?.delivery?.kind).toBe("unconfirmed");
});

it("an offline reply after the chat was interrupted during the answer is not proof of refusal", async () => {
  const f = fixture();
  f.request.mockImplementationOnce(async () => {
    f.event({ event: "turn.end", bot, outcome: "interrupted" });
    throw { code: "bot_offline", message: "lost the link" };
  });
  await f.answer();
  expect(f.card()?.delivery?.kind).toBe("unconfirmed");
});

it("a full history reports the limit once and does not invent an actionable request", () => {
  const { event, request, store } = fixture();
  for (let i = 0; i < 2; i++) event({ event: "prompt.limit", bot: "other" });
  const state = store.getState();
  expect(state.chats.other.items.filter(i => i.kind === "system")).toMatchObject([{ text: t("card.promptLimit") }]);
  expect(state.chats.other.items.some(i => i.kind === "approval" || i.kind === "clarify")).toBe(false);
  expect(state.chats[bot].items.filter(i => i.kind === "approval")).toHaveLength(1);
  expect(request).not.toHaveBeenCalled();
});

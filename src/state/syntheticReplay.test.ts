// Synthetic protocol events. This tests the reducer, not a particular CLI adapter.
import { expect, it } from "vitest";
import { initialState, reduce, selectAsks } from "./store";
import type { BridgeEvent } from "../lib/protocol";

for (const outcome of ["done", "error"] as const) {
  it(`settles a synthetic session turn after ${outcome}`, () => {
    const bot = "agent:example";
    const now = 1700000000000;
    let state = reduce(initialState(), {
      type: "chat.opened", bot, now,
      res: { session_id: bot, messages: [], running: false, model: "", provider: "", reasoning: "" },
    });
    const events: BridgeEvent[] = [
      { event: "turn.start", bot },
      { event: "tool.start", bot, tool_id: "sample", name: "read_file", detail: "sample.txt" },
      { event: "tool.end", bot, tool_id: "sample", name: "read_file", ok: outcome === "done", ms: 10 },
      { event: "turn.end", bot, outcome },
    ];
    for (const [i, ev] of events.entries()) {
      state = reduce(state, { type: "event", ev, now: now + i + 1 });
      if (ev.event === "tool.start") expect(state.chats[bot].turn).toBeTruthy();
    }
    const chat = state.chats[bot];
    expect(chat.turn).toBeNull();
    expect(chat.lastTurn?.outcome).toBe(outcome);
    expect(selectAsks(state).filter((a) => a.bot === bot)).toEqual([]);
  });
}

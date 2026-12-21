import { describe, expect, it, vi } from "vitest";
import type { BridgeEvent, RestartResult, RestartScope, WorkUnit } from "../lib/protocol";
import { createRestarts } from "./restart";

vi.mock("../state/store", () => ({ getStore: () => ({}) }));

const HOST: RestartScope = {
  gateway: "default",
  bots: [
    { name: "default", display_name: "Hermes" },
    { name: "kami", display_name: "Kami" },
    { name: "friren", display_name: "Friren" },
  ],
};

function setup(answers: RestartResult[], scope: RestartScope = HOST) {
  const calls: [string, boolean][] = [];
  let emit: (ev: BridgeEvent) => void = () => {};
  const r = createRestarts({
    restart: async (bot, interrupt) => {
      calls.push([bot, interrupt]);
      return answers.shift() ?? { outcome: "ok" };
    },
    scope: async () => scope,
    onEvent: (fn) => {
      emit = fn;
      return () => {};
    },
  });
  return { r, calls, back: (bot: string, ok = true) => emit({ event: "bot.restarted", bot, ok } as BridgeEvent) };
}

const chat = (bot: string | null, secs = 60): WorkUnit => ({ kind: "chat", name: null, secs, bot });

describe("restart the gateway that serves a bot", () => {
  it("one press, no confirm, no --yes; every bot on that gateway reads restarting until it is back", async () => {
    const { r, calls, back } = setup([{ outcome: "ok", bots: ["default", "kami", "friren"] }]);
    await r.press("kami");
    expect(calls).toEqual([["kami", false]]);
    expect(["default", "kami", "friren"].map((b) => r.get(b).step)).toEqual(["restarting", "restarting", "restarting"]);
    back("kami");
    back("default");
    expect(r.get("kami").step).toBe("idle");
    expect(r.get("default").step).toBe("idle");
    expect(r.get("friren").step).toBe("restarting");
    back("friren");
    expect(r.get("friren").step).toBe("idle");
  });

  it("a busy gateway: Hermes' list under the pressed bot with whose each is; only Restart anyway passes --yes", async () => {
    const work = [chat("kami", 180), { kind: "cron", name: "PR digest", secs: 40, bot: "friren" } as WorkUnit];
    const { r, calls } = setup([{ outcome: "refused", work }, { outcome: "ok" }]);
    await r.press("kami");
    expect(r.get("kami")).toEqual({ step: "refused", work, bots: HOST.bots });
    expect(r.get("friren").step).toBe("idle"); // nothing went down
    expect(calls).toEqual([["kami", false]]);
    await r.anyway("kami");
    expect(calls).toEqual([
      ["kami", false],
      ["kami", true],
    ]);
  });

  it("Cancel on a refusal restarts nothing", async () => {
    const { r, calls } = setup([{ outcome: "refused", work: [chat(null)] }]);
    await r.press("kami");
    r.dismiss("kami");
    await r.anyway("kami"); // no refusal open any more: nothing runs
    expect(calls).toEqual([["kami", false]]);
    expect(r.get("kami").step).toBe("idle");
  });

  it("a bot that shares its gateway names its mates before the press; a standalone bot names none", async () => {
    const shared = setup([]);
    expect(shared.r.mates("kami")).toEqual([]);
    shared.r.ensure("kami");
    await vi.waitFor(() => expect(shared.r.mates("kami").map((m) => m.name)).toEqual(["default", "friren"]));
    const solo = setup([], { gateway: "solo", bots: [{ name: "solo", display_name: "Solo" }] });
    solo.r.ensure("solo");
    await new Promise((res) => setTimeout(res, 0));
    expect(solo.r.mates("solo")).toEqual([]);
  });

  it("a failure keeps Hermes' line and frees the other rows; a bot that did not come back says so", async () => {
    const { r, back } = setup([{ outcome: "failed", line: "Gateway service restart failed." }, { outcome: "ok" }]);
    await r.press("kami");
    expect(r.get("kami")).toEqual({ step: "failed", line: "Gateway service restart failed." });
    expect(r.get("friren").step).toBe("idle");
    await r.press("kami"); // Try again
    back("kami", false);
    expect(r.get("kami").step).toBe("failed");
  });
});

describe("a restart across a delayed read or a lost connection", () => {
  function pending() {
    const restart = vi.fn(async (_bot: string, _interrupt: boolean): Promise<RestartResult> => ({ outcome: "ok" }));
    const scope = vi.fn(async () => HOST);
    const r = createRestarts({ restart, scope, onEvent: () => () => {} });
    return { r, scope, restart };
  }

  it("reserves the row before asking which gateway to restart", async () => {
    const { r, restart } = pending();
    await Promise.all([r.press("kami"), r.press("kami"), r.press("friren")]);
    expect(restart).toHaveBeenCalledTimes(1);
    expect(r.get("friren").step).toBe("restarting");
  });

  it("never sends an interrupt after another bot joins the gateway", async () => {
    const { r, scope, restart } = pending();
    restart.mockResolvedValueOnce({ outcome: "refused", work: [chat("kami")] });
    await r.press("kami");
    scope.mockResolvedValue({ ...HOST, bots: [...HOST.bots, { name: "new", display_name: "New" }] });
    await r.anyway("kami");
    expect(restart.mock.calls).toEqual([["kami", false]]);
    expect(r.get("kami").step).toBe("failed");
    expect(r.mates("kami").map(b => b.name)).toContain("new");
  });

  it("does not turn a failed scope read into permission to restart one bot", async () => {
    const { r, scope, restart } = pending();
    scope.mockRejectedValueOnce(new Error("offline"));
    await r.press("kami");
    expect(restart).not.toHaveBeenCalled();
    expect(r.get("kami").step).toBe("failed");
    await r.press("kami");
    expect(restart).toHaveBeenCalledOnce();
  });

  it("a dropped link cancels the confirmation and ignores late replies even during a new press", async () => {
    const { r, restart } = pending();
    let finish!: (value: RestartResult) => void;
    restart.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = r.press("kami");
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
    r.disconnected();
    expect(r.get("kami").step).toBe("unknown");
    r.dismiss("kami");
    await r.press("kami");
    finish({ outcome: "refused", work: [chat("kami")] });
    await first;
    expect(r.get("kami").step).toBe("restarting");
    await r.anyway("kami");
    expect(restart.mock.calls).toEqual([["kami", false], ["kami", false]]);
  });

  it("does not allow a refusal to survive a change of connection", async () => {
    const { r, calls } = setup([{ outcome: "refused", work: [chat("kami")] }]);
    await r.press("kami");
    r.disconnected();
    await r.anyway("kami");
    expect(r.get("kami").step).toBe("idle");
    expect(calls).toEqual([["kami", false]]);
  });

  it("no event after an accepted request means unconfirmed, with no automatic retry", async () => {
    vi.useFakeTimers();
    try {
      const { r, restart } = pending();
      await r.press("kami");
      await vi.advanceTimersByTimeAsync(300_000);
      expect(r.get("kami").step).toBe("unknown");
      expect(r.get("friren").step).toBe("unknown");
      expect(restart).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

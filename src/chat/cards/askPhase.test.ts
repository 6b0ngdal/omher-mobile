import { describe, expect, it } from "vitest";
import { afterRespond, askPhase, type Sending } from "./askPhase";

const waiting: Sending<string> = { kind: "waiting" };
const open = { answered: false, open: true };

describe("askPhase: a card's one state", () => {
  it("the chat's answer wins over anything the card is doing", () => {
    expect(askPhase({ answered: true, open: false }, { kind: "sending", choice: "once" })).toEqual({ kind: "answered" });
  });

  it("an answer on its way stays on its way, even when the ask expired or its turn ended meanwhile", () => {
    const sending: Sending<string> = { kind: "sending", choice: "deny" };
    expect(askPhase({ answered: false, expired: "timeout", open: false }, sending)).toEqual(sending);
    expect(askPhase({ answered: false, open: false }, sending)).toEqual(sending);
  });

  it("an answer lost on its way keeps saying so when the turn ends, and distinguishes an open question from a closed one", () => {
    const lost: Sending<string> = { kind: "unconfirmed", choice: "once" };
    expect(askPhase(open, lost)).toEqual({ kind: "unconfirmed", choice: "once", open: true });
    expect(askPhase({ answered: false, open: false }, lost)).toEqual({ kind: "unconfirmed", choice: "once", open: false });
    expect(askPhase({ answered: false, expired: "resolved", open: false }, lost)).toEqual({ kind: "unconfirmed", choice: "once", open: false });
  });

  it("an expired ask, or one whose turn is over, is over, with why", () => {
    expect(askPhase({ answered: false, expired: "resolved", open: false }, waiting)).toEqual({ kind: "over", why: "resolved" });
    expect(askPhase({ answered: false, open: false }, waiting)).toEqual({ kind: "over", why: "turn" });
    expect(askPhase(open, waiting)).toEqual(waiting);
  });
});

describe("afterRespond: never more than is known", () => {
  it("delivered: back to waiting, and the chat marks the card answered", () => {
    expect(afterRespond("once", undefined)).toEqual({ kind: "waiting" });
  });

  it("turned down before the socket, or by the bridge: refused, with the reason, and it can be answered again", () => {
    expect(afterRespond("once", { code: "disconnected", message: "bridge is not connected", sent: false })).toEqual({
      kind: "refused",
      choice: "once",
      reason: "bridge is not connected",
    });
    expect(afterRespond("deny", { code: "bot_offline", message: "kami is offline" })).toMatchObject({ kind: "refused", reason: "kami is offline" });
    expect(afterRespond("deny", new Error("session ended"))).toMatchObject({ kind: "refused", reason: "session ended" });
  });

  it("lost with the socket on its way: unconfirmed, never called refused (it may have reached the bot)", () => {
    expect(afterRespond("session", { code: "disconnected", message: "bridge connection lost" })).toEqual({ kind: "unconfirmed", choice: "session" });
  });
});

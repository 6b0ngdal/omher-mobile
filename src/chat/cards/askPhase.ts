// What an approval or question card is doing, as one value (Doriterm's approval card: waiting, sending, then a
// result that never claims more than is known). A card never says an answer went through unless the bridge said so,
// and never says it did not when it may have.
import type { AskExpiry } from "../../state/store";
import { bridgeErrorText, replyUnconfirmed } from "../../lib/bridge";

/** The card's own side of an answer, while the bot still waits. */
export type Sending<C> =
  | { kind: "waiting" }
  | { kind: "sending"; choice: C }
  /** It never left this app, or the bridge turned it down: the person can answer again. */
  | { kind: "refused"; choice: C; reason: string }
  /** The link dropped while it was on its way: it may have reached the bot. Keep it read-only. */
  | { kind: "unconfirmed"; choice: C };

/** What the card shows. `answered` and `over` come from the chat; the rest from the card's own Sending. */
export type AskPhase<C> =
  | Exclude<Sending<C>, { kind: "unconfirmed" }>
  /** `open`: the original question and the unconfirmed answer are still on screen */
  | { kind: "unconfirmed"; choice: C; open: boolean }
  | { kind: "answered" }
  | { kind: "over"; why: AskExpiry | "turn" };

/** The phase of a card: the chat's word first (answered, expired, its turn over), then what the card is sending. An
 *  answer on its way, or lost on its way, keeps saying so when the chat moves on: the bot may have taken it, so the
 *  card never turns it into "not answered". */
export function askPhase<C>(chat: { answered: boolean; expired?: AskExpiry; open: boolean }, sending: Sending<C>): AskPhase<C> {
  if (chat.answered) return { kind: "answered" };
  if (sending.kind === "sending") return sending;
  if (sending.kind === "unconfirmed") return { ...sending, open: chat.open && !chat.expired };
  if (chat.expired) return { kind: "over", why: chat.expired };
  if (!chat.open) return { kind: "over", why: "turn" };
  return sending;
}

/** Where an answer stands once the store's respond settled: `failure` is what it rejected with (none: delivered, and
 *  the chat marks the card answered). */
export function afterRespond<C>(choice: C, failure: unknown, linkMayHaveDropped = false): Sending<C> {
  if (failure === undefined) return { kind: "waiting" };
  if (replyUnconfirmed(failure, linkMayHaveDropped))
    return { kind: "unconfirmed", choice };
  return { kind: "refused", choice, reason: bridgeErrorText(failure) };
}

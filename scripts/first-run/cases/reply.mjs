import { sendGreeting } from "../../../src/home/firstReply.ts";

// Q has no browser or child-process permissions. Exercise the phone's real
// transaction with a disposable transport. Browser and terminal evidence is
// separate; neither is evidence of a reply on another device.
export async function run(ctx) {
  if (ctx.mode !== "fixture") return { status: "unverified", checks: 1 };
  const bot = "fixture";
  const session = "fresh";
  const text = "첫 연결 확인 731에 731로 답해 줘";
  const row = { thread: session, running: false, needs: false, message_count: 0 };
  const prompt = { role: "user", text };
  const reply = { role: "assistant", text: "731" };
  let checks = 0;
  for (const [scenario, expected, sends] of [
    ["reply", "received", 1], ["account", "account", 0], ["limit", "limited", 0],
    ["previous", "unavailable", 0], ["history", "unavailable", 0], ["peer", "unavailable", 0],
    ["different", "unknown", 1], ["lost", "unknown", 1], ["error", "unknown", 1],
    ["receipt", "checking", 1], ["wrong-bot", "checking", 1], ["wrong-thread", "checking", 1],
  ]) {
    let emit;
    let closed = false;
    const sent = [];
    const states = [];
    const client = {
      async connect() {},
      onStatus() { return () => {}; },
      onAny(handler) { emit = handler; return () => {}; },
      close() { closed = true; },
      async request(op, params) {
        switch (op) {
          case "bots.list":
            return { bots: [{ name: bot, host: scenario === "peer" ? {} : undefined, status: "online" }] };
          case "bots.ready":
            return { ok: !["account", "limit"].includes(scenario), limited: scenario === "limit" };
          case "thread.list":
            return { threads: scenario === "previous" ? [row] : [] };
          case "thread.create":
            return row;
          case "thread.open":
            return {
              ...row, session_id: session,
              messages: sent.length ? [scenario === "different" ? { ...prompt, text: "other" } : prompt, reply]
                : scenario === "history" ? [reply] : [],
            };
          case "chat.send": {
            sent.push(params);
            if (scenario === "lost") throw new Error("lost receipt");
            const target = { bot: scenario === "wrong-bot" ? "elsewhere" : bot,
              session: scenario === "wrong-thread" ? "old" : session };
            if (scenario !== "receipt") {
              emit({ ...target, event: "turn.start" });
              emit({ ...target, event: "message", id: "answer", text: reply.text });
              emit({ ...target, event: "turn.end", outcome: scenario === "error" ? "error" : "done" });
            }
            return { input_id: "accepted" };
          }
          default: throw new Error("unexpected operation");
        }
      },
    };
    const cancel = sendGreeting(client, bot, "hello", text, state => states.push(state));
    await new Promise(resolve => setImmediate(resolve));
    const last = states.at(-1);
    const count = states.length;
    cancel();
    emit({ bot, session, event: "turn.start" });
    emit({ bot, session, event: "message", id: "late", text: "731" });
    emit({ bot, session, event: "turn.end", outcome: "done" });
    await new Promise(resolve => setImmediate(resolve));
    checks++;
    if (!closed || states.length !== count || last.kind !== expected || sent.length !== sends ||
        sent.some(p => p.bot !== bot || p.session !== session || p.text !== text) ||
        states.filter(s => s.kind === "received").length !== Number(expected === "received") ||
        (expected === "received" && last.text !== "731")) {
      return { status: "fail", checks };
    }
  }
  return { status: "pass", checks };
}

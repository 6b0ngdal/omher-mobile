import { expect, type Page } from "@playwright/test";
import { mockOp } from "./narrow-check";

interface Gate {
  sockets: WebSocket[];
  offline: boolean;
  scope?: string;
  terminalResult?: string;
  oldBridge?: boolean;
  sessionOnly?: boolean;
  next?: { op: string; mode: "delay" | "lose" | "empty" | "reject" };
  release?: () => void;
}

declare global {
  interface Window { queueGate: Gate }
}

export async function installGate(page: Page, initialDelay?: string) {
  await page.addInitScript(({ port, initialDelay }) => {
    const gate: Gate = window.queueGate = { sockets: [], offline: false };
    if (initialDelay) gate.next = { op: initialDelay, mode: "delay" };
    window.WebSocket = class extends WebSocket {
      private holds = new Map<string, (ev: MessageEvent) => void>();
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (new URL(url).port !== port) return;
        gate.sockets.push(this);
        if (gate.offline) this.close();
        this.addEventListener("message", ev => {
          const frame = JSON.parse(ev.data);
          if (gate.sessionOnly && frame.result?.history_id) {
            ev.stopImmediatePropagation();
            delete frame.result.history_id;
            this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
            return;
          }
          if (gate.oldBridge && frame.result?.guarded_send) {
            ev.stopImmediatePropagation();
            delete frame.result.guarded_send;
            this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
            return;
          }
          const id = frame.id;
          const hold = this.holds.get(id);
          if (!hold) return;
          ev.stopImmediatePropagation();
          this.holds.delete(id);
          hold(ev);
        }, true);
      }
      send(data: string) {
        const { id, op, session_id } = JSON.parse(data);
        if (op === "term_queue.list" && session_id) gate.scope = session_id;
        const next = gate.next;
        if (!next || next.op !== op) return super.send(data);
        delete gate.next;
        const reply = (data: string) => this.dispatchEvent(new MessageEvent("message", { data }));
        if (next.mode === "reject") {
          queueMicrotask(() => reply(JSON.stringify({ id, ok: false, error: { code: "busy", message: "refused" } })));
          return;
        }
        this.holds.set(id, ev => {
          if (next.mode === "lose") this.close();
          else if (next.mode === "empty") reply(JSON.stringify({ id, ok: true, result: {} }));
          else gate.release = () => reply(ev.data);
        });
        super.send(data);
      }
    };
  }, { port: process.env.OMHER_MOCK_PORT || "5308", initialDelay });
}

export async function delay(page: Page, op: string, mode: NonNullable<Gate["next"]>["mode"] = "delay") {
  await page.evaluate((next) => { window.queueGate.next = next; }, { op, mode });
}

export async function release(page: Page) {
  await page.evaluate(() => {
    window.queueGate.release!();
    delete window.queueGate.release;
  });
}

export async function disconnect(page: Page) {
  await page.evaluate(() => {
    window.queueGate.offline = true;
    for (const ws of window.queueGate.sockets) ws.close();
  });
}

export async function reconnect(page: Page) {
  await page.evaluate(() => {
    window.queueGate.offline = false;
    window.dispatchEvent(new Event("online"));
  });
}

export async function offline(page: Page, ...texts: string[]) {
  await disconnect(page);
  await expect(page.getByTestId("bot-offline-outbox")).toBeVisible();
  for (const text of texts) {
    await page.getByTestId("composer").fill(text);
    await page.getByTestId("send").click();
    await expect(page.getByTestId("composer")).toHaveValue("");
  }
  await expect(page.getByTestId("bot-outbox-item")).toHaveCount(texts.length);
}

export async function delivered() {
  const { submits } = await mockOp("mock.submits") as { submits: { bot: string; text: string }[] };
  const { steers } = await mockOp("mock.steers") as { steers: unknown[] };
  expect(steers).toEqual([]);
  return submits.map(({ bot, text }) => [bot, text]);
}

export async function queueScope(page: Page) {
  await page.waitForFunction(() => !!window.queueGate.scope, undefined, { timeout: 5000 });
  return page.evaluate(() => window.queueGate.scope!);
}

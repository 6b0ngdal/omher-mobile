// A phone's bridge sockets drop all the time (the screen goes off, another app comes up), and a read out on one is
// lost with it ("bridge connection lost"). `bridgeDrop` wraps the page's WebSocket before it loads; `dropNext(op)`
// (or `first` at load) loses the next request of that op, as a half-open socket does, then closes every bridge
// socket 300 ms later. The page's clients dial again by themselves.
import type { Page } from "@playwright/test";

type W = { __bridgeSockets: WebSocket[]; __dropNext?: string | null };

export async function bridgeDrop(page: Page, first: string | null = null) {
  await page.addInitScript((op) => {
    const w = window as unknown as W;
    w.__bridgeSockets = [];
    w.__dropNext = op;
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (String(url).includes("token=e2e")) w.__bridgeSockets.push(this);
      }
      send(data: string) {
        if (w.__dropNext && w.__bridgeSockets.includes(this) && String(data).includes(`"op":"${w.__dropNext}"`)) {
          w.__dropNext = null;
          setTimeout(() => w.__bridgeSockets.splice(0).forEach((s) => s.close()), 300);
          return;
        }
        super.send(data);
      }
    } as typeof WebSocket;
  }, first);
  return {
    dropNext: (op: string) => page.evaluate((o) => void ((window as unknown as W).__dropNext = o), op),
    /** Whether the drop happened (the op was sent and lost). */
    dropped: () => page.evaluate(() => !(window as unknown as W).__dropNext),
  };
}

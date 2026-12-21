// The link to the bridge drops while a bot waits on an approval (sleep/wake, a bridge restart). Hermes still waits:
// after the reconnect the bridge says the turn runs and sends the same ask again, and the ask is back in Needs you
// and answerable. It used to read "Not answered" for good: the replayed ask was dropped as a duplicate of the card
// the outage had closed.
import { expect, test, type Page } from "@playwright/test";

const MOCK = Number(process.env.OMHER_MOCK_PORT || 5308);

async function mock(op: string, params: Record<string, unknown> = {}): Promise<any> {
  const ws = new WebSocket(`ws://127.0.0.1:${MOCK}/?token=e2e`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("mock websocket error"));
  });
  const reply = await new Promise<any>((res) => {
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id === "r1") res(msg);
    };
    ws.send(JSON.stringify({ id: "r1", op, ...params }));
  });
  ws.close();
  expect(reply.ok, JSON.stringify(reply)).toBe(true);
  return reply.result;
}
const calls = async (op: string) => (await mock("mock.calls")).calls.filter((c: any) => c.op === op);

async function open(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("bot-friren").getByTestId("bot-sub")).toContainText("updater");
}

test.beforeEach(async () => {
  await mock("mock.reset");
});

test("a wake during startup restores the saved chat and keeps saving later changes", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("omher.resume", JSON.stringify({
    v: 1, at: 1, bot: "friren", view: "chat", session: null, panelOpen: false, panelTab: "details",
    runsFull: false, runId: null, drafts: { friren: "저장된 초안" }, sessions: [],
  })));
  let probe = false;
  await page.routeWebSocket(url => url.port === String(MOCK), client => {
    const server = client.connectToServer();
    let startup = false;
    client.onMessage(async data => {
      if (JSON.parse(String(data)).op === "hello") {
        if (startup) {
          probe = true;
          return;
        }
        startup = true;
        await page.evaluate(() => window.dispatchEvent(new Event("online")));
      }
      server.send(data);
    });
  });
  await page.goto("/");
  await expect.poll(() => calls("bots.list")).toHaveLength(2);
  expect(probe).toBe(true);
  await expect(page.getByTestId("bot-friren")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("composer")).toHaveValue("저장된 초안");
  await page.getByTestId("menu").click();
  await page.getByTestId("bot-kami").click();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("omher.resume") || "null")?.bot)).toBe("kami");
});

test("an approval still waiting after the bridge comes back is in Needs you again and can be answered", async ({ page }) => {
  let drop: (() => void) | null = null;
  await page.routeWebSocket(/127\.0\.0\.1/, (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((raw) => server.send(raw));
    drop = () => ws.close({ code: 1011, reason: "bridge went away" });
  });
  await open(page);
  await mock("mock.ask", { bot: "friren", kind: "approval" });
  const dot = page.getByTestId("bot-friren").getByTestId("needs");
  await expect(dot).toBeVisible();

  const reads = async () => (await calls("chat.open")).filter((c: any) => c.params.bot === "friren").length;
  const before = await reads();
  drop!();
  // the outage closes the turn here; the reconnect reads the chat again and the bridge replays the ask
  await expect.poll(reads, { timeout: 10_000 }).toBeGreaterThan(before);
  await expect(page.getByTestId("needs-strip")).toBeVisible();
  await expect(dot).toBeVisible();

  await page.getByTestId("bot-friren").click();
  const cards = page.getByTestId("timeline").getByTestId("card-approval");
  await expect(cards).toHaveCount(1);
  await cards.focus();
  await page.keyboard.press("2"); // Allow once
  await expect(page.getByTestId("timeline").getByTestId("card-line")).toHaveText(/Allowed once/);
  expect(await calls("approval.respond")).toEqual([
    expect.objectContaining({ params: expect.objectContaining({ bot: "friren", choice: "once" }) }),
  ]);
  await expect(dot).toHaveCount(0);
});

for (const width of [390, 412]) {
  test(`reconnecting to the same running request keeps one answer and never claims Stop at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    let drop: () => void;
    let withholdProbe = false;
    await page.routeWebSocket(/127\.0\.0\.1/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((data) => {
        if (withholdProbe && JSON.parse(String(data)).op === "hello") {
          withholdProbe = false;
          return;
        }
        server.send(data);
      });
      drop = () => ws.close({ code: 1011, reason: "connection lost" });
    });
    const bot = "friren";
    await mock("mock.manual", { bot, on: true });
    await open(page);
    await page.getByTestId("menu").click();
    await expect(page.getByTestId("window")).toHaveClass(/drawer-open/);
    await page.getByTestId("bot-friren").click();
    const timeline = page.getByTestId("timeline");
    const composer = page.getByTestId("composer");
    await composer.fill("Continue once");
    await page.getByTestId("send").click();
    await expect.poll(() => calls("chat.send")).toHaveLength(1);
    const reads = async () => (await calls("chat.open")).filter((c: any) => c.params.bot === bot).length;
    const before = await reads();
    const emit = (...events: object[]) => mock("mock.emit", { events });
    await emit({ event: "delta", bot, text: "답변 앞부분 α\n" });
    await expect(timeline).toContainText("답변 앞부분 α");
    if (width === 390) drop!();
    else {
      withholdProbe = true;
      await page.evaluate(() => window.dispatchEvent(new Event("online")));
    }
    await expect.poll(reads, { timeout: 10_000 }).toBeGreaterThan(before);
    await expect(page.getByTestId("stop")).toBeVisible();
    await emit({ event: "delta", bot, text: "답변 뒷부분 β\n" });
    await expect(timeline).toContainText("답변 뒷부분 β");
    await emit({ event: "message", bot, id: "final-answer", text: "답변 앞부분 α\n답변 뒷부분 β" });
    await mock("mock.endTurn", { bot });
    await expect(page.getByTestId("stop")).toHaveCount(0);
    await expect(timeline).toContainText("답변 앞부분 α 답변 뒷부분 β");
    await expect(timeline).not.toContainText("Stopped after");
    await expect(timeline.getByText(/Lost contact after/)).toHaveCount(1);
    for (const token of ["α", "β"]) expect((await timeline.innerText()).split(token)).toHaveLength(2);
    expect(await calls("chat.send")).toHaveLength(1);
  });
}

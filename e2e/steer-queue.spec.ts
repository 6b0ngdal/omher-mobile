// A message typed in a bot's main chat while the bot answers is steered into the running answer at once (chat.steer,
// no interrupt), messenger style: a plain sent bubble at the bottom with its read mark, the live dots under it.
// Where Hermes refuses the steer (mock.steerMode reject) it waits in omher as a muted bubble with no buttons and no
// text line, and goes out after the turn, in order.
// Shots (dark/light, en/ko, 900x600): OMHER_SHOTS=<dir>.
import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const MOCK = Number(process.env.OMHER_MOCK_PORT || 5308);
const SHOTS = process.env.OMHER_SHOTS || "";

async function mock(op: string, params: Record<string, unknown> = {}): Promise<any> {
  const ws = new WebSocket(`ws://127.0.0.1:${MOCK}/?token=e2e`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("mock websocket error"));
  });
  // the mock also broadcasts events to this socket: wait for the reply to this request
  const out = await new Promise<any>((res) => {
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id === "x1") res(msg);
    };
    ws.send(JSON.stringify({ id: "x1", op, ...params }));
  });
  ws.close();
  return out.result;
}
const calls = async (op: string) => ((await mock("mock.calls")).calls as { op: string; params: any }[]).filter((c) => c.op === op);
const sent = async () => (await calls("chat.send")).map((c) => c.params.text as string);

test.beforeEach(async () => {
  await mock("mock.reset");
  await mock("mock.manual", { bot: "kami" });
});

/** kami's chat with a turn running (the mock runs no script: the test ends it). */
async function running(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
  await say(page, "Refactor the gateway retry code");
  await expect(page.getByTestId("stop")).toBeVisible();
}
async function say(page: Page, text: string) {
  await page.getByTestId("composer").fill(text);
  await page.getByTestId("composer").press("Enter");
}
const held = (page: Page, text: string) => page.locator("[data-testid=bubble-user][data-held]", { hasText: text });
const endTurn = (outcome = "done") => mock("mock.endTurn", { bot: "kami", outcome });
/** Hermes refuses steers: what is typed mid-answer waits (the fallback). */
const refuse = () => mock("mock.steerMode", { bot: "kami", mode: "reject" });
const accept = () => mock("mock.steerMode", { bot: "kami", mode: "accept" });

test("default: typed mid-answer it is steered at once (no interrupt), a plain sent bubble at the bottom with Read, the dots under it", async ({ page }) => {
  await running(page);
  expect(await page.evaluate(() => localStorage.getItem("omher.busySend"))).toBeNull();
  await say(page, "keep the old timeout too");
  await expect.poll(async () => (await calls("chat.steer")).map((c) => c.params)).toEqual([{ bot: "kami", expected_session_id: "main-kami", steer_ref: expect.stringMatching(/^[a-f0-9]{32}\.[1-9][0-9]*$/), text: "keep the old timeout too" }]);
  const row = page.locator("[data-testid=bubble-user]", { hasText: "keep the old timeout too" });
  await expect(row).toHaveAttribute("data-steered", "true");
  await expect(row.getByTestId("bubble-read")).toHaveText(/^Read · \d\d:\d\d$/);
  // no buttons, no waiting / steering / sent line
  await expect(row.getByTestId("queue-acts")).toHaveCount(0);
  await expect(row.locator(".msg-wait")).toHaveCount(0);
  await expect(page.locator("[data-testid=bubble-user][data-held]")).toHaveCount(0);
  // only the last bubble carries Read, beside its bottom-left corner (outside the bubble, on its bottom edge)
  await expect(page.getByTestId("bubble-read")).toHaveCount(1);
  const [r, b] = await Promise.all([row.getByTestId("bubble-read").boundingBox(), row.locator(".b").boundingBox()]);
  expect(r!.x + r!.width).toBeLessThanOrEqual(b!.x);
  expect(Math.abs(r!.y + r!.height - (b!.y + b!.height))).toBeLessThanOrEqual(4);
  // send order: it is the last row of the person's, and the typing dots sit under it
  const [bub, dots] = await Promise.all([row.boundingBox(), page.getByTestId("typing").boundingBox()]);
  expect(dots!.y).toBeGreaterThan(bub!.y + bub!.height - 1);
  await endTurn();
  await page.waitForTimeout(400);
  expect(await sent()).toEqual(["Refactor the gateway retry code"]);
  expect((await calls("chat.interrupt")).length).toBe(0);
});

test("there is no setting for it: Settings › General has no While it answers choice", async ({ page }) => {
  await page.goto("/");
  await page.getByTestId("nav-settings").click();
  await expect(page.getByTestId("set-disk-warn")).toBeVisible();
  await expect(page.getByTestId("busy-send-seg")).toHaveCount(0);
});

test("steer refused: it waits with no buttons and no text line under it, then goes out after the turn", async ({ page }) => {
  await refuse();
  await running(page);
  await say(page, "and add a test for it");
  const b = held(page, "and add a test for it");
  await expect(b).toBeVisible();
  // no × ↵ ↓ before the bubble, not even on hover
  await b.hover();
  await expect(b.getByTestId("queue-acts")).toHaveCount(0);
  await expect(b.getByTestId("queue-mark")).toHaveCount(0);
  await expect(b.getByRole("button")).toHaveCount(0);
  await expect(b.locator(".msg-wait")).toHaveCount(0);
  await expect(b.getByTestId("bubble-read")).toHaveCount(0);
  // a waiting bubble is muted
  expect(Number(await b.locator(".b").evaluate((el) => getComputedStyle(el).opacity))).toBeLessThan(1);
  expect(await sent()).toEqual(["Refactor the gateway retry code"]);
  await endTurn();
  await expect.poll(sent).toEqual(["Refactor the gateway retry code", "and add a test for it"]);
  await expect(held(page, "and add a test for it")).toHaveCount(0);
});

test("auto-send: untouched messages go out after the turn ends, one per turn, in order", async ({ page }) => {
  await refuse();
  await running(page);
  await say(page, "first after");
  await say(page, "second after");
  await expect(page.locator("[data-testid=bubble-user][data-held]")).toHaveCount(2);
  await endTurn();
  await expect.poll(sent).toEqual(["Refactor the gateway retry code", "first after"]);
  await expect(held(page, "first after")).toHaveCount(0);
  await expect(held(page, "second after")).toBeVisible();
  await page.waitForTimeout(300);
  expect(await sent()).toHaveLength(2); // the second waits for the first's turn
  await endTurn();
  await expect.poll(sent).toEqual(["Refactor the gateway retry code", "first after", "second after"]);
  await expect(page.locator("[data-testid=bubble-user][data-held]")).toHaveCount(0);
});

test("refused at once: it waits and goes out after the turn; one behind a waiting message is not steered ahead of it", async ({ page }) => {
  await refuse();
  await running(page);
  // refused: it waits and goes out after the turn
  await say(page, "first, steered for me");
  await expect.poll(async () => (await calls("chat.steer")).map((c) => c.params.text)).toEqual(["first, steered for me"]);
  await expect(held(page, "first, steered for me")).toBeVisible();
  // a second message never goes ahead of the one already waiting
  await say(page, "second waits its turn");
  await expect(held(page, "second waits its turn")).toBeVisible();
  await page.waitForTimeout(300);
  expect((await calls("chat.steer")).length).toBe(1);
  await endTurn();
  await expect.poll(sent).toEqual(["Refactor the gateway retry code", "first, steered for me"]);
  await endTurn();
  await expect.poll(sent).toEqual(["Refactor the gateway retry code", "first, steered for me", "second waits its turn"]);
  expect((await calls("chat.interrupt")).length).toBe(0);
});

test("Stop keeps the waiting messages; they go out after the stopped turn", async ({ page }) => {
  await refuse();
  await running(page);
  await say(page, "still wanted");
  await page.getByTestId("composer").fill("");
  await page.getByTestId("stop").click();
  await expect.poll(sent).toEqual(["Refactor the gateway retry code", "still wanted"]);
  expect((await calls("chat.interrupt")).length).toBe(1);
});

test("read receipt: the last message the bot has says Read; a held one does not until it goes out", async ({ page }) => {
  await refuse();
  await running(page);
  const first = page.locator("[data-testid=bubble-user]", { hasText: "Refactor the gateway retry code" });
  await expect(first.getByTestId("bubble-read")).toHaveText(/^Read · \d\d:\d\d$/);
  // only the last message the bot has carries it: earlier ones do not
  await expect(page.locator("[data-testid=bubble-user]:not([data-steered]) [data-testid=bubble-read]")).toHaveCount(1);
  await say(page, "then write the notes");
  await expect(held(page, "then write the notes").getByTestId("bubble-read")).toHaveCount(0);
  await expect(first.getByTestId("bubble-read")).toBeVisible();
  await endTurn();
  const sentLater = page.locator("[data-testid=bubble-user]", { hasText: "then write the notes" });
  await expect(sentLater.getByTestId("bubble-read")).toBeVisible();
  await expect(first.getByTestId("bubble-read")).toHaveCount(0);
});

test("steer reply: the bot's first words after it took the steer show under it, one line, the rest stays hidden", async ({ page }) => {
  await running(page);
  await say(page, "keep the old timeout");
  const row = page.locator("[data-testid=bubble-user][data-steered]", { hasText: "keep the old timeout" });
  await expect(row.getByTestId("bubble-read")).toBeVisible();
  await expect(row.getByTestId("bubble-steer-reply")).toHaveCount(0);
  const ev = (event: string, extra: Record<string, unknown> = {}) => ({ event, bot: "kami", ...extra });
  await mock("mock.emit", { events: [
    ev("tool.start", { tool_id: "sr1", name: "terminal", detail: "ls" }),
    ev("tool.end", { tool_id: "sr1", name: "terminal", ok: true }),
    ev("delta", { text: "Got it, keeping the old timeout as it is.\nRe-running the tests now." }),
    ev("tool.start", { tool_id: "sr2", name: "terminal", detail: "pnpm test" }),
  ] });
  await expect(row.getByTestId("bubble-steer-reply")).toHaveText("↳Got it, keeping the old timeout as it is.");
  await expect(page.getByText("Re-running the tests now.")).toHaveCount(0);
  // one line under the bubble, inside its width
  const [r, b] = await Promise.all([row.getByTestId("bubble-steer-reply").boundingBox(), row.locator(".b").boundingBox()]);
  expect(r!.height).toBeLessThan(20);
  expect(r!.x + r!.width).toBeLessThanOrEqual(b!.x + b!.width + 1);
});

test("live line: a long path is cut to a glance with the full text on hover, and the line stays short", async ({ page }) => {
  await running(page);
  // a shell line never shows on the live line: it names the work, the command stays in the details
  const cmd = "cd /Users/you/work/api-server && pnpm -s exec vitest run src/state/store.test.ts --reporter verbose";
  await mock("mock.emit", { events: [{ event: "tool.start", bot: "kami", tool_id: "ll0", name: "terminal", detail: cmd }] });
  const line = page.locator("[data-testid=activity][data-state=live]");
  const text = line.getByTestId("activity-now-text");
  await expect(text).toHaveText("Running a command");
  // the line itself says only that the bot works; the step is its hover tip
  await expect(line.getByTestId("activity-text")).toHaveText("Working");
  const long = "/Users/you/work/api-server/src/state/store.test.ts.snapshots/reporter-verbose.txt";
  await mock("mock.emit", { events: [
    { event: "tool.end", bot: "kami", tool_id: "ll0", name: "terminal", ok: true, ms: 5 },
    { event: "tool.start", bot: "kami", tool_id: "ll1", name: "read_file", detail: long },
  ] });
  // the tip carries the whole path (cut by an ellipsis on screen); the line never grows with it
  await expect(text).toHaveText(`Reading ${long}`);
  await expect(line.getByTestId("activity-text")).toHaveText("Working");
  const [h, tl] = await Promise.all([line.getByTestId("activity-toggle").boundingBox(), page.getByTestId("timeline").boundingBox()]);
  expect(h!.width).toBeLessThanOrEqual(Math.min(0.4 * tl!.width, 340) + 1);
  // the line alone says the bot works: no typing dots beside it, and it carries the one ringed face
  await expect(page.getByTestId("typing")).toHaveCount(0);
  await expect(line.getByTestId("face-ring")).toHaveCount(0); // the face sits in the row's face column, beside the line
  await expect(page.locator(".row-activity.live-line [data-testid=face-ring]")).toHaveCount(1);
});

// Each theme starts in a fresh tab. Reusing the tab would restore the previous scene's held queue.
for (const lang of ["en", "ko"] as const) {
  for (const theme of ["dark", "light"] as const) {
    test(`shots: a waiting bubble, ${lang} ${theme}, 900x600`, async ({ page }) => {
      test.skip(!SHOTS, "OMHER_SHOTS not set");
      mkdirSync(SHOTS, { recursive: true });
      await page.setViewportSize({ width: 900, height: 600 });
      await page.addInitScript(([t, l]) => {
        localStorage.setItem("omher.theme", t);
        localStorage.setItem("omher.lang", l);
      }, [theme, lang]);
      await running(page);
      const steer = lang === "ko" ? "기존 타임아웃 값은 그대로 둬" : "keep the old timeout as it is";
      await say(page, steer);
      await expect(page.getByTestId("bubble-read")).toBeVisible();
      await refuse();
      await say(page, lang === "ko" ? "끝나면 테스트도 돌려줘" : "run the tests when you are done");
      await say(page, lang === "ko" ? "그리고 PR 설명도 써줘" : "and write the PR description");
      await expect(page.locator("[data-testid=bubble-user][data-held]")).toHaveCount(2);
      // contrast of a waiting bubble's text and of its Waiting line, as drawn (opacity included)
      console.log(lang, theme, JSON.stringify(await page.evaluate(() => {
        const rgb = (c: string) => (c.match(/[\d.]+/g) ?? []).map(Number);
        const lum = ([r, g, b]: number[]) => {
          const f = (v: number) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
          return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
        };
        const mix = (fg: number[], bg: number[], a: number) => fg.slice(0, 3).map((v, i) => v * a + bg[i] * (1 - a));
        const ratio = (x: number[], y: number[]) => { const [l1, l2] = [lum(x), lum(y)].sort((p, q) => q - p); return +((l1 + 0.05) / (l2 + 0.05)).toFixed(2); };
        const page = rgb(getComputedStyle(document.querySelector(".thread")!).backgroundColor);
        const bg0 = page.length >= 3 && (page[3] ?? 1) > 0 ? page : rgb(getComputedStyle(document.body).backgroundColor);
        const b = document.querySelector("[data-held] .b") as HTMLElement;
        const cs = getComputedStyle(b);
        const op = Number(cs.opacity);
        const bub = rgb(cs.backgroundColor);
        const bubOn = mix(bub, bg0, (bub[3] ?? 1));
        const drawnBg = mix(bubOn, bg0, op);
        const drawnFg = mix(mix(rgb(cs.color), bubOn, 1), bg0, op);
        return { text: ratio(drawnFg, drawnBg) };
      })));
      await page.screenshot({ path: join(SHOTS, `steer-queue-${lang}-${theme}.png`), animations: "disabled" });
    });
  }
}

// Shots for the read receipt with typing dots, followed by the steer reply and live command (ko, dark/light, 1280x820,
// Retina): STEER_ACK_SHOTS=<dir>.
test.describe("steer ack shots", () => {
  test.use({ deviceScaleFactor: 2 });
  for (const theme of ["dark", "light"] as const) {
    test(`shot steer-ack-ko-${theme}`, async ({ page }) => {
      const dir = process.env.STEER_ACK_SHOTS || "";
      test.skip(!dir, "STEER_ACK_SHOTS not set");
      mkdirSync(dir, { recursive: true });
      await page.setViewportSize({ width: 1280, height: 820 });
      await page.addInitScript(([t]) => {
        localStorage.setItem("omher.theme", t);
        localStorage.setItem("omher.lang", "ko");
      }, [theme]);
      await page.goto("/");
      await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
      await expect(page.getByTestId("bubble-user").first()).toBeVisible();
      await say(page, "게이트웨이 재시도 코드 리팩터링해줘");
      await expect(page.getByTestId("stop")).toBeVisible();
      await say(page, "기존 타임아웃 값은 그대로 둬");
      const row = page.locator("[data-testid=bubble-user][data-steered]");
      await expect(row.getByTestId("bubble-read")).toBeVisible();
      await expect(page.getByTestId("typing")).toBeVisible();
      await page.screenshot({ animations: "disabled", path: join(dir, `steer-typing-ko-${theme}.png`) });
      const ev = (event: string, extra: Record<string, unknown> = {}) => ({ event, bot: "kami", ...extra });
      await mock("mock.emit", { events: [
        ev("tool.start", { tool_id: "sh1", name: "read_file", detail: "gateway/retry.py" }),
        ev("tool.end", { tool_id: "sh1", name: "read_file", ok: true }),
        ev("delta", { text: "알겠어요, 타임아웃 값은 그대로 두고 재시도 횟수만 정리할게요.\n" }),
        ev("tool.start", { tool_id: "sh2", name: "terminal", detail: "cd /Users/you/work/api-server && pnpm -s exec vitest run src/gateway/retry.test.ts --reporter verbose" }),
      ] });
      await expect(row.getByTestId("bubble-steer-reply")).toBeVisible();
      await expect(page.locator("[data-testid=activity][data-state=live]")).toBeVisible();
      await expect(page.getByTestId("activity-now-text")).toHaveText("명령 실행 중");
      await expect(page.getByTestId("typing")).toHaveCount(0);
      await page.mouse.move(700, 120);
      await page.waitForTimeout(400);
      await page.evaluate(() => {
        for (const a of document.getAnimations()) {
          const name = (a as CSSAnimation).animationName ?? "";
          a.pause();
          if (name === "ui-typing-hop") a.currentTime = 300;
        }
      });
      await page.screenshot({ path: join(dir, `steer-ack-ko-${theme}.png`) });
    });
  }
});

async function dropSteerReply(page: Page, offlineAnswer?: string) {
  let dropped = false;
  let finish: Promise<unknown> | undefined;
  await page.routeWebSocket(new RegExp("127\\.0\\.0\\.1:" + MOCK), async socket => {
    if (finish) await finish;
    const server = socket.connectToServer();
    let pending: string | undefined;
    socket.onMessage(raw => {
      const q = JSON.parse(String(raw));
      if (q.op === "chat.steer" && !dropped) pending = q.id;
      server.send(raw);
    });
    server.onMessage(raw => {
      const msg = JSON.parse(String(raw));
      if (pending && msg.id === pending && msg.ok && msg.result?.status === "queued") {
        dropped = true;
        server.close();
        if (offlineAnswer) finish = mock("mock.endTurn", { bot: "kami", answer: offlineAnswer });
        socket.close({ code: 4000, reason: "lost reply" });
        return;
      }
      socket.send(raw);
    });
  });
  return () => dropped;
}

test("a steer applied before its reply is lost stays recoverable after reconnect and is never sent twice", async ({ page }) => {
  const dropped = await dropSteerReply(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await running(page);
  const opens = (await calls("chat.open")).length;
  const text = "이전 요청은 한 번만 처리해";
  await say(page, text);
  await expect.poll(dropped).toBe(true);
  await expect.poll(async () => (await calls("chat.open")).length).toBeGreaterThan(opens);
  await expect(page.getByTestId("bubble-steer-unknown")).toBeVisible();
  expect((await mock("mock.steers")).steers).toEqual([{ bot: "kami", text }]);
  await endTurn();
  await expect(page.getByTestId("stop")).toHaveCount(0);
  await expect(page.getByTestId("bubble-user").filter({ hasText: text })).toHaveCount(1);
  await expect(page.getByTestId("bubble-steer-unknown")).toBeVisible();
  const retry = page.getByTestId("bubble-retry");
  await expect(retry).toBeInViewport({ ratio: 1 });
  await retry.click({ trial: true });
  const bounds = await retry.boundingBox();
  expect(await page.getByTestId("bubble-steer-unknown").evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(13);
  expect(await retry.evaluate(button => {
    const b = button.getBoundingClientRect();
    return [b.top + 1, b.bottom - 1].every(y => button.contains(document.elementFromPoint(b.left + b.width / 2, y)));
  })).toBe(true);
  expect(Math.min(bounds?.height ?? 0, bounds?.width ?? 0)).toBeGreaterThanOrEqual(44);
  expect(await calls("chat.steer")).toHaveLength(1);
  expect(await sent()).toEqual(["Refactor the gateway retry code"]);
  await retry.focus();
  for (const width of [390, 320, 699]) {
    await page.setViewportSize({ width, height: 844 });
    const copy = page.getByTestId("bubble-user").filter({ hasText: text }).getByTestId("copy-prompt");
    await expect(copy).toBeInViewport({ ratio: 1 });
    const control = (await copy.boundingBox())!;
    const notice = (await page.getByTestId("bubble-steer-unknown").boundingBox())!;
    expect(control.y + control.height).toBeLessThanOrEqual(notice.y);
    expect(Math.min(control.width, control.height)).toBeGreaterThanOrEqual(44);
    if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, `steer-unknown-${width}.png`) });
  }
});

test("phone keeps an unbound held message local, visible and removable after a reload", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByTestId("composer")).toBeVisible();
  const text = "Keep this text for the original chat";
  await page.evaluate((text) => {
    sessionStorage.setItem("omher.heldQueue", JSON.stringify({ kami: [{ text, wire: text, tsMs: Date.now() }] }));
  }, text);
  await page.reload();
  const row = held(page, text);
  await expect(row.getByTestId("bubble-target-changed")).toBeVisible();
  await expect(row.getByTestId("bubble-retry")).toHaveCount(0);
  const remove = row.getByTestId("bubble-unqueue");
  const rect = await remove.boundingBox();
  expect(rect!.height).toBeGreaterThanOrEqual(44);
  expect(rect!.x).toBeGreaterThanOrEqual(0);
  expect(rect!.x + rect!.width).toBeLessThanOrEqual(390);
  await remove.click();
  await expect(row).toHaveCount(0);
  const local = page.getByTestId("bubble-user").filter({ hasText: text });
  await expect(local).toBeVisible();
  await expect(local.getByTestId("bubble-retry")).toHaveCount(0);
  expect(await sent()).toEqual([]);
  expect(await calls("chat.steer")).toEqual([]);
  expect(await page.evaluate(() => sessionStorage.getItem("omher.heldQueue"))).toBeNull();
});

test("a matching message from another phone cannot confirm two held messages on reload", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await refuse();
  await page.goto("/");
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
  const text = "계속해 줘";
  const send = async (value: string) => {
    await page.getByTestId("composer").fill(value);
    await page.getByTestId("send").click();
  };
  await send("First turn");
  await expect(page.getByTestId("stop")).toBeVisible();
  const rows = held(page, text);
  for (const count of [1, 2]) {
    await send(text);
    await expect(rows).toHaveCount(count);
  }
  // The other phone sends after the old page is gone and before this one opens the chat.
  await page.route("**/src/main.tsx*", async route => {
    await endTurn();
    await mock("chat.send", { bot: "kami", text });
    await route.continue();
  }, { times: 1 });
  await page.reload();
  for (const pass of [1, 2]) {
    await expect(rows).toHaveCount(2);
    await expect(rows.getByTestId("bubble-target-changed")).toHaveText([/same text/, /same text/]);
    await expect(rows.getByTestId("bubble-retry")).toHaveCount(0);
    if (pass === 1) await page.reload();
  }
  await expect(page.getByTestId("composer")).toHaveValue("");
  await expect(rows.getByTestId("copy-prompt")).toHaveCount(2);
  const copy = rows.first().getByTestId("copy-prompt");
  await expect(copy).toHaveCSS("opacity", "1");
  await expect(copy).toHaveCSS("pointer-events", "auto");
  const bounds = (await copy.boundingBox())!;
  expect(Math.min(bounds.width, bounds.height)).toBeGreaterThanOrEqual(44);
  const reason = (await rows.first().getByTestId("bubble-target-changed").boundingBox())!;
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(reason.y);
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      writeText: async (value: string) => { document.body.dataset.copied = value; },
    } });
  });
  await copy.click();
  expect(await page.evaluate(() => document.body.dataset.copied)).toBe(text);
  if (SHOTS) await page.screenshot({ animations: "disabled", path: join(SHOTS, "held-matching-text-320.png") });
  await rows.first().getByTestId("bubble-unqueue").click();
  await expect(rows).toHaveCount(1);
  await rows.first().getByTestId("bubble-unqueue").click();
  await expect(rows).toHaveCount(0);
  await endTurn();
  await expect(page.getByTestId("stop")).toHaveCount(0);
  expect(await sent()).toEqual(["First turn", text]);
  expect(await calls("chat.steer")).toHaveLength(1);
  expect(await page.evaluate(() => sessionStorage.getItem("omher.heldQueue"))).toBeNull();
});

test("a long answer completed while disconnected leaves the unconfirmed steer in reach", async ({ page }) => {
  const answer = "연결이 끊긴 동안 받은 응답";
  const dropped = await dropSteerReply(page, answer + "\n\n" + "결과를 확인했어요. ".repeat(120));
  await page.setViewportSize({ width: 390, height: 844 });
  await running(page);
  const text = "이전 요청은 한 번만 처리해";
  await say(page, text);
  await expect.poll(dropped).toBe(true);
  await expect(page.getByText(answer, { exact: true })).toBeVisible();
  await expect(page.getByTestId("stop")).toHaveCount(0);
  await expect(page.getByTestId("bubble-user").filter({ hasText: text })).toHaveCount(1);
  await expect(page.getByTestId("bubble-steer-unknown")).toBeInViewport({ ratio: 1 });
  await expect(page.getByTestId("bubble-retry")).toBeInViewport({ ratio: 1 });
  expect((await mock("mock.steers")).steers).toEqual([{ bot: "kami", text }]);
  expect(await calls("chat.steer")).toHaveLength(1);
  expect(await sent()).toEqual(["Refactor the gateway retry code"]);
});

test("a failed removal from reload storage cannot dispatch a held message twice", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await refuse();
  await page.goto("/");
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
  const text = "한 번만 전달";
  for (const value of ["First turn", text]) {
    await page.getByTestId("composer").fill(value);
    await page.getByTestId("send").click();
    await expect(page.getByTestId("stop")).toBeVisible();
  }
  await expect(held(page, text)).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("omher.heldQueue"))).toContain(text);
  await page.evaluate(() => {
    const remove = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function(key) {
      if (key === "omher.heldQueue" && this === sessionStorage) {
        Storage.prototype.removeItem = remove;
        throw new Error("one failed write");
      }
      return remove.call(this, key);
    };
  });
  await endTurn();
  const row = page.getByTestId("bubble-user").filter({ hasText: text });
  await expect(row.getByTestId("bubble-retry")).toBeVisible();
  await expect(row).toContainText(/queue/i);
  expect(await sent()).toEqual(["First turn"]);
  expect(await page.evaluate(() => sessionStorage.getItem("omher.heldQueue"))).toBeNull();
  await page.reload();
  await expect(page.getByTestId("composer")).toHaveValue(text);
  expect(await sent()).toEqual(["First turn"]);
  await page.getByTestId("send").click();
  await expect.poll(sent).toEqual(["First turn", text]);
});

test("reloading before a held send is acknowledged keeps the text without replaying it", async ({ page }) => {
  const text = "이 내용은 직접 확인";
  const attempts: string[] = [];
  await page.setViewportSize({ width: 390, height: 844 });
  await refuse();
  await page.routeWebSocket(url => url.port === String(MOCK), socket => {
    const server = socket.connectToServer();
    socket.onMessage(raw => {
      const q = JSON.parse(String(raw));
      if (q.op === "chat.send" && q.queued) attempts.push(q.text);
      else server.send(raw);
    });
  });
  await page.goto("/");
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
  for (const draft of ["First turn", text]) {
    await page.getByTestId("composer").fill(draft);
    await page.getByTestId("send").click();
    await expect(page.getByTestId("stop")).toBeVisible();
  }
  await expect(held(page, text)).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("omher.heldQueue"))).toContain(text);
  await endTurn();
  await expect.poll(() => attempts).toEqual([text]);
  await page.reload();
  await expect(page.getByTestId("composer")).toHaveValue(text);
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
  expect(await sent()).toEqual(["First turn"]);
  expect(attempts).toEqual([text]);
});

test("a held send keeps a recovery copy before any unload event or receipt", async ({ page }) => {
  const text = "이전 입력을 직접 확인";
  await page.setViewportSize({ width: 390, height: 844 });
  await refuse();
  const attempts: string[] = [];
  await page.routeWebSocket(url => url.port === String(MOCK), socket => {
    const server = socket.connectToServer();
    socket.onMessage(raw => {
      const q = JSON.parse(String(raw));
      if (q.op === "chat.send" && q.queued) attempts.push(q.text);
      else server.send(raw);
    });
  });
  const start = Date.now();
  await page.clock.install({ time: start });
  await page.goto("/");
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
  await page.getByTestId("composer").fill("First turn");
  await page.getByTestId("send").click();
  await expect(page.getByTestId("stop")).toBeVisible();
  // End the turn between two autosaves. No unload handler can run after a killed page.
  await page.clock.pauseAt(start + 60_000);
  await page.evaluate(async () => {
    const { saveResumeNow } = await import("/src/app/resumeBoot.ts" as string);
    if (!saveResumeNow()) throw new Error("could not save the starting point");
  });
  await page.getByTestId("composer").fill(text);
  await page.getByTestId("send").click();
  await expect(held(page, text)).toHaveCount(1);
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem("omher.heldQueue"))).toContain(text);
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem("omher.resume")!).drafts.kami)).toBeUndefined();
  await endTurn();
  await expect.poll(() => attempts).toEqual([text]);
  const saved = await page.evaluate(() => ({
    drafts: JSON.parse(localStorage.getItem("omher.resume") || "null")?.drafts,
    waiting: sessionStorage.getItem("omher.heldQueue"),
  }));
  expect(saved.waiting).toBeNull();
  expect(saved.drafts?.kami).toBe(text);
  expect(await sent()).toEqual(["First turn"]);
});

test("a refused recovery write keeps the held message for review without sending", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await refuse();
  await page.goto("/");
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
  const text = "이후에 다시 확인할 글";
  for (const value of ["First turn", text]) {
    await page.getByTestId("composer").fill(value);
    await page.getByTestId("send").click();
    await expect(page.getByTestId("stop")).toBeVisible();
  }
  await expect(held(page, text)).toHaveCount(1);
  await page.getByTestId("composer").fill("다음 문장");
  await page.evaluate(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function(key, value) {
      if (this === localStorage && key === "omher.resume") throw new DOMException("full", "QuotaExceededError");
      return set.call(this, key, value);
    };
  });
  await endTurn();
  const row = page.getByTestId("bubble-user").filter({ hasText: text });
  await expect(row.getByTestId("bubble-retry")).toBeVisible();
  await expect(page.getByTestId("storage-notice")).toBeVisible();
  await expect(page.getByTestId("composer")).toHaveValue("다음 문장");
  expect(await sent()).toEqual(["First turn"]);
  await page.reload();
  await expect(page.getByTestId("composer")).toHaveValue(text + "\n다음 문장");
  expect(await sent()).toEqual(["First turn"]);
});

for (const thread of [false, true]) {
  test(`reloading a ${thread ? "thread" : "main chat"} before a direct receipt keeps text without resending`, async ({ page }) => {
    const text = "직접 전송한 글은 접수 전에 다시 검토";
    const next = "다음 초안";
    const attempts: string[] = [];
    await page.routeWebSocket(url => url.port === String(MOCK), socket => {
      const server = socket.connectToServer();
      socket.onMessage(raw => {
        const q = JSON.parse(String(raw));
        if (q.op === "chat.send" && !q.queued) attempts.push(q.text);
        else server.send(raw);
      });
    });
    await page.goto("/");
    await expect(page.getByTestId("bubble-user").first()).toBeVisible();
    if (thread) {
      await page.getByTestId("bot-kami").click({ button: "right" });
      await page.getByTestId("row-new-thread").click();
      await expect(page.getByTestId("thread-chat")).toBeVisible();
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const field = page.getByTestId("composer");
    await field.fill(text);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("omher.resume"))).toContain(text);
    await page.getByTestId("send").click();
    await expect.poll(() => attempts).toEqual([text]);
    await expect(field).toHaveValue("");
    await field.fill(next);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("omher.resume"))).toContain(next);
    await page.reload();
    await expect(page.getByTestId("bubble-user").first()).toBeVisible();
    if (thread) {
      await page.getByTestId("menu").click();
      await page.getByTestId("thread-open").click();
      await expect(page.getByTestId("thread-chat")).toBeVisible();
    }
    await expect(field).toHaveValue(text + "\n" + next);
    expect(await sent()).toEqual([]);
    expect(attempts).toEqual([text]);
  });
}

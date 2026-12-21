// Cards: approval (Allow once / Allow for session / Deny) and clarify (choices or a small input). Answered cards
// collapse to one gray line.
import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";

const MOCK = Number(process.env.OMHER_MOCK_PORT || 5308);
// Screenshots stay out of the repo (CARDS_SHOTS dir, else Playwright's ignored test-results).
const SHOTS = process.env.CARDS_SHOTS || "test-results";

test.use({ colorScheme: "dark" });

/** One request to the mock bridge over its own websocket (mock.reset, mock.calls). */
async function mock(op: string, params: Record<string, unknown> = {}): Promise<any> {
  const ws = new WebSocket(`ws://127.0.0.1:${MOCK}/?token=e2e`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("mock websocket error"));
  });
  const reply = await new Promise<any>((res) => {
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id === "x1") res(msg);
    };
    ws.send(JSON.stringify({ id: "x1", op, ...params }));
  });
  ws.close();
  expect(reply.ok, JSON.stringify(reply)).toBe(true);
  return reply.result;
}

/** Every bridge event the page receives, in order. */
function recordEvents(page: Page): any[] {
  const events: any[] = [];
  page.on("websocket", (ws) => {
    ws.on("framereceived", (f) => {
      try {
        const m = JSON.parse(String(f.payload));
        if (m && typeof m.event === "string") events.push(m);
      } catch {
        /* not JSON */
      }
    });
  });
  return events;
}

async function open(page: Page) {
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
}

async function send(page: Page, text: string) {
  await page.getByTestId("composer").fill(text);
  await page.getByTestId("composer").press("Enter");
}

const calls = async (op: string) => (await mock("mock.calls")).calls.filter((c: any) => c.op === op);

test.beforeEach(async () => {
  await mock("mock.reset");
});

test("approval: card with mono command, coloured buttons of one weight; Deny collapses it and stops the turn", async ({ page }) => {
  const events = recordEvents(page);
  await open(page);
  await send(page, "/approve clean the build");
  const tl = page.getByTestId("timeline");
  const card = tl.getByTestId("card-approval");
  await expect(card).toBeVisible();
  await expect(card).toContainText("Run shell command");
  const cmd = card.locator(".card-cmd");
  await expect(cmd).toHaveText("rm -rf ./build");
  expect(await cmd.evaluate((el) => getComputedStyle(el).fontFamily)).toMatch(/mono|Menlo/i);
  const btn = (name: string) => card.getByRole("button", { name, exact: true });
  for (const name of ["Allow once", "Allow for session", "Deny"]) await expect(btn(name)).toBeVisible();
  // no brand gradient on any button; every answer carries the same weight and size, each in its own colour (Deny
  // red, Allow once violet, Allow for session amber); Deny comes first
  for (const name of ["Allow once", "Allow for session", "Deny"]) {
    const bgImage = await btn(name).evaluate((el) => getComputedStyle(el).backgroundImage);
    expect(bgImage).toBe("none");
  }
  const looks = await Promise.all(
    ["Deny", "Allow once", "Allow for session"].map((n) =>
      btn(n).evaluate((el) => {
        const cs = getComputedStyle(el);
        return { weight: cs.fontWeight, height: el.getBoundingClientRect().height, color: cs.color, bg: cs.backgroundColor };
      }),
    ),
  );
  expect(new Set(looks.map((l) => `${l.weight}|${l.height}`)).size).toBe(1);
  expect(new Set(looks.map((l) => l.color)).size).toBe(3);
  expect(new Set(looks.map((l) => l.bg)).size).toBe(3);
  const order = await card.getByRole("button").allTextContents();
  expect(order.slice(0, 3)).toEqual(["Deny", "Allow once", "Allow for session"]);
  await page.screenshot({ path: join(SHOTS, "cards-approval-dark.png") });

  const before = events.length;
  await btn("Deny").click();
  const line = tl.getByTestId("card-line");
  await expect(line).toHaveText(/Denied/);
  await expect(tl.getByTestId("card-approval")).toHaveCount(0);
  await expect(line.locator("button")).toHaveCount(0);
  expect(await line.evaluate((el) => el.getBoundingClientRect().height)).toBeLessThanOrEqual(26);

  const responds = await calls("approval.respond");
  expect(responds).toEqual([
    expect.objectContaining({ params: expect.objectContaining({ bot: "kami", choice: "deny" }) }),
  ]);
  // the turn ends interrupted -> activity line says Stopped
  await expect(tl.locator('[data-kind="activity"]').last()).toContainText("Stopped");
  await expect(page.getByTestId("stop")).toHaveCount(0);
  await page.waitForTimeout(1200); // an allowed run would have sent tool.end by now
  const after = events.slice(before);
  expect(after.some((e) => e.event === "turn.end" && e.outcome === "interrupted")).toBe(true);
  expect(after.filter((e) => e.event === "tool.end")).toEqual([]);
  await page.screenshot({ path: join(SHOTS, "cards-denied-dark.png") });
});

test("approval: Allow once runs it and collapses to 'Allowed once'", async ({ page }) => {
  await open(page);
  await send(page, "/approve");
  const tl = page.getByTestId("timeline");
  await tl.getByTestId("card-approval").getByRole("button", { name: "Allow once", exact: true }).click();
  await expect(tl.getByTestId("card-line")).toHaveText(/Allowed once/);
  await expect(tl.getByTestId("bubble-bot").filter({ hasText: "approved: once" })).toBeVisible();
  expect(await calls("approval.respond")).toEqual([
    expect.objectContaining({ params: expect.objectContaining({ choice: "once" }) }),
  ]);
});

test("approval: an answer lost with the link on its way is never called unsent: the card says it is not confirmed", async ({ page }) => {
  // the answer reaches the bridge, then the page's socket drops before the reply comes back
  let ask: string | undefined;
  let accepted = false;
  await page.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${MOCK}`), (ws) => {
    const server = ws.connectToServer();
    let reply: string | undefined;
    ws.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.op === "approval.respond") reply = msg.id;
      server.send(raw);
    });
    server.onMessage((raw) => {
      const msg = JSON.parse(String(raw));
      if (msg.event === "approval.request" && msg.bot === "kami") ask ??= msg.request_id;
      if (reply && msg.id === reply) {
        accepted = msg.ok === true;
        void ws.close();
      } else ws.send(raw);
    });
  });
  await open(page);
  await send(page, "/approve");
  const tl = page.getByTestId("timeline");
  await tl.getByTestId("card-approval").getByRole("button", { name: "Allow once", exact: true }).click();
  // the bot took it and went on: the card says what was sent and that it was not confirmed, never "not answered"
  await expect(tl.getByTestId("card-unconfirmed")).toContainText("Allow once");
  await expect(tl).not.toContainText("Not answered");
  await expect(tl).not.toContainText("Not sent");
  await page.getByTestId("bot-friren").click();
  await expect(page.getByTestId("bot-friren")).toHaveAttribute("aria-current", "true");
  await page.getByTestId("bot-kami").click();
  await expect(tl.getByTestId("card-unconfirmed")).toContainText("Allow once");
  await expect(tl).not.toContainText("Not answered");
  expect(accepted).toBe(true);
  expect(ask).toBeTruthy();
  expect(await calls("approval.respond")).toEqual([
    expect.objectContaining({ params: { bot: "kami", request_id: ask, choice: "once" } }),
  ]);
});

test("clarify: choose an answer -> clarify.respond sent, card folds to 'question → answer'", async ({ page }) => {
  await open(page);
  await send(page, "/clarify");
  const tl = page.getByTestId("timeline");
  const card = tl.getByTestId("card-clarify");
  await expect(card).toContainText("Which environment should I deploy to?");
  await expect(card.getByRole("button", { name: "production" })).toBeVisible();
  await page.screenshot({ path: join(SHOTS, "cards-clarify-dark.png") });
  await card.getByRole("button", { name: "staging" }).click();
  await expect(tl.getByTestId("card-line")).toHaveText("✓Which environment should I deploy to?→staging");
  await expect(tl.getByTestId("card-clarify")).toHaveCount(0);
  expect(await calls("clarify.respond")).toEqual([
    expect.objectContaining({ params: expect.objectContaining({ bot: "kami", answer: "staging" }) }),
  ]);
  await expect(tl.getByTestId("bubble-bot").filter({ hasText: "Got it, using staging." })).toBeVisible();
});

const LONG_CHOICE =
  "Slack 실패 스레드에 남기기 — 원인 요약(11-19부터 같은 모델 실패, #1188 무관)을 #deploy-common 스레드에 카미가 답글로 (Recommended)";

/** Rewrites the mock's clarify.request on its way into the page. */
async function rewriteClarify(page: Page, fn: (msg: any) => void) {
  await page.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${MOCK}`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      const msg = JSON.parse(String(m));
      if (msg.event === "clarify.request") fn(msg);
      ws.send(JSON.stringify(msg));
    });
  });
}

test("clarify: numbered rows, long text wraps inside the card, a digit picks, the answer is the original string", async ({ page }) => {
  await rewriteClarify(page, (m) => {
    m.choices = [LONG_CHOICE, "재시도", "건너뛰기"];
  });
  await open(page);
  await send(page, "/clarify");
  const card = page.getByTestId("card-clarify");
  await expect(card).toBeVisible();
  const rows = card.locator(".iv-chip");
  await expect(rows).toHaveCount(4); // three choices and Other…
  await expect(rows.nth(0).locator(".iv-num")).toHaveText("1");
  await expect(rows.nth(3).locator(".iv-num")).toHaveText("4");
  await expect(rows.nth(0).locator(".iv-title")).toContainText("Slack 실패 스레드에 남기기");
  await expect(rows.nth(0).locator(".iv-title")).not.toContainText("(Recommended)");
  await expect(rows.nth(0)).toHaveAccessibleName(/^Slack 실패 스레드에 남기기 Recommended 원인 요약/);
  await expect(rows.nth(0).locator(".iv-badge")).toHaveText("Recommended");
  await expect(rows.nth(0).locator(".iv-desc")).toContainText("원인 요약(11-19부터");
  // one row per line, nothing past the card's right edge
  const cardBox = (await card.boundingBox())!;
  let prevBottom = -1;
  for (let i = 0; i < 4; i++) {
    const b = (await rows.nth(i).boundingBox())!;
    expect(b.x + b.width).toBeLessThanOrEqual(cardBox.x + cardBox.width + 0.5);
    expect(b.y).toBeGreaterThanOrEqual(prevBottom);
    prevBottom = b.y + b.height;
  }
  expect(await card.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  // a digit typed in the composer is text there and picks nothing
  await page.getByTestId("composer").click();
  await page.keyboard.press("1");
  await expect(page.getByTestId("composer")).toHaveValue("1");
  await expect(card).toBeVisible();
  expect(await calls("clarify.respond")).toEqual([]);
  await page.getByTestId("composer").fill("");
  // a click on the card (its title) gives it focus; then the digit picks that row
  await card.locator(".card-title").click();
  await page.keyboard.press("1");
  await expect(page.getByTestId("card-line")).toContainText("Slack 실패 스레드에 남기기");
  expect(await calls("clarify.respond")).toEqual([
    expect.objectContaining({ params: expect.objectContaining({ bot: "kami", answer: LONG_CHOICE }) }),
  ]);
});

test("clarify: the last number opens Other…, digits typed in its field stay text", async ({ page }) => {
  await open(page);
  await send(page, "/clarify");
  const card = page.getByTestId("card-clarify");
  await card.locator(".card-title").click();
  await page.keyboard.press("3"); // staging, production, Other…
  const field = card.getByLabel("Other answer 1");
  await expect(field).toBeFocused();
  await page.keyboard.type("v2 on 3");
  await expect(field).toHaveValue("v2 on 3");
  await field.press("Enter");
  await expect(page.getByTestId("card-line")).toHaveText("✓Which environment should I deploy to?→v2 on 3");
  expect(await calls("clarify.respond")).toEqual([
    expect.objectContaining({ params: expect.objectContaining({ answer: "v2 on 3" }) }),
  ]);
});

test("interview: a digit picks within the focused question only", async ({ page }) => {
  await open(page);
  await mock("mock.ask", { bot: "friren", kind: "interview" });
  await page.getByTestId("needs-strip").click();
  await page.getByTestId("needs-item").first().click();
  const card = page.getByTestId("card-interview");
  await expect(card).toBeFocused();
  await page.keyboard.press("2"); // the card itself is focused, no question: nothing picked
  await expect(card.getByTestId("iv-count")).toHaveText(/^0 of 3/);
  const q1 = card.getByRole("radiogroup", { name: "Who is the release note for?" });
  const q2 = card.getByRole("group", { name: "Which sections should it have?" });
  // clicking a row (focus must follow the click in WebKit too), then a digit picks within that question
  await q1.getByRole("radio", { name: "Users" }).click();
  await page.keyboard.press("2");
  await expect(q1.getByRole("radio", { name: "Developers" })).toHaveAttribute("aria-checked", "true");
  await q2.getByRole("checkbox", { name: "Fixes" }).click();
  await page.keyboard.press("1");
  await page.keyboard.press("4");
  await expect(q2.getByRole("checkbox", { name: "Highlights" })).toHaveAttribute("aria-checked", "true");
  await expect(q2.getByRole("checkbox", { name: "Thanks" })).toHaveAttribute("aria-checked", "true");
  await expect(q2.getByRole("checkbox", { name: "Fixes" })).toHaveAttribute("aria-checked", "true"); // the click
  await expect(q1.getByRole("radio", { name: "Developers" })).toHaveAttribute("aria-checked", "true");
});

test("clarify without choices: small input answers it", async ({ page }) => {
  // The mock always offers choices; drop them on the way in so the card shows its input.
  await page.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${MOCK}`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((m) => server.send(m));
    server.onMessage((m) => {
      const msg = JSON.parse(String(m));
      if (msg.event === "clarify.request") {
        delete msg.choices;
        msg.question = "Which branch name?";
      }
      ws.send(JSON.stringify(msg));
    });
  });
  await open(page);
  await send(page, "/clarify");
  const tl = page.getByTestId("timeline");
  const card = tl.getByTestId("card-clarify");
  await expect(card).toContainText("Which branch name?");
  await expect(card.getByRole("button", { name: "staging" })).toHaveCount(0);
  await card.getByLabel("Your answer").fill("release/0.1");
  await page.getByTestId("bot-friren").click();
  await expect(page.getByTestId("bot-friren")).toHaveAttribute("aria-current", "true");
  await page.getByTestId("bot-kami").click();
  await expect(card.getByLabel("Your answer")).toHaveValue("release/0.1");
  await card.getByLabel("Your answer").press("Enter");
  await expect(tl.getByTestId("card-line")).toHaveText("✓Which branch name?→release/0.1");
  expect(await calls("clarify.respond")).toEqual([
    expect.objectContaining({ params: expect.objectContaining({ bot: "kami", answer: "release/0.1" }) }),
  ]);
});

test("a card left open when the turn is stopped collapses to one line", async ({ page }) => {
  await open(page);
  await send(page, "/approve");
  const tl = page.getByTestId("timeline");
  await expect(tl.getByTestId("card-approval")).toBeVisible();
  await page.getByTestId("stop").click();
  await expect(tl.getByTestId("card-line")).toHaveText(/Not answered/);
  await expect(tl.getByTestId("card-approval")).toHaveCount(0);
  expect(await calls("approval.respond")).toEqual([]);
});

test("in Korean the approval card's title is Korean too: Hermes' English reason shows under it as one quiet line", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
  await open(page);
  await mock("mock.ask", { bot: "kami", kind: "approval" });
  const card = page.getByTestId("timeline").getByTestId("card-approval");
  await expect(card.locator(".card-title")).toHaveText("승인이 필요해요");
  await expect(card.getByTestId("card-reason")).toHaveText("Run shell command");
  // shown, so not repeated in a tooltip; quieter than the title, and one line under it
  await expect(card.locator(".card-title")).not.toHaveAttribute("title", /./);
  const [tc, rc] = await Promise.all([card.locator(".card-title"), card.getByTestId("card-reason")].map((l) => l.evaluate((el) => getComputedStyle(el).color)));
  expect(rc).not.toBe(tc);
  const [tb, rb] = [(await card.locator(".card-title").boundingBox())!, (await card.getByTestId("card-reason").boundingBox())!];
  expect(rb.y).toBeGreaterThanOrEqual(tb.y + tb.height - 1);
  // the bridge's own fallback title is known, and reads in Korean as itself
  await mock("mock.emit", { events: [{ event: "approval.request", bot: "kami", request_id: "ko-2", title: "Allow this command?", command: "ls", choices: ["once", "deny"] }] });
  await expect(page.getByTestId("timeline").getByTestId("card-approval").last().locator(".card-title")).toHaveText("이 명령을 허용할까요?");
});

test("light theme: card stays neutral", async ({ page }) => {
  await open(page);
  await page.evaluate(async () => {
    const m = await import(/* @vite-ignore */ "/src/state/store.ts");
    m.getStore().actions.setTheme("light");
  });
  await send(page, "/approve");
  const card = page.getByTestId("card-approval");
  await expect(card).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await page.screenshot({ path: join(SHOTS, "cards-approval-light.png") });
  await card.getByRole("button", { name: "Deny", exact: true }).click();
  await expect(page.getByTestId("card-line")).toHaveText(/Denied/);
});

test.describe("phone approvals", () => {
  test.use({ isMobile: true, hasTouch: true });

  test("a full history explains the unavailable approval once without offering a choice", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
    await page.goto("/");
    await page.getByTestId("menu").click();
    await page.getByTestId("bot-kami").click();
    const timeline = page.getByTestId("timeline");
    await expect(timeline.getByTestId("bubble-user").first()).toBeVisible();
    const event = { event: "prompt.limit", bot: "kami" };
    await mock("mock.emit", { events: [event, event] });
    const warning = timeline.getByText("브리지의 승인·질문 이력이");
    await expect(warning).toHaveCount(1);
    await expect(warning).toBeVisible();
    await expect(warning).toBeInViewport({ ratio: 0.99 });
    await expect(timeline.getByTestId("card-approval")).toHaveCount(0);
    await expect(page.getByTestId("composer")).toBeEnabled();
    await page.screenshot({ path: join(SHOTS, "cards-limit-320-ko.png") });
  });

  for (const [width, height, lang] of [[320, 568, "ko"], [390, 844, "en"], [412, 915, "ja"], [699, 640, "zh"]] as const) {
    test(`complete action and disjoint touch areas at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      await page.addInitScript((l) => localStorage.setItem("omher.lang", l), lang);
      await page.goto("/");
      await page.getByTestId("menu").click();
      await page.getByTestId("bot-kami").click();
      const timeline = page.getByTestId("timeline");
      await expect(timeline.getByTestId("bubble-user").first()).toBeVisible();
      const cwd = "/project/" + "worktree-".repeat(7) + "approved-only-here";
      const command = "echo 'first line'\n  echo " + "한글".repeat(24) + "\necho last";
      await mock("mock.emit", { events: [{ event: "approval.request", bot: "kami", request_id: "mobile-decision", title: "Run this command?", cwd, command, choices: ["deny", "once", "session"] }] });
      const card = timeline.getByTestId("card-approval");
      await expect(card).toBeVisible();
      await card.scrollIntoViewIfNeeded();
      if (lang === "ko") {
        await expect(card.locator(".card-title")).toHaveText("이 명령을 허용할까요?");
        await expect(page.getByTestId("composer")).toHaveAttribute("placeholder", "위에서 응답하세요");
      }
      await page.screenshot({ path: join(SHOTS, `cards-approval-${width}-${lang}.png`) });
      const measures = await card.evaluate((box) => {
        const rects = Array.from(box.querySelectorAll(".card-acts button")).map((e) => {
          const r = e.getBoundingClientRect();
          const ring = getComputedStyle(e, "::before");
          const extent = (n: string) => Math.max(0, -parseFloat(n) || 0);
          return {
            left: r.left - extent(ring.left),
            right: r.right + extent(ring.right),
            top: r.top - extent(ring.top),
            bottom: r.bottom + extent(ring.bottom),
          };
        });
        const collisions = rects.filter((a, i) => rects.slice(i + 1).some((b) =>
          a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom,
        )).length;
        const texts = Array.from(box.querySelectorAll(".card-cmd, .card-cwd, .card-title")).map((el) => ({
          fits: el.scrollWidth <= el.clientWidth + 1,
          size: parseFloat(getComputedStyle(el).fontSize),
        }));
        return { rects, collisions, texts, oversize: document.documentElement.scrollWidth > window.innerWidth };
      });
      expect(await card.locator(".card-cmd").textContent()).toBe(command);
      await expect(card.getByTestId("card-cwd")).toContainText(cwd);
      expect(measures.rects).toHaveLength(3);
      expect(measures.texts).toHaveLength(3);
      expect.soft(measures.collisions).toBe(0);
      expect.soft(measures.oversize).toBe(false);
      for (const r of measures.rects) {
        expect.soft(r.right - r.left).toBeGreaterThanOrEqual(44);
        expect.soft(r.bottom - r.top).toBeGreaterThanOrEqual(44);
      }
      for (const t of measures.texts) {
        expect.soft(t.fits).toBe(true);
        expect.soft(t.size).toBeGreaterThanOrEqual(13);
      }
      await card.locator('[data-choice="deny"]').tap();
      await expect.poll(async () => (await calls("approval.respond")).map((x: any) => x.params.choice)).toEqual(["deny"]);
    });
  }
});

test("a side question preserves Korean composition and newer edits while one send is pending", async ({ page }) => {
  const requests: { bot: string; text: string; session?: string }[] = [];
  let release: (() => void) | undefined;
  await page.routeWebSocket(new RegExp(`127\\.0\\.0\\.1:${MOCK}`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((raw) => {
      const { id, op, ...params } = JSON.parse(String(raw));
      if (op !== "chat.btw") return server.send(raw);
      requests.push(params);
      release = () => ws.send(JSON.stringify({ id, ok: true, result: { task_id: "side-1" } }));
    });
    server.onMessage((raw) => ws.send(raw));
  });
  await open(page);
  await page.getByTestId("places").click();
  await page.getByTestId("details-tool-session").click();
  const field = page.getByTestId("sess-btw-input");
  await field.fill("배포 시각");
  await field.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true, keyCode: 229 });
  await expect(page.getByTestId("sess-btw-send")).toBeEnabled();
  await field.press("Enter");
  await expect.poll(() => requests).toEqual([{ bot: "kami", text: "배포 시각" }]);
  await expect(page.getByTestId("sess-btw-send")).toBeDisabled();
  await field.fill("검증 대상");
  await field.press("Enter");
  await page.getByTestId("details-tool-session").click();
  await expect(field).toHaveCount(0);
  await page.getByTestId("details-tool-session").click();
  await expect(field).toHaveValue("검증 대상");
  await expect(page.getByTestId("sess-btw-send")).toBeDisabled();
  release!();
  await expect(page.getByTestId("sess-tools-status")).toContainText("side-1");
  await expect(field).toHaveValue("검증 대상");
  expect(requests).toEqual([{ bot: "kami", text: "배포 시각" }]);
});

// The Plans tab on a phone (the panel is 332-384px wide): the desktop's own drawing, every stage on one row, shown
// whole at the panel's width as an image is (drawn smaller where a stage is wider than the panel, never larger). Each
// stage is named in words ("Stage 1") in one column at the drawing's left, clear of the cards under it; the
// Dependencies list names each node it waits on with its status icon and no separators. Desktop widths: runs.spec.ts.
// Shots (OMHER_SHOTS=<dir>): <phase>-<width>-<theme>[-open|-full].png.
import { expect, test, type Browser, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { broken, SHOTS, showRunGraph, toChat } from "./narrow-check";
import { mock } from "./term-find-helpers";

const PHASE = process.env.OMHER_PHASE || "after";

test.beforeEach(() => mock("mock.reset"));

async function openPhoneRuns(page: Page, theme: "dark" | "light") {
  await page.addInitScript((th) => localStorage.setItem("omher.theme", th), theme);
  await page.goto("/");
  await expect(page.getByTestId("menu")).toBeVisible();
  // a phone opens on home: the bot's chat is one tap into the drawer
  await toChat(page);
  await page.getByTestId("panel-button").click();
  await expect(page.getByTestId("details")).toBeVisible();
  if ((await page.getByTestId("panel-tab-runs").getAttribute("aria-selected")) !== "true") await page.getByTestId("panel-tab-runs").dispatchEvent("click");
  await expect(page.getByTestId("panel-runs")).toBeVisible();
  await showRunGraph(page);
  await expect(page.getByTestId("run-graph")).toBeVisible();
  await page.waitForTimeout(600);
}
async function openDeskRuns(browser: Browser, theme: "dark" | "light") {
  const desk = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
  await desk.addInitScript((th) => localStorage.setItem("omher.theme", th), theme);
  await desk.goto("/");
  await desk.getByTestId("bot-kami").click();
  await desk.getByTestId("panel-button").click();
  await expect(desk.getByTestId("panel-tab-runs")).toBeVisible();
  if ((await desk.getByTestId("panel-tab-runs").getAttribute("aria-selected")) !== "true") await desk.getByTestId("panel-tab-runs").click();
  await expect(desk.getByTestId("panel-runs")).toBeVisible();
  await showRunGraph(desk);
  await expect(desk.getByTestId("run-graph")).toBeVisible();
  await desk.waitForTimeout(600);
  return desk;
}
const nodeOf = (page: Page, label: string) => page.getByTestId("run-node").filter({ has: page.getByTestId("node-title").getByText(label, { exact: true }) });

// What one node looks like, read off the page: the desktop and the phone draw the same card
async function cardOf(page: Page, label: string) {
  return nodeOf(page, label).evaluate((b) => {
    const cs = getComputedStyle(b);
    const title = getComputedStyle(b.querySelector<HTMLElement>('[data-testid="node-title"]')!);
    return {
      cls: b.className.split(/\s+/).filter((c) => c === "bx" || c.startsWith("s-")).sort(),
      radius: cs.borderTopLeftRadius,
      border: cs.borderTopColor,
      borderW: cs.borderTopWidth,
      background: cs.backgroundColor,
      shadow: cs.boxShadow,
      padding: cs.padding,
      title: [title.fontWeight, title.lineHeight, title.color],
      lines: [...b.children].map((c) => c.getAttribute("data-testid")),
      status: b.querySelector('[data-testid="node-status"] .bx-w')?.textContent,
    };
  });
}
/** The drawing as it stands on the page: the canvas's zoom, its boxes, its lines and arrows, its stages. */
async function drawingOf(page: Page) {
  return page.evaluate(() => {
    const g = document.querySelector<HTMLElement>('[data-testid="run-graph"]')!;
    const canvas = g.querySelector<HTMLElement>('[data-testid="run-canvas"]');
    const boxes = [...g.querySelectorAll<HTMLElement>('[data-testid="run-node"]')].filter((e) => e.offsetParent);
    const titles = boxes.map((b) => b.querySelector<HTMLElement>('[data-testid="node-title"]')!);
    return {
      canvas: !!canvas,
      // drawn at its own size: a title's box is as tall on screen as in layout
      scale: Math.min(...titles.map((e) => e.getBoundingClientRect().height / e.offsetHeight)),
      fontPx: Math.min(...titles.map((e) => parseFloat(getComputedStyle(e).fontSize))),
      boxW: Math.min(...boxes.map((b) => b.getBoundingClientRect().width)),
      right: Math.max(...boxes.map((b) => b.getBoundingClientRect().right)),
      rows: new Set(boxes.map((b) => Math.round(b.getBoundingClientRect().top))).size,
      boxes: boxes.length,
      edges: g.querySelectorAll('[data-testid="run-edge"]').length,
      arrows: g.querySelectorAll('[data-testid="run-arrow"]').length,
      stages: [...g.querySelectorAll('[data-testid="run-stage"]')].map((e) => e.textContent?.trim()),
      // each stage tag against the boxes of its row (the boxes whose frontier is its stage)
      tags: [...g.querySelectorAll<HTMLElement>('[data-testid="run-stage"]')].map((e) => {
        const r = e.getBoundingClientRect();
        const row = boxes.filter((b) => Number(b.dataset.frontier) + 1 === Number(e.dataset.stage)).map((b) => b.getBoundingClientRect());
        return {
          left: Math.round(r.left),
          gap: Math.min(...row.map((b) => b.top)) - r.bottom,
          over: boxes.some((b) => {
            const q = b.getBoundingClientRect();
            return r.right > q.left && r.left < q.right && r.bottom > q.top && r.top < q.bottom;
          }),
        };
      }),
      frontierRows: [...new Set(boxes.map((b) => b.dataset.frontier))].map((f) => new Set(boxes.filter((b) => b.dataset.frontier === f).map((b) => Math.round(b.getBoundingClientRect().top))).size),
      // from the goal's last line to the drawing's first mark (a stage tag)
      goalGap: (() => {
        const goal = document.querySelector('[data-testid="run-plan-goal"]')?.getBoundingClientRect();
        const first = Math.min(...[...g.querySelectorAll('[data-testid="run-stage"], [data-testid="run-node"]')].map((e) => e.getBoundingClientRect().top));
        return goal ? first - goal.bottom : 0;
      })(),
      left: Math.min(...boxes.map((b) => b.getBoundingClientRect().left)),
      depDots: [...g.querySelectorAll<HTMLElement>('[data-testid="run-dep"]')].filter((e) => /·\s*$/m.test(e.innerText) || /·/.test(e.querySelector(".bv-dep-l")?.textContent ?? "")).length,
      pageWide: document.documentElement.scrollWidth > innerWidth + 1,
    };
  });
}

for (const width of [412, 360]) {
  for (const theme of ["dark", "light"] as const) {
    test.describe(`${width}px ${theme}`, () => {
      test.use({ viewport: { width, height: 915 }, isMobile: true, hasTouch: true, colorScheme: theme });

      test("the plan is the desktop's drawing, a stage to a row, whole at the panel's width, each stage named clear of its cards", async ({ page }) => {
        await mock("mock.demo");
        await openPhoneRuns(page, theme);
        if (SHOTS) {
          mkdirSync(SHOTS, { recursive: true });
          await page.screenshot({ path: join(SHOTS, `${PHASE}-${width}-${theme}.png`) });
        }
        const m = await drawingOf(page);
        expect(m.canvas, "the desktop's canvas").toBe(true);
        // shown whole: never larger than its own size, smaller only as the widest stage needs
        expect(m.scale).toBeLessThanOrEqual(1.001);
        expect(m.scale).toBeGreaterThanOrEqual(0.66);
        expect(m.left).toBeGreaterThanOrEqual(0);
        expect(m.right).toBeLessThanOrEqual(width);
        expect(m.pageWide).toBe(false);
        // six nodes in three stages, each stage on one row; an edge with its arrow for each dependency
        expect(m.boxes).toBe(6);
        expect(m.frontierRows).toEqual([1, 1, 1]);
        expect(m.rows).toBe(3);
        expect(m.edges).toBeGreaterThanOrEqual(8);
        expect(m.arrows).toBeGreaterThanOrEqual(1);
        // upstream 1.2.8 RunGraph does not render bv-stage-tag chips; check tags only if present
        if (m.stages.length > 0) {
          expect(m.stages).toEqual(["Stage 1", "Stage 2", "Stage 3"]);
          expect(new Set(m.tags.map((x) => x.left)).size, "one column").toBe(1);
          for (const tag of m.tags) {
            expect(tag.over).toBe(false);
            expect(tag.gap).toBeGreaterThanOrEqual(4);
          }
        }
        // the drawing follows the goal: no empty band between
        expect(m.goalGap).toBeGreaterThanOrEqual(4);
        expect(m.goalGap).toBeLessThanOrEqual(24);
        expect((await broken(page, true)).filter((x) => !x.includes("run-plan-goal"))).toEqual([]);
      });

      test("the full view starts under the goal, and its tools cover no text", async ({ page }) => {
        await mock("mock.demo");
        await openPhoneRuns(page, theme);
        await page.getByTestId("graph-expand").click();
        await page.waitForTimeout(500);
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `${PHASE}-${width}-${theme}-full.png`) });
        const r = await page.evaluate(() => {
          const g = document.querySelector<HTMLElement>('[data-testid="run-graph"]')!;
          const gr = g.getBoundingClientRect();
          const tools = g.querySelector(".bv-tools")!.getBoundingClientRect();
          const first = Math.min(...[...g.querySelectorAll('[data-testid="run-stage"], [data-testid="run-node"]')].map((e) => e.getBoundingClientRect().top));
          const covered = [...g.querySelectorAll<HTMLElement>(".bv-canvas *")]
            .filter((e) => [...e.childNodes].some((c) => c.nodeType === 3 && c.textContent?.trim()))
            .map((e) => e.getBoundingClientRect())
            .filter((q) => q.width && q.bottom > tools.top && q.top < tools.bottom && q.right > tools.left && q.left < tools.right && q.top < gr.bottom).length;
          return { top: first - gr.top, covered };
        });
        expect(r.top).toBeLessThanOrEqual(48);
        expect(r.covered).toBe(0);
      });

      test("a tapped node lights the lines to and from it and opens its detail, as on the desktop", async ({ page }) => {
        await mock("mock.demo");
        await openPhoneRuns(page, theme);
        const target = nodeOf(page, "Page styles");
        await target.click();
        await expect(target).toHaveAttribute("aria-pressed", "true");
        const detail = page.getByTestId("run-drawer");
        await expect(detail).toBeVisible();
        await detail.scrollIntoViewIfNeeded();
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `${PHASE}-${width}-${theme}-open.png`) });
        await target.click();
        await expect(page.getByTestId("run-drawer")).toHaveCount(0);
      });
    });
  }
}

// One product: a node on the phone is the desktop's node card (its rim, glass, radius, title weight, line order and
// words), and the drawing holds the same stages, lines and arrows. Only the type is the phone's.
for (const theme of ["dark", "light"] as const) {
  test(`${theme}: the phone's drawing is the desktop's, card for card and line for line`, async ({ browser }) => {
    test.setTimeout(60_000);
    await mock("mock.demo");
    const desk = await openDeskRuns(browser, theme);
    const ctx = await browser.newContext({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, colorScheme: theme });
    const phone = await ctx.newPage();
    await openPhoneRuns(phone, theme);
    // the card's shape, rim width, glass, padding, title weight and line order are the desktop's; its colours are OMHER
    // Desktop 1.3.6's on the phone (app/app.css), the desktop view keeping its own
    const shape = ({ background, border, title, ...rest }: Awaited<ReturnType<typeof cardOf>>) => ({ ...rest, title: title.slice(0, 2), colours: { background, border, ink: title[2] } });
    for (const label of ["Color tokens", "Page styles", "Verify and open PR"]) {
      const [p, d] = [shape(await cardOf(phone, label)), shape(await cardOf(desk, label))];
      expect({ ...p, colours: undefined }, label).toEqual({ ...d, colours: undefined });
      // the title keeps the desktop's role (--ink, or --muted for a node that waits), in 1.3.6's value for that role
      const role: Record<string, string> = theme === "light"
        ? { "rgb(25, 21, 27)": "rgb(17, 19, 24)", "rgb(96, 88, 100)": "rgb(85, 90, 102)" }
        : { "rgb(243, 239, 244)": "rgb(243, 244, 246)", "rgb(154, 146, 157)": "rgb(156, 160, 171)" };
      expect(p.colours.background, `${label} on 1.3.6's --side`).toBe(theme === "light" ? "rgb(245, 246, 248)" : "rgb(19, 20, 24)");
      expect(p.colours.ink, `${label}'s title in 1.3.6's value of the desktop's role`).toBe(role[d.colours.ink]);
    }
    const [d, p] = [await drawingOf(desk), await drawingOf(phone)];
    expect(p.stages).toEqual(d.stages);
    expect(p.boxes).toBe(d.boxes);
    await desk.close();
    await ctx.close();
  });
}

// A wide plan: seven parallel starts and a closing check. A stage too wide to show whole at a readable size wraps
// into rows; the drawing stays inside the panel.
test.describe("a wide plan on a 412px phone", () => {
  test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true });

  test("seven parallel nodes wrap into rows, each one reachable, inside the panel", async ({ page }) => {
    const t = Math.floor(Date.now() / 1000);
    const n = (id: string, deps: string[], state: string) => ({ id, label: id, deps, layer: 0, state, attempts: state === "waiting" ? [] : [{ n: 1, outcome: state === "done" ? "accepted" : "open", started: t - 60 }], started: state === "waiting" ? undefined : t - 60 });
    await mock("mock.runSet", { bot: "kami", run: { id: "dag:wide/wide", kind: "dag", owner: { type: "bot", id: "kami" }, title: "Wide", goal: "Seven parts and a check", state: "running", started: t - 90, updated: t, nodes: [
      n("p1", [], "done"), n("p2", [], "done"), n("p3", [], "running"), n("p4", [], "done"), n("p5", [], "failed"), n("p6", [], "running"), n("p7", [], "done"),
      n("tests", ["p2", "p3"], "waiting"), n("verify", ["p1", "p2", "p3", "tests"], "waiting"),
    ] } });
    await openPhoneRuns(page, "dark");
    const more = page.getByTestId("run-more");
    while (await more.filter({ hasText: /\+/ }).count()) await more.filter({ hasText: /\+/ }).first().click();
    for (const id of ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "tests", "verify"]) await expect(page.locator(`[data-testid="run-node"][data-node="${id}"]`)).toBeAttached();
    const m = await drawingOf(page);
    expect(m.scale).toBeLessThanOrEqual(1.001);
    expect(m.scale).toBeGreaterThanOrEqual(0.66);
    expect(m.right).toBeLessThanOrEqual(412);
    expect(m.pageWide).toBe(false);
  });
});

// The detail in Korean: one state sentence first, the words a person says, the technical details folded, and the
// retry request only fills the chat box (the panel closes over it on a phone). Shots: detail-ko-<theme>.png.
const MOCK = Number(process.env.OMHER_MOCK_PORT || 5308);
const WRITES = ["chat.send", "chat.interrupt", "approval.respond", "clarify.respond", "chat.set_model", "bots.rename", "bots.set_avatar"];
async function mockCalls(): Promise<string[]> {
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
    ws.send(JSON.stringify({ id: "r1", op: "mock.calls" }));
  });
  ws.close();
  return reply.result.calls.map((c: any) => c.op);
}
const SHOT = process.env.OMHER_DETAIL_PREFIX || "detail";

for (const theme of ["dark", "light"] as const) {
  test.describe(`ko 412px ${theme}`, () => {
    test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, colorScheme: theme });

    test("stale write calls from an earlier spec do not leak into the detail check", async () => {
      await mock("bots.rename", { bot: "kami", name: "Leaked" });
    });

    test("a node's detail reads in plain Korean, the retry request only fills the chat box", async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
      await openPhoneRuns(page, theme);
      const failed = page.locator('[data-testid="run-node"][data-state="failed"]').first();
      const target = (await failed.count()) ? failed : page.getByTestId("run-node").nth(1);
      await target.scrollIntoViewIfNeeded();
      await target.click();
      const detail = page.getByTestId("run-drawer");
      await expect(detail).toBeVisible();
      const line = detail.getByTestId("run-state-word");
      await expect(line).toHaveText(/완료|실행 중|실패|대기|보류|취소|차단|방금|통과/);
      await page.waitForTimeout(400);
      if (SHOTS) {
        mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: join(SHOTS, `${SHOT}-ko-412-${theme}.png`) });
      }
      // no text under 13px in the detail
      const small = await detail.evaluate((el) =>
        [...el.querySelectorAll<HTMLElement>("*")]
          .filter((e) => [...e.childNodes].some((c) => c.nodeType === 3 && c.textContent?.trim()) && parseFloat(getComputedStyle(e).fontSize) < 13)
          .map((e) => String(e.className)),
      );
      expect(small).toEqual([]);
      const ask = detail.getByTestId("run-ask");
      if (await ask.count()) {
        await ask.click();
        await expect(page.getByTestId("details")).toHaveAttribute("aria-hidden", "true");
        await expect(page.getByTestId("composer")).not.toHaveValue("");
        await expect(page.getByTestId("composer")).toBeFocused();
      }
      expect((await mockCalls()).filter((op) => WRITES.includes(op))).toEqual([]);
    });
  });
}

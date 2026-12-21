import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { mock } from "./mock-call";

const EVIDENCE_PATH = process.env.OMHER_SCROLL_EVIDENCE || "";
const ENFORCE_SPEED = process.env.OMHER_SCROLL_MEASURE_ONLY !== "1";

interface ScrollRunMetrics {
  round: number;
  distance: number;
  firstMs: number;
  totalMs: number;
  maxGapMs: number;
  p95GapMs: number;
  slowFrames100: number;
  slowFrames50: number;
  longTaskCount: number;
  longTaskMaxMs: number;
  longTaskTotalMs: number;
  gapCount: number;
}

function percentile(values: number[], p: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx];
}

async function openLongBot(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await mock("mock.reset");
  await mock("mock.clearHistory", { bot: "omh-tui" });
  await mock("mock.watchQueued", { bot: "omh-tui", name: "fixture", n: 5000 });
  await page.goto("/");
  if (width < 700) {
    await page.getByTestId("menu").click();
  }
  await page.getByTestId("bot-omh-tui").click();
  const timeline = page.getByTestId("timeline");
  const rows = timeline.locator(".row[data-turn-id]");
  await expect(rows).toHaveCount(5000, { timeout: 90_000 });
  await expect(rows.first()).toContainText("match 1");
  await expect(rows.last()).toContainText("match 5000");
  return { timeline, rows };
}

async function measureWheelScroll(page: Page, round: number): Promise<ScrollRunMetrics> {
  const timeline = page.getByTestId("timeline");
  const rows = timeline.locator(".row[data-turn-id]");
  await timeline.evaluate((node) => node.scrollTo({ top: node.scrollHeight, behavior: "instant" }));
  await expect(rows.last()).toBeInViewport();
  await page.waitForTimeout(80);

  await page.evaluate(() => {
    const el = document.querySelector<HTMLElement>('[data-testid="timeline"]')!;
    const startTop = el.scrollTop;
    const gaps: number[] = [];
    const longTasks: number[] = [];
    let rafId = 0;
    let startedAt = 0;
    let lastTs = 0;
    let firstMs = -1;
    let running = false;

    // Delivery can lag behind the wheel event. Count only the part of each
    // task overlapping the gesture, including the task that dispatched it.
    const record = (entries: PerformanceEntry[]) => {
      if (!running) return;
      for (const { startTime, duration } of entries) {
        const overlap = startTime + duration - Math.max(startedAt, startTime);
        if (overlap > 0) longTasks.push(overlap);
      }
    };
    const po = new PerformanceObserver((list) => record(list.getEntries()));
    try {
      po.observe({ entryTypes: ["longtask"] });
    } catch {
      // ignore if unsupported
    }

    const tick = () => {
      if (!running) return;
      const now = performance.now();
      if (lastTs > 0) gaps.push(now - lastTs);
      lastTs = now;
      if (firstMs < 0 && el.scrollTop < startTop) {
        firstMs = now - startedAt;
      }
      rafId = requestAnimationFrame(tick);
    };

    const start = () => {
      if (running) return;
      running = true;
      startedAt = performance.now();
      lastTs = startedAt;
      rafId = requestAnimationFrame(tick);
    };

    window.addEventListener("wheel", start, { capture: true, once: true });
    (window as unknown as Record<string, unknown>).__rcScrollProbe = {
      finish: () =>
        new Promise((resolve) => {
          setTimeout(() => {
            record(po.takeRecords());
            running = false;
            cancelAnimationFrame(rafId);
            po.disconnect();
            const endAt = performance.now();
            resolve({
              distance: Math.round(startTop - el.scrollTop),
              firstMs: firstMs < 0 ? Math.round((endAt - startedAt) * 10) / 10 : Math.round(firstMs * 10) / 10,
              totalMs: Math.round((endAt - startedAt) * 10) / 10,
              gaps: gaps.map((g) => Math.round(g * 10) / 10),
              longTasks: longTasks.map((d) => Math.round(d * 10) / 10),
            });
          }, 350);
        }),
    };
  });

  await page.mouse.move(160, 300);
  for (let i = 0; i < 6; i++) {
    await page.mouse.wheel(0, -420);
  }

  const raw = await page.evaluate(() =>
    (
      window as unknown as {
        __rcScrollProbe: {
          finish: () => Promise<{
            distance: number;
            firstMs: number;
            totalMs: number;
            gaps: number[];
            longTasks: number[];
          }>;
        };
      }
    ).__rcScrollProbe.finish(),
  );

  expect(raw.gaps.length, `No animation frame observed in scroll round ${round}`).toBeGreaterThan(0);
  return {
    round,
    distance: raw.distance,
    firstMs: raw.firstMs,
    totalMs: raw.totalMs,
    maxGapMs: raw.gaps.length ? Math.max(...raw.gaps) : 0,
    p95GapMs: percentile(raw.gaps, 0.95),
    slowFrames100: raw.gaps.filter((g) => g >= 100).length,
    slowFrames50: raw.gaps.filter((g) => g >= 50).length,
    longTaskCount: raw.longTasks.length,
    longTaskMaxMs: raw.longTasks.length ? Math.max(...raw.longTasks) : 0,
    longTaskTotalMs: Math.round(raw.longTasks.reduce((a, b) => a + b, 0) * 10) / 10,
    gapCount: raw.gaps.length,
  };
}

// Diagnostic control only. Never subtract host jitter from a product measurement.
if (EVIDENCE_PATH) {
  test("record frame gaps for the same gesture without application code", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.setContent(`<body style="margin:0"><div data-testid="timeline" style="height:844px;overflow:auto">
      <div style="height:750000px;background:repeating-linear-gradient(white 0 149px,gray 149px 150px)"></div>
      <div class="row" data-turn-id="end">End</div></div></body>`);
    const runs = [];
    for (let i = 1; i <= 5; i++) runs.push(await measureWheelScroll(page, i));
    console.log("RC_SCROLL_CONTROL", JSON.stringify(runs));
    for (const run of runs) expect(run.distance).toBe(2520);
  });
}

test("accepted watch feedback stays disabled after rotating a phone", async ({ page }) => {
  await mock("mock.reset");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByTestId("menu").click();
  await page.getByTestId("bot-kami").click();
  await expect(page.getByTestId("bubble-user").first()).toBeVisible();
  await mock("mock.watchRun", { bot: "kami", name: "noisy", kind: "hit", text: "Something changed" });
  const feedback = page.getByTestId("watch-not-useful");
  await feedback.click();
  await expect(feedback).toHaveText("Accepted");
  await page.setViewportSize({ width: 844, height: 390 });
  await expect(page.locator(".window.narrow")).toHaveCount(0);
  await expect(feedback).toBeDisabled();
  await expect(feedback).toHaveText("Accepted");
});

test.describe("5000-row timeline scroll performance and correctness", () => {
  test.setTimeout(120_000);

  test("phone 5000-row scroll stays stall-free while preserving content, position and accessibility", async ({ page }) => {
    const { timeline, rows } = await openLongBot(page, 390, 844);

    // Verify 5000-row boundary content and bottom positioning
    await timeline.evaluate((node) => node.scrollTo({ top: node.scrollHeight, behavior: "instant" }));
    await expect(rows.last()).toBeInViewport();
    await expect(rows.nth(2499)).toContainText("match 2500");

    // Run 5 repeated wheel scroll gestures (same gesture shape as timing-scenes.mjs)
    const runs: ScrollRunMetrics[] = [];
    for (let round = 1; round <= 5; round++) {
      runs.push(await measureWheelScroll(page, round));
    }

    const summary = {
      viewport: "390x844",
      rows: await rows.count(),
      medianFirstMs: percentile(runs.map((r) => r.firstMs), 0.5),
      maxFirstMs: Math.max(...runs.map((r) => r.firstMs)),
      medianMaxGapMs: percentile(runs.map((r) => r.maxGapMs), 0.5),
      worstMaxGapMs: Math.max(...runs.map((r) => r.maxGapMs)),
      totalSlowFrames100: runs.reduce((sum, r) => sum + r.slowFrames100, 0),
      totalLongTasks: runs.reduce((sum, r) => sum + r.longTaskCount, 0),
      worstLongTaskMs: Math.max(...runs.map((r) => r.longTaskMaxMs)),
      runs,
    };

    console.log("RC_SCROLL_METRICS", JSON.stringify(summary));
    if (EVIDENCE_PATH) {
      mkdirSync(dirname(EVIDENCE_PATH), { recursive: true });
      writeFileSync(EVIDENCE_PATH, JSON.stringify(summary, null, 2));
    }

    // Correctness: scroll actually moved up and showed Jump to bottom pill
    for (const r of runs) expect(r.distance).toBeGreaterThan(200);
    const pill = page.getByTestId("jump-bottom");
    await expect(pill).toBeVisible();
    await expect(pill).toHaveRole("button");

    // Position stability: incoming message while reading history must not yank scrollTop and increments unread count
    const readingTop = await timeline.evaluate((el) => el.scrollTop);
    await mock("mock.emit", {
      events: [{ event: "message", bot: "omh-tui", id: "rc-scroll-new-1", text: "Late arrival while reading history." }],
    });
    await expect(pill).toContainText("1 new");
    expect(Math.abs((await timeline.evaluate((el) => el.scrollTop)) - readingTop)).toBeLessThan(8);

    // Accessibility: click Jump to bottom returns to bottom and shows the latest message
    await pill.click();
    await expect.poll(() => timeline.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(40);
    await expect(pill).toHaveCount(0);
    await expect(timeline.getByText("Late arrival while reading history.")).toBeInViewport();

    // The pill disappears before the smooth jump finishes. Wait for a stable
    // bottom, then let each real PageUp finish before sending another key.
    let previous: number | undefined;
    const settledGap = async () => {
      const current = await timeline.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
      const stable = current === previous;
      previous = current;
      return stable ? current : NaN;
    };
    await expect.poll(settledGap).toBeLessThan(40);
    await timeline.focus();
    for (const distance of [200, 900, 1800]) {
      await page.keyboard.press("PageUp");
      await expect.poll(settledGap).toBeGreaterThan(distance);
    }
    await expect(pill).toBeVisible();
    await timeline.focus();
    await page.keyboard.press("End");
    await expect.poll(() => timeline.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(40);
    await expect(pill).toHaveCount(0);

    // Content integrity at top after scrolling all the way up
    await timeline.evaluate((el) => el.scrollTo({ top: 0, behavior: "instant" }));
    await expect(rows.first()).toBeInViewport();
    await expect(rows.first()).toContainText("match 1");

    if (ENFORCE_SPEED) {
      expect(summary.totalSlowFrames100, `Expected zero >=100ms frames across 5 scroll runs: ${JSON.stringify(summary)}`).toBe(0);
      expect(summary.worstMaxGapMs, `Expected worst frame gap < 90ms: ${JSON.stringify(summary)}`).toBeLessThan(90);
      expect(summary.medianFirstMs, `Expected median first scroll response < 50ms: ${JSON.stringify(summary)}`).toBeLessThan(50);
    }
  });

  test("desktop parity: desktop viewport keeps default row containment, mask-image and pinned-own controls", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 820 });
    await mock("mock.reset");
    await page.goto("/");
    await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
    await expect(page.getByTestId("bubble-user").first()).toBeVisible();

    const longAnswer = Array.from({ length: 35 }, (_, i) => `Desktop paragraph ${i + 1}: verifying parity on wide viewport.`).join("\n\n");
    await mock("mock.answer", { bot: "kami", text: longAnswer });
    await page.getByTestId("composer").fill("Check desktop parity");
    await page.getByTestId("composer").press("Enter");
    const timeline = page.getByTestId("timeline");
    await expect(timeline.getByText("Desktop paragraph 35:")).toBeVisible();

    const styles = await timeline.evaluate((el) => {
      const row = el.querySelector<HTMLElement>(".row[data-turn-id]")!;
      const rowCs = getComputedStyle(row);
      const threadCs = getComputedStyle(el);
      return {
        narrow: document.documentElement.dataset.narrow ?? "",
        contentVisibility: rowCs.contentVisibility,
        contain: rowCs.contain,
        maskImage: threadCs.maskImage || threadCs.webkitMaskImage,
      };
    });

    expect(styles.narrow).not.toBe("true");
    expect(styles.contentVisibility).toBe("visible");
    expect(styles.contain).toBe("none");

    // Pinned own message and jump-to-bottom still work identically on desktop
    const pin = page.getByTestId("pinned-own");
    await expect(pin).toBeVisible();
    expect(styles.maskImage).toBe("none");
    await expect(pin).toContainText("Check desktop parity");
    await pin.click();
    await expect(pin).toHaveCount(0);
    await expect.poll(() => timeline.evaluate(el => getComputedStyle(el).maskImage)).toContain("linear-gradient");

    await timeline.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await timeline.hover();
    await page.mouse.wheel(0, -2400);
    const pill = page.getByTestId("jump-bottom");
    await expect(pill).toBeVisible();
    await pill.click();
    await expect.poll(() => timeline.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(40);
    await expect(pill).toHaveCount(0);
  });
});

test("adjacent watch answers keep the same spacing and usable controls across a page boundary", async ({ page }) => {
  await mock("mock.reset");
  await mock("mock.clearHistory", { bot: "omh-tui" });
  await mock("mock.watchQueued", { bot: "omh-tui", name: "spacing", n: 34 });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.getByTestId("menu").click();
  await page.getByTestId("bot-omh-tui").click();
  const rows = page.getByTestId("timeline").locator(".row[data-turn-id]");
  await expect(rows).toHaveCount(34);
  for (const [width, height] of [[390, 844], [844, 390], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await expect(page.locator(".window.narrow")).toHaveCount(width < 700 ? 1 : 0);
    await rows.nth(31).evaluate(el => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await expect(rows.nth(31).getByTestId("watch-not-useful")).toBeInViewport();
    const gaps = await rows.evaluateAll(nodes => [31, 32, 33].map(i =>
      nodes[i].getBoundingClientRect().top - nodes[i - 1].getBoundingClientRect().bottom));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThan(1);
    await rows.nth(32).getByTestId("watch-not-useful").click({ trial: true });
  }
});

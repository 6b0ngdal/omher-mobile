import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { samplePdf } from "./sample-pdf.mjs";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });

async function openPdf(page: Page) {
  await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
  await page.goto("/");
  const bot = page.getByTestId("bot-kami");
  await expect(bot).toHaveAttribute("aria-current", "true");
  await page.getByTestId("menu").click();
  await bot.click();
  await expect(page.getByTestId("composer")).toBeVisible();
  await page.getByTestId("panel-button").click();
  await page.getByTestId("panel-tab-files").click();
  await page.getByTestId("files-search-input").fill("sample.pdf");
  await page.getByTestId("files-row-sample.pdf").click();
}

async function download(page: Page) {
  const viewer = page.getByTestId("file-viewer");
  await expect(viewer.getByText("다운로드", { exact: true })).toHaveCount(1);
  const pending = page.waitForEvent("download");
  await viewer.getByRole("link", { name: "다운로드" }).click();
  const file = await pending;
  expect(file.suggestedFilename()).toBe("sample.pdf");
  return readFile(await file.path(), "utf8");
}

test("refuses oversized PDFs, keeps broken originals and retries with the current version", async ({ page }) => {
  const broken = "%PDF-1.4\n% /Type /Page\n%%EOF";
  const valid = samplePdf();
  let reads = 0;
  await page.routeWebSocket(/\?token=e2e$/, client => {
    const server = client.connectToServer();
    server.onMessage(raw => client.send(raw));
    client.onMessage(raw => {
      const req = JSON.parse(String(raw));
      if (req.op !== "files.read" || !req.path.endsWith(".pdf")) return server.send(raw);
      reads++;
      const data = Buffer.from(reads === 1 ? "" : reads === 2 ? broken : valid);
      client.send(JSON.stringify({ id: req.id, ok: true, result: {
        kind: "binary", path: req.path, version: String(reads), mime: "application/pdf",
        base64: data.toString("base64"), offset: 0, length: data.length,
        size: reads === 1 ? 25 * 1024 * 1024 + 1 : data.length, eof: reads !== 1,
      }}));
    });
  });
  await openPdf(page);
  const viewer = page.getByTestId("file-viewer");
  const retry = viewer.getByRole("button", { name: "다시 시도" });
  await expect(viewer.getByRole("alert")).toContainText("25 MiB");
  await expect(viewer.getByRole("link")).toHaveCount(0);
  expect(reads).toBe(1);
  await retry.click();
  await expect(viewer.getByRole("alert")).toContainText("PDF");
  await expect(page.getByTestId("pdf-canvas")).toHaveCount(0);
  expect(await download(page)).toBe(broken);
  await retry.click();
  await expect(page.getByTestId("pdf-canvas")).toHaveAccessibleDescription(/First light.*아침.*바다/);
  expect(await download(page)).toBe(valid);
  expect(reads).toBe(3);
});

test("only the latest PDF page is visible after rapid navigation, zoom and resize", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "deviceMemory", { value: 2 }));
  const errors: string[] = [];
  const workers = () => page.workers().filter(w => w.url().includes("pdf.worker"));
  page.on("pageerror", e => errors.push(e.name));
  await openPdf(page);
  const canvas = page.getByTestId("pdf-canvas");
  const zoomIn = page.getByTestId("pdf-zoom-in");
  await expect(canvas).toHaveAccessibleDescription(/First light.*아침.*바다/);
  expect(workers()).toHaveLength(1);
  const targets = await page.getByTestId("file-pdf-viewer").getByRole("button").evaluateAll(buttons => buttons.every(button => {
    const r = button.getBoundingClientRect();
    return r.width >= 44 && r.height >= 44 && [[0, 21], [0, -21], [21, 0], [-21, 0]].every(([dx, dy]) =>
      button.contains(document.elementFromPoint(r.x + r.width / 2 + dx, r.y + r.height / 2 + dy)));
  }));
  expect(targets).toBe(true);
  await expect(page.getByTestId("pdf-zoom-out")).toBeDisabled();
  for (const id of ["pdf-next", "pdf-prev", "pdf-next"]) await page.getByTestId(id).click();
  for (let i = 0; i < 3; i++) await zoomIn.click();
  await expect(canvas).toHaveAccessibleDescription(/Blue tide.*푸른.*물결/);
  await canvas.evaluate(el => el.parentElement!.scrollTo(78, 160));
  await zoomIn.click();
  await expect(zoomIn).toBeDisabled();
  await expect(canvas).toHaveAccessibleDescription(/Blue tide.*푸른.*물결/);
  expect(await canvas.evaluate(el => el.parentElement!.scrollTop)).toBe(192);
  await page.setViewportSize({ width: 320, height: 568 });
  await expect.poll(() => canvas.evaluate((el: HTMLCanvasElement) => {
    const scroll = el.parentElement!;
    const rgb = el.getContext("2d")!.getImageData(el.width * 0.75, el.height * 0.6, 1, 1).data;
    return {
      blue: rgb[0] < 80 && rgb[2] > 150,
      bounded: el.width * el.height <= 2 * 1024 * 1024,
      zoom: scroll.scrollWidth / scroll.clientWidth,
      fits: document.documentElement.scrollWidth <= innerWidth,
    };
  })).toEqual({ blue: true, bounded: true, zoom: 3, fits: true });
  await page.getByTestId("pdf-zoom-reset").click();
  await expect(canvas).toHaveAccessibleDescription(/Blue tide/);
  expect(await canvas.evaluate(el => el.parentElement!.scrollWidth === el.parentElement!.clientWidth)).toBe(true);
  await page.getByTestId("file-viewer-back").click();
  await page.getByTestId("files-search-input").fill("app.ts");
  await page.getByTestId("files-row-app.ts").click();
  await expect(page.getByTestId("file-code-viewer")).toBeVisible();
  await expect(canvas).toHaveCount(0);
  await expect.poll(() => workers().length).toBe(0);
  expect(errors).toEqual([]);
});

for (const stage of ["open", "next page"]) {
  test("recovers when the PDF worker stops responding on " + stage, async ({ page }) => {
    await page.clock.install();
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.addInitScript(stopOnOpen => {
      const send = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, options?: StructuredSerializeOptions) {
        const block = stopOnOpen ? "GetDocRequest" : "GetPage";
        if (!document.documentElement.dataset.blocked && message?.action === block &&
          (stopOnOpen || message.data?.pageIndex === 1)) {
          document.documentElement.dataset.blocked = block;
          return;
        }
        send.call(this, message, options);
      };
    }, stage === "open");
    await openPdf(page);
    const viewer = page.getByTestId("file-viewer");
    if (stage !== "open") {
      await expect(page.getByTestId("pdf-canvas")).toHaveAccessibleDescription(/First light/);
      await page.getByTestId("pdf-next").click();
    }
    await expect(page.locator("html")).toHaveAttribute("data-blocked", /Get/);
    await expect(viewer.getByText("PDF를 불러오는 중…")).toBeVisible();
    await page.clock.fastForward(31_000);
    await expect(viewer.getByRole("alert")).toContainText("PDF");
    await page.clock.fastForward(1_100);
    await expect.poll(() => page.workers().filter(w => w.url().includes("pdf.worker")).length).toBe(0);
    expect(await download(page)).toBe(samplePdf());
    await viewer.getByRole("button", { name: "다시 시도" }).click();
    await expect(page.getByTestId("pdf-canvas")).toHaveAccessibleDescription(/First light/);
    expect(errors).toEqual([]);
  });
}

import { expect, test, type Page } from "@playwright/test";
import { mockOp, setup, toChat } from "./narrow-check";

async function expectPdfPage(page: Page, sea: "red" | "blue") {
  const canvas = page.getByTestId("pdf-canvas");
  await expect(canvas).toBeVisible();
  await expect.poll(() => canvas.evaluate((el: HTMLCanvasElement) => {
    const { width, height } = el;
    const ctx = el.getContext("2d")!;
    const [r, g, b] = ctx.getImageData(width * 0.75, height * 0.6, 1, 1).data;
    const title = ctx.getImageData(width * 0.07, height * 0.1, width * 0.45, height * 0.1).data;
    const ink = title.some((v, i) => i % 4 === 0 && v < 70 && title[i + 3] === 255);
    return { ink, sea: r > 150 && g < 95 && b < 90 ? "red" : b > 150 && g < 120 && r < 80 ? "blue" : "other" };
  })).toEqual({ ink: true, sea });
}

test.describe("mobile workspace files explorer, multi-format viewer & opt-in quick edit", () => {
  test.beforeEach(async () => { await mockOp("mock.reset"); });

  test("browses files, renders Markdown/code/PDF, quotes lines to draft, edits safely on 390x844 and 412x915", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await setup(page);
    await toChat(page);

    // Open side panel on phone viewport and switch to the narrow-only Files tab
    await page.getByTestId("panel-button").click();
    const filesTab = page.getByTestId("panel-tab-files");
    await expect(filesTab).toBeVisible();
    await filesTab.click();
    await expect(page.getByTestId("panel-files")).toBeVisible();
    await expect(page.getByTestId("files-row-README.md")).toBeVisible();
    await expect(page.getByTestId("files-git-README.md")).toHaveText("M");

    // Open Markdown file and verify GitHub callout, table copy & Mermaid block
    await page.getByTestId("files-row-README.md").click();
    await expect(page.getByTestId("file-markdown-preview")).toBeVisible();
    await expect(page.getByTestId("md-callout")).toBeVisible();
    await expect(page.getByTestId("md-mermaid-block")).toBeVisible();
    // the diagram is drawn (Mermaid at its strict level) and the math block set by KaTeX; Copy still copies their source
    await expect(page.getByTestId("md-mermaid-block").getByTestId("md-diagram-drawn").locator("svg")).toBeVisible();
    await expect(page.getByTestId("md-math-block").getByTestId("md-diagram-drawn").locator(".katex")).toBeVisible();
    await expect(page.getByTestId("md-copy-csv")).toBeVisible();

    // Go back, verify recently closed chip, then open code file inside src/
    await page.getByTestId("file-viewer-back").click();
    await expect(page.getByTestId("files-recent-README.md")).toBeVisible();
    await page.getByTestId("files-row-src").click();
    await page.getByTestId("files-row-app.ts").click();
    await expect(page.getByTestId("file-code-viewer")).toBeVisible();

    // Select line range 2-3 and quote into composer draft (never auto-sends)
    await page.getByTestId("file-ln-2").click();
    await page.getByTestId("file-ln-3").click();
    await expect(page.getByTestId("file-selected-range")).toBeVisible();
    await page.getByTestId("file-quote-btn").click();

    // Toggle opt-in quick-edit mode and save
    await page.getByTestId("file-viewer-edit-toggle").click();
    await expect(page.getByTestId("file-editor")).toBeVisible();
    await page.getByTestId("file-editor-textarea").fill("export const greeting = 'updated';\n");
    await page.getByTestId("file-editor-save").click();
    await expect(page.getByTestId("file-saved-notice")).toBeVisible();
    expect(await mockOp("files.read", { bot: "kami", path: "src/app.ts" })).toMatchObject({ text: "export const greeting = 'updated';\n" });

    // Search for PDF and verify canvas preview
    await page.getByTestId("file-viewer-back").click();
    await page.getByTestId("files-search-input").fill("sample.pdf");
    await page.getByTestId("files-row-sample.pdf").click();
    await expect(page.getByTestId("file-pdf-viewer")).toBeVisible();
    await expectPdfPage(page, "red");
    await expect(page.getByTestId("pdf-page-indicator")).toHaveText("2쪽 중 1쪽");
    await expect(page.getByTestId("pdf-prev")).toBeDisabled();
    await page.getByTestId("pdf-next").click();
    await expectPdfPage(page, "blue");
    await expect(page.getByTestId("pdf-page-indicator")).toHaveText("2쪽 중 2쪽");
    await expect(page.getByTestId("pdf-next")).toBeDisabled();
    await page.getByTestId("pdf-prev").click();
    await expectPdfPage(page, "red");

    // Verify no horizontal overflow on 390x844
    const overflow390 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow390).toBe(false);

    // Close panel and verify quoted code is in composer draft (unsent)
    await page.getByTestId("panel-close-head").click();
    await expect(page.getByTestId("composer")).toHaveValue(/src\/app\.ts:L2-L3/);

    // Verify @file mention picker in composer
    const composer = page.getByTestId("composer");
    await composer.fill("Look at @app");
    await expect(page.getByTestId("composer-file-mention")).toBeVisible();
    await page.getByTestId("composer-mention-app.ts").click();
    await expect(composer).toHaveValue(/Look at @src\/app\.ts /);

    // Android 412x915 viewport check
    await page.setViewportSize({ width: 412, height: 915 });
    await page.getByTestId("panel-button").click();
    await expect(page.getByTestId("panel-tab-files")).toBeVisible();
    const overflow412 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
    expect(overflow412).toBe(false);
  });

  test("desktop viewport (>=700px) keeps panel tabs untouched (zero regression)", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("omher.onboarded", "1");
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.getByTestId("bot-kami").click();
    if ((await page.getByTestId("details-panel").count()) === 0) {
      await page.getByTestId("panel-button").click();
    }
    await expect(page.getByTestId("details-panel")).toBeVisible();
    await expect(page.getByTestId("panel-tab-files")).toHaveCount(0);
  });
});

test("a failed diagram fetch keeps the source and offers a retry without leaving the file", async ({ page }) => {
  await mockOp("mock.reset");
  await page.setViewportSize({ width: 390, height: 844 });
  let blocked = false;
  await page.route(/\/mermaid\.js(?:\?|$)/, async route => {
    if (blocked) return route.continue();
    blocked = true;
    await route.abort("failed");
  });
  await setup(page);
  await toChat(page);
  await page.getByTestId("panel-button").click();
  await page.getByTestId("panel-tab-files").click();
  await page.getByTestId("files-row-README.md").click();
  const block = page.getByTestId("md-mermaid-block");
  await expect(block.locator("code")).toContainText("A --> B");
  const retry = block.getByTestId("md-diagram-retry");
  await expect(retry).toBeVisible();
  expect(blocked).toBe(true);
  await retry.click();
  await expect(block.locator("svg")).toBeVisible();
  await expect(retry).toHaveCount(0);
});

import { devices, expect, test } from "@playwright/test";
import { expectMockPrompt, feed, mock, openApp } from "./term-find-helpers";

for (const [width, height] of [[320, 568], [390, 844], [1366, 768]]) {
  const phone = width < 700;
  test.describe(`terminal snapshot ${width}`, () => {
    test.use({ viewport: { width, height }, hasTouch: phone, isMobile: phone,
      userAgent: phone ? devices["Pixel 5"].userAgent : devices["Desktop Chrome"].userAgent });
    test("frozen copy and media return", async ({ page }, info) => {
      await mock("mock.reset");
      const errors: string[] = [];
      page.on("pageerror", e => errors.push(e.message));
      page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
      page.on("response", r => { if (r.status() >= 400) errors.push(`${r.status()} ${new URL(r.url()).pathname}`); });
      const capture = async (state: string) => {
        const metrics = await page.evaluate(() => ({ url: location.origin, width: innerWidth, height: innerHeight,
          coarse: matchMedia("(pointer: coarse)").matches, overflow: document.documentElement.scrollWidth - innerWidth,
          first: (document.querySelector(".term-select-lines") ?? document.querySelector(".xterm-rows"))?.getBoundingClientRect().top,
          buttons: Array.from(document.querySelectorAll<HTMLElement>(".term-select-handles button,.term-select-acts button")).map(b => [b.innerText, b.offsetWidth, b.offsetHeight, b.scrollWidth - b.clientWidth]),
        }));
        console.log(JSON.stringify({ state, metrics, errors }));
        expect(metrics.width).toBe(width);
        expect(metrics.overflow).toBeLessThanOrEqual(0);
        await page.screenshot({ path: info.outputPath(`${state}.png`), animations: "disabled" });
      };
      await page.addInitScript(() => localStorage.setItem("omher.lang", "ko"));
      await openApp(page, { theme: "dark" });
      const id = await page.evaluate(() => (window as unknown as {
        __omherSessions: { startTerminal(agent: string, cwd: string): string }
      }).__omherSessions.startTerminal("claude", "/home/you/code/web-app"));
      await expectMockPrompt(page, id);
      const line = "작업 완료: https://example.test/terminal/result/long-document-name-1234567890";
      await feed(page, Array.from({ length: 270 }, (_, i) => `\r\n작업 ${i} / 확인`).join("") + `\r\n${line}\r\n$ `);
      await capture("terminal");
      if (phone) {
        await page.getByTestId("tkey-select").tap();
        const row = page.locator(".term-select-line").filter({ hasText: line });
        await row.tap();
        await capture("selected");
        expect(await row.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
        expect(await page.locator(".term-select-handles button, .term-select-line").evaluateAll(nodes =>
          nodes.every(el => el.getBoundingClientRect().height >= 44))).toBe(true);
        await feed(page, "\r\n새 출력\r\n");
        const more = page.getByTestId("term-select-more");
        for (let i = 0; i < 4; i++) await more.tap();
        await expect(more).toHaveCount(0);
        await expect(row).toHaveAttribute("aria-pressed", "true");
        await page.getByTestId("term-select-copy").tap();
        expect(await page.evaluate(() => (window as unknown as { __clipWrites: string[] }).__clipWrites)).toEqual([line]);
        await capture("copied");
        await page.getByTestId("term-select-close").tap();
      } else await expect(page.getByTestId("term-keys")).toHaveCount(0);
      await page.evaluate(async () => {
        const m = await new Function("return import('/src/lib/termMedia.ts')")();
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = "#eee"; ctx.fillRect(0, 0, 300, 150);
        ctx.fillStyle = "#222"; ctx.font = "18px sans-serif"; ctx.fillText("결과 확인 / Preview", 50, 80);
        canvas.toBlob(b => m.openDirectTermMediaViewer(b, "작업 결과.png", "image", b?.size));
      });
      const viewer = page.getByTestId("term-media-viewer");
      await expect(viewer).toBeFocused();
      await expect(viewer.locator("img")).toBeVisible();
      await capture("viewer");
      await page.keyboard.press("Escape");
      await expect(viewer).toHaveCount(0);
      await expect(page.getByTestId("terminal")).toBeVisible();
      expect(errors).toEqual([]);
    });
  });
}

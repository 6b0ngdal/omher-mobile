import { expect, test } from "@playwright/test";
import { measure } from "./density-probe";

test("inline fragments share a text band and an overlapping edge reduces the hit area", async ({ page }) => {
  await page.setContent(`<div style="font:16px/24px sans-serif"><b>First</b> <span>another fragment</span><br>Second</div>
    <button style="width:60px;height:44px" aria-label="action"></button>`);
  const whole = await measure(page);
  expect(whole.textBands).toBe(2);
  expect(whole.linesVisible).toBeGreaterThan(whole.textBands);
  expect(whole.small).toHaveLength(0);
  await page.evaluate(() => {
    const rect = document.querySelector("button")!.getBoundingClientRect();
    const cover = document.createElement("div");
    Object.assign(cover.style, {
      position: "absolute", left: rect.left + "px", top: rect.top + "px", width: "20px", height: "44px",
    });
    document.body.append(cover);
  });
  const partlyCovered = await measure(page);
  expect(partlyCovered.small).toEqual([expect.objectContaining({ label: "action", w: 40, h: 44 })]);
});

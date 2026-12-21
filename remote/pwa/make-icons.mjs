// Makes the phone's install icons in this folder from the app icon (src-tauri/icons/icon.png), drawn in
// Playwright's Chromium so it needs nothing the app does not already have. Rerun after the app icon changes:
//
//   node remote/pwa/make-icons.mjs
//
// icon-192/512: the app icon as it is (a rounded square on transparency), for launchers that show it whole.
// icon-maskable-512, apple-touch-icon (180): full-bleed. Inside the maskable safe circle (radius 40% of the
// side, wholly inside the square) the app icon as it is; outside it, the square's own vertical gradient
// carried out to the edges, so the square's rim never shows and a launcher's mask or iOS's
// rounding cuts only background. The figure keeps its size in the app icon, which fits that circle.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("@playwright/test");
const HERE = path.dirname(new URL(import.meta.url).pathname);
const SOURCE = path.join(HERE, "..", "..", "src-tauri", "icons", "icon.png");
const OUT = [
  { file: "icon-192.png", size: 192, bleed: false },
  { file: "icon-512.png", size: 512, bleed: false },
  { file: "icon-maskable-512.png", size: 512, bleed: true },
  { file: "apple-touch-icon.png", size: 180, bleed: true },
];

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const src = "data:image/png;base64," + fs.readFileSync(SOURCE).toString("base64");
  const made = await page.evaluate(async ({ src, out }) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    const n = img.width;
    const c = new OffscreenCanvas(n, n);
    const g = c.getContext("2d");
    g.drawImage(img, 0, 0);
    const icon = g.getImageData(0, 0, n, n);
    // The full-bleed source. The square's gradient is vertical and near linear: it is fitted through the
    // centre column at 15% and 85% of the height, above and below the figure and clear of the square's rim.
    const at = (y) => icon.data.slice((y * n + n / 2) * 4, (y * n + n / 2) * 4 + 3);
    const y0 = Math.round(n * 0.15), y1 = Math.round(n * 0.85), c0 = at(y0), c1 = at(y1);
    const bleed = new ImageData(n, n);
    for (let y = 0; y < n; y++) {
      const t = (y - y0) / (y1 - y0);
      for (let x = 0; x < n; x++) {
        const i = (y * n + x) * 4;
        const inside = Math.hypot(x - n / 2, y - n / 2) <= n * 0.4;
        for (let k = 0; k < 3; k++) bleed.data[i + k] = inside ? icon.data[i + k] : Math.round(c0[k] + (c1[k] - c0[k]) * t);
        bleed.data[i + 3] = 255;
      }
    }
    const full = new OffscreenCanvas(n, n);
    full.getContext("2d").putImageData(bleed, 0, 0);
    const result = {};
    for (const { file, size, bleed: b } of out) {
      const o = new OffscreenCanvas(size, size);
      const og = o.getContext("2d");
      og.imageSmoothingQuality = "high";
      og.drawImage(b ? full : img, 0, 0, size, size);
      const blob = await o.convertToBlob({ type: "image/png" });
      result[file] = Array.from(new Uint8Array(await blob.arrayBuffer()));
    }
    return result;
  }, { src, out: OUT });
  for (const [file, bytes] of Object.entries(made)) {
    fs.writeFileSync(path.join(HERE, file), Buffer.from(bytes));
    console.log("wrote", path.join(HERE, file));
  }
} finally {
  await browser.close();
}

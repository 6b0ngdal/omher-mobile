// Terminal inline media (Mode 3: hover preview + click in-app viewer; Mode 4: inline animated GIF
// via OSC 1337 and verified local image/GIF/video via `OSC 1337;OmherMedia=...`).
import { expect, test, type Locator, type Page } from "@playwright/test";
import { feed, mock, modKey, newTerminal, openApp, pointAt } from "./term-find-helpers";

test.use({ colorScheme: "dark" });
test.beforeEach(async () => {
  await mock("mock.reset");
});

const DIR = "/home/you/code/web-app";
const PNG_1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
// Two 1x1 frames alternate palette indices. The frame delay and loop extension keep them animated.
const GIF = Buffer.from("47494638396101000100800000000000ffffff21ff0b4e45545343415045322e300301000000" +
  "21f904000a0000002c0000000001000100000202440100" +
  "21f904000a0000002c00000000010001000002024c01003b", "hex").toString("base64");

/** Produce a real, local VP8 clip. No codec toolchain or external media fixture is needed. */
async function clip(page: Page) {
  return page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.width = 64;
    canvas.height = 48;
    const ctx = canvas.getContext("2d")!;
    const stream = canvas.captureStream(20);
    const rec = new MediaRecorder(stream, { mimeType: "video/webm;codecs=vp8" });
    const chunks: Blob[] = [];
    const done = new Promise<void>((resolve, reject) => {
      rec.onstop = () => resolve();
      rec.onerror = () => reject(new Error("Cannot encode test movie"));
      rec.ondataavailable = (event) => chunks.push(event.data);
    });
    try {
      rec.start();
      for (let frame = 0; frame < 12; frame++) {
        ctx.fillStyle = frame % 2 ? "#e4ae00" : "#0e3c52";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await new Promise((resolve) => setTimeout(resolve, 55));
      }
      rec.stop();
      await done;
      const bytes = new Uint8Array(await new Blob(chunks).arrayBuffer());
      return btoa(String.fromCharCode(...bytes));
    } finally {
      for (const track of stream.getTracks()) track.stop();
    }
  });
}

async function playing(video: Locator) {
  await expect(video).toBeVisible();
  await video.evaluate((v: HTMLVideoElement) => {
    v.muted = true;
    return v.play();
  });
  await expect.poll(() => video.evaluate((v: HTMLVideoElement) =>
    v.readyState >= 2 && v.videoWidth === 64 && v.videoHeight === 48 && !v.error && v.currentTime > 0.05,
  )).toBe(true);
}

async function setupMedia(page: Page, phone = false) {
  if (phone) await page.addInitScript(() => Object.assign(window, { __OMHER_RELAY__: "wss://omher.example/relay" }));
  await openApp(page);
  if (phone) {
    await page.evaluate((dir) =>
      (window as unknown as { __omherSessions: { startTerminal(agent: string, dir: string): Promise<string> } }).__omherSessions.startTerminal("claude", dir), DIR);
    await expect(page.locator(".xterm-rows")).toContainText("(mock)");
  } else await newTerminal(page);
  await page.evaluate(
    ([dir, png, gif, webm]) => {
      const w = window as unknown as Record<string, unknown>;
      w.__omherMockFiles = {
        [`${dir}/out/shot.png`]: "file",
        [`${dir}/out/loop.gif`]: "file",
        [`${dir}/out/demo.webm`]: "file",
      };
      w.__omherMockMedia = {
        [`${dir}/out/shot.png`]: { kind: "image", mime: "image/png", base64: png, size: 70 },
        [`${dir}/out/loop.gif`]: { kind: "gif", mime: "image/gif", base64: gif },
        [`${dir}/out/demo.webm`]: { kind: "video", mime: "video/webm", base64: webm },
      };
    },
    [DIR, PNG_1x1, GIF, await clip(page)] as const,
  );
}

async function hover(page: Page, text: string) {
  const p = await pointAt(page, text, 0, Math.min(text.length, 8));
  await page.mouse.move(p.x - 3, p.y);
  await page.mouse.move(p.x, p.y);
  return p;
}

async function modClick(page: Page, p: { x: number; y: number }) {
  const key = await modKey(page);
  await page.keyboard.down(key);
  await page.mouse.click(p.x, p.y);
  await page.keyboard.up(key);
}

test("hovering a confirmed media path previews it inline; Cmd/Ctrl+click opens the in-app viewer without external open", async ({ page }) => {
  await setupMedia(page);
  await feed(page, "\r\nsaved out/shot.png and out/demo.webm here\r\n");

  const p = await hover(page, "out/shot.png");
  const card = page.getByTestId("term-media-hover");
  await expect(card).toBeVisible();
  await expect(card).toHaveAttribute("data-kind", "image");
  await expect(card).toContainText("shot.png");

  await modClick(page, p);
  const viewer = page.getByTestId("term-media-viewer");
  await expect(viewer).toBeVisible();
  await expect(viewer.getByTestId("term-media-image")).toBeVisible();
  // Did not launch the OS external opener automatically
  const openCalls = await page.evaluate(() => ((window as unknown as { __omherFileLinkCalls?: { op: string }[] }).__omherFileLinkCalls ?? []).filter((c) => c.op === "open"));
  expect(openCalls).toHaveLength(0);

  // Explicit "Open in app" button still invokes the OS opener
  await viewer.getByTestId("term-media-open-ext").click();
  await expect
    .poll(() => page.evaluate(() => ((window as unknown as { __omherFileLinkCalls?: { op: string }[] }).__omherFileLinkCalls ?? []).filter((c) => c.op === "open").length))
    .toBe(1);

  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0);

  // Video path opens video player inside Omher
  const vp = await hover(page, "out/demo.webm");
  await expect(page.getByTestId("term-media-hover")).toHaveAttribute("data-kind", "video");
  await modClick(page, vp);
  await playing(page.getByTestId("term-media-viewer").getByTestId("term-media-video"));
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("term-media-viewer")).toHaveCount(0);
});

test("inline OSC 1337 animated GIF and OmherMedia video mount inside the terminal and clear when Show images turns off", async ({ page }) => {
  await setupMedia(page);
  // Wait for lazy image add-on + media overlay registration
  await expect
    .poll(() =>
      page.evaluate(() => {
        const host = document.querySelector('[data-testid="terminal"] .xterm');
        type T = { element?: HTMLElement; _addonManager?: { _addons?: { instance: { storageLimit?: number } }[] } };
        const t = [...((window as unknown as { __omherTerms?: Set<T> }).__omherTerms ?? [])].find((x) => x.element === host);
        return (t?._addonManager?._addons ?? []).some((a) => a.instance.storageLimit === 32);
      }),
    )
    .toBe(true);

  const gifSeq = `\x1b]1337;File=inline=1;width=24;height=8:${GIF}\x07`;
  const vidPathB64 = Buffer.from("out/demo.webm", "utf8").toString("base64");
  const vidSeq = `\x1b]1337;OmherMedia=path=${vidPathB64};cols=36;rows=10;col=2\x07`;

  await feed(page, `\r\n${gifSeq}\r\n\r\n${vidSeq}\r\n`);

  const gifEl = page.locator('[data-testid="term-inline-media"][data-kind="gif"]');
  const vidEl = page.locator('[data-testid="term-inline-media"][data-kind="video"]');
  await expect(gifEl).toHaveCount(1);
  await expect(vidEl).toHaveCount(1);
  await expect(vidEl.locator("video")).toHaveCount(1);
  await playing(vidEl.locator("video"));
  await expect.poll(() => gifEl.locator("img").evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth === 1)).toBe(true);

  // Expand button opens the same in-app viewer
  await vidEl.hover();
  await vidEl.getByTestId("term-inline-media-expand").click();
  await playing(page.getByTestId("term-media-viewer").getByTestId("term-media-video"));
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("term-media-viewer")).toHaveCount(0);

  // Turning Show images off removes all inline media overlays
  await page.evaluate(async () => {
    const m = (await import("/src/sessions/term/settings.ts" as string)) as { writeTermSettings(p: object): void };
    m.writeTermSettings({ images: false });
  });
  await expect(page.getByTestId("term-inline-media")).toHaveCount(0);
});

test.describe("touch media in a remote terminal", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("a real tap expands playable video and offers a phone download", async ({ page }) => {
    await setupMedia(page, true);
    const path = Buffer.from("out/demo.webm").toString("base64");
    await feed(page, `\r\n\x1b]1337;OmherMedia=path=${path};cols=32;rows=12;col=1\x07\r\n`);
    const expand = page.getByTestId("term-inline-media-expand");
    await expect(expand).toHaveCSS("opacity", "1");
    const box = await expand.boundingBox();
    expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
    await expand.tap();
    await playing(page.getByTestId("term-media-video"));
    await expect(page.getByTestId("term-media-open-ext")).toHaveCount(0);
    const save = page.waitForEvent("download");
    await page.getByTestId("term-media-download").tap();
    const download = await save;
    expect(download.suggestedFilename()).toBe("demo.webm");
    expect(await download.failure()).toBeNull();
    await page.getByTestId("term-media-close").tap();
    await expect(page.getByTestId("term-media-viewer")).toHaveCount(0);
  });

  test("a late file read for the old folder is revoked, never mounted", async ({ page }) => {
    await page.route("**/src/lib/termMedia.ts*", async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace(/async function readTermMedia\([^)]*\) \{/, (start) =>
        start + " if (window.holdMedia) await new Promise(resolve => { window.releaseMedia = resolve; });");
      await route.fulfill({ response, body });
    });
    await setupMedia(page, true);
    await page.evaluate(async () => {
      const links = await import("/src/sessions/term/engine-file-links.ts" as string);
      const host = document.querySelector('[data-testid="terminal"] .term-host')!;
      const prev = links.getTermPlace(host);
      Object.assign(window, {
        holdMedia: true, revoked: [],
        moveMedia: () => links.setTermPlace(host, () => ({ ...prev, cwd: "/tmp/elsewhere" })),
      });
      const revoke = URL.revokeObjectURL.bind(URL);
      URL.revokeObjectURL = (url) => {
        (window as unknown as { revoked: string[] }).revoked.push(url);
        revoke(url);
      };
    });
    const path = Buffer.from("out/shot.png").toString("base64");
    await feed(page, `\r\n\x1b]1337;OmherMedia=path=${path};cols=16;rows=5;col=1\x07\r\n`);
    await expect.poll(() => page.evaluate(() => "releaseMedia" in window)).toBe(true);
    await page.evaluate(() => {
      const w = window as unknown as { moveMedia(): void; releaseMedia(): void };
      w.moveMedia();
      w.releaseMedia();
    });
    await expect.poll(() => page.evaluate(() => (window as unknown as { revoked: string[] }).revoked.length)).toBe(1);
    await expect(page.getByTestId("term-inline-media")).toHaveCount(0);
  });
});

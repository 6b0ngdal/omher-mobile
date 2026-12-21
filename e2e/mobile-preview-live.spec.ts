import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { mock } from "./term-find-helpers";

// The React app runs on the suite's Vite origin. Only the two preview route families
// go to the actual mobile server. The development app lives on a third loopback port.
test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

test("live preview streams an update, picks by touch, keeps the draft and releases the session", async ({ page }, info) => {
  const { startServer } = await import("../remote/server.mjs" as string);
  const dist = info.outputPath("dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.html"), "<html><head></head><body></body></html>");
  await mock("mock.reset");
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  const origin = new URL(page.url()).origin;
  const pageErrors: string[] = [];
  page.on("pageerror", error => pageErrors.push(error.name));
  const phoneToken = "synthetic-preview";
  let socketBase = "";
  let connections = 0;
  let loads = 0;
  const dev = createServer((_req, res) => {
    loads++;
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><html><head></head><body>
      <button style="width:160px;height:60px" id="sample" onclick="this.textContent='activated'">waiting</button>
      <script>
      const channel = new WebSocket(${JSON.stringify(socketBase)} + location.pathname + "hmr");
      channel.onmessage = ({ data }) => { document.getElementById("sample").textContent = data; };
      </script></body></html>`);
  });
  dev.on("upgrade", (req, socket) => {
    if (req.url !== "/hmr") return socket.destroy();
    connections++;
    socket.on("close", () => { connections--; });
    socket.on("error", () => {});
    socket.on("end", () => socket.end());
    socket.resume();
    const accept = createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: " + accept + "\r\n\r\n");
    const payload = Buffer.from("저장하기");
    socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
  });
  await new Promise<void>((ready) => dev.listen(0, "127.0.0.1", ready));
  const port = (dev.address() as AddressInfo).port;
  let allowed = false;
  const server = await startServer({
    dist, origin, phoneToken, hostToken: "synthetic-host", stateDir: info.outputPath("state"),
    allowedPortsOf: async () => allowed ? [port] : [], bridgeOf: async () => "ws://127.0.0.1:1",
  });
  socketBase = "ws://127.0.0.1:" + server.port;
  try {
    // The sandbox has an opaque origin. Chromium refuses a direct loopback WebSocket
    // there, so join the browser to the test server through the same fixture as HTTP.
    await page.routeWebSocket(url => url.origin === socketBase && url.pathname.endsWith("/hmr"), client => {
      const relay = new WebSocket(client.url());
      relay.onmessage = ({ data }) => client.send(data);
      relay.onclose = () => { void client.close(); };
      relay.onerror = () => { void client.close(); };
      client.onClose(() => relay.close());
    });
    let stops = 0;
    await page.route(url => url.origin === origin && /^\/(?:api\/preview|preview)\//.test(url.pathname), async route => {
      const url = new URL(route.request().url());
      url.port = String(server.port);
      const response = await route.fetch({ url: url.href });
      if (url.pathname === "/api/preview/stop" && response.ok()) stops++;
      await route.fulfill({ response });
    });
    const phone = ["wire.js", "phone.js"].map(file => readFileSync(join("remote", file), "utf8")).join("\n");
    await page.getByTestId("composer").fill("기존 초안");
    await page.evaluate(async ({ port, phone, phoneToken }) => {
      class StandInRelay {
        readyState = 1;
        close() {}
        send() {}
        addEventListener() {}
      }
      const shell: Record<string, unknown> = {
        __OMHER_RELAY__: "ws://127.0.0.1:1/relay", __OMHER_PHONE_TOKEN__: phoneToken, open: window.open.bind(window),
      };
      new Function("window", "WebSocket", phone)(shell, StandInRelay);
      Object.assign(window, { __TAURI_INTERNALS__: shell.__TAURI_INTERNALS__ });
      const { openPreview } = await import("/src/preview/state.ts" as string);
      openPreview(port, "Local dev");
    }, { port, phone, phoneToken });
    await expect(page.getByTestId("preview-error")).toBeVisible();
    expect(loads).toBe(0);
    allowed = true;
    await page.getByTestId("preview-reload").tap();
    const iframe = page.getByTestId("preview-iframe");
    const button = iframe.contentFrame().locator("#sample");
    await expect(iframe).toHaveAttribute("sandbox", "allow-scripts allow-forms allow-popups");
    await expect(button).toHaveText("저장하기");
    await expect.poll(() => connections).toBe(1);
    const design = page.getByTestId("preview-design-toggle");
    await expect(design).toBeEnabled();
    await design.tap();
    await expect(iframe.contentFrame().locator("html")).toHaveCSS("cursor", "crosshair");
    await button.tap();
    await expect(page.getByTestId("preview-pick-bar")).toBeVisible();
    await expect(button).toHaveText("저장하기");
    await page.getByTestId("preview-close").tap();
    await expect.poll(() => connections).toBe(0);
    await expect.poll(() => stops).toBe(1);
    await expect(page.getByTestId("design-element-chip")).toHaveCount(1);
    await expect(page.getByTestId("composer")).toHaveValue("기존 초안");
    await expect(page.getByTestId("bubble-user").filter({ hasText: "기존 초안" })).toHaveCount(0);
    expect(pageErrors).toEqual([]);
  } finally {
    await server.close();
    dev.closeAllConnections();
    dev.close();
  }
});

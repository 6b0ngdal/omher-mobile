import { expect, test, type Page } from "@playwright/test";

async function openRooms(page: Page, narrow = true, list: "loaded" | "empty" | "failed" = "loaded") {
  const calls: { op: string; room_id: string; text?: string; attachments?: unknown[]; notes?: string }[] = [];
  const rooms = (list === "loaded" ? ["one", "two"] : []).map(room_id => ({ room_id, name: "Team " + room_id, members: ["kami", "default"], disbanded: false }));
  let hold = "";
  let release: ((ok: boolean) => void) | null = null;
  await page.routeWebSocket(/127\.0\.0\.1/, ws => {
    const server = ws.connectToServer();
    ws.onMessage(raw => {
      const q = JSON.parse(String(raw));
      if (!q.op?.startsWith("rooms.")) return server.send(raw);
      calls.push(q);
      const reply = (result: unknown) => ws.send(JSON.stringify({ id: q.id, ok: true, result }));
      if (q.op === "rooms.list" && list === "failed") {
        return ws.send(JSON.stringify({ id: q.id, ok: false, error: { code: "unavailable", message: "no room list" } }));
      }
      if (q.op === "rooms.list") return reply({ rooms });
      if (q.op === "rooms.state") return reply({ ...rooms.find(r => r.room_id === q.room_id), driver_status: "idle", change_events: true });
      if (q.op === "rooms.log") return reply({ events: [], latest_seq: 0 });
      const result = () => {
        if (q.op === "rooms.send") return reply({ accepted: true, driver_started: false });
        if (q.op === "rooms.create") {
          const created = { room_id: "new", members: q.members, name: q.name, disbanded: false };
          rooms.push(created);
          return reply(created);
        }
        if (q.op === "rooms.context") return reply({ ...q });
        if (q.op === "rooms.attachUpload") return reply({ attachment_id: q.name, kind: "file", name: q.name, mime: q.mime, size_bytes: 4 });
        throw Error(q.op);
      };
      if (hold === q.op) {
        hold = "";
        release = ok => ok ? result() : ws.send(JSON.stringify({
          id: q.id, ok: false, error: { code: "room_unconfirmed", message: "delivery unknown" },
        }));
      } else result();
    });
  });
  const switchTo = async (id: string) => {
    if (narrow) await page.getByTestId("menu").click();
    await page.getByTestId("side-room-" + id).click();
    if (narrow) await expect(page.getByTestId("menu")).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("room-msg-input")).toBeVisible();
    await expect(page.locator(".rm-chat-title")).toContainText("Team " + id);
  };
  if (narrow) await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await expect(page.getByTestId("bot-kami")).toBeAttached();
  if (list !== "loaded") {
    if (narrow) await page.getByTestId("menu").click();
    await page.getByRole("button", { name: "Multi-Bot Rooms", exact: true }).click();
  } else await switchTo("one");
  return {
    switchTo,
    input: page.getByTestId("room-msg-input"),
    select: (names: string[]) => page.locator('.rm-composer input[type="file"]').setInputFiles(
      names.map(name => ({ name, buffer: Buffer.from("data"), mimeType: "text/plain" }))),
    calls: (op: string) => calls.filter(c => c.op === "rooms." + op),
    hold: (op: string) => { hold = "rooms." + op; },
    wait: () => expect.poll(() => !!release).toBe(true),
    deliver(ok: boolean) {
      if (!release) throw Error("not pending");
      release(ok);
      release = null;
    },
  };
}

test("a draft and its pending upload stay with the original room through navigation", async ({ page }) => {
  const f = await openRooms(page);
  const menu = await page.getByTestId("menu").boundingBox();
  const back = await page.getByTestId("page-back").boundingBox();
  expect(back!.x).toBeGreaterThanOrEqual(menu!.x + menu!.width);
  await f.input.fill("첫 대화");
  f.hold("attachUpload");
  await f.select(["first.txt"]);
  await f.wait();
  await f.switchTo("two");
  await expect.soft(f.input).toHaveValue("");
  await f.input.fill("둘째");
  f.deliver(true);
  await f.switchTo("one");
  await expect(f.input).toHaveValue("첫 대화");
  await expect(page.locator(".rm-att-chip.staged > span")).toHaveText("first.txt");
  if (process.env.OMHER_SHOTS) await page.screenshot({ animations: "disabled", path: process.env.OMHER_SHOTS + "/room-one.png" });
  await f.switchTo("two");
  await expect(f.input).toHaveValue("둘째");
  await expect(page.locator(".rm-att-chip.staged")).toHaveCount(0);
  await page.getByTestId("room-send-btn").click();
  await expect.poll(() => f.calls("send")).toHaveLength(1);
  expect(f.calls("send")[0]).toMatchObject({ room_id: "two", text: "둘째" });
  expect(f.calls("send")[0].attachments).toBeUndefined();
});

test("a late failed send retains the earlier message and the new draft, without automatic resubmission", async ({ page }) => {
  const f = await openRooms(page, false);
  await f.input.fill("earlier");
  f.hold("send");
  await page.getByTestId("room-send-btn").click();
  await f.wait();
  await f.input.fill("next");
  f.deliver(false);
  await expect(page.getByTestId("room-recover")).toContainText("earlier");
  await expect(f.input).toHaveValue("next");
  await f.switchTo("two");
  await expect(page.getByTestId("room-recover")).toHaveCount(0);
  await f.switchTo("one");
  await expect(f.input).toHaveValue("next");
  await f.input.clear();
  await page.getByTestId("room-recover-edit").click();
  await expect(f.input).toHaveValue("earlier");
  expect(f.calls("send")).toHaveLength(1);
});

test("validates the complete file selection and the UTF-8 byte limit before any room change", async ({ page }) => {
  const f = await openRooms(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await f.select(Array.from({ length: 9 }, (_, i) => i + ".txt"));
  await expect(page.getByTestId("room-files-error")).toBeVisible();
  expect(f.calls("attachUpload")).toHaveLength(0);
  await page.getByTestId("room-settings-btn").click();
  const notes = page.getByTestId("room-notes-input");
  await notes.fill("가".repeat(1366));
  expect(await page.locator(".rm-set-pop").evaluate(el => {
    const b = el.getBoundingClientRect();
    return b.x >= 0 && b.right <= innerWidth && b.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
  })).toBe(true);
  await expect(page.getByTestId("room-settings-save")).toBeDisabled();
  await expect(page.getByTestId("room-notes-count")).toContainText("4098");
  if (process.env.OMHER_SHOTS) await page.screenshot({ animations: "disabled", path: process.env.OMHER_SHOTS + "/room-settings.png" });
  await expect(page.getByTestId("room-notes-count")).toBeInViewport();
  await expect(page.getByTestId("room-settings-save")).toBeInViewport();
  await page.setViewportSize({ width: 568, height: 280 });
  await notes.focus();
  await expect(page.getByTestId("room-settings-save")).toBeInViewport();
  expect(f.calls("context")).toHaveLength(0);
  const fitting = "가".repeat(1365) + "!";
  await notes.fill(fitting);
  await page.getByTestId("room-settings-save").click();
  await expect.poll(() => f.calls("context").length).toBe(1);
  expect(f.calls("context")[0].notes).toEqual(fitting);
});

test.describe("phone composer", () => {
  test.use({ hasTouch: true });
  test("a failed initial room list still shows the error without a create form", async ({ page }) => {
    await openRooms(page, true, "failed");
    await expect(page.getByTestId("rooms-page").getByRole("alert")).toContainText("no room list");
    await expect(page.getByTestId("room-create-card")).toHaveCount(0);
    await expect(page.getByTestId("room-new-toggle")).toBeVisible();
  });

  test("the implicit create form keeps the first message through validation and a failed create", async ({ page }) => {
    const f = await openRooms(page);
    await page.evaluate(async () => {
      const { getStore } = await import("/src/state/store.ts" as string);
      getStore().actions.openRooms(null, { create: false });
    });
    const name = page.getByTestId("room-name-input");
    const alert = page.getByTestId("rooms-page").getByRole("alert");
    await name.fill("가".repeat(81));
    await f.input.fill("첫 메시지");
    await page.getByTestId("room-create-btn").click();
    await expect(alert).toContainText("80 characters");
    expect(f.calls("create")).toHaveLength(0);
    if (process.env.OMHER_SHOTS) await page.screenshot({ animations: "disabled", path: process.env.OMHER_SHOTS + "/room-name-error.png" });
    await expect(f.input).toHaveValue("첫 메시지");
    await name.fill("Team new");
    f.hold("create");
    await page.getByTestId("room-send-btn").click();
    await f.wait();
    f.deliver(false);
    await expect(alert).toContainText("Delivery unconfirmed");
    await expect(name).toHaveValue("Team new");
    await expect(f.input).toHaveValue("첫 메시지");
    expect(f.calls("create")).toHaveLength(1);
    expect(f.calls("send")).toHaveLength(0);
  });

  test("touch Enter starts a new line and creating the first room sends once", async ({ page }) => {
    const f = await openRooms(page, true, "empty");
    await page.getByTestId("room-name-input").fill("Team new");
    await f.input.fill("안녕");
    await f.input.press("Enter");
    await expect(f.input).toHaveValue("안녕\n");
    expect(f.calls("create")).toHaveLength(0);
    await f.input.pressSequentially("team");
    f.hold("create");
    await page.getByTestId("room-send-btn").click();
    await f.wait();
    await expect(f.input).not.toBeEditable();
    f.deliver(true);
    await expect.poll(() => f.calls("send")).toMatchObject([{ room_id: "new", text: "안녕\nteam" }]);
    await expect(f.input).toHaveValue("");
    expect(f.calls("create")).toHaveLength(1);
  });
});

test("supports a complete batch of eight small files and rejects an oversized total up front", async ({ page }) => {
  const f = await openRooms(page);
  const names = Array.from({ length: 8 }, (_, i) => i + ".txt");
  await page.locator('.rm-composer input[type="file"]').setInputFiles(names.slice(0, 6).map(name =>
    ({ name, buffer: Buffer.alloc(4 * 1024 * 1024), mimeType: "text/plain" })));
  await expect(page.getByTestId("room-files-error")).toBeVisible();
  expect(f.calls("attachUpload")).toHaveLength(0);
  await f.select(names);
  await expect(page.getByTestId("room-send-btn")).toBeEnabled();
  await page.getByTestId("room-send-btn").click();
  await expect.poll(() => f.calls("send")[0]?.attachments).toMatchObject(names.map(name => ({ name })));
});

import { rmSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import type { PushPrefs } from "../src/settings/PushSettings";

async function openSettings(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await page.getByTestId("menu").click();
  await page.getByTestId("nav-settings").click();
  await expect(page.getByTestId("push-health-row")).toBeVisible();
  await expect(page.getByTestId("push-kinds-row")).toBeVisible();
}

test.describe("mobile closed-app push settings", () => {
  test("recovers from denied permission, failed registration and a rejected test push", async ({ page, context }) => {
    await context.grantPermissions([]);
    await page.addInitScript(() => {
      localStorage.setItem("omher.onboarded", "1");
      (window as unknown as { __OMHER_RELAY__?: string }).__OMHER_RELAY__ = "wss://omher.example/relay?token=test";
      const prefs = {
        enabled: true,
        lang: "ko",
        kinds: { permission: true, question: true, done: true, error: false },
        mutedTargets: [],
        // A phone can still receive a full URL from an older server.
        webhooks: [{ id: "legacy", kind: "discord", enabled: true, url: "https://hooks.example.com/services/test" }],
      };
      let registrationAttempts = 0;
      let tests = 0;
      let local = false;
      let details = false;
      let deviceRevision = "first";
      const health = () => ({
        local, registered: local, details, deviceRevision, vapidOk: true, vapidError: null,
        publicKey: "B" + "A".repeat(86), subscriptionCount: local ? 2 : 1, retiredCount: 0, openAsks: 0, recentDeliveries: [],
      });
      (window as unknown as { __OMHER_PUSH__?: unknown }).__OMHER_PUSH__ = {
        supported: () => true,
        health: async () => ({ health: health(), prefs }),
        test: async () => {
          if (++tests === 1) throw Object.assign(new Error(), { status: 502, code: "no_delivery" });
          return { ok: true, health: health() };
        },
        focus: async () => ({ ok: true }),
        setDeviceDetails: async (show: boolean, revision: string) => {
          if (revision !== deviceRevision || !local) throw Error("stale");
          details = show;
          deviceRevision += "!";
          return { ok: true };
        },
        subscribe: async () => {
          if (++registrationAttempts === 1) throw new Error("offline");
          local = true;
          return { ok: true, count: 2 };
        },
        unsubscribe: async () => {
          local = false;
          return { ok: true, count: 1 };
        },
      };
    });

    await openSettings(page);
    await expect(page.getByTestId("push-channel-list")).toContainText("https://hooks.example.com");
    await expect(page.getByTestId("push-channel-list")).not.toContainText("/services/test");
    const error = page.getByTestId("push-status-err");
    const note = page.getByTestId("push-status-note");
    await page.getByTestId("push-subscribe").click();
    await expect(error).toContainText("Allow notifications");
    await context.grantPermissions(["notifications"]);
    // Incognito Chromium reports Notification.permission as denied even after granting the permission.
    await page.evaluate(() => { Object.defineProperty(Notification, "permission", { value: "granted" }); });
    await page.getByTestId("push-subscribe").click();
    await expect(error).toContainText("Couldn’t confirm the change");
    await expect(note).toHaveCount(0);
    await expect(page.getByTestId("push-unsubscribe")).toHaveCount(0);
    await page.getByTestId("push-subscribe").click();
    await expect(note).toContainText("Push alerts enabled on this device");
    await expect(note).toBeVisible();
    await expect(error).toHaveCount(0);
    await expect(page.getByTestId("push-unsubscribe")).toBeVisible();
    const details = page.getByTestId("push-details");
    await expect(details).toHaveAttribute("aria-checked", "false");
    await details.click();
    await expect(details).toHaveAttribute("aria-checked", "true");
    await details.click();
    await expect(details).toHaveAttribute("aria-checked", "false");
    await page.getByTestId("push-test").click();
    await expect(error).toContainText("No service accepted the test");
    await expect(note).toHaveCount(0);
    await page.getByTestId("push-test").click();
    await expect(note).toContainText("At least one service accepted the test");
    await expect(error).toHaveCount(0);
    await page.getByTestId("push-unsubscribe").click();
    await expect(page.getByTestId("push-unsubscribe")).toHaveCount(0);
    await expect(note).toContainText("Push subscription removed");
  });

  test("edits alert kinds and channels with only the saved channel origin on the phone", async ({ page }, info) => {
    const { createPushService } = await import("../remote/push.mjs" as string);
    const stateDir = info.outputPath("push");
    const sent: { url: string; chat: string }[] = [];
    const push = createPushService({
      stateDir,
      transport: async (url: string, { body }: { body: string }) => {
        sent.push({ url, chat: JSON.parse(body).chat_id });
        return { status: 201 };
      },
    });
    try {
      await page.exposeFunction("readPush", () => ({ prefs: push.getPrefs(), health: push.getHealth() }));
      await page.exposeFunction("savePush", (patch: Partial<PushPrefs>) => push.setPrefs(patch));
      await page.exposeFunction("testPush", async () => ({
        ok: (await push.sendTestPush()).delivered > 0, health: push.getHealth(),
      }));
      await page.addInitScript(() => {
        const api = window as unknown as Record<string, unknown>;
        api.__OMHER_RELAY__ = "wss://omher.example/relay";
        api.__OMHER_PUSH__ = {
          supported: () => true, focus: async () => ({ ok: true }),
          health: api.readPush, savePrefs: api.savePush, test: api.testPush,
        };
      });
      await openSettings(page);
      const kind = page.getByTestId("push-channel-kind");
      const url = page.getByTestId("push-channel-url");
      const chat = page.getByTestId("push-channel-chatid");
      const list = page.getByTestId("push-channel-list");
      const first = { url: "https://hooks.example.com/services/test?key=hidden", chat: "recipient" };
      await kind.selectOption("telegram");
      await expect(url).toHaveAttribute("type", "password");
      await expect(chat).toHaveAttribute("type", "password");
      await url.fill(first.url);
      await chat.fill(first.chat);
      await page.getByTestId("push-channel-add").click();
      await expect(list).toContainText("telegram · https://hooks.example.com");
      await expect(list).not.toContainText(/services|hidden|recipient/);
      await expect(url).toHaveValue("");
      await expect(chat).toHaveValue("");
      expect(push.getPrefs().webhooks).toEqual([
        { id: expect.any(String), enabled: true, kind: "telegram", origin: "https://hooks.example.com" },
      ]);
      await page.getByTestId("push-kind-permission").click();
      await expect(page.getByTestId("push-kind-permission")).toHaveAttribute("aria-checked", "false");
      await page.getByTestId("push-kind-error").click();
      await expect(page.getByTestId("push-kind-error")).toHaveAttribute("aria-checked", "true");
      expect(push.getPrefs().kinds).toEqual({ permission: false, question: true, done: true, error: true });

      await kind.selectOption("discord");
      await url.fill("https://another.example/second");
      await page.getByTestId("push-channel-add").click();
      const second = list.getByRole("listitem").filter({ hasText: "https://another.example" });
      await second.getByRole("button").click();
      await expect(second).toHaveCount(0);
      await expect(list).toContainText("telegram · https://hooks.example.com");
      await page.getByTestId("push-test").click();
      await expect(page.getByTestId("push-status-note")).toContainText("At least one service accepted");
      expect(sent).toEqual([first]);
      for (const viewport of [{ width: 390, height: 844 }, { width: 412, height: 915 }]) {
        await page.setViewportSize(viewport);
        await expect(page.getByTestId("push-health-row")).toBeVisible();
        expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
      }
    } finally {
      push.close();
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("desktop viewport (>=700px) without remote relay leaves Settings untouched", async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem("omher.onboarded", "1");
    });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto("/", { waitUntil: "domcontentloaded" });
    await page.getByTestId("nav-settings").click();
    await expect(page.getByTestId("settings-view")).toBeVisible();
    await expect(page.getByTestId("push-health-row")).toHaveCount(0);
  });
});

test("a bot opened from a phone notification takes precedence over a restored full panel", async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __OMHER_RELAY__: "wss://omher.example/relay" });
    localStorage.setItem("omher.resume", JSON.stringify({
      v: 1, at: Date.now(), bot: "friren", view: "chat", session: null,
      panelOpen: true, panelTab: "details", runsFull: true, runId: null, drafts: {}, sessions: [],
    }));
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/?omherBot=friren");
  await expect(page.getByTestId("bot-friren")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("window")).not.toHaveClass(/panel-open/);
  await expect(page.getByTestId("composer")).toBeVisible();
  expect(new URL(page.url()).search).toBe("");
});

test("a stale phone notification cannot select a new session with the same page-local id", async ({ page }) => {
  await page.addInitScript(() => {
    Object.assign(window, { __OMHER_RELAY__: "wss://omher.example/relay" });
    localStorage.setItem("omher.resume", JSON.stringify({
      v: 1, at: Date.now(), bot: "kami", view: "chat", session: null,
      panelOpen: false, panelTab: "details", runsFull: false, runId: null, drafts: {},
      sessions: [{ id: "s1", agent: "claude", linkId: "abcdef2345", cwd: "/tmp/example", running: false, view: "terminal", open: "terminal", startedAt: 1 }],
    }));
  });
  await page.goto("/?omherSession=s1");
  await expect(page.getByTestId("session-s1")).toBeAttached();
  const afterClick = await page.evaluate(async () => {
    const { getStore } = await import("/src/state/store.ts" as string);
    const store = getStore();
    await store.resumed;
    navigator.serviceWorker.dispatchEvent(new MessageEvent("message", {
      data: { type: "omher:notification-click", session: "s1" },
    }));
    await import("/src/sessions/sessions.ts" as string);
    return store.getState().ui.view;
  });
  expect(afterClick).toBe("chat");
  await expect(page.getByRole("status").filter({ hasText: "That conversation is no longer available" })).toBeVisible();
  await expect(page.getByTestId("bot-kami")).toHaveAttribute("aria-current", "true");
  await expect(page.getByTestId("composer")).toBeVisible();
  await page.evaluate(() => {
    navigator.serviceWorker.dispatchEvent(new MessageEvent("message", {
      data: { type: "omher:notification-click", session: "abcdef2345" },
    }));
  });
  await expect(page.getByTestId("session-s1").locator(".ss-open")).toHaveAttribute("aria-current", "true");
});

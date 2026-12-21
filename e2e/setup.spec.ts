// First run without Hermes: the setup screen, its Install button, the streamed output, the retry after.
// `window.__OMHER_GATE__` stands in for the Tauri shell: it reports Hermes missing and plays a scripted
// installer run. The page never names the command; the stand-in records what the page asked for.
import { expect, test, type Page } from "@playwright/test";
import { mock } from "./mock-call";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const SHOTS = process.env.OMHER_SHOTS;
const CMD = "curl -fsSL https://raw.githubusercontent.com/rlaope/oh-my-hermes/main/install.sh | OMH_WITH_DESKTOP=0 sh -s -- omher";

type Plan = { exit: number; lines: string[]; hold?: boolean; reject?: string };

test.use({ colorScheme: "dark" });

test.beforeEach(async () => {
  await mock("mock.reset");
});

async function stub(page: Page, ...plans: Plan[]) {
  await page.addInitScript(
    ({ plans, cmd }) => {
      const w = window as unknown as Record<string, unknown>;
      const calls: string[] = [];
      let installed = false;
      w.__gateCalls = calls;
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text: string) => { w.__copiedCommand = text; } },
      });
      w.__OMHER_GATE__ = {
        status: async () => {
          calls.push("status");
          return installed
            ? { state: "ready" }
            : { state: "failed", error: "Hermes not found: install Hermes Agent first", missing: "hermes" };
        },
        retry: async () => {
          calls.push("retry");
        },
        installCommand: async () => cmd,
        install: async (onEvent: (e: unknown) => void) => {
          calls.push("install");
          const plan = plans.shift();
          if (!plan) throw new Error("Unexpected installer run");
          for (const text of plan.lines) {
            onEvent({ kind: "line", text });
            await new Promise((r) => setTimeout(r, 15));
          }
          if (plan.hold) await new Promise<void>((resolve) => { w.__finishInstall = resolve; });
          onEvent({ kind: "exit", code: plan.exit });
          if (plan.reject) throw plan.reject;
          if (plan.exit === 0) installed = true;
          return plan.exit;
        },
      };
    },
    { plans, cmd: CMD },
  );
}

const RUN = [
  "OMH installer",
  "[note] omher: found neither Hermes nor OMH. Installing Hermes first, then OMH, 'omh setup', and the omher app.",
  "[note] omher: OMH_WITH_DESKTOP=0, so the omher app is not installed.",
  "[hermes] Install Hermes Agent with its official installer (non-interactive)",
  "  Cloning hermes-agent …",
  "  Downloading Python 3.12 …",
  "[ok] Hermes Agent",
  "[1/5] Create isolated Python environment at ~/.local/share/omh/venv",
  "[ok] done",
  "[2/5] Install OMH package",
];

test("Hermes missing: the setup screen shows what Install runs, streams it, and opens the app after", async ({ page }) => {
  await stub(page, { exit: 0, lines: [...RUN, "[ok] done", "oh-my-hermes is installed."], hold: true });
  await page.goto("/");
  const screen = page.getByTestId("setup-screen");
  await expect(screen).toBeVisible();
  await expect(screen).toContainText("Hi. Let’s get your first bot ready.");
  // Install has focus on arrival, so Enter starts it; no step sends the person to a terminal
  await expect(page.getByTestId("setup-install")).toBeFocused();
  await expect(page.getByTestId("setup-note")).toHaveText("Installs Hermes and oh-my-hermes on this computer. Takes a few minutes.");
  await expect(screen).not.toContainText("hermes setup");
  // the command, the output and Check again sit under Details
  await expect(page.getByTestId("setup-command")).toHaveCount(0);
  await page.getByTestId("setup-details-toggle").click();
  await expect(page.getByTestId("setup-command")).toHaveText(CMD);
  await expect(page.getByTestId("bridge-retry")).toBeVisible();
  // the command is copyable as the exact ASCII string the shell runs, and the pipe starts its own line
  const shown = await page.getByTestId("setup-command").innerText();
  await page.getByTestId("setup-copy").click();
  await expect(page.getByTestId("setup-copy")).toHaveText("Copied");
  const copied = await page.evaluate(() => (window as unknown as { __copiedCommand: string }).__copiedCommand);
  expect(copied).toBe(CMD);
  expect(copied).toMatch(/^[\x20-\x7e]+$/);
  expect(copied).toContain("| ");
  expect(shown.split("\n").some((l) => l.trimStart().startsWith("|"))).toBe(true);

  await page.getByTestId("setup-install").click();
  await expect(page.getByTestId("setup-install")).toBeDisabled();
  await expect(page.getByTestId("setup-install")).toHaveText("Installing…");
  await expect(page.getByTestId("setup-log")).toContainText("[ok] Hermes Agent");
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: join(SHOTS, "setup-running-dark.png") });
  }

  await page.waitForFunction(() => "__finishInstall" in window);
  await page.evaluate(() => (window as unknown as { __finishInstall(): void }).__finishInstall());
  // Exit 0: the gate polls again, the shell says ready, and the app replaces the screen.
  await expect(page.getByTestId("setup-screen")).toHaveCount(0, { timeout: 5000 });
  await expect(page.getByTestId("bot-kami")).toBeVisible();
  const calls = await page.evaluate(() => (window as unknown as { __gateCalls: string[] }).__gateCalls);
  expect(calls.filter((c) => c === "install")).toHaveLength(1);
});

const retryPlan = { exit: 0, lines: ["[ok] Installed on retry"] };

async function retryInstall(page: Page) {
  await page.getByTestId("setup-install").click();
  await expect(page.getByTestId("setup-screen")).toHaveCount(0);
  await expect(page.getByTestId("bot-kami")).toBeVisible();
  const calls = await page.evaluate(() => (window as unknown as { __gateCalls: string[] }).__gateCalls);
  expect(calls.filter((op) => op === "install")).toHaveLength(2);
}

test("a failed install says so and Try again completes setup", async ({ page }) => {
  await stub(page, { exit: 1, lines: [...RUN, "[failed] Install OMH package", "  ERROR: could not reach github.com"] }, retryPlan);
  await page.goto("/");
  await page.getByTestId("setup-install").press("Enter");
  // no known cause in the output: the exit code, and Details for the rest
  await expect(page.getByTestId("setup-failed")).toHaveText("Install stopped (code 1). Details shows why.");
  await expect(page.getByTestId("setup-failed")).toHaveAttribute("data-kind", "unknown");
  await expect(page.getByTestId("setup-install")).toHaveText("Try again");
  await expect(page.getByTestId("setup-install")).toBeEnabled();
  await expect(page.getByTestId("setup-install")).toBeFocused();
  await expect(page.getByTestId("setup-head")).toHaveText("Install didn’t finish");
  await expect(page.getByTestId("setup-note")).toHaveCount(0);
  await page.getByTestId("setup-details-toggle").click();
  await expect(page.getByTestId("setup-log")).toContainText("could not reach github.com");
  // error lines in the danger colour, done lines muted, both at 12px like the Copy button
  const look = await page.evaluate(() => {
    const css = (sel: string) => {
      const el = [...document.querySelectorAll<HTMLElement>(".gate-line")].find((e) => e.textContent?.includes(sel))!;
      const st = getComputedStyle(el);
      return { color: st.color, size: st.fontSize };
    };
    const probe = (v: string) => {
      const d = document.createElement("div");
      d.style.color = `var(${v})`;
      document.body.append(d);
      const c = getComputedStyle(d).color;
      d.remove();
      return c;
    };
    return {
      failed: css("[failed] Install OMH package"),
      error: css("ERROR: could not reach"),
      ok: css("[ok] Hermes Agent"),
      plain: css("Cloning hermes-agent"),
      danger: probe("--danger"),
      muted: probe("--muted"),
      copy: getComputedStyle(document.querySelector("[data-testid=setup-copy]")!).fontSize,
    };
  });
  expect(look.failed.color).toBe(look.danger);
  expect(look.error.color).toBe(look.danger);
  expect(look.ok.color).toBe(look.muted);
  expect(look.plain.color).not.toBe(look.danger);
  expect(look.plain.color).not.toBe(look.muted);
  for (const size of [look.failed.size, look.ok.size, look.copy]) expect(size).toBe("12px");
  if (SHOTS) {
    mkdirSync(SHOTS, { recursive: true });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.screenshot({ path: join(SHOTS, "setup-failed-dark.png"), animations: "disabled" });
  }
  await retryInstall(page);
});

test("exit 0 with Hermes still missing is an error, not the setup screen again", async ({ page }) => {
  await stub(page, {
    exit: 0,
    lines: [...RUN, "[ok] done"],
    reject: "Install finished but Hermes was not found. The output above shows where the installer put it.",
  }, retryPlan);
  await page.goto("/");
  await page.getByTestId("setup-install").click();
  await expect(page.getByTestId("setup-failed")).toHaveText(/^Install finished but Hermes was not found/);
  await expect(page.getByTestId("setup-head")).toHaveText("Install didn’t finish");
  await expect(page.getByTestId("setup-install")).toHaveText("Try again");
  await expect(page.getByTestId("setup-install")).toBeFocused();
  await page.getByTestId("setup-details-toggle").click();
  await expect(page.getByTestId("setup-log")).toContainText("[ok] done");
  await retryInstall(page);
});

test.describe("phone setup", () => {
  test.use({ isMobile: true, hasTouch: true });

  for (const width of [320, 390]) {
    test(`the command and SSH fields fit at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 568 });
      await stub(page);
      await page.addInitScript(() => Object.assign(window, { __OMHER_RELAY__: "wss://omher.example/relay" }));
      await page.goto("/");
      await page.getByTestId("setup-details-toggle").tap();
      const command = page.getByTestId("setup-command");
      await expect(command).toHaveText(CMD);
      await page.evaluate(() => document.fonts.ready);
      // The code box can fit even when an unbreakable URL paints outside it.
      expect.soft(await command.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const box = el.getBoundingClientRect();
        return Array.from(range.getClientRects()).every((r) => r.left >= box.left - 1 && r.right <= box.right + 1);
      })).toBe(true);
      const checkFit = async (ids: string[]) => {
        for (const id of ids) {
          const box = await page.getByTestId(id).boundingBox();
          expect(box, id).not.toBeNull();
          expect.soft(box!.x, id).toBeGreaterThanOrEqual(0);
          expect.soft(box!.x + box!.width, id).toBeLessThanOrEqual(width);
          expect.soft(box!.height, id).toBeGreaterThanOrEqual(44);
        }
      };
      await checkFit(["setup-install", "setup-details-toggle", "setup-copy", "gate-choice-remote", "bridge-retry"]);
      await page.getByTestId("setup-copy").tap();
      await expect(page.getByTestId("setup-copy")).toHaveText("Copied");
      expect(await page.evaluate(() => (window as unknown as { __copiedCommand: string }).__copiedCommand)).toBe(CMD);
      await page.getByTestId("gate-choice-remote").tap();
      await expect(page.getByTestId("remote-host")).toBeVisible();
      await checkFit(["remote-host", "remote-port", "remote-label", "remote-check", "gate-choice-install"]);
      await page.getByTestId("gate-choice-install").tap();
      await expect(page.getByTestId("setup-install")).toBeVisible();
    });
  }
});

for (const theme of ["dark", "light"] as const) {
  test(`setup screen before Install (${theme})`, async ({ page }) => {
    await stub(page, { exit: 0, lines: [] });
    await page.emulateMedia({ colorScheme: theme });
    await page.goto("/");
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByTestId("setup-details-toggle").click();
    await expect(page.getByTestId("setup-command")).toBeVisible();
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `setup-${theme}.png`) });
    }
  });
}

test("any other bridge failure keeps the plain Retry screen", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __OMHER_GATE__: unknown; __retries: number };
    w.__retries = 0;
    w.__OMHER_GATE__ = {
      status: async () => w.__retries ? { state: "ready" } : { state: "failed", error: "the bridge exited before it was ready: ImportError" },
      retry: async () => { w.__retries++; },
      installCommand: async () => "",
      install: async () => 0,
    };
  });
  await page.goto("/");
  await expect(page.getByTestId("bridge-error")).toContainText("ImportError");
  await expect(page.getByTestId("setup-screen")).toHaveCount(0);
  await expect(page.getByTestId("setup-install")).toHaveCount(0);
  await page.getByTestId("bridge-retry").click();
  await expect(page.getByTestId("bridge-error")).toHaveCount(0);
  await expect(page.getByTestId("bot-kami")).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __retries: number }).__retries)).toBe(1);
});

test("a bot with no model yet says where to pick one in the first chat screen", async ({ page }) => {
  // what a Hermes installed from the setup screen looks like: no model chosen
  await mock("chat.set_model", { bot: "default", model: "" });
  try {
    await page.goto("/");
    await page.getByTestId("bot-default").click();
    await expect(page.getByTestId("chat-no-model")).toHaveText(
      "Hermes has no model yet. Pick one from the model menu at the top right to start.",
    );
    await expect(page.getByTestId("model-label")).toHaveText("Pick a model");
    await expect(page.getByTestId("timeline")).not.toContainText("hermes setup");
    // a bot with a model shows no such line
    await page.getByTestId("bot-kami").click();
    await expect(page.getByTestId("chat-no-model")).toHaveCount(0);
  } finally {
    await mock("mock.reset");
  }
});

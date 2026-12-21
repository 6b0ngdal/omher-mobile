// The dev server does its first boot's work (pre-bundling dependencies when its cache is empty, then transforming the
// app's modules) on the first page load, and Playwright starts the first test as soon as the port accepts connections.
// On a fresh server under load that first load took 37 s (ledger V-L8), so whichever test ran first lost its 30 s
// budget before its own first step. Boot the app once here, before any test, and leave the mock bridge as it starts.
import { chromium, type FullConfig } from "@playwright/test";
import { mock } from "./term-find-helpers";

export default async function globalSetup(config: FullConfig) {
  const { baseURL, storageState } = config.projects[0].use;
  const browser = await chromium.launch();
  try {
    const ctx = await browser.newContext({ baseURL, storageState, viewport: { width: 390, height: 844 } });
    const page = await ctx.newPage();
    // a bound for the server's one-off work, not a test's: past it the run stops here with the reason, before any test
    await page.goto("/", { timeout: 180_000 });
    await page.locator('[data-testid="bot-kami"][aria-current="true"]').waitFor({ state: "attached", timeout: 180_000 });
  } finally {
    await browser.close();
  }
  await mock("mock.reset");
}

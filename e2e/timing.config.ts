import { defineConfig } from "@playwright/test";

const copyOnly = process.env.OMHER_TIMING_COPY_ONLY === "1";
// No Vite, developer storage, real relay or global warm-up.
export default defineConfig({
  testDir: ".",
  testMatch: "phone-latency.spec.ts",
  outputDir: copyOnly ? "../.omo/timing-private/copy-results" : "../.omo/timing-private/results",
  grep: copyOnly ? /injected|practice copy/ : undefined,
  timeout: 90 * 60_000,
  workers: 1,
  retries: 0,
  use: {
    launchOptions: { args: [
      "--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--proxy-server=http://127.0.0.1:16359", "--proxy-bypass-list=127.0.0.1",
    ] },
  },
  webServer: copyOnly ? undefined : {
    command: "node mock-bridge.mjs --port 16353",
    port: 16353,
    reuseExistingServer: false,
  },
});

import { resolve } from "node:path";
import base from "../../../playwright.config.ts";

// Rehearsals must not trigger a package install, even in a relocated checkout.
if (!base.webServer[1].command.startsWith("node node_modules/vite/bin/vite.js ")) throw new TypeError("unexpected web launcher");
export default {
  ...base,
  testDir: resolve(base.testDir),
  globalSetup: resolve(base.globalSetup),
  outputDir: resolve(process.env.TMPDIR, "welcome-results"),
  webServer: base.webServer.map(server => ({ ...server, cwd: process.cwd() })),
};

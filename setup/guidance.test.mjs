import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { accessGuide } from "./connect/access.mjs";
import { privateGuide } from "./connect/private.mjs";

test("packaged setup guides and standalone cards use English, independent of app locales", () => {
  for (const guide of [accessGuide, privateGuide]) {
    for (const value of Object.values(guide)) assert.doesNotMatch(value, /\p{Script=Hangul}/u);
  }
  for (const dir of ["handoff", "progress"]) {
    const files = ["card.html", "card.js", "index.mjs"];
    if (dir === "progress") files.push("terminal.mjs");
    for (const file of files) {
      const source = readFileSync(new URL(`./${dir}/${file}`, import.meta.url), "utf8");
      if (file === "card.html") assert.match(source, /<html lang="en">/);
      assert.doesNotMatch(source, /\p{Script=Hangul}/u, `${dir}/${file}`);
    }
  }
});
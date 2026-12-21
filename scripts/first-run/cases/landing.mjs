import { readFileSync } from "node:fs";
import { join } from "node:path";
import { page } from "../landing.mjs";
import { copy } from "../landing-client.mjs";

export function validSample(value) {
  const links = value.match(/https?:\/\/\S+/gi);
  return links?.length === 1 && links[0] === "https://omher.invalid" &&
    /^[^.!?。！？\r\n]+\.$/u.test(value.replace(links[0], "")) &&
    value.includes("Bongdal Pocket") && /Without installing anything/.test(value);
}

export function closed(text) {
  return !/\.invalid|landing-client|data-kind=|<form\b|<iframe\b|<a\s[^>]*href=["'](?:https?:|\/\/)/i.test(text);
}

export async function run({ root, mode }) {
  if (mode !== "fixture") return { status: "unverified", checks: 1 };
  const checks = [];
  for (const path of ["docs/start/story.js", "docs/start/start.css", "docs/start/README.md",
    "docs/images/start/jeju-en.svg", "docs/images/start/mobile.svg",
    "docs/images/start/paste.svg", "docs/images/start/tool.svg"]) {
    checks.push(closed(readFileSync(join(root, path), "utf8")));
  }
  for (const lang of ["en"]) {
    for (const readme of [true, false]) {
      const source = page(root, lang, { readme });
      checks.push(closed(source), readme ? !source.split("\n## ")[0].includes("```") : !source.includes("<textarea"));
    }
    for (const variant of [false, true]) {
      const options = { rehearsal: true, variant };
      const markdown = page(root, lang, { ...options, readme: true });
      const html = page(root, lang, options);
      const block = markdown.match(/```text\n([^`]+)\n```/)?.[1];
      const samples = [...html.matchAll(/<p class="sample" tabindex="0">([^<]+)<\/p>/g)].map(m => m[1]);
      checks.push(samples.length === 2, samples[1] === "https://omher.invalid",
        block === samples[0], !!block && validSample(block));
      for (const text of samples) {
        let captured;
        const clipboard = { writeText(value) { captured = value; } };
        checks.push(await copy(text, clipboard, () => { throw new Error("unexpected selection"); }) === "copied",
          captured === text);
        let selected = 0;
        const denied = { writeText() { return Promise.reject(new Error("denied")); } };
        checks.push(await copy(text, denied, () => selected++) === "manual", selected === 1);
      }
    }
  }
  return { status: checks.every(Boolean) ? "pass" : "fail", checks: checks.length };
}

import { readFileSync } from "node:fs";
import { join } from "node:path";

// Only the loopback rehearsal imports this file. No production URL, override or install route.
export const address = "https://omher.invalid";
export function request(lang = "en") {
  if (lang === "en") return `Without installing anything, explain how to prepare the latest stable OMHER Mobile from ${address} on this PC, preserve my work and guide me to a first phone reply.`;
  throw new RangeError("Unsupported language");
}

function replaceOnce(source, pattern, replacement) {
  const parts = source.split(pattern);
  if (parts.length !== 2) throw new Error("Missing or ambiguous rehearsal slot");
  return parts.join(replacement);
}

function controls(lang, value, id, label) {
  return `<section data-kind="${id}">
    <button hidden class="primary">${label}</button>
    <p role="status">Press and hold to copy all the text below.</p>
    <div class="hint" ${id === "address" ? "hidden" : ""}>
      <img width="48" height="48" alt="" src="../images/start/paste.svg">
      Press and hold in the practice field below, or paste with Ctrl+V.
    </div>
    <details open>
      <summary>Select manually</summary>
      <p class="sample" tabindex="0">${value}</p>
    </details>
  </section>`;
}

function practice(lang) {
  return `<p class="note">Practice only · Nothing installed or sent.</p>
    ${controls(lang, request(lang), "request", "Copy setup request")}
    <label for="chat">Practice pasting</label>
    <textarea id="chat" rows="2" autocomplete="off" spellcheck="false"></textarea>
    <p id="result" role="status"></p>`;
}

function alternatives(lang) {
  return `<details>
    <summary>Continue on your PC</summary>
    <p>This practice address won't open. Sharing is previewed here only.</p>
    ${controls(lang, address, "address", "Copy address")}
    <details><summary>Preview sharing</summary>
      <p>Note for my PC · Not sent: ${address}</p>
    </details>
  </details>
  <details>
    <summary>I don't have an AI tool</summary>
    <p>Practice tool only. No official installer verified. Don't download anything. Check fees and file access first.</p>
    <img class="tools" width="288" height="88" src="../images/start/tool.svg" alt="">
    <p>1. Verify the source. 2. Install on the PC. 3. Open a new chat. For now open only the practice field.</p>
    <a href="#chat">Open practice chat</a>
    <details><summary>Other tools</summary>
      <p>Read-only AI? Reuse the same request in a tool with local file access. Keep the example in the practice field.</p>
      <a href="#chat">Practice with the same request</a>
    </details>
  </details>`;
}

export function page(root, lang = "en", { rehearsal = false, variant = false, readme = false } = {}) {
  if (lang !== "en") throw new RangeError("Unsupported language");
  const file = readme ? "README.md" : "docs/start/index.html";
  let source = readFileSync(join(root, file), "utf8");
  if (!rehearsal) return source;
  if (variant) {
    const title = "Continue your PC work on your phone, wherever you are";
    source = readme ? replaceOnce(source, /^# .+$/m, `# ${title}`) : replaceOnce(source, /<h1>.*?<\/h1>/, `<h1>${title}</h1>`);
  }
  if (readme) {
    const intro = "**Practice only · Copy setup request** · For the PC's AI chat. Do not send.";
    return replaceOnce(source.split("\n## ")[0], /^\*\*Copy setup request is on hold\..+$/m,
      `${intro}\n\n\`\`\`text\n${request(lang)}\n\`\`\``);
  }
  source = replaceOnce(source, /<section class="hold">[\s\S]*?<\/section>/, practice(lang));
  source = replaceOnce(source, /<details>\s*<summary>Continue on your PC[\s\S]*?<\/details>\s*<details>[\s\S]*?<\/details>/, alternatives(lang));
  return replaceOnce(source, "</head>", `<script type="module" src="/landing-client.mjs"></script></head>`);
}

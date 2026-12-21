import { createServer } from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import Markdown from "react-markdown";
import gfm from "remark-gfm";
import { page } from "./landing.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const assets = new Map([
  ["/LICENSE", "text/plain"],
  ["/docs/start/story.js", "text/javascript"],
  ["/docs/start/start.css", "text/css"],
  ["/docs/images/start/jeju-en.svg", "image/svg+xml"],
  ["/docs/images/start/mobile.svg", "image/svg+xml"],
  ["/docs/images/start/paste.svg", "image/svg+xml"],
  ["/docs/images/start/tool.svg", "image/svg+xml"],
]);

const guides = new Set([
  "docs/start/README", "docs/host-support", "INSTALL-AGENT", "SECURITY", "CHANGELOG", "DESIGN",
  "docs/OMHER-BOUNDARY", "docs/omher/api", "docs/omher/harness-identification", "docs/omher-linux", "THIRD_PARTY_NOTICES",
].map(stem => `/${stem}.md`));

// Local Markdown rendering, not GitHub chrome or its native copy widget.
function render(lang, text) {
  // Give local guide fragments real targets in the rehearsal renderer.
  const counts = new Map();
  const heading = ({ node, children }) => {
    const label = n => n.value ?? n.children.map(label).join("");
    const slug = label(node).toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, "").trim().replace(/\s+/g, "-");
    const index = counts.get(slug) ?? 0;
    counts.set(slug, index + 1);
    return createElement(node.tagName, { id: index ? `${slug}-${index}` : slug }, children);
  };
  const components = { h2: heading, h3: heading };
  // Support the README's centered intro without enabling arbitrary HTML.
  const markdown = source => renderToStaticMarkup(createElement(Markdown, { remarkPlugins: [gfm], components }, source));
  const intro = text.match(/^<div align="center">\n([\s\S]*?)\n<\/div>\n/);
  const body = intro ? `<div align="center">${markdown(intro[1])}</div>${markdown(text.slice(intro[0].length))}` : markdown(text);
  return `<!doctype html><html lang="${lang}"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>:root{color-scheme:light dark}body{max-width:920px;margin:auto;padding:16px;font:16px/1.5 system-ui;overflow-wrap:anywhere}
    img{max-width:100%}pre,table{display:block;overflow:auto}h1{font-size:28px;line-height:1.28}
    div[align=center] h1{font-size:20px}div[align=center] p{margin:12px auto;max-width:600px}
    pre:has(.language-text){white-space:pre-wrap;user-select:all}</style><body>${body}</body></html>`;
}

function content(url, rehearsal) {
  const path = url.pathname;
  if (assets.has(path)) return [assets.get(path), readFileSync(join(root, path))];
  if (rehearsal && path === "/landing-client.mjs") {
    return ["text/javascript", readFileSync(new URL("./landing-client.mjs", import.meta.url))];
  }
  if (guides.has(path)) {
    return ["text/html", render("en", readFileSync(join(root, path), "utf8"))];
  }
  if (!["/README.md", "/docs/start/index.html"].includes(path)) return null;
  const readme = path.endsWith(".md");
  const text = page(root, "en", { readme, rehearsal, variant: url.searchParams.get("title") === "b" });
  return ["text/html", readme ? render("en", text) : text];
}

export async function serve(rehearsal) {
  const port = rehearsal ? 15852 : 15851;
  const origin = `http://127.0.0.1:${port}`;
  const server = createServer((req, res) => {
    if (req.method !== "GET" || req.headers.host !== `127.0.0.1:${port}` || !req.url.startsWith("/")) {
      res.writeHead(403).end();
      return;
    }
    const url = new URL(origin + req.url);
    const result = content(url, rehearsal);
    if (!result) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; form-action 'none'; frame-ancestors 'none'");
    if (url.searchParams.has("deny")) res.setHeader("Permissions-Policy", "clipboard-write=()");
    res.writeHead(200, { "Content-Type": `${result[0]}; charset=utf-8` }).end(result[1]);
  });
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  return { origin, close: () => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections();
  }) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const preview = await serve(true);
  console.log(`Local practice only: ${preview.origin}/docs/start/index.html`);
}

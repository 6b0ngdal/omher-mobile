import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

const widths = [390, 1440];
const origin = "https://omher.app";
const sameSet = (actual, expected) => {
  const wanted = new Set(expected);
  return actual.length === wanted.size && actual.every(value => wanted.delete(value));
};

// Keep trailing slashes and count duplicates. An embedded page can add coverage,
// never substitute for a missing sitemap entry or a missing viewport.
export function compareRoutes(expected, records) {
  const remaining = new Set(expected);
  const extra = [];
  const blocked = [];
  for (const { path, status, doc } of records) {
    if (!remaining.delete(path)) extra.push(path);
    if (status !== 200 || doc?.path !== path) blocked.push(path);
  }
  return { missing: [...remaining], extra, blocked };
}

export function validFrames({ w, frames }) {
  const height = w === 390 ? 844 : 900;
  return widths.includes(w) && frames.length === 3 && frames.every(({ f, box, bytes }, i) => {
    const [width, h, scroll, full] = box;
    return width === w && h === height && f === i / 2 && Number.isSafeInteger(bytes) && bytes > 0 &&
      Number.isFinite(full) && full >= h && Number.isFinite(scroll) && Math.abs(scroll - f * (full - h)) <= 1;
  });
}

function rows(text) {
  return text.split(/\r?\n/).filter(line => /^\s*\|.*\|\s*$/.test(line))
    .map(line => line.trim().slice(1, -1).split("|").map(cell => cell.trim()));
}

const filled = row => row.every(cell => /[\p{L}\p{N}]/u.test(cell));

// The old share list, the later body observation and the blocked redirect log
// have different orders. Join by share AND destination, never by position alone.
export function checkPosts({ intro, threads, redirects }) {
  const sources = rows(intro).filter(([url]) => url.startsWith("https://www.threads.com/share/"));
  const observed = rows(threads).filter(([id]) => /^\d+$/.test(id));
  const missing = [];
  const screens = {};
  for (let i = 0; i < 6; i++) {
    const [url, post] = sources[i] ?? [];
    const row = observed.find(([id]) => id === String(i + 1));
    const capture = redirects.find(item => item.url === url);
    const key = `T${i + 1}`;
    if (!url || !post || row?.length !== 9 || !filled(row) || row[1] !== url ||
        row[2].replaceAll("`", "") !== post || !capture?.relatedSiteScreens?.length ||
        capture.observed !== "unverified" || capture.responses[0] !== 302 || capture.requests[0]?.[3] !== url ||
        capture.requests[1]?.[3] !== `https://www.threads.com/${post.replace("/", "/post/")}`) {
      missing.push(key);
    } else {
      screens[key] = capture.relatedSiteScreens;
    }
  }
  if ([sources, observed, redirects].some(list => list.length !== 6) ||
      new Set(sources.map(([url]) => url)).size !== 6 || new Set(sources.map(row => row[1])).size !== 6) {
    missing.push("pair-count");
  }
  return { status: missing.length ? "unverified" : "pass", missing, screens, fullVideo: "unverified" };
}

export function changedSelection({ before, after }, from, to) {
  const index = before.selected.indexOf(from);
  return index >= 0 && !before.selected.includes(to) && after.selected[index] === to;
}

function checkActions(site, check) {
  const expected = ["chain-1440", "plans-390", "close-details-390"];
  for (const w of widths) {
    const action = key => site.actions.find(a => a.key === `${key}-${w}`);
    for (const key of ["windows", "ps1", "language", "bots", "friren", "thread", "spaces", "tasks"]) {
      expected.push(`${key}-${w}`);
    }
    const home = w === 390 ? "/ko/" : "/";
    const guide = action("windows");
    check(action("ps1")?.before.path === home && changedSelection(action("ps1"), "CURL", "PS1"), `tab:${w}`);
    check(guide?.before.path === `${home}guide/` && !guide.before.expanded.length &&
      guide.after.expanded.some(name => name.startsWith("Windows")), `guide:${w}`);
    const bots = action("bots"), bot = action("friren"), thread = action("thread");
    check(bots && changedSelection(bots, "All", "Bots") && !bots.after.selected.includes("All"), `bots:${w}`);
    check(bot && thread && bot.before.target === bots?.after.target && bot.before.target === "Message Kami" &&
      bot.after.target === "Message Friren" && thread.before.target === bot.after.target &&
      thread.after.target === "Message Kami" && changedSelection(thread, "Friren", "Docs link check"), `conversation:${w}`);
    const language = action("language");
    check(language && language.after.selected.some(item => !language.before.selected.includes(item)), `language:${w}`);
    check(action("spaces") && changedSelection(action("spaces"), "Bots", "Spaces") &&
      action("tasks")?.before.target && !action("tasks").after.target, `work:${w}`);
    for (const i of [0, 1, 2]) {
      const video = site.videos.find(v => v.key === `video-${i}-${w}`);
      check(video?.w === w && video.i === i && video.before.src === video.after.src &&
        video.after.t > video.before.t && !video.after.paused, `sample:${i}:${w}`);
    }
  }
  const close = site.actions.find(a => a.key === "close-details-390");
  const next = site.actions.find(a => a.key === "bots-390");
  check(close && next && close.after.selected.length < close.before.selected.length &&
    close.after.selected.join("\n") === next.before.selected.join("\n"), "preview-close");
  const chain = site.actions.find(a => a.key === "chain-1440");
  check(chain && !chain.before.expanded.length && chain.after.expanded.includes(chain.name), "chain");
  for (const [n, path] of site.paths.entries()) {
    if (!path.endsWith("/faq/")) continue;
    expected.push(`faq${n}-390`);
    for (const w of widths) {
      const menu = site.faqMenus.find(m => m.w === w && m.n === n);
      check(menu?.before.visibleLinks.length === (w === 390 ? 0 : 24) && menu.after.expanded === "true" &&
        new Set(menu.after.visibleLinks).size === 24, `faq:${n}:${w}`);
    }
  }
  check(sameSet(site.actions.map(a => a.key), expected), "action-set");
  for (const { key, before, after, sheet } of site.actions) {
    check(before.w === after.w && key.endsWith(`-${before.w}`) && before.path === after.path &&
      sheet === `site/${key}.jpg` && (!/^(bots|friren|thread|spaces|tasks|plans|close-details)-/.test(key) ||
      before.path === "/app-preview/"), `action:${key}`);
  }
}

function checkPages(site, routes, rendered, check) {
  const map = site.sitemap.paths;
  check(site.task === 17 && site.source === `${origin}/` && routes.length === 73 && rendered.length === routes.length &&
    routes.every(({ path, status }, n) => status === 200 && rendered[n].n === n &&
      rendered[n].path === path && site.paths[n] === path) && sameSet(map, routes.map(r => r.path)), "prior-map");
  const linked = new Set();
  for (const { doc } of site.records) {
    for (const href of [...doc.links, ...doc.header, ...doc.footer].map(pair => pair[1]).concat(doc.frames)) {
      const url = new URL(href);
      if (url.origin === origin) linked.add(url.pathname);
    }
  }
  check(sameSet(site.paths, [...linked]) && sameSet(site.sitemap.internal, [...linked]) &&
    sameSet(site.paths, [...map, "/app-preview/", "/docs/design-orchestration/baseline.html"]), "internal-links");
  check(site.records.length === site.paths.length * widths.length, "view-count");
  for (const w of widths) {
    const views = site.records.filter(view => view.w === w);
    const diff = compareRoutes(site.paths, views);
    for (const [kind, paths] of Object.entries(diff)) check(!paths.length, `${kind}:${w}:${paths.join(",")}`);
    for (const view of views) {
      const { n, path, requests, doc } = view;
      check(site.paths[n] === path && doc.title && doc.lang && requests[0][3] === origin + path &&
        requests[0][1] === "Document" && requests[0][2] === true &&
        (path === "/app-preview/" || doc.header.length) &&
        (path === "/app-preview/" || path.endsWith("/guide/") || doc.footer.length) &&
        requests.every(([method]) => method === "GET") && validFrames(view), `view:${n}:${w}`);
      if (doc.panels.length) {
        const panel = site.panels.find(p => p.w === w && p.n === n);
        check(panel?.result.open === doc.panels.length && panel.result.total === doc.panels.length &&
          panel.sheet === `site/opened-${n}-${w}.jpg`, `expanded:${n}:${w}`);
      }
    }
  }
  check(sameSet(site.sheets.map(s => s.path), site.paths) &&
    site.sheets.every(s => site.paths[s.n] === s.path && s.sheet === `site/ref-${s.n}.jpg`), "page-sheets");
}

function checkDocuments(documents, screens, count, check) {
  const incomplete = new Set();
  const mappings = documents.map(text => {
    const entries = rows(text).filter(([key]) => /^[ST]\d+$/.test(key));
    for (const key of Object.keys(screens)) {
      const row = entries.find(entry => entry[0] === key);
      if (row?.length !== 7 || !filled(row)) incomplete.add(key);
    }
    check(sameSet(entries.map(row => row[0]), ["S1", "S2", "S3", "S4", "S5", "S6", "S7",
      ...Object.keys(screens)]) && entries.every(row => filled(row) && row.length === (row[0][0] === "S" ? 6 : 7)), "scene-rows");
    const mapping = Object.fromEntries(entries.map(([key, ids]) => [key, ids.split(",").map(Number)]));
    const pages = entries.filter(([key]) => key.startsWith("S")).flatMap(([key]) => mapping[key]);
    check(sameSet(pages, Array.from({ length: count }, (_, n) => n)), "scene-coverage");
    for (const [key, ids] of Object.entries(screens)) check(sameSet(mapping[key] ?? [], ids), key);
    return mapping;
  });
  return [...incomplete];
}

export function matchesAsset(bytes, [size, digest]) {
  return bytes.length === size && createHash("sha256").update(bytes).digest("hex") === digest;
}

// Read only the local observation bundle. Its manifests never supply absolute
// paths, and an unavailable bundle must not turn into a synthetic success.
export function auditReference({ root, evidenceDir }) {
  let checks = 0;
  const issues = [];
  const check = (ok, label) => {
    checks++;
    if (!ok) issues.push(label);
  };
  const result = status => ({ status, checks, issues, live: "unverified", fullVideo: "unverified",
    productAfter: "unverified" });
  const load = (base, name) => {
    const file = join(base, name);
    if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(name) || name.split("/").includes("..") ||
        realpathSync(file) !== file || !lstatSync(file).isFile()) throw new TypeError("invalid input");
    return readFileSync(file);
  };
  const prior = join(root, ".omo/evidence/first-run-190417");
  const ref = join(evidenceDir, "reference");
  try {
    const site = JSON.parse(load(ref, "site.json"));
    const posts = checkPosts({ intro: load(prior, "threads-intro.ko.md").toString(),
      threads: load(ref, "threads.md").toString(), redirects: site.threads });
    check(posts.status === "pass", `posts:${posts.missing.join(",")}`);
    checkPages(site, JSON.parse(load(prior, "routes.json")), JSON.parse(load(prior, "rendered.json")), check);
    checkActions(site, check);
    const pictures = [...site.sheets, ...site.panels, ...site.actions, ...site.videos].map(row => row.sheet);
    check(sameSet(pictures, Object.keys(site.assets)), "picture-set");
    for (const name of pictures) check(matchesAsset(load(ref, name), site.assets[name]), name);
    const before = join(evidenceDir, "before");
    const index = JSON.parse(load(before, "index.json"));
    const photos = index.files.filter(item => item.file.endsWith(".png"));
    check(index.phase === "before" && photos.length === 124 && new Set(photos.map(p => p.file)).size === 124, "before-set");
    for (const { file, bytes, sha256 } of photos) check(matchesAsset(load(before, file), [bytes, sha256]), file);
    const documents = ["phone-journey.md"].map(name => load(root, `docs/design/${name}`).toString());
    const missing = checkDocuments(documents, posts.screens, site.paths.length, check);
    if (missing.length) issues.push(`post-rows:${missing.join(",")}`);
    return result(posts.missing.length || missing.length ? "unverified" : issues.length ? "fail" : "pass");
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof SyntaxError || error.code === "ENOENT" ||
          error.code === "ENOTDIR" || error.code === "EACCES")) throw error;
    check(false, "missing-or-invalid-input");
    return result("unverified");
  }
}

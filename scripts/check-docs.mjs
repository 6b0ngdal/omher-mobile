// Checks that every non-fixture Markdown document and start-guide asset in the repository
// is English-only (no translated companions, no Hangul in docs) and that all local links
// and heading anchors resolve to existing files in the working tree.
import { listCandidateFiles } from "./check-repo-hygiene.mjs";
import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const FIXTURE_RE = /^(?:bridge\/tests\/fixtures\/|e2e\/fixtures\/|src\/.*\/__fixtures__\/|tests\/fixtures\/)/;
const TRANSLATED_MD_RE = /\.[a-z]{2}(?:-[a-z]{2})?\.md$/i;
const FORBIDDEN_DOC_ASSETS = new Set(["docs/start/en.html", "docs/images/start/jeju.svg"]);
const START_ASSET_RE = /^(?:docs\/start\/.*\.(?:html|js|css)|docs\/images\/start\/.*\.svg)$/;
const HANGUL_RE = /[가-힣]/;
// Quoted Korean UI scope names preserved verbatim in upstream boundary rule 33.
const ALLOWED_QUOTED_UI_LABELS = new Map([
  ["docs/OMHER-BOUNDARY.md", new Set(["이 저장소", "나"])],
]);

function stripAllowedKoreanUiQuotes(rel, text) {
  const allowed = ALLOWED_QUOTED_UI_LABELS.get(rel);
  if (!allowed) return text;
  return text.replace(/"([^"\n]+)"/g, (match, inner) => (allowed.has(inner) ? '""' : match));
}

function stripCodeBlocks(markdown) {
  const out = [];
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (!inFence) out.push(line.replace(/`[^`]*`/g, ""));
  }
  return out.join("\n");
}

function headingAnchors(markdown) {
  const counts = new Map();
  const anchors = new Set();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (!m) continue;
    const base = m[1]
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      .replace(/[`*_~]/g, "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .trim()
      .replace(/\s+/g, "-");
    if (!base) continue;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    anchors.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return anchors;
}

export function checkDocs(root = DEFAULT_ROOT, { workingTree = true } = {}) {
  const allFiles = listCandidateFiles(root, { workingTree })
    .filter((rel) => lstatSync(resolve(root, rel), { throwIfNoEntry: false })?.isFile());
  const docs = allFiles.filter((p) => p.endsWith(".md") && !FIXTURE_RE.test(p));
  const startAssets = allFiles.filter((p) => START_ASSET_RE.test(p));
  const findings = [];
  const anchorCache = new Map();

  const anchorsFor = (rel) => {
    if (!anchorCache.has(rel)) {
      anchorCache.set(rel, headingAnchors(readFileSync(resolve(root, rel), "utf8")));
    }
    return anchorCache.get(rel);
  };

  for (const rel of allFiles) {
    if (FORBIDDEN_DOC_ASSETS.has(rel)) {
      findings.push(`${rel}: forbidden Korean or legacy start-guide asset`);
    }
  }

  for (const rel of startAssets) {
    if (FORBIDDEN_DOC_ASSETS.has(rel)) continue;
    const text = readFileSync(resolve(root, rel), "utf8");
    if (HANGUL_RE.test(text)) {
      findings.push(`${rel}: start-guide asset contains Hangul text`);
    }
    if (rel.endsWith(".html") || rel.endsWith(".css")) {
      const refs = /(?:href|src)=["']([^"']+)["']|url\(["']?([^"')]+)/g;
      for (const [, attr, url] of text.matchAll(refs)) {
        const rawTarget = (attr ?? url ?? "").trim();
        if (!rawTarget || rawTarget.startsWith("#") || /^[a-z]+:/i.test(rawTarget)) continue;
        const targetPath = rawTarget.split(/[?#]/)[0];
        if (!targetPath) continue;
        const resolvedRel = posix.normalize(posix.join(posix.dirname(rel), decodeURIComponent(targetPath)));
        if (resolvedRel.startsWith("..") || !existsSync(resolve(root, resolvedRel))) {
          findings.push(`${rel}: broken local link ${rawTarget}`);
        }
      }
    }
  }

  for (const rel of docs) {
    if (TRANSLATED_MD_RE.test(rel)) {
      findings.push(`${rel}: translated Markdown documents are not allowed (English-only policy)`);
      continue;
    }
    const text = readFileSync(resolve(root, rel), "utf8");
    if (!text.trim()) {
      findings.push(`${rel}: document is empty`);
      continue;
    }
    const body = stripCodeBlocks(text);
    if (HANGUL_RE.test(stripAllowedKoreanUiQuotes(rel, body))) {
      findings.push(`${rel}: English-only document contains Hangul text`);
    }
    for (const [, rawTarget] of body.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g)) {
      const cleaned = rawTarget.replace(/^<|>$/g, "");
      if (!cleaned || /^[a-z][a-z0-9+.-]*:/i.test(cleaned)) continue;
      const hashIdx = cleaned.indexOf("#");
      const rawPath = (hashIdx >= 0 ? cleaned.slice(0, hashIdx) : cleaned).split("?")[0];
      const fragment = hashIdx >= 0 ? decodeURIComponent(cleaned.slice(hashIdx + 1)) : "";

      let targetRel = rel;
      if (rawPath) {
        if (rawPath.startsWith("/")) {
          findings.push(`${rel}: root-relative link is not portable (${cleaned})`);
          continue;
        }
        targetRel = posix.normalize(posix.join(posix.dirname(rel), decodeURIComponent(rawPath)));
        if (targetRel.startsWith("..")) {
          findings.push(`${rel}: link escapes repository (${cleaned})`);
          continue;
        }
        const abs = resolve(root, targetRel);
        if (!existsSync(abs)) {
          findings.push(`${rel}: broken local link ${cleaned}`);
          continue;
        }
        if (fragment && statSync(abs).isDirectory()) {
          findings.push(`${rel}: anchor on directory link ${cleaned}`);
          continue;
        }
      }
      if (fragment && targetRel.endsWith(".md")) {
        const anchors = anchorsFor(targetRel);
        if (!anchors.has(fragment.toLowerCase())) {
          findings.push(`${rel}: broken anchor ${cleaned}`);
        }
      }
    }
  }

  return { totalDocs: docs.length, totalStartAssets: startAssets.length, findings };
}

function main(argv) {
  const rootArg = argv.find((a) => a.startsWith("--root="))?.slice(7);
  const workingTree = !argv.includes("--tracked-only");
  const { totalDocs, totalStartAssets, findings } = checkDocs(
    rootArg ? resolve(rootArg) : DEFAULT_ROOT,
    { workingTree },
  );
  if (findings.length) {
    console.error(`docs check failed (${findings.length} issue(s) across ${totalDocs} doc(s)):`);
    for (const f of findings) console.error(`  ${f}`);
    return 1;
  }
  console.log(`docs check passed (${totalDocs} English-only Markdown doc(s), ${totalStartAssets} start asset(s))`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}

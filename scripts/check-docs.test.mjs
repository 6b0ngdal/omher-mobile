import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkDocs } from "./check-docs.mjs";

const dirs = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop(), { recursive: true, force: true });
});

function makeRepo(files) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "omher-docs-"));
  dirs.push(dir);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, body, "utf8");
  }
  execFileSync("git", ["add", "-A"], { cwd: dir });
  return dir;
}

describe("check-docs (English-only documentation policy)", () => {
  it("checks portable exports without reading dependencies or requiring Git", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "omher-docs-"));
    dirs.push(dir);
    mkdirSync(path.join(dir, "node_modules"));
    writeFileSync(path.join(dir, "node_modules/vendor.ko.md"), "vendor");
    writeFileSync(path.join(dir, "guide.ko.md"), "translation");
    expect(checkDocs(dir).findings).toEqual([
      "guide.ko.md: translated Markdown documents are not allowed (English-only policy)",
    ]);
  });

  it("passes on English-only Markdown and start assets while ignoring fixture trees and gitignored guides", () => {
    const dir = makeRepo({
      ".gitignore": "AGENTS.md\n",
      "README.md": "# Bongdal Pocket\n\nSee [Guide](docs/guide.md#getting-started) and [Start](docs/start/index.html).\n",
      "docs/guide.md": "# Guide\n\n## Getting started\n\nAll English with an inline Korean UI token `{name} 계정`.\n",
      "docs/OMHER-BOUNDARY.md": '# Boundary\n\nRule 33 keeps the "이 저장소" and "나" scope labels.\n',
      "docs/start/index.html": '<!doctype html><html lang="en"><img src="../images/start/jeju-en.svg"></html>\n',
      "docs/images/start/jeju-en.svg": "<svg><title>Jeju trip</title></svg>\n",
      "bridge/tests/fixtures/dag/note.md": "# 한글 픽스처\n[broken](missing.ko.md)\n",
    });
    writeFileSync(path.join(dir, "AGENTS.md"), "# 로컬 무시 문서\n");
    const res = checkDocs(dir);
    expect(res).toEqual({ totalDocs: 3, totalStartAssets: 2, findings: [] });
  });

  it("rejects tracked or untracked translated docs, Hangul prose, and legacy start assets", () => {
    const dir = makeRepo({
      "README.md": "# Title\n\nValid English.\n",
      "docs/guide.ko.md": "# 가이드\n",
      "docs/start/en.html": "<!doctype html><html lang=\"en\"></html>\n",
      "docs/images/start/jeju.svg": "<svg></svg>\n",
    });
    writeFileSync(path.join(dir, "docs/untracked.ko.md"), "# 미추적 번역\n");
    writeFileSync(path.join(dir, "docs/hangul.md"), "# Title\n\n한국어가 섞여 있습니다.\n");
    const res = checkDocs(dir);
    expect(res.findings).toEqual(
      expect.arrayContaining([
        "docs/guide.ko.md: translated Markdown documents are not allowed (English-only policy)",
        "docs/untracked.ko.md: translated Markdown documents are not allowed (English-only policy)",
        "docs/hangul.md: English-only document contains Hangul text",
        "docs/start/en.html: forbidden Korean or legacy start-guide asset",
        "docs/images/start/jeju.svg: forbidden Korean or legacy start-guide asset",
      ]),
    );
  });

  it("rejects stale links, broken anchors, and broken start-page asset links", () => {
    const dir = makeRepo({
      "README.md": "# Title\n\n[Old](README.ko.md) [Missing](#nope)\n",
      "docs/start/index.html": '<!doctype html><html lang="en"><a href="en.html">EN</a><img src="../images/start/jeju.svg"></html>\n',
    });
    const res = checkDocs(dir);
    expect(res.findings).toEqual(
      expect.arrayContaining([
        "README.md: broken local link README.ko.md",
        "README.md: broken anchor #nope",
        "docs/start/index.html: broken local link en.html",
        "docs/start/index.html: broken local link ../images/start/jeju.svg",
      ]),
    );
  });

  it("ignores deleted tracked files in the working tree", () => {
    const dir = makeRepo({
      "README.md": "# Title\n\nEnglish only.\n",
      "README.ko.md": "# 제목\n",
    });
    rmSync(path.join(dir, "README.ko.md"));
    expect(checkDocs(dir).findings).toEqual([]);
  });
});

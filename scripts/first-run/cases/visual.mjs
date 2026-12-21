import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

const heights = new Map([[320, 568], [360, 640], [390, 844], [412, 915], [430, 932],
  [699, 844], [700, 844], [768, 844], [1440, 900]]);

function* expected() {
  for (const theme of ["light", "dark"]) {
    for (const lang of ["ko", "en", "ja", "zh"]) {
      for (const [width, height] of heights) {
        for (const scale of [100, 150, 200]) {
          for (const scene of width < 700 ? ["start", "guide"] : ["desktop", "general"]) {
            yield { name: `${scene}-${width}-${lang}-${theme}-${scale}`, scene, width, height, theme, lang: lang === "zh" ? "zh-CN" : lang, scale };
          }
        }
      }
    }
    for (const scene of ["home", "drawer", "search", "runs", "files", "chat", "terminal", "settings", "notifications", "install"]) {
      for (const stage of ["open", "back", "reopen"]) {
        const zoom = scene === "install";
        yield { name: `${scene}-${stage}-${theme}`, scene, width: zoom ? 320 : 390, height: zoom ? 568 : 844, theme, lang: "ko" };
      }
    }
    for (const scene of ["approval", "denied", "empty", "error", "restored", "draft", "pending", "reply",
      "steps-open", "steps-reopen", "safe", "keyboard", "rotated", "edge", "wide", "return"]) {
      const [width, height] = scene.startsWith("steps") ? [320, 568] : ({
        rotated: [640, 360], edge: [699, 844], wide: [700, 844],
      })[scene] ?? [390, 844];
      yield { name: `${scene}-${theme}`, scene, width, height, theme, lang: "ko" };
    }
  }
}

function evidence(dir, file) {
  const path = join(dir, file);
  if (realpathSync(path) !== path || !lstatSync(path).isFile()) throw new Error("unsafe evidence");
  return readFileSync(path);
}

function measurements(dir) {
  const rows = new Map();
  for (const line of evidence(dir, "measurements.jsonl").toString().trimEnd().split("\n")) {
    const row = JSON.parse(line);
    if (rows.has(row.name)) throw new Error("duplicate measurement");
    rows.set(row.name, row);
  }
  return rows;
}

function image(dir, row) {
  const bytes = evidence(dir, `${row.name}.png`);
  return bytes.toString("hex", 0, 8) === "89504e470d0a1a0a" &&
    bytes.readUInt32BE(16) === row.width && bytes.readUInt32BE(20) === row.height &&
    createHash("sha256").update(bytes).digest("hex") === row.digest;
}

export function accepts(row, target, original) {
  const { scene, width, height, lang, theme, scale } = target;
  if (row.width !== width || row.height !== height || row.theme !== theme || row.lang !== lang ||
      row.narrow !== (width < 700) || row.overflow !== 0 || !Array.isArray(row.clips) || row.clips.length ||
      row.overlap !== 0 || ![row.left, row.top, row.bottom, row.right].every(Number.isFinite) ||
      row.right <= row.left || row.bottom <= row.top) return false;
  if (scale && width >= 700) return row.digest === original.digest && row.digest === row.control;
  if (scale) {
    if (row.font !== (scene === "start" ? 28 : 16) * scale / 100 || !(row.label > 0) ||
        !(row.touch >= 44) || !(row.headingContrast >= 3) || !(row.bodyContrast >= 4.5) ||
        row.top < 0 || row.bottom > height || row.bottom - row.top >= height / 2) return false;
    if (scene === "guide" && !(row.marker >= 18 * scale / 100)) return false;
    if (scene === "start" && (!(row.boundary >= 3) || !(row.buttonContrast >= 4.5))) return false;
  }
  if ((scene === "install" && !row.name.startsWith("install-back")) || scene.startsWith("steps")) {
    if (row.top < 0 || row.top >= height / 2) return false;
  }
  const inset = { safe: 34, keyboard: 310, rotated: 140, edge: 0, wide: 0, return: 0 }[scene];
  return inset === undefined || (row.top >= 0 && row.bottom <= height - inset && row.left >= 0 && row.right <= width);
}

// Q has no browser permission. Only consume completed local browser measurements.
export function run({ mode, evidenceDir }) {
  let checks = 1;
  if (mode !== "fixture") return { status: "unverified", checks };
  const dir = join(evidenceDir, "visual");
  if (!existsSync(join(dir, "after.log"))) return { status: "unverified", checks };
  try {
    const log = evidence(dir, "after.log").toString();
    if (!/^36 passed \(.+\)$/.test(log.trimEnd().split("\n").at(-1).trim())) {
      return { status: "fail", checks };
    }
    const after = join(dir, "after");
    const rows = measurements(after);
    for (const scene of ["desktop", "general"]) for (const theme of ["light", "dark"]) {
      for (const round of [1, 2, 3]) {
        const prefix = `${scene}-1440-${theme}-${round}`;
        const folder = join(after, "repeats");
        const first = evidence(folder, `${prefix}-on1.png`);
        const digest = createHash("sha256").update(first).digest("hex");
        for (const label of ["on1", "on2", "off1", "off2", "restored"]) {
          checks++;
          if (!image(folder, { name: `${prefix}-${label}`, width: 1440, height: 900, digest })) {
            return { status: "fail", checks };
          }
        }
      }
    }
    const before = new Map(["matrix-before", "journey-before"].map(key => [key, measurements(join(dir, key))]));
    for (const target of expected()) {
      const key = target.scale ? "matrix-before" : "journey-before";
      const original = before.get(key).get(target.name);
      const row = rows.get(target.name);
      checks++;
      if (!row || !original || !image(join(dir, key), original) || !image(after, row)) return { status: "fail", checks };
      let reference = original;
      if (target.scale && target.width >= 700) {
        reference = { ...row, name: `control-${row.name}`, digest: row.control };
        if (!image(after, reference)) return { status: "fail", checks };
      }
      if (!accepts(row, target, reference)) return { status: "fail", checks };
      rows.delete(target.name);
    }
    return { status: rows.size ? "fail" : "pass", checks };
  } catch {
    return { status: "fail", checks };
  }
}

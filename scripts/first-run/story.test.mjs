import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const { test } = await (process.env.VITEST ? import("vitest") : import("node:test"));
const script = readFileSync(new URL("../../docs/start/story.js", import.meta.url), "utf8");

function scene(lang) {
  let now = 0;
  let timer;
  const listeners = new Map();
  const on = (name, fn) => listeners.set(name, fn);
  const play = { textContent: "start", hidden: true, addEventListener: on };
  const details = { open: false, addEventListener: on };
  const rows = Array.from({ length: 3 }, () => ({
    setAttribute(name, value) { this[name] = value; },
    removeAttribute(name) { delete this[name]; },
  }));
  const nodes = { "#play": play, "figure details": details, "figure img": { addEventListener: on } };
  const document = {
    documentElement: { lang }, hidden: false, addEventListener: on,
    querySelector: key => nodes[key], querySelectorAll: () => rows,
  };
  runInNewContext(script, {
    document, performance: { now: () => now },
    setTimeout(fn, ms) { assert.equal(timer, undefined); return timer = { fn, at: now + ms }; },
    clearTimeout(id) { if (id === timer) timer = undefined; },
  });
  return {
    details, document, play, emit: event => listeners.get(event)(),
    current: () => rows.map(row => row["aria-current"] === "step"),
    tick(ms) {
      const target = now + ms;
      while (timer && timer.at <= target) {
        const { fn, at } = timer;
        timer = undefined;
        now = at;
        fn();
      }
      now = target;
    },
  };
}

for (const reason of ["click", "visibilitychange", "toggle"]) {
  test(`en: ${reason} keeps the remaining time on the last step`, () => {
    const s = scene("en");
    s.emit("click");
    s.tick(5200);
    assert.deepEqual(s.current(), [false, false, true]);
    if (reason === "toggle") s.details.open = false;
    if (reason === "visibilitychange") s.document.hidden = true;
    s.emit(reason);
    s.tick(60000);
    s.document.hidden = false;
    s.emit("visibilitychange");
    assert.match(s.play.textContent, /Resume/);
    s.emit("click");
    assert.equal(s.details.open, true);
    s.tick(1999);
    assert.deepEqual(s.current(), [false, false, true]);
    s.tick(1);
    assert.equal(s.play.textContent, "start");
    s.emit("click");
    assert.deepEqual(s.current(), [true, false, false]);
  });
}

test("a due timer cannot reopen a closed transcript before the toggle event arrives", () => {
  const s = scene("en");
  s.emit("click");
  s.details.open = false;
  s.tick(2400);
  assert.equal(s.details.open, false);
  s.emit("toggle");
  assert.match(s.play.textContent, /Resume/);
});

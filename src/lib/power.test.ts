import { describe, expect, it } from "vitest";
import { createEdges, createScreenLock, working, type WakeSentinel } from "./power";

describe("power busy edges", () => {
  it("sends busy once and idle only after the quiet spell", () => {
    const sent: boolean[] = [];
    const e = createEdges((b) => sent.push(b), 5_000);
    // agent prints for a while: one busy edge, however many readings
    for (let t = 0; t <= 20_000; t += 2_000) e.update(true, t);
    expect(sent).toEqual([true]);
    // a short pause between outputs is no edge
    e.update(false, 22_000);
    e.update(false, 24_000);
    e.update(true, 26_000);
    expect(sent).toEqual([true]);
    // it stops: idle once quiet for 5 s, and only once
    e.update(false, 28_000);
    e.update(false, 30_000);
    expect(sent).toEqual([true]);
    e.update(false, 33_000);
    expect(sent).toEqual([true, false]);
    for (let t = 35_000; t < 60_000; t += 2_000) e.update(false, t);
    expect(sent).toEqual([true, false]);
    e.update(true, 61_000);
    expect(sent).toEqual([true, false, true]);
  });

  it("idle readings with nothing sent send nothing; reset forgets", () => {
    const sent: boolean[] = [];
    const e = createEdges((b) => sent.push(b), 5_000);
    e.update(false, 0);
    e.update(false, 10_000);
    expect(sent).toEqual([]);
    e.update(true, 11_000);
    e.reset();
    e.update(true, 12_000);
    expect(sent).toEqual([true, true]);
  });
});

describe("what counts as work", () => {
  it("an agent that works (termActivity.ts flowing), or a bot turn", () => {
    expect(working([{ agent: true, running: true, busy: true }], false)).toBe(true);
    expect(working([{ agent: true, running: true, busy: false }], false)).toBe(false);
    expect(working([], true)).toBe(true);
    expect(working([], false)).toBe(false);
  });
  it("a plain shell working, or an ended program, is not", () => {
    expect(working([{ agent: false, running: true, busy: true }], false)).toBe(false);
    expect(working([{ agent: true, running: false, busy: true }], false)).toBe(false);
  });
});

// FE-8: the phone took the screen wake lock once at the busy edge; the browser lets go of it whenever the page is
// hidden and nothing took it again on the way back, so the screen went off mid-turn after a trip to another app.
describe("the phone's screen wake lock", () => {
  function phone() {
    const doc = new EventTarget() as EventTarget & { visibilityState: DocumentVisibilityState };
    doc.visibilityState = "visible";
    const taken: (WakeSentinel & { released: boolean; drop(): void })[] = [];
    const lock = {
      request: async () => {
        if (doc.visibilityState === "hidden") throw new Error("NotAllowedError");
        const on = new EventTarget();
        const s = {
          released: false,
          release: async () => void (s.released = true),
          addEventListener: (type: "release", f: () => void) => on.addEventListener(type, f),
          // the browser letting go by itself (page hidden)
          drop: () => {
            s.released = true;
            on.dispatchEvent(new Event("release"));
          },
        };
        taken.push(s);
        return s;
      },
    };
    const show = (v: DocumentVisibilityState) => {
      doc.visibilityState = v;
      doc.dispatchEvent(new Event("visibilitychange"));
    };
    return { lock, taken, show, screen: createScreenLock(lock, doc as unknown as Document) };
  }
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it("is taken again when the page shows while work goes on", async () => {
    const p = phone();
    p.screen.set(true);
    await tick();
    expect(p.taken).toHaveLength(1);
    p.show("hidden");
    p.taken[0].drop();
    expect(p.screen.held).toBe(false);
    p.show("visible");
    await tick();
    expect(p.taken).toHaveLength(2);
    expect(p.screen.held).toBe(true);
    // idle: let go, and a later show takes nothing
    p.screen.set(false);
    expect(p.taken[1].released).toBe(true);
    p.show("hidden");
    p.show("visible");
    await tick();
    expect(p.taken).toHaveLength(2);
  });

  it("a busy edge while hidden takes the lock once the page shows", async () => {
    const p = phone();
    p.show("hidden");
    p.screen.set(true);
    await tick();
    expect(p.taken).toHaveLength(0);
    p.show("visible");
    await tick();
    expect(p.screen.held).toBe(true);
  });

  it("lets go of a lock granted after the idle edge", async () => {
    const p = phone();
    p.screen.set(true);
    p.screen.set(false);
    await tick();
    expect(p.taken).toHaveLength(1);
    expect(p.taken[0].released).toBe(true);
    expect(p.screen.held).toBe(false);
  });
});

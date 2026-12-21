// The density probe (e2e/phone-density.spec.ts): how much of a screen's first viewport carries content, read from
// the rendered page.
//   text      visible characters per (font-size, line-height, letter-spacing, weight), with the selectors that give most
//   rows      repeated rows (3+ siblings of one shape): row height and the gap between rows
//   pads      padding of the main containers; bars: header, toolbar, tab row and composer heights
//   firstRowY the top of the first data row below the top bar
//   rowsVisible / linesVisible  rows and text lines wholly inside the first viewport and not covered
//   overflowX, small (hit areas under 44px), fields (fields under 16px), waste (where vertical space goes)
// Nothing here changes the page: it reads computed styles and boxes, and elementFromPoint for what a finger reaches.
import type { Page } from "@playwright/test";

const MOCK = Number(process.env.OMHER_MOCK_PORT || 5308);

/** Text whose value moves with the wall clock between runs (a message's hh:mm, an elapsed "2m 41s", "5m ago"): the
 *  mock stamps its data with its own clock, which starts anew each run. In the shot that text is drawn transparent in
 *  place (the layout stays as it is); in the metrics it is left out of the character counts, its lines still count. */
const MASK = [
  "[data-testid='bot-time']",
  "[data-testid='thread-time']",
  ".thread > .day",
  ".line-tm",
  ".nd-time",
  ".needs-age",
  ".pn-ts",
  ".pn-r",
  ".pn-s",
  ".tk-age",
  ".tk-dash-at",
  ".tk-dash-when",
  ".tk-dash-pr-l2",
  ".peer-hist-t",
  ".act-el",
  ".ac-live-elapsed",
  ".ew-ss .st",
  ".bp-row-st",
  "[data-testid='home-line']",
  "[data-testid='home-time']",
  "[data-testid='home-usage-updated']",
  ".hm-use-wn",
  ".hm-use-wp",
  "[data-testid='bubble-read']",
  "[data-testid='run-plan-time']",
  "[data-testid='run-status-line']",
  ".bv-card-l > span",
  ".bx-t",
  "[data-testid='term-age']",
  ".acc-sub",
].join(", ");

/** One request to the mock bridge, answered (the shape narrow-check's mockOp has). */
export async function mockOp(op: string, params: Record<string, unknown> = {}): Promise<unknown> {
  const ws = new WebSocket(`ws://127.0.0.1:${MOCK}/?token=e2e`);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = () => rej(new Error("mock websocket error"));
  });
  const reply = await new Promise<{ ok: boolean; result: unknown }>((res) => {
    ws.onmessage = (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id === "d1") res(msg);
    };
    ws.send(JSON.stringify({ id: "d1", op, ...params }));
  });
  ws.close();
  return reply.result;
}

/** No CSS transition and no finite animation running, three frames in a row (gives up after 4 s: an endless spinner). */
export async function settle(page: Page) {
  // the pointer off the page: no hover left on whatever slid under it (a run graph's node lights its paths on hover,
  // and the browser updates hover after a layout change only when it gets round to it)
  await page.mouse.move(-20, -20);
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  // every image decoded (a provider's logo drawn half-decoded is a different picture)
  await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode().catch(() => undefined))).then(() => undefined));
  await page
    .waitForFunction(
      (key) => {
        const w = window as unknown as Record<string, number>;
        const moving = document.getAnimations().some((a) => {
          if (a.playState !== "running") return false;
          const t = a.effect?.getComputedTiming();
          return a instanceof CSSTransition || (t != null && t.iterations !== Infinity);
        });
        w[key] = moving ? 0 : (w[key] ?? 0) + 1;
        return w[key] >= 3;
      },
      `__dense${Math.random().toString(36).slice(2)}`,
      { polling: "raf", timeout: 4000 },
    )
    .catch(() => undefined);
  await page.waitForTimeout(250);
}

export type Metrics = Awaited<ReturnType<typeof measure>>;

/** Everything measured on the page as it stands. `bottom`: where the first viewport ends (a soft keyboard's top). */
export function measure(page: Page, bottom?: number) {
  return page.evaluate(
    ({ MASK, bottom }) => {
      const W = innerWidth;
      const H = bottom ?? innerHeight;
      const css = (e: Element) => getComputedStyle(e);
      const px = (v: string) => parseFloat(v) || 0;
      const r1 = (n: number) => Math.round(n * 10) / 10;
      const ROOT = (e: Element) => e === document.documentElement || e === document.body || e.matches(".window");
      function one(e: Element): string {
        const id = e.getAttribute("data-testid");
        const cls = typeof e.className === "string" ? e.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
        return `${e.tagName.toLowerCase()}${cls.map((c) => "." + c).join("")}${id ? `[data-testid="${id}"]` : ""}`;
      }
      const path = (e: Element) => {
        const p = e.parentElement;
        return p && p !== document.body ? `${one(p)} > ${one(e)}` : one(e);
      };
      const skip = (e: Element) => !!e.closest("[inert], [aria-hidden='true'], script, style, noscript");
      const shown = (e: Element) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
      // what of a box survives every ancestor that clips it
      function clipBox(e: Element, r: { left: number; right: number; top: number; bottom: number }, self = false) {
        let { left, right, top, bottom } = r;
        for (let n = self ? e : e.parentElement; n && !ROOT(n); n = n.parentElement) {
          const cs = css(n);
          if (cs.overflowX === "visible" && cs.overflowY === "visible") continue;
          const b = n.getBoundingClientRect();
          if (cs.overflowX !== "visible") (left = Math.max(left, b.left)), (right = Math.min(right, b.right));
          if (cs.overflowY !== "visible") (top = Math.max(top, b.top)), (bottom = Math.min(bottom, b.bottom));
        }
        return { left, right, top, bottom };
      }
      // wholly inside the first viewport, not cut by a scroller, and on top at its centre (not under a scrim or header)
      const onTop = (e: Element, r: { left: number; right: number; top: number; bottom: number }) => {
        const x = Math.min(Math.max((r.left + r.right) / 2, 0), W - 1);
        const y = Math.min(Math.max((r.top + r.bottom) / 2, 0), H - 1);
        const t = document.elementFromPoint(x, y);
        return !!t && (t === e || e.contains(t) || t.contains(e));
      };
      const whole = (e: Element, r: DOMRect | { left: number; right: number; top: number; bottom: number; width: number; height: number }, self = false) => {
        if (r.width < 1 || r.height < 1) return false;
        if (r.top < -0.5 || r.bottom > H + 0.5 || r.left < -0.5 || r.right > W + 0.5) return false;
        const v = clipBox(e, r, self);
        if (v.bottom - v.top < r.height - 1 || v.right - v.left < r.width - 1) return false;
        return onTop(e, r);
      };
      const masked = (e: Element) => !!e.closest(MASK);

      // ---- text: characters and lines in the first viewport ----
      type Bucket = { fs: number; lh: number; ls: number; w: number; chars: number; by: Record<string, number> };
      const buckets = new Map<string, Bucket>();
      const fam: Record<string, number> = {};
      let chars = 0;
      let maskedNodes = 0;
      const lineKeys = new Set<string>();
      // Preserve the established fragment metric and independently count horizontal text bands.
      const textRuns: DOMRect[] = [];
      const lineHosts = new Map<Element, number>();
      // where each counted text node's last line in view ends (contentBottom, below)
      const lineEnds: { host: Element; bottom: number }[] = [];
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const range = document.createRange();
      for (let t = walker.nextNode(); t; t = walker.nextNode()) {
        const text = (t.textContent ?? "").replace(/\s+/g, "");
        if (!text) continue;
        const host = t.parentElement;
        if (!host || skip(host) || !shown(host)) continue;
        range.selectNodeContents(t);
        const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
        if (!rects.length) continue;
        const inView = rects.filter((r) => whole(host, r, true));
        if (!inView.length) continue;
        lineEnds.push({ host, bottom: Math.max(...inView.map((r) => r.bottom)) });
        for (const r of inView) {
          textRuns.push(r);
          const k = `${Math.round(r.top)}|${Math.round(r.bottom)}|${Math.round(r.left / 40)}|${path(host)}`;
          if (!lineKeys.has(k)) {
            lineKeys.add(k);
            lineHosts.set(host, (lineHosts.get(host) ?? 0) + 1);
          }
        }
        // characters: the share of the node's lines in view (a long paragraph cut by the fold counts what shows)
        const n = Math.round((text.length * inView.length) / rects.length);
        if (masked(host)) {
          maskedNodes++;
          continue;
        }
        const cs = css(host);
        const fs = px(cs.fontSize);
        const lh = cs.lineHeight === "normal" ? r1(fs * 1.2) : r1(px(cs.lineHeight));
        const ls = cs.letterSpacing === "normal" ? 0 : r1(px(cs.letterSpacing) * 100) / 100;
        const w = Number(cs.fontWeight) || 400;
        const key = `${fs}/${lh}/${ls}/${w}`;
        const b = buckets.get(key) ?? { fs, lh, ls, w, chars: 0, by: {} };
        b.chars += n;
        const sel = path(host);
        b.by[sel] = (b.by[sel] ?? 0) + n;
        buckets.set(key, b);
        const f = cs.fontFamily.split(",")[0].replace(/["']/g, "").trim();
        fam[f] = (fam[f] ?? 0) + n;
        chars += n;
      }
      const text = [...buckets.values()]
        .sort((a, b) => b.chars - a.chars)
        .map((b) => ({
          fs: b.fs,
          lh: b.lh,
          ratio: Math.round((b.lh / b.fs) * 100) / 100,
          ls: b.ls,
          w: b.w,
          chars: b.chars,
          share: Math.round((b.chars / Math.max(1, chars)) * 1000) / 10,
          top: Object.entries(b.by)
            .sort((x, y) => y[1] - x[1])
            .slice(0, 3)
            .map(([sel, n]) => ({ sel, chars: n })),
        }));

      // ---- bars: the top header and other fixed strips ----
      const BAR = "header, [data-testid='header'], .head, .brand, [class$='-head'], [class*='-head '], footer, [role='toolbar'], [role='tablist'], .composer, [data-testid='composer-bar'], .tabs";
      const bars: { sel: string; top: number; h: number }[] = [];
      const seenBar = new Set<Element>();
      for (const e of document.querySelectorAll(BAR)) {
        if (skip(e) || !shown(e) || seenBar.has(e)) continue;
        const r = e.getBoundingClientRect();
        if (r.height < 8 || r.width < W * 0.3 || r.bottom <= 0 || r.top >= H) continue;
        if (!onTop(e, r)) continue;
        seenBar.add(e);
        bars.push({ sel: path(e), top: r1(r.top), h: r1(r.height) });
      }
      bars.sort((a, b) => a.top - b.top);
      // the bottom of the bars at the top of the screen: data starts below it
      // (a chain: a bar from the top edge, and each bar that starts where the one above ends, a tab row under a header)
      let topBar = 0;
      for (const b of bars) if (b.top <= Math.max(6, topBar + 2) && b.top + b.h > topBar) topBar = b.top + b.h;
      topBar = r1(topBar);
      // the top of the content: the largest vertical scroller on screen, on top at its centre
      let contentTop: number | null = null;
      let best = 0;
      for (const e of document.body.querySelectorAll("*")) {
        if (skip(e) || !/auto|scroll/.test(css(e).overflowY)) continue;
        const h = e as HTMLElement;
        if (h.scrollHeight <= h.clientHeight + 1) continue;
        const r = e.getBoundingClientRect();
        const vis = { left: Math.max(r.left, 0), right: Math.min(r.right, W), top: Math.max(r.top, 0), bottom: Math.min(r.bottom, H) };
        const area = (vis.right - vis.left) * (vis.bottom - vis.top);
        if (area <= best || vis.right - vis.left < W * 0.5 || !onTop(e, vis)) continue;
        best = area;
        contentTop = r1(vis.top);
      }

      // ---- where the content ends: for a screen that shows all it has above the fold ----
      // the main scroller: of the boxes that scroll vertically, are at least half the viewport wide and a quarter of it
      // tall, and are on top at their centre (a field is not one), the largest whose content overflows; if none
      // overflows, the largest. contentFits: none overflows, so the screen shows all it holds without scrolling
      let main: HTMLElement | null = null;
      let mainArea = 0;
      let mainOver = false;
      for (const e of document.body.querySelectorAll("*")) {
        if (skip(e) || !shown(e) || e.matches("textarea, input, select") || !/auto|scroll/.test(css(e).overflowY)) continue;
        const r = e.getBoundingClientRect();
        const vis = { left: Math.max(r.left, 0), right: Math.min(r.right, W), top: Math.max(r.top, 0), bottom: Math.min(r.bottom, H) };
        const area = (vis.right - vis.left) * (vis.bottom - vis.top);
        if (vis.right - vis.left < W * 0.5 || vis.bottom - vis.top < H * 0.25 || !onTop(e, vis)) continue;
        const over = (e as HTMLElement).scrollHeight > (e as HTMLElement).clientHeight + 1;
        if (mainOver && !over) continue;
        if (over === mainOver && area <= mainArea) continue;
        mainArea = area;
        mainOver = over;
        main = e as HTMLElement;
      }
      const contentFits = main ? !mainOver : null;
      // contentBottom: the bottom of the lowest counted text line inside the main scroller (a line, not a box: a box
      // stretches to fill its pane, a line ends where the content does)
      let contentBottom: number | null = null;
      let contentBottomAt = "";
      if (main)
        for (const l of lineEnds)
          if (main.contains(l.host) && (contentBottom == null || l.bottom > contentBottom)) {
            contentBottom = l.bottom;
            contentBottomAt = `${path(main)} >> ${path(l.host)}`;
          }

      // ---- the terminal's grid (its text is drawn by xterm, in rows the walker above skips as aria-hidden) ----
      // rows: the row elements; columns: the screen's width over one cell, a cell measured on 40 W's in the rows' font
      let term: { rows: number; cols: number; rowH: number; cellW: number; screen: [number, number, number] } | null = null;
      const xs = document.querySelector('[data-testid="terminal"] .xterm-screen');
      const xr = document.querySelector('[data-testid="terminal"] .xterm-rows');
      if (xs && xr && shown(xs)) {
        const rowEls = [...xr.children] as HTMLElement[];
        const probe = document.createElement("span");
        probe.textContent = "W".repeat(40);
        probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre";
        xr.appendChild(probe);
        const cellW = probe.getBoundingClientRect().width / 40;
        probe.remove();
        const sr = xs.getBoundingClientRect();
        term = {
          rows: rowEls.length,
          cols: cellW > 0 ? Math.round(sr.width / cellW) : 0,
          rowH: rowEls.length ? r1(rowEls[0].getBoundingClientRect().height) : 0,
          cellW: r1(cellW * 100) / 100,
          screen: [r1(sr.width), r1(sr.height), r1(sr.top)],
        };
      }

      // ---- rows: 3+ siblings of one shape, wide enough to be a list's rows ----
      // a row's shape: its tag and its first class (a chat's user and bot rows are both "row")
      const sig = (e: Element) => `${e.tagName}.${typeof e.className === "string" ? (e.className.trim().split(/\s+/)[0] ?? "") : ""}`;
      type Group = { sel: string; n: number; rows: Element[]; h: number[]; gap: number[]; tops: number[] };
      const groups: Group[] = [];
      // runs of adjacent siblings of one shape (hidden or empty siblings between them do not break a run)
      for (const p of document.body.querySelectorAll("*")) {
        if (p.children.length < 3 || skip(p) || !shown(p)) continue;
        const runs: Element[][] = [];
        let cur: Element[] = [];
        let key = "";
        for (const c of p.children) {
          if (!shown(c) || c.getBoundingClientRect().height < 1) continue;
          const r = c.getBoundingClientRect();
          const k = r.height < 12 || r.width < Math.min(W * 0.4, 260) ? "" : sig(c);
          if (k && k === key) cur.push(c);
          else {
            if (cur.length >= 3) runs.push(cur);
            cur = k ? [c] : [];
            key = k;
          }
        }
        if (cur.length >= 3) runs.push(cur);
        for (const list of runs) {
          const rs = list.map((c) => c.getBoundingClientRect());
          // a column of rows: each below the one before
          if (rs.some((r, i) => i > 0 && r.top < rs[i - 1].bottom - 1)) continue;
          // shown now: a row in the viewport is on top where it shows (not a list under the drawer or the panel)
          const shownNow = list.some((c, i) => {
            const r = rs[i];
            const v = { left: Math.max(r.left, 0), right: Math.min(r.right, W), top: Math.max(r.top, 0), bottom: Math.min(r.bottom, H) };
            return v.right - v.left > 1 && v.bottom - v.top > 1 && onTop(c, v);
          });
          if (!shownNow) continue;
          groups.push({
            sel: path(list[0]),
            n: list.length,
            rows: list,
            h: rs.map((r) => r.height),
            gap: rs.slice(1).map((r, i) => r.top - rs[i].bottom),
            tops: rs.map((r) => r.top),
          });
        }
      }
      const med = (a: number[]) => {
        if (!a.length) return 0;
        const s = [...a].sort((x, y) => x - y);
        return r1(s[Math.floor(s.length / 2)]);
      };
      const isRow = new Set<Element>(groups.flatMap((g) => g.rows));
      // a leaf row holds no other row: what a list shows, one entry a row
      const leafRows = [...isRow].filter((e) => ![...e.querySelectorAll("*")].some((c) => isRow.has(c)));
      const visibleRow = (e: Element) => whole(e, e.getBoundingClientRect());
      const leafVisible = leafRows.filter(visibleRow);
      const rowStats = groups
        .map((g) => ({
          sel: g.sel,
          n: g.n,
          visible: g.rows.filter(visibleRow).length,
          h: med(g.h),
          gap: med(g.gap),
          first: r1(Math.min(...g.tops.filter((t) => t >= topBar - 1).concat([Infinity]))),
        }))
        .sort((a, b) => b.visible - a.visible || b.n - a.n)
        .slice(0, 10)
        .map((g) => ({ ...g, first: Number.isFinite(g.first) ? g.first : null }));
      // a list split into groups under headings (a settings page): a row of a leaf row's shape, in a container of the
      // shape that holds that row, is the list's row too, even alone in its group (Settings' Language), so the first row
      // is the list's first, as DESIGN.md defines firstRowY
      const kin = new Set(leafRows.map((e) => `${e.parentElement ? sig(e.parentElement) : ""}>${sig(e)}`));
      const firstRows = [...document.body.querySelectorAll("*")].filter((e) => {
        if (!e.parentElement || !kin.has(`${sig(e.parentElement)}>${sig(e)}`) || !shown(e)) return false;
        const r = e.getBoundingClientRect();
        return r.height >= 12 && r.width >= Math.min(W * 0.4, 260) && visibleRow(e);
      });
      const firstRowY = firstRows.length ? r1(Math.min(...firstRows.map((e) => e.getBoundingClientRect().top).filter((t) => t >= topBar - 1).concat([Infinity]))) : null;
      // the first text line below the top bar, for a screen with no list
      let firstTextY: number | null = null;
      for (const k of lineKeys) {
        const top = Number(k.split("|")[0]);
        if (top >= topBar - 1 && (firstTextY == null || top < firstTextY)) firstTextY = top;
      }

      // Adjacent inline wrappers share a band when their glyph boxes overlap by at least
      // half of the shorter run. A separate column at the same height is still one band.
      let textBands = 0;
      let band: DOMRect | null = null;
      for (const r of textRuns.sort((a, b) => a.top - b.top || a.left - b.left)) {
        if (!band || band.bottom - r.top < Math.min(r.height, band.height) / 2) {
          band = r;
          textBands++;
        } else if (r.height < band.height) {
          band = r;
        }
      }

      // ---- containers: padding of the large boxes ----
      const pads: { sel: string; pt: number; pr: number; pb: number; pl: number; gap: number }[] = [];
      for (const e of document.body.querySelectorAll("*")) {
        if (skip(e) || !shown(e)) continue;
        const r = e.getBoundingClientRect();
        if (r.width < W * 0.85 || r.height < H * 0.2 || r.bottom <= 0 || r.top >= H || r.left > 2) continue;
        const cs = css(e);
        const p = { pt: px(cs.paddingTop), pr: px(cs.paddingRight), pb: px(cs.paddingBottom), pl: px(cs.paddingLeft), gap: px(cs.rowGap) };
        if (!p.pt && !p.pr && !p.pb && !p.pl && !p.gap) continue;
        pads.push({ sel: path(e), ...p });
      }

      // ---- hit areas under 44px, in the first viewport, found by probing what a tap reaches ----
      const CONTROL = "button, a[href], [role='button'], [role='tab'], [role='switch'], [role='menuitem'], [role='option'], [role='checkbox'], [role='radio'], input:not([type='hidden']), select, textarea, summary";
      const reaches = (e: Element, x: number, y: number) => {
        if (x < 0 || y < 0 || x >= W || y >= H) return false;
        const t = document.elementFromPoint(x, y);
        return !!t && (e.contains(t) || (t.closest("label") as HTMLLabelElement | null)?.control === e);
      };
      const span = (e: Element, cx: number, cy: number, dx: number, dy: number) => {
        let n = 0;
        while (n < 30 && reaches(e, cx + dx * (n + 1), cy + dy * (n + 1))) n++;
        return n;
      };
      const small: { sel: string; label: string; w: number; h: number }[] = [];
      let controls = 0;
      for (const e of document.body.querySelectorAll(CONTROL)) {
        if (skip(e) || !shown(e)) continue;
        if (e.tagName === "A" && css(e).display === "inline") continue;
        const r = e.getBoundingClientRect();
        if (r.width < 1 || r.height < 1 || r.top < 0 || r.bottom > H || r.left < 0 || r.right > W) continue;
        const cx = (r.left + r.right) / 2;
        const cy = (r.top + r.bottom) / 2;
        if (!reaches(e, cx, cy)) continue;
        controls++;
        const w = span(e, cx, cy, 1, 0) + span(e, cx, cy, -1, 0) + 1;
        const h = span(e, cx, cy, 0, 1) + span(e, cx, cy, 0, -1) + 1;
        if (w < 43.5 || h < 43.5) small.push({ sel: path(e), label: (e.getAttribute("aria-label") || (e as HTMLElement).innerText || "").trim().slice(0, 24), w: Math.round(w), h: Math.round(h) });
      }

      // ---- fields under 16px (iOS zooms the page when one takes focus) ----
      const fields: { sel: string; fs: number }[] = [];
      for (const e of document.body.querySelectorAll("input:not([type='hidden']):not([type='checkbox']):not([type='radio']):not([type='range']):not([type='color']), textarea, select, [contenteditable='true']")) {
        if (skip(e) || !shown(e)) continue;
        const r = e.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        const fs = px(css(e).fontSize);
        if (fs < 16) fields.push({ sel: path(e), fs });
      }

      // ---- horizontal overflow ----
      const de = document.documentElement;
      const scrollsX = (e: Element) => {
        for (let n = e.parentElement; n && !n.matches(".window"); n = n.parentElement) if (/auto|scroll/.test(css(n).overflowX)) return true;
        return false;
      };
      const past: string[] = [];
      for (const e of document.body.querySelectorAll("*")) {
        if (skip(e) || !shown(e)) continue;
        const r = e.getBoundingClientRect();
        if (r.width < 1 || r.right <= W + 1 || r.left >= W || scrollsX(e)) continue;
        const v = clipBox(e, r);
        if (v.right > W + 1 && v.right - v.left > 0) past.push(path(e));
      }

      // ---- where vertical space goes, inside the first viewport ----
      // padding and margins of boxes that hold text; gaps of column flex/grid; leading past 1.25x the font size; a bar
      // taller than what it holds
      const waste: { sel: string; kind: string; px: number }[] = [];
      const add = (sel: string, kind: string, v: number) => {
        if (v >= 4) waste.push({ sel, kind, px: Math.round(v) });
      };
      for (const e of document.body.querySelectorAll("*")) {
        if (skip(e) || !shown(e) || ROOT(e)) continue;
        const r = e.getBoundingClientRect();
        if (r.width < 1 || r.height < 1 || r.bottom <= 0 || r.top >= H || r.right <= 0 || r.left >= W) continue;
        if (!onTop(e, { left: Math.max(r.left, 0), right: Math.min(r.right, W), top: Math.max(r.top, 0), bottom: Math.min(r.bottom, H) })) continue;
        const cs = css(e);
        const hasText = !!(e as HTMLElement).innerText?.trim();
        if (!hasText) continue;
        const sel = path(e);
        // a band of space counts by the part of it inside the first viewport
        const band = (a: number, b: number) => Math.max(0, Math.min(b, H) - Math.max(a, 0));
        // a scroller's padding scrolls with its content: its top band starts scrollTop above the box, its bottom band
        // after the content; what shows is the part inside both the box and the viewport
        const scrolls = /auto|scroll/.test(cs.overflowY);
        const h = e as HTMLElement;
        const start = scrolls ? r.top - h.scrollTop : r.top;
        const end = scrolls ? start + h.scrollHeight : r.bottom;
        const inBox = (a: number, b: number) => band(Math.max(a, r.top), Math.min(b, r.bottom));
        add(sel, "padding", inBox(start, start + px(cs.paddingTop)) + inBox(end - px(cs.paddingBottom), end));
        add(sel, "margin", band(r.top - Math.max(0, px(cs.marginTop)), r.top) + band(r.bottom, r.bottom + Math.max(0, px(cs.marginBottom))));
        const kids = [...e.children].filter((c) => shown(c) && c.getBoundingClientRect().height > 0);
        const column = (cs.display.includes("flex") && cs.flexDirection.startsWith("column")) || cs.display.includes("grid");
        if (column && kids.length > 1 && px(cs.rowGap) > 0) {
          // only the gaps that stack vertically
          const rs = kids.map((c) => c.getBoundingClientRect());
          const g = px(cs.rowGap);
          add(sel, "gap", rs.slice(1).reduce((sum, q, i) => (q.top >= rs[i].bottom - 1 ? sum + band(q.top - g, q.top) : sum), 0));
        }
        const lines = lineHosts.get(e) ?? 0;
        if (lines) {
          const fs = px(cs.fontSize);
          const lh = cs.lineHeight === "normal" ? fs * 1.2 : px(cs.lineHeight);
          add(sel, "leading", Math.max(0, lh - fs * 1.25) * lines);
        }
        if (e.matches(BAR) && kids.length) {
          const inner = Math.max(...kids.map((c) => c.getBoundingClientRect().height));
          add(sel, "bar-slack", r.height - inner - px(cs.paddingTop) - px(cs.paddingBottom));
        }
      }
      for (const g of groups) {
        // the space between adjacent rows, by the part of it inside the first viewport
        const inView = g.gap.reduce((sum, x, i) => (x > 0 ? sum + Math.max(0, Math.min(g.tops[i + 1], H) - Math.max(g.tops[i + 1] - x, 0)) : sum), 0);
        add(g.sel, "row-gap", inView);
      }
      waste.sort((a, b) => b.px - a.px);

      return {
        viewport: { w: W, h: H },
        chars,
        maskedNodes,
        family: fam,
        text: text.slice(0, 12),
        bars: bars.slice(0, 10),
        topBar,
        contentTop,
        contentBottom: contentBottom == null ? null : r1(contentBottom),
        contentFits,
        contentBottomAt,
        term,
        // every size of visible, unmasked text in the first viewport, one entry for each element that shows it, so a
        // size off the bundle names every element at that size at once
        sizes: [...buckets.values()]
          .reduce((acc, b) => {
            for (const [sel, n] of Object.entries(b.by)) {
              const a = acc.find((s) => s.fs === b.fs && s.sel === sel);
              if (a) a.chars += n;
              else acc.push({ fs: b.fs, chars: n, sel });
            }
            return acc;
          }, [] as { fs: number; chars: number; sel: string }[])
          .sort((x, y) => x.fs - y.fs || y.chars - x.chars),
        rows: rowStats,
        rowsVisible: leafVisible.length,
        linesVisible: lineKeys.size,
        textBands,
        firstRowY: firstRowY != null && Number.isFinite(firstRowY) ? firstRowY : null,
        firstTextY,
        pads: pads.slice(0, 12),
        overflowX: Math.max(0, de.scrollWidth - W),
        past: past.slice(0, 10),
        controls,
        small: small.slice(0, 30),
        smallCount: small.length,
        fields,
        waste: waste.slice(0, 25),
      };
    },
    { MASK, bottom },
  );
}

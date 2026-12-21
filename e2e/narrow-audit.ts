// The phone layout audit: every place on screen where text spills out of its box, is cut short, two controls lie on
// top of each other, or something runs past the screen's side. Measured from the DOM, so a sweep finds what an eye
// misses (text that spills out of a button with overflow: visible never shows in scrollWidth).
//   a  text outside its box: a text line's rectangle past the nearest box drawn around it (a background, a border,
//      a button), or past a box that hides overflow
//   b  text cut short: an ellipsis that hides text, or a line clamp that does
//   c  two controls overlap (a button, link, tab, switch or field over another, neither inside the other)
//   d  past the screen's side, or the page scrolls sideways
//   e  a control whose pressable area is under 44px, in width or height (a finger's size). The area is what a tap lands
//      on, found by probing: a control drawn small whose padding or ::before reaches 44px passes. TOUCH_EXEMPT lists
//      what no finger needs to hit, each with its reason.
// Left out: terminals, code, what is hidden, inert or aria-hidden, and the inside of a row that scrolls sideways on
// purpose (a chip row, a tab row): that row is listed in `scrollers`, with whether its end fades. A summary of a longer
// text kept short on purpose (SUMMARY) is not counted as cut: its whole text is one tap away.
import type { Page } from "@playwright/test";

export type Kind = "a" | "b" | "c" | "d" | "e";
export type Finding = { kind: Kind; sel: string; text: string; measure: string };
export type Scroller = { sel: string; fade: boolean; over: number };
export type Audit = { findings: Finding[]; scrollers: Scroller[] };

/** Failures: every finding. */
export const failures = (a: Audit) => a.findings;

/** Kept short on purpose, each with its whole text one tap away: a bot's last message in the drawer (its chat), a
 *  thread's last message under its title (the thread), a plan's goal in its header (the plan's own page), a plan node's model line (the node's detail).
 *  A thread's title in its phone header: two lines, then "…"; the title is a button whose tap shows it whole. */
const SUMMARY = ".bx-facts, .bot-p, .th-sub, .tr-line, .tr-cwd, .window.narrow .ss-row.tr .tr-n, .ss-head-path [data-testid='session-cwd'], [data-testid='run-plan-goal'], .tl-pin-t, .window.narrow .hm-name, .window.narrow .head .who-btn > .head-title, .window.narrow .th-head-title";

/** Controls no finger needs to hit (a CSS selector each), and why. Everything else must be 44px to press. */
export const TOUCH_EXEMPT: { sel: string; why: string }[] = [
  {
    sel: ".th-x",
    why: "a thread's ×: on a touch screen it is one pixel, clipped away, there for a screen reader and the keyboard (44px while focused); a long press on the row opens the menu it opens",
  },
];

export function audit(page: Page): Promise<Audit> {
  return page.evaluate(({ SUMMARY, EXEMPT }) => {
    const W = innerWidth;
    const findings: { kind: "a" | "b" | "c" | "d" | "e"; sel: string; text: string; measure: string }[] = [];
    const seen = new Set<string>();
    const add = (kind: "a" | "b" | "c" | "d" | "e", e: Element, text: string, measure: string) => {
      const sel = path(e);
      const k = `${kind}|${sel}|${text}`;
      if (seen.has(k)) return;
      seen.add(k);
      findings.push({ kind, sel, text: text.replace(/\s+/g, " ").trim().slice(0, 40), measure });
    };
    function one(e: Element): string {
      const id = e.getAttribute("data-testid");
      const cls = typeof e.className === "string" ? e.className.trim().split(/\s+/).filter(Boolean).slice(0, 2) : [];
      return `${e.tagName.toLowerCase()}${cls.map((c) => "." + c).join("")}${id ? `[data-testid="${id}"]` : ""}`;
    }
    function path(e: Element): string {
      const p = e.parentElement;
      return p && p !== document.body ? `${one(p)} > ${one(e)}` : one(e);
    }
    const css = (e: Element) => getComputedStyle(e);
    const skip = (e: Element) => !!e.closest(".xterm, pre, code, [inert], [aria-hidden='true']");
    const shown = (e: Element) => e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const transparent = (c: string) => c === "transparent" || /rgba\(.*,\s*0\)$/.test(c);
    const ROOT = (e: Element) => e === document.documentElement || e === document.body || e.matches(".window");
    // a box the eye reads as the text's container: a control, a fill, or a border on two sides or more
    const boxed = (e: Element) => {
      if (css(e).display === "contents") return false;
      if (e.matches("button, [role='button'], [role='tab'], input, select, textarea, a.btn")) return true;
      const cs = css(e);
      if (!transparent(cs.backgroundColor)) return true;
      const sides = ["Top", "Right", "Bottom", "Left"].filter((s) => {
        const w = parseFloat(cs.getPropertyValue(`border-${s.toLowerCase()}-width`));
        return w > 0 && cs.getPropertyValue(`border-${s.toLowerCase()}-style`) !== "none" && !transparent(cs.getPropertyValue(`border-${s.toLowerCase()}-color`));
      });
      return sides.length >= 2;
    };
    const clips = (cs: CSSStyleDeclaration) => cs.overflowX !== "visible" || cs.overflowY !== "visible";
    const sideScroll = (e: Element) => {
      const cs = css(e);
      return (cs.overflowX === "auto" || cs.overflowX === "scroll") && (e as HTMLElement).scrollWidth > (e as HTMLElement).clientWidth + 1;
    };
    // what of a rectangle is left after every clipping ancestor below the app's frame (a scroller, an overflow: hidden)
    // (`self`: the element's own overflow clips too, as it does its text)
    function visible(e: Element, r: DOMRect, self = false) {
      let { left, right, top, bottom } = r;
      for (let n = self ? e : e.parentElement; n && !ROOT(n); n = n.parentElement) {
        const cs = css(n);
        if (!clips(cs)) continue;
        const b = n.getBoundingClientRect();
        if (cs.overflowX !== "visible") (left = Math.max(left, b.left)), (right = Math.min(right, b.right));
        if (cs.overflowY !== "visible") (top = Math.max(top, b.top)), (bottom = Math.min(bottom, b.bottom));
      }
      return { left, right, top, bottom, empty: right - left < 1 || bottom - top < 1 };
    }

    // ---- (a), and (d) for text: each text line against its box ----
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    const lines: { host: Element; text: string; r: DOMRect }[] = [];
    for (let t = walker.nextNode(); t; t = walker.nextNode()) {
      const text = t.textContent ?? "";
      if (!text.trim()) continue;
      const host = t.parentElement;
      if (!host || skip(host) || !shown(host) || host.matches("script, style, noscript, option")) continue;
      range.selectNodeContents(t);
      const rects = [...range.getClientRects()].filter((r) => r.width > 0.5 && r.height > 0.5);
      if (!rects.length) continue;
      // the nearest box, and whether something between text and box clips it (then the text is cut, not spilling)
      let box: Element | null = null;
      let clip: Element | null = null;
      for (let n: Element | null = host; n && !ROOT(n); n = n.parentElement) {
        if (!clip && clips(css(n))) clip = n;
        if (boxed(n)) {
          box = n;
          break;
        }
      }
      for (const r of rects) lines.push({ host, text, r });
      const tl = Math.min(...rects.map((r) => r.left));
      const tr = Math.max(...rects.map((r) => r.right));
      const tt = Math.min(...rects.map((r) => r.top));
      const tb = Math.max(...rects.map((r) => r.bottom));
      if (clip) {
        const cs = css(clip);
        const scrolls = /auto|scroll/.test(cs.overflowX) || /auto|scroll/.test(cs.overflowY);
        const b = clip.getBoundingClientRect();
        const ell = css(host).textOverflow === "ellipsis" || cs.textOverflow === "ellipsis";
        const clamp = css(host).webkitLineClamp !== "none" || cs.webkitLineClamp !== "none";
        // a box that hides what runs past it (no scroll, no ellipsis): the hidden part of a line is lost
        if (!scrolls && !ell && !clamp && b.width > 2 && b.height > 2) {
          const out = Math.max(b.left - tl, tr - b.right);
          const outY = Math.max(b.top - tt, tb - b.bottom);
          if (out > 2 && cs.overflowX !== "visible") add("a", clip, text, `text ${tl.toFixed(0)}..${tr.toFixed(0)} cut at ${b.left.toFixed(0)}..${b.right.toFixed(0)}`);
          else if (outY > 3 && cs.overflowY !== "visible" && tt < b.bottom) add("a", clip, text, `text ${tt.toFixed(0)}..${tb.toFixed(0)} cut at ${b.top.toFixed(0)}..${b.bottom.toFixed(0)}`);
        }
      } else if (box) {
        const b = box.getBoundingClientRect();
        const out = Math.max(b.left - tl, tr - b.right, b.top - tt, tb - b.bottom);
        if (out > 1.5 && b.width > 2) add("a", box, text, `text ${tl.toFixed(0)},${tt.toFixed(0)}..${tr.toFixed(0)},${tb.toFixed(0)} box ${b.left.toFixed(0)},${b.top.toFixed(0)}..${b.right.toFixed(0)},${b.bottom.toFixed(0)}`);
      }
      // past the screen: what is left of the line after its scrollers clip it
      const v = visible(host, new DOMRect(tl, tt, tr - tl, tb - tt), true);
      if (!v.empty && (v.right > W + 1 || v.left < -1)) add("d", host, text, `text ${v.left.toFixed(0)}..${v.right.toFixed(0)} of ${W}`);
    }

    // ---- (b): an ellipsis or a clamp that hides text ----
    for (const e of document.body.querySelectorAll("*")) {
      if (skip(e)) continue;
      const cs = css(e);
      const h = e as HTMLElement;
      if (cs.textOverflow !== "ellipsis" && cs.webkitLineClamp === "none") continue;
      if (e.closest(SUMMARY)) continue;
      if (!shown(e) || !h.innerText?.trim()) continue;
      if (cs.textOverflow === "ellipsis" && h.scrollWidth > h.clientWidth + 1) add("b", e, h.innerText, `ellipsis ${h.scrollWidth}>${h.clientWidth}`);
      else if (cs.webkitLineClamp !== "none" && h.scrollHeight > h.clientHeight + 2) add("b", e, h.innerText, `clamp ${cs.webkitLineClamp}: ${h.scrollHeight}>${h.clientHeight}`);
    }

    // ---- controls: (c), (d), (e) ----
    const CONTROL = "button, a[href], [role='button'], [role='tab'], [role='switch'], [role='menuitem'], [role='option'], input:not([type='hidden']), select, textarea";
    // a layer: a menu, a dialog or a popover lies over the page on purpose; overlap is measured inside one layer
    // (the drawer and the right panel lie over the page on a phone the same way)
    const LAYER = "[role='menu'], [role='dialog'], [role='alertdialog'], [role='listbox'], [role='tooltip'], [popover], dialog, .drawer-scrim, .side-wrap, .details, .tl-anchor";
    const layerOf = (e: Element) => e.closest(LAYER) ?? null;
    // what a control scrolls with: content that scrolls passes under the chrome that does not (a chat under its glass
    // header), so two controls overlap only when they scroll together. A control inside a sticky or fixed bar is that
    // bar's: it stays while the content under it scrolls (a panel's close button over a run node scrolled beneath its
    // opaque head, where a tap reaches the button: checked by elementFromPoint, 2026-12-06)
    const scroller = (e: Element) => {
      for (let n = e.parentElement; n && !ROOT(n); n = n.parentElement) {
        if (/sticky|fixed/.test(css(n).position)) return n;
        if (/auto|scroll/.test(css(n).overflowX + css(n).overflowY)) return n;
      }
      return null;
    };
    const targets: { e: Element; label: string }[] = [];
    const controls: { e: Element; r: { left: number; right: number; top: number; bottom: number }; layer: Element | null; sc: Element | null }[] = [];
    for (const e of document.body.querySelectorAll(CONTROL)) {
      if (skip(e) || !shown(e)) continue;
      const r = e.getBoundingClientRect();
      // squeezed to nothing by its row: there, with content, and no width left to show it
      if (r.width < 4 && r.height > 4 && (e as HTMLElement).scrollWidth > 8) add("a", e, e.getAttribute("aria-label") || (e as HTMLElement).innerText || "", `control squeezed to ${r.width.toFixed(0)}px, its content ${(e as HTMLElement).scrollWidth}px`);
      if (r.width < 1 || r.height < 1) continue;
      const v = visible(e, r);
      if (v.empty) continue;
      const label = (e.getAttribute("aria-label") || (e as HTMLElement).innerText || (e as HTMLInputElement).placeholder || "").trim();
      // an inline link in a sentence takes the line's height and cannot be made taller without breaking the sentence
      const inline = e.tagName === "A" && css(e).display === "inline";
      if (!inline && !EXEMPT.some((x) => e.matches(x))) targets.push({ e, label });
      if (v.right > W + 1 || v.left < -1) add("d", e, label, `control ${v.left.toFixed(0)}..${v.right.toFixed(0)} of ${W}`);
      controls.push({ e, r: v, layer: layerOf(e), sc: scroller(e) });
      // (a) for a control in the flow: it runs out of the box drawn around it (a name grown past its header); one
      // placed on purpose (absolute: a message's buttons under its bubble) is where it was put
      if (!/absolute|fixed/.test(css(e).position)) for (let n = e.parentElement; n && !ROOT(n); n = n.parentElement) {
        if (clips(css(n))) break;
        if (!boxed(n)) continue;
        const b = n.getBoundingClientRect();
        const out = Math.max(b.left - r.left, r.right - b.right, b.top - r.top, r.bottom - b.bottom);
        if (out > 1.5) add("a", e, label, `control ${r.left.toFixed(0)},${r.top.toFixed(0)}..${r.right.toFixed(0)},${r.bottom.toFixed(0)} out of ${path(n)} ${b.left.toFixed(0)},${b.top.toFixed(0)}..${b.right.toFixed(0)},${b.bottom.toFixed(0)}`);
        break;
      }
    }
    for (let i = 0; i < controls.length; i++) {
      for (let j = i + 1; j < controls.length; j++) {
        const A = controls[i];
        const B = controls[j];
        if (A.layer !== B.layer || A.sc !== B.sc) continue;
        if (A.e.contains(B.e) || B.e.contains(A.e)) continue;
        // a label's own field (a hidden checkbox under its switch) is one control
        if (A.e.closest("label") && A.e.closest("label") === B.e.closest("label")) continue;
        const w = Math.min(A.r.right, B.r.right) - Math.max(A.r.left, B.r.left);
        const h = Math.min(A.r.bottom, B.r.bottom) - Math.max(A.r.top, B.r.top);
        // a row that opens on a tap with its own buttons laid over its end: the smaller lies wholly inside the larger,
        // and a finger at its centre does not reach the larger (it reaches the smaller, or a menu over both)
        const inside = (s: typeof A, l: typeof A) =>
          s.r.left >= l.r.left - 0.5 && s.r.right <= l.r.right + 0.5 && s.r.top >= l.r.top - 0.5 && s.r.bottom <= l.r.bottom + 0.5 &&
          !l.e.contains(document.elementFromPoint((s.r.left + s.r.right) / 2, (s.r.top + s.r.bottom) / 2));
        if (inside(A, B) || inside(B, A)) continue;
        if (w > 2 && h > 2) {
          const la = (A.e.getAttribute("aria-label") || (A.e as HTMLElement).innerText || "").trim().slice(0, 18);
          const lb = (B.e.getAttribute("aria-label") || (B.e as HTMLElement).innerText || "").trim().slice(0, 18);
          add("c", A.e, `${la} / ${lb}`, `${path(B.e)} overlap ${w.toFixed(0)}x${h.toFixed(0)}`);
        }
      }
    }

    // ---- (c) for text: two lines of text drawn over each other ----
    // a plane: text in one stacking context. The phone's header is glass over the messages that scroll under it, a
    // pinned or floating thing lies over what passes beneath; text is compared only with text on its own plane
    const plane = (e: Element) => {
      for (let n: Element | null = e; n && !ROOT(n); n = n.parentElement) {
        const cs = css(n);
        if (cs.position === "fixed" || cs.position === "sticky" || (cs.position !== "static" && cs.zIndex !== "auto") || cs.backdropFilter !== "none") return n;
      }
      return null;
    };
    const live = lines
      .map((l) => ({ ...l, v: visible(l.host, l.r, true), layer: plane(l.host) }))
      .filter((l) => !l.v.empty);
    for (let i = 0; i < live.length; i++) {
      for (let j = i + 1; j < live.length; j++) {
        const A = live[i];
        const B = live[j];
        if (A.host === B.host || A.layer !== B.layer) continue;
        const w = Math.min(A.v.right, B.v.right) - Math.max(A.v.left, B.v.left);
        const h = Math.min(A.v.bottom, B.v.bottom) - Math.max(A.v.top, B.v.top);
        if (w > 3 && h > 0.4 * Math.min(A.r.height, B.r.height)) add("c", A.host, `${A.text.trim().slice(0, 18)} / ${B.text.trim().slice(0, 18)}`, `text over text: ${path(B.host)} ${w.toFixed(0)}x${h.toFixed(0)}`);
      }
    }

    // ---- (d): the page itself scrolls sideways; and the rows that scroll sideways on purpose ----
    const de = document.documentElement;
    if (de.scrollWidth > W + 1) add("d", de, "", `page scrollWidth ${de.scrollWidth} > ${W}`);
    const scrollers: { sel: string; fade: boolean; over: number }[] = [];
    for (const e of document.body.querySelectorAll("*")) {
      if (skip(e) || !shown(e) || !sideScroll(e)) continue;
      const h = e as HTMLElement;
      const cs = css(e);
      const after = getComputedStyle(e, "::after");
      const before = getComputedStyle(e, "::before");
      const grad = (s: CSSStyleDeclaration) => s.content !== "none" && /gradient/.test(s.backgroundImage);
      const fade = /gradient/.test(cs.maskImage || cs.webkitMaskImage || "") || grad(after) || grad(before) ||
        !!e.parentElement && (grad(getComputedStyle(e.parentElement, "::after")) || /gradient/.test(getComputedStyle(e.parentElement).maskImage || ""));
      scrollers.push({ sel: path(e), fade, over: h.scrollWidth - h.clientWidth });
    }

    // ---- (e): a control's pressable area, found by tapping around it ----
    // What a finger lands on is what elementFromPoint answers, so a padding or a ::before that reaches past the drawn
    // control counts, and a neighbour that lies over its edge takes that edge away. Walk out from the centre along each
    // axis while the point still reaches the control (or the label that forwards to it).
    const saved: [Element, number, number][] = [];
    const scrollables = () => {
      if (saved.length) return;
      for (const n of [document.documentElement, ...document.body.querySelectorAll("*")]) {
        const h = n as HTMLElement;
        if (h.scrollHeight > h.clientHeight || h.scrollWidth > h.clientWidth) saved.push([n, h.scrollLeft, h.scrollTop]);
      }
    };
    const reaches = (e: Element, x: number, y: number) => {
      if (x < 0 || y < 0 || x >= W || y >= innerHeight) return false;
      const t = document.elementFromPoint(x, y);
      return !!t && (e.contains(t) || t.closest("label")?.control === e);
    };
    const measure = (e: Element) => {
      const b = e.getBoundingClientRect();
      const x = b.x + b.width / 2;
      const y = b.y + b.height / 2;
      if (!reaches(e, x, y)) {
        const top = document.elementFromPoint(x, y);
        return `centre blocked by ${top ? one(top) : "screen edge"}`;
      }
      // Sample at CSS pixel centres so shared edges between two controls
      // belong to neither sample. The actual centre must also receive a tap.
      const cx = Math.floor(x) + 0.5;
      const cy = Math.floor(y) + 0.5;
      const stops: string[] = [];
      const side = (name: string, dx: number, dy: number) => {
        let n = 0;
        while (n < 44 && reaches(e, cx + dx * (n + 1), cy + dy * (n + 1))) n++;
        if (n < 22) {
          const t = document.elementFromPoint(cx + dx * (n + 1), cy + dy * (n + 1));
          stops.push(`${name} ${n}px: ${t ? one(t) : "screen edge"}`);
        }
        return n;
      };
      const w = side("right", 1, 0) + side("left", -1, 0) + 1;
      const h = side("below", 0, 1) + side("above", 0, -1) + 1;
      return w < 44 || h < 44 ? `${w}x${h} (${stops.join("; ")})` : null;
    };
    // A modal and its scrim intentionally disable the page behind them. A sibling
    // covering a button on the active surface, however, must fail even for a big button.
    const modal = [...document.querySelectorAll('.ui-pop[data-sheet], [aria-modal="true"], dialog[open]')]
      .filter(e => !skip(e) && shown(e)).at(-1);
    for (const { e, label } of targets) {
      if (modal && !modal.contains(e)) continue;
      if (e.matches(".menu-b[aria-expanded=true]") && document.querySelector(".drawer-scrim")) continue;
      const b = e.getBoundingClientRect();
      // Non-modal menus, pickers and dismiss areas cover only part of the
      // background. Controls inside the active layer must still pass.
      const popup = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)
        ?.closest('[role="menu"], [role="listbox"], [role="dialog"], [role="alertdialog"], .ui-pop, .usage-pop-backdrop, .th-confirm-catch, .row-menu-shield');
      if (popup && !popup.contains(e)) continue;
      let issue = measure(e);
      if (issue && scroller(e)) {
        scrollables();
        e.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
        issue = measure(e);
      }
      if (issue) add("e", e, label, issue);
    }
    for (const [n, left, top] of saved) (n.scrollLeft = left), (n.scrollTop = top);
    return { findings, scrollers };
  }, { SUMMARY, EXEMPT: TOUCH_EXEMPT.map((x) => x.sel) });
}

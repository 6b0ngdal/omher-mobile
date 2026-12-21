// Runs in the document before the app. No hooks into React or private store state.
export function installProbe() {
  if (location.hostname !== "127.0.0.1") return;
  const now = () => performance.now();
  const $ = selector => document.querySelector(selector);
  const hit = el => {
    if (!el || el.matches(":disabled") || el.closest("[inert]") ||
        !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  };
  let hidden = 0;
  let since = null;
  const obscured = () => hidden + (since === null ? 0 : now() - since);
  document.addEventListener("visibilitychange", () => {
    hidden = obscured();
    since = document.hidden ? now() : null;
  });
  let server;
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket {
    constructor(...args) {
      super(...args);
      if (new URL(this.url).pathname === "/bridge") {
        this.addEventListener("message", () => { server ??= now(); }, { once: true });
      }
      if (new URL(this.url).pathname === "/relay") {
        this.addEventListener("message", e => {
          if (typeof e.data === "string" && e.data.includes('"t":"res"') && pending !== undefined &&
              JSON.parse(e.data).id === pending) acknowledged = now();
        });
      }
    }
    send(data) {
      if (typeof data === "string" && data.includes('"session_write"')) {
        const m = JSON.parse(data);
        if (m.args?.data === "\x03") pending = m.id;
      }
      super.send(data);
    }
  };
  let pending, acknowledged;
  const ready = selector => new Promise(resolve => {
    const probe = () => {
      if (hit($(selector))) resolve(now());
      else requestAnimationFrame(probe);
    };
    requestAnimationFrame(probe);
  });
  const start = localStorage.getItem("omher.onboarded") ? "menu" : "phone-open";
  const landing = location.pathname.startsWith("/docs/");
  const usable = !landing && ready(`[data-testid="${start}"]`);
  const copyReady = landing && ready('[data-kind="request"] button');
  let result;
  const arm = ({ event, source, destination, scene, stall, current }) => {
    const origin = source && $(source);
    const navigation = ["enter", "drawer", "sheet", "bot", "settings", "back", "rapid"].includes(scene);
    const checkStart = () => {
      if (navigation && (hit($(destination)) || (["enter", "back"].includes(scene) && $(destination)))) {
        throw new RangeError(`Preexisting destination: ${scene}`);
      }
      if (current && $(current)) throw new RangeError(`Already selected: ${scene}`);
    };
    checkStart();
    const position = origin?.scrollTop;
    const style = () => {
      if (!origin?.isConnected) return "";
      const css = getComputedStyle(origin);
      return [css.transform, css.backgroundColor, css.opacity, css.color, css.boxShadow].join();
    };
    const before = style();
    result = new Promise((resolve, reject) => {
      const start = e => {
        try {
          checkStart();
        } catch (error) {
          reject(error);
          return;
        }
        const time = e?.timeStamp ?? now();
        const obscuredAt = obscured();
        const elapsed = () => now() - time;
        const gaps = [];
        const motion = new Map();
        let last = time;
        let first, changed, actionable;
        let previous, quiet = 0;
        const tick = () => {
          const sample = now();
          gaps.push(sample - last);
          last = sample;
          const target = $(destination);
          const rect = target?.getBoundingClientRect();
          const visible = rect && rect.width && rect.height && rect.right > 0 && rect.left < innerWidth &&
            rect.top < innerHeight && rect.bottom > 0 && target.checkVisibility({ opacityProperty: true, visibilityProperty: true });
          const valid = current ? !!$(current) :
            scene === "compose" ? target?.value === "한" :
            scene === "scroll" ? target?.scrollTop < position :
            scene === "keyboard" ? innerHeight < 700 && document.activeElement === target :
            scene === "interrupt" ? acknowledged !== undefined : true;
          const active = document.getAnimations().filter(animation => {
            const effect = animation.effect;
            if (animation.playState !== "running" || !(effect instanceof KeyframeEffect)) return false;
            const t = effect.getComputedTiming();
            if (!Number.isFinite(t.endTime)) return false;
            if (effect.getKeyframes().some(k => k.transform || k.translate || k.scale || k.rotate)) {
              motion.set(animation, t.duration);
            }
            return true;
          });
          // A changed visible state followed by a frame boundary is a paint
          // opportunity, not a physical display timestamp.
          if (changed) first ??= elapsed();
          if (visible && valid || origin && style() !== before) changed = true;
          if (valid && hit(target)) actionable ??= elapsed();
          const signature = rect && [rect.x, rect.y, rect.width, rect.height, target.scrollTop].join();
          quiet = actionable && valid && hit(target) && previous === signature && !active.length ? quiet + 1 : 0;
          previous = signature;
          const outputDone = scene !== "interrupt" || $(".xterm-rows")?.textContent.includes("row-20000");
          if (quiet >= 3 && first && outputDone && (scene !== "scroll" || elapsed() >= 500)) {
            resolve({ first, ready: actionable, stable: elapsed(), gaps, motion: [...motion.values()],
              ...(navigation ? { destination, absentAtStart: true, ...(current ? { current } : {}) } : {}),
              ...(scene === "interrupt" ? { receipt: acknowledged - time } : {}),
              hidden: obscured() - obscuredAt, ...(scene === "scroll" ? { distance: position - target.scrollTop } : {}) });
          } else if (elapsed() > 10000) {
            reject(new RangeError(`Unsettled ${scene}: visible=${Boolean(visible)} hit=${hit(target)} valid=${valid} animations=${active.length}`));
          } else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
        if (stall) {
          const until = now() + 150;
          while (now() < until) { /* deliberate test-only main-thread stall */ }
        }
      };
      if (event) window.addEventListener(event, start, { capture: true, once: true });
      else start();
    });
  };
  window.timing = {
    arm, finish: () => result, copyReady,
    async startup(onCached) {
      const ready = await usable;
      const assets = performance.getEntriesByType("resource").filter(r => r.name.includes("/assets/") && r.encodedBodySize);
      // Reusing a completed download in this document does not imply a warm visit.
      const cached = assets.filter(hit => hit.transferSize === 0 && !assets.some(load =>
        load.name === hit.name && load.encodedBodySize === hit.encodedBodySize &&
        load.transferSize >= load.encodedBodySize && load.responseEnd <= hit.startTime));
      onCached?.(cached);
      return { ready, hidden: obscured(), server, ai: null, ttfb: performance.getEntriesByType("navigation")[0].responseStart,
        assets: assets.length, cached: cached.length,
        bytes: assets.reduce((n, r) => n + r.transferSize, 0) };
    },
  };
}

import { isDedicatedOrigin } from "../connect/access.mjs";
import { fixtureQR } from "./qr.mjs";

const fallbackModes = new Set(["no-camera", "same-device", "headless"]);
const selectionPattern = /^[a-f0-9]{64}$/;

const blockedCopy = Object.freeze({
  cancelled: {
    state: "cancelled",
    title: "Phone connection cancelled",
    hint: "The address and QR code are no longer available.",
    action: "Start again in the setup window.",
  },
  expired: {
    state: "blocked",
    title: "Connection check expired",
    hint: "The previous address and QR code have expired.",
    action: "Check the connection again on your PC.",
  },
  "device-unconfirmed": {
    state: "user",
    title: "Check Tailscale on both devices",
    hint: "Your PC and phone must both be connected before the address can appear.",
    action: "Check the status on each device, then try again.",
  },
  "other-owner": {
    state: "blocked",
    title: "Account mismatch",
    hint: "The address is only available to the owner on the approved device.",
    action: "Try again with your own account.",
  },
  "wrong-target": {
    state: "blocked",
    title: "Connection details do not match",
    hint: "The check must match this PC and its dedicated address.",
    action: "Verify the address on this PC and try again.",
  },
  "invalid-address": {
    state: "blocked",
    title: "Invalid dedicated address",
    hint: "Addresses with paths or tokens cannot be displayed.",
    action: "Check the dedicated HTTPS address.",
  },
  unprotected: {
    state: "blocked",
    title: "Sign-in protection not verified",
    hint: "Unprotected addresses cannot be shared with your phone.",
    action: "Require sign-in for every path before retrying.",
  },
  "dns-mismatch": {
    state: "blocked",
    title: "DNS target not verified",
    hint: "The hostname must point to the intended Cloudflare Tunnel.",
    action: "Check the proxied CNAME against the tunnel ID.",
  },
  "wrong-tunnel": {
    state: "blocked",
    title: "Tunnel route mismatch",
    hint: "A wildcard or default rule may match before your hostname.",
    action: "Check the tunnel ID and the order of ingress rules.",
  },
  "tunnel-unconfirmed": {
    state: "blocked",
    title: "Tunnel health unknown",
    hint: "The tunnel needs at least one active connector.",
    action: "Verify the tunnel ID and connector status in Cloudflare.",
  },
  "tunnel-error-1033": {
    state: "blocked",
    title: "Tunnel unavailable",
    hint: "Cloudflare error 1033 can mean no healthy connector is available.",
    action: "Check connector logs without restarting shared tunnels.",
  },
  "login-redirect-only": {
    state: "blocked",
    title: "Sign-in redirected",
    hint: "A redirect does not confirm that Bongdal Pocket opened.",
    action: "Sign in through your browser and check that the app opens.",
  },
  "endpoint-unconfirmed": {
    state: "blocked",
    title: "App response not verified",
    hint: "The signed-in check did not confirm Bongdal Pocket at the expected address.",
    action: "Check for HTTP 200 from the app without a redirect.",
  },
  "access-unconfirmed": {
    state: "blocked",
    title: "Access protection not verified",
    hint: "Signed-out visitors must be denied or sent to sign in.",
    action: "Check the Access policy for all paths and test while signed out.",
  },
  "provider-unverified": {
    state: "blocked",
    title: "Live connection unavailable",
    hint: "The connection provider has not been verified.",
    action: "Review the connection guide in setup.",
  },
  "security-review": {
    state: "blocked",
    title: "Private connection unavailable",
    hint: "This option is pending security review.",
    action: "Review the alternatives in the connection guide.",
  },
});

function isCleanFixtureOrigin(value) {
  if (!isDedicatedOrigin(value)) return false;
  try {
    const parsed = new URL(value);
    return parsed.hostname.endsWith(".example") &&
      parsed.pathname === "/" &&
      !parsed.search &&
      !parsed.hash &&
      !parsed.username &&
      !parsed.password;
  } catch {
    return false;
  }
}

function buildLines(card) {
  if (card.address) {
    return Object.freeze([
      `${card.title} (${card.statusLabel})`,
      `Address: ${card.address}`,
      card.action,
    ]);
  }
  return Object.freeze([
    `${card.title} (${card.statusLabel})`,
    card.hint || "No address available.",
    card.action,
  ]);
}

function freezeCard(raw) {
  const lines = buildLines(raw);
  return Object.freeze({
    ...raw,
    qr: raw.qr ? Object.freeze([...raw.qr]) : null,
    lines,
  });
}

/**
 * Isolated phone-handoff state holder for task 14.
 * Accepts only verified fixture simulation outputs from planConnection,
 * never enables live routes, never infers completion from QR scans or copies,
 * and invalidates prior generations whenever origin, selection, or expiry changes.
 */
export function createHandoff({ clock = Date.now } = {}) {
  let generation = 0;
  let active = null;
  let card = freezeCard({
    state: "waiting",
    statusLabel: "Checking",
    title: "Checking your phone connection",
    hint: "The address will appear here after verification.",
    action: "Please wait.",
    mode: "camera",
    route: null,
    simulationOnly: true,
    address: null,
    qr: null,
    canCopy: false,
    connected: false,
    needsUserCheck: false,
    generation: 0,
  });
  const listeners = new Set();

  function emit(nextCard) {
    const prevKey = JSON.stringify(card);
    const nextKey = JSON.stringify(nextCard);
    if (prevKey === nextKey) return false;
    card = nextCard;
    for (const listener of listeners) listener(card);
    return true;
  }

  function currentNow(now) {
    const value = now ?? clock();
    return Number.isSafeInteger(value) && value >= 0 ? value : -1;
  }

  function update({ plan, selection, mode = "camera", now } = {}) {
    const ts = currentNow(now);
    const displayMode = fallbackModes.has(mode) ? mode : "camera";
    const validSelection = typeof selection === "string" && selectionPattern.test(selection)
      ? selection
      : null;

    if (!plan || typeof plan !== "object") {
      active = null;
      generation++;
      return emit(freezeCard({
        state: "blocked",
        statusLabel: "Check required",
        title: "Connection details unavailable",
        hint: "Finish connection setup before continuing.",
        action: "Check progress in the setup window.",
        mode: displayMode,
        route: null,
        simulationOnly: true,
        address: null,
        qr: null,
        canCopy: false,
        connected: false,
        needsUserCheck: false,
        generation,
      }));
    }

    // Live handoff is intentionally closed in task 10/14; only verified fixture
    // simulations with an isolated .example origin can render a handoff card.
    const sim = plan.enabled === false && plan.handoff === null ? plan.simulation : null;
    const reason = plan.decision?.reason ?? "provider-unverified";

    if (!sim || !validSelection || !isCleanFixtureOrigin(sim.origin) ||
        !Number.isSafeInteger(sim.expiresAt) || ts < 0 || ts >= sim.expiresAt) {
      const effectiveReason = (sim && ts >= sim.expiresAt) ? "expired" : reason;
      const copy = blockedCopy[effectiveReason] ?? {
        state: plan.decision?.status === "user" ? "user" : "blocked",
        title: "Phone address unavailable",
        hint: "Complete the connection checks before trying again.",
        action: "Review the instructions in the setup window.",
      };
      active = null;
      generation++;
      return emit(freezeCard({
        state: copy.state,
        statusLabel: copy.state === "cancelled" ? "Cancelled" : copy.state === "user" ? "Action needed" : "Blocked",
        title: copy.title,
        hint: copy.hint,
        action: copy.action,
        mode: displayMode,
        route: plan.route ?? null,
        simulationOnly: true,
        address: null,
        qr: null,
        canCopy: false,
        connected: false,
        needsUserCheck: false,
        generation,
      }));
    }

    const qrRows = displayMode === "camera" ? fixtureQR(sim.origin) : null;
    const changed = !active ||
      active.origin !== sim.origin ||
      active.selection !== validSelection ||
      active.route !== sim.route ||
      active.expiresAt !== sim.expiresAt;

    if (changed) {
      generation++;
      active = {
        generation,
        origin: sim.origin,
        selection: validSelection,
        route: sim.route,
        expiresAt: sim.expiresAt,
        connected: false,
      };
    }

    if (active.connected) return emit(connectedCard(sim.route, active.generation, displayMode));

    const qrAvailable = displayMode === "camera" && Array.isArray(qrRows);
    const title = qrAvailable
      ? "Scan with your phone camera"
      : "Open this address on your phone";
    const hint = qrAvailable
        ? "The code contains only the sign-in address."
        : displayMode === "same-device"
          ? "Copy the address below and paste it into your browser."
          : displayMode === "headless"
            ? "Type or paste the address into your phone browser."
            : "No camera? Copy the address into your phone browser.";
    return emit(freezeCard({
      state: "user",
      statusLabel: "Waiting for phone",
      title,
      hint,
      action: "Sign in on your phone and wait for confirmation.",
      mode: qrAvailable ? "camera" : displayMode,
      route: sim.route,
      simulationOnly: true,
      address: sim.origin,
      qr: qrAvailable ? qrRows : null,
      canCopy: true,
      connected: false,
      needsUserCheck: true,
      generation: active.generation,
    }));
  }

  // Once the host confirms, the QR and copy control are retired: the address
  // stays as plain text for reference and the card offers one next action.
  function connectedCard(route, cardGeneration, mode = card.mode) {
    return freezeCard({
      state: "verified",
      statusLabel: "Connected",
      title: "Your phone is connected to this PC",
      hint: "This installation confirmed the connection.",
      action: "Check the home screen on your phone.",
      mode,
      route,
      simulationOnly: true,
      address: active.origin,
      qr: null,
      canCopy: false,
      connected: true,
      needsUserCheck: false,
      generation: cardGeneration,
    });
  }

  function expire(now) {
    const ts = currentNow(now);
    if (!active || ts < 0 || ts < active.expiresAt) return false;
    active = null;
    generation++;
    const copy = blockedCopy.expired;
    return emit(freezeCard({
      state: copy.state,
      statusLabel: "Expired",
      title: copy.title,
      hint: copy.hint,
      action: copy.action,
      mode: card.mode,
      route: card.route,
      simulationOnly: true,
      address: null,
      qr: null,
      canCopy: false,
      connected: false,
      needsUserCheck: false,
      generation,
    }));
  }

  function confirm({ generation: signalGen, selection, origin, verifiedByHost, now } = {}) {
    const ts = currentNow(now);
    if (!active) return false;
    if (ts < 0 || ts >= active.expiresAt) {
      expire(ts);
      return false;
    }
    if (verifiedByHost !== true) return false;
    if (signalGen !== active.generation) return false;
    if (selection !== active.selection) return false;
    if (origin !== active.origin) return false;

    active = { ...active, connected: true };
    return emit(connectedCard(active.route, active.generation));
  }

  function read() {
    return card;
  }

  function subscribe(listener) {
    listeners.add(listener);
    listener(card);
    return () => listeners.delete(listener);
  }

  return Object.freeze({ update, expire, confirm, read, subscribe });
}

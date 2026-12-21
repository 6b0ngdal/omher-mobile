/**
 * Exhaustive read-order & host-swap matrix test (6,596 schedules + 36 coalesced combos).
 *
 * A later background caller joins the first one for this chat, even across a swap.
 * A joined slot has no independent wire outcome or deadline.
 *
 * Criteria enforced:
 * - Criterion A (no host swap, `swapAfter === 0`, 1,676 sequences):
 *   Final screen state (`MatrixSnap`) must match the unmodified pre-fix baseline in
 *   `./store.readOrderMatrix.baseline.json` with zero differences ("better" also counts as a difference).
 *   The frozen snapshot records pre-fix reads with no host swap. This test never regenerates it.
 *   Run with `pnpm exec vitest run src/state/store.readOrderMatrix.test.ts --maxWorkers=1`.
 * - Criterion B (with host swap, `swapAfter > 0`, 4,920 sequences):
 *   - B1: Response content from a read sent to an old host is never shown on screen (`readHost !== finalHost`).
 *   - B2: Whenever at least one read has settled (resolved, rejected, or bg timed out), the chat never stays stuck in
 *         "Loading…" (`!loaded && openError === null`).
 *
 * Note: Round-10 rules R2-R4 (reordering same-host replies / preserving later errors across out-of-order arrivals) are
 * intentionally omitted because the unmodified baseline itself does not follow R2-R4, and Criterion A requires exact
 * parity with the unmodified baseline whenever no host swap occurs.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BridgeStatus } from "../lib/bridge";
import type { Bot, ChatOpenResult, LostTurn } from "../lib/protocol";
import type { ThreadOpenResult } from "../threads/types";
import { CHAT_READ_MS, createStore, folderKey, type BridgeLike, type MessageItem, type Store } from "./store";

type ChatKind = "main" | "thread";
type InitialState = "unloaded" | "loaded";
type ReadKind = "bg" | "direct";
type ReadOutcome = "ok" | "err" | "hang";
type HostTag = "A" | "B";
type RuleId = "A" | "B1" | "B2";

interface MatrixCase {
  id: string;
  chatKind: ChatKind;
  initialState: InitialState;
  count: 2 | 3;
  swapAfter: number; // 0 = no swap; i (1..count-1) = swap A -> B between read i and i+1
  finalHost: HostTag;
  kinds: ReadKind[];
  outcomes: ReadOutcome[];
  order: number[]; // 1-based indices of reads that settle (ok, err, or bg timeout)
}

interface CoalescedCombo {
  chatKind: ChatKind;
  initialState: InitialState;
  count: 2 | 3;
  swapAfter: number;
  kinds: ReadKind[];
}

interface MatrixSnap {
  loaded: boolean;
  openError: string | null;
  hostChanged: boolean;
  texts: string[];
  contentSource: "none" | "init" | "read";
  readIdx: number | null;
  readHost: HostTag | null;
}

interface Pending<T> {
  resolve: (v: T) => void;
  reject: (e: unknown) => void;
}

const BASELINE_URL = new URL("./store.readOrderMatrix.baseline.json", import.meta.url);

function loadBaseline(): Record<string, MatrixSnap> {
  if (!existsSync(BASELINE_URL)) {
    throw new Error(`Missing baseline file: ${BASELINE_URL.pathname}`);
  }
  return JSON.parse(readFileSync(BASELINE_URL, "utf8")) as Record<string, MatrixSnap>;
}

const flush = async (turns = 6) => {
  for (let i = 0; i < turns; i++) await Promise.resolve();
};

const makeHost = (h: string) => ({ kind: "ssh" as const, peer: "p", host: h, label: h });

const baseBot: Bot = {
  name: "p:one",
  display_name: "One",
  is_default: true,
  status: "online",
  provider: "p",
  model: "m",
  description: "",
  running: false,
};

const lostOne: LostTurn = { id: "lost-1", text: "interrupted ask" };

const makeMsgs = (labels: string[]): ThreadOpenResult["messages"] =>
  labels.map((text, idx) => ({ id: `m${idx + 1}`, role: idx === 0 ? "user" : "assistant", text, ts: (idx + 1) * 10 }));

const mainReply = (labels: string[], session: string, withLost = false): ChatOpenResult => ({
  session_id: session,
  guarded_send: true,
  messages: makeMsgs(labels),
  running: false,
  lost: withLost ? [lostOne] : [],
  model: "m",
  provider: "p",
  reasoning: "high",
});

const threadReply = (labels: string[], withLost = false): ThreadOpenResult => ({
  thread: "th-1",
  session_id: "th-1",
  title: "Thread 1",
  cwd: "",
  messages: makeMsgs(labels),
  running: false,
  lost: withLost ? [lostOne] : [],
  model: "m",
  provider: "p",
  reasoning: "high",
});

const hostOfRead = (readIdx1: number, swapAfter: number): HostTag =>
  swapAfter > 0 && readIdx1 > swapAfter ? "B" : "A";

function isCoalescedBg(kinds: ReadKind[], swapAfter: number): boolean {
  const seenBg: Record<HostTag, boolean> = { A: false, B: false };
  for (let i = 0; i < kinds.length; i++) {
    if (kinds[i] !== "bg") continue;
    const h = hostOfRead(i + 1, swapAfter);
    if (seenBg[h]) return true;
    seenBg[h] = true;
  }
  return false;
}

function cartesian<T>(alphabet: readonly T[], len: number): T[][] {
  if (len === 0) return [[]];
  const rest = cartesian(alphabet, len - 1);
  const out: T[][] = [];
  for (const item of alphabet) {
    for (const tail of rest) out.push([item, ...tail]);
  }
  return out;
}

function permutations(nums: number[]): number[][] {
  if (nums.length <= 1) return [nums];
  const out: number[][] = [];
  for (let i = 0; i < nums.length; i++) {
    const head = nums[i];
    const rem = [...nums.slice(0, i), ...nums.slice(i + 1)];
    for (const p of permutations(rem)) out.push([head, ...p]);
  }
  return out;
}

function buildReadOrderMatrix(): { cases: MatrixCase[]; coalesced: CoalescedCombo[] } {
  const cases: MatrixCase[] = [];
  const coalesced: CoalescedCombo[] = [];
  const chatKinds: ChatKind[] = ["main", "thread"];
  const initialStates: InitialState[] = ["unloaded", "loaded"];
  const counts: (2 | 3)[] = [2, 3];
  const kindAlphabet: ReadKind[] = ["bg", "direct"];
  const outcomeAlphabet: ReadOutcome[] = ["ok", "err", "hang"];

  for (const chatKind of chatKinds) {
    for (const initialState of initialStates) {
      for (const count of counts) {
        const swaps = count === 2 ? [0, 1] : [0, 1, 2];
        const allKinds = cartesian(kindAlphabet, count);
        const allOutcomes = cartesian(outcomeAlphabet, count);
        for (const swapAfter of swaps) {
          const finalHost: HostTag = swapAfter > 0 ? "B" : "A";
          for (const kinds of allKinds) {
            if (isCoalescedBg(kinds, swapAfter)) {
              coalesced.push({ chatKind, initialState, count, swapAfter, kinds });
              continue;
            }
            for (const outcomes of allOutcomes) {
              const settling: number[] = [];
              for (let i = 1; i <= count; i++) {
                if (outcomes[i - 1] !== "hang" || kinds[i - 1] === "bg") settling.push(i);
              }
              const isBgTimeout = (idx1: number) => kinds[idx1 - 1] === "bg" && outcomes[idx1 - 1] === "hang";
              const rawOrders = settling.length === 0 ? [[]] : permutations(settling);
              // Every bg read carries a fixed +CHAT_READ_MS timer from its start time (t = 10ms * (idx - 1)).
              // Once a bg read j times out at t_j + CHAT_READ_MS, any earlier-started bg read i < j has already
              // passed its own deadline t_i + CHAT_READ_MS < t_j + CHAT_READ_MS, so i cannot settle with ok/err
              // (or a later timeout) after j's timeout (a reply arriving past t_i + CHAT_READ_MS is the i=hang case).
              const validOrders = rawOrders.filter((ord) => {
                let maxBgTimeoutSeen = 0;
                for (const idx1 of ord) {
                  if (kinds[idx1 - 1] === "bg" && idx1 < maxBgTimeoutSeen) return false;
                  if (isBgTimeout(idx1) && idx1 > maxBgTimeoutSeen) maxBgTimeoutSeen = idx1;
                }
                return true;
              });
              for (const order of validOrders) {
                const readsSpec = kinds.map((kd, idx) => `${kd}:${outcomes[idx]}`).join(",");
                const ordSpec = order.length ? order.join(">") : "none";
                const id = `${chatKind}|${initialState}|k${count}|swap${swapAfter}|${readsSpec}|ord:${ordSpec}`;
                cases.push({
                  id,
                  chatKind,
                  initialState,
                  count,
                  swapAfter,
                  finalHost,
                  kinds,
                  outcomes,
                  order,
                });
              }
            }
          }
        }
      }
    }
  }
  return { cases, coalesced };
}

function parseContent(texts: string[]): { contentSource: "none" | "init" | "read"; readIdx: number | null; readHost: HostTag | null } {
  if (texts.length === 0) return { contentSource: "none", readIdx: null, readHost: null };
  if (texts.length === 1 && texts[0] === "init") return { contentSource: "init", readIdx: null, readHost: null };
  const m = texts.length === 1 ? /^msg-r(\d+)-(A|B)$/.exec(texts[0]) : null;
  if (m) {
    return { contentSource: "read", readIdx: Number(m[1]), readHost: m[2] as HostTag };
  }
  const r = texts.length === 1 ? /^retry-(A|B)$/.exec(texts[0]) : null;
  if (r) {
    return { contentSource: "read", readIdx: -1, readHost: r[1] as HostTag };
  }
  return { contentSource: "read", readIdx: -1, readHost: null };
}

function readSnap(store: Store, key: string): MatrixSnap {
  const c = store.getState().chats[key];
  const texts = (c?.items ?? [])
    .filter((i): i is MessageItem => i.kind === "user" || i.kind === "assistant")
    .map((i) => i.text);
  const parsed = parseContent(texts);
  return {
    loaded: !!c?.loaded,
    openError: c?.openError ?? null,
    hostChanged: !!c?.hostChanged,
    texts,
    ...parsed,
  };
}

function watchReplies(store: Store, key: string, host: HostTag, replies: ReadonlySet<string>) {
  const unexpected = new Set<string>();
  let cached = readSnap(store, key).texts.includes("init");
  const inspect = () => {
    const { texts } = readSnap(store, key);
    for (const text of texts) {
      if (text === "init" && cached) continue;
      if (!replies.has(text) || parseContent([text]).readHost !== host) unexpected.add(text);
    }
    cached &&= texts.includes("init");
  };
  const unsubscribe = store.subscribe(inspect);
  return () => {
    inspect();
    unsubscribe();
    return [...unexpected];
  };
}

function checkCriteria(
  tc: MatrixCase,
  snap: MatrixSnap,
  baseline: Record<string, MatrixSnap>,
  unexpected: string[],
  hasSettledRead: boolean,
): { rule: RuleId; detail: string }[] {
  const out: { rule: RuleId; detail: string }[] = [];

  if (tc.swapAfter === 0) {
    const expected = baseline[tc.id];
    if (!expected || JSON.stringify(snap) !== JSON.stringify(expected)) {
      out.push({
        rule: "A",
        detail: `differs from unmodified baseline: expected=${JSON.stringify(expected)} actual=${JSON.stringify(snap)}`,
      });
    }
    return out;
  }

  // B1: Old-host read response content is never on screen.
  if (snap.readHost !== null && snap.readHost !== tc.finalHost) {
    out.push({ rule: "B1", detail: `old-host content shown: ${JSON.stringify(snap.texts)}` });
  }

  if (unexpected.length) {
    out.push({ rule: "B1", detail: `unexpected content during swap: ${JSON.stringify(unexpected)}` });
  }

  // B2: Whenever at least one read has settled, the chat never stays in "Loading…" (!loaded && openError === null).
  const isLoadingScreen = !snap.loaded && snap.openError === null;
  const expectsSettlement = tc.kinds.some((kind, idx) => tc.outcomes[idx] !== "hang" || kind === "bg");
  if (expectsSettlement !== hasSettledRead) throw new Error(`${tc.id}: planned and observed settlement disagree`);
  if (isLoadingScreen && hasSettledRead) {
    out.push({
      rule: "B2",
      detail: `stuck in Loading (loaded=false, openError=null) after settled read(s)`,
    });
  }

  return out;
}

interface Read extends Pending<string> {
  host: HostTag;
  result?: "ok" | "err";
}

async function runCase(tc: MatrixCase) {
  vi.clearAllTimers();
  vi.setSystemTime(1_000_000);

  const oneA: Bot = { ...baseBot, name: "p:one", is_default: true, host: makeHost("a.example") };
  const twoA: Bot = { ...baseBot, name: "p:two", display_name: "Two", is_default: false, host: makeHost("a.example") };

  let curBots: Bot[] = tc.chatKind === "main" && tc.initialState === "unloaded" ? [oneA, twoA] : [oneA];
  const targetBot = tc.chatKind === "main" && tc.initialState === "unloaded" ? "p:two" : "p:one";
  const targetKey = tc.chatKind === "main" ? targetBot : folderKey("p:one", "th-1");
  const directNeeded = tc.kinds.filter((k) => k === "direct").length;

  let statusCb: (s: BridgeStatus) => void = () => {};
  let interceptOpens = false;
  let acceptingInitialOpens = true;
  let holdFirstMain = tc.chatKind === "main" && tc.initialState === "unloaded" && directNeeded >= 1;
  let holdDiscard = false;
  let holdRemove = false;

  let firstMainGate: Pending<ChatOpenResult> | null = null;
  let removeGate: Pending<unknown> | null = null;
  const discardGates: Pending<unknown>[] = [];
  const reads: Read[] = [];
  const replies = new Set<string>();
  const jobs: Promise<unknown>[] = [];
  const requestedHosts: unknown[] = [];

  const curHostTag = (): HostTag => (curBots[0]?.host?.host === "b.example" ? "B" : "A");

  const holdRead = <T>(reply: (label: string, host: HostTag) => T) => {
    const host = curHostTag();
    let read: Read;
    const pending = new Promise<T>((resolve, reject) => {
      read = { host, resolve: label => resolve(reply(label, host)), reject };
      reads.push(read);
    });
    void pending.then(() => { read.result = "ok"; }, () => { read.result = "err"; });
    return pending;
  };
  let retries = 0;
  const retryLabel = () => {
    retries++;
    const label = `retry-${curHostTag()}`;
    replies.add(label);
    return label;
  };

  const bridge: BridgeLike = {
    connect: async () => statusCb("open"),
    onAny: () => () => {},
    onStatus: (h) => ((statusCb = h), () => {}),
    request: (async (op: string, params: Record<string, unknown>): Promise<unknown> => {
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots: curBots };
      if (op === "thread.list") {
        if (params.bot === "p:one") {
          return {
            threads: [{ thread: "th-1", title: "Thread 1", cwd: "", started_at: 10, running: false, needs: false, message_count: 1 }],
          };
        }
        return { threads: [] };
      }
      if (op === "chat.open") {
        if (params.existing_only) return mainReply([], "s-peek");
        if (holdFirstMain && params.bot === "p:one") {
          holdFirstMain = false;
          return new Promise<ChatOpenResult>((resolve, reject) => {
            firstMainGate = { resolve, reject };
          });
        }
        if (tc.chatKind === "main" && interceptOpens && params.bot === targetBot) {
          requestedHosts.push(params.expected_peer_host);
          if (!acceptingInitialOpens) {
            const h = curHostTag();
            return mainReply([retryLabel()], `s-retry-${h}`);
          }
          return holdRead((label, host) => mainReply([label], `s-host-${host}`));
        }
        return mainReply(["init"], `s-host-${curHostTag()}`, true);
      }
      if (op === "thread.open") {
        if (tc.chatKind === "thread" && interceptOpens && params.bot === "p:one" && params.thread === "th-1") {
          requestedHosts.push(params.expected_peer_host);
          if (!acceptingInitialOpens) {
            return threadReply([retryLabel()]);
          }
          return holdRead(label => threadReply([label]));
        }
        return threadReply(["init"], true);
      }
      if (op === "chat.discard") {
        if (holdDiscard) {
          return new Promise<unknown>((resolve, reject) => {
            discardGates.push({ resolve, reject });
          });
        }
        return {};
      }
      if (op === "thread.remove") {
        if (holdRemove) {
          return new Promise<unknown>((resolve, reject) => {
            removeGate = { resolve, reject };
          });
        }
        return {};
      }
      return {};
    }) as BridgeLike["request"],
  };

  const store = createStore(bridge, { now: () => Date.now() });

  let usedFirstMainGate = false;
  let usedRemoveGate = false;

  if (tc.chatKind === "main") {
    if (tc.initialState === "loaded") {
      await store.actions.init();
      if (directNeeded > 0) {
        holdDiscard = true;
        for (let d = 0; d < directNeeded; d++) {
          jobs.push(store.actions.discardLost("p:one").catch(() => {}));
        }
        await flush(10);
      }
      interceptOpens = true;
    } else if (directNeeded >= 1) {
      store.dispatch({ type: "ui.roster", roster: ["p:one", "p:two"] });
      interceptOpens = true;
      jobs.push(store.actions.init().catch(() => {}));
      await flush(20);
      const extraDirect = Math.max(0, directNeeded - 1);
      if (extraDirect > 0) {
        holdDiscard = true;
        for (let d = 0; d < extraDirect; d++) {
          jobs.push(store.actions.discardLost("p:two").catch(() => {}));
        }
        await flush(10);
      }
    } else {
      curBots = [oneA, { ...twoA, status: "offline" }];
      store.dispatch({ type: "ui.roster", roster: ["p:one", "p:two"] });
      await store.actions.init();
      curBots = [oneA, twoA];
      store.dispatch({ type: "bots", bots: curBots });
      await flush(6);
      interceptOpens = true;
    }
  } else {
    await store.actions.init();
    if (tc.initialState === "loaded") {
      await store.actions.openThread("p:one", "th-1");
      if (directNeeded > 0) {
        holdDiscard = true;
        for (let d = 0; d < directNeeded; d++) {
          jobs.push(store.actions.discardLost("p:one", "th-1").catch(() => {}));
        }
        await flush(10);
      }
      interceptOpens = true;
    } else {
      const extraDirect = Math.max(0, directNeeded - 1);
      if (extraDirect > 0) {
        holdDiscard = true;
        for (let d = 0; d < extraDirect; d++) {
          jobs.push(store.actions.discardLost("p:one", "th-1").catch(() => {}));
        }
        await flush(10);
      }
      if (directNeeded >= 1) {
        await store.actions.openThread("p:one", "th-1");
        holdRemove = true;
        jobs.push(store.actions.removeThread("p:one", "th-1").catch(() => {}));
        await flush(10);
      }
      interceptOpens = true;
    }
  }

  const launchBg = () => {
    const c = store.getState().chats[targetKey];
    if (c?.loaded && !c.openError && !c.hostChanged) return store.actions.refreshMain(targetKey);
    return tc.chatKind === "main" ? store.actions.selectBot(targetBot) : store.actions.openThread("p:one", "th-1");
  };

  const launchDirect = async () => {
    if (tc.chatKind === "main" && tc.initialState === "unloaded" && !usedFirstMainGate) {
      usedFirstMainGate = true;
      if (!firstMainGate) throw new Error(`${tc.id}: missing initial open`);
      firstMainGate.resolve(mainReply(["first-ok"], "s-one"));
      await flush(20);
      return;
    }
    if (tc.chatKind === "thread" && tc.initialState === "unloaded" && !usedRemoveGate) {
      usedRemoveGate = true;
      if (!removeGate) throw new Error(`${tc.id}: missing thread removal`);
      removeGate.reject(new Error("remove-refused"));
      await flush(14);
      return;
    }
    const g = discardGates.shift();
    if (!g) throw new Error(`${tc.id}: missing discard`);
    g.resolve({});
    await flush(14);
  };

  interface Slot {
    idx: number;
    kind: ReadKind;
    outcome: ReadOutcome;
    expireMs: number;
    read: Read;
    joined: boolean;
    background?: { doneAt?: number };
  }

  const slots: Slot[] = [];
  let elapsed = 0;
  let finishSwap: (() => string[]) | undefined;
  let bgDoneAt: number | undefined;
  const checkBackground = () => {
    for (const slot of slots) {
      if (slot.background && slot.background.doneAt !== bgDoneAt) {
        throw new Error(`${tc.id}: bg ${slot.idx} finished at ${slot.background.doneAt}, expected ${bgDoneAt ?? "pending"}`);
      }
    }
  };

  for (let i = 1; i <= tc.count; i++) {
    if (i > 1) {
      await vi.advanceTimersByTimeAsync(10);
      elapsed += 10;
    }
    if (tc.swapAfter > 0 && i === tc.swapAfter + 1) {
      finishSwap = watchReplies(store, targetKey, tc.finalHost, replies);
      curBots = curBots.map((b) => ({ ...b, host: makeHost("b.example") }));
      store.dispatch({ type: "bots", bots: curBots });
      await flush(10);
    }
    const kind = tc.kinds[i - 1];
    const owner = kind === "bg" ? slots.find(slot => slot.kind === "bg") : undefined;
    const before = reads.length;
    const background: Slot["background"] = kind === "bg" ? {} : undefined;
    if (background) {
      const done = () => { background.doneAt = Date.now(); };
      void launchBg().then(done, done);
      await flush(14);
    } else {
      await launchDirect();
    }

    const opened = reads.length - before;
    if (opened !== (owner ? 0 : 1)) {
      throw new Error(`${tc.id}: slot ${i} expected ${owner ? "join" : "one open"}, saw ${opened} opens`);
    }
    const read = owner?.read ?? reads[before];
    if (!owner && read.host !== hostOfRead(i, tc.swapAfter)) throw new Error(`${tc.id}: wrong host for read ${i}`);
    slots.push({
      idx: i, kind, outcome: tc.outcomes[i - 1], expireMs: elapsed + CHAT_READ_MS,
      read, joined: !!owner, background,
    });
    checkBackground();
  }

  acceptingInitialOpens = false;

  for (const idx1 of tc.order) {
    const slot = slots[idx1 - 1];
    if (slot.joined) continue;
    if (slot.kind === "bg" && slot.outcome === "hang") {
      await vi.advanceTimersByTimeAsync(slot.expireMs - elapsed);
      elapsed = slot.expireMs;
    } else if (slot.outcome === "ok") {
      const label = `msg-r${slot.idx}-${slot.read.host}`;
      replies.add(label);
      slot.read.resolve(label);
    } else if (slot.outcome === "err") {
      slot.read.reject(new Error(`err-r${slot.idx}-${slot.read.host}`));
    }
    await flush(16);
    if ((slot.read.result ?? "hang") !== slot.outcome) throw new Error(`${tc.id}: read ${idx1} did not settle as scheduled`);
    if (slot.kind === "bg") bgDoneAt = Date.now();
    checkBackground();
  }

  const settleHorizon = CHAT_READ_MS + 1_000;
  if (settleHorizon > elapsed) {
    await vi.advanceTimersByTimeAsync(settleHorizon - elapsed);
    elapsed = settleHorizon;
  }
  await flush(16);

  checkBackground();
  const unexpected = finishSwap?.() ?? [];
  const snap = readSnap(store, targetKey);
  const launched = slots.filter(slot => !slot.joined);
  const settled = launched.filter(slot => slot.read.result || slot.background?.doneAt !== undefined).length;
  if (reads.length !== launched.length || launched.some(slot => (slot.read.result ?? "hang") !== slot.outcome)) {
    throw new Error(`${tc.id}: unexpected read count or completion`);
  }
  const expectedHosts = launched.map(slot => slot.read.host === "A" ? "a.example" : "b.example");
  const moved = launched.filter(slot => slot.read.host !== tc.finalHost && slot.read.result);
  if (retries > moved.length) throw new Error(`${tc.id}: unexpected retries: ${retries}`);
  for (let i = 0; i < retries; i++) expectedHosts.push("b.example");
  if (requestedHosts.length !== expectedHosts.length || requestedHosts.some((host, i) => host !== expectedHosts[i])) {
    throw new Error(`${tc.id}: expected targets ${expectedHosts}, got ${requestedHosts}`);
  }
  const fromCurrentHost = (text: string) => parseContent([text]).readHost === tc.finalHost;
  if (tc.swapAfter && [...replies].some(fromCurrentHost) && !snap.texts.some(fromCurrentHost)) {
    throw new Error(`${tc.id}: current host replied but no current message shown`);
  }

  // Clean up any intentionally un-replied gates/handles after taking the final snapshot.
  store.dispose();
  if (!usedFirstMainGate && firstMainGate) {
    (firstMainGate as Pending<ChatOpenResult>).resolve(mainReply(["cleanup"], "s-cleanup"));
  }
  if (!usedRemoveGate && removeGate) {
    (removeGate as Pending<unknown>).resolve({});
  }
  while (discardGates.length) {
    discardGates.shift()?.resolve({});
  }
  for (const slot of slots) {
    if (slot.outcome === "hang" && !slot.joined) slot.read.resolve("cleanup");
  }
  await flush(8);
  vi.clearAllTimers();

  return { snap, unexpected, launched: launched.length, joined: slots.length - launched.length, settled, retries };
}

describe("exhaustive read-order & host-swap matrix (Criteria A, B1, B2)", () => {
  const { cases, coalesced } = buildReadOrderMatrix();
  const dumpOut = process.env.OMHER_MATRIX_OUT;
  const baseline = loadBaseline();
  const allRows: string[] = [];
  const allViolations: string[] = [];
  const byRule: Record<RuleId, number> = { A: 0, B1: 0, B2: 0 };

  const observed = { completed: 0, coalesced: 0, launched: 0, joined: 0, settled: 0, retries: 0 };
  const groups = new Map<string, MatrixCase[]>();
  for (const tc of cases) {
    const gk = `${tc.chatKind}|${tc.initialState}|k${tc.count}|swap${tc.swapAfter}|${tc.kinds.join("+")}|first-${tc.outcomes[0]}`;
    let list = groups.get(gk);
    if (!list) {
      list = [];
      groups.set(gk, list);
    }
    list.push(tc);
  }

  beforeAll(() => {
    vi.useFakeTimers();
  });

  afterAll(() => {
    vi.useRealTimers();
    console.log(
      `MATRIX_SUMMARY ${JSON.stringify({
        totalCases: cases.length,
        observed,
        coalescedCombos: coalesced.length,
        totalViolations: allViolations.length,
        byRule,
      })}`,
    );
    if (dumpOut) {
      writeFileSync(dumpOut, `${allRows.join("\n")}\n`, { encoding: "utf8", flag: "wx" });
    }
    if (allViolations.length > 0) {
      console.log(`MATRIX_VIOLATIONS_COUNT ${allViolations.length}`);
    }
  });

  it("covers all 1,676 no-swap baseline entries and records 36 coalesced bg pairs", () => {
    const noSwapIds = cases.filter((c) => c.swapAfter === 0).map((c) => c.id);
    expect(cases.length).toBe(6596);
    expect(noSwapIds.length).toBe(1676);
    expect(coalesced.length).toBe(36);
    expect(Object.keys(baseline).length).toBe(1676);
    for (const id of noSwapIds) {
      expect(baseline[id]).toBeDefined();
    }
  });

  it("observes one background open and the shared result for each of the 36 coalesced combinations", async () => {
    for (const combo of coalesced) {
      const finalHost = combo.swapAfter ? "B" : "A";
      const { snap, unexpected, joined, settled } = await runCase({
        ...combo,
        id: JSON.stringify(combo),
        finalHost,
        outcomes: combo.kinds.map(() => "ok"),
        order: combo.kinds.map((_, i) => i + 1),
      });
      expect(joined).toBe(combo.kinds.filter(kind => kind === "bg").length - 1);
      expect(settled + joined).toBe(combo.count);
      expect(unexpected).toEqual([]);
      expect(snap).toMatchObject({ loaded: true, openError: null, hostChanged: false, readHost: finalHost });
      observed.coalesced++;
    }
  });

  it("accepts cached and merged current messages and remembers invalid intermediate replies", () => {
    const store = createStore({
      connect: async () => {},
      onAny: () => () => {},
      onStatus: () => () => {},
      request: async () => { throw new Error("unexpected request"); },
    });
    const show = (...texts: string[]) => store.dispatch({
      type: "chat.opened", bot: "one", res: mainReply(texts, "session"), now: Date.now(),
    });
    show("init");
    const replies = new Set(["msg-r1-A", "msg-r2-B", "msg-r3-B", "msg-r4-B", "retry-B"]);
    const good = watchReplies(store, "one", "B", replies);
    show("init");
    show("msg-r2-B", "msg-r3-B", "msg-r4-B");
    show("retry-B");
    expect(readSnap(store, "one").texts).toEqual(["retry-B", "msg-r3-B", "msg-r4-B"]);
    expect(good()).toEqual([]);

    const bad = watchReplies(store, "one", "B", replies);
    show("msg-r2-B", "msg-r1-A", "unknown", "msg-r9-B");
    show("retry-B", "msg-r2-B", "msg-r3-B", "msg-r4-B");
    expect(readSnap(store, "one").texts).toEqual(["retry-B", "msg-r2-B", "msg-r3-B", "msg-r4-B"]);
    expect(bad()).toEqual(["msg-r1-A", "unknown", "msg-r9-B"]);
    store.dispose();
  });

  for (const [groupKey, groupCases] of groups) {
    it(`satisfies Criteria A/B1/B2 for ${groupKey} (${groupCases.length} sequences)`, async () => {
      const groupViolations: string[] = [];
      for (const tc of groupCases) {
        const { snap, unexpected, launched, joined, settled, retries } = await runCase(tc);
        observed.completed++;
        observed.launched += launched;
        observed.joined += joined;
        observed.settled += settled;
        observed.retries += retries;
        const broken = checkCriteria(tc, snap, baseline, unexpected, settled > 0);
        for (const b of broken) {
          byRule[b.rule] += 1;
          const line = `[${b.rule}] ${tc.id} -> ${b.detail}`;
          groupViolations.push(line);
          allViolations.push(line);
        }
        if (dumpOut) {
          allRows.push(
            JSON.stringify({
              id: tc.id,
              chatKind: tc.chatKind,
              initialState: tc.initialState,
              count: tc.count,
              swapAfter: tc.swapAfter,
              finalHost: tc.finalHost,
              kinds: tc.kinds,
              outcomes: tc.outcomes,
              order: tc.order,
              snap,
              violations: broken,
            }),
          );
        }
      }
      if (groupViolations.length > 0) {
        for (const v of groupViolations) console.log(`MATRIX_VIOLATION ${v}`);
      }
      expect(groupViolations).toEqual([]);
    });
  }
});

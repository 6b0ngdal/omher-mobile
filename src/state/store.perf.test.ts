import { describe, expect, it, vi } from "vitest";
import { createStore, type BridgeLike } from "./store";
import type { BridgeStatus } from "../lib/bridge";
import type { ModelOptions } from "../lib/protocol";

const OPTS_V1: ModelOptions = {
  providers: [{ slug: "openrouter", name: "OpenRouter", models: ["m1"] }],
  current: { model: "m1", provider: "openrouter", reasoning: "high" },
  reasoning_levels: ["low", "high"],
};

const OPTS_V2: ModelOptions = {
  providers: [
    { slug: "openrouter", name: "OpenRouter", models: ["m1"] },
    { slug: "openai-codex", name: "OpenAI Codex", models: ["gpt-6-sol"] },
  ],
  current: { model: "gpt-6-sol", provider: "openai-codex", reasoning: "ultra" },
  reasoning_levels: ["low", "high", "ultra"],
};

function makeFixture() {
  const ops: Array<{ op: string; params: Record<string, unknown> }> = [];
  const bots = [
    { name: "kami", display_name: "Kami", is_default: true, model: "m1", provider: "openrouter", description: "", status: "online" as const, running: false },
    { name: "friren", display_name: "Friren", is_default: false, model: "m1", provider: "openrouter", description: "", status: "online" as const, running: false },
  ];
  let chatOpenResolve: (() => void) | null = null;
  let blockFirstChatOpen = false;
  let statusHandler: ((status: BridgeStatus) => void) | null = null;
  const modelByBot: Record<string, ModelOptions> = { kami: OPTS_V1, friren: OPTS_V1 };
  const bridge: BridgeLike = {
    connect: async () => {
      statusHandler?.("open");
    },
    onAny: () => () => {},
    onStatus: (h) => {
      statusHandler = h;
      return () => {};
    },
    request: (async (op: string, params: Record<string, unknown>) => {
      ops.push({ op, params });
      if (op === "hello") return { bridge: "mock", version: "test", hermes: { home: "/scratch" } };
      if (op === "bots.list") return { bots };
      if (op === "chat.open") {
        if (blockFirstChatOpen && params.bot === "kami") {
          blockFirstChatOpen = false;
          await new Promise<void>((r) => { chatOpenResolve = r; });
        }
        return { session_id: `s-${String(params.bot)}`, messages: [], running: false, model: "m1", provider: "openrouter", reasoning: "high" };
      }
      if (op === "elsewhere.list") return { sessions: [] };
      if (op === "routines.list") return { routines: [] };
      if (op === "automations.list") return { automations: [] };
      if (op === "bots.platforms") return { available: true, bots: {} };
      if (op === "thread.list") return { threads: [] };
      if (op === "models.options") return structuredClone(modelByBot[String(params.bot)] ?? OPTS_V1);
      if (op === "chat.set_model") return { ...OPTS_V1.current, model: params.model };
      return {};
    }) as BridgeLike["request"],
  };
  return {
    ops,
    bridge,
    setModels(bot: string, next: ModelOptions) { modelByBot[bot] = next; },
    emitStatus(status: BridgeStatus) { statusHandler?.(status); },
    blockChatOpen() { blockFirstChatOpen = true; },
    releaseChatOpen() { chatOpenResolve?.(); chatOpenResolve = null; },
  };
}

describe("store shell recovery and perf guards", () => {
  it("a slow phone model check cannot undo a later local choice", async () => {
    const f = makeFixture();
    const store = createStore(f.bridge);
    try {
      await store.actions.init();
      vi.stubGlobal("window", { matchMedia: () => ({ matches: true }) });
      await store.actions.selectBot("friren");
      const opens = () => f.ops.filter(x => x.op === "chat.open" && x.params.bot === "kami");
      const before = opens().length;
      await store.actions.selectBot("kami");
      expect(opens()).toHaveLength(before);
      await store.actions.selectBot("friren");
      f.setModels("kami", OPTS_V2);
      f.blockChatOpen();
      const returning = store.actions.selectBot("kami");
      await vi.waitFor(() => expect(opens()).toHaveLength(before + 1));
      await store.actions.setModel({ model: "local" });
      f.releaseChatOpen();
      await returning;
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(store.getState().chats.kami?.model).toBe("local");
    } finally {
      f.releaseChatOpen();
      vi.unstubAllGlobals();
      store.dispose();
    }
  });

  it("starts automations.list and bots.platforms independently without blocking on chat.open", async () => {
    const f = makeFixture();
    f.blockChatOpen();
    const store = createStore(f.bridge, { startAtHome: true });
    try {
      const boot = store.actions.init();
      await new Promise((r) => setTimeout(r, 20));
      expect(f.ops.some((x) => x.op === "chat.open" && x.params.bot === "kami")).toBe(true);
      expect(f.ops.some((x) => x.op === "automations.list")).toBe(true);
      expect(f.ops.some((x) => x.op === "bots.platforms")).toBe(true);
      f.releaseChatOpen();
      await boot;
    } finally {
      store.dispose();
    }
  });

  it("refreshes models.options on repeat bot switches while skipping unchanged metadata dispatches", async () => {
    const f = makeFixture();
    const store = createStore(f.bridge);
    try {
      await store.actions.init();
      await store.actions.selectBot("friren");

      // 1. Same catalog: re-queries for freshness, but does not emit extra notifications for unchanged data
      const beforeSame = f.ops.length;
      let notifications = 0;
      const unsub = store.subscribe(() => { notifications += 1; });
      await store.actions.selectBot("kami");
      unsub();
      const sameDelta = f.ops.slice(beforeSame);
      expect(sameDelta.some((x) => x.op === "models.options" && x.params.bot === "kami")).toBe(true);
      expect(notifications).toBe(1);

      // 2. External change (CLI auth add / TUI /model): reflected immediately on switching back
      await store.actions.selectBot("friren");
      f.setModels("kami", OPTS_V2);
      await store.actions.selectBot("kami");
      expect(store.getState().models.kami?.current.model).toBe("gpt-6-sol");
      expect(store.getState().models.kami?.current.reasoning).toBe("ultra");
      expect(store.getState().models.kami?.providers.map((p) => p.slug)).toContain("openai-codex");
    } finally {
      store.dispose();
    }
  });

  it("refreshes models.options on reconnect resync so external provider changes are picked up", async () => {
    const f = makeFixture();
    const store = createStore(f.bridge);
    try {
      await store.actions.init();
      expect(store.getState().models.kami?.current.model).toBe("m1");

      f.emitStatus("closed");
      f.setModels("kami", OPTS_V2);
      f.emitStatus("open");
      await new Promise((r) => setTimeout(r, 40));
      expect(store.getState().models.kami?.current.model).toBe("gpt-6-sol");
      expect(store.getState().models.kami?.current.reasoning).toBe("ultra");
    } finally {
      store.dispose();
    }
  });
});

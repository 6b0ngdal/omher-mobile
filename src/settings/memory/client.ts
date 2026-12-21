// Typed bridge client for the five OMH memory RPC ops (`memory.summary`, `memory.reflect`,
// `memory.export_wiki`, `memory.export_icons`, `memory.sync_discord_emoji`).
// Keeps its own small BridgeClient connection, matching `src/items/client.ts`.
import { BridgeClient } from "../../lib/bridge";

export interface MemorySummary {
  bot: string;
  approved_count: number;
  drawer_count: number;
  graph_entities: number;
  graph_edges: number;
  wing_count: number;
  recall_glyphs: Record<string, string>;
  discord_connected: boolean;
  discord_emoji_synced: boolean;
}

export interface MemoryReflectResult {
  ok: boolean;
  entities: number;
  edges: number;
  duplicate_clusters: number;
  contradiction_candidates: number;
}

export interface MemoryWikiExportResult {
  ok: boolean;
  output_dir: string;
  files_written: number;
  record_count: number;
}

export interface MemoryIconExportResult {
  ok: boolean;
  dir: string;
  svg: string;
  png: string;
}

export interface MemoryDiscordSyncResult {
  ok: boolean;
  bot: string;
  emoji_name: string;
  emoji_id: string;
  glyph: string;
  created: boolean;
}

export interface MemoryApi {
  watch?(onOpen: (open: boolean) => void): () => void;
  summary(bot: string): Promise<MemorySummary>;
  reflect(bot: string): Promise<MemoryReflectResult>;
  exportWiki(outputDir: string, includeDrawers: boolean, bot: string): Promise<MemoryWikiExportResult>;
  exportIcons(outputDir: string, bot: string): Promise<MemoryIconExportResult>;
  syncDiscordEmoji(bot: string): Promise<MemoryDiscordSyncResult>;
}

type RequestFn = (op: string, params: Record<string, unknown>, options: { immediate: true; timeoutMs: number }) => Promise<unknown>;

export function createMemoryApi(): MemoryApi {
  const client = new BridgeClient();
  const request = client.request.bind(client) as unknown as RequestFn;
  // A mutation belongs to the connection whose summary the user saw. Never queue it behind a reconnect.
  const immediate = { immediate: true, timeoutMs: 120_000 } as const;
  return {
    watch(onOpen) {
      const off = client.onStatus((status) => {
        if (status !== "connecting") onOpen(status === "open");
      });
      void client.connect().catch(() => {}); // closing the page also cancels a pending first connection
      return () => {
        off();
        client.close();
      };
    },
    summary: bot => request("memory.summary", { bot }, immediate) as Promise<MemorySummary>,
    reflect: bot => request("memory.reflect", { bot }, immediate) as Promise<MemoryReflectResult>,
    exportWiki: (outputDir, includeDrawers, bot) =>
      request("memory.export_wiki", { bot, output_dir: outputDir, include_drawers: includeDrawers }, immediate) as Promise<MemoryWikiExportResult>,
    exportIcons: (outputDir, bot) =>
      request("memory.export_icons", { bot, output_dir: outputDir }, immediate) as Promise<MemoryIconExportResult>,
    syncDiscordEmoji: bot => request("memory.sync_discord_emoji", { bot }, immediate) as Promise<MemoryDiscordSyncResult>,
  };
}

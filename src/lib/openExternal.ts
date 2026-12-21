import { phonePage } from "../app/remote";

function browserLink(url: string, appLinks: boolean): string | null {
  const raw = url.trim();
  if (/[\r\n\t]/.test(raw)) return null;
  const web = /^https?:\/\//i.test(raw);
  const mail = /^mailto:(?!\/\/)/i.test(raw);
  const thread = raw.startsWith("slack://channel?") || raw.startsWith("discord://discord.com/channels/");
  if (!web && !mail && !(appLinks && thread)) return null;
  try {
    const link = new URL(raw);
    return link.username || link.password ? null : link.href;
  } catch {
    return null;
  }
}

/** The relay's browser opener accepts web and mail links only. Keep the reply action independent. */
export function threadLink(url?: string | null): string | null {
  if (!url) return null;
  return phonePage() ? browserLink(url, false) : url;
}

// Open a thread in its own app, or a message's http(s) link (a link chip) in the default browser. In the
// desktop app this goes through the Tauri command, which accepts only those (rule 22); in a plain browser
// (dev, e2e) it opens a new tab.
export async function openExternal(url: string): Promise<void> {
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
  if (w.__TAURI_INTERNALS__) {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_external", { url });
    return;
  }
  const link = browserLink(url, !phonePage());
  if (link) window.open(link, "_blank", "noopener");
}

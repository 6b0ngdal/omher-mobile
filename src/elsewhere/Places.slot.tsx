// Header chip: "3 other places" with the app mark of each place the bot is in (Slack, Discord, …);
// toggles the Details panel.
import type { SlotProps } from "../features";
import { useStore } from "../state/store";
import { SourceIcon } from "../ui";
import { sourceList, sourceName } from "./format";
import "./elsewhere.css";
import { t } from "../i18n";

export const slot = "headerPlaces";

export default function Places({ bot, inline }: SlotProps["headerPlaces"]) {
  const s = useStore();
  const away = s.elsewhere[bot.name] ?? [];
  if (away.length === 0) return null;
  const open = s.ui.panelOpen;
  const sources = [...new Set(away.map((a) => a.source))];
  const count = away.length === 1 ? t("pl.one") : t("pl.many", { n: away.length });
  if (inline) {
    const label = `${count} · ${sourceList(sources)}`;
    return (
      <span className="ew-pd" role="img" aria-label={label} title={label} data-testid="places">
        {sources.slice(0, 2).map(src => <SourceIcon key={src} source={src} size={12} />)}
        {sources.length > 2 && <span>+{sources.length - 2}</span>}
      </span>
    );
  }
  return (
    <button
      type="button"
      className={`ew-places${open ? " on" : ""}`}
      onClick={() => s.togglePanel()}
      aria-expanded={open}
      title={t("pl.where", { bot: bot.display_name })}
      data-testid="places"
    >
      <span className="ew-pd" title={sources.map(sourceName).join(", ")}>
        {sources.map((src) => (
          <SourceIcon key={src} source={src} size={12} />
        ))}
      </span>
      <span data-testid="places-label">
        {count}
      </span>
    </button>
  );
}

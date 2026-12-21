import type { Bot } from "../../lib/protocol";
import type { Chat } from "../../state/store";
import { useStore } from "../../state/store";
import { slots } from "../../features";
import { Avatar, Pill } from "../../ui";
import { isMac } from "../../app/shortcuts";
import { reasoningLabel, reasoningPill } from "../model/levels";
import { t } from "../../i18n";
import { useNarrow } from "../../app/narrow";
import { PanelButton } from "./PanelButton";
import { SshMarker } from "../../peers/SshMarker";
import { prettyModelName } from "../../sessions/termSlash";
import { modelName } from "../../runs/format";

export { reasoningLabel };

/** Header: avatar + name (toggles Details), the places chip slot, and on the right the model control plus the
 *  right panel's button. */
export function Header({ bot, chat }: { bot: Bot; chat: Chat | undefined }) {
  const s = useStore();
  const narrow = useNarrow();
  const Places = slots.headerPlaces;
  const Picker = slots.modelPicker;
  const model = chat?.model || bot.model;
  const reasoning = reasoningPill(chat?.reasoning ?? "", chat?.reasoningWire);
  return (
    <header className="head" data-testid="header">
      <button
        type="button"
        className="who-btn"
        onClick={() => s.togglePanel()}
        aria-expanded={s.ui.panelOpen}
        title={t("head.details", { key: isMac() ? "⌘." : "Ctrl+." })}
        data-testid="who"
      >
        {!narrow && <Avatar bot={bot.name} size={26} />}
        <span className="head-title">{bot.display_name}</span>
        {narrow && Places && <Places bot={bot} inline />}
      </button>
      {bot.host && <SshMarker bot={bot} full testId="head-ssh" />}
      {!narrow && Places && <Places bot={bot} />}
      <div className="head-right" data-testid="head-right">
        {Picker ? (
          <Picker bot={bot} chat={chat} />
        ) : (
          <Pill as="span" className="model-pill">
            <span data-testid="model-label" title={model}>
              {narrow ? prettyModelName(model, modelName(model), "toolbar") : model}
            </span>
            {!narrow && reasoning && (
              <>
                <span className="sep" />
                <span className="eff">{reasoning}</span>
              </>
            )}
          </Pill>
        )}
        <PanelButton bot={bot} />
      </div>
    </header>
  );
}

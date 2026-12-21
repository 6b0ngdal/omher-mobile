// The model rows of a menu: one list, newest release first, one row per family, older versions behind a search,
// the model in use pinned first and checked, and each row's provider as a quiet word at its end.
import type { ReactNode } from "react";
import { t } from "../../i18n";
import { ModelIcon } from "../../ui";
import { CheckIcon } from "./CheckIcon";
import type { ListRow } from "./modelSearch";
import { providerLabel } from "./modelSearch";

export function ModelList({
  rows,
  isOn,
  active,
  keyboard = true,
  disabled,
  onPick,
  onHover,
  icon,
}: {
  rows: ListRow[];
  isOn: (r: ListRow) => boolean;
  active: number;
  keyboard?: boolean;
  disabled?: boolean;
  onPick: (r: ListRow) => void;
  onHover: (i: number) => void;
  icon?: (r: ListRow) => ReactNode;
}) {
  const pinned = rows.filter((r) => r.pinned).length;
  return (
    <div role="group" aria-label={t("mp.title")} data-testid="model-group">
      {rows.map((r, at) => {
        const on = isOn(r);
        const hot = keyboard && at === active;
        return (
          <button
            key={`${r.provider.slug}/${r.model}`}
            type="button"
            className={`mp-opt${on ? " on" : ""}${hot ? " kb" : ""}`}
            aria-pressed={on}
            data-active={hot}
            data-older={r.older || undefined}
            data-pinned={r.pinned || undefined}
            data-pinned-last={r.pinned && at === pinned - 1 && rows.length > pinned ? true : undefined}
            disabled={disabled}
            onClick={() => onPick(r)}
            onMouseMove={() => keyboard && at !== active && onHover(at)}
            data-testid="model-opt"
          >
            {icon ? icon(r) : <ModelIcon model={r.model} provider={`${r.provider.slug} ${r.provider.name}`} size={13} />}
            <span className="mp-n" title={r.label === r.model ? undefined : r.model}>
              {r.label}
            </span>
            {r.older && (
              <span className="mp-old" data-testid="model-older">
                {t("mp.older")}
              </span>
            )}
            {r.provider.slug && (
              <span className="mp-by" data-testid="model-provider">
                {providerLabel(r.provider)}
              </span>
            )}
            <span className="mp-ck">
              <CheckIcon />
            </span>
          </button>
        );
      })}
    </div>
  );
}

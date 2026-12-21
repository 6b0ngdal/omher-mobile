/** Set once the person picks a panel tab themselves; until then the button opens on Plans. */
const PICKED_KEY = "omher.panelPicked";
export const tabPicked = () => {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(PICKED_KEY) === "1";
  } catch {
    return false;
  }
};
export const markTabPicked = () => {
  try {
    if (typeof localStorage !== "undefined") localStorage.setItem(PICKED_KEY, "1");
  } catch {
    /* no storage: the button keeps opening on Plans */
  }
};

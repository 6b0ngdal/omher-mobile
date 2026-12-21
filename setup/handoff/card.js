const section = document.querySelector("#card");
const badge = document.querySelector("#status-badge");
const phoneGlyph = document.querySelector("#phone-glyph");
const title = document.querySelector("#title");
const hint = document.querySelector("#hint");
const qrBlock = document.querySelector("#qr-block");
const qrSvg = document.querySelector("#qr-svg");
const addressBlock = document.querySelector("#address-block");
const addressEl = document.querySelector("#address");
const addressLabel = document.querySelector("#address-label");
const copyRow = document.querySelector("#copy-row");
const copyBtn = document.querySelector("#copy-btn");
const copyLabel = copyBtn.querySelector("span");
const copyFeedback = document.querySelector("#copy-feedback");
const actionEl = document.querySelector("#action");

const SVG_NS = "http://www.w3.org/2000/svg";
let previousKey = "";
let currentAddress = "";
let currentGeneration = -1;

function renderQR(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    qrBlock.hidden = true;
    // SVGElement has no `hidden` property; toggle the attribute directly.
    phoneGlyph.toggleAttribute("hidden", true);
    qrSvg.replaceChildren();
    return;
  }
  const size = rows.length;
  const quiet = 4;
  const total = size + quiet * 2;
  qrSvg.setAttribute("viewBox", `0 0 ${total} ${total}`);
  qrSvg.setAttribute("width", "222");
  qrSvg.setAttribute("height", "222");
  const bg = document.createElementNS(SVG_NS, "rect");
  bg.setAttribute("width", String(total));
  bg.setAttribute("height", String(total));
  bg.setAttribute("fill", "#ffffff");
  const fragments = [bg];
  for (let y = 0; y < size; y++) {
    const row = rows[y];
    for (let x = 0; x < size; x++) {
      if (row[x] !== "1") continue;
      const cell = document.createElementNS(SVG_NS, "rect");
      cell.setAttribute("x", String(x + quiet));
      cell.setAttribute("y", String(y + quiet));
      cell.setAttribute("width", "1");
      cell.setAttribute("height", "1");
      cell.setAttribute("fill", "#000000");
      fragments.push(cell);
    }
  }
  qrSvg.replaceChildren(...fragments);
  qrBlock.hidden = false;
  phoneGlyph.toggleAttribute("hidden", false);
}

function paint(card) {
  const key = JSON.stringify(card);
  if (key === previousKey) return;
  previousKey = key;

  section.dataset.state = card.state;
  badge.textContent = card.statusLabel || "Checking";
  title.textContent = card.title;
  hint.textContent = card.hint || "";
  actionEl.textContent = card.action;

  if (card.generation !== currentGeneration) {
    currentGeneration = card.generation;
    copyLabel.textContent = "Copy address";
    copyFeedback.textContent = "";
    delete copyFeedback.dataset.tone;
  }

  renderQR(card.qr);

  if (card.address && card.canCopy) {
    currentAddress = card.address;
    addressEl.textContent = card.address;
    addressLabel.textContent = "Sign-in address";
    delete addressEl.dataset.plain;
    copyRow.hidden = false;
    addressBlock.hidden = false;
  } else if (card.address && card.connected) {
    // Reference only: no QR, no copy control, just the confirmed address.
    currentAddress = "";
    addressEl.textContent = card.address;
    addressLabel.textContent = "Connected address";
    addressEl.dataset.plain = "";
    copyRow.hidden = true;
    addressBlock.hidden = false;
  } else {
    currentAddress = "";
    addressEl.textContent = "";
    addressBlock.hidden = true;
  }
}

const unavailable = {
  state: "blocked",
  statusLabel: "Unavailable",
  title: "Connection details unavailable",
  hint: "The previous connection details have been hidden.",
  action: "Check the setup window and try again.",
  address: null,
  qr: null,
  canCopy: false,
  generation: -1,
};

function selectAddress() {
  const selection = window.getSelection();
  if (!selection) return;
  const range = document.createRange();
  range.selectNodeContents(addressEl);
  selection.removeAllRanges();
  selection.addRange(range);
}

copyBtn.addEventListener("click", async () => {
  if (!currentAddress) return;
  try {
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== "function") {
      throw new Error("clipboard-unavailable");
    }
    await navigator.clipboard.writeText(currentAddress);
    copyLabel.textContent = "Copied";
    copyFeedback.dataset.tone = "ok";
    copyFeedback.textContent = "Paste into your phone browser. Copying alone does not connect your phone.";
  } catch {
    selectAddress();
    copyLabel.textContent = "Copy manually";
    copyFeedback.dataset.tone = "warn";
    copyFeedback.textContent = "Clipboard access blocked. Copy the selected address manually.";
  }
});

async function refresh() {
  try {
    const response = await fetch("state", { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!response.ok) throw new Error("state-unavailable");
    paint((await response.json()) ?? unavailable);
  } catch {
    paint(unavailable);
  }
  setTimeout(refresh, 1500);
}

refresh();

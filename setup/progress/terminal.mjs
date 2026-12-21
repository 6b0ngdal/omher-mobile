// Interactive mode is opt-in: never take over an agent's input stream.
export function showTerminal(progress, { input, output = process.stdout } = {}) {
  if (!input?.isTTY || !output.isTTY || process.env.TERM === "dumb") {
    return progress.subscribe(card => output.write(`${card.lines.join("\n")}\n`));
  }
  const raw = input.isRaw;
  const paused = !input.readableFlowing;
  let expanded = false;
  let offset = 0;
  let closed = false;
  const capacity = () => Math.max(1, output.rows - 8);
  function draw() {
    const card = progress.read();
    if (!card) return;
    const rows = ["Bongdal Pocket", "", ...card.lines, "",
      expanded ? "H Hide history   J/K Scroll   Q Close" : "H Show history   Q Close"];
    if (expanded) {
      offset = Math.min(offset, Math.max(0, card.history.length - capacity()));
      rows.push(...card.history.slice().reverse().slice(offset, offset + capacity()));
    }
    output.write(`\x1b[H\x1b[J${rows.join("\n")}`);
  }
  function key(data) {
    switch (String(data).toLowerCase()) {
      case "h": expanded = !expanded; offset = 0; break;
      case "j": offset++; break;
      case "k": offset = Math.max(0, offset - 1); break;
      case "\x03":
      case "q": return close();
      default: return;
    }
    draw();
  }
  function close() {
    if (closed) return;
    closed = true;
    unsubscribe();
    input.off("data", key);
    input.off("end", close);
    output.off("resize", draw);
    input.setRawMode(raw);
    if (paused) input.pause();
    output.write("\x1b[?1049l");
  }
  input.setRawMode(true);
  output.write("\x1b[?1049h");
  const unsubscribe = progress.subscribe(draw);
  input.on("data", key).once("end", close).resume();
  output.on("resize", draw);
  return close;
}

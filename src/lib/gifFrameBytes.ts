/** Bound what the GIF decoder may composite, including sparse animations whose tiny
 *  patches update an entire large canvas. Leave LZW and display timing to the browser. */
export function gifFrameBytes(b: Uint8Array): number | null {
  if (b.length < 14 || b[0] !== 71 || b[1] !== 73 || b[2] !== 70 || b[3] !== 56 ||
      (b[4] !== 55 && b[4] !== 57) || b[5] !== 97) return null;
  const word = (at: number) => b[at] | (b[at + 1] << 8);
  const table = (flags: number) => (flags & 128) ? 3 * (2 << (flags & 7)) : 0;
  const width = word(6);
  const height = word(8);
  const pixels = width * height;
  if (!pixels || pixels > 8_000_000) return null;
  let frames = 0;
  let at = 13 + table(b[10]);
  while (at < b.length) {
    const kind = b[at++];
    if (kind === 0x3b) return frames && at === b.length ? pixels * 4 * frames : null;
    if (kind === 0x21) {
      at++; // extension label
    } else if (kind === 0x2c) {
      if (at + 9 > b.length || ++frames > 256 || pixels * frames > 16_000_000) return null;
      const w = word(at + 4);
      const h = word(at + 6);
      if (!w || !h || word(at) + w > width || word(at + 2) + h > height) return null;
      at += 9 + table(b[at + 8]);
      const lzw = b[at++];
      if (lzw < 2 || lzw > 8 || !b[at]) return null;
    } else return null;
    // Image data and extension data both end with a zero-length sub-block.
    while (at < b.length && b[at]) at += 1 + b[at];
    if (at >= b.length) return null;
    at++;
  }
  return null;
}

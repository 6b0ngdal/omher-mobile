import { isDedicatedOrigin } from "../connect/access.mjs";

// QR version 3-L: 29 modules, one block of 55 data + 15 parity bytes.
// The fixed profile keeps the two short fixture origins readable at 320px.
const side = 29;
const dataSize = 55;
const paritySize = 15;

function multiply(x, y) {
  let product = 0;
  while (y) {
    if (y & 1) product ^= x;
    y >>= 1;
    x <<= 1;
    if (x & 256) x ^= 0x11d;
  }
  return product;
}

function words(origin) {
  // Byte mode, eight-bit count, ASCII origin and four terminating zero bits.
  const bytes = [0x40 | (origin.length >> 4)];
  let high = origin.length << 4;
  for (const char of origin) {
    const byte = char.charCodeAt(0);
    bytes.push((high & 240) | (byte >> 4));
    high = byte << 4;
  }
  bytes.push(high & 240);
  for (let i = 0; bytes.length < dataSize; i++) bytes.push(i % 2 ? 0x11 : 0xec);

  // Divide by the monic Reed-Solomon generator with roots 2^0 through 2^14.
  const generator = [1];
  let root = 1;
  for (let i = 0; i < paritySize; i++) {
    generator.push(0);
    for (let j = i + 1; j > 0; j--) generator[j] ^= multiply(generator[j - 1], root);
    root = multiply(root, 2);
  }
  const parity = Array(paritySize).fill(0);
  for (const byte of bytes) {
    const lead = byte ^ parity.shift();
    parity.push(0);
    for (let j = 0; j < paritySize; j++) parity[j] ^= multiply(generator[j + 1], lead);
  }
  return [...bytes, ...parity];
}

// Return rows, never markup. The renderer adds the four-module quiet zone.
export function fixtureQR(origin) {
  if (!isDedicatedOrigin(origin) || !new URL(origin).hostname.endsWith(".example")) {
    throw new TypeError("Expected a reserved fixture origin");
  }
  if (origin.length > dataSize - 2) return null;
  const grid = Array.from({ length: side }, () => Array(side).fill(null));
  for (let i = 0; i < side; i++) grid[6][i] = grid[i][6] = i % 2 === 0;
  for (const [cx, cy] of [[3, 3], [25, 3], [3, 25], [22, 22]]) {
    const alignment = cx === 22;
    const radius = alignment ? 2 : 4;
    for (let y = Math.max(0, cy - radius); y <= Math.min(side - 1, cy + radius); y++) {
      for (let x = Math.max(0, cx - radius); x <= Math.min(side - 1, cx + radius); x++) {
        const distance = Math.max(Math.abs(x - cx), Math.abs(y - cy));
        grid[y][x] = alignment ? distance !== 1 : distance < 2 || distance === 3;
      }
    }
  }
  // Both copies of format L, mask 0, including BCH protection.
  const format = 0x77c4;
  for (let i = 0; i < 15; i++) {
    const bit = Boolean(format & (1 << i));
    if (i < 8) grid[i < 6 ? i : i + 1][8] = bit;
    else grid[8][i === 8 ? 7 : 14 - i] = bit;
    if (i < 8) grid[8][side - 1 - i] = bit;
    else grid[side - 15 + i][8] = bit;
  }
  grid[side - 8][8] = true;
  const data = words(origin);
  let index = 0;
  let upward = true;
  for (let right = side - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let row = 0; row < side; row++) {
      const y = upward ? side - row - 1 : row;
      for (const x of [right, right - 1]) {
        if (grid[y][x] !== null) continue;
        const byte = data[index >> 3] ?? 0; // seven remainder bits
        const bit = Boolean(byte & (128 >> (index % 8)));
        grid[y][x] = bit !== ((x + y) % 2 === 0);
        index++;
      }
    }
    upward = !upward;
  }
  return grid.map(row => row.map(Number).join(""));
}

// ASCII streams keep PDF byte offsets independent of the test runner's locale.
function content(title, korean, color, rotated) {
  const hex = Buffer.from(korean, "utf16le").swap16().toString("hex");
  const stream = [
    rotated ? "0 1 -1 0 432 0 cm" : "",
    "0.08 0.11 0.16 rg",
    `BT /F1 28 Tf 28 354 Td (${title}) Tj ET`,
    `BT /F2 18 Tf 28 314 Td <${hex}> Tj ET`,
    `${color} rg 28 40 304 220 re f`,
    "1 g 62 105 m 130 105 l 130 207 l f",
    "138 105 m 176 105 l 138 172 l f",
    "53 98 m 185 98 l 164 80 l 74 80 l f",
    "",
  ].join("\n");
  return `<< /Length ${stream.length} >>\nstream\n${stream}endstream`;
}

export function samplePdf() {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 432] /Contents 5 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 432 360] /Rotate 90 /Contents 6 0 R >>",
    content("First light", "아침 바다", "0.78 0.13 0.04", false),
    content("Blue tide", "푸른 물결", "0.05 0.24 0.84", true),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    "<< /Type /Font /Subtype /Type0 /BaseFont /HYGoThic-Medium /Encoding /UniKS-UCS2-H /DescendantFonts [9 0 R] >>",
    "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HYGoThic-Medium /FontDescriptor 10 0 R /CIDSystemInfo << /Registry (Adobe) /Ordering (Korea1) /Supplement 1 >> >>",
    "<< /Type /FontDescriptor /FontName /HYGoThic-Medium /Flags 4 /FontBBox [0 -200 1000 900] /Ascent 900 /Descent -200 /ItalicAngle 0 /CapHeight 700 /StemV 80 >>",
  ];
  let pdf = "%PDF-1.4\n% A /Type /Page in a comment is not a page.\n";
  const count = objects.length + 1;
  let xref = `xref\n0 ${count}\n0000000000 65535 f \n`;
  for (const [i, body] of objects.entries()) {
    xref += `${String(pdf.length).padStart(10, "0")} 00000 n \n`;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
  }
  return `${pdf}${xref}trailer\n<< /Size ${count} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

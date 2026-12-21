import { describe, expect, it } from "vitest";
import { isTermMediaPath, termMediaKind, unpackTermMedia } from "../../lib/termMedia";
import { isGifBase64, parseInlineGif, parseOmherMedia } from "./media-overlay";

describe("termMedia helpers", () => {
  it("recognizes passive image, GIF, and video paths and rejects scripts/SVG", () => {
    expect(termMediaKind("/tmp/hero.png")).toBe("image");
    expect(termMediaKind("out/photo.JPEG")).toBe("image");
    expect(termMediaKind("./anim.gif")).toBe("gif");
    expect(termMediaKind("~/videos/demo.mp4")).toBe("video");
    expect(termMediaKind("clip.mov")).toBe("video");
    expect(termMediaKind("clip.webm")).toBe("video");
    for (const bad of ["icon.svg", "page.html", "run.sh", ".png", "README", "notes.txt"]) {
      expect(isTermMediaPath(bad), bad).toBe(false);
    }
  });

  it("unpacks framed binary term_media_read payloads", () => {
    const meta = new TextEncoder().encode(JSON.stringify({ name: "a.png", kind: "image", mime: "image/png", size: 4, mtime_ms: 123 }));
    const body = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const buf = new ArrayBuffer(4 + meta.byteLength + body.byteLength);
    const dv = new DataView(buf);
    dv.setUint32(0, meta.byteLength, false);
    new Uint8Array(buf, 4, meta.byteLength).set(meta);
    new Uint8Array(buf, 4 + meta.byteLength).set(body);

    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    let revoked = "";
    URL.createObjectURL = () => "blob:test-media";
    URL.revokeObjectURL = (u) => {
      revoked = u;
    };
    try {
      const loaded = unpackTermMedia(buf);
      expect(loaded).not.toBeNull();
      expect(loaded?.name).toBe("a.png");
      expect(loaded?.kind).toBe("image");
      expect(loaded?.size).toBe(4);
      const mismatch = new TextEncoder().encode(new TextDecoder().decode(meta).replace('"size":4', '"size":1'));
      new Uint8Array(buf, 4, mismatch.length).set(mismatch);
      expect(unpackTermMedia(buf)).toBeNull();
      loaded?.revoke();
      expect(revoked).toBe("blob:test-media");
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});

describe("media-overlay OSC 1337 parsers", () => {
  const GIF_1X1 = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
  const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

  it("detects GIF base64 prefixes and leaves PNGs to @xterm/addon-image", () => {
    expect(isGifBase64(GIF_1X1)).toBe(true);
    const wrapped = "\n" + GIF_1X1.slice(0, 4) + "\r\n" + GIF_1X1.slice(4);
    expect(isGifBase64(wrapped)).toBe(true);
    expect(parseInlineGif(`File=inline=1:${wrapped}`)?.frameBytes).toBe(4);
    expect(isGifBase64(PNG_1X1)).toBe(false);
    const parsed = parseInlineGif(`File=inline=1;width=32;height=10:${GIF_1X1}`);
    expect(parsed).not.toBeNull();
    expect(parsed?.cols).toBe(32);
    expect(parsed?.rows).toBe(10);
    expect(parseInlineGif(`File=inline=1:${PNG_1X1}`)).toBeNull();
    expect(parseInlineGif(`File=inline=0:${GIF_1X1}`)).toBeNull();
  });

  it("rejects oversized canvases, off-canvas rectangles and truncated or excessive animations before decoding", () => {
    const raw = atob(GIF_1X1);
    const frame = raw.indexOf(",");
    const parse = (data: string) => parseInlineGif("File=inline=1:" + btoa(data));
    expect(parse(raw.slice(0, 6) + "\xff\xff\xff\xff" + raw.slice(10))).toBeNull();
    expect(parse(raw.slice(0, frame + 1) + "\x01" + raw.slice(frame + 2))).toBeNull();
    expect(parse(raw.slice(0, -2))).toBeNull();
    const big = raw.slice(0, 6) + "\x00\x04\x00\x04" + raw.slice(10, frame);
    const tile = raw.slice(frame, -1);
    expect(parse(big + tile.repeat(2) + ";")).not.toBeNull();
    expect(parse(big + tile.repeat(18) + ";")).toBeNull();
    expect(parse(raw.slice(0, frame) + tile.repeat(257) + ";")).toBeNull();
  });

  it("parses OmherMedia payloads and rejects unsafe paths", () => {
    const b64 = btoa("/Users/demo/out/demo.mp4");
    expect(parseOmherMedia(`OmherMedia=path=${b64};cols=48;rows=12;col=2`)).toEqual({
      path: "/Users/demo/out/demo.mp4",
      cols: 48,
      rows: 12,
      col: 2,
    });
    expect(parseOmherMedia(`OmherMedia=path=${btoa("/tmp/x.svg")}`)).toBeNull();
    expect(parseOmherMedia(`OmherMedia=path=${btoa("/tmp/bad\n.png")}`)).toBeNull();
    expect(parseOmherMedia("File=inline=1:abc")).toBeNull();
  });
});

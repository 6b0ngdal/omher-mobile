import { readFileSync, readdirSync } from "node:fs";
import { Mesh, type Object3D } from "three";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { expect, it, vi } from "vitest";
import { builtins } from "./characters";
import { loadVrm } from "./vrmRig";

function colors(root: Object3D) {
  const result = new Map<string, number>();
  root.traverse(node => {
    if (!(node instanceof Mesh)) return;
    for (const mat of Array.isArray(node.material) ? node.material : [node.material]) {
      if (!mat.isOutline) result.set(mat.name, mat.color.getHex());
    }
  });
  return result;
}

it("loads the two palettes independently from the single shipped rig", async () => {
  expect(readdirSync("public/her").filter(name => name.endsWith(".vrm"))).toEqual(["nous.vrm"]);
  const bytes = readFileSync("public/her/nous.vrm");
  // Exercise the real glTF and VRM parsers without network, browser image decoding or WebGL.
  vi.stubGlobal("self", globalThis);
  vi.stubGlobal("createImageBitmap", async () => ({ width: 1, height: 1, close() {} }));
  const load = vi.spyOn(GLTFLoader.prototype, "loadAsync").mockImplementation(function (this: GLTFLoader) {
    return this.parseAsync(Uint8Array.from(bytes).buffer, "");
  });
  try {
    const [nous, lumen] = builtins("/app/");
    const first = await loadVrm(nous.url!);
    const before = colors(first.root);
    const second = await loadVrm(lumen.url!);
    try {
      second.update(1 / 60);
      const styled = colors(second.root);
      expect(styled.get("NousHeadphones_White")).toBe(0xffac47);
      expect(styled.get("F00_000_Hair_00_HAIR_01")).toBe(0x67ffe0);
      expect(styled.get("F00_001_01_Tops_01_CLOTH")).toBe(0x52569e);
      expect(styled.get("F00_000_00_EyeIris_00_EYE")).toBe(0xffbe55);
      expect(styled).not.toEqual(before);
      expect(colors(first.root)).toEqual(before);
      expect(second.bone("head")).not.toBeNull();
    } finally {
      first.dispose();
      second.dispose();
    }
  } finally {
    load.mockRestore();
    vi.unstubAllGlobals();
  }
}, 15000);

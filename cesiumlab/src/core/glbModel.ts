// GLB / GLTF 模型入库：GLB（或内嵌 base64 的 GLTF）→ b3dm / 3D Tiles 1.1 GLB + tileset.json
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { lonLatToEcef } from "./geo.js";
import { parseGlb } from "./gltf.js";
import { encodeB3dm } from "./b3dm.js";
import { boxFromMinMax, type Tileset } from "./tileset.js";

export interface GlbModelOptions {
  lon: number;
  lat: number;
  height?: number;
  name?: string;
  tilesVersion?: "1.0" | "1.1";
}

export interface GlbModelResult {
  name: string;
  bytes: number;
  meshes: number;
  materials: number;
  origin: { lon: number; lat: number; height: number; ecef: [number, number, number] };
  tilesVersion: "1.0" | "1.1";
}

function pad4(n: number): number {
  return (n + 3) & ~3;
}

/** 把内嵌 buffer 的 .gltf（JSON）封装为 GLB */
export function gltfJsonToGlb(json: Record<string, unknown>): Buffer {
  const buffers = (json.buffers as Array<{ uri?: string; byteLength: number }> | undefined) ?? [];
  const chunks: Buffer[] = [];
  for (const b of buffers) {
    if (!b.uri || !b.uri.startsWith("data:")) throw new Error("仅支持内嵌 data URI buffer 的 .gltf（请先转为 .glb）");
    const comma = b.uri.indexOf(",");
    const bin = Buffer.from(b.uri.slice(comma + 1), "base64");
    chunks.push(bin);
    const pad = pad4(bin.length) - bin.length;
    if (pad > 0) chunks.push(Buffer.alloc(pad));
  }
  const binBuf = Buffer.concat(chunks);
  const jsonCopy = { ...json, buffers: buffers.map((b) => ({ byteLength: b.byteLength })) };
  let jsonStr = JSON.stringify(jsonCopy);
  while (Buffer.byteLength(jsonStr) % 4 !== 0) jsonStr += " ";
  const jsonBuf = Buffer.from(jsonStr, "utf8");
  const total = 12 + 8 + jsonBuf.length + (binBuf.length > 0 ? 8 + binBuf.length : 0);
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonBuf.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonBuf.copy(out, 20);
  if (binBuf.length > 0) {
    out.writeUInt32LE(binBuf.length, 20 + jsonBuf.length);
    out.writeUInt32LE(0x004e4942, 24 + jsonBuf.length);
    binBuf.copy(out, 28 + jsonBuf.length);
  }
  return out;
}

/** 读取 .glb / .gltf 并返回 GLB 字节与解析信息 */
export async function loadGlbModel(path: string): Promise<{ glb: Buffer; meshes: number; materials: number; min: [number, number, number]; max: [number, number, number] }> {
  let glb: Buffer;
  if (extname(path).toLowerCase() === ".gltf") {
    const json = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    glb = gltfJsonToGlb(json);
  } else {
    glb = await readFile(path);
  }
  const info = parseGlb(glb);
  const json = info.json;
  const meshes = Array.isArray(json.meshes) ? json.meshes.length : 0;
  const materials = Array.isArray(json.materials) ? json.materials.length : 0;
  // 从 POSITION accessor 的 min/max 汇总包围盒（未变换节点，近似）
  const accessors = (json.accessors as Array<{ type?: string; min?: number[]; max?: number[] }> | undefined) ?? [];
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let found = false;
  for (const a of accessors) {
    if (a.type === "VEC3" && Array.isArray(a.min) && Array.isArray(a.max) && a.min.length === 3 && a.max.length === 3) {
      // 仅取 POSITION 语义（其他 VEC3 如 NORMAL 也有 min/max 的可能性低）；保守取并集
      found = true;
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k]!, a.min[k]!);
        max[k] = Math.max(max[k]!, a.max[k]!);
      }
    }
  }
  if (!found) {
    min[0] = min[1] = min[2] = -1;
    max[0] = max[1] = max[2] = 1;
  }
  return { glb, meshes, materials, min, max };
}

/** GLB / GLTF → b3dm（3D Tiles 1.0）或 GLB（3D Tiles 1.1）+ tileset.json */
export async function sliceGlbModel(path: string, outDir: string, opts: GlbModelOptions): Promise<GlbModelResult> {
  const { glb, meshes, materials, min, max } = await loadGlbModel(path);
  const height = opts.height ?? 0;
  const name = opts.name ?? basename(path, extname(path));
  const tilesVersion = opts.tilesVersion ?? "1.0";
  const originEcef = lonLatToEcef(opts.lon, opts.lat, height);
  // 模型局部坐标按米处理（常见 GLB 为局部坐标系）
  const absMin: [number, number, number] = [originEcef[0] + min[0], originEcef[1] + min[1], originEcef[2] + min[2]];
  const absMax: [number, number, number] = [originEcef[0] + max[0], originEcef[1] + max[1], originEcef[2] + max[2]];
  const diag = Math.hypot(absMax[0] - absMin[0], absMax[1] - absMin[1], absMax[2] - absMin[2]);
  await mkdir(outDir, { recursive: true });
  let tileset: Tileset;
  if (tilesVersion === "1.1") {
    await writeFile(join(outDir, `${name}.glb`), glb);
    tileset = {
      asset: { version: "1.1", generator: "cesiumlab-replica" },
      geometricError: diag,
      root: { boundingVolume: { box: boxFromMinMax(absMin, absMax) }, geometricError: 0, refine: "ADD", content: { uri: `${name}.glb` } },
    };
  } else {
    await writeFile(join(outDir, `${name}.b3dm`), encodeB3dm(glb, originEcef));
    tileset = {
      asset: { version: "1.0", generator: "cesiumlab-replica" },
      geometricError: diag,
      root: { boundingVolume: { box: boxFromMinMax(absMin, absMax) }, geometricError: 0, refine: "ADD", content: { uri: `${name}.b3dm` } },
    };
  }
  await writeFile(join(outDir, "tileset.json"), JSON.stringify(tileset, null, 2));
  return { name, bytes: glb.length, meshes, materials, origin: { lon: opts.lon, lat: opts.lat, height, ecef: originEcef }, tilesVersion };
}

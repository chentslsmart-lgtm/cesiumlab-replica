// 实例化模型切片：SHP 点 + 可选 DBF 高度字段 + 模型 → i3dm + tileset.json
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseDbf, parseShp, type ParsedDbf } from "./shp.js";
import { buildGlb, parseGlb } from "./gltf.js";
import {
  enuBasis,
  lonLatToEcef,
  mercatorMetersToLonLat,
  vecLen,
  vecSub,
} from "./geo.js";
import { boxFromMinMax, type Tileset } from "./tileset.js";

export interface InstanceOptions {
  /** 输入坐标参考：epsg:4326（x=经度, y=纬度）或 epsg:3857（米），默认 epsg:4326 */
  srs?: "epsg:4326" | "epsg:3857";
  /** DBF 字段名：作为实例高度（米） */
  heightField?: string;
  /** 高度字段之外再叠加的偏移（米），默认 0 */
  heightOffset?: number;
  /** 实例模型 GLB 路径；不传则使用内置图钉模型（高 6m） */
  modelPath?: string;
  /** DBF 路径；不传则使用与 SHP 同名的 .dbf */
  dbfPath?: string;
  name?: string;
}

export interface InstanceResult {
  name: string;
  instances: number;
  bounds: [number, number, number, number];
  center: [number, number, number];
  model: "builtin-pin" | "custom-glb";
}

/** 内置图钉模型：底边 2m×2m、高 6m 的方锥（Y 向上） */
export function buildPinGlb(): Buffer {
  const base: Array<[number, number, number]> = [
    [-1, 0, -1],
    [1, 0, -1],
    [1, 0, 1],
    [-1, 0, 1],
  ];
  const apex: [number, number, number] = [0, 6, 0];
  const positions: number[] = [];
  const normals: number[] = [];
  const uvs: number[] = [];
  const indices: number[] = [];
  const addTri = (a: [number, number, number], b: [number, number, number], c: [number, number, number]): void => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2];
    const vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len; ny /= len; nz /= len;
    const baseIdx = positions.length / 3;
    for (const p of [a, b, c]) {
      positions.push(p[0], p[1], p[2]);
      normals.push(nx, ny, nz);
      uvs.push(0, 0);
    }
    indices.push(baseIdx, baseIdx + 1, baseIdx + 2);
  };
  for (let i = 0; i < 4; i++) {
    const a = base[i]!;
    const b = base[(i + 1) % 4]!;
    // 外向绕序
    addTri(a, apex, b);
  }
  addTri(base[0]!, base[2]!, base[1]!);
  addTri(base[0]!, base[3]!, base[2]!);
  const materials = new Map([
    ["pin", { name: "pin", baseColorFactor: [0.96, 0.45, 0.18, 1] as [number, number, number, number] }],
  ]);
  return buildGlb(
    [
      {
        positions: new Float32Array(positions),
        normals: new Float32Array(normals),
        uvs: new Float32Array(uvs),
        indices: new Uint32Array(indices),
        material: "pin",
      },
    ],
    materials,
  );
}

/** 封装 i3dm：32 字节头 + Feature Table JSON + 二进制 + 内嵌 GLB（gltfFormat=1） */
export function encodeI3dm(
  glb: Buffer,
  positionsRel: Float32Array,
  normalsUp: Float32Array,
  normalsRight: Float32Array,
  rtcCenter: [number, number, number],
): Buffer {
  const n = positionsRel.length / 3;
  const ft = {
    INSTANCES_LENGTH: n,
    POSITION: { byteOffset: 0 },
    NORMAL_UP: { byteOffset: positionsRel.byteLength },
    NORMAL_RIGHT: { byteOffset: positionsRel.byteLength + normalsUp.byteLength },
    RTC_CENTER: [rtcCenter[0], rtcCenter[1], rtcCenter[2]],
  };
  let json = JSON.stringify(ft);
  while ((32 + Buffer.byteLength(json)) % 8 !== 0) json += " ";
  const jsonBuf = Buffer.from(json, "utf8");
  const rawBinLen = positionsRel.byteLength + normalsUp.byteLength + normalsRight.byteLength;
  const binLen = (rawBinLen + 7) & ~7;
  const bin = Buffer.alloc(binLen);
  Buffer.from(positionsRel.buffer, positionsRel.byteOffset, positionsRel.byteLength).copy(bin, 0);
  Buffer.from(normalsUp.buffer, normalsUp.byteOffset, normalsUp.byteLength).copy(bin, positionsRel.byteLength);
  Buffer.from(normalsRight.buffer, normalsRight.byteOffset, normalsRight.byteLength).copy(
    bin,
    positionsRel.byteLength + normalsUp.byteLength,
  );
  const header = Buffer.alloc(32);
  header.write("i3dm", 0, "ascii");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(32 + jsonBuf.length + bin.length + glb.length, 8);
  header.writeUInt32LE(jsonBuf.length, 12);
  header.writeUInt32LE(bin.length, 16);
  header.writeUInt32LE(0, 20);
  header.writeUInt32LE(0, 24);
  header.writeUInt32LE(1, 28); // gltfFormat: 1 = 内嵌二进制 glTF
  return Buffer.concat([header, jsonBuf, bin, glb]);
}

export interface I3dmDecoded {
  version: number;
  byteLength: number;
  instancesLength: number;
  rtcCenter: [number, number, number] | null;
  gltfFormat: number;
  glbOffset: number;
  glbJson: Record<string, unknown>;
}

export function decodeI3dm(buf: Buffer): I3dmDecoded {
  if (buf.length < 32 || buf.toString("ascii", 0, 4) !== "i3dm") throw new Error("不是合法的 i3dm 文件");
  const version = buf.readUInt32LE(4);
  const byteLength = buf.readUInt32LE(8);
  const ftJsonLen = buf.readUInt32LE(12);
  const ftBinLen = buf.readUInt32LE(16);
  const btJsonLen = buf.readUInt32LE(20);
  const btBinLen = buf.readUInt32LE(24);
  const gltfFormat = buf.readUInt32LE(28);
  if (byteLength > buf.length) throw new Error("i3dm byteLength 超出文件长度");
  const ft = JSON.parse(buf.toString("utf8", 32, 32 + ftJsonLen).trim()) as Record<string, unknown>;
  const glbOffset = 32 + ftJsonLen + ftBinLen + btJsonLen + btBinLen;
  if (glbOffset % 8 !== 0) throw new Error(`i3dm 内 GLB 未按 8 字节对齐（offset=${glbOffset}）`);
  if (gltfFormat !== 1) throw new Error("仅支持 gltfFormat=1（内嵌 GLB）的 i3dm");
  const glbJson = parseGlb(buf.subarray(glbOffset, byteLength)).json;
  return {
    version,
    byteLength,
    instancesLength: Number(ft.INSTANCES_LENGTH ?? 0),
    rtcCenter: (ft.RTC_CENTER as [number, number, number] | undefined) ?? null,
    gltfFormat,
    glbOffset,
    glbJson,
  };
}

export async function sliceInstances(shpPath: string, outDir: string, opts: InstanceOptions = {}): Promise<InstanceResult> {
  const shp = parseShp(await readFile(shpPath));
  if (shp.features.length === 0) throw new Error("SHP 中没有要素");
  const srs = opts.srs ?? "epsg:4326";
  const name = opts.name ?? "instances";

  // 读取 DBF（显式传入或同名的 .dbf）
  let dbf: ParsedDbf | null = null;
  const dbfPath = opts.dbfPath ?? shpPath.replace(/\.shp$/i, ".dbf");
  try {
    dbf = parseDbf(await readFile(dbfPath));
  } catch {
    dbf = null;
  }
  if (opts.heightField && (!dbf || !dbf.fields.some((f) => f.name === opts.heightField))) {
    throw new Error(`DBF 中不存在高度字段 ${opts.heightField}（${dbfPath}）`);
  }

  const ecef: Array<[number, number, number]> = [];
  const ups: Array<[number, number, number]> = [];
  const rights: Array<[number, number, number]> = [];
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  for (let i = 0; i < shp.features.length; i++) {
    const f = shp.features[i]!;
    let lon: number, lat: number;
    if (srs === "epsg:3857") [lon, lat] = mercatorMetersToLonLat(f.x, f.y);
    else {
      lon = f.x;
      lat = f.y;
    }
    let h = f.z;
    if (opts.heightField && dbf) {
      const v = dbf.records[i]?.[opts.heightField];
      if (typeof v === "number" && Number.isFinite(v)) h = v;
    }
    h += opts.heightOffset ?? 0;
    ecef.push(lonLatToEcef(lon, lat, h));
    const basis = enuBasis(lon, lat);
    ups.push(basis.up);
    rights.push(basis.east);
    west = Math.min(west, lon);
    east = Math.max(east, lon);
    south = Math.min(south, lat);
    north = Math.max(north, lat);
  }

  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of ecef) {
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k]!, p[k]!);
      max[k] = Math.max(max[k]!, p[k]!);
    }
  }
  const center: [number, number, number] = [
    (min[0] + max[0]) / 2,
    (min[1] + max[1]) / 2,
    (min[2] + max[2]) / 2,
  ];
  const n = ecef.length;
  const positionsRel = new Float32Array(n * 3);
  const normalsUp = new Float32Array(n * 3);
  const normalsRight = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    for (let k = 0; k < 3; k++) {
      positionsRel[i * 3 + k] = ecef[i]![k]! - center[k]!;
      normalsUp[i * 3 + k] = ups[i]![k]!;
      normalsRight[i * 3 + k] = rights[i]![k]!;
    }
  }

  let glb: Buffer;
  let model: InstanceResult["model"] = "builtin-pin";
  if (opts.modelPath) {
    glb = await readFile(opts.modelPath);
    parseGlb(glb); // 校验
    model = "custom-glb";
  } else {
    glb = buildPinGlb();
  }
  const i3dm = encodeI3dm(glb, positionsRel, normalsUp, normalsRight, center);

  // 包围盒：实例点 ± 模型尺度（图钉 6m；自定义模型保守取 10m）
  const margin = model === "builtin-pin" ? 6 : 10;
  const bmin: [number, number, number] = [min[0] - margin, min[1] - margin, min[2] - margin];
  const bmax: [number, number, number] = [max[0] + margin, max[1] + margin, max[2] + margin];
  const diag = vecLen(vecSub(bmax, bmin));
  const tileset: Tileset = {
    asset: { version: "1.0", generator: "cesiumlab-replica" },
    geometricError: diag,
    root: {
      boundingVolume: { box: boxFromMinMax(bmin, bmax) },
      geometricError: 0,
      refine: "ADD",
      content: { uri: `${name}.i3dm` },
    },
  };
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, `${name}.i3dm`), i3dm);
  await writeFile(join(outDir, "tileset.json"), JSON.stringify(tileset, null, 2));
  return { name, instances: n, bounds: [west, south, east, north], center, model };
}

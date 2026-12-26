// OBJ(+MTL) 解析与通用模型切片：OBJ → b3dm（内嵌 GLB）+ tileset.json
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { buildGlb, type GltfMaterialInput, type GltfPrimitiveInput } from "./gltf.js";
import { encodeB3dm } from "./b3dm.js";
import { enuBasis, enuToEcefOffset, lonLatToEcef, vecLen, vecSub } from "./geo.js";
import { boxFromMinMax, type Tileset } from "./tileset.js";

export interface ObjGroup {
  material: string;
  positions: number[];
  normals: number[];
  uvs: number[];
  indices: number[];
}

export interface ParsedObj {
  groups: ObjGroup[];
  materials: Map<string, { kd: [number, number, number] }>;
  mtllibs: string[];
}

function faceNormal(a: number[], b: number[], c: number[]): [number, number, number] {
  const ux = b[0]! - a[0]!, uy = b[1]! - a[1]!, uz = b[2]! - a[2]!;
  const vx = c[0]! - a[0]!, vy = c[1]! - a[1]!, vz = c[2]! - a[2]!;
  const nx = uy * vz - uz * vy;
  const ny = uz * vx - ux * vz;
  const nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz);
  return len > 0 ? [nx / len, ny / len, nz / len] : [0, 1, 0];
}

/** 解析 MTL 文本：newmtl / Kd */
export function parseMtl(text: string): Map<string, { kd: [number, number, number] }> {
  const out = new Map<string, { kd: [number, number, number] }>();
  let cur: string | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    if (parts[0] === "newmtl" && parts[1]) {
      cur = parts[1];
      out.set(cur, { kd: [0.75, 0.75, 0.78] });
    } else if (parts[0] === "Kd" && cur) {
      out.set(cur, { kd: [Number(parts[1] ?? 0.75), Number(parts[2] ?? 0.75), Number(parts[3] ?? 0.78)] });
    }
  }
  return out;
}

/** 解析 OBJ 文本（支持 v / vt / vn / f / usemtl / mtllib，负索引，多边形扇形三角化） */
export function parseObj(text: string): ParsedObj {
  const v: number[][] = [];
  const vt: number[][] = [];
  const vn: number[][] = [];
  const groups = new Map<string, ObjGroup>();
  const mtllibs: string[] = [];
  const getGroup = (material: string): ObjGroup => {
    let g = groups.get(material);
    if (!g) {
      g = { material, positions: [], normals: [], uvs: [], indices: [] };
      groups.set(material, g);
    }
    return g;
  };
  let cur = getGroup("default");
  const resolve = (idx: number, len: number): number => (idx < 0 ? len + idx : idx - 1);

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const parts = line.split(/\s+/);
    const key = parts[0];
    if (key === "v" && parts.length >= 4) {
      v.push([Number(parts[1]), Number(parts[2]), Number(parts[3])]);
    } else if (key === "vt" && parts.length >= 3) {
      vt.push([Number(parts[1]), Number(parts[2])]);
    } else if (key === "vn" && parts.length >= 4) {
      vn.push([Number(parts[1]), Number(parts[2]), Number(parts[3])]);
    } else if (key === "usemtl" && parts[1]) {
      cur = getGroup(parts[1]);
    } else if (key === "mtllib" && parts[1]) {
      mtllibs.push(parts.slice(1).join(" "));
    } else if (key === "f" && parts.length >= 4) {
      const corners = parts.slice(1).map((c) => {
        const [vi, ti, ni] = c.split("/");
        return {
          vi: resolve(Number(vi), v.length),
          ti: ti ? resolve(Number(ti), vt.length) : -1,
          ni: ni ? resolve(Number(ni), vn.length) : -1,
        };
      });
      for (const c of corners) {
        if (c.vi < 0 || c.vi >= v.length) throw new Error(`OBJ 面引用了不存在的顶点: ${raw}`);
      }
      const pts = corners.map((c) => v[c.vi]!);
      const fn = faceNormal(pts[0]!, pts[1]!, pts[2]!);
      const base = cur.positions.length / 3;
      for (const c of corners) {
        const p = v[c.vi]!;
        cur.positions.push(p[0]!, p[1]!, p[2]!);
        const n = c.ni >= 0 && vn[c.ni] ? vn[c.ni]! : fn;
        cur.normals.push(n[0]!, n[1]!, n[2]!);
        const t = c.ti >= 0 && vt[c.ti] ? vt[c.ti]! : [0, 0];
        cur.uvs.push(t[0]!, t[1]!);
      }
      for (let k = 1; k < corners.length - 1; k++) {
        cur.indices.push(base, base + k, base + k + 1);
      }
    }
  }
  const materials = new Map<string, { kd: [number, number, number] }>();
  return { groups: [...groups.values()].filter((g) => g.indices.length > 0), materials, mtllibs };
}

export interface ModelOptions {
  /** 测站经度（度） */
  lon: number;
  /** 测站纬度（度） */
  lat: number;
  /** 测站高度（米） */
  height?: number;
  name?: string;
}

export interface ModelResult {
  name: string;
  vertices: number;
  triangles: number;
  materials: string[];
  origin: { lon: number; lat: number; height: number; ecef: [number, number, number] };
  sizeMeters: [number, number, number];
}

/** OBJ → b3dm（站心 ENU 定位，OBJ 的 X→东、Y→上、Z→南） */
export async function sliceModel(objPath: string, outDir: string, opts: ModelOptions): Promise<ModelResult> {
  const text = await readFile(objPath, "utf8");
  const parsed = parseObj(text);
  if (parsed.groups.length === 0) throw new Error("OBJ 中没有可用的面（f）");
  let mtlMap = new Map<string, { kd: [number, number, number] }>();
  for (const lib of parsed.mtllibs) {
    try {
      mtlMap = new Map([...mtlMap, ...parseMtl(await readFile(join(dirname(objPath), lib), "utf8"))]);
    } catch {
      // MTL 缺失不致命：使用默认材质
    }
  }
  const height = opts.height ?? 0;
  const name = opts.name ?? "model";
  const basis = enuBasis(opts.lon, opts.lat);
  const originEcef = lonLatToEcef(opts.lon, opts.lat, height);

  // 变换到以测站为原点的 ECEF 相对坐标
  const primitives: GltfPrimitiveInput[] = [];
  const materials = new Map<string, GltfMaterialInput>();
  let vertexCount = 0;
  let triangleCount = 0;
  for (const g of parsed.groups) {
    const positions = new Float32Array(g.positions.length);
    const normals = new Float32Array(g.normals.length);
    for (let i = 0; i < g.positions.length; i += 3) {
      const p = enuToEcefOffset(g.positions[i]!, -g.positions[i + 2]!, g.positions[i + 1]!, basis);
      positions[i] = p[0];
      positions[i + 1] = p[1];
      positions[i + 2] = p[2];
      const n = enuToEcefOffset(g.normals[i]!, -g.normals[i + 2]!, g.normals[i + 1]!, basis);
      normals[i] = n[0];
      normals[i + 1] = n[1];
      normals[i + 2] = n[2];
    }
    const kd = mtlMap.get(g.material)?.kd ?? [0.75, 0.75, 0.78];
    materials.set(g.material, { name: g.material, baseColorFactor: [kd[0], kd[1], kd[2], 1] });
    primitives.push({
      positions,
      normals,
      uvs: new Float32Array(g.uvs),
      indices: new Uint32Array(g.indices),
      material: g.material,
    });
    vertexCount += g.positions.length / 3;
    triangleCount += g.indices.length / 3;
  }

  const glb = buildGlb(primitives, materials);
  const b3dm = encodeB3dm(glb, originEcef);

  // 包围盒（ECEF 绝对坐标）
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const p of primitives) {
    for (let i = 0; i < p.positions.length; i += 3) {
      for (let k = 0; k < 3; k++) {
        const val = p.positions[i + k]! + originEcef[k]!;
        if (val < min[k]!) min[k] = val;
        if (val > max[k]!) max[k] = val;
      }
    }
  }
  const diag = vecLen(vecSub(max, min));
  const tileset: Tileset = {
    asset: { version: "1.0", generator: "cesiumlab-replica" },
    geometricError: diag,
    root: {
      boundingVolume: { box: boxFromMinMax(min, max) },
      geometricError: 0,
      refine: "ADD",
      content: { uri: `${name}.b3dm` },
    },
  };
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, `${name}.b3dm`), b3dm);
  await writeFile(join(outDir, "tileset.json"), JSON.stringify(tileset, null, 2));

  // 模型自身尺寸（ENU 轴对齐）
  const emin = [Infinity, Infinity, Infinity];
  const emax = [-Infinity, -Infinity, -Infinity];
  for (const g of parsed.groups) {
    for (let i = 0; i < g.positions.length; i += 3) {
      const e = g.positions[i]!, u = g.positions[i + 1]!, n = -g.positions[i + 2]!;
      const arr = [e, n, u];
      for (let k = 0; k < 3; k++) {
        emin[k] = Math.min(emin[k]!, arr[k]!);
        emax[k] = Math.max(emax[k]!, arr[k]!);
      }
    }
  }
  return {
    name,
    vertices: vertexCount,
    triangles: triangleCount,
    materials: [...materials.keys()],
    origin: { lon: opts.lon, lat: opts.lat, height, ecef: originEcef },
    sizeMeters: [emax[0]! - emin[0]!, emax[1]! - emin[1]!, emax[2]! - emin[2]!],
  };
}

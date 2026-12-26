// 建筑体块：SHP 面（+DBF 高度/属性）→ 拉伸白模 → b3dm（带 _BATCHID 与 Batch Table）/ 3D Tiles 1.1 GLB
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { enuBasis, lonLatToEcef, mercatorMetersToLonLat, type BBox } from "./geo.js";
import { parseDbf, parseShp } from "./shp.js";
import { buildGlb } from "./gltf.js";
import { encodeB3dm } from "./b3dm.js";
import { boxFromMinMax, type Tileset } from "./tileset.js";

export interface BuildingOptions {
  /** 输入坐标系：epsg:4326（经纬度）或 epsg:3857（米） */
  srs?: "epsg:4326" | "epsg:3857";
  /** DBF 中作为建筑高度的字段（米）；缺省用 defaultHeight */
  heightField?: string;
  defaultHeight?: number;
  /** 建筑基底高度（米，椭球高），默认 0 */
  baseHeight?: number;
  /** 输出 3D Tiles 版本：1.0（b3dm + Batch Table）或 1.1（纯 GLB） */
  tilesVersion?: "1.0" | "1.1";
  name?: string;
  dbfPath?: string;
}

export interface BuildingResult {
  name: string;
  buildings: number;
  vertices: number;
  triangles: number;
  bounds: BBox;
  heights: { min: number; max: number };
  tilesVersion: "1.0" | "1.1";
}

/** 耳切法三角化简单多边形（忽略内环洞）；返回顶点索引三元组 */
export function earClip(pts: Array<[number, number]>): number[] {
  const n = pts.length;
  if (n < 3) return [];
  const idx: number[] = [];
  for (let i = 0; i < n; i++) idx.push(i);
  let area = 0;
  for (let i = 0; i < n; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % n]!;
    area += a[0] * b[1] - b[0] * a[1];
  }
  if (area < 0) idx.reverse();
  const cross = (a: [number, number], b: [number, number], c: [number, number]): number =>
    (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const inTri = (p: [number, number], a: [number, number], b: [number, number], c: [number, number]): boolean =>
    cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0;
  const tris: number[] = [];
  let guard = 0;
  while (idx.length > 3 && guard++ < n * n) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const i0 = idx[(i + idx.length - 1) % idx.length]!;
      const i1 = idx[i]!;
      const i2 = idx[(i + 1) % idx.length]!;
      const a = pts[i0]!;
      const b = pts[i1]!;
      const c = pts[i2]!;
      if (cross(a, b, c) <= 1e-12) continue;
      let contains = false;
      for (const k of idx) {
        if (k === i0 || k === i1 || k === i2) continue;
        if (inTri(pts[k]!, a, b, c)) {
          contains = true;
          break;
        }
      }
      if (contains) continue;
      tris.push(i0, i1, i2);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (idx.length === 3) tris.push(idx[0]!, idx[1]!, idx[2]!);
  return tris;
}

/** SHP 面 + DBF → 拉伸建筑体块 tileset */
export async function sliceBuildings(shpPath: string, outDir: string, opts: BuildingOptions = {}): Promise<BuildingResult> {
  const shp = parseShp(await readFile(shpPath));
  const polys = shp.features.filter((f) => f.rings && f.rings.length > 0);
  if (polys.length === 0) throw new Error("SHP 中没有面要素（需要 Polygon 类型）");
  const srs = opts.srs ?? "epsg:4326";
  const name = opts.name ?? "buildings";
  const tilesVersion = opts.tilesVersion ?? "1.0";
  let dbf: ReturnType<typeof parseDbf> | null = null;
  try {
    dbf = parseDbf(await readFile(opts.dbfPath ?? shpPath.replace(/\.shp$/i, ".dbf")));
  } catch {
    dbf = null;
  }
  if (opts.heightField && (!dbf || !dbf.fields.some((f) => f.name === opts.heightField))) {
    throw new Error(`DBF 中不存在高度字段 ${opts.heightField}`);
  }
  const defaultHeight = opts.defaultHeight ?? 12;
  const baseHeight = opts.baseHeight ?? 0;

  // 先把所有环转成经纬度
  const toLonLat = (x: number, y: number): [number, number] =>
    srs === "epsg:3857" ? mercatorMetersToLonLat(x, y) : [x, y];
  const buildings: Array<{ rings: Array<Array<[number, number]>>; height: number }> = [];
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  for (let i = 0; i < polys.length; i++) {
    const f = polys[i]!;
    let h = defaultHeight;
    if (opts.heightField && dbf) {
      const v = dbf.records[i]?.[opts.heightField];
      if (typeof v === "number" && Number.isFinite(v) && v > 0) h = v;
    }
    const rings = f.rings!.map((ring) => ring.map(([x, y]) => toLonLat(x, y)));
    for (const ring of rings) {
      for (const [lon, lat] of ring) {
        west = Math.min(west, lon);
        east = Math.max(east, lon);
        south = Math.min(south, lat);
        north = Math.max(north, lat);
      }
    }
    buildings.push({ rings, height: h });
  }
  const bounds: BBox = [west, south, east, north];

  // 局部原点：范围中心（ECEF），所有顶点写为相对坐标
  const origin = lonLatToEcef((west + east) / 2, (south + north) / 2, baseHeight);

  const positions: number[] = [];
  const normals: number[] = [];
  const batchIds: number[] = [];
  const indices: number[] = [];
  const batchTable: Record<string, unknown[]> = { height: [], name: [], baseHeight: [] };
  const allFields = dbf ? dbf.fields.map((f) => f.name) : [];
  for (const fld of allFields) batchTable[fld] = [];

  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let minH = Infinity;
  let maxH = -Infinity;

  for (let b = 0; b < buildings.length; b++) {
    const bd = buildings[b]!;
    const outer = bd.rings[0]!;
    // 去掉闭合重复点
    const ring = outer.length > 3 && outer[0]![0] === outer[outer.length - 1]![0] && outer[0]![1] === outer[outer.length - 1]![1] ? outer.slice(0, -1) : outer.slice();
    if (ring.length < 3) continue;
    const basis = enuBasis(ring[0]![0], ring[0]![1]);
    // 以建筑自身中心为 ENU 原点，避免大范围数值误差
    const bCenter = lonLatToEcef(ring.reduce((s, p) => s + p[0], 0) / ring.length, ring.reduce((s, p) => s + p[1], 0) / ring.length, baseHeight);
    const toRel = (lon: number, lat: number, h: number): [number, number, number] => {
      const p = lonLatToEcef(lon, lat, h);
      return [p[0] - origin[0], p[1] - origin[1], p[2] - origin[2]];
    };
    const enu = (lon: number, lat: number): [number, number] => {
      const p = lonLatToEcef(lon, lat, baseHeight);
      const dx = p[0] - bCenter[0], dy = p[1] - bCenter[1], dz = p[2] - bCenter[2];
      return [
        dx * basis.east[0] + dy * basis.east[1] + dz * basis.east[2],
        dx * basis.north[0] + dy * basis.north[1] + dz * basis.north[2],
      ];
    };
    const pts2 = ring.map(([lon, lat]) => enu(lon, lat));
    const top = baseHeight + bd.height;
    const tri2 = earClip(pts2);
    const baseVertex = positions.length / 3;

    // 顶面顶点
    for (let i = 0; i < ring.length; i++) {
      const p = toRel(ring[i]![0], ring[i]![1], top);
      positions.push(p[0], p[1], p[2]);
      normals.push(basis.up[0], basis.up[1], basis.up[2]);
      batchIds.push(b);
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k]!, p[k]!);
        max[k] = Math.max(max[k]!, p[k]!);
      }
    }
    // 顶面索引（耳切按 CCW 俯视；ECEF 相对坐标系下保持逆时针）
    for (let t = 0; t < tri2.length; t += 3) {
      indices.push(baseVertex + tri2[t]!, baseVertex + tri2[t + 1]!, baseVertex + tri2[t + 2]!);
    }
    // 侧面：每个边生成一个四边形（2 个三角形），4 个独立顶点（保证硬边法线）
    for (let i = 0; i < ring.length; i++) {
      const j = (i + 1) % ring.length;
      const a2 = pts2[i]!;
      const b2 = pts2[j]!;
      const de = b2[0] - a2[0];
      const dn = b2[1] - a2[1];
      const len = Math.hypot(de, dn) || 1;
      // 逆时针环的外法线（右侧）：(dn, -de)
      const oe = dn / len;
      const on = -de / len;
      const nrm: [number, number, number] = [
        oe * basis.east[0] + on * basis.north[0],
        oe * basis.east[1] + on * basis.north[1],
        oe * basis.east[2] + on * basis.north[2],
      ];
      const wb = positions.length / 3;
      const corners: Array<[number, number, number]> = [
        toRel(ring[i]![0], ring[i]![1], baseHeight),
        toRel(ring[j]![0], ring[j]![1], baseHeight),
        toRel(ring[j]![0], ring[j]![1], top),
        toRel(ring[i]![0], ring[i]![1], top),
      ];
      for (const c of corners) {
        positions.push(c[0], c[1], c[2]);
        normals.push(nrm[0], nrm[1], nrm[2]);
        batchIds.push(b);
        for (let k = 0; k < 3; k++) {
          min[k] = Math.min(min[k]!, c[k]!);
          max[k] = Math.max(max[k]!, c[k]!);
        }
      }
      indices.push(wb, wb + 1, wb + 2, wb, wb + 2, wb + 3);
    }
    minH = Math.min(minH, bd.height);
    maxH = Math.max(maxH, bd.height);
    batchTable.height!.push(bd.height);
    batchTable.name!.push(dbf?.records[b]?.NAME ?? dbf?.records[b]?.name ?? `B${b + 1}`);
    batchTable.baseHeight!.push(baseHeight);
    for (const fld of allFields) batchTable[fld]!.push(dbf?.records[b]?.[fld] ?? null);
  }

  const prim = {
    positions: new Float32Array(positions),
    normals: new Float32Array(normals),
    indices: new Uint32Array(indices),
    material: "building",
    batchIds: new Float32Array(batchIds),
  };
  const glb = buildGlb([prim], new Map([["building", { name: "building", baseColorFactor: [0.82, 0.85, 0.9, 1] as [number, number, number, number] }]]));

  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  const absMin: [number, number, number] = [min[0] + origin[0], min[1] + origin[1], min[2] + origin[2]];
  const absMax: [number, number, number] = [max[0] + origin[0], max[1] + origin[1], max[2] + origin[2]];
  await mkdir(outDir, { recursive: true });

  let tileset: Tileset;
  if (tilesVersion === "1.1") {
    await writeFile(join(outDir, `${name}.glb`), glb);
    tileset = {
      asset: { version: "1.1", generator: "cesiumlab-replica" },
      geometricError: diag,
      root: {
        boundingVolume: { box: boxFromMinMax(absMin, absMax) },
        geometricError: 0,
        refine: "ADD",
        content: { uri: `${name}.glb` },
      },
    };
  } else {
    const b3dm = encodeB3dm(glb, origin, buildings.length, batchTable);
    await writeFile(join(outDir, `${name}.b3dm`), b3dm);
    tileset = {
      asset: { version: "1.0", generator: "cesiumlab-replica" },
      geometricError: diag,
      root: {
        boundingVolume: { box: boxFromMinMax(absMin, absMax) },
        geometricError: 0,
        refine: "ADD",
        content: { uri: `${name}.b3dm` },
      },
    };
  }
  await writeFile(join(outDir, "tileset.json"), JSON.stringify(tileset, null, 2));
  return {
    name,
    buildings: buildings.length,
    vertices: positions.length / 3,
    triangles: indices.length / 3,
    bounds,
    heights: { min: minH, max: maxH },
    tilesVersion,
  };
}

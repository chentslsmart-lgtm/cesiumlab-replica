// 点云切片：LAS → 八叉树 pnts（3D Tiles 1.0）+ tileset.json
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseLas } from "./las.js";
import {
  ecefToLonLat,
  lonLatToEcef,
  mercatorMetersToLonLat,
  vecLen,
  type BBox,
} from "./geo.js";
import type { Tile, Tileset } from "./tileset.js";

export type PointSrs = "epsg:4326" | "epsg:3857";

export interface PointCloudOptions {
  /** 输入坐标参考：epsg:4326（x=经度, y=纬度）或 epsg:3857（Web Mercator 米），默认 epsg:4326 */
  srs?: PointSrs;
  /** 叶节点最大点数，默认 5000 */
  maxPointsPerTile?: number;
  name?: string;
}

export interface PointCloudResult {
  name: string;
  points: number;
  tiles: number;
  leaves: number;
  maxDepth: number;
  bounds: BBox;
  tileset: Tileset;
}

export interface PntsDecoded {
  pointsLength: number;
  positionByteOffset: number;
  rgbByteOffset: number | null;
  rtcCenter: [number, number, number] | null;
  byteLength: number;
  featureTableJson: Record<string, unknown>;
}

/** 编码 pnts（Feature Table + 二进制，8 字节对齐） */
export function encodePnts(positions: Float32Array, colors: Uint8Array | null, rtcCenter: [number, number, number]): Buffer {
  const n = positions.length / 3;
  const ft: Record<string, unknown> = {
    POINTS_LENGTH: n,
    POSITION: { byteOffset: 0 },
  };
  if (colors) ft.RGB = { byteOffset: positions.byteLength };
  ft.RTC_CENTER = [rtcCenter[0], rtcCenter[1], rtcCenter[2]];
  let json = JSON.stringify(ft);
  // 让 28 + jsonLen 为 8 的倍数
  while ((28 + Buffer.byteLength(json)) % 8 !== 0) json += " ";
  const jsonBuf = Buffer.from(json, "utf8");
  const binLenRaw = positions.byteLength + (colors ? colors.byteLength : 0);
  const binLen = (binLenRaw + 7) & ~7;
  const bin = Buffer.alloc(binLen);
  Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength).copy(bin, 0);
  if (colors) Buffer.from(colors.buffer, colors.byteOffset, colors.byteLength).copy(bin, positions.byteLength);
  const header = Buffer.alloc(28);
  header.write("pnts", 0, "ascii");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(28 + jsonBuf.length + bin.length, 8);
  header.writeUInt32LE(jsonBuf.length, 12);
  header.writeUInt32LE(bin.length, 16);
  header.writeUInt32LE(0, 20); // batch table JSON
  header.writeUInt32LE(0, 24); // batch table binary
  return Buffer.concat([header, jsonBuf, bin]);
}

/** 解析 pnts 头部与 Feature Table（用于 inspect / 测试） */
export function decodePnts(buf: Buffer): PntsDecoded {
  if (buf.length < 28 || buf.toString("ascii", 0, 4) !== "pnts") throw new Error("不是合法的 pnts 瓦片");
  const version = buf.readUInt32LE(4);
  if (version !== 1) throw new Error(`不支持的 pnts 版本 ${version}`);
  const byteLength = buf.readUInt32LE(8);
  const ftJsonLen = buf.readUInt32LE(12);
  const ftBinLen = buf.readUInt32LE(16);
  if (28 + ftJsonLen + ftBinLen > buf.length) throw new Error("pnts 数据截断");
  const featureTableJson = JSON.parse(buf.toString("utf8", 28, 28 + ftJsonLen).trim()) as Record<string, unknown>;
  const pos = featureTableJson.POSITION as { byteOffset?: number } | undefined;
  const rgb = featureTableJson.RGB as { byteOffset?: number } | undefined;
  return {
    pointsLength: Number(featureTableJson.POINTS_LENGTH ?? 0),
    positionByteOffset: pos?.byteOffset ?? 0,
    rgbByteOffset: rgb ? (rgb.byteOffset ?? 0) : null,
    rtcCenter: (featureTableJson.RTC_CENTER as [number, number, number] | undefined) ?? null,
    byteLength,
    featureTableJson,
  };
}

interface OctNode {
  id: number;
  min: [number, number, number];
  max: [number, number, number];
  count: number;
  leaf: boolean;
  children: OctNode[];
}

function diagonal(min: [number, number, number], max: [number, number, number]): number {
  return Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
}

export async function slicePointCloud(lasPath: string, outDir: string, opts: PointCloudOptions = {}): Promise<PointCloudResult> {
  const las = parseLas(await readFile(lasPath));
  const srs = opts.srs ?? "epsg:4326";
  const maxPoints = Math.max(1, opts.maxPointsPerTile ?? 5000);
  const name = opts.name ?? "points";
  const n = las.header.pointCount;
  if (n === 0) throw new Error("LAS 文件没有点");

  // 转 ECEF
  const ecef = new Float64Array(n * 3);
  let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
  for (let i = 0; i < n; i++) {
    const x = las.positions[i * 3]!, y = las.positions[i * 3 + 1]!, z = las.positions[i * 3 + 2]!;
    let lon: number, lat: number;
    if (srs === "epsg:3857") [lon, lat] = mercatorMetersToLonLat(x, y);
    else {
      lon = x;
      lat = y;
    }
    const p = lonLatToEcef(lon, lat, z);
    ecef[i * 3] = p[0];
    ecef[i * 3 + 1] = p[1];
    ecef[i * 3 + 2] = p[2];
    west = Math.min(west, lon);
    east = Math.max(east, lon);
    south = Math.min(south, lat);
    north = Math.max(north, lat);
  }

  const rootMin: [number, number, number] = [Infinity, Infinity, Infinity];
  const rootMax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < n * 3; i += 3) {
    for (let k = 0; k < 3; k++) {
      rootMin[k] = Math.min(rootMin[k]!, ecef[i + k]!);
      rootMax[k] = Math.max(rootMax[k]!, ecef[i + k]!);
    }
  }
  const center: [number, number, number] = [
    (rootMin[0] + rootMax[0]) / 2,
    (rootMin[1] + rootMax[1]) / 2,
    (rootMin[2] + rootMax[2]) / 2,
  ];

  let nextId = 0;
  let maxDepth = 0;
  const leaves: Array<{ node: OctNode; indices: number[] }> = [];

  const build = (indices: number[], min: [number, number, number], max: [number, number, number], depth: number): OctNode => {
    const node: OctNode = { id: nextId++, min, max, count: indices.length, leaf: false, children: [] };
    maxDepth = Math.max(maxDepth, depth);
    if (indices.length <= maxPoints) {
      node.leaf = true;
      leaves.push({ node, indices });
      return node;
    }
    const mid: [number, number, number] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
    const buckets: number[][] = [[], [], [], [], [], [], [], []];
    for (const i of indices) {
      const b = (ecef[i * 3]! >= mid[0] ? 1 : 0) | (ecef[i * 3 + 1]! >= mid[1] ? 2 : 0) | (ecef[i * 3 + 2]! >= mid[2] ? 4 : 0);
      buckets[b]!.push(i);
    }
    const nonEmpty = buckets.filter((b) => b.length > 0);
    if (nonEmpty.length <= 1) {
      // 所有点重合在同一八分体：无法继续细分，退化为叶节点
      node.leaf = true;
      leaves.push({ node, indices });
      return node;
    }
    for (const bucket of nonEmpty) {
      const bmin: [number, number, number] = [Infinity, Infinity, Infinity];
      const bmax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
      for (const i of bucket) {
        for (let k = 0; k < 3; k++) {
          const v = ecef[i * 3 + k]!;
          if (v < bmin[k]!) bmin[k] = v;
          if (v > bmax[k]!) bmax[k] = v;
        }
      }
      node.children.push(build(bucket, bmin, bmax, depth + 1));
    }
    return node;
  };

  const all: number[] = new Array(n);
  for (let i = 0; i < n; i++) all[i] = i;
  const root = build(all, rootMin, rootMax, 0);

  await mkdir(join(outDir, "tiles"), { recursive: true });
  for (const { node, indices } of leaves) {
    const positions = new Float32Array(indices.length * 3);
    const colors = las.colors ? new Uint8Array(indices.length * 3) : null;
    for (let k = 0; k < indices.length; k++) {
      const i = indices[k]!;
      positions[k * 3] = ecef[i * 3]! - center[0];
      positions[k * 3 + 1] = ecef[i * 3 + 1]! - center[1];
      positions[k * 3 + 2] = ecef[i * 3 + 2]! - center[2];
      if (colors && las.colors) {
        colors[k * 3] = las.colors[i * 3]!;
        colors[k * 3 + 1] = las.colors[i * 3 + 1]!;
        colors[k * 3 + 2] = las.colors[i * 3 + 2]!;
      }
    }
    const buf = encodePnts(positions, colors, center);
    await writeFile(join(outDir, "tiles", `${node.id}.pnts`), buf);
  }

  const toTile = (node: OctNode): Tile => {
    const hx = (node.max[0] - node.min[0]) / 2;
    const hy = (node.max[1] - node.min[1]) / 2;
    const hz = (node.max[2] - node.min[2]) / 2;
    const cx = (node.max[0] + node.min[0]) / 2;
    const cy = (node.max[1] + node.min[1]) / 2;
    const cz = (node.max[2] + node.min[2]) / 2;
    const tile: Tile = {
      boundingVolume: { box: [cx, cy, cz, hx, 0, 0, 0, hy, 0, 0, 0, hz] },
      geometricError: node.leaf ? 0 : diagonal(node.min, node.max),
      refine: "ADD",
    };
    if (node.leaf) tile.content = { uri: `tiles/${node.id}.pnts` };
    if (node.children.length) tile.children = node.children.map(toTile);
    return tile;
  };

  const tileset: Tileset = {
    asset: { version: "1.0", generator: "cesiumlab-replica" },
    geometricError: diagonal(rootMin, rootMax),
    root: toTile(root),
  };
  await writeFile(join(outDir, "tileset.json"), JSON.stringify(tileset, null, 2));

  return {
    name,
    points: n,
    tiles: leaves.length,
    leaves: leaves.length,
    maxDepth,
    bounds: [west, south, east, north],
    tileset,
  };
}

/** 计算 ECEF 点集中心对应的经纬度（供相机定位） */
export function ecefCenterToLonLat(center: [number, number, number]): [number, number, number] {
  return ecefToLonLat(center[0], center[1], center[2]);
}

export function ecefDistance(a: [number, number, number], b: [number, number, number]): number {
  return vecLen([a[0] - b[0], a[1] - b[1], a[2] - b[2]]);
}

// 地形切片：GeoTIFF DEM → quantized-mesh 1.0（gzip）+ layer.json
import { gzipSync } from "node:zlib";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RasterSampler, readRaster } from "./raster.js";
import {
  clamp,
  geoTileBounds,
  geoTileRange,
  lonLatToEcef,
  vecLen,
  vecSub,
  type BBox,
} from "./geo.js";
import {
  computeOctNormals,
  cutHole,
  fillHoles,
  flattenHeights,
  holeMask,
  type TerrainEditOptions,
} from "./terrainEdit.js";

export interface TerrainOptions {
  /** 最大层级；默认按 DEM 分辨率自动推算 */
  maxZoom?: number;
  /** 每瓦片网格边长（顶点数，2^k+1），默认 33 */
  gridSize?: number;
  name?: string;
  /** 地形编辑算子（压平 / 挖洞 / 补洞 / 法线） */
  edit?: TerrainEditOptions;
}

export interface EncodeMeshOptions {
  /** 顶点洞遮罩：1 表示该顶点位于挖洞范围；三个顶点全为 1 的三角形不输出 */
  mask?: Uint8Array;
  /** oct 编码法线（2 字节/顶点，行主序），输出扩展 id=1 */
  normals?: Uint8Array;
}

export interface AvailableRange {
  startX: number;
  startY: number;
  endX: number;
  endY: number;
}

export interface LayerJson {
  tilejson: string;
  name: string;
  description: string;
  version: string;
  format: string;
  attribution: string;
  scheme: string;
  /** 瓦片 URL 模板（CesiumTerrainProvider 必需） */
  tiles: string[];
  extensions: string[];
  projection: string;
  bounds: BBox;
  minzoom: number;
  maxzoom: number;
  available: AvailableRange[][];
}

export interface QuantizedMeshHeader {
  center: [number, number, number];
  minimumHeight: number;
  maximumHeight: number;
  boundingSphereCenter: [number, number, number];
  boundingSphereRadius: number;
  horizonOcclusionPoint: [number, number, number];
}

export interface DecodedMesh {
  header: QuantizedMeshHeader;
  vertexCount: number;
  /** 已反 zigzag 的量化 u/v/height（0..32767） */
  u: Uint16Array;
  v: Uint16Array;
  height: Uint16Array;
  /** 反量化高度（米） */
  heights: Float32Array;
  indices: Uint32Array;
  edges: { west: Uint32Array; south: Uint32Array; east: Uint32Array; north: Uint32Array };
  extensions: Array<{ id: number; data: Buffer }>;
}

const HEADER_BYTES = 88;

function zigzagEncodeDelta(arr: Uint16Array): void {
  let prev = 0;
  for (let i = 0; i < arr.length; i++) {
    const cur = arr[i]!;
    const d = cur - prev;
    prev = cur;
    arr[i] = ((d << 1) ^ (d >> 15)) & 0xffff;
  }
}

function zigzagDecodeDelta(arr: Uint16Array): void {
  let prev = 0;
  for (let i = 0; i < arr.length; i++) {
    const code = arr[i]!;
    const d = (code >> 1) ^ -(code & 1);
    prev += d;
    arr[i] = prev;
  }
}

/** 把规则格网高度编码为 quantized-mesh 1.0（未 gzip） */
export function encodeQuantizedMesh(
  heights: Float32Array,
  gridSize: number,
  bounds: BBox,
  opts: EncodeMeshOptions = {},
): { buffer: Buffer; header: QuantizedMeshHeader } {
  const n = gridSize;
  const vertexCount = n * n;
  if (heights.length !== vertexCount) throw new Error(`heights 长度 ${heights.length} 与 gridSize ${n} 不符`);
  const [west, south, east, north] = bounds;

  let minH = Infinity;
  let maxH = -Infinity;
  for (let i = 0; i < vertexCount; i++) {
    const h = heights[i]!;
    if (h < minH) minH = h;
    if (h > maxH) maxH = h;
  }
  const range = maxH - minH;

  const u = new Uint16Array(vertexCount);
  const v = new Uint16Array(vertexCount);
  const qh = new Uint16Array(vertexCount);
  for (let j = 0; j < n; j++) {
    const qv = Math.round((j / (n - 1)) * 32767);
    for (let i = 0; i < n; i++) {
      const idx = j * n + i;
      u[idx] = Math.round((i / (n - 1)) * 32767);
      v[idx] = qv;
      qh[idx] = range > 0 ? Math.round(((heights[idx]! - minH) / range) * 32767) : 0;
    }
  }

  // 三角形（逆时针：自上方俯视），先按行主序顶点编号生成；洞遮罩内三角形跳过
  const mask = opts.mask;
  const tris: number[] = [];
  for (let j = 0; j < n - 1; j++) {
    for (let i = 0; i < n - 1; i++) {
      const a = j * n + i;
      const b = a + 1;
      const c = a + n;
      const d = c + 1;
      if (!(mask && mask[a] && mask[b] && mask[c])) tris.push(a, b, c);
      if (!(mask && mask[b] && mask[d] && mask[c])) tris.push(b, d, c);
    }
  }
  const rawTris = new Uint32Array(tris);
  const triangleCount = rawTris.length / 3;

  // 重排顶点：按“首次被索引引用”的顺序重新编号，使 16 位 high-water-mark 编码合法；
  // 未被引用的顶点（洞内顶点）追加在末尾，保持 vertexCount 不变
  const remap = new Int32Array(vertexCount).fill(-1);
  const newToOld: number[] = [];
  for (let i = 0; i < rawTris.length; i++) {
    const old = rawTris[i]!;
    if (remap[old] === -1) {
      remap[old] = newToOld.length;
      newToOld.push(old);
    }
    rawTris[i] = remap[old]!;
  }
  for (let old = 0; old < vertexCount; old++) {
    if (remap[old] === -1) {
      remap[old] = newToOld.length;
      newToOld.push(old);
    }
  }

  // 按新编号重排顶点属性
  const u2 = new Uint16Array(vertexCount);
  const v2 = new Uint16Array(vertexCount);
  const qh2 = new Uint16Array(vertexCount);
  for (let ni = 0; ni < vertexCount; ni++) {
    const oi = newToOld[ni]!;
    u2[ni] = u[oi]!;
    v2[ni] = v[oi]!;
    qh2[ni] = qh[oi]!;
  }
  zigzagEncodeDelta(u2);
  zigzagEncodeDelta(v2);
  zigzagEncodeDelta(qh2);

  // 索引：16 位 high-water-mark 或 32 位原始索引
  const use16 = vertexCount <= 65536;
  const indexBytes = use16 ? 2 : 4;
  const idxBuf = Buffer.alloc(3 * triangleCount * indexBytes);
  let highest = -1;
  let pos = 0;
  for (let i = 0; i < rawTris.length; i++) {
    const idx = rawTris[i]!;
    if (use16) {
      let code: number;
      if (idx === highest + 1) {
        code = 0;
        highest = idx;
      } else {
        code = highest - idx + 1;
      }
      if (code < 0 || code > 0xffff) throw new Error(`HWM 编码越界: ${code}`);
      idxBuf.writeUInt16LE(code, pos);
      pos += 2;
    } else {
      idxBuf.writeUInt32LE(idx, pos);
      pos += 4;
    }
  }

  // 边索引（顶点重排后需映射回新编号）
  const westEdge: number[] = [];
  const southEdge: number[] = [];
  const eastEdge: number[] = [];
  const northEdge: number[] = [];
  for (let j = 0; j < n; j++) {
    westEdge.push(remap[j * n]!);
    eastEdge.push(remap[j * n + n - 1]!);
  }
  for (let i = 0; i < n; i++) {
    southEdge.push(remap[i]!);
    northEdge.push(remap[(n - 1) * n + i]!);
  }
  const edgeBytes = use16 ? 2 : 4;
  const edgesBuf = Buffer.alloc(4 * 4 + 4 * n * edgeBytes);
  let ep = 0;
  for (const edge of [westEdge, southEdge, eastEdge, northEdge]) {
    edgesBuf.writeUInt32LE(edge.length, ep);
    ep += 4;
    for (const idx of edge) {
      if (use16) {
        edgesBuf.writeUInt16LE(idx, ep);
        ep += 2;
      } else {
        edgesBuf.writeUInt32LE(idx, ep);
        ep += 4;
      }
    }
  }

  // 头：ECEF 中心 / 包围球 / 地平线遮挡点
  const midLon = (west + east) / 2;
  const midLat = (south + north) / 2;
  const midH = (minH + maxH) / 2;
  const center = lonLatToEcef(midLon, midLat, midH);
  let radius = 0;
  for (let j = 0; j < n; j++) {
    const lat = south + (j / (n - 1)) * (north - south);
    for (let i = 0; i < n; i++) {
      const lon = west + (i / (n - 1)) * (east - west);
      const p = lonLatToEcef(lon, lat, heights[j * n + i]!);
      const dist = vecLen(vecSub(p, center));
      if (dist > radius) radius = dist;
    }
  }
  const header: QuantizedMeshHeader = {
    center,
    minimumHeight: minH,
    maximumHeight: maxH,
    boundingSphereCenter: center,
    boundingSphereRadius: radius,
    horizonOcclusionPoint: center,
  };

  const headerBuf = Buffer.alloc(HEADER_BYTES);
  headerBuf.writeDoubleLE(center[0], 0);
  headerBuf.writeDoubleLE(center[1], 8);
  headerBuf.writeDoubleLE(center[2], 16);
  headerBuf.writeFloatLE(minH, 24);
  headerBuf.writeFloatLE(maxH, 28);
  headerBuf.writeDoubleLE(center[0], 32);
  headerBuf.writeDoubleLE(center[1], 40);
  headerBuf.writeDoubleLE(center[2], 48);
  headerBuf.writeDoubleLE(radius, 56);
  headerBuf.writeDoubleLE(center[0], 64);
  headerBuf.writeDoubleLE(center[1], 72);
  headerBuf.writeDoubleLE(center[2], 80);

  const vertexBuf = Buffer.alloc(4 + 6 * vertexCount);
  vertexBuf.writeUInt32LE(vertexCount, 0);
  Buffer.from(u2.buffer, u2.byteOffset, u2.byteLength).copy(vertexBuf, 4);
  Buffer.from(v2.buffer, v2.byteOffset, v2.byteLength).copy(vertexBuf, 4 + 2 * vertexCount);
  Buffer.from(qh2.buffer, qh2.byteOffset, qh2.byteLength).copy(vertexBuf, 4 + 4 * vertexCount);

  const triCountBuf = Buffer.alloc(4);
  triCountBuf.writeUInt32LE(triangleCount, 0);

  // 扩展：oct 编码顶点法线（id=1），扩展头为 uint8 id + uint32 length（quantized-mesh 1.0 规范）
  const extParts: Buffer[] = [];
  if (opts.normals) {
    const nrm = new Uint8Array(vertexCount * 2);
    for (let ni = 0; ni < vertexCount; ni++) {
      const oi = newToOld[ni]!;
      nrm[ni * 2] = opts.normals[oi * 2]!;
      nrm[ni * 2 + 1] = opts.normals[oi * 2 + 1]!;
    }
    const hdr = Buffer.alloc(5);
    hdr.writeUInt8(1, 0);
    hdr.writeUInt32LE(nrm.length, 1);
    extParts.push(hdr, Buffer.from(nrm.buffer, nrm.byteOffset, nrm.byteLength));
  }

  const buffer = Buffer.concat([headerBuf, vertexBuf, triCountBuf, idxBuf, edgesBuf, ...extParts]);
  return { buffer, header };
}

/** 解析 quantized-mesh 1.0（未 gzip 的原始字节），用于回读校验与 inspect */
export function decodeQuantizedMesh(input: Buffer): DecodedMesh {
  const buf = input;
  if (buf.length < HEADER_BYTES + 4) throw new Error("quantized-mesh 数据过短");
  let p = 0;
  const header: QuantizedMeshHeader = {
    center: [buf.readDoubleLE(0), buf.readDoubleLE(8), buf.readDoubleLE(16)],
    minimumHeight: buf.readFloatLE(24),
    maximumHeight: buf.readFloatLE(28),
    boundingSphereCenter: [buf.readDoubleLE(32), buf.readDoubleLE(40), buf.readDoubleLE(48)],
    boundingSphereRadius: buf.readDoubleLE(56),
    horizonOcclusionPoint: [buf.readDoubleLE(64), buf.readDoubleLE(72), buf.readDoubleLE(80)],
  };
  p = HEADER_BYTES;
  const vertexCount = buf.readUInt32LE(p);
  p += 4;
  if (p + 6 * vertexCount > buf.length) throw new Error("quantized-mesh 顶点数据截断");
  const u = new Uint16Array(vertexCount);
  const v = new Uint16Array(vertexCount);
  const height = new Uint16Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) u[i] = buf.readUInt16LE(p + 2 * i);
  p += 2 * vertexCount;
  for (let i = 0; i < vertexCount; i++) v[i] = buf.readUInt16LE(p + 2 * i);
  p += 2 * vertexCount;
  for (let i = 0; i < vertexCount; i++) height[i] = buf.readUInt16LE(p + 2 * i);
  p += 2 * vertexCount;
  zigzagDecodeDelta(u);
  zigzagDecodeDelta(v);
  zigzagDecodeDelta(height);

  const triangleCount = buf.readUInt32LE(p);
  p += 4;
  const use16 = vertexCount <= 65536;
  const indexBytes = use16 ? 2 : 4;
  if (p + 3 * triangleCount * indexBytes > buf.length) throw new Error("quantized-mesh 索引数据截断");
  const indices = new Uint32Array(triangleCount * 3);
  if (use16) {
    let highest = -1;
    for (let i = 0; i < indices.length; i++) {
      const code = buf.readUInt16LE(p + 2 * i);
      let idx: number;
      if (code === 0) {
        highest += 1;
        idx = highest;
      } else {
        idx = highest - code + 1;
      }
      if (idx < 0 || idx >= vertexCount) throw new Error(`quantized-mesh 索引越界: ${idx}`);
      indices[i] = idx;
    }
  } else {
    for (let i = 0; i < indices.length; i++) indices[i] = buf.readUInt32LE(p + 4 * i);
  }
  p += 3 * triangleCount * indexBytes;

  const readEdge = (): Uint32Array => {
    const count = buf.readUInt32LE(p);
    p += 4;
    const arr = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
      arr[i] = use16 ? buf.readUInt16LE(p + 2 * i) : buf.readUInt32LE(p + 4 * i);
    }
    p += count * indexBytes;
    return arr;
  };
  const edges = { west: readEdge(), south: readEdge(), east: readEdge(), north: readEdge() };

  const range = header.maximumHeight - header.minimumHeight;
  const heights = new Float32Array(vertexCount);
  for (let i = 0; i < vertexCount; i++) heights[i] = header.minimumHeight + (height[i]! / 32767) * range;

  const extensions: Array<{ id: number; data: Buffer }> = [];
  while (p + 5 <= buf.length) {
    const id = buf.readUInt8(p);
    const len = buf.readUInt32LE(p + 1);
    if (p + 5 + len > buf.length) throw new Error("quantized-mesh 扩展数据截断");
    extensions.push({ id, data: buf.subarray(p + 5, p + 5 + len) });
    p += 5 + len;
  }

  return { header, vertexCount, u, v, height, heights, indices, edges, extensions };
}

export interface TerrainResult {
  tiles: number;
  minZoom: number;
  maxZoom: number;
  bounds: BBox;
  layer: LayerJson;
}

/** DEM GeoTIFF → quantized-mesh 瓦片目录 + layer.json */
export async function sliceTerrain(demPath: string, outDir: string, opts: TerrainOptions = {}): Promise<TerrainResult> {
  const raster = await readRaster(demPath);
  if (raster.epsg !== 4326) {
    throw new Error(`地形切片当前仅支持 EPSG:4326 的 GeoTIFF DEM（输入为 EPSG:${raster.epsg}）`);
  }
  const sampler = new RasterSampler(raster);
  const gridSize = opts.gridSize ?? 33;
  if (gridSize < 3 || gridSize > 257 || (gridSize - 1) % 2 !== 0) {
    throw new Error("gridSize 必须是 2^k+1 且位于 [3, 257]");
  }
  const [west, south, east, north] = raster.bbox;
  const bounds: BBox = [
    clamp(west, -180, 180),
    clamp(south, -90, 90),
    clamp(east, -180, 180),
    clamp(north, -90, 90),
  ];
  const pixelDeg = (east - west) / raster.width;
  const autoZoom = clamp(Math.floor(Math.log2(180 / (pixelDeg * (gridSize - 1)))), 0, 16);
  const maxZoom = clamp(opts.maxZoom ?? autoZoom, 0, 18);
  const name = opts.name ?? "terrain";
  const available: AvailableRange[][] = [];
  let tiles = 0;

  for (let z = 0; z <= maxZoom; z++) {
    const range = geoTileRange(z, bounds);
    const byRow = new Map<number, number[]>();
    for (let y = range.minY; y <= range.maxY; y++) {
      for (let x = range.minX; x <= range.maxX; x++) {
        const tb = geoTileBounds(z, x, y);
        let heights: Float32Array = new Float32Array(gridSize * gridSize);
        for (let j = 0; j < gridSize; j++) {
          const lat = tb[1] + (j / (gridSize - 1)) * (tb[3] - tb[1]);
          for (let i = 0; i < gridSize; i++) {
            const lon = tb[0] + (i / (gridSize - 1)) * (tb[2] - tb[0]);
            heights[j * gridSize + i] = sampler.sample(lon, lat, 0, true);
          }
        }
        // 地形编辑算子：压平 → 挖洞/补洞 → 法线
        const edit = opts.edit;
        let mask: Uint8Array | undefined;
        let normals: Uint8Array | undefined;
        if (edit) {
          if (edit.flatten) heights = flattenHeights(heights, gridSize, tb, edit.flatten.bbox, edit.flatten.height);
          if (edit.hole) {
            if (edit.fillHoles) heights = fillHoles(cutHole(heights, gridSize, tb, edit.hole.bbox), gridSize);
            else mask = holeMask(gridSize, tb, edit.hole.bbox);
          }
          if (edit.fillHoles && !edit.hole) heights = fillHoles(heights, gridSize);
          if (edit.normals) normals = computeOctNormals(heights, gridSize, tb);
        }
        const { buffer } = encodeQuantizedMesh(heights, gridSize, tb, { mask, normals });
        const dir = join(outDir, String(z), String(x));
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, `${y}.terrain`), gzipSync(buffer, { level: 6 }));
        const list = byRow.get(y) ?? [];
        list.push(x);
        byRow.set(y, list);
        tiles++;
      }
    }
    const ranges: AvailableRange[] = [];
    for (const y of [...byRow.keys()].sort((a, b) => a - b)) {
      const xs = byRow.get(y)!.sort((a, b) => a - b);
      let start = xs[0]!;
      let prev = xs[0]!;
      for (let k = 1; k < xs.length; k++) {
        const x = xs[k]!;
        if (x === prev + 1) {
          prev = x;
          continue;
        }
        ranges.push({ startX: start, startY: y, endX: prev, endY: y });
        start = x;
        prev = x;
      }
      ranges.push({ startX: start, startY: y, endX: prev, endY: y });
    }
    available.push(ranges);
  }

  const layer: LayerJson = {
    tilejson: "2.1.0",
    name,
    description: `${name} quantized-mesh terrain`,
    version: "1.0.0",
    format: "quantized-mesh-1.0",
    attribution: "",
    scheme: "tms",
    tiles: ["{z}/{x}/{y}.terrain?v={version}"],
    extensions: opts.edit?.normals ? ["octvertexnormals"] : [],
    projection: "EPSG:4326",
    bounds,
    minzoom: 0,
    maxzoom: maxZoom,
    available,
  };
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "layer.json"), JSON.stringify(layer, null, 2));
  return { tiles, minZoom: 0, maxZoom, bounds, layer };
}

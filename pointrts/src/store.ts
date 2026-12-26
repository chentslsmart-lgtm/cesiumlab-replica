// out-of-core 点云存储：流式 LAS 入库 → 八叉树 TileBlock（fine + coarse）落盘，元数据常驻内存
import { appendFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { lonLatToEcef, ecefToLonLat, type BBox } from "./core/geo.js";
import { streamLas } from "./io/las.js";
import type { DatasetMeta } from "./types.js";

export const RECORD_BYTES = 24; // dx,dy,dz,h (f32×4) + r,g,b,cls (u8×4) + intensity (u16) + pad(2)

export interface IngestOptions {
  id: string;
  name?: string;
  lasPath: string;
  storeDir: string;
  maxPointsPerBlock?: number;
  /** 每批流式读取点数（默认 65536） */
  chunkPoints?: number;
  srs?: "epsg:4326" | "epsg:3857";
  token?: string;
  onProgress?: (p: { phase: string; processed: number; total: number }) => void;
}

interface IngestState {
  phase: "pass2";
  id: string;
  name: string;
  lasPath: string;
  srs: "epsg:4326" | "epsg:3857";
  token?: string;
  maxPointsPerBlock: number;
  count: number;
  bounds: BBox;
  ecefMin: [number, number, number];
  ecefMax: [number, number, number];
  depth: number;
  leafCount: number;
  lastIndex: number;
  leafCounts: number[];
  minH: number;
  maxH: number;
}

export function datasetDir(storeDir: string, id: string): string {
  return join(storeDir, "datasets", id);
}

function leafBase(depth: number): number {
  return (8 ** depth - 1) / 7;
}

/** 由根包围盒与八叉树深度计算叶子节点包围盒 */
function splitBounds(min: [number, number, number], max: [number, number, number], depth: number, leafIdx: number): { min: [number, number, number]; max: [number, number, number] } {
  let lo: [number, number, number] = [...min];
  let hi: [number, number, number] = [...max];
  const digits: number[] = [];
  let idx = leafIdx;
  for (let l = 0; l < depth; l++) {
    digits.unshift(idx % 8);
    idx = Math.floor(idx / 8);
  }
  for (const b of digits) {
    for (let k = 0; k < 3; k++) {
      const mid = (lo[k]! + hi[k]!) / 2;
      if ((b >> k) & 1) lo[k] = mid;
      else hi[k] = mid;
    }
  }
  return { min: lo, max: hi };
}

function leafIndexOf(x: number, y: number, z: number, min: [number, number, number], max: [number, number, number], depth: number): number {
  let lo: [number, number, number] = [...min];
  let hi: [number, number, number] = [...max];
  let idx = 0;
  for (let l = 0; l < depth; l++) {
    let b = 0;
    for (let k = 0; k < 3; k++) {
      const mid = (lo[k]! + hi[k]!) / 2;
      const v = k === 0 ? x : k === 1 ? y : z;
      if (v >= mid) {
        b |= 1 << k;
        lo[k] = mid;
      } else {
        hi[k] = mid;
      }
    }
    idx = idx * 8 + b;
  }
  return idx;
}

async function writeRecord(buf: Buffer, o: number, dx: number, dy: number, dz: number, h: number, r: number, g: number, b: number, cls: number, intensity: number): Promise<void> {
  buf.writeFloatLE(dx, o);
  buf.writeFloatLE(dy, o + 4);
  buf.writeFloatLE(dz, o + 8);
  buf.writeFloatLE(h, o + 12);
  buf.writeUInt8(r, o + 16);
  buf.writeUInt8(g, o + 17);
  buf.writeUInt8(b, o + 18);
  buf.writeUInt8(cls, o + 19);
  buf.writeUInt16LE(intensity, o + 20);
  buf.writeUInt16LE(0, o + 22);
}

/** 流式入库 LAS：两遍扫描（第一遍统计范围，第二遍分块写临时文件），支持断点续跑与进度回调 */
export async function ingestLas(opts: IngestOptions): Promise<DatasetMeta> {
  const dsDir = datasetDir(opts.storeDir, opts.id);
  const tmpDir = join(dsDir, "tmp");
  const blocksDir = join(dsDir, "blocks");
  const stateFile = join(dsDir, "state.json");
  const metaFile = join(dsDir, "dataset.json");
  const maxPointsPerBlock = opts.maxPointsPerBlock ?? 20000;

  // 已完成则幂等返回
  try {
    const done = JSON.parse(await readFile(metaFile, "utf8")) as DatasetMeta;
    if (done.id === opts.id && done.completed) return done;
  } catch {
    // 未完成
  }
  await mkdir(tmpDir, { recursive: true });
  await mkdir(blocksDir, { recursive: true });

  let state: IngestState | null = null;
  try {
    state = JSON.parse(await readFile(stateFile, "utf8")) as IngestState;
  } catch {
    state = null;
  }

  if (!state) {
    // Pass 1：统计范围与点数（不保留点数据）
    let count = 0;
    let west = Infinity, south = Infinity, east = -Infinity, north = -Infinity;
    const emin: [number, number, number] = [Infinity, Infinity, Infinity];
    const emax: [number, number, number] = [-Infinity, -Infinity, -Infinity];
    let minH = Infinity, maxH = -Infinity;
    for await (const batch of streamLas(opts.lasPath, { srs: opts.srs, chunkPoints: opts.chunkPoints })) {
      for (let i = 0; i < batch.count; i++) {
        const lon = batch.lon[i]!, lat = batch.lat[i]!, h = batch.h[i]!;
        west = Math.min(west, lon);
        east = Math.max(east, lon);
        south = Math.min(south, lat);
        north = Math.max(north, lat);
        minH = Math.min(minH, h);
        maxH = Math.max(maxH, h);
        const p = lonLatToEcef(lon, lat, h);
        for (let k = 0; k < 3; k++) {
          emin[k] = Math.min(emin[k]!, p[k]!);
          emax[k] = Math.max(emax[k]!, p[k]!);
        }
      }
      count += batch.count;
      opts.onProgress?.({ phase: "scan", processed: count, total: count });
    }
    if (count === 0) throw new Error("LAS 文件没有点");
    let depth = 0;
    while (depth < 3 && count / 8 ** depth > maxPointsPerBlock) depth++;
    const leafCount = 8 ** depth;
    state = {
      phase: "pass2",
      id: opts.id,
      name: opts.name ?? opts.id,
      lasPath: opts.lasPath,
      srs: opts.srs ?? "epsg:4326",
      token: opts.token,
      maxPointsPerBlock,
      count,
      bounds: [west, south, east, north],
      ecefMin: emin,
      ecefMax: emax,
      depth,
      leafCount,
      lastIndex: 0,
      leafCounts: new Array<number>(leafCount).fill(0),
      minH,
      maxH,
    };
    await writeFile(stateFile, JSON.stringify(state));
  }

  // Pass 2：流式分块写临时文件（支持从 lastIndex 续跑）
  const tmpPath = (leaf: number): string => join(tmpDir, `leaf-${leaf}.bin`);
  const leafCenter = (leaf: number): [number, number, number] => {
    const b = splitBounds(state!.ecefMin, state!.ecefMax, state!.depth, leaf);
    return [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
  };
  for await (const batch of streamLas(opts.lasPath, { srs: state.srs, skip: state.lastIndex, chunkPoints: opts.chunkPoints })) {
    const groups = new Map<number, Buffer[]>();
    for (let i = 0; i < batch.count; i++) {
      const p = lonLatToEcef(batch.lon[i]!, batch.lat[i]!, batch.h[i]!);
      const leaf = leafIndexOf(p[0], p[1], p[2], state.ecefMin, state.ecefMax, state.depth);
      const c = leafCenter(leaf);
      const buf = Buffer.allocUnsafe(RECORD_BYTES);
      await writeRecord(buf, 0, p[0] - c[0], p[1] - c[1], p[2] - c[2], batch.h[i]!, batch.r[i]!, batch.g[i]!, batch.b[i]!, batch.classification[i]!, batch.intensity[i]!);
      let arr = groups.get(leaf);
      if (!arr) {
        arr = [];
        groups.set(leaf, arr);
      }
      arr.push(buf);
    }
    for (const [leaf, bufs] of groups) {
      await appendFile(tmpPath(leaf), Buffer.concat(bufs));
      state.leafCounts[leaf] = (state.leafCounts[leaf] ?? 0) + bufs.length;
    }
    state.lastIndex += batch.count;
    await writeFile(stateFile, JSON.stringify(state));
    opts.onProgress?.({ phase: "ingest", processed: state.lastIndex, total: state.count });
  }

  // 组装 TileBlock：每叶 fine 记录 + 粗采样记录
  const blocks: DatasetMeta["blocks"] = [];
  for (let leaf = 0; leaf < state.leafCount; leaf++) {
    const cnt = state.leafCounts[leaf] ?? 0;
    if (cnt === 0) continue;
    const raw = await readFile(tmpPath(leaf));
    const b = splitBounds(state.ecefMin, state.ecefMax, state.depth, leaf);
    const center: [number, number, number] = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
    const half: [number, number, number] = [(b.max[0] - b.min[0]) / 2, (b.max[1] - b.min[1]) / 2, (b.max[2] - b.min[2]) / 2];
    const nodeId = leafBase(state.depth) + leaf;
    const coarseEvery = Math.max(1, Math.ceil(cnt / 2000));
    const coarseCount = Math.ceil(cnt / coarseEvery);
    const meta = {
      nodeId,
      leaf,
      count: cnt,
      coarseCount,
      coarseEvery,
      center,
      half,
      min: b.min,
      max: b.max,
    };
    const metaBuf = Buffer.from(JSON.stringify(meta), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32LE(metaBuf.length, 0);
    const coarse = Buffer.alloc(coarseCount * RECORD_BYTES);
    let ci = 0;
    for (let i = 0; i < cnt; i += coarseEvery) {
      raw.copy(coarse, ci * RECORD_BYTES, i * RECORD_BYTES, (i + 1) * RECORD_BYTES);
      ci++;
    }
    await writeFile(join(blocksDir, `${nodeId}.bin`), Buffer.concat([header, metaBuf, raw, coarse]));
    await rm(tmpPath(leaf), { force: true });
    blocks.push({ nodeId, leaf, count: cnt, coarseCount, center, half });
  }

  const meta: DatasetMeta = {
    id: state.id,
    name: state.name,
    points: state.count,
    bounds: state.bounds,
    ecefMin: state.ecefMin,
    ecefMax: state.ecefMax,
    depth: state.depth,
    leafCount: state.leafCount,
    blockCount: blocks.length,
    blocks,
    fields: ["lon", "lat", "height", "intensity", "classification", "r", "g", "b"],
    ranges: { height: [state.minH, state.maxH], intensity: [0, 65535], classification: [0, 31] },
    srs: state.srs,
    token: state.token,
    createdAt: new Date().toISOString(),
    completed: true,
  };
  await writeFile(metaFile, JSON.stringify(meta, null, 2));
  await rm(stateFile, { force: true });
  await rm(tmpDir, { recursive: true, force: true });
  opts.onProgress?.({ phase: "done", processed: state.count, total: state.count });
  return meta;
}

export interface BlockData {
  meta: { nodeId: number; leaf: number; count: number; coarseCount: number; coarseEvery: number; center: [number, number, number]; half: [number, number, number] };
  fine: Buffer;
  coarse: Buffer;
}

/** 读取单块 TileBlock（fine 与 coarse 记录） */
export async function readBlock(storeDir: string, datasetId: string, nodeId: number): Promise<BlockData | null> {
  const file = join(datasetDir(storeDir, datasetId), "blocks", `${nodeId}.bin`);
  let buf: Buffer;
  try {
    buf = await readFile(file);
  } catch {
    return null;
  }
  const metaLen = buf.readUInt32LE(0);
  const meta = JSON.parse(buf.toString("utf8", 4, 4 + metaLen)) as BlockData["meta"];
  const fineStart = 4 + metaLen;
  const fineEnd = fineStart + meta.count * RECORD_BYTES;
  const coarseEnd = fineEnd + meta.coarseCount * RECORD_BYTES;
  return { meta, fine: buf.subarray(fineStart, fineEnd), coarse: buf.subarray(fineEnd, coarseEnd) };
}

/** 读取某节点下所有后代叶子的粗采样记录（用于内部节点 LOD 内容） */
export async function collectCoarse(storeDir: string, meta: DatasetMeta, nodeId: number): Promise<{ center: [number, number, number]; half: [number, number, number]; points: Array<{ x: number; y: number; z: number; h: number; r: number; g: number; b: number; cls: number; intensity: number }> }> {
  const depth = meta.depth;
  const base = leafBase(depth);
  const level = levelOf(nodeId, depth);
  const index = nodeId - (8 ** level - 1) / 7;
  const leafStart = base + index * 8 ** (depth - level);
  const leafEnd = leafStart + 8 ** (depth - level) - 1;
  const nodeBox = nodeBounds(meta, nodeId);
  const center: [number, number, number] = [(nodeBox.min[0] + nodeBox.max[0]) / 2, (nodeBox.min[1] + nodeBox.max[1]) / 2, (nodeBox.min[2] + nodeBox.max[2]) / 2];
  const half: [number, number, number] = [(nodeBox.max[0] - nodeBox.min[0]) / 2, (nodeBox.max[1] - nodeBox.min[1]) / 2, (nodeBox.max[2] - nodeBox.min[2]) / 2];
  const points: Array<{ x: number; y: number; z: number; h: number; r: number; g: number; b: number; cls: number; intensity: number }> = [];
  for (const blk of meta.blocks) {
    const leafNode = base + blk.leaf;
    if (leafNode < leafStart || leafNode > leafEnd) continue;
    const data = await readBlock(storeDir, meta.id, blk.nodeId);
    if (!data) continue;
    for (let i = 0; i < data.meta.coarseCount; i++) {
      const o = i * RECORD_BYTES;
      points.push({
        x: data.meta.center[0] + data.coarse.readFloatLE(o) - center[0],
        y: data.meta.center[1] + data.coarse.readFloatLE(o + 4) - center[1],
        z: data.meta.center[2] + data.coarse.readFloatLE(o + 8) - center[2],
        h: data.coarse.readFloatLE(o + 12),
        r: data.coarse.readUInt8(o + 16),
        g: data.coarse.readUInt8(o + 17),
        b: data.coarse.readUInt8(o + 18),
        cls: data.coarse.readUInt8(o + 19),
        intensity: data.coarse.readUInt16LE(o + 20),
      });
    }
  }
  return { center, half, points };
}

export function levelOf(nodeId: number, maxDepth: number): number {
  for (let l = 0; l <= maxDepth; l++) {
    const start = (8 ** l - 1) / 7;
    const end = start + 8 ** l - 1;
    if (nodeId >= start && nodeId <= end) return l;
  }
  return maxDepth;
}

/** 八叉树节点 ECEF 包围盒：沿节点路径逐层八分根包围盒 */
export function nodeBounds(meta: DatasetMeta, nodeId: number): { min: [number, number, number]; max: [number, number, number] } {
  const depth = meta.depth;
  const level = levelOf(nodeId, depth);
  const index = nodeId - (8 ** level - 1) / 7;
  const lo: [number, number, number] = [...meta.ecefMin];
  const hi: [number, number, number] = [...meta.ecefMax];
  const digits: number[] = [];
  let idx = index;
  for (let l = 0; l < level; l++) {
    digits.unshift(idx % 8);
    idx = Math.floor(idx / 8);
  }
  for (const b of digits) {
    for (let k = 0; k < 3; k++) {
      const mid = (lo[k]! + hi[k]!) / 2;
      if ((b >> k) & 1) lo[k] = mid;
      else hi[k] = mid;
    }
  }
  return { min: lo, max: hi };
}

export interface DatasetStat {
  dir: string;
  bytes: number;
  blockFiles: number;
}

export async function datasetSize(storeDir: string, id: string): Promise<DatasetStat> {
  const dir = datasetDir(storeDir, id);
  let bytes = 0;
  let blockFiles = 0;
  const { readdir } = await import("node:fs/promises");
  try {
    for (const f of await readdir(join(dir, "blocks"))) {
      const st = await stat(join(dir, "blocks", f));
      bytes += st.size;
      blockFiles++;
    }
  } catch {
    // 无 blocks 目录
  }
  return { dir, bytes, blockFiles };
}

/** 最近点查询：按 ECEF 球半径过滤 + 取最近 K 个 */
export async function queryNearest(
  storeDir: string,
  meta: DatasetMeta,
  lon: number,
  lat: number,
  radiusMeters: number,
  limit: number,
): Promise<Array<{ lon: number; lat: number; height: number; distance: number; intensity: number; classification: number; r: number; g: number; b: number }>> {
  const q = lonLatToEcef(lon, lat, 0);
  // 粗筛：查询点与节点包围球相交才读块
  const out: Array<{ lon: number; lat: number; height: number; distance: number; intensity: number; classification: number; r: number; g: number; b: number }> = [];
  for (const blk of meta.blocks) {
    const dx = Math.max(blk.center[0] - blk.half[0] - q[0], 0, q[0] - (blk.center[0] + blk.half[0]));
    const dy = Math.max(blk.center[1] - blk.half[1] - q[1], 0, q[1] - (blk.center[1] + blk.half[1]));
    const dz = Math.max(blk.center[2] - blk.half[2] - q[2], 0, q[2] - (blk.center[2] + blk.half[2]));
    if (Math.hypot(dx, dy, dz) > radiusMeters) continue;
    const data = await readBlock(storeDir, meta.id, blk.nodeId);
    if (!data) continue;
    for (let i = 0; i < data.meta.count; i++) {
      const o = i * RECORD_BYTES;
      const x = data.meta.center[0] + data.fine.readFloatLE(o);
      const y = data.meta.center[1] + data.fine.readFloatLE(o + 4);
      const z = data.meta.center[2] + data.fine.readFloatLE(o + 8);
      const d = Math.hypot(x - q[0], y - q[1], z - q[2]);
      if (d > radiusMeters) continue;
      const [plon, plat, ph] = ecefToLonLat(x, y, z);
      out.push({
        lon: plon,
        lat: plat,
        height: data.fine.readFloatLE(o + 12),
        distance: d,
        intensity: data.fine.readUInt16LE(o + 20),
        classification: data.fine.readUInt8(o + 19),
        r: data.fine.readUInt8(o + 16),
        g: data.fine.readUInt8(o + 17),
        b: data.fine.readUInt8(o + 18),
      });
      void ph;
    }
  }
  out.sort((a, b) => a.distance - b.distance);
  return out.slice(0, limit);
}

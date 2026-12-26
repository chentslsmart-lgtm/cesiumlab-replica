// TerrainRTS 核心服务：数据集注册、按需 quantized-mesh 生成、LRU 缓存、多数据集融合、动态编辑
import { gzipSync } from "node:zlib";
import { geoTileBounds, geoTileRange, clamp, type BBox } from "./core/geo.js";
import { RasterSampler, readRaster } from "./core/raster.js";
import { encodeQuantizedMesh, type AvailableRange, type LayerJson } from "./core/terrain.js";
import { computeOctNormals, cutHole, fillHoles, flattenHeights, holeMask, type TerrainEditOptions } from "./core/terrainEdit.js";

export interface EditSpec {
  flatten: Array<{ bbox: BBox; height: number }>;
  holes: Array<{ bbox: BBox }>;
  fillHoles: boolean;
  normals: boolean;
}

export interface DatasetInfo {
  id: string;
  name: string;
  kind: "dem" | "fused";
  bounds: BBox;
  minzoom: number;
  maxzoom: number;
  gridSize: number;
  members?: string[];
  edits: EditSpec;
}

interface DatasetEntry {
  info: DatasetInfo;
  sampler?: RasterSampler;
  members?: DatasetEntry[];
  /** 编辑变更计数（用于缓存失效） */
  version: number;
}

export interface CacheStats {
  size: number;
  maxSize: number;
  hits: number;
  misses: number;
  evictions: number;
  hitRate: number;
}

export interface TileResult {
  buffer: Buffer;
  cached: boolean;
  bytes: number;
  encodeMs: number;
}

export interface TerrainServiceOptions {
  gridSize?: number;
  cacheSize?: number;
}

function emptyEdits(): EditSpec {
  return { flatten: [], holes: [], fillHoles: false, normals: false };
}

export class TerrainService {
  readonly gridSize: number;
  private readonly maxCache: number;
  private readonly datasets = new Map<string, DatasetEntry>();
  private readonly cache = new Map<string, Buffer>();
  private hits = 0;
  private misses = 0;
  private evictions = 0;

  constructor(opts: TerrainServiceOptions = {}) {
    this.gridSize = opts.gridSize ?? 33;
    if (this.gridSize < 3 || this.gridSize > 257 || (this.gridSize - 1) % 2 !== 0) {
      throw new Error("gridSize 必须是 2^k+1 且位于 [3, 257]");
    }
    this.maxCache = opts.cacheSize ?? 256;
  }

  /** 注册 DEM 数据集（EPSG:4326 GeoTIFF） */
  async addDataset(input: { id?: string; name?: string; demPath: string }): Promise<DatasetInfo> {
    if (!input.demPath) throw new Error("缺少 demPath");
    const raster = await readRaster(input.demPath);
    if (raster.epsg !== 4326) throw new Error(`仅支持 EPSG:4326 的 DEM GeoTIFF（输入为 EPSG:${raster.epsg}）`);
    const [w, s, e, n] = raster.bbox;
    const bounds: BBox = [clamp(w, -180, 180), clamp(s, -90, 90), clamp(e, -180, 180), clamp(n, -90, 90)];
    const pixelDeg = (e - w) / raster.width;
    const autoZoom = clamp(Math.floor(Math.log2(180 / (pixelDeg * (this.gridSize - 1)))), 0, 16);
    const id = input.id ?? `ds${this.datasets.size + 1}`;
    if (this.datasets.has(id)) throw new Error(`数据集 ${id} 已存在`);
    const entry: DatasetEntry = {
      info: {
        id,
        name: input.name ?? id,
        kind: "dem",
        bounds,
        minzoom: 0,
        maxzoom: autoZoom,
        gridSize: this.gridSize,
        edits: emptyEdits(),
      },
      sampler: new RasterSampler(raster),
      version: 0,
    };
    this.datasets.set(id, entry);
    return { ...entry.info, edits: structuredClone(entry.info.edits) };
  }

  /** 创建融合数据集：members 按优先级从高到低排列（高精度在前），逐顶点取首个覆盖该点的成员 */
  createFused(input: { id: string; name?: string; members: string[] }): DatasetInfo {
    if (this.datasets.has(input.id)) throw new Error(`数据集 ${input.id} 已存在`);
    if (!input.members || input.members.length < 2) throw new Error("融合至少需要 2 个成员数据集");
    const members: DatasetEntry[] = [];
    for (const mid of input.members) {
      const m = this.datasets.get(mid);
      if (!m) throw new Error(`成员数据集不存在: ${mid}`);
      if (m.info.kind !== "dem") throw new Error(`融合成员必须是 DEM 数据集: ${mid}`);
      members.push(m);
    }
    const west = Math.min(...members.map((m) => m.info.bounds[0]));
    const south = Math.min(...members.map((m) => m.info.bounds[1]));
    const east = Math.max(...members.map((m) => m.info.bounds[2]));
    const north = Math.max(...members.map((m) => m.info.bounds[3]));
    const entry: DatasetEntry = {
      info: {
        id: input.id,
        name: input.name ?? input.id,
        kind: "fused",
        bounds: [west, south, east, north],
        minzoom: 0,
        maxzoom: Math.max(...members.map((m) => m.info.maxzoom)),
        gridSize: this.gridSize,
        members: [...input.members],
        edits: emptyEdits(),
      },
      members,
      version: 0,
    };
    this.datasets.set(input.id, entry);
    return { ...entry.info, edits: structuredClone(entry.info.edits) };
  }

  listDatasets(): DatasetInfo[] {
    return [...this.datasets.values()].map((e) => ({ ...e.info, edits: structuredClone(e.info.edits) }));
  }

  getDataset(id: string): DatasetInfo | null {
    const e = this.datasets.get(id);
    return e ? { ...e.info, edits: structuredClone(e.info.edits) } : null;
  }

  removeDataset(id: string): boolean {
    const e = this.datasets.get(id);
    if (!e) return false;
    this.datasets.delete(id);
    this.invalidate(id);
    return true;
  }

  /** 设置编辑算子并清空该数据集缓存 */
  setEdits(id: string, edits: Partial<TerrainEditOptions> & { flattenList?: Array<{ bbox: BBox; height: number }>; holeList?: Array<{ bbox: BBox }> }): DatasetInfo {
    const e = this.datasets.get(id);
    if (!e) throw new Error(`数据集不存在: ${id}`);
    const spec = e.info.edits;
    if (edits.flattenList) spec.flatten = edits.flattenList.map((f) => ({ bbox: [...f.bbox] as BBox, height: f.height }));
    else if (edits.flatten) spec.flatten = [{ bbox: [...edits.flatten.bbox] as BBox, height: edits.flatten.height }];
    if (edits.holeList) spec.holes = edits.holeList.map((h) => ({ bbox: [...h.bbox] as BBox }));
    else if (edits.hole) spec.holes = [{ bbox: [...edits.hole.bbox] as BBox }];
    if (edits.fillHoles !== undefined) spec.fillHoles = edits.fillHoles;
    if (edits.normals !== undefined) spec.normals = edits.normals;
    e.version++;
    this.invalidate(id);
    return { ...e.info, edits: structuredClone(spec) };
  }

  clearEdits(id: string): DatasetInfo {
    const e = this.datasets.get(id);
    if (!e) throw new Error(`数据集不存在: ${id}`);
    e.info.edits = emptyEdits();
    e.version++;
    this.invalidate(id);
    return { ...e.info, edits: structuredClone(e.info.edits) };
  }

  /** 生成 layer.json（供 CesiumTerrainProvider 使用） */
  getLayerJson(id: string): LayerJson {
    const e = this.datasets.get(id);
    if (!e) throw new Error(`数据集不存在: ${id}`);
    const available: AvailableRange[][] = [];
    for (let z = 0; z <= e.info.maxzoom; z++) {
      const range = geoTileRange(z, e.info.bounds);
      const ranges: AvailableRange[] = [];
      for (let y = range.minY; y <= range.maxY; y++) {
        ranges.push({ startX: range.minX, startY: y, endX: range.maxX, endY: y });
      }
      available.push(ranges);
    }
    return {
      tilejson: "2.1.0",
      name: e.info.name,
      description: `${e.info.name} realtime quantized-mesh terrain`,
      version: "1.0.0",
      format: "quantized-mesh-1.0",
      attribution: "",
      scheme: "tms",
      tiles: [`/terrain/${id}/{z}/{x}/{y}.terrain?v={version}`],
      extensions: e.info.edits.normals ? ["octvertexnormals"] : [],
      projection: "EPSG:4326",
      bounds: e.info.bounds,
      minzoom: e.info.minzoom,
      maxzoom: e.info.maxzoom,
      available,
    };
  }

  /** 采样单个顶点高度：融合数据集按成员优先级取首个覆盖该点的采样 */
  private sampleEntry(entry: DatasetEntry, lon: number, lat: number): number {
    if (entry.members) {
      for (const m of entry.members) {
        if (m.sampler && m.sampler.contains(lon, lat)) return m.sampler.sample(lon, lat, 0, true);
      }
      const last = entry.members[entry.members.length - 1]!;
      return last.sampler!.sample(lon, lat, 0, true);
    }
    return entry.sampler!.sample(lon, lat, 0, true);
  }

  /** 生成（或命中缓存）单块 quantized-mesh 瓦片（gzip） */
  getTile(id: string, z: number, x: number, y: number): TileResult | null {
    const entry = this.datasets.get(id);
    if (!entry) return null;
    if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y) || z < 0 || z > 20) return null;
    const nx = 2 ** (z + 1);
    const ny = 2 ** z;
    if (x < 0 || x >= nx || y < 0 || y >= ny) return null;
    if (z > entry.info.maxzoom) return null;
    const tb = geoTileBounds(z, x, y);
    const [w, s, e, n] = entry.info.bounds;
    if (tb[2] < w || tb[0] > e || tb[3] < s || tb[1] > n) return null;

    const key = `${id}/${z}/${x}/${y}@${entry.version}`;
    const cachedBuf = this.cache.get(key);
    if (cachedBuf) {
      this.hits++;
      // LRU：移到末尾
      this.cache.delete(key);
      this.cache.set(key, cachedBuf);
      return { buffer: cachedBuf, cached: true, bytes: cachedBuf.length, encodeMs: 0 };
    }
    this.misses++;
    const t0 = performance.now();
    const gs = this.gridSize;
    let heights: Float32Array = new Float32Array(gs * gs);
    for (let j = 0; j < gs; j++) {
      const lat = tb[1] + (j / (gs - 1)) * (tb[3] - tb[1]);
      for (let i = 0; i < gs; i++) {
        const lon = tb[0] + (i / (gs - 1)) * (tb[2] - tb[0]);
        heights[j * gs + i] = this.sampleEntry(entry, lon, lat);
      }
    }
    const edits = entry.info.edits;
    let mask: Uint8Array | undefined;
    let normals: Uint8Array | undefined;
    for (const f of edits.flatten) heights = flattenHeights(heights, gs, tb, f.bbox, f.height);
    if (edits.holes.length > 0) {
      if (edits.fillHoles) {
        for (const h of edits.holes) heights = fillHoles(cutHole(heights, gs, tb, h.bbox), gs);
      } else {
        mask = new Uint8Array(gs * gs);
        for (const h of edits.holes) {
          const m = holeMask(gs, tb, h.bbox);
          for (let k = 0; k < mask.length; k++) if (m[k]) mask[k] = 1;
        }
      }
    } else if (edits.fillHoles) {
      heights = fillHoles(heights, gs);
    }
    if (edits.normals) normals = computeOctNormals(heights, gs, tb);
    const { buffer } = encodeQuantizedMesh(heights, gs, tb, { mask, normals });
    const gz = gzipSync(buffer, { level: 6 });
    this.cache.set(key, gz);
    while (this.cache.size > this.maxCache) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
      this.evictions++;
    }
    return { buffer: gz, cached: false, bytes: gz.length, encodeMs: performance.now() - t0 };
  }

  /** 清空全部缓存 */
  clearCache(): void {
    this.cache.clear();
  }

  /** 清除某数据集的全部缓存条目 */
  invalidate(id: string): void {
    for (const k of [...this.cache.keys()]) if (k.startsWith(`${id}/`)) this.cache.delete(k);
  }

  cacheStats(): CacheStats {
    const total = this.hits + this.misses;
    return {
      size: this.cache.size,
      maxSize: this.maxCache,
      hits: this.hits,
      misses: this.misses,
      evictions: this.evictions,
      hitRate: total > 0 ? this.hits / total : 0,
    };
  }

  resetStats(): void {
    this.hits = 0;
    this.misses = 0;
    this.evictions = 0;
  }
}

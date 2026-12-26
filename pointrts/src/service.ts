// PointRTS 服务层：任务队列、数据集管理、3D Tiles 1.1 装配、标量着色、融合、静态导出、Token 鉴权
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { collectCoarse, datasetDir, ingestLas, nodeBounds, queryNearest, readBlock, RECORD_BYTES } from "./store.js";
import { buildPointsGlb } from "./glb.js";
import { levelOf } from "./store.js";
import type { DatasetMeta, PointStyle } from "./types.js";

export interface Task {
  id: string;
  type: "ingest";
  datasetId: string;
  status: "queued" | "running" | "done" | "error";
  progress: { phase: string; processed: number; total: number };
  error?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface PointServiceOptions {
  storeDir: string;
  tileCacheSize?: number;
}

interface FusedInfo {
  id: string;
  name: string;
  members: string[];
}

const PALETTES: Record<string, Array<[number, number, number]>> = {
  terrain: [[40, 70, 200], [0, 180, 220], [40, 190, 80], [240, 220, 40], [230, 60, 30]],
  viridis: [[68, 1, 84], [59, 82, 139], [33, 145, 140], [94, 201, 98], [253, 231, 37]],
  gray: [[40, 40, 40], [120, 120, 120], [220, 220, 220]],
};

function paletteColor(palette: string, t: number): [number, number, number] {
  const stops = PALETTES[palette] ?? PALETTES.terrain!;
  const x = Math.max(0, Math.min(1, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  const a = stops[i]!;
  const b = stops[i + 1]!;
  return [Math.round(a[0] + (b[0] - a[0]) * f), Math.round(a[1] + (b[1] - a[1]) * f), Math.round(a[2] + (b[2] - a[2]) * f)];
}

export class PointService {
  readonly storeDir: string;
  private readonly metas = new Map<string, DatasetMeta>();
  private readonly styles = new Map<string, PointStyle>();
  private readonly fused = new Map<string, FusedInfo>();
  private readonly tasks = new Map<string, Task>();
  private readonly taskPromises = new Map<string, Promise<void>>();
  private readonly tileCache = new Map<string, Buffer>();
  private readonly maxTileCache: number;
  private seq = 0;

  constructor(opts: PointServiceOptions) {
    this.storeDir = opts.storeDir;
    this.maxTileCache = opts.tileCacheSize ?? 64;
  }

  /** 从存储目录加载已完成数据集（服务重启恢复） */
  async init(): Promise<void> {
    const base = join(this.storeDir, "datasets");
    let names: string[] = [];
    try {
      names = await readdir(base);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      try {
        const meta = JSON.parse(await readFile(join(base, name, "dataset.json"), "utf8")) as DatasetMeta;
        if (meta && meta.completed && meta.id) this.metas.set(meta.id, meta);
      } catch {
        // 忽略未完成/非法目录
      }
    }
  }

  listDatasets(): Array<DatasetMeta & { style: PointStyle; fused?: boolean }> {
    const out: Array<DatasetMeta & { style: PointStyle; fused?: boolean }> = [];
    for (const m of this.metas.values()) out.push({ ...m, style: this.styles.get(m.id) ?? { mode: "rgb" } });
    for (const f of this.fused.values()) {
      out.push({
        id: f.id,
        name: f.name,
        points: f.members.reduce((s, id) => s + (this.metas.get(id)?.points ?? 0), 0),
        bounds: this.fusedBounds(f.members),
        ecefMin: [0, 0, 0],
        ecefMax: [0, 0, 0],
        depth: 0,
        leafCount: 0,
        blockCount: 0,
        blocks: [],
        fields: ["lon", "lat", "height", "intensity", "classification"],
        ranges: { height: [0, 0], intensity: [0, 65535], classification: [0, 31] },
        srs: "epsg:4326",
        createdAt: new Date().toISOString(),
        completed: true,
        style: this.styles.get(f.id) ?? { mode: "rgb" },
        fused: true,
      });
    }
    return out;
  }

  private fusedBounds(members: string[]): [number, number, number, number] {
    let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
    for (const id of members) {
      const m = this.metas.get(id);
      if (!m) continue;
      w = Math.min(w, m.bounds[0]);
      s = Math.min(s, m.bounds[1]);
      e = Math.max(e, m.bounds[2]);
      n = Math.max(n, m.bounds[3]);
    }
    return [w, s, e, n];
  }

  getDataset(id: string): DatasetMeta | null {
    return this.metas.get(id) ?? null;
  }

  isFused(id: string): boolean {
    return this.fused.has(id);
  }

  getFused(id: string): FusedInfo | null {
    return this.fused.get(id) ?? null;
  }

  createFused(input: { id: string; name?: string; members: string[] }): FusedInfo {
    if (!input.id) throw new Error("缺少融合数据集 id");
    if (this.metas.has(input.id) || this.fused.has(input.id)) throw new Error(`数据集 ${input.id} 已存在`);
    if (!input.members || input.members.length < 1) throw new Error("融合至少需要 1 个成员数据集");
    for (const m of input.members) if (!this.metas.has(m)) throw new Error(`成员数据集不存在: ${m}`);
    const info: FusedInfo = { id: input.id, name: input.name ?? input.id, members: [...input.members] };
    this.fused.set(input.id, info);
    return info;
  }

  removeDataset(id: string): boolean {
    if (this.fused.delete(id)) return true;
    if (!this.metas.delete(id)) return false;
    this.styles.delete(id);
    for (const k of [...this.tileCache.keys()]) if (k.startsWith(`${id}/`)) this.tileCache.delete(k);
    return true;
  }

  setStyle(id: string, style: PointStyle): PointStyle {
    if (!this.metas.has(id) && !this.fused.has(id)) throw new Error(`数据集不存在: ${id}`);
    if (style.mode !== "rgb" && style.mode !== "scalar") throw new Error("style.mode 仅支持 rgb 或 scalar");
    if (style.mode === "scalar") {
      const field = style.field ?? "height";
      if (!["height", "intensity", "classification"].includes(field)) throw new Error(`不支持的标量字段: ${field}`);
      const normalized: PointStyle = { mode: "scalar", field, palette: style.palette ?? "terrain" };
      if (!PALETTES[normalized.palette!]) throw new Error(`不支持的调色板: ${normalized.palette}`);
      this.styles.set(id, normalized);
    } else {
      this.styles.set(id, { mode: "rgb" });
    }
    for (const k of [...this.tileCache.keys()]) if (k.startsWith(`${id}/`)) this.tileCache.delete(k);
    return this.styles.get(id)!;
  }

  getStyle(id: string): PointStyle {
    return this.styles.get(id) ?? { mode: "rgb" };
  }

  /** 入队 LAS 入库任务（串行执行），立即返回任务信息 */
  enqueueIngest(input: { id?: string; name?: string; lasPath: string; maxPointsPerBlock?: number; srs?: "epsg:4326" | "epsg:3857"; token?: string }): Task {
    if (!input.lasPath) throw new Error("缺少 lasPath");
    const id = input.id ?? `ds${++this.seq}`;
    if (this.metas.has(id) || this.fused.has(id)) throw new Error(`数据集 ${id} 已存在`);
    const taskId = `task-${++this.seq}-${Date.now()}`;
    const task: Task = { id: taskId, type: "ingest", datasetId: id, status: "queued", progress: { phase: "queued", processed: 0, total: 0 } };
    this.tasks.set(taskId, task);
    const prev = this.lastTask ?? Promise.resolve();
    const p = prev.then(async () => {
      task.status = "running";
      task.startedAt = new Date().toISOString();
      try {
        const meta = await ingestLas({
          id,
          name: input.name ?? id,
          lasPath: input.lasPath,
          storeDir: this.storeDir,
          maxPointsPerBlock: input.maxPointsPerBlock,
          srs: input.srs,
          token: input.token,
          onProgress: (pr) => {
            task.progress = pr;
          },
        });
        this.metas.set(id, meta);
        this.styles.set(id, { mode: "rgb" });
        task.status = "done";
      } catch (e) {
        task.status = "error";
        task.error = e instanceof Error ? e.message : String(e);
      }
      task.finishedAt = new Date().toISOString();
    });
    this.lastTask = p;
    this.taskPromises.set(taskId, p);
    return task;
  }
  private lastTask: Promise<void> | null = null;

  getTask(taskId: string): Task | null {
    return this.tasks.get(taskId) ?? null;
  }

  listTasks(): Task[] {
    return [...this.tasks.values()];
  }

  /** 等待任务完成（测试/脚本用） */
  async waitForTask(taskId: string): Promise<Task> {
    const p = this.taskPromises.get(taskId);
    if (p) await p;
    const t = this.tasks.get(taskId);
    if (!t) throw new Error(`任务不存在: ${taskId}`);
    return t;
  }

  /** 3D Tiles 1.1 tileset.json：八叉树节点 + glb 内容（内部节点为粗采样 LOD，叶子为完整点集） */
  getTileset(id: string): Record<string, unknown> {
    const f = this.fused.get(id);
    if (f) {
      return {
        asset: { version: "1.1", generator: "pointrts-replica" },
        geometricError: 0,
        root: {
          boundingVolume: { box: this.fusedBox(f.members) },
          geometricError: 0,
          refine: "ADD",
          children: f.members.map((m) => ({
            boundingVolume: { box: this.datasetBox(m) },
            geometricError: 0,
            refine: "ADD",
            content: { uri: `/tiles/${m}/tileset.json` },
          })),
        },
      };
    }
    const meta = this.metas.get(id);
    if (!meta) throw new Error(`数据集不存在: ${id}`);
    const diag = Math.hypot(meta.ecefMax[0] - meta.ecefMin[0], meta.ecefMax[1] - meta.ecefMin[1], meta.ecefMax[2] - meta.ecefMin[2]);
    const build = (nodeId: number, level: number): Record<string, unknown> | null => {
      const b = nodeBounds(meta, nodeId);
      const center: [number, number, number] = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
      const half: [number, number, number] = [(b.max[0] - b.min[0]) / 2, (b.max[1] - b.min[1]) / 2, (b.max[2] - b.min[2]) / 2];
      const box = [center[0], center[1], center[2], half[0], 0, 0, 0, half[1], 0, 0, 0, half[2]];
      const tileDiag = Math.hypot(half[0] * 2, half[1] * 2, half[2] * 2);
      const node: Record<string, unknown> = {
        boundingVolume: { box },
        geometricError: level === meta.depth ? 0 : Math.min(diag, tileDiag * 0.5),
        refine: "REPLACE",
      };
      const children: Array<Record<string, unknown>> = [];
      if (level === meta.depth && !meta.blocks.some((b) => b.nodeId === nodeId)) return null;
      if (level < meta.depth) {
        for (let i = 0; i < 8; i++) {
          const childId = nodeId * 8 + 1 + i;
          const child = build(childId, level + 1);
          if (child) children.push(child);
        }
      }
      if (children.length === 0 && level < meta.depth) return null;
      // 内容：叶子为完整点集；内部节点为后代叶子粗采样合并（LOD）
      node.content = { uri: `${nodeId}.glb` };
      if (children.length > 0) node.children = children;
      return node;
    };
    const root = build(0, 0)!;
    root.geometricError = diag;
    return { asset: { version: "1.1", generator: "pointrts-replica" }, geometricError: diag, root };
  }

  private datasetBox(id: string): number[] {
    const m = this.metas.get(id);
    if (!m) return [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];
    const c: [number, number, number] = [(m.ecefMin[0] + m.ecefMax[0]) / 2, (m.ecefMin[1] + m.ecefMax[1]) / 2, (m.ecefMin[2] + m.ecefMax[2]) / 2];
    return [c[0], c[1], c[2], (m.ecefMax[0] - m.ecefMin[0]) / 2, 0, 0, 0, (m.ecefMax[1] - m.ecefMin[1]) / 2, 0, 0, 0, (m.ecefMax[2] - m.ecefMin[2]) / 2];
  }

  private fusedBox(members: string[]): number[] {
    const boxes = members.map((m) => this.datasetBox(m));
    let min = [Infinity, Infinity, Infinity];
    let max = [-Infinity, -Infinity, -Infinity];
    for (const b of boxes) {
      for (let k = 0; k < 3; k++) {
        min[k] = Math.min(min[k]!, b[k]! - b[3 + k * 4]!);
        max[k] = Math.max(max[k]!, b[k]! + b[3 + k * 4]!);
      }
    }
    return [(min[0]! + max[0]!) / 2, (min[1]! + max[1]!) / 2, (min[2]! + max[2]!) / 2, (max[0]! - min[0]!) / 2, 0, 0, 0, (max[1]! - min[1]!) / 2, 0, 0, 0, (max[2]! - min[2]!) / 2];
  }

  private colorize(style: PointStyle, meta: DatasetMeta, r: number, g: number, b: number, h: number, cls: number, intensity: number): [number, number, number] {
    if (style.mode === "rgb") return [r, g, b];
    const field = style.field ?? "height";
    const range = meta.ranges[field] ?? [0, 1];
    const v = field === "height" ? h : field === "intensity" ? intensity : cls;
    const t = range[1] > range[0] ? (v - range[0]) / (range[1] - range[0]) : 0.5;
    return paletteColor(style.palette ?? "terrain", t);
  }

  /** 生成（或命中缓存）单块瓦片 GLB */
  async getTile(id: string, nodeId: number): Promise<{ glb: Buffer; points: number; cached: boolean; center: [number, number, number] } | null> {
    const meta = this.metas.get(id);
    if (!meta) return null;
    if (!Number.isInteger(nodeId) || nodeId < 0) return null;
    const level = levelOf(nodeId, meta.depth);
    const style = this.getStyle(id);
    const key = `${id}/${nodeId}/${style.mode}/${style.field ?? ""}/${style.palette ?? ""}`;
    const hit = this.tileCache.get(key);
    if (hit) {
      const headerLen = hit.readUInt32LE(0);
      const info = JSON.parse(hit.toString("utf8", 4, 4 + headerLen)) as { points: number; center: [number, number, number] };
      this.tileCache.delete(key);
      this.tileCache.set(key, hit);
      return { glb: hit.subarray(4 + headerLen), points: info.points, cached: true, center: info.center };
    }
    const positions: number[] = [];
    const colors: number[] = [];
    let center: [number, number, number];
    if (level === meta.depth) {
      const blk = meta.blocks.find((b) => b.nodeId === nodeId);
      if (!blk) return null;
      const data = await readBlock(this.storeDir, id, nodeId);
      if (!data) return null;
      center = data.meta.center;
      for (let i = 0; i < data.meta.count; i++) {
        const o = i * RECORD_BYTES;
        positions.push(data.fine.readFloatLE(o), data.fine.readFloatLE(o + 4), data.fine.readFloatLE(o + 8));
        const c = this.colorize(style, meta, data.fine.readUInt8(o + 16), data.fine.readUInt8(o + 17), data.fine.readUInt8(o + 18), data.fine.readFloatLE(o + 12), data.fine.readUInt8(o + 19), data.fine.readUInt16LE(o + 20));
        colors.push(c[0], c[1], c[2], 255);
      }
    } else {
      const collected = await collectCoarse(this.storeDir, meta, nodeId);
      if (collected.points.length === 0) return null;
      center = collected.center;
      const stride = Math.max(1, Math.ceil(collected.points.length / 20000));
      for (let i = 0; i < collected.points.length; i += stride) {
        const p = collected.points[i]!;
        positions.push(p.x, p.y, p.z);
        const c = this.colorize(style, meta, p.r, p.g, p.b, p.h, p.cls, p.intensity);
        colors.push(c[0], c[1], c[2], 255);
      }
    }
    const glb = buildPointsGlb({ positions: new Float32Array(positions), colors: new Uint8Array(colors), center });
    const infoBuf = Buffer.from(JSON.stringify({ points: positions.length / 3, center }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(infoBuf.length, 0);
    const packed = Buffer.concat([header, infoBuf, glb]);
    this.tileCache.set(key, packed);
    while (this.tileCache.size > this.maxTileCache) {
      const oldest = this.tileCache.keys().next().value;
      if (oldest === undefined) break;
      this.tileCache.delete(oldest);
    }
    return { glb, points: positions.length / 3, cached: false, center };
  }

  async pick(id: string, lon: number, lat: number, radiusMeters: number, limit: number): Promise<Array<{ lon: number; lat: number; height: number; distance: number; intensity: number; classification: number; r: number; g: number; b: number }>> {
    const meta = this.metas.get(id);
    if (!meta) throw new Error(`数据集不存在: ${id}`);
    return queryNearest(this.storeDir, meta, lon, lat, radiusMeters, limit);
  }

  /** 静态导出：写出 tileset.json 与全部瓦片 GLB */
  async exportStatic(id: string, outDir: string): Promise<{ outDir: string; tileset: number; files: number }> {
    const tileset = this.getTileset(id);
    await mkdir(outDir, { recursive: true });
    await writeFile(join(outDir, "tileset.json"), JSON.stringify(tileset, null, 2));
    let files = 0;
    const walk = async (tile: Record<string, unknown>): Promise<void> => {
      const content = tile.content as { uri?: string } | undefined;
      if (content?.uri && /^\d+\.glb$/.test(content.uri)) {
        const nodeId = Number(content.uri.replace(/\.glb$/, ""));
        const t = await this.getTile(id, nodeId);
        if (t) {
          await writeFile(join(outDir, content.uri), t.glb);
          files++;
        }
      }
      for (const c of (tile.children as Array<Record<string, unknown>> | undefined) ?? []) await walk(c);
    };
    await walk(tileset.root as Record<string, unknown>);
    return { outDir, tileset: 1, files };
  }

  /** Token 校验：返回 ok / missing / wrong */
  checkToken(id: string, token: string | null | undefined): "ok" | "missing" | "wrong" {
    const meta = this.metas.get(id);
    if (!meta) return "ok";
    if (!meta.token) return "ok";
    if (!token) return "missing";
    return token === meta.token ? "ok" : "wrong";
  }

  stats(): { datasets: number; tasks: number; tileCache: number } {
    return { datasets: this.metas.size + this.fused.size, tasks: this.tasks.size, tileCache: this.tileCache.size };
  }

  getDatasetDir(id: string): string {
    return datasetDir(this.storeDir, id);
  }
}

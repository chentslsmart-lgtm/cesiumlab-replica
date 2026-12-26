// 整编 / 顶层重建：把目录下多个 tileset 合并为一个顶层 tileset（外部 tileset 引用 + 合并包围盒）
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import type { Tileset, Tile } from "./tileset.js";
import { countTiles } from "./tileset.js";

export interface MergeOptions {
  /** 是否把每个子 tileset 作为外部 tileset 引用（默认 true）；false 则把子根节点直接挂到顶层 */
  external?: boolean;
  name?: string;
}

export interface MergeResult {
  name: string;
  sources: number;
  tiles: number;
  geometricError: number;
  output: string;
}

interface FoundTileset {
  /** 相对 rootDir 的 posix 路径 */
  rel: string;
  tileset: Tileset;
}

async function findTilesets(dir: string, root: string, out: FoundTileset[], skip: string): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    if (full === skip) continue;
    if (ent.isDirectory()) {
      await findTilesets(full, root, out, skip);
    } else if (ent.name === "tileset.json") {
      try {
        const ts = JSON.parse(await readFile(full, "utf8")) as Tileset;
        if (ts && ts.root && ts.asset) out.push({ rel: relative(root, full).split(sep).join("/"), tileset: ts });
      } catch {
        // 跳过非法 tileset
      }
    }
  }
}

/** 从包围盒取 AABB（中心 ± 半轴长度和；对旋转盒保守） */
function boxToAabb(box: number[]): { min: [number, number, number]; max: [number, number, number]; center: [number, number, number]; half: [number, number, number] } {
  const cx = box[0]!, cy = box[1]!, cz = box[2]!;
  const hx = Math.hypot(box[3]!, box[4]!, box[5]!);
  const hy = Math.hypot(box[6]!, box[7]!, box[8]!);
  const hz = Math.hypot(box[9]!, box[10]!, box[11]!);
  return { min: [cx - hx, cy - hy, cz - hz], max: [cx + hx, cy + hy, cz + hz], center: [cx, cy, cz], half: [hx, hy, hz] };
}

function unionBoxes(boxes: number[][]): number[] | null {
  if (boxes.length === 0) return null;
  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (const b of boxes) {
    const a = boxToAabb(b);
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k]!, a.min[k]!);
      max[k] = Math.max(max[k]!, a.max[k]!);
    }
  }
  const c: [number, number, number] = [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2];
  const h: [number, number, number] = [(max[0] - min[0]) / 2, (max[1] - min[1]) / 2, (max[2] - min[2]) / 2];
  return [c[0], c[1], c[2], h[0], 0, 0, 0, h[1], 0, 0, 0, h[2]];
}

/** 合并目录下所有 tileset.json 为顶层 tileset（跳过 outDir 自身） */
export async function mergeTilesets(rootDir: string, outDir: string, opts: MergeOptions = {}): Promise<MergeResult> {
  const found: FoundTileset[] = [];
  await findTilesets(rootDir, rootDir, found, outDir);
  // 过滤嵌套：若某 tileset 位于另一个 tileset 目录内部，只保留外层（避免重复）
  found.sort((a, b) => a.rel.length - b.rel.length);
  const kept: FoundTileset[] = [];
  for (const f of found) {
    const dir = f.rel.replace(/tileset\.json$/, "");
    if (kept.some((k) => k.rel !== f.rel && f.rel.startsWith(k.rel.replace(/tileset\.json$/, "")))) continue;
    kept.push(f);
  }
  if (kept.length === 0) throw new Error(`目录下没有找到 tileset.json: ${rootDir}`);

  const name = opts.name ?? "merged";
  const external = opts.external ?? true;
  const relFromOut = (p: string): string => relative(outDir, join(rootDir, p)).split(sep).join("/");
  const children: Tile[] = [];
  const boxes: number[][] = [];
  let tiles = 0;
  let geoError = 0;
  for (const k of kept) {
    const root = k.tileset.root;
    const box = root.boundingVolume?.box;
    if (box && box.length === 12) boxes.push(box);
    tiles += countTiles(k.tileset);
    geoError = Math.max(geoError, k.tileset.geometricError ?? root.geometricError ?? 0);
    const relUri = relFromOut(k.rel);
    if (external) {
      children.push({
        boundingVolume: { box: box && box.length === 12 ? box : boxes[0]! },
        geometricError: k.tileset.geometricError ?? root.geometricError ?? 0,
        refine: "ADD",
        content: { uri: relUri },
      });
    } else {
      children.push({ ...root, content: root.content ? { uri: relFromOut(join(k.rel.replace(/tileset\.json$/, ""), root.content.uri)) } : undefined });
    }
  }
  const rootBox = unionBoxes(boxes);
  if (!rootBox) throw new Error("子 tileset 均缺少 boundingVolume.box，无法合并");
  const merged: Tileset = {
    asset: { version: "1.0", generator: "cesiumlab-replica-merge" },
    geometricError: geoError,
    root: {
      boundingVolume: { box: rootBox },
      geometricError: geoError,
      refine: "ADD",
      children,
    },
  };
  await mkdir(outDir, { recursive: true });
  const outFile = join(outDir, "tileset.json");
  await writeFile(outFile, JSON.stringify(merged, null, 2));
  return { name, sources: kept.length, tiles, geometricError: geoError, output: outFile };
}

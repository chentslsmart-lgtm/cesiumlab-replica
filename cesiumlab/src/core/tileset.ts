// 3D Tiles tileset.json 类型与工具
export interface Tile {
  boundingVolume: { box?: number[]; region?: number[]; sphere?: number[] };
  geometricError: number;
  refine?: "ADD" | "REPLACE";
  content?: { uri: string };
  children?: Tile[];
}

export interface Tileset {
  asset: { version: string; generator?: string };
  geometricError: number;
  root: Tile;
}

/** 由轴对齐包围盒构造 3D Tiles boundingVolume.box */
export function boxFromMinMax(min: [number, number, number], max: [number, number, number]): number[] {
  const cx = (min[0] + max[0]) / 2;
  const cy = (min[1] + max[1]) / 2;
  const cz = (min[2] + max[2]) / 2;
  const hx = (max[0] - min[0]) / 2;
  const hy = (max[1] - min[1]) / 2;
  const hz = (max[2] - min[2]) / 2;
  return [cx, cy, cz, hx, 0, 0, 0, hy, 0, 0, 0, hz];
}

/** 收集 tileset 中所有 content.uri（用于校验 / 冒烟） */
export function collectContentUris(tileset: Tileset): string[] {
  const out: string[] = [];
  const walk = (t: Tile): void => {
    if (t.content?.uri) out.push(t.content.uri);
    for (const c of t.children ?? []) walk(c);
  };
  walk(tileset.root);
  return out;
}

/** 统计 tileset 节点数 */
export function countTiles(tileset: Tileset): number {
  let n = 0;
  const walk = (t: Tile): void => {
    n++;
    for (const c of t.children ?? []) walk(c);
  };
  walk(tileset.root);
  return n;
}

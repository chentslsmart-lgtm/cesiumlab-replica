// PointRTS 数据类型
import type { BBox } from "./core/geo.js";

export interface BlockMeta {
  nodeId: number;
  leaf: number;
  count: number;
  coarseCount: number;
  center: [number, number, number];
  half: [number, number, number];
}

export interface DatasetMeta {
  id: string;
  name: string;
  points: number;
  bounds: BBox;
  ecefMin: [number, number, number];
  ecefMax: [number, number, number];
  depth: number;
  leafCount: number;
  blockCount: number;
  blocks: BlockMeta[];
  fields: string[];
  ranges: { height: [number, number]; intensity: [number, number]; classification: [number, number] };
  srs: "epsg:4326" | "epsg:3857";
  token?: string;
  createdAt: string;
  completed: boolean;
}

export interface PointStyle {
  /** rgb：原始真彩色；scalar：按字段标量着色 */
  mode: "rgb" | "scalar";
  field?: "height" | "intensity" | "classification";
  palette?: "terrain" | "viridis" | "gray";
}

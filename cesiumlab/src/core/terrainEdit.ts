// 地形编辑算子：压平 / 挖洞 / 补洞 / 法线（oct 编码）
import type { BBox } from "./geo.js";

export interface TerrainEditOptions {
  /** 压平：范围内顶点高度设为指定值 */
  flatten?: { bbox: BBox; height: number };
  /** 挖洞：范围内三角形不输出（网格开洞） */
  hole?: { bbox: BBox };
  /** 补洞：对 NaN 顶点做邻域扩散插值 */
  fillHoles?: boolean;
  /** 生成顶点法线（oct 编码，quantized-mesh 扩展 id=1） */
  normals?: boolean;
}

function inBbox(lon: number, lat: number, b: BBox): boolean {
  return lon >= b[0] && lon <= b[2] && lat >= b[1] && lat <= b[3];
}

/** 遍历规则格网顶点：返回每个顶点的经纬度（与 heights 行主序一致） */
export function gridLonLat(gridSize: number, bounds: BBox): { lons: Float64Array; lats: Float64Array } {
  const lons = new Float64Array(gridSize);
  const lats = new Float64Array(gridSize);
  for (let i = 0; i < gridSize; i++) {
    lons[i] = bounds[0] + (i / (gridSize - 1)) * (bounds[2] - bounds[0]);
    lats[i] = bounds[1] + (i / (gridSize - 1)) * (bounds[3] - bounds[1]);
  }
  return { lons, lats };
}

/** 压平：范围内顶点高度设为 height */
export function flattenHeights(heights: Float32Array, gridSize: number, bounds: BBox, bbox: BBox, height: number): Float32Array {
  const out = new Float32Array(heights);
  const { lons, lats } = gridLonLat(gridSize, bounds);
  for (let j = 0; j < gridSize; j++) {
    for (let i = 0; i < gridSize; i++) {
      if (inBbox(lons[i]!, lats[j]!, bbox)) out[j * gridSize + i] = height;
    }
  }
  return out;
}

/** 挖洞：范围内顶点置 NaN（随后可补洞或作为洞遮罩） */
export function cutHole(heights: Float32Array, gridSize: number, bounds: BBox, bbox: BBox): Float32Array {
  const out = new Float32Array(heights);
  const { lons, lats } = gridLonLat(gridSize, bounds);
  for (let j = 0; j < gridSize; j++) {
    for (let i = 0; i < gridSize; i++) {
      if (inBbox(lons[i]!, lats[j]!, bbox)) out[j * gridSize + i] = NaN;
    }
  }
  return out;
}

/** 洞遮罩：范围内顶点为 1（供 encodeQuantizedMesh 跳过三角形） */
export function holeMask(gridSize: number, bounds: BBox, bbox: BBox): Uint8Array {
  const mask = new Uint8Array(gridSize * gridSize);
  const { lons, lats } = gridLonLat(gridSize, bounds);
  for (let j = 0; j < gridSize; j++) {
    for (let i = 0; i < gridSize; i++) {
      if (inBbox(lons[i]!, lats[j]!, bbox)) mask[j * gridSize + i] = 1;
    }
  }
  return mask;
}

/** 补洞：对 NaN 顶点做迭代邻域扩散插值，直到全部有效；无 NaN 时返回副本 */
export function fillHoles(heights: Float32Array, gridSize: number, maxIter = 512): Float32Array {
  const n = gridSize * gridSize;
  const out = new Float32Array(heights);
  let valid = 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    if (Number.isFinite(out[i]!)) {
      valid++;
      sum += out[i]!;
    }
  }
  if (valid === n) return out;
  if (valid === 0) {
    out.fill(0);
    return out;
  }
  const mean = sum / valid;
  // 先把 NaN 初始化为有效均值，避免边界处出现陡变；再迭代松弛
  for (let i = 0; i < n; i++) if (!Number.isFinite(out[i]!)) out[i] = mean;
  const known = new Uint8Array(n);
  for (let i = 0; i < n; i++) known[i] = Number.isFinite(heights[i]!) ? 1 : 0;
  const tmp = new Float32Array(out);
  for (let iter = 0; iter < maxIter; iter++) {
    let maxDelta = 0;
    for (let j = 0; j < gridSize; j++) {
      for (let i = 0; i < gridSize; i++) {
        const idx = j * gridSize + i;
        if (known[idx]) {
          tmp[idx] = out[idx]!;
          continue;
        }
        let s = 0;
        let c = 0;
        if (i > 0) { s += out[idx - 1]!; c++; }
        if (i + 1 < gridSize) { s += out[idx + 1]!; c++; }
        if (j > 0) { s += out[idx - gridSize]!; c++; }
        if (j + 1 < gridSize) { s += out[idx + gridSize]!; c++; }
        const v = c > 0 ? s / c : out[idx]!;
        const d = Math.abs(v - out[idx]!);
        if (d > maxDelta) maxDelta = d;
        tmp[idx] = v;
      }
    }
    out.set(tmp);
    if (maxDelta < 1e-4) break;
  }
  return out;
}

/** oct 编码单位法线为 2 字节（0..255），与 Cesium AttributeCompression.octDecode 对应 */
export function octEncodeNormal(nx: number, ny: number, nz: number): [number, number] {
  const l1 = Math.abs(nx) + Math.abs(ny) + Math.abs(nz);
  if (l1 === 0) return [128, 128];
  let x = nx / l1;
  let y = ny / l1;
  const z = nz / l1;
  if (z < 0) {
    const ox = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1);
    x = ox;
    y = oy;
  }
  const sx = Math.max(0, Math.min(255, Math.round((x * 0.5 + 0.5) * 255)));
  const sy = Math.max(0, Math.min(255, Math.round((y * 0.5 + 0.5) * 255)));
  return [sx, sy];
}

/** oct 解码（测试/校验用） */
export function octDecodeNormal(sx: number, sy: number): [number, number, number] {
  let x = (sx / 255) * 2 - 1;
  let y = (sy / 255) * 2 - 1;
  const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) {
    const ox = (1 - Math.abs(y)) * (x >= 0 ? 1 : -1);
    const oy = (1 - Math.abs(x)) * (y >= 0 ? 1 : -1);
    x = ox;
    y = oy;
  }
  const len = Math.hypot(x, y, z) || 1;
  return [x / len, y / len, z / len];
}

/**
 * 由规则格网高度计算 ENU 法线并 oct 编码（2 字节/顶点，行主序）
 * 网格步长（米）：东西向 dx，南北向 dy
 */
export function computeOctNormals(heights: Float32Array, gridSize: number, bounds: BBox): Uint8Array {
  const midLat = ((bounds[1] + bounds[3]) / 2) * (Math.PI / 180);
  const dx = (((bounds[2] - bounds[0]) / (gridSize - 1)) * Math.PI * 6378137 * Math.cos(midLat)) / 180;
  const dy = (((bounds[3] - bounds[1]) / (gridSize - 1)) * Math.PI * 6378137) / 180;
  const out = new Uint8Array(gridSize * gridSize * 2);
  const at = (i: number, j: number): number => {
    const ii = Math.max(0, Math.min(gridSize - 1, i));
    const jj = Math.max(0, Math.min(gridSize - 1, j));
    const v = heights[jj * gridSize + ii]!;
    return Number.isFinite(v) ? v : 0;
  };
  for (let j = 0; j < gridSize; j++) {
    for (let i = 0; i < gridSize; i++) {
      const dzdx = (at(i + 1, j) - at(i - 1, j)) / (2 * dx);
      const dzdy = (at(i, j + 1) - at(i, j - 1)) / (2 * dy);
      const len = Math.hypot(-dzdx, -dzdy, 1);
      const [sx, sy] = octEncodeNormal(-dzdx / len, -dzdy / len, 1 / len);
      const o = (j * gridSize + i) * 2;
      out[o] = sx;
      out[o + 1] = sy;
    }
  }
  return out;
}

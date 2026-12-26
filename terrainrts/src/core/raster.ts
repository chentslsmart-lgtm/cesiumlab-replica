// 栅格采样：支持 EPSG:4326 / EPSG:3857 的 GeoTIFF
import { readFile } from "node:fs/promises";
import { readGeoTiff, type RasterData } from "./geotiff.js";
import { lonLatToMercatorMeters } from "./geo.js";

export async function readRaster(path: string): Promise<RasterData> {
  return readGeoTiff(await readFile(path));
}

export class RasterSampler {
  readonly raster: RasterData;
  private readonly minX: number;
  private readonly maxX: number;
  private readonly minY: number;
  private readonly maxY: number;

  constructor(raster: RasterData) {
    this.raster = raster;
    // 统一到栅格自身坐标系（4326 用经纬度；3857 用米）
    const [w, s, e, n] = raster.bbox;
    this.minX = w;
    this.maxX = e;
    this.minY = s;
    this.maxY = n;
  }

  /** 经纬度 → 栅格坐标系（米或度） */
  private toRasterCrs(lon: number, lat: number): [number, number] {
    if (this.raster.epsg === 3857) return lonLatToMercatorMeters(lon, lat);
    return [lon, lat];
  }

  contains(lon: number, lat: number): boolean {
    const [x, y] = this.toRasterCrs(lon, lat);
    return x >= this.minX && x <= this.maxX && y >= this.minY && y <= this.maxY;
  }

  /**
   * 双线性采样。clampToBounds=true 时把坐标夹到栅格范围内（用于地形边缘外推填充），
   * 否则范围外返回 NaN。
   */
  sample(lon: number, lat: number, band: number, clampToBounds = false): number {
    const r = this.raster;
    const [x, y] = this.toRasterCrs(lon, lat);
    if (!clampToBounds && (x < this.minX || x > this.maxX || y < this.minY || y > this.maxY)) return NaN;
    const cx = clampNum(x, this.minX, this.maxX);
    const cy = clampNum(y, this.minY, this.maxY);
    let fx = ((cx - this.minX) / (this.maxX - this.minX)) * r.width - 0.5;
    let fy = ((this.maxY - cy) / (this.maxY - this.minY)) * r.height - 0.5;
    const w = r.width, h = r.height;
    fx = clampNum(fx, 0, w - 1);
    fy = clampNum(fy, 0, h - 1);
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
    const tx = fx - x0, ty = fy - y0;
    const d = r.bands[band]!;
    const v00 = d[y0 * w + x0]!, v10 = d[y0 * w + x1]!, v01 = d[y1 * w + x0]!, v11 = d[y1 * w + x1]!;
    const top = v00 * (1 - tx) + v10 * tx;
    const bottom = v01 * (1 - tx) + v11 * tx;
    return top * (1 - ty) + bottom * ty;
  }
}

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

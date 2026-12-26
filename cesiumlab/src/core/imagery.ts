// 影像切片：GeoTIFF RGB(A) → Web Mercator XYZ 瓦片（PNG / JPEG / WebP）+ metadata + tilemapresource.xml
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import sharp from "sharp";
import { RasterSampler, readRaster } from "./raster.js";
import {
  MERCATOR_HALF_WORLD,
  MERCATOR_RES_Z0,
  clamp,
  mercatorMetersToLonLat,
  mercatorNormToLonLat,
  xyzTileRange,
  type BBox,
} from "./geo.js";

export type ImageFormat = "png" | "jpeg" | "webp";

export interface ImageryOptions {
  /** 瓦片边长：256 / 512 / 1024，默认 256 */
  tileSize?: number;
  minZoom?: number;
  maxZoom?: number;
  format?: ImageFormat | "jpg";
  /** jpeg/webp 质量，默认 85 */
  quality?: number;
  /** jpeg 背景色（alpha 合成），默认白色 */
  background?: [number, number, number];
  name?: string;
}

export interface ImageryMetadata {
  name: string;
  scheme: "xyz";
  projection: "EPSG:3857";
  tileSize: number;
  format: ImageFormat;
  extension: string;
  minzoom: number;
  maxzoom: number;
  bounds: BBox;
  tiles: number;
}

export interface ImageryResult {
  tiles: number;
  minZoom: number;
  maxZoom: number;
  bounds: BBox;
  metadata: ImageryMetadata;
}

const EXT: Record<ImageFormat, string> = { png: "png", jpeg: "jpg", webp: "webp" };

export async function sliceImagery(rasterPath: string, outDir: string, opts: ImageryOptions = {}): Promise<ImageryResult> {
  const raster = await readRaster(rasterPath);
  if (raster.bands.length < 3) throw new Error(`影像切片需要 RGB(A) 栅格，输入只有 ${raster.bands.length} 个波段`);
  const tileSize = opts.tileSize ?? 256;
  if (![256, 512, 1024].includes(tileSize)) throw new Error("tileSize 仅支持 256 / 512 / 1024");
  const fmtIn = opts.format ?? "png";
  const format: ImageFormat = fmtIn === "jpg" ? "jpeg" : fmtIn;
  const quality = clamp(opts.quality ?? 85, 1, 100);
  const background = opts.background ?? [255, 255, 255];
  const name = opts.name ?? "imagery";
  const hasAlpha = raster.bands.length >= 4;

  // 统一到经纬度范围
  let bounds: BBox;
  if (raster.epsg === 3857) {
    const [w, s, e, n] = raster.bbox;
    const [west, north] = mercatorMetersToLonLat(w, n);
    const [east, south] = mercatorMetersToLonLat(e, s);
    bounds = [west, south, east, north];
  } else {
    bounds = [...raster.bbox] as BBox;
  }

  // 自动最大层级：使瓦片分辨率接近源数据分辨率
  let resMeters: number;
  if (raster.epsg === 3857) resMeters = (raster.bbox[2] - raster.bbox[0]) / raster.width;
  else resMeters = ((raster.bbox[2] - raster.bbox[0]) / raster.width) * ((2 * MERCATOR_HALF_WORLD) / 360);
  const autoZoom = clamp(Math.round(Math.log2((MERCATOR_RES_Z0 * (256 / tileSize)) / resMeters)), 0, 20);
  const minZoom = clamp(opts.minZoom ?? 0, 0, 20);
  const maxZoom = clamp(opts.maxZoom ?? autoZoom, minZoom, 20);

  const sampler = new RasterSampler(raster);
  let tiles = 0;
  let gridMinX = Infinity, gridMaxX = -Infinity, gridMinY = Infinity, gridMaxY = -Infinity;

  for (let z = minZoom; z <= maxZoom; z++) {
    const n = 2 ** z;
    const range = xyzTileRange(z, bounds);
    for (let y = range.minY; y <= range.maxY; y++) {
      for (let x = range.minX; x <= range.maxX; x++) {
        const rgba = new Uint8Array(tileSize * tileSize * 4);
        let opaque = 0;
        const lons = new Float64Array(tileSize);
        for (let px = 0; px < tileSize; px++) {
          const mx = (x + (px + 0.5) / tileSize) / n;
          lons[px] = mx * 360 - 180;
        }
        for (let py = 0; py < tileSize; py++) {
          const my = (y + (py + 0.5) / tileSize) / n;
          const [, lat] = mercatorNormToLonLat(0, my);
          for (let px = 0; px < tileSize; px++) {
            const lon = lons[px]!;
            const o = (py * tileSize + px) * 4;
            if (!sampler.contains(lon, lat)) continue;
            const r = clamp(Math.round(sampler.sample(lon, lat, 0, true)), 0, 255);
            const g = clamp(Math.round(sampler.sample(lon, lat, 1, true)), 0, 255);
            const b = clamp(Math.round(sampler.sample(lon, lat, 2, true)), 0, 255);
            const a = hasAlpha ? clamp(Math.round(sampler.sample(lon, lat, 3, true)), 0, 255) : 255;
            rgba[o] = r;
            rgba[o + 1] = g;
            rgba[o + 2] = b;
            rgba[o + 3] = a;
            if (a > 0) opaque++;
          }
        }
        if (opaque === 0) continue; // 全透明瓦片不输出
        let out: Buffer;
        if (format === "jpeg") {
          const rgb = Buffer.alloc(tileSize * tileSize * 3);
          for (let i = 0; i < tileSize * tileSize; i++) {
            const a = rgba[i * 4 + 3]! / 255;
            for (let c = 0; c < 3; c++) {
              rgb[i * 3 + c] = Math.round(rgba[i * 4 + c]! * a + background[c]! * (1 - a));
            }
          }
          out = await sharp(rgb, { raw: { width: tileSize, height: tileSize, channels: 3 } }).jpeg({ quality }).toBuffer();
        } else if (format === "webp") {
          out = await sharp(Buffer.from(rgba), { raw: { width: tileSize, height: tileSize, channels: 4 } })
            .webp({ quality, alphaQuality: 100 })
            .toBuffer();
        } else {
          out = await sharp(Buffer.from(rgba), { raw: { width: tileSize, height: tileSize, channels: 4 } })
            .png({ compressionLevel: 6 })
            .toBuffer();
        }
        const dir = join(outDir, String(z), String(x));
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, `${y}.${EXT[format]}`), out);
        tiles++;
        gridMinX = Math.min(gridMinX, x);
        gridMaxX = Math.max(gridMaxX, x);
        gridMinY = Math.min(gridMinY, y);
        gridMaxY = Math.max(gridMaxY, y);
      }
    }
  }

  const metadata: ImageryMetadata = {
    name,
    scheme: "xyz",
    projection: "EPSG:3857",
    tileSize,
    format,
    extension: EXT[format],
    minzoom: minZoom,
    maxzoom: maxZoom,
    bounds,
    tiles,
  };
  await mkdir(outDir, { recursive: true });
  await writeFile(join(outDir, "metadata.json"), JSON.stringify(metadata, null, 2));

  // tilemapresource.xml（TMS 1.0.0，global-mercator）
  const nMax = 2 ** maxZoom;
  const tileSpan = (2 * MERCATOR_HALF_WORLD) / nMax;
  const minx = -MERCATOR_HALF_WORLD + (Number.isFinite(gridMinX) ? gridMinX : 0) * tileSpan;
  const maxx = -MERCATOR_HALF_WORLD + ((Number.isFinite(gridMaxX) ? gridMaxX : 0) + 1) * tileSpan;
  const maxy = MERCATOR_HALF_WORLD - (Number.isFinite(gridMinY) ? gridMinY : 0) * tileSpan;
  const miny = MERCATOR_HALF_WORLD - ((Number.isFinite(gridMaxY) ? gridMaxY : 0) + 1) * tileSpan;
  const mime = format === "png" ? "image/png" : format === "jpeg" ? "image/jpeg" : "image/webp";
  const tileSets: string[] = [];
  for (let z = minZoom; z <= maxZoom; z++) {
    tileSets.push(
      `    <TileSet href="${z}" units-per-pixel="${(2 * MERCATOR_HALF_WORLD) / (tileSize * 2 ** z)}" order="${z}"/>`,
    );
  }
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<TileMap version="1.0.0" tilemapservice="http://tms.osgeo.org/1.0.0">
  <Title>${name}</Title>
  <Abstract>${name} imagery tiles (XYZ, EPSG:3857)</Abstract>
  <SRS>EPSG:3857</SRS>
  <BoundingBox minx="${minx}" miny="${miny}" maxx="${maxx}" maxy="${maxy}"/>
  <Origin x="${minx}" y="${maxy}"/>
  <TileFormat width="${tileSize}" height="${tileSize}" mime-type="${mime}" extension="${EXT[format]}"/>
  <TileSets profile="global-mercator">
${tileSets.join("\n")}
  </TileSets>
</TileMap>
`;
  await writeFile(join(outDir, "tilemapresource.xml"), xml);
  return { tiles, minZoom, maxZoom, bounds, metadata };
}

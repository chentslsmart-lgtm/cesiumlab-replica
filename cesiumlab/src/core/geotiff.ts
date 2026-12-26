// GeoTIFF 读取（基于 geotiff.js）与极简 GeoTIFF 写入（用于测试样例 / demo 生成）
import { fromArrayBuffer } from "geotiff";
import type { BBox } from "./geo.js";

export interface RasterData {
  width: number;
  height: number;
  /** 每个波段一个 Float32Array，行序自北向南 */
  bands: Float32Array[];
  bbox: BBox;
  epsg: number;
}

/** 读取 GeoTIFF：栅格 + 地理范围 + EPSG（支持 4326 / 3857） */
export async function readGeoTiff(input: Buffer | Uint8Array): Promise<RasterData> {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  const tiff = await fromArrayBuffer(ab);
  const image = await tiff.getImage();
  const width = image.getWidth();
  const height = image.getHeight();
  const bboxRaw = image.getBoundingBox();
  const bbox: BBox = [bboxRaw[0], bboxRaw[1], bboxRaw[2], bboxRaw[3]];
  const keys = image.getGeoKeys() as Record<string, number>;
  let epsg = 4326;
  if (keys.ProjectedCSTypeGeoKey) epsg = keys.ProjectedCSTypeGeoKey;
  else if (keys.GeographicTypeGeoKey) epsg = keys.GeographicTypeGeoKey;
  if (epsg !== 4326 && epsg !== 3857) {
    throw new Error(`暂不支持 EPSG:${epsg} 的栅格（当前支持 EPSG:4326 / EPSG:3857）`);
  }
  const spp = image.getSamplesPerPixel();
  const rasters = (await image.readRasters({ interleave: false })) as unknown as ArrayLike<ArrayLike<number>>;
  const bands: Float32Array[] = [];
  for (let b = 0; b < spp; b++) bands.push(Float32Array.from(rasters[b]));
  return { width, height, bands, bbox, epsg };
}

// ---------------------------------------------------------------------------
// 极简 GeoTIFF 写入器（未压缩、单 strip、小端），仅用于生成样例
// ---------------------------------------------------------------------------

export interface GeoTiffWriteOptions {
  width: number;
  height: number;
  /** 1 = 单波段 float32（DEM）；3/4 = uint8 RGB(A) 交错存储 */
  samplesPerPixel: 1 | 3 | 4;
  /** 单波段：长度 width*height 的 float32 数据；RGB(A)：长度 width*height*spp 的交错 uint8 数据 */
  data: Float32Array | Uint8Array;
  bbox: BBox;
  epsg: 4326 | 3857;
}

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 12: 8 };

function encodeValues(type: number, values: number[]): Buffer {
  const size = TYPE_SIZE[type]!;
  const b = Buffer.alloc(size * values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!;
    if (type === 1) b.writeUInt8(v, i);
    else if (type === 3) b.writeUInt16LE(v, i * 2);
    else if (type === 4) b.writeUInt32LE(v, i * 4);
    else if (type === 12) b.writeDoubleLE(v, i * 8);
  }
  return b;
}

export function writeGeoTiff(opts: GeoTiffWriteOptions): Buffer {
  const { width, height, samplesPerPixel: spp, data, bbox, epsg } = opts;
  const [west, south, east, north] = bbox;
  const pixelScale = [(east - west) / width, (north - south) / height, 0];
  const tiepoint = [0, 0, 0, west, north, 0];
  const geoKeys = [
    1, 1, 0, 3,
    1024, 0, 1, epsg === 4326 ? 2 : 1,
    1025, 0, 1, 1,
    epsg === 4326 ? 2048 : 3072, 0, 1, epsg,
  ];

  interface Entry {
    tag: number;
    type: number;
    count: number;
    inline?: Buffer;
    values: number[];
  }
  const isRgb = spp > 1;
  const bytesPerSample = isRgb ? 1 : 4;
  const pixelBytes = Buffer.from(
    isRgb
      ? (data as Uint8Array).buffer
      : (data as Float32Array).buffer,
    isRgb
      ? (data as Uint8Array).byteOffset
      : (data as Float32Array).byteOffset,
    isRgb
      ? (data as Uint8Array).byteLength
      : (data as Float32Array).byteLength,
  );
  const entries: Entry[] = [
    { tag: 256, type: 4, count: 1, values: [width] },
    { tag: 257, type: 4, count: 1, values: [height] },
    { tag: 258, type: 3, count: spp, values: new Array(spp).fill(isRgb ? 8 : 32) },
    { tag: 259, type: 3, count: 1, values: [1] },
    { tag: 262, type: 3, count: 1, values: [isRgb ? 2 : 1] },
    { tag: 273, type: 4, count: 1, values: [0] }, // StripOffsets，稍后回填
    { tag: 277, type: 3, count: 1, values: [spp] },
    { tag: 278, type: 4, count: 1, values: [height] },
    { tag: 279, type: 4, count: 1, values: [pixelBytes.length] },
    { tag: 284, type: 3, count: 1, values: [1] },
    { tag: 339, type: 3, count: spp, values: new Array(spp).fill(isRgb ? 1 : 3) },
    { tag: 33550, type: 12, count: 3, values: pixelScale },
    { tag: 33922, type: 12, count: 6, values: tiepoint },
    { tag: 34735, type: 3, count: geoKeys.length, values: geoKeys },
  ].sort((a, b) => a.tag - b.tag);

  // 计算 IFD 与额外数据布局
  const ifdOffset = 8;
  const ifdSize = 2 + entries.length * 12 + 4;
  let extraOffset = ifdOffset + ifdSize;
  const extras: Array<{ entry: Entry; offset: number }> = [];
  for (const e of entries) {
    const raw = encodeValues(e.type, e.values);
    if (raw.length > 4) {
      extras.push({ entry: e, offset: extraOffset });
      extraOffset += raw.length;
      if (extraOffset % 4 !== 0) extraOffset += 4 - (extraOffset % 4);
    } else {
      e.inline = raw;
    }
  }
  const pixelOffset = extraOffset;
  // 回填 StripOffsets
  const stripEntry = entries.find((e) => e.tag === 273)!;
  stripEntry.values = [pixelOffset];
  stripEntry.inline = encodeValues(4, [pixelOffset]);

  const total = pixelOffset + pixelBytes.length;
  const out = Buffer.alloc(total);
  out.write("II", 0, "ascii");
  out.writeUInt16LE(42, 2);
  out.writeUInt32LE(ifdOffset, 4);
  out.writeUInt16LE(entries.length, ifdOffset);
  let p = ifdOffset + 2;
  for (const e of entries) {
    out.writeUInt16LE(e.tag, p);
    out.writeUInt16LE(e.type, p + 2);
    out.writeUInt32LE(e.count, p + 4);
    if (e.inline) e.inline.copy(out, p + 8, 0, Math.min(4, e.inline.length));
    else {
      const ex = extras.find((x) => x.entry === e)!;
      out.writeUInt32LE(ex.offset, p + 8);
    }
    p += 12;
  }
  out.writeUInt32LE(0, p);
  for (const ex of extras) {
    encodeValues(ex.entry.type, ex.entry.values).copy(out, ex.offset);
  }
  pixelBytes.copy(out, pixelOffset);
  void bytesPerSample;
  return out;
}

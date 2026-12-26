// 流式 LAS 读取（out-of-core）：只读取文件头，按块顺序读取点记录，内存占用与总点数无关
import { open } from "node:fs/promises";
import { mercatorMetersToLonLat } from "../core/geo.js";

export interface LasHeader {
  versionMajor: number;
  versionMinor: number;
  headerSize: number;
  offsetToPointData: number;
  pointFormat: number;
  recordLength: number;
  pointCount: number;
  scale: [number, number, number];
  offset: [number, number, number];
  min: [number, number, number];
  max: [number, number, number];
  hasColor: boolean;
  hasIntensity: boolean;
}

export interface PointBatch {
  count: number;
  /** 经纬度（度） */
  lon: Float64Array;
  lat: Float64Array;
  /** 椭球高（米） */
  h: Float32Array;
  r: Uint8Array;
  g: Uint8Array;
  b: Uint8Array;
  intensity: Uint16Array;
  classification: Uint8Array;
}

export function parseLasHeader(buf: Buffer): LasHeader {
  if (buf.length < 227 || buf.toString("ascii", 0, 4) !== "LASF") throw new Error("不是合法的 LAS 文件（缺少 LASF 文件头）");
  const versionMajor = buf.readUInt8(24);
  const versionMinor = buf.readUInt8(25);
  const headerSize = buf.readUInt16LE(94);
  const offsetToPointData = buf.readUInt32LE(96);
  const formatByte = buf.readUInt8(104);
  const compressed = (formatByte & 0x80) !== 0;
  const pointFormat = formatByte & 0x3f;
  const recordLength = buf.readUInt16LE(105);
  let pointCount = buf.readUInt32LE(107);
  if (pointCount === 0 && versionMajor === 1 && versionMinor >= 4 && buf.length >= 255) {
    const big = buf.readBigUInt64LE(247);
    if (big > BigInt(0)) pointCount = Number(big);
  }
  if (compressed) throw new Error("LAZ 压缩点云暂不支持（当前支持未压缩 LAS 点格式 0–3、6–8）");
  if (pointFormat > 8 || pointFormat === 4 || pointFormat === 5) {
    throw new Error(`不支持的 LAS 点格式 ${pointFormat}（当前支持 0–3、6–8）`);
  }
  const scale: [number, number, number] = [buf.readDoubleLE(131), buf.readDoubleLE(139), buf.readDoubleLE(147)];
  const offset: [number, number, number] = [buf.readDoubleLE(155), buf.readDoubleLE(163), buf.readDoubleLE(171)];
  // LAS 头部顺序：MaxX(179) MinX(187) MaxY(195) MinY(203) MaxZ(211) MinZ(219)
  const min: [number, number, number] = [buf.readDoubleLE(187), buf.readDoubleLE(203), buf.readDoubleLE(219)];
  const max: [number, number, number] = [buf.readDoubleLE(179), buf.readDoubleLE(195), buf.readDoubleLE(211)];
  const colorOffsets: Record<number, number> = { 2: 20, 3: 28, 7: 30, 8: 30 };
  const co = colorOffsets[pointFormat];
  return {
    versionMajor,
    versionMinor,
    headerSize,
    offsetToPointData,
    pointFormat,
    recordLength,
    pointCount,
    scale,
    offset,
    min,
    max,
    hasColor: co !== undefined && recordLength >= co + 6,
    hasIntensity: recordLength >= 14,
  };
}

export interface StreamOptions {
  /** 每批读取点数，默认 65536 */
  chunkPoints?: number;
  /** 源坐标参考：epsg:4326（经纬度）或 epsg:3857（米） */
  srs?: "epsg:4326" | "epsg:3857";
  /** 跳过前 skip 个点（断点续跑用） */
  skip?: number;
  onProgress?: (processed: number) => void;
}

/** 流式读取 LAS 点云：分批产出，内存只保留一个 batch */
export async function* streamLas(path: string, opts: StreamOptions = {}): AsyncGenerator<PointBatch, LasHeader> {
  const fh = await open(path, "r");
  try {
    const headBuf = Buffer.alloc(375);
    const { bytesRead } = await fh.read(headBuf, 0, headBuf.length, 0);
    const header = parseLasHeader(headBuf.subarray(0, bytesRead));
    const chunkPoints = opts.chunkPoints ?? 65536;
    const srs = opts.srs ?? "epsg:4326";
    const rec = header.recordLength;
    const startPoint = Math.max(0, opts.skip ?? 0);
    let index = startPoint;
    while (index < header.pointCount) {
      const n = Math.min(chunkPoints, header.pointCount - index);
      const buf = Buffer.allocUnsafe(n * rec);
      const pos = header.offsetToPointData + index * rec;
      const { bytesRead: got } = await fh.read(buf, 0, buf.length, pos);
      const count = Math.floor(got / rec);
      if (count === 0) break;
      const batch: PointBatch = {
        count,
        lon: new Float64Array(count),
        lat: new Float64Array(count),
        h: new Float32Array(count),
        r: new Uint8Array(count),
        g: new Uint8Array(count),
        b: new Uint8Array(count),
        intensity: new Uint16Array(count),
        classification: new Uint8Array(count),
      };
      const co = header.hasColor ? ({ 2: 20, 3: 28, 7: 30, 8: 30 } as Record<number, number>)[header.pointFormat]! : -1;
      for (let i = 0; i < count; i++) {
        const p = i * rec;
        let x = buf.readInt32LE(p) * header.scale[0] + header.offset[0];
        let y = buf.readInt32LE(p + 4) * header.scale[1] + header.offset[1];
        const z = buf.readInt32LE(p + 8) * header.scale[2] + header.offset[2];
        if (srs === "epsg:3857") {
          const ll = mercatorMetersToLonLat(x, y);
          x = ll[0];
          y = ll[1];
        }
        batch.lon[i] = x;
        batch.lat[i] = y;
        batch.h[i] = z;
        batch.intensity[i] = buf.readUInt16LE(p + 12);
        batch.classification[i] = buf.readUInt8(p + 15);
        if (co >= 0) {
          batch.r[i] = buf.readUInt16LE(p + co) >> 8;
          batch.g[i] = buf.readUInt16LE(p + co + 2) >> 8;
          batch.b[i] = buf.readUInt16LE(p + co + 4) >> 8;
        } else {
          batch.r[i] = 200;
          batch.g[i] = 200;
          batch.b[i] = 200;
        }
      }
      index += count;
      opts.onProgress?.(index);
      yield batch;
    }
    return header;
  } finally {
    await fh.close();
  }
}

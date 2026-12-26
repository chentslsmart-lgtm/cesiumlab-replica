// LAS 1.2 / 1.4 解析（未压缩点格式 0–3、6–8），返回源坐标系下的点坐标与 RGB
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
}

export interface LasData {
  header: LasHeader;
  /** 源坐标系下的 xyz（已应用 scale/offset），长度 3n */
  positions: Float64Array;
  /** uint8 RGB，长度 3n；无颜色时为 null */
  colors: Uint8Array | null;
}

const COLOR_OFFSET: Record<number, number> = { 2: 20, 3: 28, 7: 30, 8: 30 };

export function parseLas(buf: Buffer): LasData {
  if (buf.length < 227 || buf.toString("ascii", 0, 4) !== "LASF") {
    throw new Error("不是合法的 LAS 文件（缺少 LASF 文件头）");
  }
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
  if (compressed || pointFormat > 10 || pointFormat === 4 || pointFormat === 5 || pointFormat === 9 || pointFormat === 10) {
    throw new Error(`不支持的 LAS 点格式 ${pointFormat}${compressed ? "（LAZ 压缩）" : ""}：当前支持未压缩的点格式 0–3、6–8`);
  }
  const scale: [number, number, number] = [buf.readDoubleLE(131), buf.readDoubleLE(139), buf.readDoubleLE(147)];
  const offset: [number, number, number] = [buf.readDoubleLE(155), buf.readDoubleLE(163), buf.readDoubleLE(171)];
  // LAS 头部顺序：MaxX(179) MinX(187) MaxY(195) MinY(203) MaxZ(211) MinZ(219)
  const min: [number, number, number] = [buf.readDoubleLE(187), buf.readDoubleLE(203), buf.readDoubleLE(219)];
  const max: [number, number, number] = [buf.readDoubleLE(179), buf.readDoubleLE(195), buf.readDoubleLE(211)];
  const colorOffset = COLOR_OFFSET[pointFormat];
  const hasColor = colorOffset !== undefined && recordLength >= colorOffset + 6;
  const positions = new Float64Array(pointCount * 3);
  const colors = hasColor ? new Uint8Array(pointCount * 3) : null;
  const end = offsetToPointData + pointCount * recordLength;
  if (end > buf.length) {
    throw new Error(`LAS 点数据截断：需要 ${end} 字节，实际 ${buf.length} 字节`);
  }
  for (let i = 0; i < pointCount; i++) {
    const p = offsetToPointData + i * recordLength;
    positions[i * 3] = buf.readInt32LE(p) * scale[0] + offset[0];
    positions[i * 3 + 1] = buf.readInt32LE(p + 4) * scale[1] + offset[1];
    positions[i * 3 + 2] = buf.readInt32LE(p + 8) * scale[2] + offset[2];
    if (colors && colorOffset !== undefined) {
      // LAS 存储为 16 位，取高 8 位
      colors[i * 3] = buf.readUInt16LE(p + colorOffset) >> 8;
      colors[i * 3 + 1] = buf.readUInt16LE(p + colorOffset + 2) >> 8;
      colors[i * 3 + 2] = buf.readUInt16LE(p + colorOffset + 4) >> 8;
    }
  }
  return {
    header: {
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
      hasColor,
    },
    positions,
    colors,
  };
}

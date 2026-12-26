// 合成 LAS 1.2 样例（点格式 2，含 RGB/强度/分类），用于 demo 与测试
export interface SampleLasOptions {
  count?: number;
  centerLon?: number;
  centerLat?: number;
  radiusLon?: number;
  radiusLat?: number;
  seed?: number;
}

export function makeLas(opts: SampleLasOptions = {}): Buffer {
  const count = opts.count ?? 20000;
  const cx = opts.centerLon ?? 116.25;
  const cy = opts.centerLat ?? 39.95;
  const rx = opts.radiusLon ?? 0.09;
  const ry = opts.radiusLat ?? 0.08;
  const recordLength = 26;
  const headerSize = 227;
  const buf = Buffer.alloc(headerSize + count * recordLength);
  buf.write("LASF", 0, "ascii");
  buf.writeUInt8(1, 24);
  buf.writeUInt8(2, 25);
  buf.write("pointrts-replica", 26, "ascii");
  buf.write("pointrts-replica sample", 58, "ascii");
  buf.writeUInt16LE(headerSize, 94);
  buf.writeUInt32LE(headerSize, 96);
  buf.writeUInt8(2, 104);
  buf.writeUInt16LE(recordLength, 105);
  buf.writeUInt32LE(count, 107);
  const scale = [1e-5, 1e-5, 0.01];
  const offset = [116.0, 39.7, 0];
  buf.writeDoubleLE(scale[0]!, 131);
  buf.writeDoubleLE(scale[1]!, 139);
  buf.writeDoubleLE(scale[2]!, 147);
  buf.writeDoubleLE(offset[0]!, 155);
  buf.writeDoubleLE(offset[1]!, 163);
  buf.writeDoubleLE(offset[2]!, 171);
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const golden = Math.PI * (3 - Math.sqrt(5));
  let rnd = (opts.seed ?? 1) >>> 0;
  const rand = (): number => {
    rnd = (rnd * 1664525 + 1013904223) >>> 0;
    return rnd / 4294967296;
  };
  for (let i = 0; i < count; i++) {
    const rad = Math.sqrt((i + 0.5) / count);
    const ang = i * golden;
    const lon = cx + rad * rx * Math.cos(ang) + (rand() - 0.5) * 0.0006;
    const lat = cy + rad * ry * Math.sin(ang) + (rand() - 0.5) * 0.0006;
    const h = 70 + 25 * rad + 18 * Math.sin(rad * 6) * Math.cos(ang * 2) + (rand() - 0.5) * 2;
    const p = headerSize + i * recordLength;
    buf.writeInt32LE(Math.round((lon - offset[0]!) / scale[0]!), p);
    buf.writeInt32LE(Math.round((lat - offset[1]!) / scale[1]!), p + 4);
    buf.writeInt32LE(Math.round((h - offset[2]!) / scale[2]!), p + 8);
    buf.writeUInt16LE(Math.round(rand() * 60000), p + 12); // intensity
    buf.writeUInt8(0, p + 14);
    buf.writeUInt8(rad < Math.sqrt(0.35) ? 6 : 1, p + 15); // classification: 建筑（中心 35% 面积）/ 未分类
    buf.writeInt8(0, p + 16);
    buf.writeUInt8(0, p + 17);
    buf.writeUInt16LE(0, p + 18);
    const t = Math.min(1, Math.max(0, (h - 70) / 45));
    buf.writeUInt16LE(Math.round((70 + 170 * t) * 257), p + 20);
    buf.writeUInt16LE(Math.round((200 - 110 * t) * 257), p + 22);
    buf.writeUInt16LE(Math.round((250 - 160 * t) * 257), p + 24);
    minX = Math.min(minX, lon);
    maxX = Math.max(maxX, lon);
    minY = Math.min(minY, lat);
    maxY = Math.max(maxY, lat);
    minZ = Math.min(minZ, h);
    maxZ = Math.max(maxZ, h);
  }
  buf.writeDoubleLE(maxX, 179);
  buf.writeDoubleLE(minX, 187);
  buf.writeDoubleLE(maxY, 195);
  buf.writeDoubleLE(minY, 203);
  buf.writeDoubleLE(maxZ, 211);
  buf.writeDoubleLE(minZ, 219);
  return buf;
}

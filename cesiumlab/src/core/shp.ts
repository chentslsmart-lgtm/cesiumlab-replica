// Shapefile（.shp 点/多点/面取质心）+ dBASE（.dbf）属性解析
export interface ShpFeature {
  x: number;
  y: number;
  z: number;
  /** 原始几何类型：point / multipoint / polygon-centroid */
  kind: "point" | "multipoint" | "polygon-centroid";
  /** 面要素的环（首环为外环，其余为内环/洞） */
  rings?: Array<Array<[number, number]>>;
}

export interface ParsedShp {
  shapeType: number;
  features: ShpFeature[];
}

function ringCentroid(pts: Array<[number, number]>): [number, number] {
  // 面积加权质心；退化环退回算术平均
  let area = 0, cx = 0, cy = 0;
  for (let i = 0; i < pts.length; i++) {
    const [x0, y0] = pts[i]!;
    const [x1, y1] = pts[(i + 1) % pts.length]!;
    const f = x0 * y1 - x1 * y0;
    area += f;
    cx += (x0 + x1) * f;
    cy += (y0 + y1) * f;
  }
  if (Math.abs(area) < 1e-12) {
    let sx = 0, sy = 0;
    for (const [x, y] of pts) {
      sx += x;
      sy += y;
    }
    return [sx / pts.length, sy / pts.length];
  }
  return [cx / (3 * area), cy / (3 * area)];
}

export function parseShp(buf: Buffer): ParsedShp {
  if (buf.length < 100 || buf.readInt32BE(0) !== 9994) throw new Error("不是合法的 Shapefile（文件码不是 9994）");
  const fileShapeType = buf.readInt32LE(32);
  const features: ShpFeature[] = [];
  let offset = 100;
  while (offset + 8 <= buf.length) {
    const contentLenWords = buf.readInt32BE(offset + 4);
    const start = offset + 8;
    const contentLen = contentLenWords * 2;
    if (start + contentLen > buf.length || contentLen < 4) break;
    const shapeType = buf.readInt32LE(start);
    if (shapeType === 1 || shapeType === 21) {
      features.push({ x: buf.readDoubleLE(start + 4), y: buf.readDoubleLE(start + 12), z: 0, kind: "point" });
    } else if (shapeType === 11) {
      features.push({
        x: buf.readDoubleLE(start + 4),
        y: buf.readDoubleLE(start + 12),
        z: buf.readDoubleLE(start + 20),
        kind: "point",
      });
    } else if (shapeType === 8) {
      const numPoints = buf.readInt32LE(start + 36);
      for (let i = 0; i < numPoints; i++) {
        const p = start + 40 + i * 16;
        features.push({ x: buf.readDoubleLE(p), y: buf.readDoubleLE(p + 8), z: 0, kind: "multipoint" });
      }
    } else if (shapeType === 5 || shapeType === 15 || shapeType === 25) {
      const numParts = buf.readInt32LE(start + 36);
      const numPoints = buf.readInt32LE(start + 40);
      const parts: number[] = [];
      for (let i = 0; i < numParts; i++) parts.push(buf.readInt32LE(start + 44 + i * 4));
      const ptsStart = start + 44 + numParts * 4;
      const rings: Array<Array<[number, number]>> = [];
      for (let pi = 0; pi < numParts; pi++) {
        const from = parts[pi]!;
        const to = pi + 1 < numParts ? parts[pi + 1]! : numPoints;
        const ring: Array<[number, number]> = [];
        for (let i = from; i < to; i++) {
          const p = ptsStart + i * 16;
          ring.push([buf.readDoubleLE(p), buf.readDoubleLE(p + 8)]);
        }
        if (ring.length >= 3) rings.push(ring);
      }
      const [cx, cy] = rings.length > 0 ? ringCentroid(rings[0]!) : [0, 0];
      features.push({ x: cx, y: cy, z: 0, kind: "polygon-centroid", rings });
    }
    offset = start + contentLen;
  }
  return { shapeType: fileShapeType, features };
}

export interface DbfField {
  name: string;
  type: string;
  length: number;
  decimals: number;
}

export interface ParsedDbf {
  fields: DbfField[];
  records: Array<Record<string, string | number | null>>;
}

export function parseDbf(buf: Buffer): ParsedDbf {
  if (buf.length < 32) throw new Error("DBF 文件过短");
  const numRecords = buf.readUInt32LE(4);
  const headerLength = buf.readUInt16LE(8);
  const recordLength = buf.readUInt16LE(10);
  const fields: DbfField[] = [];
  let p = 32;
  while (p + 32 <= headerLength && buf[p] !== 0x0d) {
    let name = buf.toString("latin1", p, p + 11);
    const zero = name.indexOf("\0");
    if (zero >= 0) name = name.slice(0, zero);
    fields.push({
      name: name.trim(),
      type: String.fromCharCode(buf[p + 11]!),
      length: buf[p + 16]!,
      decimals: buf[p + 17]!,
    });
    p += 32;
  }
  const records: Array<Record<string, string | number | null>> = [];
  for (let r = 0; r < numRecords; r++) {
    const base = headerLength + r * recordLength;
    if (base + recordLength > buf.length) break;
    let q = base + 1; // 跳过删除标记
    const rec: Record<string, string | number | null> = {};
    for (const f of fields) {
      const raw = buf.toString("latin1", q, q + f.length).trim();
      q += f.length;
      if (f.type === "N" || f.type === "F") rec[f.name] = raw === "" ? null : Number(raw);
      else rec[f.name] = raw;
    }
    records.push(rec);
  }
  return { fields, records };
}

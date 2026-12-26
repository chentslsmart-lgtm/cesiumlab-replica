// 合成样例生成器（用于测试与 demo）：DEM/RGB GeoTIFF、LAS、OBJ+MTL、SHP+DBF
import { writeGeoTiff } from "./geotiff.js";
import type { BBox } from "./geo.js";

/** demo 区域：北京上空 116.0–116.5E, 39.7–40.2N */
export const DEMO_BBOX: BBox = [116.0, 39.7, 116.5, 40.2];

/** 平滑地形高度函数（米），DEM、点云、模型/实例落位共用 */
export function demoHeight(lon: number, lat: number): number {
  const x = (lon - 116.25) * 8;
  const y = (lat - 39.95) * 8;
  const ridge = 60 * Math.exp(-(x * x + y * y) / 1.2);
  const hills = 18 * Math.sin(x * 1.3) * Math.cos(y * 1.1) + 8 * Math.sin(x * 3.1 + 1.0) * Math.cos(y * 2.7);
  return 120 + ridge + hills;
}

export interface DemOptions {
  width?: number;
  height?: number;
  bbox?: BBox;
}

/** 生成单波段 float32 DEM GeoTIFF */
export function makeDemTiff(opts: DemOptions = {}): Buffer {
  const width = opts.width ?? 129;
  const height = opts.height ?? 129;
  const [west, south, east, north] = opts.bbox ?? DEMO_BBOX;
  const data = new Float32Array(width * height);
  for (let j = 0; j < height; j++) {
    const lat = north - ((j + 0.5) / height) * (north - south);
    for (let i = 0; i < width; i++) {
      const lon = west + ((i + 0.5) / width) * (east - west);
      data[j * width + i] = demoHeight(lon, lat);
    }
  }
  return writeGeoTiff({ width, height, samplesPerPixel: 1, data, bbox: [west, south, east, north], epsg: 4326 });
}

export interface ImageryOptions {
  width?: number;
  height?: number;
  bbox?: BBox;
  /** true 时生成 RGBA（圆形岛屿外透明），false 时 RGB */
  alpha?: boolean;
}

/** 生成演示影像 GeoTIFF：圆形岛屿 + 湖泊 + 网格纹理，岛屿外透明 */
export function makeImageryTiff(opts: ImageryOptions = {}): Buffer {
  const width = opts.width ?? 256;
  const height = opts.height ?? 256;
  const [west, south, east, north] = opts.bbox ?? DEMO_BBOX;
  const useAlpha = opts.alpha ?? true;
  const spp = useAlpha ? 4 : 3;
  const data = new Uint8Array(width * height * spp);
  const cx = (west + east) / 2;
  const cy = (south + north) / 2;
  const rx = (east - west) / 2;
  const ry = (north - south) / 2;
  for (let j = 0; j < height; j++) {
    const lat = north - ((j + 0.5) / height) * (north - south);
    for (let i = 0; i < width; i++) {
      const lon = west + ((i + 0.5) / width) * (east - west);
      const dx = (lon - cx) / rx;
      const dy = (lat - cy) / ry;
      const r = Math.hypot(dx, dy);
      const o = (j * width + i) * spp;
      if (useAlpha && r > 0.98) {
        data[o] = 0;
        data[o + 1] = 0;
        data[o + 2] = 0;
        data[o + 3] = 0;
        continue;
      }
      const t = Math.min(1, Math.max(0, (demoHeight(lon, lat) - 40) / 170));
      let cr = 96 + 110 * t;
      let cg = 150 + 40 * (1 - t) - 30 * t;
      let cb = 70 + 30 * (1 - t);
      // 网格纹理（便于观察瓦片接缝）
      const grid = (Math.floor((lon - west) / ((east - west) / 16)) + Math.floor((lat - south) / ((north - south) / 16))) % 2;
      if (grid === 0) {
        cr += 12;
        cg += 12;
        cb += 8;
      }
      // 湖泊
      const lake = Math.hypot(dx + 0.3, dy - 0.18);
      if (lake < 0.14) {
        cr = 40;
        cg = 110;
        cb = 190;
      }
      // 雪顶
      if (r < 0.1) {
        cr = 235;
        cg = 238;
        cb = 242;
      }
      data[o] = Math.max(0, Math.min(255, Math.round(cr)));
      data[o + 1] = Math.max(0, Math.min(255, Math.round(cg)));
      data[o + 2] = Math.max(0, Math.min(255, Math.round(cb)));
      if (useAlpha) data[o + 3] = 255;
    }
  }
  return writeGeoTiff({ width, height, samplesPerPixel: spp as 3 | 4, data, bbox: [west, south, east, north], epsg: 4326 });
}

export interface LasOptions {
  count?: number;
  /** 中心经纬度与半径（度） */
  centerLon?: number;
  centerLat?: number;
  radiusLon?: number;
  radiusLat?: number;
  seed?: number;
}

/** 生成 LAS 1.2 点格式 2（含 RGB）的点云：覆盖山体的穹顶点云 */
export function makeLas(opts: LasOptions = {}): Buffer {
  const count = opts.count ?? 20000;
  const cx = opts.centerLon ?? 116.25;
  const cy = opts.centerLat ?? 39.95;
  const rx = opts.radiusLon ?? 0.09;
  const ry = opts.radiusLat ?? 0.08;
  const recordLength = 26;
  const headerSize = 227;
  const buf = Buffer.alloc(headerSize + count * recordLength);
  buf.write("LASF", 0, "ascii");
  buf.writeUInt8(1, 24); // version 1.2
  buf.writeUInt8(2, 25);
  buf.write("cesiumlab-replica", 26, "ascii");
  buf.write("cesiumlab-replica fixtures", 58, "ascii");
  buf.writeUInt16LE(headerSize, 94);
  buf.writeUInt32LE(headerSize, 96);
  buf.writeUInt8(2, 104); // point format 2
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
  const seed = opts.seed ?? 1;
  let rnd = seed >>> 0;
  const rand = (): number => {
    rnd = (rnd * 1664525 + 1013904223) >>> 0;
    return rnd / 4294967296;
  };
  for (let i = 0; i < count; i++) {
    const rad = Math.sqrt((i + 0.5) / count);
    const ang = i * golden;
    const lon = cx + rad * rx * Math.cos(ang) + (rand() - 0.5) * 0.0006;
    const lat = cy + rad * ry * Math.sin(ang) + (rand() - 0.5) * 0.0006;
    const z = demoHeight(lon, lat) + 6 + 22 * rad + (rand() - 0.5) * 2;
    const p = headerSize + i * recordLength;
    buf.writeInt32LE(Math.round((lon - offset[0]!) / scale[0]!), p);
    buf.writeInt32LE(Math.round((lat - offset[1]!) / scale[1]!), p + 4);
    buf.writeInt32LE(Math.round((z - offset[2]!) / scale[2]!), p + 8);
    buf.writeUInt16LE(0, p + 12); // intensity
    buf.writeUInt8(0, p + 14);
    buf.writeUInt8(1, p + 15); // classification
    buf.writeInt8(0, p + 16);
    buf.writeUInt8(0, p + 17);
    buf.writeUInt16LE(0, p + 18);
    const t = Math.min(1, Math.max(0, (z - 60) / 150));
    buf.writeUInt16LE(Math.round((60 + 180 * t) * 257), p + 20);
    buf.writeUInt16LE(Math.round((210 - 120 * t) * 257), p + 22);
    buf.writeUInt16LE(Math.round((250 - 170 * t) * 257), p + 24);
    minX = Math.min(minX, lon);
    maxX = Math.max(maxX, lon);
    minY = Math.min(minY, lat);
    maxY = Math.max(maxY, lat);
    minZ = Math.min(minZ, z);
    maxZ = Math.max(maxZ, z);
  }
  buf.writeDoubleLE(maxX, 179);
  buf.writeDoubleLE(minX, 187);
  buf.writeDoubleLE(maxY, 195);
  buf.writeDoubleLE(minY, 203);
  buf.writeDoubleLE(maxZ, 211);
  buf.writeDoubleLE(minZ, 219);
  return buf;
}

/** 生成带材质的 OBJ 小屋（墙体 + 四坡屋顶），Y 向上，单位米 */
export function makeObjHouse(): { obj: string; mtl: string } {
  const obj = `# cesiumlab-replica demo house
mtllib house.mtl
o house
v -5 0 -4
v 5 0 -4
v 5 0 4
v -5 0 4
v -5 6 -4
v 5 6 -4
v 5 6 4
v -5 6 4
v 0 11 0
vt 0 0
vt 1 0
vt 1 1
vt 0 1
vn 0 0 1
vn 0 0 -1
vn 1 0 0
vn -1 0 0
vn 0 1 0
usemtl wall
f 1/1/2 2/2/2 6/3/2 5/4/2
f 3/1/1 4/2/1 8/3/1 7/4/1
f 2/1/3 3/2/3 7/3/3 6/4/3
f 4/1/4 1/2/4 5/3/4 8/4/4
usemtl roof
f 5/1/5 6/2/5 9/3/5
f 6/1/5 7/2/5 9/3/5
f 7/1/5 8/2/5 9/3/5
f 8/1/5 5/2/5 9/3/5
`;
  const mtl = `newmtl wall
Kd 0.86 0.82 0.72
newmtl roof
Kd 0.62 0.22 0.18
`;
  return { obj, mtl };
}

/** 生成 Shapefile 点图层（shapeType=1） */
export function makeShpPoints(points: Array<{ x: number; y: number }>): Buffer {
  const records: Buffer[] = [];
  for (let i = 0; i < points.length; i++) {
    const content = Buffer.alloc(20);
    content.writeInt32LE(1, 0);
    content.writeDoubleLE(points[i]!.x, 4);
    content.writeDoubleLE(points[i]!.y, 12);
    const recHeader = Buffer.alloc(8);
    recHeader.writeInt32BE(i + 1, 0);
    recHeader.writeInt32BE(10, 4); // 20 bytes = 10 words
    records.push(recHeader, content);
  }
  const header = Buffer.alloc(100);
  header.writeInt32BE(9994, 0);
  const totalBytes = 100 + records.reduce((s, b) => s + b.length, 0);
  header.writeInt32BE(Math.floor(totalBytes / 2), 24);
  header.writeInt32LE(1000, 28);
  header.writeInt32LE(1, 32);
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  header.writeDoubleLE(Math.min(...xs), 36);
  header.writeDoubleLE(Math.min(...ys), 44);
  header.writeDoubleLE(Math.max(...xs), 52);
  header.writeDoubleLE(Math.max(...ys), 60);
  return Buffer.concat([header, ...records]);
}

export interface DbfFieldDef {
  name: string;
  type: "C" | "N" | "F";
  length: number;
  decimals?: number;
}

/** 生成 dBASE III（.dbf）文件 */
export function makeDbf(fields: DbfFieldDef[], records: Array<Record<string, string | number>>): Buffer {
  const headerLength = 32 + fields.length * 32 + 1;
  const recordLength = 1 + fields.reduce((s, f) => s + f.length, 0);
  const header = Buffer.alloc(headerLength);
  header.writeUInt8(0x03, 0);
  header.writeUInt8(126, 1);
  header.writeUInt8(12, 2);
  header.writeUInt8(26, 3);
  header.writeUInt32LE(records.length, 4);
  header.writeUInt16LE(headerLength, 8);
  header.writeUInt16LE(recordLength, 10);
  fields.forEach((f, i) => {
    const p = 32 + i * 32;
    header.write(f.name.slice(0, 10), p, "latin1");
    header.write(f.type, p + 11, "latin1");
    header.writeUInt8(f.length, p + 16);
    header.writeUInt8(f.decimals ?? 0, p + 17);
  });
  header.writeUInt8(0x0d, headerLength - 1);
  const body: Buffer[] = [];
  for (const rec of records) {
    const row = Buffer.alloc(recordLength, 0x20);
    row[0] = 0x20;
    let q = 1;
    for (const f of fields) {
      const v = rec[f.name];
      const raw = v === undefined || v === null ? "" : String(v);
      if (f.type === "N" || f.type === "F") {
        row.write(raw.padStart(f.length, " ").slice(0, f.length), q, "latin1");
      } else {
        row.write(raw.padEnd(f.length, " ").slice(0, f.length), q, "latin1");
      }
      q += f.length;
    }
    body.push(row);
  }
  const eof = Buffer.from([0x1a]);
  return Buffer.concat([header, ...body, eof]);
}

/** 生成 Shapefile 面图层（shapeType=5）：每个要素为若干环（首环外环，闭合） */
export function makeShpPolygons(polygons: Array<{ rings: Array<Array<[number, number]>> }>): Buffer {
  const records: Buffer[] = [];
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  polygons.forEach((poly, idx) => {
    const parts: number[] = [];
    const pts: Array<[number, number]> = [];
    for (const ring of poly.rings) {
      parts.push(pts.length);
      for (const p of ring) {
        pts.push(p);
        minX = Math.min(minX, p[0]); maxX = Math.max(maxX, p[0]);
        minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]);
      }
    }
    const content = Buffer.alloc(44 + parts.length * 4 + pts.length * 16);
    let q = 0;
    content.writeInt32LE(5, q); q += 4;
    content.writeDoubleLE(minX, q); q += 8;
    content.writeDoubleLE(minY, q); q += 8;
    content.writeDoubleLE(maxX, q); q += 8;
    content.writeDoubleLE(maxY, q); q += 8;
    content.writeInt32LE(parts.length, q); q += 4;
    content.writeInt32LE(pts.length, q); q += 4;
    for (const p of parts) { content.writeInt32LE(p, q); q += 4; }
    for (const p of pts) { content.writeDoubleLE(p[0], q); content.writeDoubleLE(p[1], q + 8); q += 16; }
    const recHeader = Buffer.alloc(8);
    recHeader.writeInt32BE(idx + 1, 0);
    recHeader.writeInt32BE(content.length / 2, 4);
    records.push(recHeader, content);
  });
  const header = Buffer.alloc(100);
  header.writeInt32BE(9994, 0);
  const totalBytes = 100 + records.reduce((s, b) => s + b.length, 0);
  header.writeInt32BE(Math.floor(totalBytes / 2), 24);
  header.writeInt32LE(1000, 28);
  header.writeInt32LE(5, 32);
  header.writeDoubleLE(minX, 36);
  header.writeDoubleLE(minY, 44);
  header.writeDoubleLE(maxX, 52);
  header.writeDoubleLE(maxY, 60);
  return Buffer.concat([header, ...records]);
}

/** 生成最小 IFC（STEP）样例：两个 IFC 拉伸体（IFCCARTESIANPOINT + IFCPOLYLOOP + IFCARBITRARYCLOSEDPROFILEDEF + IFCEXTRUDEDAREASOLID + IFCCOLUMN） */
export function makeIfcSample(): string {
  return `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');
FILE_NAME('sample.ifc','2026-01-01T00:00:00',('cesiumlab-replica'),(''),'cesiumlab-replica','cesiumlab-replica','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCCARTESIANPOINT((0.,0.,0.));
#2=IFCCARTESIANPOINT((10.,0.,0.));
#3=IFCCARTESIANPOINT((10.,8.,0.));
#4=IFCCARTESIANPOINT((0.,8.,0.));
#5=IFCPOLYLOOP((#1,#2,#3,#4));
#6=IFCFACEOUTERBOUND(#5,.T.);
#7=IFCFACE((#6));
#8=IFCCARTESIANPOINT((20.,0.,0.));
#9=IFCCARTESIANPOINT((26.,0.,0.));
#10=IFCCARTESIANPOINT((26.,6.,0.));
#11=IFCCARTESIANPOINT((20.,6.,0.));
#12=IFCPOLYLOOP((#8,#9,#10,#11));
#13=IFCFACEOUTERBOUND(#12,.T.);
#14=IFCFACE((#13));
#15=IFCCARTESIANPOINT((0.,20.,0.));
#16=IFCCARTESIANPOINT((12.,20.,0.));
#17=IFCCARTESIANPOINT((12.,28.,0.));
#18=IFCCARTESIANPOINT((0.,28.,0.));
#19=IFCPOLYLOOP((#15,#16,#17,#18));
#20=IFCFACEOUTERBOUND(#19,.T.);
#21=IFCFACE((#20));
#22=IFCSURFACESTYLE('wall',.POSITIVE_LENGTH_MEASURE(1.0),#23);
#23=IFCSURFACESTYLERENDERING(#24,$,$,$,$,$,$,$,.NOTDEFINED.);
#24=IFCCOLOURRGB($,0.8,0.35,0.25);
#25=IFCCLOSEDSHELL((#7,#14,#21));
#26=IFCFACETEDBREP(#25);
#27=IFCPRODUCTDEFINITIONSHAPE($,$,(#28));
#28=IFCSHAPEREPRESENTATION(#29,'Body','Brep',(#26));
#29=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,#30,$);
#30=IFCAXIS2PLACEMENT3D(#31,$,$);
#31=IFCCARTESIANPOINT((0.,0.,0.));
#32=IFCBUILDINGELEMENTPROXY('B1',$,'BlockA',$,$,#33,#27,$,$);
#33=IFCLOCALPLACEMENT($,#30);
ENDSEC;
END-ISO-10303-21;
`;
}

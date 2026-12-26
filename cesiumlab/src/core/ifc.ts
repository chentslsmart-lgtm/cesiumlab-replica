// 最小 IFC（STEP / IFC4）解析：IFCFACETEDBREP + IFCCLOSEDSHELL + IFCFACE + IFCPOLYLOOP + IFCCARTESIANPOINT
// 支持 IFC 拉伸体/BREP 的多边形面（扇形三角化），按 IFC 坐标系（X 东、Y 北、Z 上）定位到测站
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { enuBasis, enuToEcefOffset, lonLatToEcef } from "./geo.js";
import { buildGlb } from "./gltf.js";
import { encodeB3dm } from "./b3dm.js";
import { boxFromMinMax, type Tileset } from "./tileset.js";

export interface IfcOptions {
  lon: number;
  lat: number;
  height?: number;
  name?: string;
  tilesVersion?: "1.0" | "1.1";
}

export interface IfcResult {
  name: string;
  faces: number;
  vertices: number;
  triangles: number;
  color: [number, number, number];
  origin: { lon: number; lat: number; height: number; ecef: [number, number, number] };
}

type StepValue = number | string | null | StepValue[];

/** 解析 STEP 实体参数列表（支持嵌套括号、字符串、枚举、$、*、#引用） */
export function parseStepArgs(src: string): StepValue[] {
  let i = 0;
  const ws = (): void => {
    while (i < src.length && /\s/.test(src[i]!)) i++;
  };
  const parseValue = (): StepValue => {
    ws();
    const ch = src[i];
    if (ch === "(") {
      i++;
      const arr: StepValue[] = [];
      ws();
      if (src[i] === ")") {
        i++;
        return arr;
      }
      for (;;) {
        arr.push(parseValue());
        ws();
        if (src[i] === ",") {
          i++;
          continue;
        }
        if (src[i] === ")") {
          i++;
          return arr;
        }
        if (i >= src.length) break;
        i++;
      }
      return arr;
    }
    if (ch === "'") {
      i++;
      let s = "";
      while (i < src.length) {
        if (src[i] === "'" && src[i + 1] === "'") {
          s += "'";
          i += 2;
          continue;
        }
        if (src[i] === "'") {
          i++;
          break;
        }
        s += src[i];
        i++;
      }
      return s;
    }
    if (ch === "#") {
      i++;
      let s = "#";
      while (i < src.length && /[0-9]/.test(src[i]!)) s += src[i++];
      return s;
    }
    let tok = "";
    while (i < src.length && !/[\s,()]/.test(src[i]!)) tok += src[i++];
    if (tok === "$" || tok === "*") return null;
    if (/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(tok)) return Number(tok);
    return tok; // 枚举 .T. / 类型名等
  };
  return parseValue() as StepValue[];
}

export interface IfcEntity {
  type: string;
  args: StepValue[];
}

/** 解析 IFC DATA 段为实体表 */
export function parseIfc(text: string): Map<number, IfcEntity> {
  const entities = new Map<number, IfcEntity>();
  const dataStart = text.indexOf("DATA;");
  const dataEnd = text.indexOf("ENDSEC;", dataStart >= 0 ? dataStart : 0);
  const body = dataStart >= 0 ? text.slice(dataStart + 5, dataEnd > 0 ? dataEnd : undefined) : text;
  const re = /#(\d+)\s*=\s*([A-Z0-9_]+)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const id = Number(m[1]);
    const type = m[2]!;
    // 找到匹配的右括号
    let depth = 1;
    let j = m.index + m[0].length;
    let inStr = false;
    for (; j < body.length && depth > 0; j++) {
      const c = body[j]!;
      if (c === "'") inStr = !inStr;
      else if (!inStr && c === "(") depth++;
      else if (!inStr && c === ")") depth--;
    }
    const argSrc = body.slice(m.index + m[0].length, j - 1);
    entities.set(id, { type, args: parseStepArgs(`(${argSrc})`) as StepValue[] });
  }
  return entities;
}

const refId = (v: StepValue): number | null => (typeof v === "string" && v.startsWith("#") ? Number(v.slice(1)) : null);

/** 提取 IFC BREP 面 → 顶点/三角形（IFC 局部坐标 X 东 Y 北 Z 上） */
export function extractIfcGeometry(entities: Map<number, IfcEntity>): {
  faces: Array<{ loop: Array<[number, number, number]> }>;
  color: [number, number, number];
} {
  const faces: Array<{ loop: Array<[number, number, number]> }> = [];
  const point = (id: number): [number, number, number] => {
    const e = entities.get(id);
    if (!e || e.type !== "IFCCARTESIANPOINT") throw new Error(`IFC 实体 #${id} 不是 IFCCARTESIANPOINT`);
    const c = e.args[0] as number[];
    return [Number(c[0] ?? 0), Number(c[1] ?? 0), Number(c[2] ?? 0)];
  };
  const faceIds: number[] = [];
  for (const [id, e] of entities) {
    if (e.type === "IFCFACE") {
      faceIds.push(id);
    } else if (e.type === "IFCCLOSEDSHELL" || e.type === "IFCOPENSHELL") {
      const list = (e.args[0] as StepValue[]).map(refId).filter((x): x is number => x !== null);
      for (const fid of list) if (!faceIds.includes(fid)) faceIds.push(fid);
    } else if (e.type === "IFCFACETEDBREP") {
      const shell = refId(e.args[0]!);
      const sh = shell !== null ? entities.get(shell) : undefined;
      if (sh && Array.isArray(sh.args[0])) {
        for (const fid of (sh.args[0] as StepValue[]).map(refId)) {
          if (fid !== null && !faceIds.includes(fid)) faceIds.push(fid);
        }
      }
    }
  }
  for (const fid of faceIds) {
    const face = entities.get(fid);
    if (!face) continue;
    const bounds = (face.args[0] as StepValue[]).map(refId).filter((x): x is number => x !== null);
    for (const bid of bounds) {
      const bound = entities.get(bid);
      if (!bound) continue;
      // IFCFACEOUTERBOUND(#loop, .T.) / IFCFACEBOUND
      let loopId = refId(bound.args[0]!);
      let loop = loopId !== null ? entities.get(loopId) : undefined;
      if (loop && (loop.type === "IFCEDGELOOP" || loop.type === "IFCVERTEXLOOP")) continue; // 非多边形环暂不支持
      if (!loop) continue;
      let pointRefs: StepValue[] | null = null;
      if (loop.type === "IFCPOLYLOOP") pointRefs = loop.args[0] as StepValue[];
      else if (loop.type === "IFCINDEXEDPOLYCURVE") {
        const pts = entities.get(refId(loop.args[0]!) ?? -1);
        const coordList = pts ? (pts.args[1] as StepValue[]) : null;
        const idxList = (loop.args[1] as StepValue[] | null)?.[0] as StepValue[] | undefined;
        if (coordList) {
          const ids = (idxList && idxList.length ? idxList : coordList.map((_, k) => k + 1)) as number[];
          const ptsOut: Array<[number, number, number]> = [];
          for (const k of ids) {
            const c = coordList[Number(k) - 1] as StepValue[];
            if (c) ptsOut.push([Number(c[0] ?? 0), Number(c[1] ?? 0), Number(c[2] ?? 0)]);
          }
          if (ptsOut.length >= 3) faces.push({ loop: ptsOut });
        }
        continue;
      }
      if (!pointRefs) continue;
      const loopPts: Array<[number, number, number]> = [];
      for (const pr of pointRefs) {
        const pid = refId(pr);
        if (pid !== null) loopPts.push(point(pid));
      }
      if (loopPts.length >= 3) faces.push({ loop: loopPts });
    }
  }
  // 颜色：取第一个 IFCCOLOURRGB
  let color: [number, number, number] = [0.78, 0.8, 0.84];
  for (const e of entities.values()) {
    if (e.type === "IFCCOLOURRGB") {
      color = [Number(e.args[1] ?? 0.8), Number(e.args[2] ?? 0.8), Number(e.args[3] ?? 0.8)];
      break;
    }
  }
  return { faces, color };
}

/** IFC → b3dm（或 3D Tiles 1.1 GLB）+ tileset.json，定位到指定经纬度 */
export async function sliceIfc(ifcPath: string, outDir: string, opts: IfcOptions): Promise<IfcResult> {
  const text = await readFile(ifcPath, "utf8");
  if (!/ISO-10303-21/.test(text)) throw new Error("不是合法的 IFC/STEP 文件（缺少 ISO-10303-21 头）");
  const entities = parseIfc(text);
  if (entities.size === 0) throw new Error("IFC 文件中没有实体（DATA 段为空）");
  const { faces, color } = extractIfcGeometry(entities);
  if (faces.length === 0) throw new Error("IFC 文件中没有可用的面几何（IFCFACE / IFCPOLYLOOP）");
  const height = opts.height ?? 0;
  const name = opts.name ?? "ifc";
  const tilesVersion = opts.tilesVersion ?? "1.0";
  const basis = enuBasis(opts.lon, opts.lat);
  const originEcef = lonLatToEcef(opts.lon, opts.lat, height);

  const positions: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const toRel = (p: [number, number, number]): [number, number, number] => enuToEcefOffset(p[0], p[1], p[2], basis);
  for (const face of faces) {
    const base = positions.length / 3;
    for (const p of face.loop) {
      const r = toRel(p);
      positions.push(r[0], r[1], r[2]);
      normals.push(0, 0, 0);
    }
    // 扇形三角化 + 面法线
    const p0 = face.loop[0]!;
    for (let i = 1; i + 1 < face.loop.length; i++) {
      const a = toRel(face.loop[i]!);
      const b = toRel(face.loop[i + 1]!);
      const c = toRel(p0);
      indices.push(base, base + i, base + i + 1);
      // 法线 = (a-c) × (b-c)
      const ux = a[0] - c[0], uy = a[1] - c[1], uz = a[2] - c[2];
      const vx = b[0] - c[0], vy = b[1] - c[1], vz = b[2] - c[2];
      let nx = uy * vz - uz * vy;
      let ny = uz * vx - ux * vz;
      let nz = ux * vy - uy * vx;
      const len = Math.hypot(nx, ny, nz) || 1;
      nx /= len; ny /= len; nz /= len;
      for (const vi of [base, base + i, base + i + 1]) {
        normals[vi * 3] = nx;
        normals[vi * 3 + 1] = ny;
        normals[vi * 3 + 2] = nz;
      }
    }
  }

  const glb = buildGlb(
    [{ positions: new Float32Array(positions), normals: new Float32Array(normals), indices: new Uint32Array(indices), material: "ifc" }],
    new Map([["ifc", { name: "ifc", baseColorFactor: [color[0], color[1], color[2], 1] as [number, number, number, number] }]]),
  );

  const min: [number, number, number] = [Infinity, Infinity, Infinity];
  const max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < positions.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = positions[i + k]! + originEcef[k]!;
      min[k] = Math.min(min[k]!, v);
      max[k] = Math.max(max[k]!, v);
    }
  }
  const diag = Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]);
  await mkdir(outDir, { recursive: true });
  let tileset: Tileset;
  if (tilesVersion === "1.1") {
    await writeFile(join(outDir, `${name}.glb`), glb);
    tileset = {
      asset: { version: "1.1", generator: "cesiumlab-replica" },
      geometricError: diag,
      root: { boundingVolume: { box: boxFromMinMax(min, max) }, geometricError: 0, refine: "ADD", content: { uri: `${name}.glb` } },
    };
  } else {
    await writeFile(join(outDir, `${name}.b3dm`), encodeB3dm(glb, originEcef));
    tileset = {
      asset: { version: "1.0", generator: "cesiumlab-replica" },
      geometricError: diag,
      root: { boundingVolume: { box: boxFromMinMax(min, max) }, geometricError: 0, refine: "ADD", content: { uri: `${name}.b3dm` } },
    };
  }
  await writeFile(join(outDir, "tileset.json"), JSON.stringify(tileset, null, 2));
  return {
    name,
    faces: faces.length,
    vertices: positions.length / 3,
    triangles: indices.length / 3,
    color,
    origin: { lon: opts.lon, lat: opts.lat, height, ecef: originEcef },
  };
}

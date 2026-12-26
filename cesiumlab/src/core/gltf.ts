// 极简 glTF 2.0 / GLB 构建器（仅几何 + PBR 基色，无贴图）
export interface GltfPrimitiveInput {
  positions: Float32Array; // xyz
  normals?: Float32Array; // xyz
  uvs?: Float32Array; // uv
  indices: Uint32Array;
  /** 材质名（对应 materials 映射） */
  material?: string;
  /** 3D Tiles b3dm 批处理 ID（每顶点一个 float，写出 _BATCHID） */
  batchIds?: Float32Array;
}

export interface GltfMaterialInput {
  name?: string;
  baseColorFactor: [number, number, number, number];
}

function pad4(n: number): number {
  return (n + 3) & ~3;
}

/** 构建 GLB（glTF 2.0 二进制） */
export function buildGlb(primitives: GltfPrimitiveInput[], materials: Map<string, GltfMaterialInput>): Buffer {
  const chunks: Buffer[] = [];
  let offset = 0;
  const bufferViews: Array<Record<string, number>> = [];
  const accessors: Array<Record<string, unknown>> = [];
  const addView = (data: Buffer, target?: number): number => {
    const start = offset;
    chunks.push(data);
    offset += data.length;
    const padLen = pad4(offset) - offset;
    if (padLen > 0) {
      chunks.push(Buffer.alloc(padLen));
      offset += padLen;
    }
    const view: Record<string, number> = { buffer: 0, byteOffset: start, byteLength: data.length };
    if (target !== undefined) view.target = target;
    bufferViews.push(view);
    return bufferViews.length - 1;
  };
  const asBuffer = (arr: Float32Array | Uint32Array): Buffer => Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);

  const materialNames: string[] = [];
  const materialIndex = new Map<string, number>();
  const gltfMaterials: Array<Record<string, unknown>> = [];
  const getMaterial = (name: string): number => {
    let idx = materialIndex.get(name);
    if (idx !== undefined) return idx;
    const def = materials.get(name);
    idx = gltfMaterials.length;
    materialIndex.set(name, idx);
    materialNames.push(name);
    gltfMaterials.push({
      name,
      pbrMetallicRoughness: {
        baseColorFactor: def?.baseColorFactor ?? [0.75, 0.75, 0.78, 1],
        metallicFactor: 0,
        roughnessFactor: 0.9,
      },
    });
    return idx;
  };

  const hasAnyUv = primitives.some((p) => p.uvs && p.uvs.length > 0);
  const allHaveUv = primitives.every((p) => p.uvs && p.uvs.length > 0);

  const gltfPrimitives = primitives.map((p) => {
    const attributes: Record<string, number> = {};
    // POSITION
    let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < p.positions.length; i += 3) {
      const x = p.positions[i]!, y = p.positions[i + 1]!, z = p.positions[i + 2]!;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      if (z < minZ) minZ = z;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      if (z > maxZ) maxZ = z;
    }
    const posView = addView(asBuffer(p.positions), 34962);
    accessors.push({
      bufferView: posView,
      componentType: 5126,
      count: p.positions.length / 3,
      type: "VEC3",
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    });
    attributes.POSITION = accessors.length - 1;

    if (p.normals && p.normals.length > 0) {
      const nView = addView(asBuffer(p.normals), 34962);
      accessors.push({ bufferView: nView, componentType: 5126, count: p.normals.length / 3, type: "VEC3" });
      attributes.NORMAL = accessors.length - 1;
    }
    if (allHaveUv && p.uvs && p.uvs.length > 0) {
      const uvView = addView(asBuffer(p.uvs), 34962);
      accessors.push({ bufferView: uvView, componentType: 5126, count: p.uvs.length / 2, type: "VEC2" });
      attributes.TEXCOORD_0 = accessors.length - 1;
    }
    if (p.batchIds && p.batchIds.length > 0) {
      const bView = addView(asBuffer(p.batchIds), 34962);
      accessors.push({ bufferView: bView, componentType: 5126, count: p.batchIds.length, type: "SCALAR" });
      attributes._BATCHID = accessors.length - 1;
    }
    const idxView = addView(asBuffer(p.indices), 34963);
    accessors.push({ bufferView: idxView, componentType: 5125, count: p.indices.length, type: "SCALAR" });
    const primitive: Record<string, unknown> = {
      attributes,
      indices: accessors.length - 1,
      mode: 4,
      material: getMaterial(p.material ?? "default"),
    };
    return primitive;
  });

  const binLen = offset;
  const gltf: Record<string, unknown> = {
    asset: { version: "2.0", generator: "cesiumlab-replica" },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0 }],
    meshes: [{ primitives: gltfPrimitives }],
    materials: gltfMaterials,
    accessors,
    bufferViews,
    buffers: [{ byteLength: binLen }],
  };
  void hasAnyUv;
  void materialNames;

  let jsonStr = JSON.stringify(gltf);
  while (Buffer.byteLength(jsonStr) % 4 !== 0) jsonStr += " ";
  const jsonBuf = Buffer.from(jsonStr, "utf8");
  const binBuf = Buffer.concat(chunks);
  const binPadded = Buffer.alloc(pad4(binBuf.length));
  binBuf.copy(binPadded);

  const total = 12 + 8 + jsonBuf.length + 8 + binPadded.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0); // "glTF"
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonBuf.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16); // "JSON"
  jsonBuf.copy(out, 20);
  out.writeUInt32LE(binPadded.length, 20 + jsonBuf.length);
  out.writeUInt32LE(0x004e4942, 24 + jsonBuf.length); // "BIN\0"
  binPadded.copy(out, 28 + jsonBuf.length);
  return out;
}

export interface GlbInfo {
  magic: string;
  version: number;
  length: number;
  json: Record<string, unknown>;
  binLength: number;
}

/** 解析 GLB 头与 JSON 块（用于 inspect / 测试） */
export function parseGlb(buf: Buffer): GlbInfo {
  if (buf.length < 20 || buf.readUInt32LE(0) !== 0x46546c67) throw new Error("不是合法的 GLB 文件");
  const version = buf.readUInt32LE(4);
  const length = buf.readUInt32LE(8);
  const jsonLen = buf.readUInt32LE(12);
  const jsonType = buf.readUInt32LE(16);
  if (jsonType !== 0x4e4f534a) throw new Error("GLB 首个 chunk 不是 JSON");
  if (20 + jsonLen > buf.length) throw new Error("GLB JSON chunk 截断");
  const json = JSON.parse(buf.toString("utf8", 20, 20 + jsonLen).trim()) as Record<string, unknown>;
  let binLength = 0;
  const binStart = 20 + jsonLen;
  if (binStart + 8 <= buf.length) {
    binLength = buf.readUInt32LE(binStart);
  }
  return { magic: "glTF", version, length, json, binLength };
}

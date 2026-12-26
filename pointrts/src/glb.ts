// 点云 GLB 装配：glTF 2.0 POINTS 图元（POSITION + COLOR_0，unlit），节点平移 = 瓦片中心 ECEF
function pad4(n: number): number {
  return (n + 3) & ~3;
}

export interface PointsGlbInput {
  /** 相对瓦片中心的 ECEF 坐标（xyz） */
  positions: Float32Array;
  /** RGBA uint8（4 字节/点，normalized） */
  colors: Uint8Array;
  /** 瓦片中心 ECEF，写入节点 translation */
  center: [number, number, number];
}

/** 构建点云 GLB（3D Tiles 1.1 content） */
export function buildPointsGlb(input: PointsGlbInput): Buffer {
  const { positions, colors, center } = input;
  const count = positions.length / 3;
  if (colors.length !== count * 4) throw new Error(`COLOR_0 长度 ${colors.length} 与点数 ${count} 不符`);
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < positions.length; i += 3) {
    const x = positions[i]!, y = positions[i + 1]!, z = positions[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (count === 0) {
    minX = minY = minZ = maxX = maxY = maxZ = 0;
  }
  const posBuf = Buffer.from(positions.buffer, positions.byteOffset, positions.byteLength);
  const colBuf = Buffer.from(colors.buffer, colors.byteOffset, colors.byteLength);
  const posOffset = 0;
  const posPad = pad4(posBuf.length) - posBuf.length;
  const colOffset = posBuf.length + posPad;
  const colPad = pad4(colBuf.length) - colBuf.length;
  const binLen = colOffset + colBuf.length + colPad;
  const bin = Buffer.alloc(binLen);
  posBuf.copy(bin, posOffset);
  colBuf.copy(bin, colOffset);

  const gltf: Record<string, unknown> = {
    asset: { version: "2.0", generator: "pointrts-replica" },
    extensionsUsed: ["KHR_materials_unlit"],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, translation: [center[0], center[1], center[2]] }],
    meshes: [
      {
        primitives: [
          {
            attributes: { POSITION: 0, COLOR_0: 1 },
            mode: 0,
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 1 },
        extensions: { KHR_materials_unlit: {} },
      },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count, type: "VEC3", min: [minX, minY, minZ], max: [maxX, maxY, maxZ] },
      { bufferView: 1, componentType: 5121, normalized: true, count, type: "VEC4" },
    ],
    bufferViews: [
      { buffer: 0, byteOffset: posOffset, byteLength: posBuf.length, target: 34962 },
      { buffer: 0, byteOffset: colOffset, byteLength: colBuf.length, target: 34962 },
    ],
    buffers: [{ byteLength: binLen }],
  };
  let jsonStr = JSON.stringify(gltf);
  while (Buffer.byteLength(jsonStr) % 4 !== 0) jsonStr += " ";
  const jsonBuf = Buffer.from(jsonStr, "utf8");
  const total = 12 + 8 + jsonBuf.length + 8 + bin.length;
  const out = Buffer.alloc(total);
  out.writeUInt32LE(0x46546c67, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(total, 8);
  out.writeUInt32LE(jsonBuf.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  jsonBuf.copy(out, 20);
  out.writeUInt32LE(bin.length, 20 + jsonBuf.length);
  out.writeUInt32LE(0x004e4942, 24 + jsonBuf.length);
  bin.copy(out, 28 + jsonBuf.length);
  return out;
}

export interface DecodedPointsGlb {
  count: number;
  mode: number;
  positions: Float32Array;
  colors: Uint8Array;
  translation: [number, number, number];
}

/** 解析点云 GLB（测试 / inspect） */
export function decodePointsGlb(buf: Buffer): DecodedPointsGlb {
  if (buf.length < 28 || buf.readUInt32LE(0) !== 0x46546c67) throw new Error("不是合法的 GLB 文件");
  const jsonLen = buf.readUInt32LE(12);
  const json = JSON.parse(buf.toString("utf8", 20, 20 + jsonLen).trim()) as {
    nodes: Array<{ translation?: number[] }>;
    meshes: Array<{ primitives: Array<{ mode: number; attributes: { POSITION: number; COLOR_0: number } }> }>;
    accessors: Array<{ bufferView: number; count: number; componentType: number; type: string }>;
    bufferViews: Array<{ byteOffset: number; byteLength: number }>;
  };
  const binStart = 20 + jsonLen + 8;
  const prim = json.meshes[0]!.primitives[0]!;
  const posAcc = json.accessors[prim.attributes.POSITION]!;
  const colAcc = json.accessors[prim.attributes.COLOR_0]!;
  const posView = json.bufferViews[posAcc.bufferView]!;
  const colView = json.bufferViews[colAcc.bufferView]!;
  const positions = new Float32Array(posAcc.count * 3);
  for (let i = 0; i < posAcc.count * 3; i++) positions[i] = buf.readFloatLE(binStart + posView.byteOffset + i * 4);
  const colors = new Uint8Array(buf.subarray(binStart + colView.byteOffset, binStart + colView.byteOffset + colAcc.count * 4));
  const t = json.nodes[0]!.translation ?? [0, 0, 0];
  return { count: posAcc.count, mode: prim.mode, positions, colors, translation: [t[0]!, t[1]!, t[2]!] };
}

// b3dm（Batched 3D Model）封装与解析
import { parseGlb, type GlbInfo } from "./gltf.js";

/** 封装 b3dm：28 字节头 + Feature Table JSON（8 字节对齐）+ Batch Table JSON + 内嵌 GLB */
export function encodeB3dm(
  glb: Buffer,
  rtcCenter: [number, number, number],
  batchLength = 0,
  batchTable?: Record<string, unknown>,
): Buffer {
  let json = JSON.stringify({ BATCH_LENGTH: batchLength, RTC_CENTER: [rtcCenter[0], rtcCenter[1], rtcCenter[2]] });
  while ((28 + Buffer.byteLength(json)) % 8 !== 0) json += " ";
  const jsonBuf = Buffer.from(json, "utf8");
  let btJsonBuf = Buffer.alloc(0);
  if (batchTable && batchLength > 0) {
    let bt = JSON.stringify(batchTable);
    while ((28 + jsonBuf.length + Buffer.byteLength(bt)) % 8 !== 0) bt += " ";
    btJsonBuf = Buffer.from(bt, "utf8");
  }
  const header = Buffer.alloc(28);
  header.write("b3dm", 0, "ascii");
  header.writeUInt32LE(1, 4);
  header.writeUInt32LE(28 + jsonBuf.length + btJsonBuf.length + glb.length, 8);
  header.writeUInt32LE(jsonBuf.length, 12);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(btJsonBuf.length, 20);
  header.writeUInt32LE(0, 24);
  return Buffer.concat([header, jsonBuf, btJsonBuf, glb]);
}

export interface B3dmDecoded {
  version: number;
  byteLength: number;
  featureTableJson: Record<string, unknown>;
  rtcCenter: [number, number, number] | null;
  glbOffset: number;
  gltf: GlbInfo;
}

export function decodeB3dm(buf: Buffer): B3dmDecoded {
  if (buf.length < 28 || buf.toString("ascii", 0, 4) !== "b3dm") throw new Error("不是合法的 b3dm 文件");
  const version = buf.readUInt32LE(4);
  const byteLength = buf.readUInt32LE(8);
  const ftJsonLen = buf.readUInt32LE(12);
  const ftBinLen = buf.readUInt32LE(16);
  const btJsonLen = buf.readUInt32LE(20);
  const btBinLen = buf.readUInt32LE(24);
  if (byteLength > buf.length) throw new Error("b3dm byteLength 超出文件长度");
  if (28 + ftJsonLen > buf.length) throw new Error("b3dm Feature Table 截断");
  const featureTableJson = JSON.parse(buf.toString("utf8", 28, 28 + ftJsonLen).trim()) as Record<string, unknown>;
  const glbOffset = 28 + ftJsonLen + ftBinLen + btJsonLen + btBinLen;
  if (glbOffset % 8 !== 0) throw new Error(`b3dm 内 GLB 未按 8 字节对齐（offset=${glbOffset}）`);
  const gltf = parseGlb(buf.subarray(glbOffset, byteLength));
  return {
    version,
    byteLength,
    featureTableJson,
    rtcCenter: (featureTableJson.RTC_CENTER as [number, number, number] | undefined) ?? null,
    glbOffset,
    gltf,
  };
}

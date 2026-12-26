// 回读校验：解析 .terrain / .pnts / .b3dm / .i3dm 并输出结构摘要
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import { decodeQuantizedMesh } from "./terrain.js";
import { decodePnts } from "./pnts.js";
import { decodeB3dm } from "./b3dm.js";
import { decodeI3dm } from "./i3dm.js";
import { countTiles, type Tileset } from "./tileset.js";

export type InspectResult = Record<string, unknown>;

export async function inspectFile(path: string): Promise<InspectResult> {
  const buf = await readFile(path);
  if (path.endsWith(".terrain")) {
    const raw = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf) : buf;
    const mesh = decodeQuantizedMesh(raw);
    return {
      type: "quantized-mesh",
      file: path,
      gzip: buf[0] === 0x1f && buf[1] === 0x8b,
      bytes: buf.length,
      rawBytes: raw.length,
      vertexCount: mesh.vertexCount,
      triangleCount: mesh.indices.length / 3,
      minimumHeight: mesh.header.minimumHeight,
      maximumHeight: mesh.header.maximumHeight,
      boundingSphereRadius: mesh.header.boundingSphereRadius,
      edges: {
        west: mesh.edges.west.length,
        south: mesh.edges.south.length,
        east: mesh.edges.east.length,
        north: mesh.edges.north.length,
      },
      extensions: mesh.extensions.map((e) => e.id),
    };
  }
  if (path.endsWith(".pnts")) {
    const d = decodePnts(buf);
    return {
      type: "pnts",
      file: path,
      bytes: buf.length,
      pointsLength: d.pointsLength,
      rgb: d.rgbByteOffset !== null,
      rtcCenter: d.rtcCenter,
    };
  }
  if (path.endsWith(".b3dm")) {
    const d = decodeB3dm(buf);
    const meshes = (d.gltf.json.meshes as Array<{ primitives: unknown[] }>) ?? [];
    return {
      type: "b3dm",
      file: path,
      bytes: buf.length,
      version: d.version,
      rtcCenter: d.rtcCenter,
      gltfVersion: (d.gltf.json.asset as { version?: string })?.version,
      primitives: meshes.reduce((s, m) => s + m.primitives.length, 0),
    };
  }
  if (path.endsWith(".i3dm")) {
    const d = decodeI3dm(buf);
    return {
      type: "i3dm",
      file: path,
      bytes: buf.length,
      version: d.version,
      instancesLength: d.instancesLength,
      rtcCenter: d.rtcCenter,
      gltfVersion: (d.glbJson.asset as { version?: string })?.version,
    };
  }
  if (path.endsWith("tileset.json")) {
    const ts = JSON.parse(buf.toString("utf8")) as Tileset;
    return { type: "tileset", file: path, version: ts.asset?.version, tiles: countTiles(ts), geometricError: ts.geometricError };
  }
  if (path.endsWith("layer.json")) {
    const layer = JSON.parse(buf.toString("utf8")) as Record<string, unknown>;
    return {
      type: "layer",
      file: path,
      format: layer.format,
      scheme: layer.scheme,
      projection: layer.projection,
      maxzoom: layer.maxzoom,
      bounds: layer.bounds,
    };
  }
  return { type: "unknown", file: path, bytes: buf.length };
}

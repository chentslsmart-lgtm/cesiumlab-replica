import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { decodeQuantizedMesh, encodeQuantizedMesh, sliceTerrain, type LayerJson } from "../src/core/terrain.js";
import { DEMO_BBOX, demoHeight, makeDemTiff } from "../src/core/fixtures.js";
import { RasterSampler, readRaster } from "../src/core/raster.js";
import type { BBox } from "../src/core/geo.js";

test("quantized-mesh 编码/解码往返：顶点、索引、边、高度", () => {
  const grid = 17;
  const bounds: BBox = [116.0, 39.7, 116.2, 39.9];
  const heights = new Float32Array(grid * grid);
  for (let j = 0; j < grid; j++) {
    for (let i = 0; i < grid; i++) {
      heights[j * grid + i] = 30 + 10 * Math.sin(i * 0.5) * Math.cos(j * 0.3) + j * 0.2;
    }
  }
  const { buffer, header } = encodeQuantizedMesh(heights, grid, bounds);
  const mesh = decodeQuantizedMesh(buffer);

  assert.equal(mesh.vertexCount, grid * grid);
  assert.equal(mesh.indices.length, (grid - 1) * (grid - 1) * 2 * 3);
  assert.ok(mesh.indices.every((i) => i < grid * grid));
  assert.equal(header.minimumHeight, Math.min(...heights));
  assert.equal(header.maximumHeight, Math.max(...heights));
  assert.ok(header.boundingSphereRadius > 0);

  // 每条边 n 个顶点，且 u/v 落在边界上
  assert.equal(mesh.edges.west.length, grid);
  assert.equal(mesh.edges.south.length, grid);
  assert.equal(mesh.edges.east.length, grid);
  assert.equal(mesh.edges.north.length, grid);
  for (const idx of mesh.edges.west) assert.equal(mesh.u[idx], 0);
  for (const idx of mesh.edges.east) assert.equal(mesh.u[idx], 32767);
  for (const idx of mesh.edges.south) assert.equal(mesh.v[idx], 0);
  for (const idx of mesh.edges.north) assert.equal(mesh.v[idx], 32767);

  // 高度误差不超过 1 个量化步长
  const step = (header.maximumHeight - header.minimumHeight) / 32767;
  for (let j = 0; j < grid; j++) {
    for (let i = 0; i < grid; i++) {
      const wantU = Math.round((i / (grid - 1)) * 32767);
      const wantV = Math.round((j / (grid - 1)) * 32767);
      // 在解码结果中找到 (u,v) 对应顶点
      let found = -1;
      for (let k = 0; k < mesh.vertexCount; k++) {
        if (mesh.u[k] === wantU && mesh.v[k] === wantV) {
          found = k;
          break;
        }
      }
      assert.ok(found >= 0, `顶点 (${i},${j}) 存在`);
      const diff = Math.abs(mesh.heights[found]! - heights[j * grid + i]!);
      assert.ok(diff <= step + 1e-4, `高度误差 ${diff} <= 步长 ${step}`);
    }
  }
});

test("quantized-mesh 三角形绕向为逆时针（俯视）", () => {
  const grid = 5;
  const heights = new Float32Array(grid * grid).fill(100);
  const { buffer } = encodeQuantizedMesh(heights, grid, [0, 0, 1, 1]);
  const mesh = decodeQuantizedMesh(buffer);
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const [a, b, c] = [mesh.indices[t]!, mesh.indices[t + 1]!, mesh.indices[t + 2]!];
    const ux = mesh.u[b]! - mesh.u[a]!, uy = mesh.v[b]! - mesh.v[a]!;
    const vx = mesh.u[c]! - mesh.u[a]!, vy = mesh.v[c]! - mesh.v[a]!;
    const cross = ux * vy - uy * vx;
    assert.ok(cross > 0, `三角形 ${t / 3} 面积为正（逆时针）`);
  }
});

test("encodeQuantizedMesh 拒绝尺寸不匹配", () => {
  assert.throws(() => encodeQuantizedMesh(new Float32Array(10), 4, [0, 0, 1, 1]), /不符/);
});

test("sliceTerrain：生成 layer.json 与 gzip 瓦片，回读高度与 DEM 一致", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-terrain-"));
  try {
    const demPath = join(dir, "dem.tif");
    await writeFile(demPath, makeDemTiff({ width: 65, height: 65, bbox: DEMO_BBOX }));
    const out = join(dir, "terrain");
    const result = await sliceTerrain(demPath, out, { name: "t" });

    const layer = JSON.parse(await readFile(join(out, "layer.json"), "utf8")) as LayerJson;
    assert.equal(layer.format, "quantized-mesh-1.0");
    assert.equal(layer.scheme, "tms");
    assert.equal(layer.projection, "EPSG:4326");
    assert.ok(Array.isArray(layer.tiles) && layer.tiles.length === 1 && layer.tiles[0]!.includes("{z}/{x}/{y}.terrain"), "layer.json 含瓦片 URL 模板");
    assert.equal(layer.maxzoom, result.maxZoom);
    assert.equal(layer.available.length, result.maxZoom + 1);
    assert.deepEqual(layer.bounds, DEMO_BBOX);
    assert.equal(result.tiles, layer.available.flat().reduce((s, r) => s + (r.endX - r.startX + 1), 0));

    const sampler = new RasterSampler(await readRaster(demPath));
    const z = result.maxZoom;
    const range = layer.available[z]![0]!;
    const raw = gunzipSync(await readFile(join(out, String(z), String(range.startX), `${range.startY}.terrain`)));
    const mesh = decodeQuantizedMesh(raw);
    assert.equal(mesh.vertexCount, 33 * 33);

    const { geoTileBounds } = await import("../src/core/geo.js");
    const tb = geoTileBounds(z, range.startX, range.startY);
    const step = (mesh.header.maximumHeight - mesh.header.minimumHeight) / 32767;
    // 抽样 20 个顶点比对高度
    for (let k = 0; k < 20; k++) {
      const idx = Math.floor((k / 20) * mesh.vertexCount);
      const lon = tb[0] + (mesh.u[idx]! / 32767) * (tb[2] - tb[0]);
      const lat = tb[1] + (mesh.v[idx]! / 32767) * (tb[3] - tb[1]);
      const want = sampler.sample(lon, lat, 0, true);
      const diff = Math.abs(mesh.heights[idx]! - want);
      assert.ok(diff <= step * 1.5 + 0.05, `顶点 ${idx} 高度误差 ${diff}`);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sliceTerrain 拒绝非法 gridSize", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-terrain-"));
  try {
    const demPath = join(dir, "dem.tif");
    await writeFile(demPath, makeDemTiff({ width: 33, height: 33 }));
    await assert.rejects(() => sliceTerrain(demPath, join(dir, "t"), { gridSize: 32 }), /gridSize/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

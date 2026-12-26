import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { TerrainService } from "../src/service.js";
import { decodeQuantizedMesh, sliceTerrain } from "../src/core/terrain.js";
import { geoTileBounds, geoTileRange } from "../src/core/geo.js";
import { RasterSampler, readRaster } from "../src/core/raster.js";
import { DEMO_BBOX, demoHeight, makeDemTiff } from "../src/core/fixtures.js";

async function withDem(fn: (dir: string, demPath: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "trts-"));
  try {
    const demPath = join(dir, "dem.tif");
    await writeFile(demPath, makeDemTiff({ width: 65, height: 65, bbox: DEMO_BBOX }));
    await fn(dir, demPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("实时生成瓦片与离线切片结果完全一致（解码后顶点/高度相等）", async () => {
  await withDem(async (dir, demPath) => {
    const service = new TerrainService({ gridSize: 33 });
    const ds = await service.addDataset({ id: "d", demPath });
    const z = ds.maxzoom;
    const range = geoTileRange(z, ds.bounds);
    const t0 = performance.now();
    const tile = service.getTile("d", z, range.minX, range.minY);
    const ms = performance.now() - t0;
    assert.ok(tile, "瓦片存在");
    assert.equal(tile.cached, false);
    assert.ok(ms < 2000, `首次生成耗时 ${ms.toFixed(1)}ms <= 2000ms`);

    const live = decodeQuantizedMesh(gunzipSync(tile.buffer));
    // 离线切片对照
    const out = join(dir, "offline");
    await sliceTerrain(demPath, out, { gridSize: 33, maxZoom: z, name: "d" });
    const offline = decodeQuantizedMesh(
      gunzipSync(await readFile(join(out, String(z), String(range.minX), `${range.minY}.terrain`))),
    );
    assert.equal(live.vertexCount, offline.vertexCount);
    assert.deepEqual([...live.u], [...offline.u]);
    assert.deepEqual([...live.v], [...offline.v]);
    assert.deepEqual([...live.height], [...offline.height]);
    assert.deepEqual([...live.indices], [...offline.indices]);
    assert.deepEqual([...live.edges.west], [...offline.edges.west]);
    assert.equal(live.header.minimumHeight, offline.header.minimumHeight);
    assert.equal(live.header.maximumHeight, offline.header.maximumHeight);
  });
});

test("LRU 缓存：命中标记、统计、清理与 P95 延迟", async () => {
  await withDem(async (_dir, demPath) => {
    const service = new TerrainService({ gridSize: 33, cacheSize: 8 });
    const ds = await service.addDataset({ id: "d", demPath });
    const z = ds.maxzoom;
    const r = geoTileRange(z, ds.bounds);
    const first = service.getTile("d", z, r.minX, r.minY);
    assert.equal(first!.cached, false);
    const second = service.getTile("d", z, r.minX, r.minY);
    assert.equal(second!.cached, true);
    assert.deepEqual(second!.buffer, first!.buffer);
    let stats = service.cacheStats();
    assert.equal(stats.hits, 1);
    assert.equal(stats.misses, 1);
    assert.equal(stats.size, 1);
    assert.ok(Math.abs(stats.hitRate - 0.5) < 1e-9);

    // 命中延迟
    const times: number[] = [];
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const t = service.getTile("d", z, r.minX, r.minY);
      times.push(performance.now() - t0);
      assert.equal(t!.cached, true);
    }
    times.sort((a, b) => a - b);
    const p95 = times[Math.floor(times.length * 0.95)]!;
    assert.ok(p95 <= 200, `缓存命中 P95=${p95.toFixed(2)}ms <= 200ms`);

    // LRU 淘汰：写入超过容量的不同瓦片
    service.resetStats();
    let inserted = 0;
    outer: for (let zz = 0; zz <= ds.maxzoom; zz++) {
      const rr = geoTileRange(zz, ds.bounds);
      for (let y = rr.minY; y <= rr.maxY; y++) {
        for (let x = rr.minX; x <= rr.maxX; x++) {
          if (service.getTile("d", zz, x, y)) inserted++;
          if (inserted > 12) break outer;
        }
      }
    }
    stats = service.cacheStats();
    assert.ok(stats.size <= 8, `缓存大小 ${stats.size} <= 8`);
    assert.ok(stats.evictions > 0, "发生 LRU 淘汰");

    service.clearCache();
    assert.equal(service.cacheStats().size, 0);
    assert.equal(service.getTile("d", z, r.minX, r.minY)!.cached, false);
  });
});

test("多数据集融合：高精度优先，范围外回落低精度，接缝高度连续", async () => {
  const dir = await mkdtemp(join(tmpdir(), "trts-fuse-"));
  try {
    const lowPath = join(dir, "low.tif");
    const highPath = join(dir, "high.tif");
    const highBbox: [number, number, number, number] = [116.2, 39.9, 116.4, 40.05];
    await writeFile(lowPath, makeDemTiff({ width: 65, height: 65, bbox: DEMO_BBOX }));
    await writeFile(highPath, makeDemTiff({ width: 129, height: 129, bbox: highBbox }));
    const service = new TerrainService({ gridSize: 33 });
    const low = await service.addDataset({ id: "low", demPath: lowPath });
    const high = await service.addDataset({ id: "high", demPath: highPath });
    const fused = service.createFused({ id: "fused", members: ["high", "low"] });
    assert.equal(fused.maxzoom, Math.max(low.maxzoom, high.maxzoom));
    assert.deepEqual(fused.bounds, low.bounds);

    const highSampler = new RasterSampler(await readRaster(highPath));
    const lowSampler = new RasterSampler(await readRaster(lowPath));
    const z = fused.maxzoom;
    const range = geoTileRange(z, fused.bounds);
    let insideChecked = 0;
    let outsideChecked = 0;
    let maxAdjacentDiff = 0;
    for (let y = range.minY; y <= range.maxY; y++) {
      for (let x = range.minX; x <= range.maxX; x++) {
        const tile = service.getTile("fused", z, x, y);
        if (!tile) continue;
        const mesh = decodeQuantizedMesh(gunzipSync(tile.buffer));
        const tb = geoTileBounds(z, x, y);
        const step = (mesh.header.maximumHeight - mesh.header.minimumHeight) / 32767;
        // 按 (u,v) 建立格网高度图检查相邻顶点差
        const gs = 33;
        const grid = new Float32Array(gs * gs).fill(NaN);
        for (let k = 0; k < mesh.vertexCount; k++) {
          const i = Math.round((mesh.u[k]! / 32767) * (gs - 1));
          const j = Math.round((mesh.v[k]! / 32767) * (gs - 1));
          grid[j * gs + i] = mesh.heights[k]!;
          const lon = tb[0] + (mesh.u[k]! / 32767) * (tb[2] - tb[0]);
          const lat = tb[1] + (mesh.v[k]! / 32767) * (tb[3] - tb[1]);
          if (lon > highBbox[0] + 0.01 && lon < highBbox[2] - 0.01 && lat > highBbox[1] + 0.01 && lat < highBbox[3] - 0.01) {
            const want = highSampler.sample(lon, lat, 0, true);
            assert.ok(Math.abs(mesh.heights[k]! - want) <= step * 1.5 + 1e-3, "高精度区域取高精度数据");
            insideChecked++;
          } else if (!highSampler.contains(lon, lat) && lowSampler.contains(lon, lat)) {
            const want = lowSampler.sample(lon, lat, 0, true);
            assert.ok(Math.abs(mesh.heights[k]! - want) <= step * 1.5 + 1e-3, "高精度范围外回落低精度数据");
            outsideChecked++;
          }
        }
        for (let j = 0; j < gs; j++) {
          for (let i = 0; i < gs; i++) {
            const v = grid[j * gs + i]!;
            if (!Number.isFinite(v)) continue;
            if (i + 1 < gs) {
              const w = grid[j * gs + i + 1]!;
              if (Number.isFinite(w)) maxAdjacentDiff = Math.max(maxAdjacentDiff, Math.abs(v - w));
            }
            if (j + 1 < gs) {
              const w = grid[(j + 1) * gs + i]!;
              if (Number.isFinite(w)) maxAdjacentDiff = Math.max(maxAdjacentDiff, Math.abs(v - w));
            }
          }
        }
      }
    }
    assert.ok(insideChecked > 0, "检查了高精度区域顶点");
    assert.ok(outsideChecked > 0, "检查了低精度区域顶点");
    // demoHeight 为平滑地形，同一高度函数下融合接缝相邻顶点差应远小于单个量化步长量级
    assert.ok(maxAdjacentDiff < 3, `相邻顶点最大高差 ${maxAdjacentDiff.toFixed(3)}m < 3m（接缝连续）`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("动态编辑：压平/挖洞/补洞/法线即时生效并清缓存", async () => {
  await withDem(async (_dir, demPath) => {
    const service = new TerrainService({ gridSize: 33 });
    const ds = await service.addDataset({ id: "d", demPath });
    const z = ds.maxzoom;
    const range = geoTileRange(z, ds.bounds);
    // 找到覆盖压平区域中心的瓦片
    const bbox: [number, number, number, number] = [116.15, 39.85, 116.35, 40.05];
    const cx = (bbox[0] + bbox[2]) / 2;
    const cy = (bbox[1] + bbox[3]) / 2;
    let tx = range.minX;
    let ty = range.minY;
    for (let y = range.minY; y <= range.maxY; y++) {
      for (let x = range.minX; x <= range.maxX; x++) {
        const tb = geoTileBounds(z, x, y);
        if (cx >= tb[0] && cx <= tb[2] && cy >= tb[1] && cy <= tb[3]) {
          tx = x;
          ty = y;
        }
      }
    }
    const before = decodeQuantizedMesh(gunzipSync(service.getTile("d", z, tx, ty)!.buffer));
    const tb = geoTileBounds(z, tx, ty);

    // 压平
    const updated = service.setEdits("d", { flatten: { bbox, height: 77.25 } });
    assert.equal(updated.edits.flatten.length, 1);
    const afterFlat = service.getTile("d", z, tx, ty)!;
    assert.equal(afterFlat.cached, false, "编辑后缓存失效");
    const flatMesh = decodeQuantizedMesh(gunzipSync(afterFlat.buffer));
    const step = (flatMesh.header.maximumHeight - flatMesh.header.minimumHeight) / 32767;
    let flatHits = 0;
    for (let k = 0; k < flatMesh.vertexCount; k++) {
      const lon = tb[0] + (flatMesh.u[k]! / 32767) * (tb[2] - tb[0]);
      const lat = tb[1] + (flatMesh.v[k]! / 32767) * (tb[3] - tb[1]);
      if (lon >= bbox[0] && lon <= bbox[2] && lat >= bbox[1] && lat <= bbox[3]) {
        assert.ok(Math.abs(flatMesh.heights[k]! - 77.25) <= step + 1e-3, `压平误差 ${Math.abs(flatMesh.heights[k]! - 77.25)} <= ${step}`);
        flatHits++;
      }
    }
    assert.ok(flatHits > 0);
    assert.notDeepEqual([...flatMesh.heights], [...before.heights]);

    // 法线扩展
    service.setEdits("d", { normals: true });
    assert.deepEqual(service.getLayerJson("d").extensions, ["octvertexnormals"]);
    const nrmMesh = decodeQuantizedMesh(gunzipSync(service.getTile("d", z, tx, ty)!.buffer));
    assert.equal(nrmMesh.extensions.length, 1);
    assert.equal(nrmMesh.extensions[0]!.id, 1);

    // 挖洞（不补）：三角形数减少
    service.clearEdits("d");
    service.setEdits("d", { hole: { bbox } });
    const holeMesh = decodeQuantizedMesh(gunzipSync(service.getTile("d", z, tx, ty)!.buffer));
    assert.ok(holeMesh.indices.length < nrmMesh.indices.length, "挖洞后三角形减少");

    // 挖洞 + 补洞：三角形完整且无 NaN
    service.setEdits("d", { hole: { bbox }, fillHoles: true });
    const filledMesh = decodeQuantizedMesh(gunzipSync(service.getTile("d", z, tx, ty)!.buffer));
    assert.equal(filledMesh.indices.length, 32 * 32 * 2 * 3);
    assert.ok([...filledMesh.heights].every((v) => Number.isFinite(v)));

    // 清空编辑：恢复原始高度
    service.clearEdits("d");
    const restored = decodeQuantizedMesh(gunzipSync(service.getTile("d", z, tx, ty)!.buffer));
    assert.deepEqual([...restored.heights], [...before.heights]);
  });
});

test("数据集管理：非法输入、删除与 layer.json 可用范围", async () => {
  await withDem(async (_dir, demPath) => {
    const service = new TerrainService();
    const ds = await service.addDataset({ id: "d", demPath });
    assert.equal(ds.kind, "dem");
    assert.equal(ds.minzoom, 0);
    assert.ok(ds.maxzoom >= 8);
    await assert.rejects(() => service.addDataset({ id: "d", demPath }), /已存在/);
    await assert.rejects(() => service.addDataset({ id: "x", demPath: demPath + ".missing" }), /ENOENT|no such file/);
    const layer = service.getLayerJson("d");
    assert.equal(layer.format, "quantized-mesh-1.0");
    assert.equal(layer.tiles.length, 1);
    assert.ok(layer.tiles[0]!.includes("/terrain/d/{z}/{x}/{y}.terrain"));
    assert.equal(layer.available.length, ds.maxzoom + 1);
    assert.equal(service.getTile("d", 0, 5, 0), null, "范围外瓦片返回 null");
    assert.equal(service.getTile("d", 99, 0, 0), null, "超层级返回 null");
    assert.equal(service.getTile("nope", 0, 0, 0), null, "未知数据集返回 null");
    assert.equal(service.removeDataset("d"), true);
    assert.equal(service.getDataset("d"), null);
    assert.equal(service.removeDataset("d"), false);
    assert.throws(() => service.setEdits("d", {}), /不存在/);
    // 融合校验
    const a = await service.addDataset({ id: "a", demPath });
    assert.throws(() => service.createFused({ id: "f", members: ["a"] }), /至少需要 2 个/);
    assert.throws(() => service.createFused({ id: "f", members: ["a", "missing"] }), /不存在/);
    assert.ok(a.id === "a");
    void demoHeight;
  });
});

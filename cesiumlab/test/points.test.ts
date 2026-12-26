import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePnts, ecefCenterToLonLat, encodePnts, slicePointCloud } from "../src/core/pnts.js";
import { parseLas } from "../src/core/las.js";
import { makeLas } from "../src/core/fixtures.js";
import { lonLatToEcef } from "../src/core/geo.js";
import type { Tile, Tileset } from "../src/core/tileset.js";

test("parseLas：头部计数、坐标范围与颜色", () => {
  const buf = makeLas({ count: 3000, seed: 7 });
  const las = parseLas(buf);
  assert.equal(las.header.pointCount, 3000);
  assert.equal(las.header.versionMajor, 1);
  assert.equal(las.header.versionMinor, 2);
  assert.equal(las.positions.length, 3000 * 3);
  assert.ok(las.colors && las.colors.length === 3000 * 3);
  for (let i = 0; i < las.positions.length; i++) assert.ok(Number.isFinite(las.positions[i]));
  // 坐标应落在 DEMO 区域附近
  assert.ok(las.header.min[0] < 116.25 && las.header.max[0] > 116.25);
  assert.throws(() => parseLas(Buffer.from("not a las file")), /LASF/);
});

test("encodePnts / decodePnts：8 字节对齐与字段往返", () => {
  const positions = new Float32Array([1, 2, 3, 4, 5, 6]);
  const colors = new Uint8Array([255, 0, 0, 0, 255, 0]);
  const buf = encodePnts(positions, colors, [100, 200, 300]);
  assert.equal(buf.length % 8, 0);
  assert.equal(buf.readUInt32LE(8), buf.length);
  const d = decodePnts(buf);
  assert.equal(d.pointsLength, 2);
  assert.equal(d.positionByteOffset, 0);
  assert.ok(d.rgbByteOffset !== null && d.rgbByteOffset >= 24);
  assert.deepEqual(d.rtcCenter, [100, 200, 300]);
  // 位置字节应原样存在于二进制段（紧随 Feature Table JSON 之后）
  const ftJsonLen = buf.readUInt32LE(12);
  const binStart = 28 + ftJsonLen;
  assert.equal(binStart % 8, 0);
  const back = new Float32Array(buf.buffer.slice(buf.byteOffset + binStart, buf.byteOffset + binStart + 24));
  assert.deepEqual([...back], [...positions]);
  assert.deepEqual([...buf.subarray(binStart + 24, binStart + 30)], [...colors]);
});

test("slicePointCloud：八叉树分叶、总点数守恒、包围盒有效", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-pnts-"));
  try {
    const lasPath = join(dir, "pts.las");
    const total = 12000;
    await writeFile(lasPath, makeLas({ count: total, seed: 11 }));
    const out = join(dir, "out");
    const res = await slicePointCloud(lasPath, out, { srs: "epsg:4326", maxPointsPerTile: 2000, name: "pts" });

    assert.equal(res.points, total);
    assert.ok(res.leaves >= 6, `叶子数 ${res.leaves} >= 6`);
    assert.equal(res.tiles, res.leaves);
    assert.ok(res.maxDepth >= 1);

    const tileset = JSON.parse(await readFile(join(out, "tileset.json"), "utf8")) as Tileset;
    assert.equal(tileset.asset.version, "1.0");
    const box = tileset.root.boundingVolume.box!;
    assert.equal(box.length, 12);

    let sum = 0;
    let leafCount = 0;
    const check = async (tile: Tile): Promise<void> => {
      assert.ok(tile.boundingVolume.box && tile.boundingVolume.box.length === 12);
      if (tile.content) {
        assert.equal(tile.geometricError, 0, "叶节点几何误差为 0");
        const buf = await readFile(join(out, tile.content.uri));
        assert.equal(buf.length % 8, 0);
        const d = decodePnts(buf);
        assert.ok(d.rgbByteOffset !== null, "点云带 RGB");
        assert.ok(d.pointsLength > 0 && d.pointsLength <= 2000);
        sum += d.pointsLength;
        leafCount++;
      } else {
        assert.ok(tile.geometricError > 0);
        assert.ok(tile.children && tile.children.length > 0);
      }
      for (const c of tile.children ?? []) await check(c);
    };
    await check(tileset.root);
    assert.equal(sum, total, "所有叶节点点数之和等于源点数");
    assert.equal(leafCount, res.leaves);

    // 经纬度范围应接近点云生成范围
    const [w, s, e, n] = res.bounds;
    assert.ok(w > 116.1 && e < 116.4 && s > 39.8 && n < 40.1, `bounds=${res.bounds.join(",")}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ecefCenterToLonLat 与 lonLatToEcef 往返", () => {
  const [x, y, z] = lonLatToEcef(116.25, 39.95, 120);
  const [lon, lat, h] = ecefCenterToLonLat([x, y, z]);
  assert.ok(Math.abs(lon - 116.25) < 1e-7);
  assert.ok(Math.abs(lat - 39.95) < 1e-7);
  assert.ok(Math.abs(h - 120) < 1e-3);
});

test("slicePointCloud 拒绝空点云", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-pnts-"));
  try {
    const empty = Buffer.from(makeLas({ count: 0 }));
    const lasPath = join(dir, "empty.las");
    await writeFile(lasPath, empty);
    await assert.rejects(() => slicePointCloud(lasPath, join(dir, "o")), /没有点/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

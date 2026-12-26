// PointRTS 核心存储测试：流式 LAS、out-of-core 入库、断点续跑、TileBlock 读取、节点包围盒、拾取、GLB 往返
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { makeLas } from "../src/sample.js";
import { parseLasHeader, streamLas } from "../src/io/las.js";
import { collectCoarse, datasetSize, ingestLas, levelOf, nodeBounds, queryNearest, readBlock, RECORD_BYTES } from "../src/store.js";
import { buildPointsGlb, decodePointsGlb } from "../src/glb.js";
import { lonLatToEcef } from "../src/core/geo.js";

async function withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "pointrts-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("streamLas：流式读取 LAS 分批产出、支持 skip 与字段解码", async () => {
  await withTemp(async (dir) => {
    const las = join(dir, "sample.las");
    const buf = makeLas({ count: 5000, seed: 3 });
    await writeFile(las, buf);
    const header = parseLasHeader(buf);
    assert.equal(header.versionMajor, 1);
    assert.equal(header.versionMinor, 2);
    assert.equal(header.pointFormat, 2);
    assert.equal(header.pointCount, 5000);
    assert.equal(header.hasColor, true);
    assert.ok(header.min[0] < header.max[0] && header.min[1] < header.max[1]);

    let total = 0;
    let batches = 0;
    let classes6 = 0;
    let rgbNonGray = 0;
    for await (const b of streamLas(las, { chunkPoints: 1024 })) {
      batches++;
      total += b.count;
      for (let i = 0; i < b.count; i++) {
        if (b.classification[i] === 6) classes6++;
        if (b.r[i] !== b.g[i] || b.g[i] !== b.b[i]) rgbNonGray++;
        assert.ok(b.lon[i]! > 116 && b.lon[i]! < 116.5);
        assert.ok(b.lat[i]! > 39.7 && b.lat[i]! < 40.1);
      }
    }
    assert.equal(total, 5000);
    assert.equal(batches, 5);
    assert.ok(classes6 > 1500 && classes6 < 2000, `建筑分类点数应约 35%，实际 ${classes6}`);
    assert.ok(rgbNonGray > 4000, "RGB 渐变应有彩色点");

    let skipped = 0;
    for await (const b of streamLas(las, { chunkPoints: 1500, skip: 1200 })) skipped += b.count;
    assert.equal(skipped, 3800);
  });
});

test("parseLasHeader：拒绝 LAZ 压缩与非 LAS 文件", async () => {
  const laz = makeLas({ count: 10 });
  laz.writeUInt8(laz.readUInt8(104) | 0x80, 104);
  assert.throws(() => parseLasHeader(laz), /LAZ/);
  assert.throws(() => parseLasHeader(Buffer.from("not a las file")), /LASF/);
  const badFmt = makeLas({ count: 10 });
  badFmt.writeUInt8(5, 104);
  assert.throws(() => parseLasHeader(badFmt), /不支持的 LAS 点格式/);
});

test("ingestLas：out-of-core 八叉树分块入库，TileBlock 含 fine + coarse 记录", async () => {
  await withTemp(async (dir) => {
    const las = join(dir, "sample.las");
    await writeFile(las, makeLas({ count: 9000, seed: 5 }));
    const store = join(dir, "store");
    const phases: string[] = [];
    const meta = await ingestLas({
      id: "ds1",
      name: "测试数据集",
      lasPath: las,
      storeDir: store,
      maxPointsPerBlock: 1000,
      chunkPoints: 3000,
      onProgress: (p) => {
        if (phases[phases.length - 1] !== p.phase) phases.push(p.phase);
      },
    });
    assert.equal(meta.completed, true);
    assert.equal(meta.points, 9000);
    assert.equal(meta.depth, 2, "9000 点 / 每块 1000 → 深度 2（64 叶）");
    assert.equal(meta.leafCount, 64);
    assert.ok(meta.blockCount > 8 && meta.blockCount <= 64);
    assert.equal(meta.blocks.reduce((s, b) => s + b.count, 0), 9000);
    assert.ok(meta.ranges.height[0] >= 45 && meta.ranges.height[1] <= 120);
    assert.deepEqual(phases, ["scan", "ingest", "done"]);

    const size = await datasetSize(store, "ds1");
    assert.equal(size.blockFiles, meta.blockCount);
    assert.ok(size.bytes > 9000 * RECORD_BYTES * 0.9);

    const blk = meta.blocks[0]!;
    const data = await readBlock(store, "ds1", blk.nodeId);
    assert.ok(data);
    assert.equal(data.meta.nodeId, blk.nodeId);
    assert.equal(data.fine.length, blk.count * RECORD_BYTES);
    assert.equal(data.meta.coarseCount, Math.ceil(blk.count / data.meta.coarseEvery));
    assert.equal(data.coarse.length, data.meta.coarseCount * RECORD_BYTES);
    // 细记录相对块中心的偏移应在块半长范围内（留少量浮点余量）
    const o = 0;
    const dx = data.fine.readFloatLE(o);
    const dy = data.fine.readFloatLE(o + 4);
    const dz = data.fine.readFloatLE(o + 8);
    assert.ok(Math.abs(dx) <= data.meta.half[0] + 1e-3);
    assert.ok(Math.abs(dy) <= data.meta.half[1] + 1e-3);
    assert.ok(Math.abs(dz) <= data.meta.half[2] + 1e-3);
    assert.equal(await readBlock(store, "ds1", 999999), null);

    // 幂等：重复入库直接返回已完成元数据
    const again = await ingestLas({ id: "ds1", lasPath: las, storeDir: store, maxPointsPerBlock: 1000 });
    assert.equal(again.createdAt, meta.createdAt);

    // 元数据落盘可被 JSON 恢复
    const saved = JSON.parse(await readFile(join(store, "datasets", "ds1", "dataset.json"), "utf8")) as typeof meta;
    assert.equal(saved.id, "ds1");
    assert.equal(saved.blocks.length, meta.blockCount);
  });
});

test("ingestLas：第二遍中断后可从 state.json 断点续跑，不重复不丢点", async () => {
  await withTemp(async (dir) => {
    const las = join(dir, "sample.las");
    await writeFile(las, makeLas({ count: 6000, seed: 9 }));
    const store = join(dir, "store");
    let failed = false;
    try {
      await ingestLas({
        id: "resume",
        lasPath: las,
        storeDir: store,
        maxPointsPerBlock: 1000,
        chunkPoints: 2000,
        onProgress: (p) => {
          if (p.phase === "ingest" && p.processed >= 4000) throw new Error("模拟进程中断");
        },
      });
    } catch (e) {
      failed = e instanceof Error && /模拟进程中断/.test(e.message);
    }
    assert.equal(failed, true);
    // 中断后应有 state.json 与部分临时叶文件，尚未写 dataset.json
    const stateRaw = JSON.parse(await readFile(join(store, "datasets", "resume", "state.json"), "utf8")) as { lastIndex: number; phase: string };
    assert.equal(stateRaw.phase, "pass2");
    assert.equal(stateRaw.lastIndex, 4000);
    await assert.rejects(readFile(join(store, "datasets", "resume", "dataset.json"), "utf8"));

    const meta = await ingestLas({ id: "resume", lasPath: las, storeDir: store, maxPointsPerBlock: 1000, chunkPoints: 2000 });
    assert.equal(meta.completed, true);
    assert.equal(meta.points, 6000);
    assert.equal(meta.blocks.reduce((s, b) => s + b.count, 0), 6000, "续跑后总点数必须仍为 6000（无重复）");
    // state.json 完成后被清理
    await assert.rejects(readFile(join(store, "datasets", "resume", "state.json"), "utf8"));
  });
});

test("八叉树：levelOf / nodeBounds 覆盖根包围盒且子节点八等分", async () => {
  await withTemp(async (dir) => {
    const las = join(dir, "sample.las");
    await writeFile(las, makeLas({ count: 4000 }));
    const store = join(dir, "store");
    const meta = await ingestLas({ id: "tree", lasPath: las, storeDir: store, maxPointsPerBlock: 300 });
    assert.equal(meta.depth, 2);
    assert.equal(levelOf(0, 2), 0);
    for (let i = 1; i <= 8; i++) assert.equal(levelOf(i, 2), 1);
    for (let i = 9; i <= 72; i++) assert.equal(levelOf(i, 2), 2);

    const root = nodeBounds(meta, 0);
    assert.deepEqual(root.min, meta.ecefMin);
    assert.deepEqual(root.max, meta.ecefMax);

    // 根节点 8 个子节点体积之和 = 根节点体积，且互不重叠
    const rootVol = (root.max[0] - root.min[0]) * (root.max[1] - root.min[1]) * (root.max[2] - root.min[2]);
    let sumVol = 0;
    for (let i = 1; i <= 8; i++) {
      const c = nodeBounds(meta, i);
      const vol = (c.max[0] - c.min[0]) * (c.max[1] - c.min[1]) * (c.max[2] - c.min[2]);
      sumVol += vol;
      for (let k = 0; k < 3; k++) {
        assert.ok(c.min[k]! >= root.min[k]! - 1e-9 && c.max[k]! <= root.max[k]! + 1e-9);
      }
      const center = [(c.min[0] + c.max[0]) / 2, (c.min[1] + c.max[1]) / 2, (c.min[2] + c.max[2]) / 2];
      const rc = [(root.min[0] + root.max[0]) / 2, (root.min[1] + root.max[1]) / 2, (root.min[2] + root.max[2]) / 2];
      for (let k = 0; k < 3; k++) {
        const oct = i - 1;
        const expectMin = (oct >> k) & 1 ? rc[k]! : root.min[k]!;
        const expectMax = (oct >> k) & 1 ? root.max[k]! : rc[k]!;
        assert.ok(Math.abs(c.min[k]! - expectMin) < 1e-6);
        assert.ok(Math.abs(c.max[k]! - expectMax) < 1e-6);
      }
      assert.ok(center.length === 3);
    }
    assert.ok(Math.abs(sumVol - rootVol) / rootVol < 1e-9);

    // 内部节点粗采样 LOD 聚合了后代叶子的 coarse 点
    const coarse = await collectCoarse(store, meta, 1);
    const direct = [];
    for (const b of meta.blocks) if (b.nodeId >= 9 && b.nodeId <= 16) direct.push(b.coarseCount);
    assert.equal(coarse.points.length, direct.reduce((s, v) => s + v, 0));
    assert.ok(coarse.points.length > 0);
  });
});

test("queryNearest：按经纬度与半径拾取最近点", async () => {
  await withTemp(async (dir) => {
    const las = join(dir, "sample.las");
    await writeFile(las, makeLas({ count: 8000, seed: 11 }));
    const store = join(dir, "store");
    const meta = await ingestLas({ id: "pick", lasPath: las, storeDir: store, maxPointsPerBlock: 2000 });
    const pts = await queryNearest(store, meta, 116.25, 39.95, 300, 10);
    assert.ok(pts.length > 0 && pts.length <= 10);
    for (let i = 0; i < pts.length; i++) {
      assert.ok(pts[i]!.distance <= 300);
      if (i > 0) assert.ok(pts[i]!.distance >= pts[i - 1]!.distance, "结果应按距离升序");
      assert.ok(pts[i]!.height > 65 && pts[i]!.height < 120);
    }
    // 用返回点坐标反算 ECEF 距离应约等于 distance
    const p0 = pts[0]!;
    const ecef = lonLatToEcef(p0.lon, p0.lat, p0.height);
    const q = lonLatToEcef(116.25, 39.95, 0);
    const d = Math.hypot(ecef[0] - q[0], ecef[1] - q[1], ecef[2] - q[2]);
    assert.ok(Math.abs(d - p0.distance) < 0.5);
    // 远离数据区域无结果
    const none = await queryNearest(store, meta, 10, 10, 100, 10);
    assert.equal(none.length, 0);
  });
});

test("GLB 装配：POINTS 图元、COLOR_0、节点平移可往返解析", () => {
  const positions = new Float32Array([0, 0, 0, 1.5, -2.5, 3.25, -4, 5, 6]);
  const colors = new Uint8Array([255, 0, 0, 255, 0, 255, 0, 128, 10, 20, 30, 255]);
  const center: [number, number, number] = [-2176000, 4389000, 4070000];
  const glb = buildPointsGlb({ positions, colors, center });
  assert.equal(glb.readUInt32LE(0), 0x46546c67);
  assert.equal(glb.readUInt32LE(4), 2);
  assert.equal(glb.readUInt32LE(8), glb.length);
  assert.equal(glb.length % 4, 0);
  const dec = decodePointsGlb(glb);
  assert.equal(dec.count, 3);
  assert.equal(dec.mode, 0, "图元模式必须为 POINTS");
  assert.deepEqual(dec.translation, center);
  for (let i = 0; i < positions.length; i++) assert.ok(Math.abs(dec.positions[i]! - positions[i]!) < 1e-6);
  assert.deepEqual([...dec.colors], [...colors]);
  const jsonLen = glb.readUInt32LE(12);
  const json = JSON.parse(glb.toString("utf8", 20, 20 + jsonLen).trim()) as { extensionsUsed: string[]; materials: Array<{ extensions: Record<string, unknown> }> };
  assert.deepEqual(json.extensionsUsed, ["KHR_materials_unlit"]);
  assert.ok(json.materials[0]!.extensions.KHR_materials_unlit);
  assert.throws(() => buildPointsGlb({ positions, colors: new Uint8Array(4), center }), /COLOR_0/);
});

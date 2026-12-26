// PointRTS HTTP API 测试：任务队列、3D Tiles 1.1、GLB 瓦片缓存、标量着色、拾取、融合、导出、Token 鉴权
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startApi } from "../src/api.js";
import { decodePointsGlb } from "../src/glb.js";
import { makeLas } from "../src/sample.js";

interface TileNode {
  content?: { uri: string };
  children?: TileNode[];
  boundingVolume?: { box: number[] };
  geometricError?: number;
  refine?: string;
}

interface Tileset {
  asset: { version: string };
  root: TileNode & {
    content?: { uri: string };
    children?: TileNode[];
    boundingVolume: { box: number[] };
    geometricError: number;
    refine: string;
  };
}

test("PointRTS API：任务入库 → tileset/glb → 样式/拾取/融合/导出/鉴权", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pointrts-api-"));
  const lasA = join(dir, "a.las");
  const lasB = join(dir, "b.las");
  await writeFile(lasA, makeLas({ count: 5000, seed: 2 }));
  await writeFile(lasB, makeLas({ count: 3000, centerLon: 116.4, centerLat: 39.99, seed: 4 }));
  const store = join(dir, "store");
  const api = await startApi({ storeDir: store, port: 0, quiet: true });
  const base = api.url;
  try {
    // 健康检查与文档
    const health = (await (await fetch(`${base}/api/health`)).json()) as { status: string; service: string };
    assert.equal(health.status, "ok");
    assert.equal(health.service, "pointrts-replica");
    const docs = (await (await fetch(`${base}/api/docs`)).json()) as { openapi: string; paths: Record<string, unknown> };
    assert.equal(docs.openapi, "3.0.3");
    for (const p of ["/api/datasets", "/api/fusion", "/api/tasks", "/tiles/{id}/tileset.json", "/tiles/{id}/{nodeId}.glb"]) assert.ok(docs.paths[p], `缺少文档路径 ${p}`);

    // 缺少 lasPath → 400
    const bad = await fetch(`${base}/api/datasets`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "x" }) });
    assert.equal(bad.status, 400);

    // 创建入库任务（带 token）→ 202
    const createRes = await fetch(`${base}/api/datasets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "a", name: "数据集A", lasPath: lasA, maxPointsPerBlock: 500, token: "secret-1" }),
    });
    assert.equal(createRes.status, 202);
    const created = (await createRes.json()) as { taskId: string; datasetId: string; task: { status: string } };
    assert.equal(created.datasetId, "a");
    assert.ok(["queued", "running", "done"].includes(created.task.status));
    const task = await api.service.waitForTask(created.taskId);
    assert.equal(task.status, "done");
    assert.equal(task.progress.processed, 5000);

    const tasksRes = (await (await fetch(`${base}/api/tasks`)).json()) as { tasks: Array<{ id: string }> };
    assert.ok(tasksRes.tasks.some((t) => t.id === created.taskId));
    const taskRes = (await (await fetch(`${base}/api/tasks/${created.taskId}`)).json()) as { status: string };
    assert.equal(taskRes.status, "done");

    // 列表隐藏 token
    const list = (await (await fetch(`${base}/api/datasets`)).json()) as { datasets: Array<{ id: string; token?: string; points: number; style: { mode: string } }> };
    assert.equal(list.datasets.length, 1);
    assert.equal(list.datasets[0]!.token, "***");
    assert.equal(list.datasets[0]!.points, 5000);
    assert.equal(list.datasets[0]!.style.mode, "rgb");

    // 重复 id → 400
    const dup = await fetch(`${base}/api/datasets`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "a", lasPath: lasA }) });
    assert.equal(dup.status, 400);

    // Token 鉴权：无 token 401、错 token 403、正确 token 200
    const tsUrl = `${base}/tiles/a/tileset.json`;
    const r401 = await fetch(tsUrl);
    assert.equal(r401.status, 401);
    assert.ok(r401.headers.get("www-authenticate"));
    const r403 = await fetch(`${tsUrl}?token=wrong`);
    assert.equal(r403.status, 403);
    const r200 = await fetch(`${tsUrl}?token=secret-1`);
    assert.equal(r200.status, 200);
    const tileset = (await r200.json()) as Tileset;
    assert.equal(tileset.asset.version, "1.1");
    assert.equal(tileset.root.refine, "REPLACE");
    assert.equal(tileset.root.boundingVolume.box.length, 12);
    assert.ok(tileset.root.geometricError > 0);
    assert.ok(tileset.root.content?.uri);
    assert.ok(/^\d+\.glb$/.test(tileset.root.content!.uri));

    // 相对路径解析到 /tiles/a/<node>.glb；带 token 请求 GLB
    const tileUrl = new URL(tileset.root.content!.uri, `${base}/tiles/a/tileset.json`);
    const noAuthTile = await fetch(tileUrl);
    assert.equal(noAuthTile.status, 401);
    const tileRes = await fetch(`${tileUrl.href}?token=secret-1`);
    assert.equal(tileRes.status, 200);
    assert.equal(tileRes.headers.get("content-type"), "model/gltf-binary");
    assert.equal(tileRes.headers.get("x-tile-cache"), "miss");
    const glb = Buffer.from(await tileRes.arrayBuffer());
    const decoded = decodePointsGlb(glb);
    assert.equal(decoded.mode, 0);
    assert.ok(decoded.count > 0);
    const again = await fetch(`${tileUrl.href}?token=secret-1`);
    assert.equal(again.headers.get("x-tile-cache"), "hit");
    assert.equal(Buffer.from(await again.arrayBuffer()).length, glb.length);

    // 遍历所有瓦片均可取到（叶子为完整点集，内部节点为粗采样 LOD）
    let tileCount = 0;
    let leafPoints = 0;
    const walk = async (node: TileNode, level: number): Promise<void> => {
      const content = node.content;
      if (content) {
        const u = new URL(content.uri, `${base}/tiles/a/tileset.json`);
        u.searchParams.set("token", "secret-1");
        const res = await fetch(u);
        assert.equal(res.status, 200, `瓦片 ${content.uri} 应可获取`);
        const d = decodePointsGlb(Buffer.from(await res.arrayBuffer()));
        assert.ok(d.count > 0);
        tileCount++;
        if (!("children" in node) || !node.children || node.children.length === 0) leafPoints += d.count;
      }
      for (const c of node.children ?? []) await walk(c, level + 1);
    };
    await walk(tileset.root, 0);
    assert.equal(leafPoints, 5000, "全部叶子点数之和应等于入库点数");
    assert.ok(tileCount >= 9, "深度 2 至少 1 + 8 + 若干叶子瓦片");

    // 不存在的瓦片 → 404
    const missing = await fetch(`${base}/tiles/a/999999.glb?token=secret-1`);
    assert.equal(missing.status, 404);

    // 标量着色：切换后缓存键变化，重新编码（miss），颜色改变
    const styleRes = await fetch(`${base}/api/datasets/a/style`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "scalar", field: "height", palette: "viridis" }) });
    assert.equal(styleRes.status, 200);
    const styled = (await styleRes.json()) as { style: { mode: string; field: string; palette: string } };
    assert.equal(styled.style.mode, "scalar");
    assert.equal(styled.style.field, "height");
    const tileScalar = await fetch(`${tileUrl.href}?token=secret-1`);
    assert.equal(tileScalar.headers.get("x-tile-cache"), "miss");
    const scalarGlb = Buffer.from(await tileScalar.arrayBuffer());
    const scalarDec = decodePointsGlb(scalarGlb);
    assert.equal(scalarDec.count, decoded.count);
    let differs = 0;
    for (let i = 0; i < decoded.colors.length; i++) if (decoded.colors[i] !== scalarDec.colors[i]) differs++;
    assert.ok(differs > 0, "标量着色后颜色应与真彩色不同");
    const scalarHit = await fetch(`${tileUrl.href}?token=secret-1`);
    assert.equal(scalarHit.headers.get("x-tile-cache"), "hit");

    // 属性拾取
    const pickRes = await fetch(`${base}/api/datasets/a/pick?lon=116.25&lat=39.95&radius=400&limit=5`);
    assert.equal(pickRes.status, 200);
    const picked = (await pickRes.json()) as { count: number; points: Array<{ distance: number; height: number; classification: number }> };
    assert.ok(picked.count > 0 && picked.count <= 5);
    assert.ok(picked.points[0]!.distance <= 400);
    const pickBad = await fetch(`${base}/api/datasets/a/pick?lon=abc`);
    assert.equal(pickBad.status, 400);

    // 第二个数据集（无 token）+ 融合发布
    const bCreate = await fetch(`${base}/api/datasets`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "b", name: "数据集B", lasPath: lasB, maxPointsPerBlock: 1000 }) });
    assert.equal(bCreate.status, 202);
    const bTask = (await bCreate.json()) as { taskId: string };
    assert.equal((await api.service.waitForTask(bTask.taskId)).status, "done");

    const fusionRes = await fetch(`${base}/api/fusion`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "all", name: "融合", members: ["a", "b"] }) });
    assert.equal(fusionRes.status, 201);
    const fusedTs = (await (await fetch(`${base}/tiles/all/tileset.json`)).json()) as Tileset;
    assert.equal(fusedTs.asset.version, "1.1");
    assert.equal(fusedTs.root.children?.length, 2);
    assert.equal(fusedTs.root.children?.[0]!.content?.uri, "/tiles/a/tileset.json");
    const fusedList = (await (await fetch(`${base}/api/datasets`)).json()) as { datasets: Array<{ id: string; fused?: boolean }> };
    assert.ok(fusedList.datasets.some((d) => d.id === "all" && d.fused === true));

    // 静态导出
    const outDir = join(dir, "export-b");
    const expRes = await fetch(`${base}/api/datasets/b/export`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ outDir }) });
    assert.equal(expRes.status, 200);
    const exp = (await expRes.json()) as { tileset: number; files: number };
    assert.equal(exp.tileset, 1);
    assert.ok(exp.files > 0);
    const exportedTs = JSON.parse(await readFile(join(outDir, "tileset.json"), "utf8")) as Tileset;
    assert.equal(exportedTs.asset.version, "1.1");
    const firstFile = exportedTs.root.content!.uri;
    const exportedGlb = decodePointsGlb(await readFile(join(outDir, firstFile)));
    assert.equal(exportedGlb.mode, 0);
    const expBad = await fetch(`${base}/api/datasets/b/export`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({}) });
    assert.equal(expBad.status, 400);

    // 删除数据集
    const del = await fetch(`${base}/api/datasets/b`, { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.equal((await fetch(`${base}/api/datasets/b`)).status, 404);
    assert.equal((await fetch(`${base}/api/datasets/b`, { method: "DELETE" })).status, 404);

    // 未知路由
    assert.equal((await fetch(`${base}/nope`)).status, 404);
  } finally {
    await new Promise<void>((resolve) => api.server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("PointRTS API：服务重启后从存储目录恢复数据集与 Token 校验", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pointrts-restart-"));
  const las = join(dir, "a.las");
  await writeFile(las, makeLas({ count: 2500, seed: 6 }));
  const store = join(dir, "store");
  try {
    const api1 = await startApi({ storeDir: store, port: 0, quiet: true });
    const res = await fetch(`${api1.url}/api/datasets`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "persist", lasPath: las, maxPointsPerBlock: 800, token: "tk" }) });
    const { taskId } = (await res.json()) as { taskId: string };
    await api1.service.waitForTask(taskId);
    await new Promise<void>((resolve) => api1.server.close(() => resolve()));

    const api2 = await startApi({ storeDir: store, port: 0, quiet: true });
    try {
      const list = (await (await fetch(`${api2.url}/api/datasets`)).json()) as { datasets: Array<{ id: string; points: number; token?: string }> };
      assert.equal(list.datasets.length, 1);
      assert.equal(list.datasets[0]!.id, "persist");
      assert.equal(list.datasets[0]!.points, 2500);
      assert.equal(list.datasets[0]!.token, "***");
      assert.equal((await fetch(`${api2.url}/tiles/persist/tileset.json`)).status, 401);
      const ok = await fetch(`${api2.url}/tiles/persist/tileset.json`, { headers: { Authorization: "Bearer tk" } });
      assert.equal(ok.status, 200);
      const ts = (await ok.json()) as Tileset;
      const tileRes = await fetch(`${api2.url}/tiles/persist/${ts.root.content!.uri}`, { headers: { "X-Token": "tk" } });
      assert.equal(tileRes.status, 200);
      assert.equal(decodePointsGlb(Buffer.from(await tileRes.arrayBuffer())).count > 0, true);
    } finally {
      await new Promise<void>((resolve) => api2.server.close(() => resolve()));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

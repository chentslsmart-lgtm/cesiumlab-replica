// PointRTS 端到端冒烟：启动 API → 入队 LAS 入库 → 3D Tiles 1.1 / GLB 瓦片 → 样式 / 拾取 / 融合 / 导出 / Token
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApi } from "../dist/src/api.js";
import { decodePointsGlb } from "../dist/src/glb.js";
import { makeLas } from "../dist/src/sample.js";

let checks = 0;
function ok(cond, label) {
  checks++;
  assert.ok(cond, label);
  console.log(`  ✓ ${label}`);
}
async function json(res) {
  return res.json();
}

const dir = await mkdtemp(join(tmpdir(), "pointrts-smoke-"));
const lasA = join(dir, "a.las");
const lasB = join(dir, "b.las");
await writeFile(lasA, makeLas({ count: 6000, seed: 1 }));
await writeFile(lasB, makeLas({ count: 2500, centerLon: 116.4, centerLat: 39.99, seed: 2 }));
const api = await startApi({ storeDir: join(dir, "store"), port: 0, quiet: true });
const base = api.url;
console.log(`PointRTS smoke @ ${base}`);

try {
  // 1. 基础
  const health = await json(await fetch(`${base}/api/health`));
  ok(health.status === "ok" && health.service === "pointrts-replica", "health 200");
  const docs = await json(await fetch(`${base}/api/docs`));
  ok(docs.openapi === "3.0.3" && Object.keys(docs.paths).length >= 10, `OpenAPI 文档（${Object.keys(docs.paths).length} 路径）`);
  const empty = await json(await fetch(`${base}/api/datasets`));
  ok(Array.isArray(empty.datasets) && empty.datasets.length === 0, "初始数据集为空");

  // 2. 入库任务（202 + 轮询）
  const t0 = Date.now();
  const post = await fetch(`${base}/api/datasets`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "a", name: "A", lasPath: lasA, maxPointsPerBlock: 500, token: "tk-a" }),
  });
  ok(post.status === 202, "POST /api/datasets → 202");
  const { taskId } = await json(post);
  let task;
  for (let i = 0; i < 100; i++) {
    task = await json(await fetch(`${base}/api/tasks/${taskId}`));
    if (task.status === "done" || task.status === "error") break;
    await new Promise((r) => setTimeout(r, 50));
  }
  ok(task.status === "done" && task.progress.processed === 6000, `入库任务完成（6000 点，${Date.now() - t0} ms）`);
  const list = await json(await fetch(`${base}/api/datasets`));
  ok(list.datasets.length === 1 && list.datasets[0].token === "***" && list.datasets[0].points === 6000, "数据集列表与 token 脱敏");

  // 3. 3D Tiles 1.1 + Token 鉴权
  ok((await fetch(`${base}/tiles/a/tileset.json`)).status === 401, "无 token → 401");
  ok((await fetch(`${base}/tiles/a/tileset.json?token=bad`)).status === 403, "错 token → 403");
  const tsRes = await fetch(`${base}/tiles/a/tileset.json?token=tk-a`);
  ok(tsRes.status === 200, "正确 token → 200");
  const ts = await json(tsRes);
  ok(ts.asset.version === "1.1" && ts.root.refine === "REPLACE" && ts.root.boundingVolume.box.length === 12, "tileset 1.1 / REPLACE / OBB");
  ok(typeof ts.root.content?.uri === "string" && /^\d+\.glb$/.test(ts.root.content.uri), `根瓦片 uri=${ts.root.content?.uri}`);

  // 4. 遍历全部瓦片：缓存 miss → hit，叶子点数和 = 总数
  let tiles = 0;
  let leafPoints = 0;
  let hits = 0;
  const walk = async (node, level) => {
    if (node.content) {
      const u = new URL(node.content.uri, `${base}/tiles/a/tileset.json`);
      u.searchParams.set("token", "tk-a");
      const r1 = await fetch(u);
      assert.equal(r1.status, 200);
      const glb = Buffer.from(await r1.arrayBuffer());
      const d = decodePointsGlb(glb);
      ok(d.mode === 0 && d.count > 0, `瓦片 ${node.content.uri}：${d.count} 点，${(glb.length / 1024).toFixed(1)} KB，${r1.headers.get("x-tile-cache")}`);
      const r2 = await fetch(u);
      if (r2.headers.get("x-tile-cache") === "hit") hits++;
      tiles++;
      if (!node.children || node.children.length === 0) leafPoints += d.count;
    }
    for (const c of node.children ?? []) await walk(c, level + 1);
  };
  await walk(ts.root, 0);
  ok(tiles >= 9, `瓦片总数 ${tiles}（八叉树 LOD）`);
  ok(leafPoints === 6000, `叶子点数和 = ${leafPoints}`);
  ok(hits === tiles, `二次请求全部命中缓存（${hits}/${tiles}）`);

  // 5. 标量着色
  const st = await fetch(`${base}/api/datasets/a/style`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mode: "scalar", field: "intensity", palette: "viridis" }) });
  const stBody = await json(st);
  ok(st.status === 200 && stBody.style.mode === "scalar" && stBody.style.palette === "viridis", "切换标量着色（intensity / viridis）");
  const tileUrl = new URL(ts.root.content.uri, `${base}/tiles/a/tileset.json`);
  tileUrl.searchParams.set("token", "tk-a");
  const rStyle = await fetch(tileUrl);
  ok(rStyle.status === 200 && rStyle.headers.get("x-tile-cache") === "miss", "样式变化后重新编码（cache miss）");

  // 6. 属性拾取
  const pk = await json(await fetch(`${base}/api/datasets/a/pick?lon=116.25&lat=39.95&radius=500&limit=5`));
  ok(pk.count > 0 && pk.count <= 5 && pk.points[0].distance <= 500, `拾取 ${pk.count} 点，最近 ${pk.points[0]?.distance.toFixed(1)} m，分类 ${pk.points[0]?.classification}`);

  // 7. 第二个数据集 + 融合
  const p2 = await fetch(`${base}/api/datasets`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "b", lasPath: lasB, maxPointsPerBlock: 1000 }) });
  const t2 = await json(p2);
  ok((await api.service.waitForTask(t2.taskId)).status === "done", "第二个数据集入库完成");
  const fu = await fetch(`${base}/api/fusion`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "all", members: ["a", "b"] }) });
  ok(fu.status === 201, "融合发布 201");
  const fts = await json(await fetch(`${base}/tiles/all/tileset.json`));
  ok(fts.root.children?.length === 2 && fts.root.children[0].content.uri === "/tiles/a/tileset.json", "融合 tileset 引用 2 个成员");

  // 8. 静态导出
  const outDir = join(dir, "export-b");
  const ex = await json(await fetch(`${base}/api/datasets/b/export`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ outDir }) }));
  ok(ex.tileset === 1 && ex.files > 0, `静态导出 ${ex.files} 个 GLB → ${outDir}`);

  // 9. 删除与错误处理
  ok((await fetch(`${base}/api/datasets/b`, { method: "DELETE" })).status === 200, "删除数据集 b");
  ok((await fetch(`${base}/api/datasets/b`)).status === 404, "删除后查询 404");
  ok((await fetch(`${base}/api/datasets`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ id: "z" }) })).status === 400, "缺少 lasPath → 400");
  ok((await fetch(`${base}/api/tasks/task-nope`)).status === 404, "未知任务 → 404");

  console.log(`\nPointRTS smoke 通过：${checks} 项检查`);
} finally {
  await new Promise((resolve) => api.server.close(() => resolve()));
  await rm(dir, { recursive: true, force: true });
}

// TerrainRTS 冒烟测试：启动服务 → 注册 demo 数据集 → 实时瓦片/缓存/编辑/融合/API 校验
import http from "node:http";
import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { startApi } from "../dist/src/api.js";
import { decodeQuantizedMesh } from "../dist/src/core/terrain.js";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const dataDir = join(pkgRoot, "dist", "demo", "data");
const running = await startApi({ port: 0, quiet: true });
const base = running.url;
let checks = 0;
const assert = (cond, msg) => {
  checks++;
  if (!cond) {
    console.error(`FAIL ${msg}`);
    throw new Error(msg);
  }
  console.log(`  ok   ${msg}`);
};
function rawGet(path) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: running.port, path, method: "GET" }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}
const post = (path, body) =>
  fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

try {
  console.log(`terrainrts smoke: ${base}`);
  const health = await (await fetch(`${base}/api/health`)).json();
  assert(health.status === "ok", "GET /api/health -> ok");
  const docs = await (await fetch(`${base}/api/docs`)).json();
  assert(docs.endpoints.length >= 10, `GET /api/docs -> ${docs.endpoints.length} 个端点`);

  const files = (await readdir(dataDir)).filter((f) => /\.tiff?$/i.test(f)).sort();
  assert(files.length >= 2, `demo 数据: ${files.join(", ")}`);
  for (const f of files) {
    const id = f.replace(/\.tiff?$/i, "");
    const r = await post("/api/datasets", { id, name: id, demPath: join(dataDir, f) });
    assert(r.status === 201, `POST /api/datasets ${id} -> 201`);
  }
  const list = await (await fetch(`${base}/api/datasets`)).json();
  assert(list.datasets.length === files.length, `数据集列表 ${list.datasets.length} 个`);

  const lowId = files.find((f) => /low/.test(f))?.replace(/\.tiff?$/i, "") ?? "dem-low";
  const highId = files.find((f) => /high/.test(f))?.replace(/\.tiff?$/i, "") ?? "dem-high";
  const layer = await (await fetch(`${base}/terrain/${lowId}/layer.json`)).json();
  assert(layer.format === "quantized-mesh-1.0" && layer.scheme === "tms", "layer.json: quantized-mesh-1.0 / tms");
  const z = layer.maxzoom;
  const range = layer.available[z][0];
  const path = `/terrain/${lowId}/${z}/${range.startX}/${range.startY}.terrain`;
  const t0 = performance.now();
  const first = await rawGet(path);
  const ms = performance.now() - t0;
  assert(first.status === 200, `GET ${path} -> 200 (${ms.toFixed(0)}ms)`);
  assert(ms < 2000, `首次生成 < 2s (${ms.toFixed(0)}ms)`);
  assert(first.headers["content-encoding"] === "gzip", "Content-Encoding: gzip");
  assert(first.headers["x-terrain-cache"] === "miss", "首次为 cache miss");
  const mesh = decodeQuantizedMesh(gunzipSync(first.body));
  assert(mesh.vertexCount === 33 * 33 && mesh.indices.length === 32 * 32 * 2 * 3, `瓦片解码: ${mesh.vertexCount} 顶点 / ${mesh.indices.length / 3} 三角形`);

  const hits = [];
  for (let i = 0; i < 10; i++) {
    const t = performance.now();
    const r = await rawGet(path);
    hits.push(performance.now() - t);
    assert(r.headers["x-terrain-cache"] === "hit", `第 ${i + 1} 次命中缓存`);
  }
  hits.sort((a, b) => a - b);
  assert(hits[9] <= 200, `缓存命中 P95 ${hits[9].toFixed(1)}ms <= 200ms`);

  // 编辑：压平 + 法线
  const edit = await post(`/api/datasets/${lowId}/edits`, { flatten: { bbox: [116.1, 39.8, 116.3, 40.0], height: 88.8 }, normals: true });
  assert(edit.status === 200, "POST edits -> 200");
  const edited = await rawGet(path);
  assert(edited.headers["x-terrain-cache"] === "miss", "编辑后缓存失效");
  assert(!edited.body.equals(first.body), "编辑后瓦片内容变化");
  const layer2 = await (await fetch(`${base}/terrain/${lowId}/layer.json`)).json();
  assert(layer2.extensions.includes("octvertexnormals"), "layer.json 声明 octvertexnormals");
  const editedMesh = decodeQuantizedMesh(gunzipSync(edited.body));
  assert(editedMesh.extensions.length === 1 && editedMesh.extensions[0].id === 1, "瓦片含法线扩展 id=1");

  // 融合
  const fused = await post("/api/fusion", { id: "fused", name: "Fused", members: [highId, lowId] });
  assert(fused.status === 201, "POST /api/fusion -> 201");
  const fl = await (await fetch(`${base}/terrain/fused/layer.json`)).json();
  const fr = fl.available[fl.maxzoom][0];
  const ft = await rawGet(`/terrain/fused/${fl.maxzoom}/${fr.startX}/${fr.startY}.terrain`);
  assert(ft.status === 200, "融合数据集实时瓦片 -> 200");
  assert(decodeQuantizedMesh(gunzipSync(ft.body)).vertexCount === 33 * 33, "融合瓦片解码成功");

  const stats = await (await fetch(`${base}/api/cache/stats`)).json();
  assert(stats.hits > 0 && stats.misses > 0, `缓存统计 hits=${stats.hits} misses=${stats.misses} size=${stats.size}`);
  const cleared = await post("/api/cache/clear", {});
  assert((await cleared.json()).size === 0, "缓存已清空");
  assert((await rawGet(`/terrain/${lowId}/99/0/0.terrain`)).status === 404, "超层级瓦片 -> 404");
  assert((await rawGet(`/terrain/nope/0/0/0.terrain`)).status === 404, "未知数据集 -> 404");

  console.log(`smoke 通过：${checks} 项检查`);
} catch (err) {
  console.error(`smoke 失败: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
} finally {
  running.server.close();
}

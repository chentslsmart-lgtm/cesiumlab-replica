import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { startApi } from "../src/api.js";
import { decodeQuantizedMesh } from "../src/core/terrain.js";
import { geoTileBounds } from "../src/core/geo.js";
import { DEMO_BBOX, makeDemTiff } from "../src/core/fixtures.js";

function rawGet(port: number, path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c as Buffer));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("TerrainRTS HTTP API：数据集注册、实时瓦片、编辑、融合与缓存", async () => {
  const dir = await mkdtemp(join(tmpdir(), "trts-api-"));
  const dem = join(dir, "dem.tif");
  await writeFile(dem, makeDemTiff({ width: 65, height: 65, bbox: DEMO_BBOX }));
  const dem2 = join(dir, "dem2.tif");
  await writeFile(dem2, makeDemTiff({ width: 129, height: 129, bbox: [116.2, 39.9, 116.4, 40.05] }));
  const running = await startApi({ port: 0, quiet: true });
  const base = running.url;
  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.status, "ok");
    const docs = await (await fetch(`${base}/api/docs`)).json();
    assert.ok(Array.isArray(docs.endpoints) && docs.endpoints.length >= 10);

    // 注册数据集
    const post = (path: string, body: unknown): Promise<Response> =>
      fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const created = await post("/api/datasets", { id: "demo", name: "Demo", demPath: dem });
    assert.equal(created.status, 201);
    const ds = await created.json();
    assert.equal(ds.id, "demo");
    assert.equal(ds.maxzoom >= 8, true);
    const created2 = await post("/api/datasets", { id: "hi", demPath: dem2 });
    assert.equal(created2.status, 201);

    const list = await (await fetch(`${base}/api/datasets`)).json();
    assert.equal(list.datasets.length, 2);

    // layer.json
    const layerRes = await fetch(`${base}/terrain/demo/layer.json`);
    assert.equal(layerRes.status, 200);
    const layer = await layerRes.json();
    assert.equal(layer.format, "quantized-mesh-1.0");
    assert.ok(layer.tiles[0].includes("/terrain/demo/{z}/{x}/{y}.terrain"));

    // 实时瓦片（原始字节校验 gzip 与缓存头）：选覆盖编辑区域中心 (116.2, 39.9) 的瓦片
    const z = layer.maxzoom;
    let tx = layer.available[z][0].startX;
    let ty = layer.available[z][0].startY;
    for (const rr of layer.available[z]) {
      for (let y = rr.startY; y <= rr.endY; y++) {
        for (let x = rr.startX; x <= rr.endX; x++) {
          const b = geoTileBounds(z, x, y);
          if (116.2 >= b[0] && 116.2 <= b[2] && 39.9 >= b[1] && 39.9 <= b[3]) {
            tx = x;
            ty = y;
          }
        }
      }
    }
    const tilePath = `/terrain/demo/${z}/${tx}/${ty}.terrain`;
    const t1 = await rawGet(running.port, tilePath);
    assert.equal(t1.status, 200);
    assert.equal(t1.headers["content-encoding"], "gzip");
    assert.equal(t1.headers["content-type"], "application/vnd.quantized-mesh");
    assert.equal(t1.headers["x-terrain-cache"], "miss");
    const mesh = decodeQuantizedMesh(gunzipSync(t1.body));
    assert.equal(mesh.vertexCount, 33 * 33);
    const t2 = await rawGet(running.port, tilePath);
    assert.equal(t2.headers["x-terrain-cache"], "hit");
    assert.deepEqual(t2.body, t1.body);

    const stats = await (await fetch(`${base}/api/cache/stats`)).json();
    assert.ok(stats.hits >= 1 && stats.misses >= 1);

    // 编辑：压平后瓦片内容变化
    const editRes = await post("/api/datasets/demo/edits", { flatten: { bbox: [116.1, 39.8, 116.3, 40.0], height: 66.6 } });
    assert.equal(editRes.status, 200);
    const edited = await editRes.json();
    assert.equal(edited.edits.flatten[0].height, 66.6);
    const t3 = await rawGet(running.port, tilePath);
    assert.equal(t3.headers["x-terrain-cache"], "miss", "编辑后缓存失效");
    assert.notDeepEqual(t3.body, t1.body);
    const editedMesh = decodeQuantizedMesh(gunzipSync(t3.body));
    const step = (editedMesh.header.maximumHeight - editedMesh.header.minimumHeight) / 32767;
    const tb = geoTileBounds(z, tx, ty);
    let hits = 0;
    for (let k = 0; k < editedMesh.vertexCount; k++) {
      const lon = tb[0] + (editedMesh.u[k]! / 32767) * (tb[2] - tb[0]);
      const lat = tb[1] + (editedMesh.v[k]! / 32767) * (tb[3] - tb[1]);
      if (lon >= 116.1 && lon <= 116.3 && lat >= 39.8 && lat <= 40.0) {
        assert.ok(Math.abs(editedMesh.heights[k]! - 66.6) <= step + 1e-3, "压平区域高度正确");
        hits++;
      }
    }
    assert.ok(hits > 0, "覆盖压平区域顶点");

    // 清除编辑
    const cleared = await fetch(`${base}/api/datasets/demo/edits`, { method: "DELETE" });
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json()).edits.flatten.length, 0);

    // 融合数据集
    const fused = await post("/api/fusion", { id: "fused", name: "Fused", members: ["hi", "demo"] });
    assert.equal(fused.status, 201);
    const fusedInfo = await fused.json();
    assert.deepEqual(fusedInfo.members, ["hi", "demo"]);
    const fusedLayer = await (await fetch(`${base}/terrain/fused/layer.json`)).json();
    assert.equal(fusedLayer.name, "Fused");
    const fr = fusedLayer.available[fusedLayer.maxzoom][0];
    const ft = await rawGet(running.port, `/terrain/fused/${fusedLayer.maxzoom}/${fr.startX}/${fr.startY}.terrain`);
    assert.equal(ft.status, 200);
    assert.equal(decodeQuantizedMesh(gunzipSync(ft.body)).vertexCount, 33 * 33);

    // 清空缓存
    const cacheClear = await post("/api/cache/clear", {});
    assert.equal(cacheClear.status, 200);
    assert.equal((await cacheClear.json()).size, 0);

    // 错误处理
    assert.equal((await fetch(`${base}/terrain/nope/layer.json`)).status, 404);
    assert.equal((await fetch(`${base}/terrain/demo/0/99/0.terrain`)).status, 404);
    assert.equal((await fetch(`${base}/terrain/demo/99/0/0.terrain`)).status, 404);
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
    assert.equal((await post("/api/datasets", { id: "demo", demPath: dem })).status, 400, "重复 id 返回 400");
    assert.equal((await post("/api/datasets", { id: "bad", demPath: "/no/such/file.tif" })).status, 500);
    assert.equal((await post("/api/fusion", { id: "f2", members: ["hi"] })).status, 400);
    assert.equal((await fetch(`${base}/api/datasets/demo`, { method: "DELETE" })).status, 200);
    assert.equal((await fetch(`${base}/api/datasets/demo`)).status, 404);
  } finally {
    running.server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

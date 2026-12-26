// 分发服务冒烟测试：启动服务 → 校验 /api/layers、地形瓦片、影像瓦片、3D Tiles 内容、路径穿越防护
import http from "node:http";
import { gunzipSync } from "node:zlib";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startServer } from "../dist/src/core/server.js";
import { xyzTileForLonLat } from "../dist/src/core/geo.js";
import { decodeQuantizedMesh } from "../dist/src/core/terrain.js";
import { countTiles } from "../dist/src/core/tileset.js";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const root = join(pkgRoot, "dist", "demo");
const running = await startServer({ root, port: 0, quiet: true });
const base = running.url;
let checks = 0;

function assert(cond, msg) {
  checks++;
  if (!cond) {
    console.error(`FAIL ${msg}`);
    process.exitCode = 1;
    throw new Error(msg);
  }
  console.log(`  ok   ${msg}`);
}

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

try {
  console.log(`smoke: ${base} (root=${root})`);
  const health = await (await fetch(`${base}/api/health`)).json();
  assert(health.status === "ok", "GET /api/health -> ok");

  const layers = await (await fetch(`${base}/api/layers`)).json();
  assert(layers.terrain && layers.terrain.url === "/terrain/", "GET /api/layers 发现地形");
  assert(layers.imagery.length >= 1, `GET /api/layers 发现影像 (${layers.imagery.length})`);
  assert(layers.tilesets.length >= 3, `GET /api/layers 发现 3D Tiles (${layers.tilesets.length})`);

  // 地形
  const layerJson = await (await fetch(`${base}/terrain/layer.json`)).json();
  assert(layerJson.format === "quantized-mesh-1.0" && layerJson.scheme === "tms", "layer.json: quantized-mesh-1.0 / tms");
  const z = layerJson.maxzoom;
  const range = layerJson.available[z][0];
  const tilePath = `/terrain/${z}/${range.startX}/${range.startY}.terrain`;
  const tileRes = await rawGet(tilePath);
  assert(tileRes.status === 200, `GET ${tilePath} -> 200`);
  assert(tileRes.headers["content-encoding"] === "gzip", "地形瓦片 Content-Encoding: gzip");
  const mesh = decodeQuantizedMesh(gunzipSync(tileRes.body));
  assert(mesh.vertexCount === 33 * 33 && mesh.indices.length > 0, `地形瓦片解码: ${mesh.vertexCount} 顶点`);

  // 影像
  for (const img of layers.imagery) {
    const [w, s, e, n] = img.bounds;
    const t = xyzTileForLonLat(img.maxzoom, (w + e) / 2, (s + n) / 2);
    const url = img.url.replace("{z}", img.maxzoom).replace("{x}", t.x).replace("{y}", t.y);
    const r = await fetch(`${base}${url}`);
    assert(r.status === 200, `GET ${url} -> 200`);
    const buf = Buffer.from(await r.arrayBuffer());
    const magic = img.format === "png" ? buf.subarray(0, 4).toString("hex") === "89504e47" : buf.length > 100;
    assert(magic, `影像瓦片 ${img.name} 格式有效 (${buf.length}B)`);
  }

  // 3D Tiles：tileset.json 引用的全部 content 均可获取
  for (const ts of layers.tilesets) {
    const res = await fetch(`${base}${ts.url}`);
    assert(res.status === 200, `GET ${ts.url} -> 200`);
    const tileset = await res.json();
    const uris = [];
    const walk = (t) => {
      if (t.content && t.content.uri) uris.push(t.content.uri);
      for (const c of t.children || []) walk(c);
    };
    walk(tileset.root);
    assert(uris.length > 0 && countTiles(tileset) >= 1, `tileset ${ts.name}: ${countTiles(tileset)} 节点 / ${uris.length} 内容`);
    const dir = ts.url.replace(/tileset\.json$/, "");
    for (const uri of uris) {
      const r = await fetch(`${base}${dir}${uri}`);
      assert(r.status === 200, `GET ${dir}${uri} -> 200`);
    }
  }

  // 预览页
  const viewerRes = await fetch(`${base}/viewer/`);
  assert(viewerRes.status === 200 && (await viewerRes.text()).includes("Cesium.js"), "GET /viewer/ -> 预览页");
  const cesiumRes = await fetch(`${base}/viewer/cesium/Cesium.js`, { method: "HEAD" });
  assert(cesiumRes.status === 200, "GET /viewer/cesium/Cesium.js -> 200");

  // 路径穿越
  for (const bad of ["/..%2f..%2fpackage.json", "/terrain/../../package.json", "/%2e%2e/package.json"]) {
    const r = await rawGet(bad);
    assert(r.status === 400 || r.status === 404, `路径穿越 ${bad} -> ${r.status}`);
  }
  const missing = await fetch(`${base}/terrain/99/0/0.terrain`);
  assert(missing.status === 404, "不存在瓦片 -> 404");

  if (!process.exitCode) console.log(`smoke 通过：${checks} 项检查`);
} catch (err) {
  console.error(`smoke 失败: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
} finally {
  running.server.close();
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverLayers, safeResolve, startServer } from "../src/core/server.js";

test("safeResolve 拦截路径穿越与非法路径", () => {
  const root = "/tmp/cl-root";
  assert.equal(safeResolve(root, "/a/b.txt"), "/tmp/cl-root/a/b.txt");
  assert.equal(safeResolve(root, "/"), root);
  assert.equal(safeResolve(root, "/a/b.txt?x=1"), "/tmp/cl-root/a/b.txt");
  for (const bad of ["/../etc/passwd", "/a/../../x", "/%2e%2e/x", "/a%2f..%2f..%2fx", "/a\\b", "/a%00b", "/%E0%A4%A"]) {
    assert.equal(safeResolve(root, bad), null, `应拒绝 ${bad}`);
  }
  // 绝对路径不逃出根目录
  assert.equal(safeResolve(root, "//etc/passwd"), "/tmp/cl-root/etc/passwd");
});

test("discoverLayers 空目录返回空集合", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-srv-"));
  try {
    const layers = await discoverLayers(dir);
    assert.equal(layers.terrain, null);
    assert.deepEqual(layers.imagery, []);
    assert.deepEqual(layers.tilesets, []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("startServer：健康检查、静态文件、404、方法限制与 CORS", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-srv-"));
  try {
    await mkdir(join(dir, "sub"), { recursive: true });
    await writeFile(join(dir, "hello.json"), JSON.stringify({ hi: 1 }));
    await writeFile(join(dir, "sub", "page.html"), "<h1>ok</h1>");
    // 伪造一个影像元数据，验证自动发现
    await mkdir(join(dir, "imagery", "demo"), { recursive: true });
    await writeFile(
      join(dir, "imagery", "demo", "metadata.json"),
      JSON.stringify({
        name: "demo",
        scheme: "xyz",
        projection: "EPSG:3857",
        tileSize: 256,
        format: "png",
        extension: "png",
        minzoom: 0,
        maxzoom: 3,
        bounds: [116, 39.7, 116.5, 40.2],
        tiles: 1,
      }),
    );
    const running = await startServer({ root: dir, port: 0, quiet: true });
    const base = running.url;
    try {
      const health = await (await fetch(`${base}/api/health`)).json();
      assert.equal(health.status, "ok");
      assert.equal(health.service, "cesiumlab-replica");

      const layers = await (await fetch(`${base}/api/layers`)).json();
      assert.equal(layers.terrain, null);
      assert.equal(layers.imagery.length, 1);
      assert.equal(layers.imagery[0].url, "/imagery/demo/{z}/{x}/{y}.png");

      const json = await fetch(`${base}/hello.json`);
      assert.equal(json.status, 200);
      assert.match(json.headers.get("content-type") ?? "", /application\/json/);
      assert.deepEqual(await json.json(), { hi: 1 });
      assert.equal(json.headers.get("access-control-allow-origin"), "*");

      const html = await fetch(`${base}/sub/page.html`);
      assert.equal(html.status, 200);
      assert.match(html.headers.get("content-type") ?? "", /text\/html/);
      assert.equal(await html.text(), "<h1>ok</h1>");

      const notFound = await fetch(`${base}/nope.txt`);
      assert.equal(notFound.status, 404);

      const traversal = await fetch(`${base}/..%2f..%2fpackage.json`);
      assert.ok([400, 403, 404].includes(traversal.status));

      const post = await fetch(`${base}/api/health`, { method: "POST" });
      assert.ok([405, 400].includes(post.status), `POST 应被拒绝，实际 ${post.status}`);
    } finally {
      running.server.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

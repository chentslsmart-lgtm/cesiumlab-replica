import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import {
  computeOctNormals,
  cutHole,
  fillHoles,
  flattenHeights,
  octDecodeNormal,
  octEncodeNormal,
} from "../src/core/terrainEdit.js";
import { decodeQuantizedMesh, encodeQuantizedMesh, sliceTerrain } from "../src/core/terrain.js";
import { earClip, sliceBuildings } from "../src/core/buildings.js";
import { decodeB3dm } from "../src/core/b3dm.js";
import { parseGlb } from "../src/core/gltf.js";
import { sliceGlbModel } from "../src/core/glbModel.js";
import { buildPinGlb } from "../src/core/i3dm.js";
import { extractIfcGeometry, parseIfc, sliceIfc } from "../src/core/ifc.js";
import { mergeTilesets } from "../src/core/merge.js";
import { sliceModel } from "../src/core/obj.js";
import { launchDesktop } from "../src/core/desktop.js";
import { DEMO_BBOX, makeDbf, makeIfcSample, makeObjHouse, makeShpPolygons } from "../src/core/fixtures.js";
import type { LayerJson } from "../src/core/terrain.js";
import type { Tileset } from "../src/core/tileset.js";

// ---------- 地形编辑算子 ----------

test("oct 法线编码/解码往返", () => {
  const cases: Array<[number, number, number]> = [
    [0, 0, 1],
    [0.6, 0, 0.8],
    [-0.5, 0.5, Math.SQRT1_2],
    [0, -1, 0],
  ];
  for (const [x, y, z] of cases) {
    const [sx, sy] = octEncodeNormal(x, y, z);
    const [dx, dy, dz] = octDecodeNormal(sx, sy);
    assert.ok(Math.abs(dx - x) < 0.03 && Math.abs(dy - y) < 0.03 && Math.abs(dz - z) < 0.03, `oct 往返 (${x},${y},${z}) -> (${dx},${dy},${dz})`);
  }
});

test("flattenHeights / cutHole / fillHoles 行为", () => {
  const grid = 9;
  const bounds: [number, number, number, number] = [116, 39, 116.4, 39.4];
  const h = new Float32Array(grid * grid);
  for (let j = 0; j < grid; j++) for (let i = 0; i < grid; i++) h[j * grid + i] = 100 + j;
  const flat = flattenHeights(h, grid, bounds, [116.1, 39.1, 116.2, 39.2], 50);
  assert.equal(flat[0], 100);
  // 中心顶点被压平
  assert.equal(flat[4 * grid + 4], 50);
  assert.equal(h[4 * grid + 4], 104, "不修改原数组");
  const cut = cutHole(h, grid, bounds, [116.1, 39.1, 116.2, 39.2]);
  assert.ok(Number.isNaN(cut[4 * grid + 4]));
  const filled = fillHoles(cut, grid);
  assert.ok([...filled].every((v) => Number.isFinite(v)), "补洞后无 NaN");
  assert.ok(Math.abs(filled[4 * grid + 4]! - 104) < 2, "补洞值接近原高度");
  // 洞外顶点保持不变，洞内顶点全部有限
  for (let j = 0; j < grid; j++) {
    for (let i = 0; i < grid; i++) {
      const inHole = i >= 2 && i <= 4 && j >= 2 && j <= 4;
      const v = filled[j * grid + i]!;
      assert.ok(Number.isFinite(v));
      if (!inHole) assert.ok(Math.abs(v - h[j * grid + i]!) < 1e-6, "洞外顶点不变");
    }
  }
});

test("encodeQuantizedMesh 法线扩展（id=1）与洞遮罩", () => {
  const grid = 9;
  const bounds: [number, number, number, number] = [116, 39, 116.1, 39.1];
  const h = new Float32Array(grid * grid).fill(100);
  const normals = computeOctNormals(h, grid, bounds);
  const { buffer } = encodeQuantizedMesh(h, grid, bounds, { normals });
  const mesh = decodeQuantizedMesh(buffer);
  assert.equal(mesh.extensions.length, 1);
  assert.equal(mesh.extensions[0]!.id, 1);
  assert.equal(mesh.extensions[0]!.data.length, grid * grid * 2);
  // 平坦地形法线朝上 → oct(0,0,1) ≈ (128,128)
  const [dx, dy, dz] = octDecodeNormal(mesh.extensions[0]!.data[0]!, mesh.extensions[0]!.data[1]!);
  assert.ok(dz > 0.99 && Math.abs(dx) < 0.05 && Math.abs(dy) < 0.05);

  // 洞遮罩：中心 3x3 顶点全部置 1 → 覆盖它的 8 个三角形被跳过（每个 2 三角形 → 少 8）
  const mask = new Uint8Array(grid * grid);
  for (let j = 3; j <= 5; j++) for (let i = 3; i <= 5; i++) mask[j * grid + i] = 1;
  const full = (grid - 1) * (grid - 1) * 2;
  const holed = decodeQuantizedMesh(encodeQuantizedMesh(h, grid, bounds, { mask }).buffer);
  assert.ok(holed.indices.length / 3 < full, `挖洞后三角形数 ${holed.indices.length / 3} < ${full}`);
  assert.equal(holed.vertexCount, grid * grid, "顶点总数不变");
});

test("sliceTerrain 编辑算子：压平精度 ≤ 量化步长；补洞无洞；法线写入 layer.json", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-edit-"));
  try {
    const dem = join(dir, "dem.tif");
    const { makeDemTiff } = await import("../src/core/fixtures.js");
    await writeFile(dem, makeDemTiff({ width: 65, height: 65, bbox: DEMO_BBOX }));
    const out = join(dir, "t");
    const res = await sliceTerrain(dem, out, {
      name: "edited",
      edit: {
        flatten: { bbox: [116.15, 39.85, 116.35, 40.05], height: 88.5 },
        normals: true,
      },
    });
    const layer = JSON.parse(await readFile(join(out, "layer.json"), "utf8")) as LayerJson;
    assert.deepEqual(layer.extensions, ["octvertexnormals"]);
    const z = res.maxZoom;
    let flatHits = 0;
    let extChecked = 0;
    const { geoTileBounds } = await import("../src/core/geo.js");
    for (const r of layer.available[z]!) {
      for (let y = r.startY; y <= r.endY; y++) {
        for (let x = r.startX; x <= r.endX; x++) {
          const t = decodeQuantizedMesh(
            gunzipSync(await readFile(join(out, String(z), String(x), `${y}.terrain`))),
          );
          assert.equal(t.extensions.length, 1, "每块瓦片含法线扩展");
          extChecked++;
          const step = (t.header.maximumHeight - t.header.minimumHeight) / 32767;
          const tb = geoTileBounds(z, x, y);
          for (let k = 0; k < t.vertexCount; k++) {
            const lon = tb[0] + (t.u[k]! / 32767) * (tb[2] - tb[0]);
            const lat = tb[1] + (t.v[k]! / 32767) * (tb[3] - tb[1]);
            if (lon > 116.2 && lon < 116.3 && lat > 39.9 && lat < 40.0) {
              assert.ok(Math.abs(t.heights[k]! - 88.5) <= step + 1e-3, `压平误差 ${Math.abs(t.heights[k]! - 88.5)} <= ${step}`);
              flatHits++;
            }
          }
        }
      }
    }
    assert.ok(extChecked > 0);
    assert.ok(flatHits > 0, "找到压平区域顶点");

    // 挖洞 + 补洞：三角形数完整且无 NaN
    const out2 = join(dir, "t2");
    const res2 = await sliceTerrain(dem, out2, {
      name: "filled",
      edit: { hole: { bbox: [116.15, 39.85, 116.35, 40.05] }, fillHoles: true, normals: true },
    });
    const layer2 = JSON.parse(await readFile(join(out2, "layer.json"), "utf8")) as LayerJson;
    const r2 = layer2.available[res2.maxZoom]![0]!;
    const t2 = decodeQuantizedMesh(
      gunzipSync(await readFile(join(out2, String(res2.maxZoom), String(r2.startX), `${r2.startY}.terrain`))),
    );
    assert.equal(t2.indices.length, 32 * 32 * 2 * 3, "补洞后网格完整");
    assert.ok([...t2.heights].every((v) => Number.isFinite(v)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- 建筑体块 ----------

test("earClip：凸/凹多边形三角化数量正确", () => {
  const square: Array<[number, number]> = [[0, 0], [10, 0], [10, 10], [0, 10]];
  assert.equal(earClip(square).length / 3, 2);
  assert.equal(earClip([...square].reverse()).length / 3, 2, "顺时针输入也能三角化");
  const lShape: Array<[number, number]> = [[0, 0], [10, 0], [10, 4], [4, 4], [4, 10], [0, 10]];
  const tris = earClip(lShape);
  assert.equal(tris.length / 3, 4, "6 边形 → 4 个三角形");
  assert.ok(tris.every((i) => i >= 0 && i < 6));
});

test("sliceBuildings：b3dm 含 _BATCHID、Batch Table 与正确几何量", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-block-"));
  try {
    const polys = [
      { rings: [[[116.1, 39.9], [116.11, 39.9], [116.11, 39.91], [116.1, 39.91], [116.1, 39.9]] as Array<[number, number]>] },
      { rings: [[[116.2, 39.95], [116.22, 39.95], [116.22, 39.96], [116.2, 39.96], [116.2, 39.95]] as Array<[number, number]>] },
    ];
    const shpPath = join(dir, "b.shp");
    await writeFile(shpPath, makeShpPolygons(polys));
    await writeFile(
      join(dir, "b.dbf"),
      makeDbf(
        [{ name: "NAME", type: "C", length: 12 }, { name: "HEIGHT", type: "N", length: 8, decimals: 1 }],
        [{ NAME: "A", HEIGHT: 24 }, { NAME: "B", HEIGHT: 50 }],
      ),
    );
    const out = join(dir, "out");
    const res = await sliceBuildings(shpPath, out, { heightField: "HEIGHT", name: "blocks" });
    assert.equal(res.buildings, 2);
    assert.equal(res.heights.min, 24);
    assert.equal(res.heights.max, 50);
    // 每栋矩形：顶面 4 顶点 + 侧面 4×4 顶点 = 20 顶点；三角形 (4-2)+2*4 = 10
    assert.equal(res.vertices, 40);
    assert.equal(res.triangles, 20);

    const buf = await readFile(join(out, "blocks.b3dm"));
    const d = decodeB3dm(buf);
    assert.equal(d.featureTableJson.BATCH_LENGTH, 2);
    const attrs = (d.gltf.json.meshes as Array<{ primitives: Array<{ attributes: Record<string, number> }> }>)[0]!.primitives[0]!.attributes;
    assert.ok(attrs._BATCHID !== undefined, "GLB 含 _BATCHID");
    // Batch Table 位于 Feature Table JSON 之后
    const ftLen = buf.readUInt32LE(12);
    const btLen = buf.readUInt32LE(20);
    assert.ok(btLen > 0);
    const bt = JSON.parse(buf.toString("utf8", 28 + ftLen, 28 + ftLen + btLen).trim()) as { height: number[]; name: string[] };
    assert.deepEqual(bt.height, [24, 50]);
    assert.deepEqual(bt.name, ["A", "B"]);

    // 3D Tiles 1.1：输出 GLB
    const out11 = join(dir, "out11");
    const res11 = await sliceBuildings(shpPath, out11, { heightField: "HEIGHT", tilesVersion: "1.1", name: "blocks11" });
    assert.equal(res11.tilesVersion, "1.1");
    const ts = JSON.parse(await readFile(join(out11, "tileset.json"), "utf8")) as Tileset;
    assert.equal(ts.asset.version, "1.1");
    assert.equal(ts.root.content!.uri, "blocks11.glb");
    const info = parseGlb(await readFile(join(out11, "blocks11.glb")));
    assert.equal((info.json.asset as { version: string }).version, "2.0");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- GLB / GLTF 入库 ----------

test("sliceGlbModel：GLB → b3dm（1.0）与 GLB（1.1）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-glb-"));
  try {
    const glbPath = join(dir, "pin.glb");
    await writeFile(glbPath, buildPinGlb());
    const out10 = join(dir, "o10");
    const r10 = await sliceGlbModel(glbPath, out10, { lon: 116.2, lat: 40.0, height: 50, name: "pin" });
    assert.equal(r10.tilesVersion, "1.0");
    const d = decodeB3dm(await readFile(join(out10, "pin.b3dm")));
    assert.equal((d.gltf.json.asset as { version: string }).version, "2.0");
    assert.ok(d.rtcCenter && Math.abs(d.rtcCenter[0]! - r10.origin.ecef[0]) < 1e-6);

    const out11 = join(dir, "o11");
    const r11 = await sliceGlbModel(glbPath, out11, { lon: 116.2, lat: 40.0, name: "pin", tilesVersion: "1.1" });
    assert.equal(r11.tilesVersion, "1.1");
    const ts = JSON.parse(await readFile(join(out11, "tileset.json"), "utf8")) as Tileset;
    assert.equal(ts.asset.version, "1.1");
    assert.equal(ts.root.content!.uri, "pin.glb");
    await stat(join(out11, "pin.glb"));

    // .gltf（内嵌 base64 buffer）也能入库
    const glb = buildPinGlb();
    const info = parseGlb(glb);
    const jsonLen = glb.readUInt32LE(12);
    const bin = glb.subarray(20 + jsonLen + 8);
    const gltf = { ...info.json, buffers: [{ byteLength: bin.length, uri: `data:application/octet-stream;base64,${bin.toString("base64")}` }] };
    const gltfPath = join(dir, "pin.gltf");
    await writeFile(gltfPath, JSON.stringify(gltf));
    const rGltf = await sliceGlbModel(gltfPath, join(dir, "og"), { lon: 116.2, lat: 40.0, name: "p" });
    assert.ok(rGltf.bytes > 100);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- IFC ----------

test("parseIfc / extractIfcGeometry / sliceIfc", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-ifc-"));
  try {
    const text = makeIfcSample();
    const entities = parseIfc(text);
    assert.ok(entities.size > 20);
    const geom = extractIfcGeometry(entities);
    assert.equal(geom.faces.length, 3, "3 个 IFCFACE");
    assert.ok(Math.abs(geom.color[0] - 0.8) < 1e-9 && Math.abs(geom.color[1] - 0.35) < 1e-9);
    const ifcPath = join(dir, "sample.ifc");
    await writeFile(ifcPath, text);
    const out = join(dir, "out");
    const res = await sliceIfc(ifcPath, out, { lon: 116.3, lat: 39.83, height: 20, name: "ifc" });
    assert.equal(res.faces, 3);
    assert.equal(res.vertices, 12);
    assert.equal(res.triangles, 6);
    const d = decodeB3dm(await readFile(join(out, "ifc.b3dm")));
    const mats = d.gltf.json.materials as Array<{ pbrMetallicRoughness: { baseColorFactor: number[] } }>;
    const c = mats[0]!.pbrMetallicRoughness.baseColorFactor;
    assert.ok(Math.abs(c[0]! - 0.8) < 1e-6 && Math.abs(c[1]! - 0.35) < 1e-6);
    const badIfc = join(dir, "bad.ifc");
    await writeFile(badIfc, "not an ifc file");
    await assert.rejects(() => sliceIfc(badIfc, join(dir, "bad-out"), { lon: 0, lat: 0 }), /ISO-10303-21/);
    await assert.rejects(() => sliceIfc(ifcPath.replace("sample.ifc", "nope.ifc"), out, { lon: 0, lat: 0 }), /ENOENT|no such file/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- 整编 / 顶层重建 ----------

test("mergeTilesets：外部 tileset 引用与扁平模式", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-merge-"));
  try {
    const { obj, mtl } = makeObjHouse();
    const objPath = join(dir, "house.obj");
    await writeFile(objPath, obj);
    await writeFile(join(dir, "house.mtl"), mtl);
    const a = join(dir, "src", "a");
    const b = join(dir, "src", "b");
    await sliceModel(objPath, a, { lon: 116.1, lat: 39.9, name: "a" });
    await sliceModel(objPath, b, { lon: 116.3, lat: 40.0, name: "b" });

    const out = join(dir, "merged");
    const res = await mergeTilesets(join(dir, "src"), out, { name: "all" });
    assert.equal(res.sources, 2);
    const ts = JSON.parse(await readFile(join(out, "tileset.json"), "utf8")) as Tileset;
    assert.equal(ts.root.children!.length, 2);
    assert.ok(ts.root.boundingVolume.box!.length === 12);
    assert.ok(ts.geometricError > 0);
    // 外部 tileset 引用路径相对于 out 可解析
    for (const c of ts.root.children!) {
      const p = join(out, c.content!.uri);
      const sub = JSON.parse(await readFile(p, "utf8")) as Tileset;
      assert.equal(sub.asset.version, "1.0");
    }
    // 扁平模式：子根节点直接挂载，content 指向子目录里的 b3dm
    const out2 = join(dir, "merged-flat");
    const res2 = await mergeTilesets(join(dir, "src"), out2, { external: false });
    assert.equal(res2.sources, 2);
    const ts2 = JSON.parse(await readFile(join(out2, "tileset.json"), "utf8")) as Tileset;
    for (const c of ts2.root.children!) {
      assert.ok(c.content && c.content.uri.endsWith(".b3dm"));
      await stat(join(out2, c.content.uri));
    }
    await assert.rejects(() => mergeTilesets(join(dir, "empty-src"), join(dir, "m3")), /没有找到/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------- 桌面壳 ----------

test("launchDesktop（不打开浏览器）：服务可用并可停止", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-desktop-"));
  try {
    await writeFile(join(dir, "index.html"), "<h1>desktop</h1>");
    const session = await launchDesktop({ root: dir, port: 0, open: false, quiet: true });
    try {
      const health = await (await fetch(`${session.url}api/health`)).json();
      assert.equal(health.status, "ok");
      const page = await (await fetch(`${session.url}index.html`)).text();
      assert.equal(page, "<h1>desktop</h1>");
    } finally {
      session.stop();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

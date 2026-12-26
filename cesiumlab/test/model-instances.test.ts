import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMtl, parseObj, sliceModel } from "../src/core/obj.js";
import { decodeB3dm } from "../src/core/b3dm.js";
import { buildPinGlb, decodeI3dm, encodeI3dm, sliceInstances } from "../src/core/i3dm.js";
import { parseGlb } from "../src/core/gltf.js";
import { parseDbf, parseShp } from "../src/core/shp.js";
import { makeDbf, makeObjHouse, makeShpPoints } from "../src/core/fixtures.js";
import { lonLatToEcef } from "../src/core/geo.js";
import type { Tileset } from "../src/core/tileset.js";

test("parseObj / parseMtl：分组、材质、顶点与法线", () => {
  const { obj, mtl } = makeObjHouse();
  const mats = parseMtl(mtl);
  assert.ok(mats.size >= 2, "至少两种材质");
  const parsed = parseObj(obj);
  assert.ok(parsed.groups.length >= 2);
  assert.ok(parsed.mtllibs.length >= 1);
  let verts = 0;
  let tris = 0;
  for (const g of parsed.groups) {
    assert.equal(g.positions.length % 3, 0);
    assert.equal(g.normals.length, g.positions.length);
    assert.equal(g.uvs.length / 2, g.positions.length / 3);
    assert.equal(g.indices.length % 3, 0);
    assert.ok(g.indices.every((i) => i < g.positions.length / 3));
    verts += g.positions.length / 3;
    tris += g.indices.length / 3;
  }
  assert.ok(verts > 0 && tris > 0);
  assert.ok(parsed.groups.every((g) => mats.has(g.material) || g.material === "default"));
});

test("parseObj 支持负索引与多边形三角化", () => {
  const text = ["v 0 0 0", "v 1 0 0", "v 1 0 1", "v 0 0 1", "f -4 -3 -2 -1"].join("\n");
  const parsed = parseObj(text);
  assert.equal(parsed.groups.length, 1);
  assert.equal(parsed.groups[0]!.indices.length, 6, "四边形拆为 2 个三角形");
  assert.equal(parsed.groups[0]!.positions.length, 12);
});

test("sliceModel：OBJ → b3dm + tileset.json，回读 GLB 与材质", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-model-"));
  try {
    const { obj, mtl } = makeObjHouse();
    const objPath = join(dir, "house.obj");
    await writeFile(objPath, obj);
    await writeFile(join(dir, "house.mtl"), mtl);
    const out = join(dir, "out");
    const lon = 116.19, lat = 40.01, height = 55;
    const res = await sliceModel(objPath, out, { lon, lat, height, name: "house" });

    assert.equal(res.name, "house");
    assert.ok(res.vertices > 0 && res.triangles > 0);
    assert.ok(res.materials.length >= 2);
    assert.ok(res.sizeMeters[0] > 0 && res.sizeMeters[1] > 0 && res.sizeMeters[2] > 0);
    const want = lonLatToEcef(lon, lat, height);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(res.origin.ecef[k]! - want[k]!) < 1e-6);

    const tileset = JSON.parse(await readFile(join(out, "tileset.json"), "utf8")) as Tileset;
    assert.equal(tileset.root.content!.uri, "house.b3dm");
    assert.equal(tileset.root.geometricError, 0);
    assert.equal(tileset.root.boundingVolume.box!.length, 12);

    const b3dm = decodeB3dm(await readFile(join(out, "house.b3dm")));
    assert.equal(b3dm.version, 1);
    assert.equal(b3dm.glbOffset % 8, 0);
    assert.ok(b3dm.rtcCenter);
    for (let k = 0; k < 3; k++) assert.ok(Math.abs(b3dm.rtcCenter[k]! - want[k]!) < 1e-6);
    const gltf = b3dm.gltf;
    assert.equal((gltf.json.asset as { version: string }).version, "2.0");
    const meshes = gltf.json.meshes as Array<{ primitives: Array<{ material: number }> }>;
    assert.ok(meshes.length >= 1);
    const prims = meshes.reduce((s, m) => s + m.primitives.length, 0);
    assert.equal(prims, res.materials.length, "每个材质一个 primitive");
    const gltfMats = gltf.json.materials as Array<{ name: string; pbrMetallicRoughness: { baseColorFactor: number[] } }>;
    assert.equal(gltfMats.length, res.materials.length);
    for (const m of gltfMats) {
      assert.equal(m.pbrMetallicRoughness.baseColorFactor.length, 4);
      assert.equal(m.pbrMetallicRoughness.baseColorFactor[3], 1);
    }
    assert.ok(gltf.binLength > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sliceModel 拒绝无面 OBJ", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-model-"));
  try {
    const p = join(dir, "empty.obj");
    await writeFile(p, "v 0 0 0\nv 1 0 0\n");
    await assert.rejects(() => sliceModel(p, join(dir, "o"), { lon: 116, lat: 40 }), /没有可用的面/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("SHP 点与 DBF 属性解析", () => {
  const pts = Array.from({ length: 10 }, (_, i) => ({ x: 116.3 + i * 0.01, y: 39.87 + i * 0.005 }));
  const shp = parseShp(makeShpPoints(pts));
  assert.equal(shp.shapeType, 1);
  assert.equal(shp.features.length, 10);
  for (let i = 0; i < 10; i++) {
    assert.ok(Math.abs(shp.features[i]!.x - pts[i]!.x) < 1e-12);
    assert.ok(Math.abs(shp.features[i]!.y - pts[i]!.y) < 1e-12);
    assert.equal(shp.features[i]!.kind, "point");
  }
  const dbf = parseDbf(
    makeDbf(
      [
        { name: "NAME", type: "C", length: 12 },
        { name: "HEIGHT", type: "N", length: 10, decimals: 2 },
      ],
      pts.map((_, i) => ({ NAME: `M${i + 1}`, HEIGHT: 50 + i })),
    ),
  );
  assert.equal(dbf.fields.length, 2);
  assert.equal(dbf.records.length, 10);
  assert.equal(dbf.records[0]!.NAME, "M1");
  assert.equal(dbf.records[9]!.HEIGHT, 59);
  assert.throws(() => parseShp(Buffer.alloc(120)), /9994/);
});

test("buildPinGlb 是合法 GLB", () => {
  const glb = buildPinGlb();
  const info = parseGlb(glb);
  assert.equal((info.json.asset as { version: string }).version, "2.0");
  assert.ok(info.binLength > 0);
  assert.ok(glb.length % 4 === 0);
});

test("sliceInstances：SHP + DBF → i3dm，实例数与高度字段生效", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-inst-"));
  try {
    const count = 10;
    const pts = Array.from({ length: count }, (_, i) => {
      const a = (i / count) * Math.PI * 2;
      return { x: 116.33 + 0.05 * Math.cos(a), y: 39.87 + 0.04 * Math.sin(a) };
    });
    const shpPath = join(dir, "markers.shp");
    await writeFile(shpPath, makeShpPoints(pts));
    await writeFile(
      join(dir, "markers.dbf"),
      makeDbf(
        [
          { name: "NAME", type: "C", length: 12 },
          { name: "HEIGHT", type: "N", length: 10, decimals: 2 },
        ],
        pts.map((_, i) => ({ NAME: `M${i + 1}`, HEIGHT: 100 + i * 10 })),
      ),
    );
    const out = join(dir, "out");
    const res = await sliceInstances(shpPath, out, { srs: "epsg:4326", heightField: "HEIGHT", name: "markers" });
    assert.equal(res.instances, count);
    assert.equal(res.model, "builtin-pin");
    assert.ok(Math.abs(res.bounds[0] - 116.28) < 1e-9 && Math.abs(res.bounds[2] - 116.38) < 1e-9);

    const tileset = JSON.parse(await readFile(join(out, "tileset.json"), "utf8")) as Tileset;
    assert.equal(tileset.root.content!.uri, "markers.i3dm");
    const d = decodeI3dm(await readFile(join(out, "markers.i3dm")));
    assert.equal(d.version, 1);
    assert.equal(d.instancesLength, count);
    assert.equal(d.gltfFormat, 1);
    assert.ok(d.rtcCenter);
    assert.equal((d.glbJson.asset as { version: string }).version, "2.0");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sliceInstances：缺失高度字段报错；自定义 GLB 生效", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-inst-"));
  try {
    const shpPath = join(dir, "p.shp");
    await writeFile(shpPath, makeShpPoints([{ x: 116.3, y: 39.9 }, { x: 116.31, y: 39.91 }]));
    await assert.rejects(() => sliceInstances(shpPath, join(dir, "o1"), { heightField: "NOPE" }), /不存在高度字段/);
    const modelPath = join(dir, "pin.glb");
    await writeFile(modelPath, buildPinGlb());
    const res = await sliceInstances(shpPath, join(dir, "o2"), { modelPath, name: "custom" });
    assert.equal(res.model, "custom-glb");
    assert.equal(res.instances, 2);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("encodeI3dm / decodeI3dm 结构校验", () => {
  const glb = buildPinGlb();
  const positions = new Float32Array([1, 2, 3, 4, 5, 6]);
  const up = new Float32Array([0, 0, 1, 0, 0, 1]);
  const right = new Float32Array([1, 0, 0, 1, 0, 0]);
  const buf = encodeI3dm(glb, positions, up, right, [10, 20, 30]);
  assert.equal(buf.length % 8, 0);
  const d = decodeI3dm(buf);
  assert.equal(d.instancesLength, 2);
  assert.deepEqual(d.rtcCenter, [10, 20, 30]);
  assert.throws(() => decodeI3dm(Buffer.from("junk")), /不是合法的 i3dm/);
});

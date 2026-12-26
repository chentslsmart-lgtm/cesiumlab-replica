import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { sliceImagery, type ImageryMetadata } from "../src/core/imagery.js";
import { DEMO_BBOX, makeDemTiff, makeImageryTiff } from "../src/core/fixtures.js";

async function listTiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const ent of await readdir(d, { withFileTypes: true })) {
      const p = join(d, ent.name);
      if (ent.isDirectory()) await walk(p);
      else if (!/\.(json|xml)$/.test(ent.name)) out.push(p);
    }
  };
  await walk(dir);
  return out;
}

test("sliceImagery PNG：元数据、tilemapresource、瓦片文件与数量一致", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-img-"));
  try {
    const src = join(dir, "img.tif");
    await writeFile(src, makeImageryTiff({ width: 256, height: 256, bbox: DEMO_BBOX, alpha: true }));
    const out = join(dir, "out");
    const res = await sliceImagery(src, out, { tileSize: 256, format: "png", name: "island" });

    const meta = JSON.parse(await readFile(join(out, "metadata.json"), "utf8")) as ImageryMetadata;
    assert.equal(meta.name, "island");
    assert.equal(meta.scheme, "xyz");
    assert.equal(meta.projection, "EPSG:3857");
    assert.equal(meta.tileSize, 256);
    assert.equal(meta.format, "png");
    assert.equal(meta.extension, "png");
    assert.equal(meta.maxzoom, res.maxZoom);
    assert.equal(meta.tiles, res.tiles);
    assert.ok(res.tiles > 0);
    // 地理范围保持源范围（容差 1e-9）
    for (let i = 0; i < 4; i++) assert.ok(Math.abs(meta.bounds[i]! - DEMO_BBOX[i]!) < 1e-9);

    const xml = await readFile(join(out, "tilemapresource.xml"), "utf8");
    assert.match(xml, /<TileFormat width="256" height="256" mime-type="image\/png" extension="png"\/>/);
    assert.match(xml, /<SRS>EPSG:3857<\/SRS>/);
    for (let z = res.minZoom; z <= res.maxZoom; z++) {
      assert.ok(xml.includes(`<TileSet href="${z}"`), `tilemapresource 含层级 ${z}`);
    }

    const files = await listTiles(out);
    assert.equal(files.length, res.tiles, "磁盘瓦片数等于元数据");
    for (const f of files) {
      const buf = await readFile(f);
      assert.equal(buf.subarray(0, 4).toString("hex"), "89504e47", `${f} 是 PNG`);
      assert.match(f, /\/\d+\/\d+\/\d+\.png$/);
    }
    // 校验一张瓦片尺寸
    const metaSharp = await sharp(files[0]!).metadata();
    assert.equal(metaSharp.width, 256);
    assert.equal(metaSharp.height, 256);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sliceImagery JPEG：扩展名与格式正确，瓦片可解码", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-img-"));
  try {
    const src = join(dir, "img.tif");
    await writeFile(src, makeImageryTiff({ width: 128, height: 128, bbox: DEMO_BBOX, alpha: false }));
    const out = join(dir, "out");
    const res = await sliceImagery(src, out, { tileSize: 256, format: "jpg", quality: 80, name: "rgb" });
    assert.equal(res.metadata.format, "jpeg");
    assert.equal(res.metadata.extension, "jpg");
    const files = await listTiles(out);
    assert.equal(files.length, res.tiles);
    assert.ok(files.every((f) => f.endsWith(".jpg")));
    const buf = await readFile(files[0]!);
    assert.equal(buf[0], 0xff);
    assert.equal(buf[1], 0xd8);
    const info = await sharp(buf).metadata();
    assert.equal(info.format, "jpeg");
    assert.equal(info.width, 256);
    const xml = await readFile(join(out, "tilemapresource.xml"), "utf8");
    assert.match(xml, /mime-type="image\/jpeg" extension="jpg"/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("sliceImagery 拒绝单波段 DEM 与非法 tileSize", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cl-img-"));
  try {
    const dem = join(dir, "dem.tif");
    await writeFile(dem, makeDemTiff({ width: 33, height: 33 }));
    await assert.rejects(() => sliceImagery(dem, join(dir, "o1")), /RGB/);
    const img = join(dir, "img.tif");
    await writeFile(img, makeImageryTiff({ width: 64, height: 64 }));
    await assert.rejects(() => sliceImagery(img, join(dir, "o2"), { tileSize: 300 }), /tileSize/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

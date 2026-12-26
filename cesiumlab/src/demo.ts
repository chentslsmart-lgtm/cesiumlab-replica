// 生成完整 demo：合成样例 → 地形/影像/点云/模型/实例切片 → 拷贝预览页
import { cpSync, existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEMO_BBOX,
  demoHeight,
  makeDbf,
  makeDemTiff,
  makeImageryTiff,
  makeLas,
  makeObjHouse,
  makeShpPoints,
} from "./core/fixtures.js";
import { sliceTerrain } from "./core/terrain.js";
import { sliceImagery } from "./core/imagery.js";
import { slicePointCloud } from "./core/pnts.js";
import { sliceModel } from "./core/obj.js";
import { sliceInstances } from "./core/i3dm.js";
import { discoverLayers } from "./core/server.js";

export interface DemoSummary {
  out: string;
  samples: string[];
  terrain: { tiles: number; maxZoom: number; bounds: number[] };
  imagery: { tiles: number; maxZoom: number; tileSize: number; format: string };
  points: { points: number; tiles: number; maxDepth: number };
  model: { vertices: number; triangles: number; materials: string[] };
  instances: { instances: number; model: string };
}

export async function buildDemo(outDir: string): Promise<DemoSummary> {
  const samplesDir = join(outDir, "samples");
  await mkdir(samplesDir, { recursive: true });

  // 1. 合成样例
  const demPath = join(samplesDir, "beijing-dem.tif");
  const imgPath = join(samplesDir, "beijing-imagery.tif");
  const lasPath = join(samplesDir, "beijing-points.las");
  const objPath = join(samplesDir, "house.obj");
  const mtlPath = join(samplesDir, "house.mtl");
  const shpPath = join(samplesDir, "markers.shp");
  const dbfPath = join(samplesDir, "markers.dbf");
  await writeFile(demPath, makeDemTiff({ width: 129, height: 129, bbox: DEMO_BBOX }));
  await writeFile(imgPath, makeImageryTiff({ width: 256, height: 256, bbox: DEMO_BBOX, alpha: true }));
  await writeFile(lasPath, makeLas({ count: 20000 }));
  const house = makeObjHouse();
  await writeFile(objPath, house.obj);
  await writeFile(mtlPath, house.mtl);

  const markerCount = 10;
  const markerPoints: Array<{ x: number; y: number }> = [];
  const markerRecords: Array<Record<string, string | number>> = [];
  for (let i = 0; i < markerCount; i++) {
    const ang = (i / markerCount) * Math.PI * 2;
    const lon = 116.33 + 0.05 * Math.cos(ang);
    const lat = 39.87 + 0.04 * Math.sin(ang);
    markerPoints.push({ x: lon, y: lat });
    markerRecords.push({ name: `M${i + 1}`, height: Math.round(demoHeight(lon, lat) * 100) / 100 });
  }
  await writeFile(shpPath, makeShpPoints(markerPoints));
  await writeFile(
    dbfPath,
    makeDbf(
      [
        { name: "NAME", type: "C", length: 12 },
        { name: "HEIGHT", type: "N", length: 10, decimals: 2 },
      ],
      markerRecords,
    ),
  );

  // 2. 切片
  const terrain = await sliceTerrain(demPath, join(outDir, "terrain"), { name: "beijing-demo" });
  const imagery = await sliceImagery(imgPath, join(outDir, "imagery", "island"), {
    tileSize: 256,
    format: "png",
    name: "island",
  });
  const points = await slicePointCloud(lasPath, join(outDir, "tiles", "points"), {
    srs: "epsg:4326",
    maxPointsPerTile: 4000,
    name: "points",
  });
  const modelLon = 116.19;
  const modelLat = 40.01;
  const model = await sliceModel(objPath, join(outDir, "tiles", "model"), {
    lon: modelLon,
    lat: modelLat,
    height: demoHeight(modelLon, modelLat) + 1,
    name: "house",
  });
  const instances = await sliceInstances(shpPath, join(outDir, "tiles", "instances"), {
    srs: "epsg:4326",
    heightField: "HEIGHT",
    name: "markers",
  });

  // 3. 拷贝预览页（含本地 CesiumJS）
  const viewerSrc = fileURLToPath(new URL("../viewer", import.meta.url));
  const viewerDst = join(outDir, "viewer");
  if (existsSync(viewerSrc)) {
    cpSync(viewerSrc, viewerDst, { recursive: true });
  }

  // 4. 输出摘要 + 校验 /api/layers 能发现全部数据集
  const layers = await discoverLayers(outDir);
  const summary: DemoSummary = {
    out: outDir,
    samples: ["samples/beijing-dem.tif", "samples/beijing-imagery.tif", "samples/beijing-points.las", "samples/house.obj", "samples/markers.shp"],
    terrain: { tiles: terrain.tiles, maxZoom: terrain.maxZoom, bounds: terrain.bounds },
    imagery: { tiles: imagery.tiles, maxZoom: imagery.maxZoom, tileSize: imagery.metadata.tileSize, format: imagery.metadata.format },
    points: { points: points.points, tiles: points.tiles, maxDepth: points.maxDepth },
    model: { vertices: model.vertices, triangles: model.triangles, materials: model.materials },
    instances: { instances: instances.instances, model: instances.model },
  };
  await writeFile(
    join(outDir, "demo.json"),
    JSON.stringify({ summary, layers }, null, 2),
  );
  return summary;
}

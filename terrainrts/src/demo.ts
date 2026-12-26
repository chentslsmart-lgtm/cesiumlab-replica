// 生成 TerrainRTS demo 数据：低精度全域 DEM + 高精度局部 DEM（用于融合演示）
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEMO_BBOX, makeDemTiff } from "./core/fixtures.js";

export interface DemoSummary {
  out: string;
  datasets: Array<{ id: string; file: string; bbox: number[]; width: number; height: number }>;
}

export async function buildDemo(outDir: string): Promise<DemoSummary> {
  const dataDir = join(outDir, "data");
  await mkdir(dataDir, { recursive: true });
  const lowBbox: [number, number, number, number] = [...DEMO_BBOX];
  const highBbox: [number, number, number, number] = [116.2, 39.9, 116.4, 40.05];
  const low = join(dataDir, "dem-low.tif");
  const high = join(dataDir, "dem-high.tif");
  await writeFile(low, makeDemTiff({ width: 65, height: 65, bbox: lowBbox }));
  await writeFile(high, makeDemTiff({ width: 129, height: 129, bbox: highBbox }));
  const summary: DemoSummary = {
    out: outDir,
    datasets: [
      { id: "dem-low", file: "data/dem-low.tif", bbox: lowBbox, width: 65, height: 65 },
      { id: "dem-high", file: "data/dem-high.tif", bbox: highBbox, width: 129, height: 129 },
    ],
  };
  await writeFile(join(outDir, "demo.json"), JSON.stringify(summary, null, 2));
  return summary;
}

#!/usr/bin/env node
// TerrainRTS 复刻版命令行入口
import { parseArgs } from "node:util";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startApi } from "./api.js";
import { TerrainService } from "./service.js";
import { buildDemo } from "./demo.js";

const HELP = `TerrainRTS 复刻版 v0.1 — 地形高程数据实时切片服务平台

用法: terrainrts <command> [options]

  serve [--data dist/demo/data] [--port 8090] [--host 127.0.0.1] [--grid-size 33] [--cache 256]
      启动实时地形服务：自动注册 --data 目录下所有 .tif DEM，按请求生成 quantized-mesh（带 LRU 缓存）
      接口: GET /terrain/:id/layer.json · GET /terrain/:id/:z/:x/:y.terrain
            POST /api/datasets · POST /api/datasets/:id/edits · POST /api/fusion · GET /api/docs
  demo [--out dist/demo]
      生成低精度全域 + 高精度局部 DEM 样例（用于实时切片与融合演示）
  inspect <dataset> [--data dir]
      打印数据集信息（需配合 --data 注册目录）
`;

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      data: { type: "string" },
      out: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      "grid-size": { type: "string" },
      cache: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd] = positionals;
  if (!cmd || values.help) {
    console.log(HELP);
    return;
  }
  if (cmd === "demo") {
    const out = resolve(values.out ?? "dist/demo");
    const s = await buildDemo(out);
    console.log(`TerrainRTS demo 生成完成: ${out}`);
    for (const d of s.datasets) console.log(`  数据集 ${d.id}: ${d.file} (${d.width}x${d.height}) 范围 [${d.bbox.join(", ")}]`);
    console.log(`  启动服务: node dist/src/cli.js serve --data ${out}/data --port 8090`);
    return;
  }
  if (cmd === "serve") {
    const dataDir = resolve(values.data ?? "dist/demo/data");
    const service = new TerrainService({
      gridSize: values["grid-size"] ? Number(values["grid-size"]) : undefined,
      cacheSize: values.cache ? Number(values.cache) : undefined,
    });
    let files: string[] = [];
    try {
      files = (await readdir(dataDir)).filter((f) => /\.tiff?$/i.test(f)).sort();
    } catch {
      files = [];
    }
    for (const f of files) {
      const id = f.replace(/\.tiff?$/i, "");
      await service.addDataset({ id, name: id, demPath: join(dataDir, f) });
    }
    const port = values.port ? Number(values.port) : 8090;
    const running = await startApi({ port, host: values.host ?? "127.0.0.1", service });
    console.log(`TerrainRTS 实时地形服务已启动: ${running.url}`);
    console.log(`  数据集: ${service.listDatasets().map((d) => `${d.id}(z0-${d.maxzoom})`).join(", ") || "无（可通过 POST /api/datasets 注册）"}`);
    console.log(`  API 文档: ${running.url}/api/docs`);
    console.log(`  瓦片示例: ${running.url}/terrain/${service.listDatasets()[0]?.id ?? "id"}/layer.json`);
    const stop = (): void => {
      running.server.close(() => process.exit(0));
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    return;
  }
  if (cmd === "inspect") {
    const dataDir = resolve(values.data ?? "dist/demo/data");
    const service = new TerrainService();
    for (const f of (await readdir(dataDir)).filter((x) => /\.tiff?$/i.test(x)).sort()) {
      const info = await service.addDataset({ id: f.replace(/\.tiff?$/i, ""), demPath: join(dataDir, f) });
      console.log(JSON.stringify(info));
    }
    return;
  }
  console.error(`未知命令: ${cmd}\n`);
  console.log(HELP);
  process.exitCode = 1;
}

main().catch((err: unknown) => {
  console.error(`错误: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});

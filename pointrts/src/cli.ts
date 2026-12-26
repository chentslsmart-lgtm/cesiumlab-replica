// PointRTS CLI：serve / ingest / demo / export / inspect
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { startApi } from "./api.js";
import { makeLas } from "./sample.js";
import { PointService } from "./service.js";
import { datasetSize, ingestLas } from "./store.js";

function arg(args: string[], name: string, fallback?: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  if (i >= 0 && i + 1 < args.length) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  return fallback;
}

function flag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

async function cmdDemo(args: string[]): Promise<void> {
  const out = resolve(arg(args, "out", "dist/demo")!);
  const store = join(out, "store");
  await mkdir(join(out, "las"), { recursive: true });
  const lasA = join(out, "las", "beijing-a.las");
  const lasB = join(out, "las", "beijing-b.las");
  await writeFile(lasA, makeLas({ count: 24000, centerLon: 116.25, centerLat: 39.95, radiusLon: 0.09, radiusLat: 0.08, seed: 1 }));
  await writeFile(lasB, makeLas({ count: 12000, centerLon: 116.36, centerLat: 39.98, radiusLon: 0.07, radiusLat: 0.06, seed: 7 }));
  console.log(`生成样例 LAS：${lasA} (24000 点)，${lasB} (12000 点)`);

  for (const [id, name, las, token] of [
    ["beijing-a", "北京示范区 A", lasA, undefined],
    ["beijing-b", "北京示范区 B", lasB, "demo-token"],
  ] as const) {
    const t0 = Date.now();
    const meta = await ingestLas({ id, name, lasPath: las, storeDir: store, maxPointsPerBlock: 4000, token });
    const size = await datasetSize(store, id);
    console.log(
      `入库 ${id}：${meta.points} 点，depth=${meta.depth}，block=${meta.blockCount}，${(size.bytes / 1024).toFixed(1)} KB，耗时 ${Date.now() - t0} ms${token ? `，token=${token}` : ""}`,
    );
  }

  const svc = new PointService({ storeDir: store });
  await svc.init();
  svc.createFused({ id: "beijing-all", name: "北京融合点云", members: ["beijing-a", "beijing-b"] });
  svc.setStyle("beijing-a", { mode: "scalar", field: "height", palette: "terrain" });
  const exp = await svc.exportStatic("beijing-a", join(out, "static", "beijing-a"));
  console.log(`静态导出：${exp.outDir}（tileset=${exp.tileset}，glb 文件=${exp.files}）`);
  console.log(`启动服务：node dist/src/cli.js serve --store ${store} --port 8091`);
  console.log(`浏览：http://127.0.0.1:8091/api/datasets  |  http://127.0.0.1:8091/tiles/beijing-a/tileset.json`);
}

async function cmdIngest(args: string[]): Promise<void> {
  const lasPath = arg(args, "las");
  const id = arg(args, "id");
  const store = resolve(arg(args, "store", "dist/store")!);
  if (!lasPath || !id) throw new Error("用法：ingest --las <file.las> --id <id> [--store dir] [--name 名称] [--token 令牌] [--max-points N] [--srs epsg:4326|epsg:3857]");
  const meta = await ingestLas({
    id,
    name: arg(args, "name", id),
    lasPath: resolve(lasPath),
    storeDir: store,
    maxPointsPerBlock: Number(arg(args, "max-points", "20000")),
    srs: arg(args, "srs") === "epsg:3857" ? "epsg:3857" : "epsg:4326",
    token: arg(args, "token"),
    onProgress: (p) => {
      if (p.phase === "ingest" || p.phase === "scan") process.stdout.write(`\r${p.phase}: ${p.processed}/${p.total}`);
    },
  });
  process.stdout.write("\n");
  const size = await datasetSize(store, id);
  console.log(`入库完成：${meta.id} ${meta.points} 点，depth=${meta.depth}，block=${meta.blockCount}，落盘 ${(size.bytes / 1024).toFixed(1)} KB`);
}

async function cmdExport(args: string[]): Promise<void> {
  const store = resolve(arg(args, "store", "dist/store")!);
  const id = arg(args, "id");
  const out = resolve(arg(args, "out", "dist/export")!);
  if (!id) throw new Error("用法：export --id <id> --store <dir> --out <dir>");
  const svc = new PointService({ storeDir: store });
  await svc.init();
  const r = await svc.exportStatic(id, out);
  console.log(`导出完成：${r.outDir}（tileset=${r.tileset}，glb=${r.files}）`);
}

async function cmdInspect(args: string[]): Promise<void> {
  const store = resolve(arg(args, "store", "dist/store")!);
  const svc = new PointService({ storeDir: store });
  await svc.init();
  const id = arg(args, "id");
  if (id) {
    const meta = svc.getDataset(id);
    if (!meta) throw new Error(`数据集不存在: ${id}`);
    const ts = svc.getTileset(id);
    const size = await datasetSize(store, id);
    console.log(JSON.stringify({ ...meta, tilesetRoot: (ts.root as Record<string, unknown>).content, diskBytes: size.bytes }, null, 2));
    return;
  }
  const list = svc.listDatasets();
  console.log(`数据集 ${list.length} 个：`);
  for (const d of list) {
    console.log(`  - ${d.id}（${d.name}）${d.points} 点 depth=${d.depth} blocks=${d.blockCount} style=${d.style.mode}${d.token ? " token=***" : ""}${d.fused ? " [fused]" : ""}`);
  }
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "serve": {
      const storeDir = resolve(arg(rest, "store", "dist/store")!);
      const port = Number(arg(rest, "port", "8091"));
      const host = arg(rest, "host", "127.0.0.1");
      const api = await startApi({ storeDir, port, host, quiet: flag(rest, "quiet") });
      console.log(`PointRTS 服务已启动：${api.url}  （存储：${storeDir}）`);
      console.log(`  API 文档：${api.url}/api/docs`);
      break;
    }
    case "ingest":
      await cmdIngest(rest);
      break;
    case "demo":
      await cmdDemo(rest);
      break;
    case "export":
      await cmdExport(rest);
      break;
    case "inspect":
      await cmdInspect(rest);
      break;
    default:
      console.log("用法：pointrts <serve|ingest|demo|export|inspect> [选项]");
      if (cmd && cmd !== "--help" && cmd !== "-h") process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

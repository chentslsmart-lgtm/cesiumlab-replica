#!/usr/bin/env node
// CesiumLab 复刻版命令行入口（M1 + M2）
import { parseArgs } from "node:util";
import { extname, resolve } from "node:path";
import { sliceTerrain } from "./core/terrain.js";
import { sliceImagery, type ImageFormat } from "./core/imagery.js";
import { slicePointCloud, type PointSrs } from "./core/pnts.js";
import { sliceModel } from "./core/obj.js";
import { sliceGlbModel } from "./core/glbModel.js";
import { sliceInstances } from "./core/i3dm.js";
import { sliceBuildings } from "./core/buildings.js";
import { sliceIfc } from "./core/ifc.js";
import { mergeTilesets } from "./core/merge.js";
import { launchDesktop } from "./core/desktop.js";
import { startServer } from "./core/server.js";
import { inspectFile } from "./core/inspect.js";
import { buildDemo } from "./demo.js";
import type { TerrainEditOptions } from "./core/terrainEdit.js";
import type { BBox } from "./core/geo.js";

const HELP = `CesiumLab 复刻版 v1.0 — 地理信息基础数据处理平台

用法: cesiumlab <command> [options]

数据处理:
  terrain <dem.tif> --out <dir> [--max-zoom N] [--grid-size 33] [--name X]
          [--flatten "w,s,e,n,height"] [--hole "w,s,e,n"] [--fill-holes] [--normals]
      地形切片：GeoTIFF DEM(EPSG:4326) → quantized-mesh 1.0 + layer.json
      编辑算子：压平 / 挖洞 / 补洞 / oct 法线扩展
  imagery <rgb.tif> --out <dir> [--tile-size 256|512|1024] [--min-zoom N] [--max-zoom N]
          [--format png|jpeg|webp] [--quality 85] [--name X]
      影像切片：GeoTIFF RGB(A) → Web Mercator XYZ 瓦片 + metadata.json
  pointcloud <points.las> --out <dir> [--srs epsg:4326|epsg:3857] [--max-points 5000] [--name X]
      点云切片：LAS(点格式 0-3,6-8) → 八叉树 pnts + tileset.json
  model <model.obj|.glb|.gltf> --out <dir> --lon <deg> --lat <deg> [--height <m>] [--name X]
        [--tiles 1.0|1.1]
      通用模型切片：OBJ(+MTL) / GLB / 内嵌 GLTF → b3dm（或 3D Tiles 1.1 GLB）+ tileset.json
  instance <points.shp> --out <dir> [--srs epsg:4326|epsg:3857] [--height-field FIELD]
           [--height-offset 0] [--model model.glb] [--name X]
      实例化模型切片：SHP 点(+DBF) → i3dm + tileset.json
  block <polygons.shp> --out <dir> [--height-field FIELD] [--default-height 12] [--base-height 0]
        [--srs epsg:4326|epsg:3857] [--tiles 1.0|1.1] [--name X]
      建筑体块：SHP 面(+DBF 高度) → 拉伸白模 b3dm（_BATCHID + Batch Table）/ 3D Tiles 1.1
  ifc <model.ifc> --out <dir> --lon <deg> --lat <deg> [--height <m>] [--tiles 1.0|1.1] [--name X]
      IFC(BREP 面) → b3dm / 3D Tiles 1.1 GLB + tileset.json

整编、服务与工具:
  merge <dir> --out <dir> [--flatten] [--name X]
      整编 / 顶层重建：合并目录下所有 tileset.json 为顶层 tileset
  serve [--root dist/demo] [--port 8080] [--host 127.0.0.1]
      分发服务：静态文件 + /api/layers + CORS + gzip 地形 + 三维预览页
  desktop [--root dist/demo] [--port 8080] [--no-open]
      桌面壳（零依赖降级版）：启动服务并打开系统浏览器预览
  demo [--out dist/demo]
      生成合成样例并完成全部切片，产出可直接浏览的 demo
  inspect <file...>
      回读校验 .terrain / .pnts / .b3dm / .i3dm / tileset.json / layer.json
`;

function num(v: string | undefined, name: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`参数 ${name} 需要数字，收到: ${v}`);
  return n;
}

function parseBbox(v: string, name: string, withHeight = false): { bbox: BBox; height?: number } {
  const parts = v.split(",").map((s) => Number(s.trim()));
  const need = withHeight ? 5 : 4;
  if (parts.length !== need || parts.some((n) => !Number.isFinite(n))) {
    throw new Error(`参数 ${name} 需要 ${need} 个逗号分隔数字，收到: ${v}`);
  }
  return { bbox: [parts[0]!, parts[1]!, parts[2]!, parts[3]!], height: withHeight ? parts[4] : undefined };
}

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string" },
      name: { type: "string" },
      "max-zoom": { type: "string" },
      "min-zoom": { type: "string" },
      "grid-size": { type: "string" },
      "tile-size": { type: "string" },
      format: { type: "string" },
      quality: { type: "string" },
      srs: { type: "string" },
      "max-points": { type: "string" },
      lon: { type: "string" },
      lat: { type: "string" },
      height: { type: "string" },
      "height-field": { type: "string" },
      "height-offset": { type: "string" },
      "default-height": { type: "string" },
      "base-height": { type: "string" },
      "tiles": { type: "string" },
      model: { type: "string" },
      flatten: { type: "string" },
      hole: { type: "string" },
      "fill-holes": { type: "boolean" },
      normals: { type: "boolean" },
      root: { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      "no-open": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, ...rest] = positionals;
  if (!cmd || values.help) {
    console.log(HELP);
    return;
  }
  const needOut = (): string => {
    if (!values.out) throw new Error(`${cmd} 需要 --out <dir>`);
    return resolve(values.out);
  };
  const needInput = (what: string): string => {
    if (!rest[0]) throw new Error(`${cmd} 需要输入文件（${what}）`);
    return resolve(rest[0]);
  };
  const tilesVersion = (): "1.0" | "1.1" => {
    if (values.tiles === undefined) return "1.0";
    if (values.tiles !== "1.0" && values.tiles !== "1.1") throw new Error("--tiles 仅支持 1.0 或 1.1");
    return values.tiles;
  };

  switch (cmd) {
    case "terrain": {
      const input = needInput("DEM GeoTIFF");
      const edit: TerrainEditOptions = {};
      if (values.flatten) {
        const f = parseBbox(values.flatten, "--flatten", true);
        edit.flatten = { bbox: f.bbox, height: f.height! };
      }
      if (values.hole) edit.hole = { bbox: parseBbox(values.hole, "--hole").bbox };
      if (values["fill-holes"]) edit.fillHoles = true;
      if (values.normals) edit.normals = true;
      const hasEdit = Object.keys(edit).length > 0;
      const res = await sliceTerrain(input, needOut(), {
        maxZoom: num(values["max-zoom"], "--max-zoom"),
        gridSize: num(values["grid-size"], "--grid-size"),
        name: values.name,
        edit: hasEdit ? edit : undefined,
      });
      console.log(
        `地形切片完成: ${res.tiles} 个瓦片, 层级 0-${res.maxZoom}, 范围 [${res.bounds.join(", ")}]${hasEdit ? `, 编辑算子 [${Object.keys(edit).join(",")}]` : ""}`,
      );
      break;
    }
    case "imagery": {
      const input = needInput("影像 GeoTIFF");
      const res = await sliceImagery(input, needOut(), {
        tileSize: num(values["tile-size"], "--tile-size"),
        minZoom: num(values["min-zoom"], "--min-zoom"),
        maxZoom: num(values["max-zoom"], "--max-zoom"),
        format: values.format as ImageFormat | undefined,
        quality: num(values.quality, "--quality"),
        name: values.name,
      });
      console.log(
        `影像切片完成: ${res.tiles} 个瓦片, 层级 ${res.minZoom}-${res.maxZoom}, ${res.metadata.tileSize}px ${res.metadata.format}`,
      );
      break;
    }
    case "pointcloud": {
      const input = needInput("LAS 文件");
      const res = await slicePointCloud(input, needOut(), {
        srs: values.srs as PointSrs | undefined,
        maxPointsPerTile: num(values["max-points"], "--max-points"),
        name: values.name,
      });
      console.log(
        `点云切片完成: ${res.points} 个点 → ${res.tiles} 个 pnts 瓦片（最大深度 ${res.maxDepth}）, 范围 [${res.bounds.map((v) => v.toFixed(4)).join(", ")}]`,
      );
      break;
    }
    case "model": {
      const input = needInput("模型文件");
      const lon = num(values.lon, "--lon");
      const lat = num(values.lat, "--lat");
      if (lon === undefined || lat === undefined) throw new Error("model 需要 --lon 与 --lat");
      const ext = extname(input).toLowerCase();
      if (ext === ".glb" || ext === ".gltf") {
        const res = await sliceGlbModel(input, needOut(), {
          lon,
          lat,
          height: num(values.height, "--height"),
          name: values.name,
          tilesVersion: tilesVersion(),
        });
        console.log(`GLB 模型切片完成: ${res.bytes} 字节, ${res.meshes} 网格 / ${res.materials} 材质, 3D Tiles ${res.tilesVersion}`);
      } else {
        if (tilesVersion() !== "1.0") throw new Error("OBJ 模型仅支持 3D Tiles 1.0（b3dm）");
        const res = await sliceModel(input, needOut(), {
          lon,
          lat,
          height: num(values.height, "--height"),
          name: values.name,
        });
        console.log(
          `模型切片完成: ${res.vertices} 顶点 / ${res.triangles} 三角形, 材质 [${res.materials.join(", ")}], 尺寸 ${res.sizeMeters.map((v) => v.toFixed(1)).join("×")}m`,
        );
      }
      break;
    }
    case "instance": {
      const input = needInput("SHP 文件");
      const res = await sliceInstances(input, needOut(), {
        srs: values.srs as "epsg:4326" | "epsg:3857" | undefined,
        heightField: values["height-field"],
        heightOffset: num(values["height-offset"], "--height-offset"),
        modelPath: values.model ? resolve(values.model) : undefined,
        name: values.name,
      });
      console.log(`实例化切片完成: ${res.instances} 个实例, 模型 ${res.model}`);
      break;
    }
    case "block": {
      const input = needInput("面 SHP 文件");
      const res = await sliceBuildings(input, needOut(), {
        srs: values.srs as "epsg:4326" | "epsg:3857" | undefined,
        heightField: values["height-field"],
        defaultHeight: num(values["default-height"], "--default-height"),
        baseHeight: num(values["base-height"], "--base-height"),
        tilesVersion: tilesVersion(),
        name: values.name,
      });
      console.log(
        `建筑体块完成: ${res.buildings} 栋, ${res.vertices} 顶点 / ${res.triangles} 三角形, 高度 ${res.heights.min}~${res.heights.max}m, 3D Tiles ${res.tilesVersion}`,
      );
      break;
    }
    case "ifc": {
      const input = needInput("IFC 文件");
      const lon = num(values.lon, "--lon");
      const lat = num(values.lat, "--lat");
      if (lon === undefined || lat === undefined) throw new Error("ifc 需要 --lon 与 --lat");
      const res = await sliceIfc(input, needOut(), {
        lon,
        lat,
        height: num(values.height, "--height"),
        tilesVersion: tilesVersion(),
        name: values.name,
      });
      console.log(`IFC 切片完成: ${res.faces} 个面, ${res.vertices} 顶点 / ${res.triangles} 三角形, 3D Tiles ${tilesVersion()}`);
      break;
    }
    case "merge": {
      const input = needInput("待整编目录");
      const res = await mergeTilesets(input, needOut(), {
        external: !values.flatten,
        name: values.name,
      });
      console.log(`整编完成: 合并 ${res.sources} 个 tileset, 共 ${res.tiles} 个瓦片节点 → ${res.output}`);
      break;
    }
    case "serve": {
      const root = resolve(values.root ?? "dist/demo");
      const port = num(values.port, "--port") ?? 8080;
      const running = await startServer({ root, port, host: values.host ?? "127.0.0.1" });
      console.log(`CesiumLab 分发服务已启动: ${running.url}/`);
      console.log(`  预览页: ${running.url}/viewer/`);
      console.log(`  图层列表: ${running.url}/api/layers`);
      console.log(`  根目录: ${running.root}`);
      const stop = (): void => {
        running.server.close(() => process.exit(0));
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      break;
    }
    case "desktop": {
      const root = resolve(values.root ?? "dist/demo");
      const port = num(values.port, "--port") ?? 8080;
      const session = await launchDesktop({ root, port, host: values.host ?? "127.0.0.1", open: !values["no-open"], quiet: false });
      console.log(`桌面壳已启动: ${session.url}（Ctrl+C 退出）`);
      const stop = (): void => {
        session.stop();
        process.exit(0);
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
      break;
    }
    case "demo": {
      const out = resolve(values.out ?? "dist/demo");
      const s = await buildDemo(out);
      console.log(`Demo 生成完成: ${out}`);
      console.log(`  地形: ${s.terrain.tiles} 瓦片 (maxZoom ${s.terrain.maxZoom})`);
      console.log(`  影像: ${s.imagery.tiles} 瓦片 (maxZoom ${s.imagery.maxZoom}, ${s.imagery.tileSize}px ${s.imagery.format})`);
      console.log(`  点云: ${s.points.points} 点 / ${s.points.tiles} 瓦片`);
      console.log(`  模型: ${s.model.vertices} 顶点 / ${s.model.triangles} 三角形 / 材质 ${s.model.materials.join(",")}`);
      console.log(`  实例: ${s.instances.instances} 个`);
      console.log(`  建筑体块: ${s.blocks.buildings} 栋 / ${s.blocks.triangles} 三角形`);
      console.log(`  IFC: ${s.ifc.faces} 面 / ${s.ifc.triangles} 三角形`);
      console.log(`  启动预览: node dist/src/cli.js serve --root ${out} --port 8080`);
      break;
    }
    case "inspect": {
      if (rest.length === 0) throw new Error("inspect 需要至少一个文件");
      for (const f of rest) {
        console.log(JSON.stringify(await inspectFile(resolve(f))));
      }
      break;
    }
    default:
      console.error(`未知命令: ${cmd}\n`);
      console.log(HELP);
      process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  console.error(`错误: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});

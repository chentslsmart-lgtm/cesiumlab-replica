# CesiumLab 地理信息基础数据处理平台（净室复刻）

> 官网：http://www.cesiumlab.com/cesiumlab.html　｜　关键词：地形/影像/点云/模型切片 · 分发服务 · 三维可视　｜　里程碑：**M1**　｜　状态：✅ v0.1 可用

## 定位

CesiumLab 是地球可视化实验室的桌面端地理信息基础数据处理平台：把 DEM、影像、点云、通用模型与矢量点等原始数据，离线切片为 CesiumJS 可直接加载的标准瓦片（quantized-mesh、XYZ 影像瓦片、3D Tiles），并提供本地分发服务与三维预览。本目录是其**净室复刻版**：仅依据官网公开功能描述与 OGC/glTF 公开规范，用 TypeScript 从零实现，不包含原站任何二进制或源码。

## 官网能力清单

- **地形切片**：DEM → quantized-mesh（`layer.json` + `.terrain`），支持数据融合、法线、压平/挖洞等编辑
- **影像切片**：GeoTIFF / 影像 → XYZ 瓦片（PNG/JPEG/WebP，多级别），生成 TMS `tilemapresource.xml`
- **点云切片**：LAS/LAZ → 3D Tiles（`pnts`），按点数自动分块、RGB 着色
- **通用模型切片**：OBJ/FBX/GLTF 等 → `b3dm`，定位到指定经纬度
- **实例化模型**：SHP 点 + 属性 → `i3dm`，批量放置模型
- **倾斜模型 / BIM / 建筑体块**：OSGB、RVT/DGN、SHP 面白模（M2 规划）
- **整编与发布**：多源数据编辑、实时服务与静态导出（M2 规划）
- **分发服务**：本地 HTTP 服务，CesiumJS / 第三方客户端直接接入
- **三维预览**：内置 CesiumJS 预览页，自动加载全部数据集
- **桌面形态**：Windows/macOS 桌面应用（M2 规划）

## 复刻范围

### M1 已实现（v0.1）

| 能力 | CLI | 实现要点 |
|------|-----|----------|
| 地形切片 | `terrain <dem.tif> --out <dir>` | GeoTIFF DEM（EPSG:4326）→ quantized-mesh 1.0（gzip）+ `layer.json`（含 `tiles` 模板与 `available` 范围）；网格 33×33 默认，`--grid-size` / `--max-zoom` 可调 |
| 影像切片 | `imagery <rgb.tif> --out <dir>` | GeoTIFF RGB(A)（EPSG:4326/3857）→ Web Mercator XYZ 瓦片（PNG/JPEG/WebP，256/512/1024）+ `metadata.json` + `tilemapresource.xml` |
| 点云切片 | `pointcloud <points.las> --out <dir>` | LAS 1.2/1.4（点格式 0–3、6–8，RGB）→ 八叉树分块 → `pnts` + `tileset.json`（3D Tiles 1.0） |
| 模型切片 | `model <model.obj> --out <dir> --lon --lat [--height]` | OBJ(+MTL) → glTF 2.0/GLB → `b3dm`；OBJ 局部系经 ENU 定位到测站 ECEF |
| 实例化模型 | `instance <points.shp> --out <dir> [--height-field]` | SHP 点（+DBF 属性映射高度）→ `i3dm`（内嵌 GLB，默认图钉或 `--model` 自定义 GLB） |
| 分发服务 | `serve [--root dist/demo] [--port 8080]` | 静态文件 + `/api/layers` 自动发现 + CORS + gzip 地形 + 路径穿越防护 |
| 三维预览 | `serve` 后打开 `http://localhost:8080/` | 本地 CesiumJS，自动加载地形/影像/3D Tiles 并斜视角定位 |
| 回读校验 | `inspect <file...>` | 解析 `.terrain` / `.pnts` / `.b3dm` / `.i3dm` / `tileset.json` / `layer.json` 输出结构摘要 |
| 合成样例 | `demo [--out dist/demo]` | 生成 DEM/影像/LAS/OBJ/SHP 样例并完成全部切片，产出可直接浏览的 demo |

### 尚未实现（记入 M2）

倾斜模型 OSGB、BIM/RVT/DGN、CLM、建筑体块、KTX2/Draco 压缩、3D Tiles 1.1 与数据库存储、实时整编（压平/挖洞/雕刻）、桌面安装包、Worker 并行加速。

## 验收标准

对应 `docs/roadmap.md` 的 M1，全部可机器检验：

1. `npm run build`（`tsc` 严格模式）无错误。
2. `npm test` 全部通过（当前 **32 项**）：地形编码/解码往返（顶点、HWM 索引、边、高度误差 ≤ 1 量化步长）、影像瓦片尺寸/格式/元数据一致、点云点数守恒、模型 GLB/b3dm 结构、实例数量守恒、SHP/DBF 解析、HTTP 分发与路径安全。
3. `npm run demo` 生成 `dist/demo/`：`terrain/layer.json` + `.terrain`、`imagery/island/metadata.json` + PNG、`tiles/points|model|instances/tileset.json` 及其 content、`viewer/`、`demo.json`。
4. `npm run smoke`（**42 项检查**）通过：`/api/health`、`/api/layers` 发现地形/影像/3D Tiles、`layer.json` 字段、地形瓦片 `Content-Encoding: gzip` 且解码成功、全部 tileset 引用的 content 均可 200 获取、预览页与 Cesium.js 可访问、路径穿越返回 400、不存在瓦片 404。
5. 浏览器验证：预览页加载 5 个图层（地形 + 影像 + 3 个 3D Tiles），`window.__cesiumlab.errors` 为空；无头 Chrome + SwiftShader 截图确认地形/影像/点云/实例正常渲染。
6. GitHub Actions `cesiumlab` job：`npm ci → build → test → demo → smoke` 全绿并上传 `dist` 产物。

### 本地验证命令

```bash
cd cesiumlab
npm ci
npm run build
npm test
npm run demo
npm run smoke
node dist/src/cli.js serve --root dist/demo --port 8080   # 浏览器打开 http://localhost:8080/
```

### 单独使用示例

```bash
node dist/src/cli.js terrain samples/dem.tif --out out/terrain --max-zoom 12 --grid-size 33 --name my-terrain
node dist/src/cli.js imagery samples/img.tif --out out/imagery --tile-size 512 --format webp --name my-img
node dist/src/cli.js pointcloud samples/points.las --out out/points --max-points 5000 --srs epsg:4326
node dist/src/cli.js model samples/house.obj --out out/model --lon 116.19 --lat 40.01 --height 55
node dist/src/cli.js instance samples/markers.shp --out out/instances --height-field HEIGHT
node dist/src/cli.js inspect out/model/house.b3dm
```

## 目录结构

```
cesiumlab/
├── package.json / tsconfig.json
├── src/
│   ├── cli.ts              # 命令行入口
│   ├── demo.ts             # 合成样例 + 全流程切片
│   ├── core/               # 与 UI 无关的数据内核（geo/geotiff/raster/terrain/imagery/las/pnts/obj/gltf/b3dm/shp/i3dm/tileset/server/inspect/fixtures）
│   └── viewer/             # CesiumJS 预览页（index.html / app.js / style.css）
├── scripts/
│   ├── copy-viewer.mjs     # 拷贝预览页并把本地 CesiumJS 放入 dist/viewer/cesium
│   └── smoke.mjs           # 分发服务端到端冒烟测试
└── test/                   # node:test 单元测试（geo/terrain/imagery/points/model-instances/server）
```

## 当前状态

**M1 已完成并本地验证**：构建通过、32 项单元测试通过、42 项冒烟检查通过、浏览器预览 5 图层无报错。下一步按 `../docs/roadmap.md` 进入 **M2（CesiumLab 完整版 v1.0）**：倾斜 OSGB、BIM/IFC、建筑体块、KTX2/Draco、整编发布与桌面壳；随后 M3 TerrainRTS 复用本目录地形内核。

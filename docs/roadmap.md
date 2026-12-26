# 总体里程碑与验收标准

> 目标：在本地复刻 cesiumlab.com 全部 10 款产品，每一款都具备**可运行实现 + 自动化测试 + 本地 demo + GitHub Actions 构建产物**。
> 原则：每个里程碑的验收标准都必须能被命令/测试/脚本客观检验（"可演示"不算完成，"断言通过 + 产物可被 CesiumJS 加载"才算）。

## 里程碑总览

| 里程碑 | 主题 | 覆盖产品 | 状态 |
|--------|------|----------|------|
| M0 | 调研、工程基线、CI 骨架 | 全部（目录 + 文档 + CI） | ✅ 已完成 |
| M1 | CesiumLab 数据内核 v0.1（地形/影像/点云/通用模型/实例化/分发/预览） | CesiumLab | ✅ 已完成（本仓库首版） |
| M2 | CesiumLab 完整版 v1.0（建筑体块/IFC/GLB/地形编辑/整编/3D Tiles 1.1/桌面壳降级） | CesiumLab | 🟡 核心已交付（OSGB/KTX2/Draco/安装包待补） |
| M3 | TerrainRTS 实时地形服务 | TerrainRTS | ✅ 已完成 |
| M4 | PointRTS 点云实时切片平台 | PointRTS | ✅ 已完成（LAZ/Meshopt/编辑器待补） |
| M5 | VectorRTS + DWGRTS 实时切片 | VectorRTS、DWGRTS | ⏳ 待开始 |
| M6 | PipeSer 管线管网云服务 | PipeSer | ⏳ 待开始 |
| M7 | CIMRTS + ModelSer 分布式倾斜/BIM 平台 | CIMRTS、ModelSer | ⏳ 待开始 |
| M8 | ESSS + EarthSDK 可视化与像素流 | ESSS、EarthSDK | ⏳ 待开始 |
| M9 | 全量集成回归与发布 | 全部 | ⏳ 待开始 |

---

## M0 调研、工程基线、CI 骨架

**目标**：摸清全部产品功能边界，建立单仓库多产品目录、统一 CI 与验收脚本。

**交付物**
- `docs/products.md`：10 款产品功能、版本、报价、复刻拆解。
- `docs/roadmap.md`：本文件。
- 10 个独立产品目录，每个含 `README.md`（定位、能力对照表、里程碑、验收方式）。
- `.github/workflows/ci.yml`：脚手架校验 + CesiumLab 构建/测试/演示产物。
- `scripts/check-scaffold.mjs`：校验每个产品目录必备文件。

**验收标准**
1. `node scripts/check-scaffold.mjs` 退出码 0，输出 10 个产品全部 OK。
2. `docs/products.md` 覆盖官网全部 9 个详情页产品 + CesiumLab 整编发布平台。
3. GitHub Actions `scaffold` 与 `cesiumlab` 两个 job 均为绿色。

---

## M1 CesiumLab 地理信息基础数据处理平台 v0.1（当前首个交付）

**目标**：用 Node.js/TypeScript 实现 CesiumLab 的"数据处理 + 分发服务 + 三维可视"最小完整闭环，输出符合 OGC 规范的切片，可被 CesiumJS 直接加载。

**范围**
- `terrain`：GeoTIFF DEM（EPSG:4326）→ quantized-mesh 1.0（gzip）+ `layer.json`。
- `imagery`：GeoTIFF RGB(A)（EPSG:4326 / EPSG:3857）→ XYZ 瓦片（PNG/JPEG/WebP，256/512/1024）+ `metadata.json` + `tilemapresource.xml`。
- `pointcloud`：LAS 1.2/1.4（点格式 0–3、6–8，RGB）→ 八叉树 `tileset.json` + `pnts`（3D Tiles 1.0）。
- `model`：OBJ(+MTL) → `b3dm`（内嵌 glTF 2.0 / GLB），ENU→ECEF 定位。
- `instance`：SHP 点（含 DBF 属性映射高度）→ `i3dm`（内嵌 GLB）。
- `serve`：静态分发 + `/api/layers` + CORS + gzip + 路径穿越防护。
- `viewer`：CesiumJS 预览页，自动加载 terrain / imagery / 3D Tiles 并定位相机。
- `inspect`：回读校验 `.terrain`、`pnts`、`b3dm`、`i3dm` 头部与要素表。

**验收标准（全部可机器检验）**
1. `npm run build`（tsc 严格模式）无错误。
2. `npm test` 全部通过，且至少覆盖：地形解码往返、影像瓦片尺寸与透明度、点云点数守恒、模型 GLB 结构、实例数量守恒、HTTP 分发与安全。
3. `npm run demo` 生成 `dist/demo/`，包含 `terrain/layer.json`、至少 1 个 `.terrain`、`imagery/*/metadata.json` 与 PNG 瓦片、`tiles/points/tileset.json`、`tiles/model/tileset.json`、`tiles/instances/tileset.json`。
4. `node dist/src/cli.js serve --root dist/demo` 后：
   - `GET /api/layers` 返回 200 JSON，含 terrain / imagery / tilesets；
   - `GET /terrain/layer.json` 返回 `format=quantized-mesh-1.0`、`scheme=tms`；
   - `GET /terrain/{z}/{x}/{y}.terrain` 返回 `Content-Encoding: gzip`，解压后以 quantized-mesh 头解析通过；
   - 三个 `tileset.json` 返回 200，其引用的 content 全部可 200 获取；
   - `GET /..%2f..%2fetc/passwd` 返回 400/404，不泄露目录外文件。
5. 预览页在浏览器中加载本地 CesiumJS，无控制台报错，能渲染出地形 + 影像 + 点云/模型/实例。
6. GitHub Actions `cesiumlab` job：`npm ci && npm run build && npm test && npm run demo` 全绿，并上传 `dist` 构建产物。

**不在 M1（记入 M2）**：倾斜模型 OSGB、BIM/RVT/DGN、CLM、建筑体块、KTX2/Draco、3D Tiles 1.1 数据库存储、实时整编（压平/挖洞/雕刻）、桌面安装包、多线程/Worker 加速。

---

## M2 CesiumLab 完整版 v1.0

**目标**：补齐 CesiumLab 商业版的核心高级能力与桌面交付形态。

**范围**
- 倾斜模型：OSGB 解析 → 3D Tiles（顶层重建、纹理压缩 jpg/png/webp/ktx2、强制双面/无光照、压平/挖洞/裁剪）。
- 通用模型扩展：FBX/GLTF/GLB/IFC 入库、投影变换（EPSG 全量，proj4）、BIM 构件树与属性（RVT/DGN 通过导出插件 → CLM）。
- 建筑体块：SHP 面 + 字段 → 白模 3D Tiles（按条件贴图、单体化 ID）。
- 高级压缩与存储：Draco、Meshopt、KTX2、3D Tiles 1.1、散列/紧凑/SQLite 存储。
- 整编与发布（CesiumLab 4）：多源同屏、地形压平/水面/雕刻/挖洞、模型位置/材质/属性编辑、实时服务 + 静态导出。
- 桌面壳：Electron/Tauri 打包（Windows/macOS），离线运行，内置分发服务与预览。
- 性能：Worker 并行、增量处理、断点续切。

**验收标准**
1. 倾斜样例（开源/自造 OSGB 样例）切片后 3D Tiles 可在 CesiumJS 加载，顶层重建后根节点数 ≤ 设计上限，纹理压缩率 ≥ 50%。
2. KTX2/Draco 产物经 `inspect` 校验扩展字段合法，CesiumJS 实际渲染无报错。
3. 地形编辑算子（压平/挖洞/补洞/法线）有单元测试：编辑区域高度误差 ≤ 量化精度（1/32767 高差）。
4. 实时服务与静态导出对同一数据集渲染结果一致（像素对比阈值 ≥ 99%）。
5. 桌面安装包在干净环境双击可启动，`/api/health` 返回 200，预览页可加载 demo 数据。
6. `npm test` 全绿，CI 产出安装包 artifact。

---

## M3 TerrainRTS 地形高程数据实时切片服务平台

**目标**：把 CesiumLab 地形内核服务化：请求时实时生成瓦片、多数据集融合、动态编辑。

**范围**：实时 quantized-mesh 生成 + LRU 缓存；多 DEM 数据集叠加融合（精度优先）；地形法线、自动补洞、压平、挖洞；HTTP API（数据集 CRUD、瓦片、编辑任务）；编辑器前端（开源）。

**验收标准**
1. 启动服务后不预切片，`GET /terrain/{z}/{x}/{y}.terrain` 在 2s 内返回合法 quantized-mesh（gzip），与离线切片结果一致（解码后顶点/高度完全相等）。
2. 缓存命中后 P95 延迟 ≤ 200ms；缓存可清理。
3. 多数据集融合：高精度区域使用高精度数据、其余使用低精度数据，接缝处高度连续（相邻顶点差 ≤ 1 个量化步长）。
4. 补洞算子：对挖空区域执行补洞后无 NaN、无空洞，`inspect` 校验通过。
5. 编辑后重新请求瓦片即时反映（≤ 1 个请求周期），并有 API 级自动化测试。

---

## M4 PointRTS 点云数据实时切片与服务平台

**目标**：面向百 GB 级点云的 out-of-core 入库与实时 3D Tiles 服务。

**范围**：LAS/LAZ/SHP 流式读取（LAZ 使用 wasm 解码）；多精度 TileBlock 存储；按需装配 `tileset.json + glb`（3D Tiles 1.1）；标量着色、RGB、属性拾取；Meshopt；任务队列；数据集/字段 schema；静态导出；Token 鉴权；Swagger API；Cesium 三维编辑器。

**验收标准**
1. 1 亿点合成数据（或 ≥ 5GB LAS）入库内存占用 ≤ 1GB（out-of-core 生效），任务可断点续跑。
2. 实时服务输出 3D Tiles 1.1（glb + tileset.json），CesiumJS 加载正常；瓦片请求 P95 ≤ 500ms（缓存命中）。
3. LAZ 与同内容 LAS 入库结果点数、包围盒一致。
4. 多数据集融合发布、按字段标量着色、属性拾取 API 有自动化测试。
5. Token 鉴权：无 token 401，错误 token 403；Swagger 文档可访问。

**交付状态**：✅ 核心已交付（`pointrts/`：9 项测试 + 66 项冒烟检查通过）。已实现：流式 LAS 读取、两遍 out-of-core 入库与 `state.json` 断点续跑、八叉树 fine/coarse TileBlock、3D Tiles 1.1 实时装配（glb POINTS）、LRU 缓存、RGB/标量着色、属性拾取、多数据集融合、静态导出、任务队列、Token 鉴权（401/403）、OpenAPI、CLI/demo。待补：LAZ 解码、Meshopt、Cesium 编辑器前端、超大规模（≥5GB）内存基准（验收项 1 未以该规模实测；验收项 3 的 LAZ 目前明确拒绝）。

---

## M5 VectorRTS + DWGRTS 实时切片

**目标**：矢量与 CAD 图纸的实时切片服务。

**范围**
- VectorRTS：SHP/GeoJSON/KML/KMZ 解析；MVT 矢量瓦片；样式引擎与 40+ 模板；AI 样式（可插拔 LLM，无 key 时规则回退）；属性/几何编辑；MBTiles 导出；实时服务。
- DWGRTS：DWG 解析（DXF/LibreDWG 路径，DWG 原生为可选依赖）、多级栅格化、WMTS/TMS 服务、缓存。

**验收标准**
1. 上传 GeoJSON/SHP/KML 后自动生成 MVT 瓦片，`/api/tiles/{z}/{x}/{y}.mvt` 可被 MapLibre/Cesium 解码，要素数与源数据一致。
2. 样式模板 ≥ 40 个且可复用；修改样式后瓦片在 1 个请求周期内更新。
3. MBTiles 导出文件通过 `sqlite` 校验（metadata + tiles 表）。
4. DWG/DXF 样例发布为 WMTS/TMS 服务，多级缩放无空白，`tilemapresource.xml` 合法。
5. 两类服务均有自动化测试与 demo 数据。

---

## M6 PipeSer 管线管网云服务平台

**目标**：浏览器内轻量建模 + 千万级管点承载的 3D Tiles 服务。

**范围**：管点/管线数据模型与 SHP 导入；程序化管段（圆柱/方涵）与附属设施实例生成；材质库与 PBR 编辑；图层树；空间索引 + 流式 3D Tiles；用户/项目/权限；HTTP API。

**验收标准**
1. 导入样例管点/管线 SHP 后自动生成 3D Tiles，CesiumJS 可加载；管段连接关系与属性表一致。
2. 合成 100 万管点数据集可发布并流式浏览，服务内存不随管点数线性增长（分块加载）。
3. 图层树控制颜色/可见性、材质切换有 API 测试；10+ 管线材质、30+ 设施模型可用。
4. 私有化部署模式：多用户、多项目、数据权限隔离测试通过。

---

## M7 CIMRTS + ModelSer

**目标**：BIM/精模实时切片与倾斜模型分布式处理。

**范围**
- CIMRTS：fbx/obj/glb/gltf/ifc/shp/rvm/step/gim/citygml/rvt/dgn/skp/datasmith 入库；要素级属性自定义；构件平移旋转/批量放置；实时切片；模型库；导出 3D Tiles/S3M/I3S/OSGB；HTTP API。
- ModelSer：主/工作节点分布式任务调度；OSGB 顶层重建、KTX2/Draco、压平/挖洞/裁剪；集群化 3D Tiles 服务；按边界权限；导出 OSGB/DEM。

**验收标准**
1. CIMRTS 至少支持 obj/glb/gltf/ifc/shp 五类入库，属性表可自定义字段并批量导入导出；构件级变换 API 测试通过。
2. 倾斜样例经 ModelSer 处理产出 3D Tiles，主节点 + 2 工作节点并行总耗时 ≤ 单节点 70%。
3. 节点故障时任务自动重派，最终产物完整（tileset 引用的 content 100% 可获取）。
4. 按边界权限：越界瓦片请求返回 403。
5. 导出 OSGB/DEM 产物可被对应解析器回读校验。

---

## M8 ESSS + EarthSDK

**目标**：像素流信令管理与三维地球开发包。

**范围**
- ESSS：WebSocket 信令服务、多程序/多实例编排、资源监控、GPU 调度、STUN 配置、分辨率协商、REST API、前端 JS SDK；无 UE 环境用 mock 渲染进程做集成测试。
- EarthSDK：基于 CesiumJS 的场景/图层/分析/效果/标绘 API，低代码场景配置，ESForUE / ESWebView 通信桥接示例。

**验收标准**
1. mock UE 实例 10 并发：信令连接、交换 SDP/ICE、断线重连全部通过；单机实例数不受 3 个限制。
2. 资源不足时拒绝启动新实例并返回明确错误码；实例异常退出后自动回收。
3. REST API（实例列表/启动/停止/指标）有测试；前端 SDK 可完成一次完整会话。
4. EarthSDK 示例页在浏览器中加载地形 + 影像 + 3D Tiles，API 单测覆盖 ≥ 20 个核心方法。

---

## M9 全量集成回归与发布

**目标**：统一门户与一键回归，确认 10 款产品在本地全部可验证。

**验收标准**
1. `npm run verify:all` 一条命令完成 10 款产品的构建、测试、demo 生成与 HTTP 冒烟。
2. 统一门户页可跳转各产品 demo/文档；每个产品 CI job 绿色。
3. 所有产品 README 的能力对照表与实现一致（未实现项明确标注）。
4. 发布 v1.0.0 tag，GitHub Release 附带各产品构建产物与验收报告。

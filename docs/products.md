# 官网产品调研（cesiumlab.com）

> 调研时间：2026-12-26。来源：`http://www.cesiumlab.com/` 首页、9 个产品详情页、`purchase.html`、`downcenter.html`。
> 站点仅支持 HTTP（HTTPS 证书已过期），下载中心为前端渲染，无公开直链，因此版本号/安装包信息以官网页面文案为准。
>
> **合规声明**：本仓库是对公开产品能力的**净室（clean-room）复刻**：只依据官网公开的功能描述、公开格式规范（OGC 3D Tiles、quantized-mesh、WMTS/TMS、glTF 2.0 等）重新实现，不反编译、不复制其二进制、安装包、源码、贴图或文档资源，不使用其商标作为自有产品名。

## 1. 产品矩阵总览

官网将产品分为两条线：**数据处理与服务**（8 款）和 **可视化相关**（2 款），另有 3 个行业解决方案（智慧港口、智慧林业、大数据可视化定制，不属于本次复刻范围）。

| # | 产品 | 定位 | 核心能力关键词 | 官网形态 | 报价（参考） |
|---|------|------|----------------|----------|--------------|
| 1 | **CesiumLab 地理信息基础数据处理平台** | 数据转换 / 切片 / 分发 / 预览 | 地形、影像、点云、实例化模型、倾斜模型、通用模型、BIM；分发服务；三维可视（EarthSDK） | Windows 桌面工具（离线，后台运行） | 免费版 ¥0；USB 年版 ¥7800；USB 永久版 ¥46800；工具源码单模块 6–24 万元 |
| 2 | **CIMRTS 城市信息模型数据服务平台** | 实时切片 + 多源异构入库 + 构件级编辑 | fbx/obj/glb/gltf/ifc/shp/rvm/step/gim/citygml/rvt/dgn/skp/3dsmax/datasmith；属性自定义；CesiumJS+UE 双引擎 | 私有化服务 | ¥16800 / ¥46800 |
| 3 | **PipeSer 管线管网云服务平台** | 管线管网云服务 | SHP 导入、批量建模、无限承载（百万/千万管点）、3D Tiles 输出、材质库、图层树、JS 脚本、私有化 | 云服务 / 私有化 | ¥6800 起（1 万管点） |
| 4 | **ModelSer 实景三维数据分布式管理平台** | 倾斜模型分布式处理与管理 | OSGB 导入、分布式并行、顶层重建、KTX2/Draco、压平/挖洞/裁剪、导出 OSGB/DEM、权限管理、信创 | 主节点 + 工作节点 | ¥16800 主 + ¥2800 工作节点 |
| 5 | **TerrainRTS 地形高程数据实时切片服务平台** | 地形实时切片与编辑 | 实时瓦片、多数据集融合、法线生成、自动补洞、动态编辑、服务发布 | 私有化服务 | ¥16800 / ¥46800 |
| 6 | **VectorRTS 矢量数据实时切片服务平台** | 矢量实时切片 | SHP/GeoJSON/KML/KMZ、AI 样式生成、40+ 模板、所见即所得样式编辑、属性/几何编辑、MBTiles 导出、矢量瓦片 | 私有化服务 | 与 DWGRTS 捆绑 ¥16800 / ¥46800 |
| 7 | **DWGRTS CAD 图纸实时切片服务平台** | DWG 在线地图服务 | DWG 上传、自动切片、WMTS/TMS、多级缩放、嵌入 WebGIS/三维地球 | 私有化服务 | 与 VectorRTS 捆绑 |
| 8 | **PointRTS 点云数据实时切片与服务平台** | 点云实时切片 | LAS/LAZ/SHP 入库、out-of-core、多精度 TileBlock、OGC 3D Tiles 1.1（tileset.json + glb）、Meshopt、Cesium 三维编辑、静态导出、Token 鉴权、Swagger API | 私有化服务 | ¥16800 / ¥46800 |
| 9 | **EarthSDK 三维地球开发包** | 三维地球二次开发 | EarthSDK JS、ESForUE、ESWebView、ESSS；低代码/专业双模式；Cesium 生态 | JS 包 + UE 插件 | ¥16800 起（随 ESSS 主/工作节点） |
| 10 | **ESSS 信令服务器** | UE 像素流管理平台 | 多程序/多实例管理、资源监控、GPU 动态调度、STUN 穿透、WebSocket 信令、解除 3 实例限制、REST/JS 通信 API | 私有化服务 | 免费版 ¥0；¥7800 主 + ¥1200 工作节点 |

## 2. 逐产品详情与复刻拆解

### 2.1 CesiumLab（第一优先级）

**官网定位**：地理信息基础数据处理平台，"数据转换 更胜一筹"，全国 40000+ 创作者。官网同时展示新一代 **CesiumLab 4 / 地理信息数据整编与发布平台**（`cesiumlab-publish.html`）：多源数据同屏对照、地理整编（压平、裁剪、挖洞凿隧、水面、材质/属性编辑）、实时服务 + 静态切片交付、Office 风格布局、项目管理、AI 问答。

**三大功能模块（经典版）**

1. **数据处理**
   - 地形切片：`*.dem / *.tif` 高程 → Cesium 地形格式（quantized-mesh），支持 CTB / VCG 两种切片算法；支持增量处理、不同精度自动融合、无缝拼接、无数据量与范围限制。
   - 影像切片：`*.tif` → OGC 地图切片，支持经纬度、墨卡托、WMS、WMTS，256/512/1024 瓦片尺寸，可设置背景透明、颜色拉伸。
   - 模型切片：点云、倾斜模型（OSGB）、FBX、OBJ、BIM、SHP → 渐进加载切片；点云支持属性存储、空间投影变换、百万级点位、ENU/EPSG/WKT 定位、颜色计算；倾斜支持顶层金字塔重建、纹理压缩（jpg/png/webp/ktx2）、强制双面/无光照；通用模型支持投影变换、KTX2、BIM（RVT/DGN 导出插件 CLM，构件结构树与属性）；建筑体块（SHP 面 + 字段 → 白模，按条件贴图、单体化数据）；实例化模型（SHP 点位 + LOD 模型 → i3dm）。
   - 存储：散列、紧凑、数据库多种方式（3D Tiles 1.0 / 1.1）。
2. **分发服务**：内置轻量 HTTP 服务，一键部署私有化服务；地形服务、影像服务、3D Tiles 服务、场景服务、LOD 模型库服务、资源服务、静态文件服务；CesiumJS / Cesium for UE / Cesium for Unity 可直接调用。
3. **三维可视**：集成 EarthSDK 作为预览工具（漫游、视图、瓦片、地形、分析、效果、标绘、其他菜单），场景整合与开发调试。

**版本与功能边界（官网购买页）**

| 能力 | 免费版 | USB 年版/永久版 |
|------|--------|-----------------|
| 在线使用（不含下列高级功能） | ✓ | ✓ |
| 离线私有化部署 | ✗ | ✓ |
| 影像切片：自定义瓦片尺寸 | ✗ | ✓ |
| 点云切片：Draco 压缩 | ✗ | ✓ |
| 倾斜模型：顶层重建 + KTX2 纹理压缩 | ✗ | ✓ |
| 通用模型：投影变换 + KTX2 + BIM 处理 | ✗ | ✓ |

**复刻拆解**

| 模块 | 输入 → 输出 | 关键技术 | 里程碑 |
|------|-------------|----------|--------|
| 地形切片 | GeoTIFF DEM → `layer.json` + `{z}/{x}/{y}.terrain`（gzip quantized-mesh 1.0） | 地理瓦片金字塔、双线性采样、高度量化、zigzag delta、high-water-mark 索引、边索引 | M1 |
| 影像切片 | GeoTIFF RGB(A) → XYZ `{z}/{x}/{y}.png|jpg|webp` + metadata + tilemapresource | Web Mercator 重投影、瓦片尺寸 256/512/1024、背景透明 | M1 |
| 点云切片 | LAS → `tileset.json` + `pnts` 八叉树 | LAS 1.2/1.4 解析、ECEF/RTC_CENTER、八叉树 LOD、RGB | M1 |
| 通用模型切片 | OBJ → `b3dm`（内嵌 GLB） | OBJ 解析、glTF 2.0 构建、ENU→ECEF 定位、b3dm 封装 | M1 |
| 实例化模型切片 | SHP 点 + DBF + 模型 → `i3dm` | SHP/DBF 解析、实例位置/高度属性、i3dm 封装 | M1 |
| 分发服务 | 目录 → HTTP 服务 + `/api/layers` | CORS、gzip Content-Encoding、Content-Type、路径穿越防护 | M1 |
| 三维可视 | CesiumJS 预览页 | 地形/影像/3D Tiles 加载、自动相机定位 | M1 |
| 倾斜模型（OSGB） | OSGB → 3D Tiles | OSGB 二进制解析、顶层重建、纹理压缩、压平/挖洞 | M2 |
| 高级压缩 | KTX2 / Draco / Meshopt、3D Tiles 1.1 数据库存储 | KTX2 编码、Draco、SQLite 存储 | M2 |
| 建筑体块 / BIM / CLM | SHP 面 + 字段、RVT/DGN 插件、IFC | 白模生成、构件树、属性外挂 | M2 |
| 整编与发布（CesiumLab 4） | 多源同屏、压平/裁剪/雕刻/挖洞、实时+静态服务 | 实时瓦片生成、地形/模型编辑算子 | M2 |
| 桌面壳与安装包 | Electron/Tauri 壳、离线运行、项目管理 | 打包、后台服务、托盘 | M2 |

### 2.2 CIMRTS

- **输入**：fbx、obj、glb、gltf、ifc、shp、rvm、step、gim、citygml；rvt、dgn（直接或经 CLM）；UE Datasmith、skp、3ds Max（仅 Windows）。
- **能力**：实时切片（所见即所得）、要素类/属性结构自定义与批量导入导出、3D Tiles 内置属性自定义、模型库与场景搭建、构件级平移旋转/批量放置、CesiumJS + UE 双引擎预览、顶点压缩与纹理压缩、资源库、导出 3D Tiles/S3M/I3S/OSGB、HTTP API、OEM。
- **复刻重点**：多格式入库管线、要素级属性表、实时切片服务、构件编辑 API。与 CesiumLab 的模型切片共用 glTF/3D Tiles 内核。

### 2.3 PipeSer

- **输入**：管点/管线矢量（SHP 等）；JS 脚本自定义字段映射。
- **能力**：浏览器内轻量建模（拖拉拽）、批量生成管线模型、百万/千万管点承载、标准 3D Tiles 输出（Cesium/UE/Unity）、10+ 管线材质与 30+ 带 LOD 的附属设施库（检查井、接线箱、篦子、路灯、信号灯）、PBR 实时材质编辑、图层树、私有化与用户权限、HTTP API。
- **复刻重点**：管网拓扑数据模型、程序化管段/管点网格生成、实例化 LOD、空间索引与流式瓦片、材质库。

### 2.4 ModelSer

- **输入**：OSGB 倾斜模型、3D Tiles、S3M、I3S。
- **能力**：主节点 + 工作节点分布式并行（加节点近线性提速）、顶层重建、KTX2/Draco、无限范围与精度、压平/挖洞/替换纹理/裁剪、多数据集合并、集群化 3D Tiles 服务、按边界的数据权限、导出 OSGB/DEM、信创适配、HTTP API、编辑器开源。
- **复刻重点**：任务分片调度、对象存储、分布式瓦片合并、空间权限、倾斜编辑算子。

### 2.5 TerrainRTS

- **能力**：实时动态瓦片（请求时生成，跳过预切片）、多数据集融合、动态编辑、法线生成、自动补洞、效果优化、服务发布、HTTP API、编辑器开源。
- **复刻重点**：地形瓦片按需生成 + 缓存、多源 DEM 融合、补洞/法线/压平/挖洞算子、实时 quantized-mesh 服务。可直接复用 CesiumLab 地形内核。

### 2.6 VectorRTS

- **输入**：Shapefile、GeoJSON、KML/KMZ；输出：矢量瓦片（MVT）、实时服务、MBTiles 导出、EarthSDK 接入。
- **能力**：一键发布、AI 样式生成（自然语言 → 样式）、40+ 行业模板、模板复用、可视化样式编辑、属性/字段/几何编辑、质量管理、服务与缓存管理、HTTP API。
- **复刻重点**：矢量瓦片编码（MVT）、GeoJSON/KML/SHP 解析、样式 DSL、模板库、AI 样式（可插拔 LLM 或规则回退）。

### 2.7 DWGRTS

- **输入**：AutoCAD DWG；输出：WMTS/TMS 栅格瓦片地图服务，可嵌入 WebGIS 与三维地球。
- **能力**：上传即切片、多级缩放、即插即用、HTTP API。
- **复刻重点**：DWG 解析（开源 ODA 替代如 LibreDWG 或 DXF 作为降级路径）、矢量渲染为瓦片（Canvas/Skia）、WMTS/TMS 服务、缓存。

### 2.8 PointRTS

- **输入**：LAS/LAZ/SHP；**输出**：OGC 3D Tiles 1.1（tileset.json + glb，或 pnts）、静态导出。
- **能力**：一键发布、out-of-core 入库（百 GB）、多精度 TileBlock（细→粗格抽稀）、实时装配瓦片、Meshopt 顶点压缩、Cesium 三维编辑（RGB、标量渐变色、属性拾取、性能分析）、数据集目录树、字段 schema、多数据集融合、任务队列、Swagger API、Access Token。
- **复刻重点**：流式 LAS/LAZ 读取、多级八叉树块存储、按需 glTF 点云瓦片装配、标量着色、拾取与性能统计。与 CesiumLab 点云内核同源。

### 2.9 EarthSDK

- **组成**：EarthSDK JS（Cesium 之上的三维地球 API，低代码/专业双模式）、ESForUE（UE 插件）、ESWebView（WebView 嵌入通信）、ESSS 信令服务器。
- **能力**：场景/图层/瓦片/地形/分析/效果/标绘等 API，去水印商业授权。
- **复刻重点**：基于 CesiumJS 的封装 API、场景配置 DSL、UE/WebView 桥接示例；ESSS 见下。

### 2.10 ESSS

- **能力**：UE 像素流一键部署、多程序/多实例管理、服务器资源监控、按资源判定实例启动、GPU 动态调度、内置 STUN 穿透、WebSocket 信令（替代 UDP）、分辨率适配无黑边、解除 UE 单机 3 实例限制、REST API + 前端 JS 通信示例、主/工作节点。
- **复刻重点**：WebSocket 信令服务器、实例编排与健康检查、GPU 资源探测与调度、STUN/TURN 配置、前端 SDK。无 UE 环境时可用 mock 渲染进程验证信令与调度逻辑。

## 3. 官网报价与商业模式（仅作背景，不复刻）

- CesiumLab：免费版 / USB 年版 ¥7800 / USB 永久版 ¥46800；工具源码按模块 6–24 万元（C++），全套源码招投标另计。
- 其余 RTS 系列与 ModelSer/CIMRTS/EarthSDK：单机年版 ¥16800、永久版 ¥46800 为主；工作节点 ¥1200–¥7800。
- PipeSer 按管点数授权（1 万 ¥6800、10 万 ¥16800、不限量面议）。
- ESSS：免费版 + ¥7800 / ¥22800。

## 4. 复刻总体原则

1. **格式优先**：所有输出必须符合公开标准，可被 CesiumJS 等第三方引擎直接消费。
2. **可本地验证**：每个产品都有 CLI / HTTP API + 自动化测试 + 本地 demo，验收标准必须可机器检验。
3. **由内到外**：先做 CesiumLab（数据内核），再让 TerrainRTS / PointRTS / CIMRTS / ModelSer 复用其内核；VectorRTS/DWGRTS/PipeSer 复用瓦片服务与渲染；ESSS/EarthSDK 最后收口。
4. **诚实标注**：未实现的能力在 README 的「能力对照表」中明确标记，不把占位当作完成。

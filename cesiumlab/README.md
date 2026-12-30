# CesiumLab 地理信息基础数据处理平台（净室复刻 · M1 首期已开工）

> 官网：http://www.cesiumlab.com/cesiumlab.html　｜　所属里程碑：**M1**　｜　状态：✅ 二期完成并完成浏览器验收（十类任务全部实现，pytest 62/62 通过；2026-12-30）

## 定位

面向测绘与 GIS 基础数据生产的桌面端处理平台：将地形高程、影像、点云、通用三维模型和矢量点位等原始数据离线转换为 CesiumJS 可直接加载的标准瓦片，并提供本地分发服务与三维预览。本目录规划的是其净室复刻版，仅依据公开功能描述与开放格式规范实现。

## 官网能力清单

- 地形切片：DEM（tif 等）→ Cesium 地形瓦片，支持多精度融合、无缝拼接与增量处理
- 影像切片：影像 tif → OGC 地图瓦片，支持经纬度/墨卡托/WMS/WMTS 方案、多种瓦片尺寸、背景透明与颜色拉伸
- 模型切片：点云、倾斜模型（OSGB）、FBX/OBJ 等通用模型、BIM、SHP → 渐进加载 3D Tiles；点云支持属性存储与投影变换；倾斜支持顶层重建与纹理压缩
- 建筑体块与实例化：SHP 面 + 高度字段 → 建筑白模；SHP 点位 + 模型 → 实例化模型；BIM 构件结构树与属性
- 存储与输出：散列/紧凑/数据库等多种存储方式，支持 3D Tiles 规范
- 分发服务：内置 HTTP 服务发布地形、影像、3D Tiles、场景、模型库与静态资源，可被 CesiumJS / UE / Unity 调用
- 三维可视：集成三维地球预览工具进行场景加载、漫游、瓦片与地形查看

## 复刻范围

> **策略（2026-12-28 与你确认）：先复刻全部能力，再做产品升级。** 依据 4.0.17 运行时逆向规格（索引见根目录 [`../docs/analysis.md`](../docs/analysis.md)，规格原文在仓库外 `/Users/a1-6/.cache/cesiumlab-re/specs/`，不入 git）逐任务类型对齐官方行为；仍不复刻商业授权、USB 加密狗与收费限制机制（对应字段/流程按"免费可用"处理）。

> **首期范围已冻结（2026-12-28 你确认「五类精确级任务先行」）**：
> - ✅ 首期实现：`terrain` / `image` / `heightmap` / `imageandterrain` / `tile2tile` 五类任务 + `.clt` 紧凑存储（sqlite）与散列存储 + 分发服务 + CesiumJS 预览。
> - ✅ 二期已完成（2026-12-29 你确认「二期全部开工」）：`osgb` / `model` / `pdtile_v4`(点云) / `i3dm` / `3dgs` 五类任务，架构与任务 JSON 契约对齐 specs/06–10（实现边界见「已知的诚实标注」）。
> - 首期技术选型：Python 3 包 `cesiumlab`（tifffile + numpy + pyproj + pillow，无系统 GDAL 依赖），CLI `python -m cesiumlab --task=task.json` 对齐官方任务 JSON/信封结构（specs 01–05、08）。

**核心必做（首期建议验收范围）**

- 地形切片：GeoTIFF DEM → quantized-mesh 瓦片 + `layer.json`
- 影像切片：GeoTIFF 影像 → Web Mercator XYZ 瓦片（支持 256/512/1024 尺寸与透明背景）+ 元数据
- 点云切片：LAS → 3D Tiles 点云（空间分块、点数守恒、RGB）
- 通用模型切片：OBJ / GLB → 3D Tiles 模型（内嵌 glTF/GLB），支持经纬度与高程定位
- 实例化模型切片：SHP 点 + DBF 属性 → 实例化 3D Tiles
- 分发服务：本地 HTTP 静态分发、图层发现接口、CORS、gzip、路径穿越防护
- 三维预览：基于开源 CesiumJS 的本地预览页，自动加载地形/影像/3D Tiles；附带演示数据与自动化测试

**可选或降级边界（开工前与你确认是否纳入首期）**

- 倾斜模型 OSGB 解析与顶层重建（mergeTop）、KTX2/Draco/SPZ 纹理与几何压缩（开工时确认是否纳入首期）
- BIM：IFC 可直接评估解析；RVT/DGN 依赖专有软件，建议用 IFC 或中间格式替代
- 建筑体块白模、地形整编（压平/挖洞/补洞/法线）、3D Tiles 1.1 纯 GLB 输出、3DGS 切片（KHR_gaussian_splatting）
- 原生桌面安装包：首期可降级为「本地服务 + 自动打开浏览器预览」形态，桌面壳后续再议
- 不复刻商业授权、USB 加密狗与收费限制机制

## 已逆向确认的任务类型（对齐 4.0.17）

| 任务类型 | 原生程序 | 规格 |
|---|---|---|
| terrain 地形切片 | `XbsjTerrainBuilder.exe` | specs/01 |
| image 影像切片 | `XbsjImageTiler.exe` | specs/02 |
| heightmap 高程图导出 | `XbsjHeightmap.exe` | specs/03 |
| imageandterrain 地形影像合并 | `XbsjDemToTiles.exe` | specs/04 |
| tile2tile 格式转换（loose ⇄ `.clt`） | `XbsjTile2Tile.exe` | specs/05 |
| osgb 倾斜模型切片 | `XbsjOsgb2Tiles.exe` + `XbsjOsgb.dll` | specs/06 |
| model 通用模型切片 | `XbsjModel2Tiles.exe` + `XbsjModel.dll`（7 个导入插件） | specs/07 |
| pdtile_v4 点云切片 | `XbsjPointcloudTiler.exe` | specs/08 |
| i3dm 实例模型切片 | `XbsjInstanceTiles.exe` | specs/09 |
| 3dgs 切片 | `Xbsj3DGSTiler.exe` | specs/10 |
| 通用存储/压缩（`.clt`、gzip、TilesStorage file/sqlite/minio/mongodb/postgres） | `XbsjStorage.dll` | specs/00 |

格式一致性验证：`verify/run_verify.py` 38/38 通过（`.clt` 往返、gzip、b3dm/subtree/quantized-mesh 头、UI/exe 字符串交叉核对）。

### 桌面 GUI 切片工具（2026-12-30 方向修正，M1-UI）

> 此前交付形态为「合成数据演示预览页」，不是可供用户处理真实数据的工具。按用户确认，M1 必须交付**桌面 GUI 切片工具**，内核复用既有十类任务实现（GUI 与 CLI 共用同一 task JSON 契约）。

**核心必做**：
- 启动即进入桌面工具主窗口：左侧十类任务类型列表、中部按任务类型动态生成的参数表单（输入文件/目录选择、输出目录、关键参数）、右侧/下方任务队列、进度条与实时日志。
- 任务执行：表单 → 标准 task JSON → 后台线程调用 `run_task`，UI 不冻结；支持提交、停止、成功/失败状态与可读错误提示。
- 配置互通：表单与完整 JSON 双向切换，任务配置可导入/导出 `.json`，并由 `python -m cesiumlab --task` 直接复现。
- 输出闭环：一键打开输出目录、一键启动本地分发服务并在浏览器预览**当前输出目录**的瓦片（不再固定指向合成演示数据）。
- 入口：`python -m cesiumlab gui`（PySide6 桌面应用），附 macOS 双击启动器。

**可选或降级边界**：
- 多任务并行/拖拽排队、原生安装包签名与自动更新：首期不做（单任务串行队列）。
- 云存储（minio/mongodb/postgres）、商业授权/加密狗、OSGB 二进制解析与 Draco/SPZ/KTX2 压缩：延续上文「已知的诚实标注」，GUI 如实显示降级提示，不伪造能力。

## 验收标准

以下为**首期范围已冻结的量化验收标准**（2026-12-28 确认；性能类阈值按本机实测环境校准）：

1. **工程**：`pytest` 全部通过；`python -m cesiumlab.demo` 一键生成完整演示数据目录（五类任务输出 + 服务配置）。
2. **tile2tile 与 .clt 存储**：散列 3D Tiles 目录 → `.clt` → 散列目录，**全部文件字节级一致**；`.clt` 的表结构为 `tiles(md5 VARCHAR(16), path text, tile blob, type VARCHAR(20))` + 唯一索引 `tiles_md5key` + `infos(params)`，`md5=md5(path)`、`blob=gzip(内容)`、`infos={"zip":true}`（对照 specs/00、05）；反向（`.clt`→散列）同样往返一致。
3. **image 影像切片**：GeoTIFF（EPSG:4326 或 Web Mercator）→ XYZ/TMS 瓦片（256/512 可选、透明背景、`tilemapresource.xml`）；抽样瓦片中心像素与源数据重投影值一致（容差 ±2 DN 或 ±1%）。
4. **terrain 地形切片**：DEM → quantized-mesh 瓦片 + `layer.json`；解码器可解析顶点/索引；抽样瓦片顶点反算高程与源 DEM 差 ≤ 1m（源分辨率内）；相邻瓦片公共边高程一致（差 ≤ 1m）。
5. **heightmap**：按 specs/03 语义输出 16 位灰度大端 PNG 网格；抽样像素换算高程与源 DEM 差 ≤ 1m；范围外为 0。
6. **imageandterrain**：地形瓦片 → 带纹理 b3dm/glb；`tileset.json`（含根 transform）可被 CesiumJS 加载；纹理 UV 与地形 bounds 对应。
7. **分发服务**：HTTP 返回正确 Content-Type/CORS；Range 请求生效；路径穿越（含 URL 编码变体）返回 400/404。
8. **预览**：浏览器加载地形/影像/3D Tiles 无未捕获脚本错误；CI 对应 job 绿色并上传演示产物。

以下为**二期范围已冻结的量化验收标准**（2026-12-29 确认「二期全部开工」）：

9. **osgb 倾斜模型切片**（specs/06）：OBJ/MTL 目录（`Data/<folder>/<folder>.obj`）→ 每 folder 一个 b3dm/glb 瓦片 + `tileset.json`（`generatetool=osgb2tiles5@www.cesiumlab.com`、根 transform、refine）；`outPutb3dm` 切换 b3dm（28 字节头）/glb；`reverseTriangle` 翻转三角形绕序；`mergeTop` 将子瓦片合并到顶层；`cache.db` 表结构符合 `CREATE TABLE if not exists [<table>] (id, json, bin BLOB)` 且 `recover` 可续跑。验收：b3dm/glb 头合法；顶点位置与源 OBJ 一致（差 ≤ 1e-3m）；mergeTop 后顶层顶点数 = 各子瓦片之和；cache.db 行数 = 瓦片数。
10. **model 通用模型切片**（specs/07）：OBJ（单/多文件）→ 三路径 `lod`（八叉树 + tileset 层级 + geometricError 递减）/ `nolod`（单层合批）/ `gltf`（单 glb）；`outPutb3dm` 生效；`tileset.json` root boundingVolume 覆盖源 bbox。验收：三模式结构合法；lod 叶子顶点总数 = 源顶点数（无丢失）；b3dm/glb 头合法。
11. **pdtile_v4 点云切片**（specs/08）：LAS 1.2 / CSV / SHP 点 → quadtree `.pnts` + `tileset.json`；`maxPointCount` 控制叶子点数上限、`maxZoom` 限制深度；`saveColor` 输出 RGB；`fields` 写入 BatchTable；`enuRoot` 决定根 ENU 原点。验收：pnts 28 字节头（`pnts`）、各瓦片 `POINTS_LENGTH` 总和 = 输入点数（无丢失）、位置解码误差 ≤ 1e-2m、BatchTable 含所选字段。
12. **i3dm 实例模型切片**（specs/09）：点 CSV/SHP + 模型 glb → `.i3dm`（32 字节头 `i3dm`、gltfFormat）+ `tileset.json`；`heading/scale/height/xOffset/yOffset/zOffset` 支持 `[min,max]` 随机或按字段驱动；`terrains` 可选高程修正。验收：i3dm 头合法、`INSTANCES_LENGTH` = 点数、实例位置/朝向与输入一致（≤ 1e-2）、BatchTable 含属性字段。
13. **3dgs 切片**（specs/10）：3DGS `.ply`（binary_little_endian/ascii）→ 3D Tiles 1.1 瓦片化 glb（`KHR_gaussian_splatting`；`extensionsUsed` 含 `3DTILES_content_gltf` / `KHR_gaussian_splatting` / `KHR_gaussian_splatting_compression_spz_2` / `KHR_spz_gaussian_splats_compression`，`extensionsRequired` 含 `3DTILES_content_gltf` / `KHR_gaussian_splatting`——SPZ 压缩未实现，如实降级）+ `tileset.json`（version 1.1、root transform/box/geometricError）；`maxPointCount`/`maxZoom` 控制切分。验收：tileset 1.1 与扩展串一致；glb 内高斯数量总和 = 输入 splat 数；叶子瓦片 splat 数 ≤ maxPointCount。

**桌面 GUI 切片工具验收标准（2026-12-30 确认，AC G1–G5）**：

- **G1 窗口与响应**：`python -m cesiumlab gui` 启动无异常；主窗口列出全部十类任务与对应参数表单；任务在后台线程执行，运行期间主窗口可交互、进度与日志实时刷新。
- **G2 真实数据等价性**：在 GUI 中选择用户提供的真实输入（GeoTIFF/OBJ/LAS/CSV 等）与输出目录执行，生成的 `layer.json` / `tileset.json` 与瓦片文件与同一 task JSON 经 CLI 执行的产物一致；输入缺失或格式不支持时给出可读错误且不崩溃。
- **G3 配置互通**：GUI 导出的任务 `.json` 可被 `python -m cesiumlab --task` 直接执行；CLI 的 task JSON 可导入 GUI 并回填表单。
- **G4 结果闭环**：队列状态（等待/运行/成功/失败）、进度与日志可观测；一键打开输出目录、一键启动分发服务并打开浏览器预览当前输出目录的图层。
- **G5 自动化与走查**：配置映射、导入导出、任务执行与异常路径有自动化测试覆盖；`pytest` 全绿；真实启动 GUI 完成一次端到端走查并截图留证。

## 当前状态

✅ **M1 完成（含桌面 GUI 切片工具，2026-12-30 方向修正并走查）**。二期内核完成并浏览器走查（2026-12-29 开工，2026-12-30 完成走查）；桌面 GUI 工具 `python -m cesiumlab gui` 已完成并端到端走查。pytest **89/89 通过**；无头 Chrome 打开 `preview.html` 实测 86 个请求全 200、0 脚本异常，地形/影像/3D Tiles 三层正常叠加（详见 `../docs/verification.md`）。

**已实现**（`src/cesiumlab/`，净室：仅依据 specs/00–10 逆向规格，不含原站任何二进制/资源）：

首期（五类精确级任务）：

| 模块 | 说明 | 验收标准 |
|---|---|---|
| `storage/sqlite.py` | `.clt` 紧凑存储：精确 DDL、`md5=md5(path)`、无条件 gzip、`infos={"zip":true}`、commitCount 批提交 | #2 |
| `storage/file.py` | 散列存储（对照 TilesStorageFile） | #2 |
| `tasks/tile2tile.py` | loose ⇄ `.clt` 双向转换（读时自动 gunzip） | #2 |
| `tasks/image.py` | 影像切片：4326/3857、256/512/1024、全金字塔 z0..zmax、透明背景、`tilemapresource.xml` + `meta.json`、google/tms | #3 |
| `tasks/terrain.py` | 地形切片：tilesize=65=区间数（N+1 共享边顶点网格）、tmscompatible、google 翻转、gzip 可选、`layer.json` + `meta.json` | #4 |
| `tasks/heightmap.py` | 16 位灰度 PNG 高度图：ENU 网格（row0=北）、FLT_MAX 哨兵→像素 0、`.uesetting` 公式（float32 精度复刻） | #5 |
| `tasks/imageandterrain.py` | 地形影像合并：根级自动判定、ENU 局部坐标 + 根 transform、裙边（bboxX/32）、隐式瓦片（`subt\x01` 24 字节 subtree）/显式树、glb/b3dm（28 字节头）、缺影像白模回退 | #6 |
| `quantizedmesh.py` | quantized-mesh 1.0 编码器（88 字节头、zigzag、高水位重编号、四边索引）+ 独立解码器 | #4 |
| `server.py` | 分发服务：CORS/Content-Type/Range(206/416)/HEAD/OPTIONS/路径穿越防护 | #7 |
| `demo.py` | `python -m cesiumlab.demo --out <dir>` 一键生成演示数据目录（五类任务 + `.clt` 往返 + `preview.html` + `serve.json`） | #1/#8 |
| `geo/` | TileScheme（4326/3857，tmscompatible）+ GeoTiff 读取（tifffile，无系统 GDAL） | — |

二期（五类模型/点云任务）：

| 模块 | 说明 | 验收标准 |
|---|---|---|
| `tasks/osgb.py` | 倾斜模型切片：OBJ/MTL 目录 → 每 folder 一个 glb/b3dm + tileset（`generatetool=osgb2tiles5@www.cesiumlab.com`、根 transform、ADD）；`in_srs`（ENU/EPSG）+ `srsorigin`；`reverseTriangle`、`outPutb3dm`、`mergeTop`（顶层合并内容）、`enuPerTile`（逐瓦片 transform）、`cache.db`（`[tiles](id,json,bin BLOB)`）+ `recover` 续跑 | #9 |
| `tasks/model.py` | 通用模型切片：OBJ（单/多文件）→ `lod`（八叉树细分 + 逐层 geometricError 递减）/`nolod`（单层合批）/`gltf`（单 glb）；`outPutb3dm`；`origin` 根 transform | #10 |
| `tasks/pdtile.py` | 点云切片（`pdtile_v4`）：LAS 1.2/1.4 + CSV + SHP/DBF → 简单四叉树 `.pnts` + tileset；`maxPointCount`/`maxZoom`；`saveColor` RGB；`fields` → BatchTable；`enuRoot`；`cach.sqlite` 缓存 + `skipImport` 续跑；`method=s2` 告警回退 | #11 |
| `tasks/i3dm.py` | 实例模型切片：CSV/SHP 点 + 模型 glb → `.i3dm`（32 字节头、gltfFormat=1、EAST_NORTH_UP）+ tileset（根 transform/box）；`heading/scale/height/xOffset/yOffset/zOffset` 支持 `[min,max]` 随机或字段驱动；`terrains` 高程修正；BatchTable 属性列 | #12 |
| `tasks/gs3d.py` | 3DGS 切片：`.ply`（binary/ascii）→ 3D Tiles 1.1 四叉树瓦片化 glb（`KHR_gaussian_splatting`，POSITION/_ROTATION/_SCALE/_OPACITY/COLOR_0，POINTS）+ tileset 1.1（4 扩展串、`extensionsRequired` 含 content_gltf + gaussian_splatting）；`maxPointCount`/`maxZoom`；`origin` 根 transform | #13 |
| `gltf.py` | 共用 GLB 构建器（accessor/texture/material/mesh/node/extensions）+ b3dm 封装 + ENU 变换/box 工具 + GLB 解析读取（测试用） | — |
| `readers.py` | 净室读取器：OBJ/MTL、LAS 1.2/1.4（格式 0–3/6–7）、CSV 点、SHP/DBF 点、3DGS PLY | — |

**已知的诚实标注（未实现/降级项）**：
- `imageandterrain` 仅支持散列目录输入（`.pak`/sqlite 输入未实现）；纹理压缩仅 jpgorpng（PNG 原样嵌入），webp/ktx2/dxt/draco 未做。
- `terrain`/`image` 的 sqlite/minio/mongodb/postgres 输出序列化未实现（file 输出完整；`.clt` 经 tile2tile 可达 sqlite）。
- heightmap 的 terrain 源仅 GDAL 栅格（STGdalInput 语义）；`.pak`/散列 terrain/3D Tiles 源未实现；非 4326 栅格用点变换采样替代 GDAL warp。
- AC #8 已用无头 Chrome（SwiftShader）实测通过；CI 仅保证预览页生成与服务可用性，浏览器渲染仍以 `../docs/verification.md` 的实测记录为准。
- **二期实现边界**：
  - `osgb`：`.osgb` 二进制场景图不解析（几何输入为 OBJ/MTL，同一处理管线）；Draco/KTX2/纹理压缩未实现；`tileNameType` 接受但不影响命名；`skipPerTile`/`skipExist` 未实现；mergeTop 为全量合并（未做网格简化 simplyMesh）。
  - `model`：仅 OBJ 输入（FBX/SKP/IFC/CLM/SHP/DATASMITH 导入插件未实现）；meshopt/Draco/纹理压缩未实现；属性 BatchTable、SHP 纹理投影、scenetree 复用未实现。
  - `pdtile_v4`：`method=s2`（S2 球面切分）未实现（告警回退 simple）；Draco 点云压缩未实现；LAZ 不支持；`next3dtiles`/`meshopt` 键未实现。
  - `i3dm`：模型输入仅 `.glb`（`.gltf` 外引未实现）；点输入 CSV/SHP（其他 GDAL 矢量未实现）；tile 聚类为单瓦片（未做空间聚类分块）。
  - `3dgs`：SPZ 压缩未实现（`spz` 标志接受，输出未压缩 KHR_gaussian_splatting 属性；tileset 仍按 specs/10 列出 4 个扩展串，`extensionsRequired` 如实只要求 content_gltf + gaussian_splatting）；COLMAP 目录输入 / metadata.xml 地理参考 / histogramParms 过滤 / task2 单 glb 模式未实现。

**使用方式**：
```bash
pip install -e "./cesiumlab[gui,test]"       # 含 PySide6 桌面 GUI 与 pytest
python -m cesiumlab gui                      # 桌面 GUI 切片工具（选数据、配参数、执行、预览；macOS 可双击 launch_gui.command）
python -m cesiumlab --task task.json          # 十类任务：terrain/image/heightmap/imageandterrain/tile2tile/osgb/model/pdtile_v4/i3dm/3dgs
python -m cesiumlab --task task.json --recover  # osgb 从 cache.db 续跑
python -m cesiumlab.demo --out ./demo        # 一键生成完整演示数据目录（AC #1）
python -m cesiumlab.demo --root <数据目录>    # 仅生成 preview.html
python -m cesiumlab serve --root <数据目录> --port 8000   # 分发服务，浏览器打开 /preview.html
cd cesiumlab && python -m pytest tests -q     # 89 项自动化测试
```

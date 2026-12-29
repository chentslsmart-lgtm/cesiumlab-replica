# CesiumLab 地理信息基础数据处理平台（净室复刻 · M1 首期已开工）

> 官网：http://www.cesiumlab.com/cesiumlab.html　｜　所属里程碑：**M1**　｜　状态：✅ 首期完成（五类精确级任务 + .clt 存储 + 分发服务 + CesiumJS 预览，pytest 32/32 通过）；二期五类任务待开工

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
> - ⏭ 二期另行开工：`osgb` / `model` / `pdtile_v4`(点云) / `i3dm` / `3dgs`。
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

## 当前状态

✅ **首期完成（2026-12-28 开工，2026-12-29 收尾）**。pytest **32/32 通过**。二期五类任务（osgb/model/pdtile_v4/i3dm/3dgs）待明确开工指令。

**已实现**（`src/cesiumlab/`，净室：仅依据 specs/00–05 逆向规格，不含原站任何二进制/资源）：

| 模块 | 说明 | 验收标准 |
|---|---|---|
| `storage/sqlite.py` | `.clt` 紧凑存储：精确 DDL、`md5=md5(path)`、无条件 gzip、`infos={"zip":true}`、commitCount 批提交 | #2（字节级往返一致） |
| `storage/file.py` | 散列存储（对照 TilesStorageFile） | #2 |
| `tasks/tile2tile.py` | loose ⇄ `.clt` 双向转换（读时自动 gunzip） | #2 |
| `tasks/image.py` | 影像切片：4326/3857、256/512/1024、全金字塔 z0..zmax、透明背景、`tilemapresource.xml` + `meta.json`、google/tms | #3 |
| `tasks/terrain.py` | 地形切片：tilesize=65=区间数（N+1 共享边顶点网格）、tmscompatible、google 翻转、gzip 可选、`layer.json`（available 逐级矩形）+ `meta.json`（latLonBounds=源数据真实范围） | #4 |
| `tasks/heightmap.py` | 16 位灰度 PNG 高度图：ENU 网格（row0=北）、FLT_MAX 哨兵→像素 0、`.uesetting` 公式（specs/03 §7 float32 精度复刻） | #5 |
| `tasks/imageandterrain.py` | 地形影像合并：根级自动判定（单瓦片覆盖数据范围）、ENU 局部坐标 + 根 transform（ENU→ECEF 列主序 4×4）、裙边（bboxX/32）、隐式瓦片（`subt\x01` 24 字节 subtree 容器 + 可用性位流）/显式树、glb/b3dm（28 字节头）、缺影像白模回退 | #6 |
| `quantizedmesh.py` | quantized-mesh 1.0 编码器（88 字节头、zigzag、高水位重编号、四边索引）+ 独立解码器 | #4 |
| `server.py` | 分发服务：CORS/Content-Type/Range(206/416)/HEAD/OPTIONS/路径穿越防护（含 URL 编码变体） | #7 |
| `demo.py` | `python -m cesiumlab.demo --out <dir>` 一键生成演示数据目录（合成 DEM → 五类任务输出 → `.clt` 往返 → `preview.html` + `serve.json`）；`--root <dir>` 仅重生成预览页 | #1/#8 |
| `geo/` | TileScheme（4326/3857，tmscompatible）+ GeoTiff 读取（tifffile，无系统 GDAL） | — |

**已知的诚实标注（未实现/降级项）**：
- `imageandterrain` 首期仅支持散列目录输入（`.pak`/sqlite 输入未实现）；纹理压缩仅 jpgorpng（PNG 原样嵌入），webp/ktx2/dxt/draco 未做。
- `terrain`/`image` 的 sqlite/minio/mongodb/postgres 输出序列化未实现（file 输出完整；`.clt` 经 tile2tile 可达 sqlite）。
- heightmap 的 terrain 源仅 GDAL 栅格（STGdalInput 语义）；`.pak`/散列 terrain/3D Tiles 源未实现；非 4326 栅格用点变换采样替代 GDAL warp（已注明偏差）。
- AC #8 的浏览器端人工验证（页面无脚本错误）需真实浏览器，CI 仅保证预览页生成与服务可用性。
- 二期（未开工）：`osgb` / `model` / `pdtile_v4` / `i3dm` / `3dgs`。

**使用方式**：
```bash
pip install -e ./cesiumlab[test]
python -m cesiumlab --task task.json          # 五类任务（terrain/image/heightmap/imageandterrain/tile2tile）
python -m cesiumlab.demo --out ./demo        # 一键生成完整演示数据目录（AC #1）
python -m cesiumlab.demo --root <数据目录>    # 仅生成 preview.html
python -m cesiumlab serve --root <数据目录> --port 8000   # 分发服务，浏览器打开 /preview.html
cd cesiumlab && python -m pytest tests -q     # 32 项自动化测试
```

按仓库协作约定：二期五类任务在你明确下达开工指令前不编写代码。

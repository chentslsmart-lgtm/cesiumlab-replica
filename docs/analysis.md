# CesiumLab 4.0.17 逆向分析索引

> **用途与边界**：本文档只索引分析结论的位置与状态，**不包含任何原始二进制/反编译产物**（净室合规：反编译输出与工具全部留在仓库外 `/Users/a1-6/.cache/cesiumlab-re/`，永不入库；仓库内只有独立撰写的规格描述）。2026-12-28 用户确认策略：**先复刻全部能力，再做产品升级**。

## 分析对象

Windows 运行时 bundle：`cesiumlab4_4.0.17/EarthVisLabApps/cesiumlab/4.0.17/`（native 工具 `bin/*.exe` + `bin/*.dll`，GraalVM 后端 `server.exe`，Electron 三维预览 `cesiumlab4.exe`，UI 资源 `static/`）。

## 规格索引（仓库外 `/Users/a1-6/.cache/cesiumlab-re/specs/`）

| # | 规格 | 覆盖对象 | 状态 |
|---|---|---|---|
| 00 | 通用存储与压缩 | `.clt`（TilesStorageSqlite DDL/DML/infos）、gzip（windowBits 31）、TilesStorage file/sqlite/minio/mongodb/postgres 分派 | ✅ 完成 |
| 01 | terrain 地形切片 | `XbsjTerrainBuilder.exe` 全流程、quantized-mesh 88 字节头 | ✅ 完成 |
| 02 | image 影像切片 | `XbsjImageTiler.exe` 全流程 | ✅ 完成 |
| 03 | heightmap 高程图导出 | `XbsjHeightmap.exe`、16 位灰度 PNG、`.uesetting` | ✅ 完成 |
| 04 | imageandterrain 地形影像合并 | `XbsjDemToTiles.exe`、3D Tiles 1.1 隐式瓦片（subtree） | ✅ 完成 |
| 05 | tile2tile 格式转换 | `XbsjTile2Tile.exe`、InputStorageFile/Sqlite、双向转换 | ✅ 完成 |
| 06 | osgb 倾斜模型切片 | `XbsjOsgb2Tiles.exe` + `XbsjOsgb.dll`、mergeTop、cache.db、recover | ✅ 架构级（几何级细节列为开放项） |
| 07 | model 通用模型切片 | `XbsjModel2Tiles.exe` + `XbsjModel.dll`、7 个导入插件、Octree/NoLod/Gltf 三路径 | ✅ 架构级 |
| 08 | pdtile_v4 点云切片 | `XbsjPointcloudTiler.exe`、TileMethodSimple/S2、CacheSqlite | ✅ 架构级 |
| 09 | i3dm 实例模型切片 | `XbsjInstanceTiles.exe`、点驱动实例、GdalPointsInput | ✅ 架构级 |
| 10 | 3dgs 切片 | `Xbsj3DGSTiler.exe`、SPZ、KHR_gaussian_splatting、COLMAP 输入 | ✅ 架构级 |

## 一致性验证

`/Users/a1-6/.cache/cesiumlab-re/verify/run_verify.py`：**38/38 通过**（2026-12-28，报告 `verify/REPORT.md`）。覆盖：

- 存储与容器格式：`.clt` 打包→解包字节级往返（DDL、md5=路径 md5、blob 无条件 gzip、`infos={"zip":true}`）、gzip windowBits=31、b3dm 28 字节头、subtree 24 字节头、quantized-mesh 88 字节头。
- 协议层：6 个任务类型的 task JSON 键与提交信封对照 UI 资源；exe/DLL 流程字符串与扩展串对照二进制。
- 边界：几何/采样算法（裙边、简化、抽稀、LOD）留待实现阶段做数值回归验证。

## 实现与回归验证（M1 首期）

2026-12-28 首期五类任务实现完成（`cesiumlab/src/cesiumlab/`），**pytest 31/31 通过**，规格结论在实现期得到数值回归验证：

- specs/00、05：`.clt` 打包→解包**字节级一致**（DDL/md5/gzip/infos/commitCount）。
- specs/01：terrain 顶点反算高程 vs 解析坡面 ≤ 1m；相邻瓦片公共边高程一致（顶点在精确边界坐标采样）；高水位编码按首次出现重编号（官方工具同法）。
- specs/02：4326/3857 方案数学、google/tms 翻转、范围外透明。
- specs/03：heightmap 像素反算高程 vs 源 DEM ≤ 2DN；`.uesetting` 公式含 float32 中间精度复刻；FLT_MAX 哨兵→像素 0、min/max 只统计成功采样。
- specs/04：imageandterrain 隐式瓦片 subtree 24 字节容器 + 可用性位流、glb/b3dm 头、裙边（bboxX/32）、白模回退、google 影像翻转查找、非 4326 拒绝——均被独立解析器断言验证。
- specs/05 §2 加密 taskjson 分支：如实报"首期不支持"。

## 实现与回归验证（M1 二期）

2026-12-29 二期五类任务实现完成（`cesiumlab/src/cesiumlab/tasks/{osgb,model,pdtile,i3dm,gs3d}.py` + `gltf.py` + `readers.py`），**pytest 62/62 通过**（首期 32 + 二期 24 + 浏览器走查回归 6）：

- specs/06：osgb → 每 folder glb/b3dm、`generatetool=osgb2tiles5@www.cesiumlab.com`、根 transform/box、`reverseTriangle` 绕序翻转、`outPutb3dm` 28 字节头、`mergeTop` 顶层顶点数=子瓦片之和、`cache.db` `[tiles](id,json,bin BLOB)` + `recover` 重建、`enuPerTile` 逐瓦片 transform。
- specs/07：model → `lod` 八叉树叶子三角形总数=源（无丢失）、geometricError 逐层递减；`nolod` 单层合批；`gltf` 单 `model.glb`；b3dm 头合法；`origin` 根 transform。
- specs/08：pdtile_v4 → LAS 1.2/1.4、CSV、SHP/DBF 读取；pnts 28 字节头；各瓦片 POINTS_LENGTH 总和=输入点数；位置解码（RTC_CENTER+POSITION→根 ENU）误差 ≤ 1e-2m；BatchTable 含 Classification/Intensity/GpsTime；RGB；`maxZoom`/`maxPointCount`；cache+skipImport 续跑；`method=s2` 告警回退。
- specs/09：i3dm → 32 字节头、gltfFormat=1、INSTANCES_LENGTH=点数、EAST_NORTH_UP、位置（根 ENU + xOffset）误差 ≤ 1e-2m、heading→NORMAL_RIGHT、scale/height/字段驱动、BatchTable 属性列、tileset transform/box。
- specs/10：3dgs → PLY binary/ascii 读取；tileset 1.1 + 4 扩展串；glb `KHR_gaussian_splatting`（POSITION/_ROTATION/_SCALE/_OPACITY/COLOR_0，POINTS）；splat 总数守恒、叶子 ≤ maxPointCount；opacity/scale/color/quaternion 数值往返。

## 尚未覆盖（后续按需）

- 任务服务器协议（`server.exe` 与 exe 间 ZeroMQ/gRPC 细节）、Electron 三维预览功能清单
- `XbsjTiles.dll` 的 CesiumGltf/B3DM/PNTS/I3DM 写出器逐字段规格、SPZ 编码参数
- osgb/model 的几何级算法细节（各规格「开放项」小节列了函数锚点地址，可随时深挖）
- 其他产品线（TerrainRTS…EarthSDK）的对应分析

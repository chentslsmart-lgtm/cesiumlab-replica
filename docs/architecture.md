# 架构说明

## 1. 仓库结构

```
.
├── docs/                     # 产品调研、里程碑、架构
├── scripts/check-scaffold.mjs
├── .github/workflows/ci.yml
├── cesiumlab/                # 产品 1：已实现（M1）
│   ├── src/core/             # 与 UI 无关的数据内核（可被后续 RTS 产品复用）
│   ├── src/viewer/           # CesiumJS 预览页（静态资源）
│   ├── src/cli.ts            # 命令行入口
│   └── test/                 # node:test 测试 + 合成样例生成器
├── terrainrts/ …             # 其余 9 个产品：README + 规划
```

每个产品目录自包含：`README.md`（定位、能力对照、里程碑、验收命令）+ 后续的 `package.json` / `src` / `test`。产品之间通过复制或共享内核复用，不产生跨目录隐式依赖。

## 2. CesiumLab v0.1 模块划分

| 模块 | 职责 |
|------|------|
| `core/geo.ts` | 角度/墨卡托/ECEF/ENU 换算，XYZ 与地理瓦片编号 ↔ 经纬度包围盒 |
| `core/geotiff.ts` | 极简 GeoTIFF 写入器（测试样例）+ `geotiff` 读取封装（栅格、包围盒、EPSG） |
| `core/raster.ts` | 栅格双线性采样（支持 EPSG:4326 / EPSG:3857） |
| `core/terrain.ts` | DEM → quantized-mesh 1.0 切片 + `layer.json`；`decodeQuantizedMesh` 回读校验 |
| `core/imagery.ts` | GeoTIFF → Web Mercator XYZ 瓦片（PNG/JPEG/WebP）+ metadata + tilemapresource |
| `core/las.ts` | LAS 1.2/1.4 解析（点格式 0–3、6–8，RGB） |
| `core/pnts.ts` | 八叉树划分 + `pnts` 编码 + `tileset.json` |
| `core/obj.ts` / `core/gltf.ts` | OBJ(+MTL) 解析、glTF 2.0 / GLB 构建 |
| `core/b3dm.ts` | b3dm 封装（RTC_CENTER + GLB） |
| `core/shp.ts` / `core/i3dm.ts` | SHP 点/面 + DBF 解析、i3dm 封装 |
| `core/tileset.ts` | 3D Tiles `tileset.json` 构造工具 |
| `core/server.ts` | 分发服务：静态文件、`/api/layers`、CORS、gzip、路径安全 |
| `core/inspect.ts` | 回读 `.terrain` / `pnts` / `b3dm` / `i3dm` 并输出结构摘要 |
| `viewer/` | 静态预览页：加载本地 CesiumJS，按 `/api/layers` 自动加载地形/影像/3D Tiles |

## 3. 关键格式实现要点

### 3.1 quantized-mesh 1.0（地形）

- 瓦片方案：EPSG:4326 地理切片，第 `z` 级 `2^(z+1) × 2^z` 个瓦片，`y` 自南向北（TMS）；路径 `{z}/{x}/{y}.terrain`，整体 gzip。
- 头 88 字节：`center`(3×f64) + `min/maxHeight`(2×f32) + `boundingSphereCenter`(3×f64) + `radius`(f64) + `horizonOcclusionPoint`(3×f64)，坐标均为 ECEF。
- 顶点：`u,v,height` 各为 `uint16`，按"与前一点的差值做 zigzag 编码"存储；高度按 `(h-min)/(max-min)*32767` 量化。
- 索引：`vertexCount ≤ 65536` 用 16 位 high-water-mark 编码（下一个最大索引+1 记为 0，其余记 `highest - i + 1`），因此顶点先按"首次被索引引用"的顺序重排后再编码；否则 32 位原始索引。三角形逆时针（自上方俯视）。
- 边索引顺序：west（南→北）、south（西→东）、east（南→北）、north（西→东）。
- 网格：每瓦片 `(gridSize-1)` 等分，默认 33×33 顶点；跨瓦片共享边采样同一 DEM 同一经纬度，保证无裂缝。
- `layer.json`：`format=quantized-mesh-1.0`、`scheme=tms`、`projection=EPSG:4326`、`tiles=["{z}/{x}/{y}.terrain?v={version}"]`、`bounds`、`available`（按行合并的 `startX/startY/endX/endY`）、`minzoom/maxzoom`。

### 3.2 影像 XYZ 瓦片

- 输出 Web Mercator（EPSG:3857）XYZ，`y` 自北向南，路径 `{z}/{x}/{y}.{png|jpg|webp}`。
- 逐像素：墨卡托归一化坐标 → 经纬度 → 栅格双线性采样；源范围外 alpha=0（PNG/WebP 透明；JPEG 使用背景色）。
- `metadata.json` 记录 `scheme/projection/tileSize/format/minzoom/maxzoom/bounds`；`tilemapresource.xml` 兼容 TMS 客户端。

### 3.3 点云 3D Tiles（pnts）

- LAS 坐标按 `--srs` 转 ECEF（支持 `epsg:4326`、`epsg:3857`），根节点 `RTC_CENTER` 为全局包围盒中心 ECEF；所有瓦片共用该 RTC 中心。
- 八叉树：按包围盒中心八分，节点点数 ≤ `--max-points`（默认 5000）成为叶节点写 `pnts`；`tileset.json` 用 `refine: ADD`、`boundingVolume.box`、`geometricError`。
- `pnts`：28 字节头 + Feature Table JSON（`POINTS_LENGTH/POSITION/RGB/RTC_CENTER`）+ 二进制（float32 相对位置 + uint8 RGB），JSON 与二进制均按 8 字节对齐。

### 3.4 通用模型（b3dm）

- OBJ 解析 `v/vt/vn/f`（支持负索引、多边形扇形三角化、`usemtl` + MTL `Kd`）。
- 顶点从 OBJ 局部系（Y 向上）变换到站心 ENU：`X→东, Y→上, Z→南`，再叠加测站 ECEF 得相对坐标；`RTC_CENTER` = 测站 ECEF。
- 生成 glTF 2.0（POSITION/NORMAL/TEXCOORD_0 + indices + pbrMetallicRoughness）→ GLB；b3dm 头 28 字节 + Feature Table（`BATCH_LENGTH=0`、`RTC_CENTER`）+ GLB，8 字节对齐。

### 3.5 实例化模型（i3dm）

- SHP 点（Point/PointZ，或 Polygon 取环质心）+ 可选 DBF 字段映射高度。
- 实例位置转 ECEF 后减去 `RTC_CENTER` 写 float32 `POSITION`；`INSTANCES_LENGTH` = 要素数；`gltfFormat=1` 内嵌 GLB。

### 3.6 分发服务

- 路由：`/` → 预览页；`/terrain/*`、`/imagery/*`、`/tiles/*`、`/viewer/*` 静态；`/api/layers` 自动发现数据集；`/api/health`。
- `.terrain` 以 `Content-Encoding: gzip` + `application/vnd.quantized-mesh` 返回；`.pnts` 为 `application/octet-stream`；`.json` 为 `application/json`；`Access-Control-Allow-Origin: *`。
- 路径安全：URL 解码后拒绝 `..`、空字节、越界绝对路径，仅允许根目录内文件。

## 4. 后续复用关系

- TerrainRTS（M3）复用 `core/terrain.ts` + `core/raster.ts`，增加按需生成、缓存与编辑算子。
- PointRTS（M4）复用 `core/las.ts` + `core/pnts.ts`，增加 out-of-core TileBlock 与 3D Tiles 1.1 装配。
- CIMRTS / ModelSer（M7）复用 `core/gltf.ts` + `core/b3dm.ts` + `core/tileset.ts`。
- VectorRTS / DWGRTS / PipeSer（M5/M6）复用 `core/server.ts` 的服务框架与瓦片编码。

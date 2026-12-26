# PointRTS 点云数据实时切片与服务平台

> 官网：http://www.cesiumlab.com/pointrts.html　｜　关键词：点云切片 / 3D Tiles 1.1 / Cesium 集成　｜　里程碑：**M4**　｜　状态：📋 规划中（尚未开始实现）

## 定位

面向海量点云的实时切片与流式发布平台：LAS/LAZ/SHP 一键入库，out-of-core 处理百 GB 级点云，多精度 TileBlock 按需装配 OGC 3D Tiles 1.1（tileset.json + glb），内置 Cesium 三维编辑与属性拾取。

## 官网能力清单（调研结论）

- 一键发布：LAS/LAZ/SHP 探测、精度评估、数据集创建、实时服务、导入任务
- out-of-core 存储、多精度 TileBlock（细→粗格抽稀）、按需装配 3D Tiles 1.1
- 标准输出 tileset.json + glb，Meshopt 顶点压缩
- Cesium 三维编辑：RGB、标量渐变色、属性拾取、性能分析
- 数据集目录树、字段 schema、多数据集融合、任务队列
- 静态 3D Tiles 导出、Access Token 鉴权、Swagger API

## 复刻范围

1. 流式 LAS/LAZ 读取（LAZ 使用 wasm 解码），out-of-core 分块入库
2. 多精度 TileBlock 存储与空间索引
3. 按需 glTF 点云瓦片装配（3D Tiles 1.1）+ 静态导出
4. 标量着色、RGB、属性拾取、Meshopt 压缩
5. 任务队列、数据集/字段 schema、多数据集融合、Token 鉴权、Swagger、编辑器前端

## 验收标准（M4，均可机器检验）

1. 1 亿点或 ≥ 5GB LAS 入库内存 ≤ 1GB，任务可断点续跑
2. 实时服务输出 3D Tiles 1.1（glb + tileset.json），CesiumJS 加载正常，缓存命中 P95 ≤ 500ms
3. LAZ 与同内容 LAS 入库点数、包围盒一致
4. 多数据集融合、按字段标量着色、属性拾取 API 测试通过
5. 无 token 401、错误 token 403，Swagger 文档可访问

## 目录规划

`src/io/`（LAS/LAZ 流式读取）、`src/store/`（TileBlock 与 out-of-core）、`src/tiles/`（glb 装配与 3D Tiles 1.1）、`src/query/`（拾取/标量）、`src/api/`、`src/editor/`、`test/`、`demo/`

## 当前状态

本目录为**规划占位**：仅包含本 README，尚无实现代码。实现启动时将在本目录内新增 `package.json`、`src/`、`test/`，并在 `.github/workflows/ci.yml` 中启用对应构建任务；整体排期见 [`../docs/roadmap.md`](../docs/roadmap.md)。

# TerrainRTS 地形高程数据实时切片服务平台

> 官网：http://www.cesiumlab.com/terrainrts.html　｜　关键词：实时切片 / 实时编辑 / 效果美化　｜　里程碑：**M3**　｜　状态：📋 规划中（尚未开始实现）

## 定位

地形高程数据实时切片与动态编辑平台：客户端请求时动态生成 quantized-mesh 瓦片，支持多数据集融合、法线生成、自动补洞、压平/挖洞等编辑与服务发布。

## 官网能力清单（调研结论）

- 实时动态瓦片：请求时生成，跳过预切片
- 多数据集融合：不同精度/范围 DEM 自动融合
- 地形动态编辑、法线生成、自动补洞
- 地形服务发布（quantized-mesh / layer.json）
- 效果优化与多场景应用（数字孪生、智慧城市、GIS 平台）
- HTTP API、编辑器开源

## 复刻范围

1. 复用 `../cesiumlab/src/core/terrain.ts` 与 `raster.ts` 的实时化封装
2. 请求时生成 + LRU 缓存 + 缓存清理
3. 多 DEM 数据集融合（精度优先）与接缝连续性处理
4. 编辑算子：法线、补洞、压平、挖洞
5. 数据集 CRUD / 瓦片 / 编辑任务 HTTP API 与编辑前端

## 验收标准（M3，均可机器检验）

1. 不预切片，`GET /terrain/{z}/{x}/{y}.terrain` 2s 内返回合法 quantized-mesh（gzip），解码后与离线切片结果完全相等
2. 缓存命中 P95 延迟 ≤ 200ms，可清理
3. 多数据集融合接缝高度连续（相邻顶点差 ≤ 1 个量化步长）
4. 补洞后无 NaN、无空洞，inspect 校验通过
5. 编辑后瓦片即时反映，API 级自动化测试覆盖

## 目录规划

`src/service/`（实时生成与缓存）、`src/fusion/`（多数据集融合）、`src/edit/`（法线/补洞/压平/挖洞）、`src/api/`、`test/`、`demo/`

## 当前状态

本目录为**规划占位**：仅包含本 README，尚无实现代码。实现启动时将在本目录内新增 `package.json`、`src/`、`test/`，并在 `.github/workflows/ci.yml` 中启用对应构建任务；整体排期见 [`../docs/roadmap.md`](../docs/roadmap.md)。

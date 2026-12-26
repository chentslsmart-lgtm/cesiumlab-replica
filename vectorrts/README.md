# VectorRTS 矢量数据实时切片服务平台

> 官网：http://www.cesiumlab.com/vectorrts.html　｜　关键词：矢量切片 / AI 样式 / 模板复用　｜　里程碑：**M5**　｜　状态：📋 规划中（尚未开始实现）

## 定位

上传 Shapefile、GeoJSON、KML/KMZ 即可自动完成导入、样式配置与地图服务发布；支持 AI 自然语言生成样式、40+ 行业模板、所见即所得样式编辑、属性/几何编辑与 MBTiles 导出。

## 官网能力清单（调研结论）

- 一键发布：SHP/GeoJSON/KML/KMZ → 在线地图服务
- AI 样式生成、数据洞察分析、自然语言查询
- 40+ 行业样式模板（道路分级、建筑分类、水域、POI、土地利用、交通设施等）
- 可视化样式编辑器，实时预览
- 属性数据管理、字段结构管理、几何编辑、质量管理
- 实时矢量瓦片服务、切片缓存、MBTiles 导出、EarthSDK 接入

## 复刻范围

1. 矢量解析（SHP/GeoJSON/KML/KMZ）与几何/属性模型
2. MVT 矢量瓦片编码 + 实时服务 + 缓存
3. 样式 DSL、模板库（40+）、可视化编辑 API
4. AI 样式（可插拔 LLM，无 key 时规则回退）
5. 属性/几何编辑、MBTiles 导出

## 验收标准（M5，均可机器检验）

1. 上传 GeoJSON/SHP/KML 自动生成 MVT 瓦片，`/api/tiles/{z}/{x}/{y}.mvt` 可被解码，要素数与源数据一致
2. 样式模板 ≥ 40 个且可复用，改样式后 1 个请求周期内生效
3. MBTiles 导出通过 sqlite 校验（metadata + tiles 表）
4. AI 样式在无 LLM key 时走规则回退且测试通过
5. 自动化测试与 demo 数据齐全

## 目录规划

`src/ingest/`（矢量解析）、`src/mvt/`（瓦片编码）、`src/style/`（样式与模板）、`src/ai/`、`src/edit/`、`src/export/`、`src/api/`、`test/`、`demo/`

## 当前状态

本目录为**规划占位**：仅包含本 README，尚无实现代码。实现启动时将在本目录内新增 `package.json`、`src/`、`test/`，并在 `.github/workflows/ci.yml` 中启用对应构建任务；整体排期见 [`../docs/roadmap.md`](../docs/roadmap.md)。

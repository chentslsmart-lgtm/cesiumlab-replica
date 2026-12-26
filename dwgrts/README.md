# DWGRTS CAD 图纸实时切片服务平台

> 官网：http://www.cesiumlab.com/dwgrts.html　｜　关键词：CAD 图纸 / 实时切片 / WebGIS 接入　｜　里程碑：**M5**　｜　状态：📋 规划中（尚未开始实现）

## 定位

上传 AutoCAD DWG 图纸，自动发布为浏览器可流畅浏览的地图图层（WMTS/TMS），支持多级缩放，可嵌入 WebGIS 平台与三维地球场景。

## 官网能力清单（调研结论）

- DWG 上传 → 自动切片 → 地图服务
- WMTS / TMS 服务，多级缩放清晰度在线
- 浏览器即开即用，无需安装 CAD
- 可嵌入 WebGIS 与三维地球，无需额外适配
- 适用于建筑、市政、规划等工程图纸共享与协同评审

## 复刻范围

1. DWG/DXF 解析（DXF 必做；DWG 原生解析作为可选依赖，缺失时给出明确降级提示）
2. 图层/颜色/线型渲染到瓦片（Canvas/Skia 栅格化）
3. 多级瓦片金字塔与缓存
4. WMTS/TMS 服务与 tilemapresource.xml
5. HTTP API 与嵌入示例

## 验收标准（M5，均可机器检验）

1. DXF/DWG 样例发布为 WMTS/TMS 服务，多级缩放无空白
2. `tilemapresource.xml` 合法，瓦片路径与元数据一致
3. 瓦片缓存命中 P95 ≤ 200ms
4. 嵌入示例页可在浏览器中浏览
5. 自动化测试与 demo 数据齐全

## 目录规划

`src/cad/`（DXF/DWG 解析）、`src/render/`（栅格化）、`src/tiles/`（金字塔与缓存）、`src/api/`、`test/`、`demo/`

## 当前状态

本目录为**规划占位**：仅包含本 README，尚无实现代码。实现启动时将在本目录内新增 `package.json`、`src/`、`test/`，并在 `.github/workflows/ci.yml` 中启用对应构建任务；整体排期见 [`../docs/roadmap.md`](../docs/roadmap.md)。

# cesiumlab-replica

对 [cesiumlab.com](http://www.cesiumlab.com/)（地球可视化实验室）全部产品的**净室复刻**：按公开格式规范重新实现，每个产品独立目录、独立里程碑、独立验收，统一由 GitHub Actions 构建验证。

> 合规说明：本项目不包含、不反编译、不分发原站任何二进制、源码、贴图或文档；仅依据官网公开的功能描述与公开标准（OGC 3D Tiles、quantized-mesh、glTF 2.0、WMTS/TMS 等）实现。

## 产品目录

| 目录 | 产品 | 官网定位 | 状态 |
|------|------|----------|------|
| [`cesiumlab/`](cesiumlab/README.md) | CesiumLab 地理信息基础数据处理平台 | 地形/影像/点云/模型切片 + 建筑体块/IFC + 地形编辑 + 分发服务 + 三维可视 | ✅ v1.0 可用（M1+M2 核心） |
| [`cimrts/`](cimrts/README.md) | CIMRTS 城市信息模型数据服务平台 | 多源异构入库 + 实时切片 + 构件级编辑 | 📋 规划中（M7） |
| [`pipeser/`](pipeser/README.md) | PipeSer 管线管网云服务平台 | 管网批量建模 + 千万管点承载 | 📋 规划中（M6） |
| [`modelser/`](modelser/README.md) | ModelSer 实景三维数据分布式管理平台 | 倾斜模型分布式处理与集群服务 | 📋 规划中（M7） |
| [`terrainrts/`](terrainrts/README.md) | TerrainRTS 地形高程数据实时切片服务平台 | 地形实时切片 + 融合 + 动态编辑 | ✅ v0.1 可用（M3） |
| [`vectorrts/`](vectorrts/README.md) | VectorRTS 矢量数据实时切片服务平台 | 矢量切片 + AI 样式 + 模板复用 | 📋 规划中（M5） |
| [`dwgrts/`](dwgrts/README.md) | DWGRTS CAD 图纸实时切片服务平台 | DWG 在线地图服务 | 📋 规划中（M5） |
| [`pointrts/`](pointrts/README.md) | PointRTS 点云数据实时切片与服务平台 | out-of-core 点云 + 3D Tiles 1.1 实时装配 | ✅ v0.1 可用（M4） |
| [`earthsdk/`](earthsdk/README.md) | EarthSDK 三维地球开发包 | Cesium 之上的三维地球 API + UE/WebView 桥接 | 📋 规划中（M8） |
| [`esss/`](esss/README.md) | ESSS 信令服务器 | UE 像素流实例管理与信令 | 📋 规划中（M8） |

## 文档

- [`docs/products.md`](docs/products.md)：官网 10 款产品调研、功能拆解、版本/报价、复刻映射。
- [`docs/roadmap.md`](docs/roadmap.md)：M0–M9 里程碑，每个里程碑的目标与可机器检验的验收标准。
- [`docs/architecture.md`](docs/architecture.md)：仓库结构、CesiumLab 内核数据流与格式实现要点。

## 快速开始（CesiumLab）

```bash
cd cesiumlab
npm ci
npm run build        # TypeScript 编译 + 拷贝 CesiumJS 到 viewer
npm test             # node:test 自动化测试
npm run demo         # 生成 dist/demo（地形/影像/点云/模型/实例 + 预览页）
node dist/src/cli.js serve --root dist/demo --port 8080
# 打开 http://localhost:8080/
```

## CI

`.github/workflows/ci.yml`：

- `scaffold`：校验 10 个产品目录与文档齐全。
- `cesiumlab`：`npm ci → build → test → demo → smoke`，并上传 `dist` 构建产物。
- `terrainrts`：`npm ci → build → test → demo → smoke`。
- `pointrts`：`npm ci → build → test → demo → smoke`。

## 里程碑

见 [`docs/roadmap.md`](docs/roadmap.md)。当前完成：**M0（基线）**、**M1（CesiumLab v0.1 数据内核）**、**M2 核心（建筑体块/IFC/GLB/地形编辑/整编/3D Tiles 1.1/桌面壳降级）**、**M3 TerrainRTS**、**M4 PointRTS 核心**；OSGB/KTX2/Draco/安装包（M2）与 LAZ/Meshopt/编辑器（M4）记入待补。

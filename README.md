# cesiumlab-replica（产品复刻规划与净室实现仓库）

本项目目标是对 [cesiumlab.com](http://www.cesiumlab.com/)（地球可视化实验室）公开的 10 款产品进行**净室（clean-room）复刻**并在本地验证。

> **当前仓库状态：📋 规划态。** 仓库内只保留里程碑规划、各产品功能定义与验收标准，**不包含任何产品的实现代码**。后续由用户逐个产品确认开工、逐个落实。
>
> **合规声明**：只依据官网公开的功能描述和公开格式规范（OGC 3D Tiles、quantized-mesh、glTF 2.0、WMTS/TMS、MVT 等）进行独立实现；不包含、不反编译、不分发原站的二进制、安装包、源码、贴图或文档资源；不复刻商业授权/加密狗机制。

## 协作约定（重要）

1. **按里程碑顺序推进，一次一个产品**：默认顺序为 **CesiumLab → TerrainRTS → PointRTS → VectorRTS / DWGRTS → PipeSer → CIMRTS / ModelSer → ESSS / EarthSDK**（对应 M1–M10）。用户可随时指定优先做哪一个。
2. **先确认边界与验收标准，再写代码**：每开始一个产品前，先与你确认该产品的功能边界（核心必做项、可选项、降级方案）和验收标准，并据此更新产品目录的 `README.md` 与 `docs/roadmap.md`。
3. **用户明确说「开工/开始」后才实现**：未收到明确开工指令的产品，一律保持规划态（产品目录下只有 `README.md`）。
4. **开工后的标准交付闭环**：代码实现 → 本地自动化测试与演示验证 → 在该产品目录补充构建/测试脚本 → 在 `.github/workflows/ci.yml` 增加对应 CI 构建任务并上传产物 → 将 README 和路线图状态更新为已完成。
5. **诚实标注**：未完成或未验证的能力明确写「未实现/未实测」，不把规划或占位当作已完成。

## 里程碑与产品目录总览

| 里程碑 | 目录 | 产品 | 功能定位摘要 | 当前状态 |
|--------|------|------|--------------|----------|
| M0 | 仓库根目录 | 工程基线与规划 | 产品调研、里程碑、功能定义与验收标准、脚手架 CI | ✅ 已完成（规划基线） |
| M1 | [`cesiumlab/`](cesiumlab/README.md) | CesiumLab 地理信息基础数据处理平台 | 地形/影像/点云/模型/实例化切片 + 分发服务 + 三维预览 | 📋 规划态 |
| M2 | [`terrainrts/`](terrainrts/README.md) | TerrainRTS 地形高程数据实时切片服务平台 | 地形按需实时切片、多源融合、动态编辑 | 📋 规划态 |
| M3 | [`pointrts/`](pointrts/README.md) | PointRTS 点云数据实时切片与服务平台 | 海量点云流式入库、3D Tiles 1.1 实时装配与发布 | 📋 规划态 |
| M4 | [`vectorrts/`](vectorrts/README.md) | VectorRTS 矢量数据实时切片服务平台 | 矢量数据发布 MVT 瓦片、样式模板与 AI 样式、MBTiles 导出 | 📋 规划态 |
| M5 | [`dwgrts/`](dwgrts/README.md) | DWGRTS CAD 图纸实时切片服务平台 | CAD 图纸在线发布为 XYZ/TMS/WMTS 栅格瓦片地图 | 📋 规划态 |
| M6 | [`pipeser/`](pipeser/README.md) | PipeSer 管线管网云服务平台 | 管网建模、千万级管点承载、材质/设施库与图层树 | 📋 规划态 |
| M7 | [`cimrts/`](cimrts/README.md) | CIMRTS 城市信息模型数据服务平台 | 多源异构模型/BIM 入库、属性自定义、构件级编辑 | 📋 规划态 |
| M8 | [`modelser/`](modelser/README.md) | ModelSer 实景三维数据分布式管理平台 | 倾斜模型分布式处理、集群服务与边界权限 | 📋 规划态 |
| M9 | [`esss/`](esss/README.md) | ESSS 信令服务器 | UE 像素流实例编排、GPU 调度、WebSocket 信令 | 📋 规划态 |
| M10 | [`earthsdk/`](earthsdk/README.md) | EarthSDK 三维地球开发包 | 基于 CesiumJS 的三维开发 API、低代码场景与通信桥接 | 📋 规划态 |

## 文档索引

- [`docs/products.md`](docs/products.md)：官网 10 款产品的功能定义、输入输出、核心能力与复刻边界（含官网报价背景，仅参考不复刻）。
- [`docs/roadmap.md`](docs/roadmap.md)：M0–M10 里程碑计划，每个里程碑的目标、前置依赖、核心/可选范围、交付物与可机器检验的验收标准。
- [`docs/architecture.md`](docs/architecture.md)：规划态仓库结构、跨产品复用原则、开放标准与 CI 演进原则（具体技术方案在各产品开工时确认）。

## 脚手架校验与 CI

当前 CI（`.github/workflows/ci.yml`）**只有 `scaffold` 任务**：校验 10 个产品目录与必备规划文档齐全、每个产品 README 包含规定章节。各产品的构建/测试/演示 CI 任务将在对应产品实际开工并落实时逐个添加。

本地运行脚手架校验（无需安装依赖，Node ≥ 20）：

```bash
node scripts/check-scaffold.mjs
```

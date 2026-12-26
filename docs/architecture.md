# 仓库与架构原则（规划态）

> 当前仓库处于**规划态**：只包含规划文档与 10 个产品目录（每个目录仅有 `README.md`），尚无产品实现代码。
> 本文只约定仓库组织、跨产品复用与 CI 演进的原则；具体技术栈、模块划分和接口路径在**每个产品开工前与用户确认**时确定。

## 1. 当前仓库结构

```
.
├── README.md                    # 项目目标、协作约定、里程碑与产品总览
├── docs/
│   ├── products.md              # 10 款产品调研、功能定义与复刻边界
│   ├── roadmap.md               # M0–M10 里程碑目标与功能级验收标准
│   └── architecture.md          # 本文件
├── scripts/
│   └── check-scaffold.mjs       # 脚手架/规划文档完整性校验
├── .github/
│   └── workflows/
│       └── ci.yml               # 当前仅含 scaffold 任务
├── cesiumlab/README.md          # M1
├── terrainrts/README.md         # M2
├── pointrts/README.md           # M3
├── vectorrts/README.md          # M4
├── dwgrts/README.md             # M5
├── pipeser/README.md            # M6
├── cimrts/README.md             # M7
├── modelser/README.md           # M8
├── esss/README.md               # M9
└── earthsdk/README.md           # M10
```

## 2. 产品开工后的目录演进约定（建议）

每个产品在其独立目录内自包含地演进，不与其他产品目录产生隐式的本地路径依赖：

- `README.md`：持续维护功能定义、范围、验收标准与当前状态（未实现项必须如实标注）。
- 构建与依赖清单（如 `package.json` 等）：提供明确的构建、测试、本地演示入口。
- 实现源码、自动化测试、演示数据生成脚本：具体目录布局在该产品开工时确定。
- 本地可验证性：不依赖原站服务器或私有闭源组件即可完成核心流程验证；外部商业依赖（如 LLM API、UE 引擎）必须有无凭证/无引擎时的降级或 mock 路径。

## 3. 跨产品复用思路（参考方向，开工时确认）

按 M1 → M10 的顺序，前序产品的成果可以在后续产品中复用，复用方式（代码抽取为共享包、目录内复制维护、或通过 HTTP 服务组合）在对应产品开工时确认：

- **CesiumLab（M1）**：其地形/影像/模型切片能力与本地分发、预览经验，可为 TerrainRTS 的地形编码、PointRTS 的 3D Tiles 输出、CIMRTS/ModelSer 的模型转换提供参考或复用基础。
- **TerrainRTS（M2）/ PointRTS（M3）**：分别聚焦「按需计算 + 编辑」和「海量数据流式分块 + 实时装配」的服务模式。
- **VectorRTS（M4）/ DWGRTS（M5）**：都属于「矢量/图纸 → 地图瓦片服务」，可共享瓦片金字塔计算、缓存与 HTTP 服务设计思路。
- **PipeSer（M6）/ CIMRTS（M7）/ ModelSer（M8）**：聚焦三维场景与模型的建模、属性/构件语义、分布式处理。
- **ESSS（M9）→ EarthSDK（M10）**：ESSS 先提供像素流信令与实例调度能力，EarthSDK 最后接入 ESSS 与 CesiumJS 场景 API，形成完整的开发与可视化收口。

## 4. 公开格式与互操作基线

复刻产物优先采用公开规范，确保能被第三方客户端直接消费：

- 三维瓦片与模型：OGC 3D Tiles 1.0 / 1.1、`tileset.json`、glTF 2.0 / GLB、`b3dm` / `i3dm` / `pnts`。
- 地形：quantized-mesh 1.0（含 `layer.json` 描述）。
- 影像与栅格地图：XYZ、TMS 1.0、WMTS 1.0.0（Capabilities / `tilemapresource.xml`）、GeoTIFF。
- 矢量与图纸：MVT 2.1、MapLibre Style Spec、MBTiles 1.3、Shapefile/DBF、GeoJSON（RFC 7946）、KML 2.2 / KMZ、DXF。
- 点云：LAS 1.2–1.4（LAZ 作为可选扩展）。
- 网络与通信：HTTP/JSON、CORS、WebSocket、WebRTC 信令（SDP/ICE）。

## 5. CI 演进原则

- **规划态（当前）**：GitHub Actions 只运行 `scaffold` 任务，执行 `node scripts/check-scaffold.mjs` 检查目录与规划文档。
- **单产品开工后**：经你确认后，为该产品新增独立 CI job（构建 → 测试 → 生成演示产物 → 必要的冒烟检查），并用 `actions/upload-artifact@v4` 上传构建产物。
- **不提前添加空任务**：未开工的产品不在 CI 中配置引用不存在代码的构建任务。

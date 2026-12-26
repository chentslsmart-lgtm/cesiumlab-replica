# CIMRTS 城市信息模型数据服务平台

> 官网：http://www.cesiumlab.com/cimrts.html　｜　关键词：实时切片 / 要素筛选 / 复杂模型 / CesiumJS+UE 双引擎　｜　里程碑：**M7**　｜　状态：📋 规划中（尚未开始实现）

## 定位

面向城市信息模型（CIM）的多源异构数据入库、实时切片与构件级编辑平台，适配几何造型复杂的大型工程 BIM（公路、铁路、大坝）与纹理量大的城市级单体化模型。

## 官网能力清单（调研结论）

- 实时切片：所见即所得产生切片，适配复杂 BIM 与城市级单体化模型
- 多源异构入库：fbx、obj、glb、gltf、ifc、shp、rvm、step、gim、citygml；rvt/dgn 直接或经 CLM；UE Datasmith、skp、3ds Max（Windows）
- 属性字段自定义：要素类/属性结构自定义、批量导入导出、3D Tiles 内置属性完全自定义
- 模型库与场景搭建：基于模型库放置，支持用户自建模型库
- 构件级平移旋转、批量放置
- CesiumJS + UE 双引擎预览
- 导出 3D Tiles / S3M / I3S / OSGB，HTTP API，OEM 后台配置

## 复刻范围

1. 多格式入库管线（M7 首批：obj/glb/gltf/ifc/shp，后续 rvm/step/citygml/dgn/clm）
2. 要素级属性表与自定义字段、批量导入导出
3. 实时切片服务（复用 CesiumLab 模型内核 + 实时瓦片装配）
4. 构件级变换 API（平移/旋转/批量放置）与模型库
5. 双引擎预览（CesiumJS 必需，UE 通过像素流/示例工程）
6. 导出 S3M/I3S/OSGB 的降级路径

## 验收标准（M7，均可机器检验）

1. obj/glb/gltf/ifc/shp 五类样例入库成功，属性表字段可自定义并批量导入导出
2. 实时切片输出的 3D Tiles 可被 CesiumJS 加载，构件数守恒
3. 构件级平移/旋转/批量放置 API 测试通过，变换后包围盒与预期误差 ≤ 1e-3
4. 导出产物经对应解析器回读校验
5. 越权/非法参数返回明确错误码

## 目录规划

`src/ingest/`（多格式解析）、`src/realtime/`（实时切片）、`src/attributes/`（要素/属性）、`src/api/`、`test/`、`demo/`

## 当前状态

本目录为**规划占位**：仅包含本 README，尚无实现代码。实现启动时将在本目录内新增 `package.json`、`src/`、`test/`，并在 `.github/workflows/ci.yml` 中启用对应构建任务；整体排期见 [`../docs/roadmap.md`](../docs/roadmap.md)。

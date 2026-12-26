# EarthSDK 三维地球开发包

> 官网：https://www.earthsdk.com/　｜　关键词：二次开发 / 双引擎 / 低代码　｜　里程碑：**M8**　｜　状态：📋 规划中（尚未开始实现）

## 定位

面向三维地球与可视化项目的开发包：在 CesiumJS 之上提供低代码与专业级两种开发模式，包含 EarthSDK JS、ESForUE、ESWebView 与 ESSS 信令服务器，用于快速搭建数字孪生场景。

## 官网能力清单（调研结论）

- EarthSDK JS：场景、图层、瓦片、地形、分析、效果、标绘等 API
- 低代码与专业级双重开发模式
- ESForUE：Unreal Engine 插件
- ESWebView：WebView 嵌入与通信
- 与 Cesium 生态兼容，商业授权去水印

## 复刻范围

1. 基于 CesiumJS 的封装 API（场景/图层/相机/分析/效果/标绘/事件）
2. 场景配置 DSL 与低代码加载器
3. ESWebView 双向通信协议与示例
4. ESForUE 通信协议与 UE 侧示例工程（无 UE 环境时用 mock 验证协议）
5. 示例页与 API 单测

## 验收标准（M8，均可机器检验）

1. 示例页在浏览器加载地形 + 影像 + 3D Tiles，无控制台错误
2. API 单测覆盖 ≥ 20 个核心方法
3. 场景配置 DSL 可序列化/反序列化并还原场景
4. WebView 双向通信协议有 mock 端到端测试
5. 与 ESSS 信令联调通过

## 目录规划

`src/api/`（场景/图层/分析/效果/标绘）、`src/dsl/`（场景配置）、`src/bridge/`（WebView/UE 通信）、`demo/`、`test/`

## 当前状态

本目录为**规划占位**：仅包含本 README，尚无实现代码。实现启动时将在本目录内新增 `package.json`、`src/`、`test/`，并在 `.github/workflows/ci.yml` 中启用对应构建任务；整体排期见 [`../docs/roadmap.md`](../docs/roadmap.md)。

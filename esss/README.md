# ESSS 信令服务器

> 官网：http://www.cesiumlab.com/esss.html　｜　关键词：实例管理 / 性能监控 / 安全稳定　｜　里程碑：**M8**　｜　状态：📋 规划中（尚未开始实现）

## 定位

UE 像素流管理平台：一键启动多并发实例，按服务器资源与 GPU 占用动态调度，内置 STUN 穿透，使用 WebSocket 信令替代传统 UDP，提供多终端交互、REST API 与前端 JS 通信示例。

## 官网能力清单（调研结论）

- 一键式部署：配置实例程序即可启动云渲染
- 多程序配置、多实例运行管理、服务器资源监控
- 按资源能力判定是否可启动实例，避免资源饱和崩溃
- 动态调度 GPU，多显卡支持
- 内置 STUN 服务器，外网穿透
- WebSocket 信令，操作事件不丢失；分辨率适配无黑边
- 解除 UE 单机 3 实例限制；REST API 与前端 JS 通信 SDK

## 复刻范围

1. WebSocket 信令服务（加入/离开/offer/answer/ICE 转发、房间与实例绑定）
2. 实例编排：启动/停止/健康检查/异常回收、资源门槛判断
3. 资源监控（CPU/内存/GPU，可插拔采集器）与调度器
4. STUN/TURN 配置与公网穿透参数生成
5. REST API、前端 JS SDK、mock 渲染进程用于无 UE 环境集成测试

## 验收标准（M8，均可机器检验）

1. mock UE 实例 10 并发：信令连接、SDP/ICE 交换、断线重连全部通过，实例数不受 3 个限制
2. 资源不足时拒绝启动新实例并返回明确错误码；实例异常退出后自动回收
3. REST API（实例列表/启动/停止/指标）测试通过，前端 SDK 完成一次完整会话
4. GPU 调度在双卡模拟环境下按占用选择显卡
5. 鉴权：未授权信令连接被拒绝

## 目录规划

`src/signaling/`（WebSocket 信令）、`src/orchestrator/`（实例编排与调度）、`src/metrics/`（资源监控）、`src/stun/`、`src/api/`、`sdk/`（前端 JS SDK）、`test/`、`demo/`

## 当前状态

本目录为**规划占位**：仅包含本 README，尚无实现代码。实现启动时将在本目录内新增 `package.json`、`src/`、`test/`，并在 `.github/workflows/ci.yml` 中启用对应构建任务；整体排期见 [`../docs/roadmap.md`](../docs/roadmap.md)。

# PointRTS 点云数据实时切片服务平台（净室复刻）

> 官网：http://www.cesiumlab.com/pointrts.html　｜　关键词：out-of-core 入库 · 多精度 TileBlock · 3D Tiles 1.1（glb）· 实时切片 · Token 鉴权　｜　里程碑：**M4**　｜　状态：✅ v0.1 可用

## 定位

PointRTS 面向海量点云的实时切片与流式发布：LAS 文件流式入库（out-of-core，两遍扫描 + 八叉树分块 + 断点续跑），多精度 TileBlock 落盘（fine 全量记录 + coarse 抽稀记录），按请求实时装配 OGC 3D Tiles 1.1（`tileset.json` + `glb` POINTS 图元），支持标量着色、属性拾取、多数据集融合、静态导出、任务队列、Access Token 与 OpenAPI 文档。本目录为净室复刻，仅依据公开规范（LAS 1.2–1.4、glTF 2.0/GLB、3D Tiles 1.1）实现。

## 官网能力清单

- 一键发布：LAS 探测、数据集创建、实时服务、导入任务
- out-of-core 存储、多精度 TileBlock（细 → 粗格抽稀）、按需装配 3D Tiles 1.1
- 标准输出 `tileset.json` + `glb`
- RGB / 标量渐变色、属性拾取
- 数据集管理、字段 schema、多数据集融合、任务队列
- 静态 3D Tiles 导出、Access Token 鉴权、Swagger API

## 复刻范围

| 能力 | 实现 |
|------|------|
| 流式 LAS 读取 | `src/io/las.ts`：仅读文件头，按 `chunkPoints` 分批读取点记录（格式 0–3、6–8，含 16-bit RGB / 强度 / 分类），支持 `skip` 续读与 `epsg:3857` 源坐标；LAZ 明确拒绝（见「当前状态」） |
| out-of-core 入库 | `src/store.ts` `ingestLas`：Pass 1 统计范围/点数，Pass 2 按八叉树叶子写临时文件，完成后组装 `blocks/{nodeId}.bin`（24 字节记录：相对块中心 f32×3 + 高度 + RGB + 分类 + 强度）；每批写盘后更新 `state.json`，中断后从 `lastIndex` 续跑，不丢点不重复 |
| 多精度 TileBlock | 每块含 fine（全量）与 coarse（每 `ceil(cnt/2000)` 抽 1 点）；内部节点内容 = 后代叶子 coarse 合并（上限 2 万点步进采样），叶子内容 = 完整点集 |
| 3D Tiles 1.1 | `GET /tiles/:id/tileset.json`：`asset.version 1.1`、`REPLACE`、OBB `boundingVolume.box`、八叉树 `children`，仅包含有数据的节点；内容 `uri: "<nodeId>.glb"`（相对 tileset.json 解析） |
| 点云 GLB | `src/glb.ts`：glTF 2.0 `POINTS`（mode 0）+ `POSITION` + `COLOR_0`（RGBA normalized）+ `KHR_materials_unlit`，节点 `translation` = 瓦片中心 ECEF，坐标相对中心存储保证精度 |
| 瓦片缓存 | LRU（默认 64，按 `id/nodeId/style` 键），响应头 `X-Tile-Cache: hit/miss`；样式变更自动换键重编码 |
| 标量着色 | `POST /api/datasets/:id/style`：`mode: rgb | scalar`，`field: height | intensity | classification`，`palette: terrain | viridis | gray` |
| 属性拾取 | `GET /api/datasets/:id/pick?lon&lat&radius&limit`：块包围盒粗筛 + 逐点 ECEF 距离过滤，返回最近 K 点（经纬度/高度/距离/强度/分类/RGB） |
| 多数据集融合 | `POST /api/fusion {id, name, members}`：融合 tileset 根节点 `ADD` 引用各成员 `/tiles/:m/tileset.json` |
| 任务队列 | `POST /api/datasets` 入队（串行执行）→ `202 {taskId, datasetId}`；`GET /api/tasks[/:id]` 查看进度（scan → ingest → done） |
| 静态导出 | `POST /api/datasets/:id/export {outDir}` 或 `pointrts export`：写 `tileset.json` + 全部 `glb` |
| Token 鉴权 | 数据集创建时可指定 `token`；`/tiles/:id/*` 支持 `?token=`、`Authorization: Bearer`、`X-Token`，缺失 401（带 `WWW-Authenticate`）、错误 403；列表接口脱敏为 `***` |
| 服务 API | `/api/health`、`/api/stats`、`/api/docs`（OpenAPI 3.0.3）、CORS、`/api/datasets` 增删查 |
| CLI / demo | `pointrts serve --store --port`、`ingest --las --id`、`demo`（两份样例 LAS + 融合 + 标量样式 + 静态导出）、`export`、`inspect` |

## 验收标准（M4，可机器检验）

1. **out-of-core 与断点续跑**：`streamLas` 分批产出、内存只保留一个 batch；`ingestLas` 第二遍在 `processed≥4000` 时抛错中断，`state.json` 保留 `lastIndex=4000`，重跑后总点数与原始一致（6000）且无重复（`test/store.test.ts`）。
2. **3D Tiles 1.1 实时输出**：`asset.version=1.1`、`refine=REPLACE`、OBB 合法；遍历全部瓦片：叶子点数之和 = 入库点数、内部节点为粗采样 LOD；二次请求 100% 命中缓存（`test/api.test.ts`、`scripts/smoke.mjs`）。
3. **LAZ 拒绝**：点格式字节置压缩位后 `parseLasHeader` 抛出明确错误；非法文件头与不支持的格式（4/5）同样报错。
4. **样式 / 拾取 / 融合**：标量着色后瓦片颜色与原真彩色不同且缓存换键；拾取结果按距离升序、半径过滤生效；融合 tileset 引用全部成员。
5. **鉴权与文档**：无 token 401、错 token 403、正确 token 200（三种传递方式均支持）；服务重启后从 `dataset.json` 恢复数据集并保持 token 校验；OpenAPI 文档包含全部路由。

> 说明：「1 亿点 / ≥5GB LAS 入库内存 ≤1GB」未在本机以该规模实测（本地以 6000–24000 点样例验证正确性）；实现上两遍扫描均按批流式读取，常驻内存为单批点数 + 八叉树粗采样，与总点数无关。LAZ 解码（wasm）、Meshopt 顶点压缩、Cesium 三维编辑前端未实现；导出的 3D Tiles 1.1 可由 CesiumJS ≥1.107 加载。

### 本地验证

```bash
cd pointrts
npm ci
npm run build && npm test        # 9 项测试（store 7 + api 2）
npm run demo                     # 生成两份样例 LAS → 入库 → 融合 → 标量样式 → 静态导出
npm run smoke                    # 66 项端到端检查（任务队列/瓦片/缓存/样式/拾取/融合/导出/鉴权）
node dist/src/cli.js serve --store dist/demo/store --port 8091
curl http://127.0.0.1:8091/api/datasets
curl http://127.0.0.1:8091/tiles/beijing-a/tileset.json
curl "http://127.0.0.1:8091/tiles/beijing-b/tileset.json?token=demo-token"
```

## 目录结构

```
pointrts/
├── src/core/geo.ts   # 经纬度 ↔ ECEF / WebMercator 换算
├── src/io/las.ts     # 流式 LAS 读取（out-of-core）
├── src/sample.ts     # 合成 LAS 1.2 样例（RGB/强度/分类）
├── src/store.ts      # 入库、八叉树 TileBlock、拾取查询
├── src/glb.ts        # 点云 GLB 装配与解析
├── src/service.ts    # 任务队列、tileset 装配、样式、缓存、融合、导出
├── src/api.ts        # HTTP API + OpenAPI
├── src/cli.ts        # serve / ingest / demo / export / inspect
├── scripts/smoke.mjs
└── test/             # store.test.ts / api.test.ts
```

## 当前状态

**M4 已完成并本地验证**：构建通过、9 项测试通过、66 项冒烟检查通过、`npm run demo` 正常产出样例数据与静态导出。未实现（记入后续迭代）：LAZ 解码、Meshopt 顶点压缩、Cesium 三维编辑前端、超大规模（≥5GB）性能基准测试脚本。

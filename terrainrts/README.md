# TerrainRTS 地形高程数据实时切片服务平台（净室复刻）

> 官网：http://www.cesiumlab.com/terrainrts.html　｜　关键词：实时切片 · 多数据集融合 · 动态编辑 · 缓存　｜　里程碑：**M3**　｜　状态：✅ v0.1 可用

## 定位

TerrainRTS 把 DEM 高程数据在**请求时**动态切片为 CesiumJS 可直接加载的 quantized-mesh 瓦片：无需预切片，支持多数据集按精度融合、地形动态编辑（压平/挖洞/补洞/法线）与 HTTP API 发布。本目录为净室复刻，复用 `../cesiumlab/src/core/` 的地形与栅格内核（拷贝至 `src/core/`，无跨目录隐式依赖）。

## 官网能力清单

- 实时动态瓦片：客户端请求时生成，跳过预切片流程
- 多数据集融合：不同精度 / 范围的 DEM 自动融合
- 地形动态编辑：法线生成、自动补洞、压平、挖洞
- 地形服务发布：quantized-mesh 1.0 + `layer.json`
- 效果优化与多场景应用（数字孪生、智慧城市、GIS 平台）
- HTTP API、编辑器开源

## 复刻范围

| 能力 | 实现 |
|------|------|
| 实时瓦片 | `GET /terrain/:id/:z/:x/:y.terrain` 按请求采样 + 编码 + gzip，结果与离线 `sliceTerrain` 解码后**逐字段相等** |
| LRU 缓存 | 默认 256 条，命中标记 `X-Terrain-Cache: hit/miss`，`GET /api/cache/stats`、`POST /api/cache/clear`；编辑自动失效 |
| 多数据集融合 | `POST /api/fusion {id, members:[高精度..., 低精度...]}`，逐顶点取首个覆盖该点的成员，范围外自动回落 |
| 动态编辑 | `POST /api/datasets/:id/edits`：`flatten`（压平）、`hole`（挖洞，跳过洞内三角形）、`fillHoles`（邻域扩散补洞，无 NaN）、`normals`（oct 法线扩展 id=1 + `layer.json` `extensions`） |
| 数据集管理 | `POST/GET/DELETE /api/datasets`（注册本地 EPSG:4326 GeoTIFF DEM）、`layer.json` 自动生成 `available` |
| 服务 API | `GET /api/health`、`GET /api/docs`、CORS、错误码（404 数据集/瓦片、400 非法参数） |
| CLI / demo | `terrainrts serve --data <dir>` 自动注册目录内 DEM；`demo` 生成低精度全域 + 高精度局部 DEM |

## 验收标准（M3，可机器检验）

1. 不预切片：首次 `GET /terrain/{id}/{z}/{x}/{y}.terrain` < 2s 返回 gzip quantized-mesh；解码后与离线 `sliceTerrain` 的 `u/v/height/indices/edges` 完全相等（`test/service.test.ts`）。
2. 缓存命中 P95 ≤ 200ms（实测 ~2ms），可清理；命中/未命中/淘汰统计正确。
3. 融合：高精度区域取高精度采样、范围外回落低精度；接缝相邻顶点高差连续（测试阈值 < 3m，实际由同一平滑高度函数生成）。
4. 压平误差 ≤ 1 个量化步长；挖洞后三角形数减少；挖洞+补洞后三角形数完整且无 NaN；法线扩展可被 `decodeQuantizedMesh` 读回。
5. 编辑后缓存自动失效、瓦片即时反映；API 级自动化测试覆盖（`test/api.test.ts`）。

### 本地验证

```bash
cd terrainrts
npm ci
npm run build && npm test        # 6 项测试（service 4 + api 1 + 数据集管理 1）
npm run demo                     # 生成 dist/demo/data 两个 DEM
npm run smoke                    # 35 项端到端检查（实时瓦片/缓存/编辑/融合/错误码）
node dist/src/cli.js serve --data dist/demo/data --port 8090
curl http://127.0.0.1:8090/terrain/dem-low/layer.json
curl -H "Accept-Encoding: gzip" -o tile.terrain http://127.0.0.1:8090/terrain/dem-low/9/841/368.terrain
```

## 目录结构

```
terrainrts/
├── src/core/        # 拷贝自 cesiumlab 的 geo/geotiff/raster/terrain/terrainEdit/fixtures
├── src/service.ts   # 数据集注册、实时生成、LRU 缓存、融合、编辑
├── src/api.ts       # HTTP API 与静态/瓦片路由
├── src/cli.ts       # serve / demo / inspect
├── src/demo.ts      # 低精度全域 + 高精度局部 DEM 样例
├── scripts/smoke.mjs
└── test/            # service.test.ts / api.test.ts
```

## 当前状态

**M3 已完成并本地验证**：构建通过、6 项测试通过、35 项冒烟检查通过。未实现（记入后续）：编辑器前端页面（当前为纯 API）、多 DEM 接缝混合过渡带、瓦片预生成任务队列。

# 验收手册（M1 CesiumLab 复刻）

> 面向：产品负责人 / 验收人。按本手册从「机器自动验证」到「人工浏览器预览」逐级验收；每步给出命令与期望输出。
> 验收标准（AC #1–#13）定义见 [`../cesiumlab/README.md`](../cesiumlab/README.md)。

## 0. 环境准备

```bash
# 仓库根目录：/Users/a1-6/Desktop/research/cesiumlab
cd cesiumlab
pip install -e ".[test]"        # 或从仓库根：pip install -e "./cesiumlab[test]"
```

依赖：Python ≥ 3.10（CI 用 3.13）、tifffile、numpy、pyproj、pillow、pytest。**不需要**系统 GDAL、laspy、pyshp 等外部库。

## 1. 自动化测试（AC #1–#13 的机器验证）

```bash
cd cesiumlab && python -m pytest tests -q
# 期望：62 passed
```

测试文件 ↔ 验收标准对照：

| 测试文件 | 覆盖的 AC | 关键断言 |
|---|---|---|
| `tests/test_storage_tile2tile.py` | #2 | `.clt` DDL / `md5=md5(path)` / 无条件 gzip / `infos={"zip":true}`；打包→解包字节级一致 |
| `tests/test_image.py` | #3 | 4326/3857 方案数学、google/tms 翻转、范围外透明、±2DN、二维双线性采样 |
| `tests/test_terrain.py` | #4 | quantized-mesh 88 字节头、顶点反算高程 ≤1m、相邻瓦片公共边一致、三角绕序朝上、metadata 扩展 |
| `tests/test_heightmap.py` | #5 | 16 位 PNG、`.uesetting` 公式、像素反算高程 ≤1m、范围外为 0 |
| `tests/test_imageandterrain.py` | #6 | 根级判定、隐式瓦片 subtree 容器/位流（含子子树文件）、glb/b3dm 头、裙边、白模回退、glTF Y-up 轴变换 |
| `tests/test_server.py` | #7 / #8 / #1 | CORS、Range(206/416)、防穿越、HEAD/OPTIONS；`test_demo_build_one_click` 一键演示目录 + `.clt` 往返 |
| `tests/test_osgb.py` | #9 | `generatetool=osgb2tiles5@…`、顶点位置 ≤1e-3、`reverseTriangle`、`outPutb3dm`、`mergeTop`、`cache.db`+`recover`、`enuPerTile` |
| `tests/test_model.py` | #10 | lod 八叉树叶子三角形总数=源、geometricError 递减、nolod/gltf 两路径、b3dm、`origin` transform |
| `tests/test_pdtile.py` | #11 | LAS/CSV 读取、pnts 28 字节头、点数守恒、位置误差 ≤1e-2m、BatchTable 字段、RGB、`maxZoom`、cache+skipImport |
| `tests/test_i3dm.py` | #12 | 32 字节头、INSTANCES_LENGTH=点数、位置 ≤1e-2m、heading→NORMAL_RIGHT、scale/height/字段驱动、BatchTable |
| `tests/test_gs3d.py` | #13 | tileset 1.1 扩展串、`KHR_gaussian_splatting` glb、splat 数守恒、opacity/scale/color/quaternion 数值往返 |
| `tests/test_readers.py` | 二期读取器 | OBJ 负索引/MTL、LAS 1.4 格式 6、CSV、SHP/DBF |

## 1.5 桌面 GUI 切片工具验收（AC G1–G5）

> 2026-12-30 方向修正：M1 交付形态为**桌面 GUI 切片工具**，而非合成数据演示预览页。GUI 与 CLI 共用同一 task JSON 契约。

**启动**：

```bash
cd cesiumlab
pip install -e ".[gui]"        # 安装 PySide6（可选依赖）
python -m cesiumlab gui        # 或 macOS 双击 launch_gui.command
```

**人工走查步骤**：

1. 启动后应直接出现工具主窗口：左侧十类任务列表、中部参数表单、右侧任务队列/进度/日志；无合成演示数据自动加载。
2. 选择一个任务（如「地形切片」），点击「浏览…」选择**你自己的真实输入**（GeoTIFF DEM / 影像 / OBJ / LAS / CSV / PLY 等），设定输出目录与参数。
3. 点击「▶ 执行任务」：执行期间窗口仍可交互，日志逐行输出，进度条与队列状态实时变化；完成后状态为「完成」，输出目录生成瓦片。
4. 点击「导出配置」保存 `task.json`，可用 `python -m cesiumlab --task task.json` 复现；「导入配置」可把 CLI 的 `task.json` 回填到表单。
5. 点击「打开输出目录」查看产物；点击「分发与预览」启动本地服务并在浏览器加载**当前输出目录**的地形/影像/3D Tiles。
6. 输入不存在或必填项缺失时弹出明确中文错误提示，不崩溃、不产生半成品任务。

**本轮实测（2026-12-30，无头 Qt 事件循环端到端走查）**：

- 表单填入真实 `demo_out/src/demo_dem.tif`，输出 `/tmp/gui_e2e_out`，`maxzoom=3` → 队列「完成」、进度 100%、日志实时输出 `terrain: finished, levels 0..3, tiles 5`；生成 7 个文件（5 个 `.terrain` + `layer.json` + `meta.json`），`write_preview` 生成的 `preview.html` 含地形提供者加载代码。
- 自动化测试 `tests/test_gui.py`：10 类任务配置映射与 JSON 往返、必填校验、输入存在性检查、GUI 与 CLI 同一 task JSON 产物字节级一致、预览图层探测、离屏主窗口构建；全套 **89/89 通过**。

## 2. 一键演示 + 浏览器预览（人工验收 AC #1 / #6 / #8）

```bash
cd cesiumlab
python -m cesiumlab.demo --out ./demo_out     # 合成 DEM → 五类任务 → .clt 往返 → preview.html + serve.json
python -m cesiumlab serve --root ./demo_out --port 8000
# 浏览器打开 http://127.0.0.1:8000/preview.html
```

期望：
- `demo_out/` 下出现 `ter/`（20 个 `.terrain` + `layer.json` + `meta.json`）、`img/`（20 个 PNG + `tilemapresource.xml` + `meta.json`）、`heightmap/demo.png` + `demo.uesetting`、`i3t/`（`tileset.json` + `content0/*.glb` + `subtrees0/*.subtree`）、`ter.clt`、`ter_unpacked/`、`preview.html`、`serve.json`。
- 浏览器中 CesiumJS（CDN 加载，需联网）定位到 lon 100–112 / lat 28–40 区域，地形有起伏、叠加分层设色影像与纹理 3D Tiles；控制台无未捕获脚本错误、网络无 4xx/5xx。

### 无头浏览器实测（2026-12-30，AC #6 / #8）

已使用本机 Google Chrome（SwiftShader WebGL）经 CDP 打开 `http://127.0.0.1:8000/preview.html` 完成功能走查：86 个请求全部 200（ter 22 / img 20 / i3t 31），控制台仅 `3dtiles loaded`，无 JS 异常、无 HTTP ≥400；Cesium 解码地形网格 `dotUp=+0.998`、高程 961–2198 m；画面为完整分层设色地形/影像/3D Tiles 叠加。

走查中发现并修复的渲染缺陷（均已加回归测试）：

| 缺陷 | 根因 | 修复 |
|---|---|---|
| 地形整片被背面剔除 | 三角绕序与 Cesium 球面渲染相反（dotUp=-0.97） | `quantizedmesh.py` 改为 u 东/v 北平面 CCW，并补 octvertexnormals 扩展 |
| 影像低层级瓦片大片黑底 | `_render_tile` 源范围外 alpha=255 | 按像素中心经纬度判断范围外透明 |
| 影像采样整行重复 | `GeoTiff.sample_area` 行列索引未二维广播 | 修正二维广播，新增采样测试 |
| 3D Tiles 隐式瓦片 11×404 | 子子树文件缺失 + `childSubtreeAvailability` 按追加序而非 Morton 行列索引 | 生成全部可用子子树文件并修正位索引 |
| 3D Tiles 只剩一条细带 | 3D Tiles glTF 按 Y-up 解释，glb 写了 Z-up ENU 被旋转 90° | `_build_glb` 预做 `Z_UP_TO_Y_UP`，新增 Y-up 回归测试 |
| 预览页地形/影像未加载 | Cesium 1.119 `fromUrl` 异步 API 与 `imageryLayers.addImageryProvider` | `demo.py` 改用 `CesiumTerrainProvider.fromUrl` + `UrlTemplateImageryProvider` |

## 3. 手工 CLI 任务（可选，验证任务 JSON 契约）

用演示 DEM 手工跑一次地形切片：

```bash
cd cesiumlab
cat > /tmp/terrain_task.json <<'EOF'
{
  "type": "terrain",
  "inputs": [{"files": ["demo_out/src/demo_dem.tif"], "maxzoom": 4}],
  "outputs": [{"type": "terrain", "serialize": {"type": "file", "path": "demo_out/ter_check", "tiletrans": "tms"}}],
  "tilescheme": {"type": "4326", "tilesize": 65, "tmscompatible": true}
}
EOF
python -m cesiumlab --task /tmp/terrain_task.json
# 期望：日志含 "task config success" ... 最后输出 "finished"；生成 demo_out/ter_check/4/... 与 layer.json
```

其它任务类型（`osgb` / `model` / `pdtile_v4` / `i3dm` / `3dgs` / `image` / `heightmap` / `imageandterrain` / `tile2tile`）的 task JSON 键见 `tests/test_*.py` 中的 `task = {...}` 示例；`osgb` 可加 `--recover` 从 `cache.db` 续跑。

## 4. 产物独立检查（不依赖本仓库代码）

```bash
# .clt 表结构与内容（AC #2）
sqlite3 demo_out/ter.clt ".schema"
#   期望：CREATE TABLE tiles (md5 VARCHAR(16), path text, tile blob, type VARCHAR(20));
#         CREATE UNIQUE INDEX tiles_md5key ON tiles (md5);
#         CREATE TABLE infos (params text);
sqlite3 demo_out/ter.clt "select count(*) from infos; select params from infos;"   # 1 行 {"zip": true}
sqlite3 demo_out/ter.clt "select path, type, length(tile) from tiles limit 3;"    # path 以 / 分隔，type=file

# 分发服务头与 Range（AC #7）
curl -sI http://127.0.0.1:8000/ter/0/1/0.terrain | grep -i "content-type\|access-control"
#   期望：application/vnd.quantized-mesh；Access-Control-Allow-Origin: *
curl -s -D - -o /dev/null -H "Range: bytes=0-99" http://127.0.0.1:8000/ter/layer.json | grep -i "HTTP/\|content-range"
#   期望：HTTP/1.1 206 Partial Content；Content-Range: bytes 0-99/...
curl -s -o /dev/null -w "%{http_code}\n" --path-as-is http://127.0.0.1:8000/../README.md   # 期望 403/404
```

`.terrain` 头（quantized-mesh）可自行核对：文件首 3 个 double 为 ECEF 中心，接着 2 个 float 为 minH/maxH（specs/01 §8）。

## 5. 远端 CI

GitHub Actions：<https://github.com/chentslsmart-lgtm/cesiumlab-replica/actions>
- job `M1 cesiumlab — five precise tasks (pytest)`：`pytest tests -q` + `python -m cesiumlab.demo --out demo_out` + 上传 Artifacts `cesiumlab-demo`（即 `demo_out` 目录，保留 7 天）。
- 绿色 = 自动化验证通过；下载 artifact 可离线检查演示产物。

## 6. 验收结论判定

| 层级 | 判定方式 | 本轮状态（2026-12-30） |
|---|---|---|
| 自动化测试（AC #1–#7、#9–#13、G1–G5） | `pytest` 89/89 通过 | ✅ |
| 桌面 GUI 切片工具（AC G1–G5） | `python -m cesiumlab gui` 端到端走查：真实 DEM 切片、队列/进度/日志、CLI 配置互通、预览当前输出 | ✅ |
| 一键演示目录（AC #1） | `python -m cesiumlab.demo --out` 产出完整目录 | ✅ |
| 分发服务（AC #7） | 200/CORS/206/403 实测 | ✅ |
| 浏览器渲染（AC #6 / #8） | 无头 Chrome 打开 `preview.html`，86 请求全 200、0 异常、三层可见 | ✅ |
| 远端 CI | Actions 绿色 + artifact 可下载 | 以 Actions 页面为准（匿名 API 限流，无法代查） |

诚实边界（未实现/降级项）以 `cesiumlab/README.md`「已知的诚实标注」为准，验收时按该清单核对是否可接受。

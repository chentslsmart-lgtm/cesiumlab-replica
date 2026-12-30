"""CesiumJS 预览页生成器 + 一键演示数据生成（验收标准 #1 / #8）。

一键演示（AC #1）：合成 DEM → 五类任务输出 → preview.html + serve.json
    python -m cesiumlab.demo --out <输出目录>     # 缺省输出到 ./demo

已有数据仅重生成预览页：
    python -m cesiumlab.demo --root <数据根目录> [--terrain <相对目录>] [--image <相对目录>]
        [--image-tiletrans google|tms] [--out preview.html]

生成 preview.html：CDN 加载 CesiumJS，CesiumTerrainProvider 加载 layer.json
（quantized-mesh-1.0 / tms），TileMapServiceImageryProvider（tms）或
UrlTemplateImageryProvider（google）加载影像；用文件方式打开会有 CORS 限制，
请配合分发服务使用：
    python -m cesiumlab serve --root <数据根目录> --port 8000
    浏览器打开 http://127.0.0.1:8000/preview.html
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
import tifffile

_CESIUM_CDN = "https://cdn.jsdelivr.net/npm/cesium@1.119/Build/Cesium/Cesium.js"
_CESIUM_CSS = "https://cdn.jsdelivr.net/npm/cesium@1.119/Build/Cesium/Widgets/widgets.css"

_TEMPLATE = """<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>cesiumlab-replica 预览</title>
<link rel="icon" href="data:,">
<link href="__CSS__" rel="stylesheet">
<script src="__JS__"></script>
<style>html,body,#cesiumContainer{width:100%;height:100%;margin:0;padding:0;overflow:hidden}</style>
</head>
<body>
<div id="cesiumContainer"></div>
<script>
__BOUNDS_JSON__
const viewer = window.viewer = new Cesium.Viewer("cesiumContainer", {
  baseLayer: false, baseLayerPicker: false, geocoder: false,
  homeButton: false, sceneModePicker: false, navigationHelpButton: false,
  animation: false, timeline: false, fullscreenButton: false,
  infoBox: false, selectionIndicator: false,
});
__IMAGERY__
__TERRAIN__
__TILES3D__
viewer.scene.globe.depthTestAgainstTerrain = true;
viewer.camera.flyTo({destination: Cesium.Rectangle.fromDegrees(
  BOUNDS.west, BOUNDS.south, BOUNDS.east, BOUNDS.north)});
</script>
</body>
</html>
"""


def generate(root: str, terrain: str = "ter", image: str = "img",
             image_tiletrans: str = "tms", out: str | None = None,
             log=print) -> Path:
    """按数据根目录的 meta.json 计算范围并生成 preview.html。"""
    rootp = Path(root)
    bounds = {"west": -180.0, "south": -90.0, "east": 180.0, "north": 90.0}
    terrain_ok = (rootp / terrain / "layer.json").is_file()
    image_ok = (rootp / image / "tilemapresource.xml").is_file()
    img_rect = None
    img_maxzoom = 18
    img_proj = 4326
    for name in (terrain, image):
        meta_p = rootp / name / "meta.json"
        if meta_p.is_file():
            try:
                meta = json.loads(meta_p.read_text(encoding="utf-8"))
                llb = meta.get("latLonBounds") or meta
                if all(k in llb for k in ("west", "south", "east", "north")):
                    bounds = {"west": llb["west"], "south": llb["south"],
                              "east": llb["east"], "north": llb["north"]}
                if name == image:
                    if isinstance(meta.get("bounds"), list) and len(meta["bounds"]) == 4:
                        img_rect = meta["bounds"]
                    img_maxzoom = int(meta.get("maxzoom", 18))
                    img_proj = int(meta.get("proj", 4326))
            except (ValueError, TypeError):
                pass
    if terrain_ok:
        # Cesium 1.119：地形提供者需异步 fromUrl 就绪后再赋值（构造器形式不再拉取 layer.json）
        terrain_js = (
            f'Cesium.CesiumTerrainProvider.fromUrl("{terrain}").then(function (p) {{'
            ' viewer.terrainProvider = p; })'
            '.catch(function (e) { console.error("terrain load failed: " + e); });'
        )
    else:
        terrain_js = f'console.warn("no terrain layer at {terrain}")'
    tiles3d_js = ""
    if (rootp / "i3t" / "tileset.json").is_file():
        tiles3d_js = (
            'Cesium.Cesium3DTileset.fromUrl("i3t/tileset.json").then(function (t) {'
            ' viewer.scene.primitives.add(t);'
            ' console.log("3dtiles loaded"); })'
            '.catch(function (e) { console.error("3dtiles load failed: " + e); });'
        )
    if image_ok:
        scheme_js = ("new Cesium.WebMercatorTilingScheme()" if img_proj == 3857
                     else "new Cesium.GeographicTilingScheme()")
        y_tok = "{reverseY}" if image_tiletrans == "tms" else "{y}"
        if img_rect is None:
            img_rect = [bounds["west"], bounds["south"], bounds["east"], bounds["north"]]
        imagery_js = (
            'viewer.imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({'
            f'url: "{image}/{{z}}/{{x}}/{y_tok}.png",'
            f' tilingScheme: {scheme_js},'
            f' rectangle: Cesium.Rectangle.fromDegrees({img_rect[0]}, {img_rect[1]}, '
            f'{img_rect[2]}, {img_rect[3]}),'
            f' minimumLevel: 0, maximumLevel: {img_maxzoom}'
            '}));'
        )
    else:
        imagery_js = f'console.warn("no imagery at {image}")'
    html = (_TEMPLATE
            .replace("__CSS__", _CESIUM_CSS)
            .replace("__JS__", _CESIUM_CDN)
            .replace("__BOUNDS_JSON__",
                     f"const BOUNDS = {json.dumps(bounds)};")
            .replace("__IMAGERY__", imagery_js)
            .replace("__TERRAIN__", terrain_js)
            .replace("__TILES3D__", tiles3d_js))
    outp = Path(out) if out else rootp / "preview.html"
    outp.write_text(html, encoding="utf-8")
    log(f"preview written: {outp}")
    log(f"serve: python -m cesiumlab serve --root {rootp} --port 8000")
    return outp


# 演示 DEM 范围：lon 100–112 / lat 28–40（4326），0.05° 分辨率
_DEM = {"min_x": 100.0, "max_y": 40.0, "res": 0.05, "w": 240, "h": 240}


def _write_demo_dem(path: Path) -> Path:
    """合成 DEM：平滑起伏 + 坡面（float32 高程），像元值写在像元中心。"""
    r = _DEM["res"]
    lon = _DEM["min_x"] + (np.arange(_DEM["w"]) + 0.5) * r
    lat = _DEM["max_y"] - (np.arange(_DEM["h"]) + 0.5) * r
    LON, LAT = np.meshgrid(lon, lat)  # 行自北向南
    data = (500.0
            + 300.0 * np.sin((LON - 100.0) * 1.5) * np.cos((LAT - 29.0) * 1.6)
            + 120.0 * (LAT - 29.0) + 40.0 * (LON - 100.0)).astype(np.float32)
    tifffile.imwrite(path, data, photometric="minisblack", extratags=[
        (33550, 12, 3, (r, r, 0.0), True),
        (33922, 12, 6, (0.0, 0.0, 0.0, _DEM["min_x"], _DEM["max_y"], 0.0), True),
        (34735, 3, 12, (1, 1, 0, 3, 1024, 0, 1, 2, 2048, 0, 1, 4326), True),
    ])
    return path


def _write_demo_image(path: Path) -> Path:
    """合成演示影像（RGB 三波段）：与 DEM 同范围同分辨率的晕渲分层设色图。"""
    r = _DEM["res"]
    lon = _DEM["min_x"] + (np.arange(_DEM["w"]) + 0.5) * r
    lat = _DEM["max_y"] - (np.arange(_DEM["h"]) + 0.5) * r
    LON, LAT = np.meshgrid(lon, lat)
    h = (500.0 + 300.0 * np.sin((LON - 100.0) * 1.5) * np.cos((LAT - 29.0) * 1.6)
         + 120.0 * (LAT - 29.0) + 40.0 * (LON - 100.0))
    t = np.clip((h - h.min()) / (h.max() - h.min()), 0.0, 1.0)
    stops = [(0.0, (40, 104, 62)), (0.3, (120, 156, 88)), (0.55, (190, 168, 96)),
             (0.78, (150, 112, 78)), (1.0, (242, 242, 240))]
    rgb = np.zeros(h.shape + (3,), dtype=np.float64)
    for (t0, c0), (t1, c1) in zip(stops[:-1], stops[1:]):
        m = (t >= t0) & (t <= t1)
        k = ((t - t0) / max(t1 - t0, 1e-9))[..., None]
        rgb = np.where(m[..., None], np.array(c0) * (1.0 - k) + np.array(c1) * k, rgb)
    # 西北光照山体阴影
    gy, gx = np.gradient(h, r)
    slope = np.pi / 2.0 - np.arctan(np.hypot(gx, gy))
    aspect = np.arctan2(-gx, gy)
    shade = np.clip(np.sin(np.radians(45.0)) * np.sin(slope)
                    + np.cos(np.radians(45.0)) * np.cos(slope)
                    * np.cos(np.radians(315.0) - aspect), 0.0, 1.0)
    rgb = np.clip(rgb * (0.55 + 0.6 * shade[..., None]), 0, 255).astype(np.uint8)
    tifffile.imwrite(path, rgb, photometric="rgb", extratags=[
        (33550, 12, 3, (r, r, 0.0), True),
        (33922, 12, 6, (0.0, 0.0, 0.0, _DEM["min_x"], _DEM["max_y"], 0.0), True),
        (34735, 3, 12, (1, 1, 0, 3, 1024, 0, 1, 2, 2048, 0, 1, 4326), True),
    ])
    return path


def build_demo(out_dir: str, maxzoom: int = 5, log=print) -> Path:
    """一键生成完整演示数据目录（AC #1）：五类任务输出 + .clt 往返 + 预览页 + 服务配置。"""
    from .tasks import run_task

    out = Path(out_dir)
    if not out.exists():
        out.mkdir(parents=True, exist_ok=True)
    src = out / "src"
    if not src.exists():
        src.mkdir(exist_ok=True)
    dem = _write_demo_dem(src / "demo_dem.tif")
    dem_img = _write_demo_image(src / "demo_img.tif")
    ter, img = out / "ter", out / "img"
    hm_png = out / "heightmap" / "demo.png"
    i3t = out / "i3t"
    clt, loose = out / "ter.clt", out / "ter_unpacked"

    tasks = {
        "terrain": {
            "type": "terrain",
            "inputs": [{"files": [str(dem)], "maxzoom": maxzoom}],
            "outputs": [{"type": "terrain",
                         "serialize": {"type": "file", "path": str(ter), "tiletrans": "tms"}}],
            "tilescheme": {"type": "4326", "tilesize": 65, "tmscompatible": True},
        },
        "image": {
            "type": "image",
            "inputs": [{"files": [str(dem_img)], "maxzoom": maxzoom}],
            "outputs": [{"type": "image",
                         "serialize": {"type": "file", "path": str(img), "tiletrans": "tms"}}],
            "tilescheme": {"type": 4326, "tilesize": 256},
        },
        "heightmap": {
            "type": "heightmap",
            "terrains": [{"file": str(dem)}],
            "options": {"resolution": 1000.0, "sectionSize": 7,
                        "sectionNumberX": 2, "sectionNumberY": 2,
                        "lonLatHeight": "106,34,0"},
            "output": str(hm_png),
        },
        "imageandterrain": {
            "type": "imageandterrain",
            "terrain": str(ter), "image": str(img),
            "output": {"type": "file", "path": str(i3t)},
        },
        "tile2tile_pack": {
            "type": "tile2tile",
            "input": {"file": {"path": str(ter)}},
            "output": {"sqlite": {"path": str(clt)}},
        },
        "tile2tile_unpack": {
            "type": "tile2tile",
            "input": {"sqlite": {"path": str(clt)}},
            "output": {"type": "file", "path": str(loose)},
        },
    }
    ok = True
    for name, task in tasks.items():
        log(f"demo: running {name}")
        if not run_task(task, log=log):
            log(f"demo: task failed: {name}")
            ok = False
    generate(str(out), terrain="ter", image="img", image_tiletrans="tms", log=log)
    (out / "serve.json").write_text(json.dumps({
        "root": ".", "host": "127.0.0.1", "port": 8000,
        "preview": "preview.html",
        "layers": {"terrain": "ter", "image": "img",
                   "heightmap": "heightmap/demo.png", "3dtiles": "i3t/tileset.json",
                   "clt": "ter.clt"},
    }, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    log(f"demo: {'OK' if ok else 'PARTIAL'} -> {out}")
    return out


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="cesiumlab.demo")
    ap.add_argument("--root", default=None,
                    help="已有数据根目录（仅生成 preview.html）")
    ap.add_argument("--out", default=None,
                    help="一键生成完整演示数据目录（缺省 ./demo）")
    ap.add_argument("--maxzoom", type=int, default=5)
    ap.add_argument("--terrain", default="ter")
    ap.add_argument("--image", default="img")
    ap.add_argument("--image-tiletrans", default="tms", choices=["tms", "google"])
    args = ap.parse_args(argv)
    if args.root and args.out is None:
        generate(args.root, args.terrain, args.image, args.image_tiletrans, None)
        return 0
    out = args.out or "demo"
    build_demo(out, maxzoom=args.maxzoom)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

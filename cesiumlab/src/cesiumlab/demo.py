"""CesiumJS 预览页生成器（验收标准 #1 / #8）。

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

_CESIUM_CDN = "https://cdn.jsdelivr.net/npm/cesium@1.119/Build/Cesium/Cesium.js"
_CESIUM_CSS = "https://cdn.jsdelivr.net/npm/cesium@1.119/Build/Cesium/Widgets/widgets.css"

_TEMPLATE = """<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8">
<title>cesiumlab-replica 预览</title>
<link href="__CSS__" rel="stylesheet">
<script src="__JS__"></script>
<style>html,body,#cesiumContainer{width:100%;height:100%;margin:0;padding:0;overflow:hidden}</style>
</head>
<body>
<div id="cesiumContainer"></div>
<script>
__BOUNDS_JSON__
const viewer = new Cesium.Viewer("cesiumContainer", {
  baseLayer: false, baseLayerPicker: false, geocoder: false,
  homeButton: false, sceneModePicker: false, navigationHelpButton: false,
  animation: false, timeline: false, fullscreenButton: false,
  infoBox: false, selectionIndicator: false,
});
__IMAGERY__
__TERRAIN__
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
    for name in (terrain, image):
        meta_p = rootp / name / "meta.json"
        if meta_p.is_file():
            try:
                meta = json.loads(meta_p.read_text(encoding="utf-8"))
                llb = meta.get("latLonBounds") or meta
                if all(k in llb for k in ("west", "south", "east", "north")):
                    bounds = {"west": llb["west"], "south": llb["south"],
                              "east": llb["east"], "north": llb["north"]}
            except ValueError:
                pass
    if terrain_ok:
        terrain_js = (
            'viewer.terrainProvider = new Cesium.CesiumTerrainProvider({url: '
            f'"{terrain}"}});'
        )
    else:
        terrain_js = f'console.warn("no terrain layer at {terrain}")'
    if image_ok:
        if image_tiletrans == "tms":
            imagery_js = (
                'viewer.baseLayer = new Cesium.ImageryLayer(new '
                'Cesium.TileMapServiceImageryProvider({url: '
                f'"{image}"}}));'
            )
        else:
            imagery_js = (
                'viewer.baseLayer = new Cesium.ImageryLayer(new '
                'Cesium.UrlTemplateImageryProvider({url: '
                f'"{image}/{{z}}/{{x}}/{{y}}.png"'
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
            .replace("__TERRAIN__", terrain_js))
    outp = Path(out) if out else rootp / "preview.html"
    outp.write_text(html, encoding="utf-8")
    log(f"preview written: {outp}")
    log(f"serve: python -m cesiumlab serve --root {rootp} --port 8000")
    return outp


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(prog="cesiumlab.demo")
    ap.add_argument("--root", required=True)
    ap.add_argument("--terrain", default="ter")
    ap.add_argument("--image", default="img")
    ap.add_argument("--image-tiletrans", default="tms", choices=["tms", "google"])
    ap.add_argument("--out", default=None)
    args = ap.parse_args(argv)
    generate(args.root, args.terrain, args.image, args.image_tiletrans, args.out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""为任意切片输出目录生成 CesiumJS 预览页（加载当前产物，不绑定合成演示数据）。"""
from __future__ import annotations

import json
import math
from pathlib import Path

_CESIUM_JS = "https://cdn.jsdelivr.net/npm/cesium@1.119/Build/Cesium/Cesium.js"
_CESIUM_CSS = "https://cdn.jsdelivr.net/npm/cesium@1.119/Build/Cesium/Widgets/widgets.css"

_TEMPLATE = """<!DOCTYPE html>
<html lang="zh">
<head>
<meta charset="utf-8"><title>CesiumLab 复刻 · 输出预览</title>
<link rel="icon" href="data:,">
<link href="__CSS__" rel="stylesheet">
<script src="__JS__"></script>
<style>html,body,#cesiumContainer{width:100%;height:100%;margin:0;overflow:hidden}
#hud{position:absolute;left:12px;top:12px;z-index:10;background:rgba(20,28,40,.82);color:#eaf2ff;
padding:10px 14px;border-radius:6px;font:13px/1.6 -apple-system,sans-serif;pointer-events:none}
#hud b{color:#7fd1ff}</style>
</head><body>
<div id="cesiumContainer"></div>
<div id="hud"><b>CesiumLab 复刻 · 输出预览</b><br>__LAYERS__</div>
<script>
const BOUNDS = __BOUNDS__;
const viewer = window.viewer = new Cesium.Viewer("cesiumContainer", {
  baseLayer: false, baseLayerPicker: false, geocoder: false,
  homeButton: false, sceneModePicker: false, navigationHelpButton: false,
  animation: false, timeline: false, fullscreenButton: false,
  infoBox: false, selectionIndicator: false
});
viewer.scene.globe.depthTestAgainstTerrain = true;
__CODE__
viewer.camera.flyTo({destination: Cesium.Rectangle.fromDegrees(
  BOUNDS.west, BOUNDS.south, BOUNDS.east, BOUNDS.north)});
</script></body></html>
"""


def _find(root: Path, filename: str) -> str | None:
    if (root / filename).is_file():
        return filename
    try:
        for p in sorted(root.rglob(filename)):
            if p.is_file():
                return p.relative_to(root).as_posix()
    except OSError:
        pass
    return None


def _read_json(path: Path) -> dict | None:
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _bounds_from_meta(meta: dict | None) -> tuple[float, float, float, float] | None:
    if not isinstance(meta, dict):
        return None
    llb = meta.get("latLonBounds") or meta
    if all(k in llb for k in ("west", "south", "east", "north")):
        try:
            return (float(llb["west"]), float(llb["south"]),
                    float(llb["east"]), float(llb["north"]))
        except (TypeError, ValueError):
            return None
    b = meta.get("bounds")
    if isinstance(b, list) and len(b) == 4 and meta.get("proj") in (None, 4326, "4326"):
        return tuple(float(x) for x in b)
    return None


def _bounds_from_tileset(ts: dict | None) -> tuple[float, float, float, float] | None:
    if not isinstance(ts, dict):
        return None
    bv = ((ts.get("root") or {}).get("boundingVolume") or {})
    region = bv.get("region")
    if isinstance(region, list) and len(region) >= 4:
        w, s, e, n = (float(x) for x in region[:4])
        return (math.degrees(w), math.degrees(s), math.degrees(e), math.degrees(n))
    return None


def describe_layers(root: str | Path) -> dict:
    """探测输出目录中的地形/影像/3D Tiles 图层与相机范围。"""
    root = Path(root)
    layer = (root / "layer.json") if (root / "layer.json").is_file() else None
    terrain_rel = None
    if layer:
        terrain_rel = ""
    else:
        found = _find(root, "layer.json")
        if found:
            terrain_rel = found.rsplit("/", 1)[0]
            layer = root / found

    img_rel = None
    img_meta = None
    for name in ("tilemapresource.xml", "meta.json"):
        found = _find(root, name)
        if found and (terrain_rel is None or not found.startswith(terrain_rel + "/")):
            img_rel = found.rsplit("/", 1)[0]
            img_meta = _read_json(root / img_rel / "meta.json") if name == "meta.json" else None
            break

    ts_rel = _find(root, "tileset.json")
    ts = _read_json(root / ts_rel) if ts_rel else None
    ts_dir = ts_rel.rsplit("/", 1)[0] if ts_rel else ""

    bounds = None
    for candidate in (root / "meta.json", root / (terrain_rel or ".") / "meta.json",
                      root / (img_rel or ".") / "meta.json"):
        bounds = _bounds_from_meta(_read_json(candidate))
        if bounds:
            break
    if not bounds:
        bounds = _bounds_from_tileset(ts)
    if not bounds:
        bounds = (-180.0, -60.0, 180.0, 80.0)

    return {"terrain": terrain_rel, "image": img_rel, "imageMeta": img_meta,
            "tileset": ts_rel, "tilesetDir": ts_dir, "bounds": bounds}


def write_preview(root: str | Path, out: str | Path | None = None) -> Path:
    root = Path(root)
    info = describe_layers(root)
    layers = []
    code = []
    if info["terrain"] is not None:
        prefix = (info["terrain"] + "/") if info["terrain"] else ""
        layers.append("地形: " + prefix + "layer.json")
        code.append(
            'Cesium.CesiumTerrainProvider.fromUrl("' + prefix + '").then(function(p){'
            'viewer.terrainProvider = p;}).catch(function(e){console.error(e);});'
        )
    if info["image"] is not None:
        meta = info["imageMeta"] or {}
        proj = int(meta.get("proj", 4326) or 4326)
        maxzoom = int(meta.get("maxzoom", 18) or 18)
        trans = meta.get("tiletrans", "google")
        prefix = info["image"] + "/"
        layers.append("影像: " + prefix)
        scheme = ("new Cesium.WebMercatorTilingScheme()" if proj == 3857
                  else "new Cesium.GeographicTilingScheme()")
        rect = meta.get("bounds") if isinstance(meta.get("bounds"), list) and len(meta["bounds"]) == 4 else None
        rect_js = ("rectangle: Cesium.Rectangle.fromDegrees(" + ",".join(str(float(x)) for x in rect) + "),"
                   if rect and proj == 4326 else "")
        code.append(
            'viewer.imageryLayers.addImageryProvider(new Cesium.UrlTemplateImageryProvider({'
            'url: "' + prefix + '{z}/{x}/' + ('{reverseY}' if trans != 'tms' else '{y}') + '.png",'
            'tilingScheme: ' + scheme + ',' + rect_js +
            'maximumLevel: ' + str(maxzoom) + '}));'
        )
    if info["tileset"]:
        layers.append("3D Tiles: " + info["tileset"])
        code.append(
            'Cesium.Cesium3DTileset.fromUrl("' + info["tileset"] + '").then(function(t){'
            'viewer.scene.primitives.add(t);}).catch(function(e){console.error(e);});'
        )
    if not layers:
        layers.append("未发现可加载图层（请先执行切片任务）")
    w, s, e, n = info["bounds"]
    html = (_TEMPLATE
            .replace("__CSS__", _CESIUM_CSS)
            .replace("__JS__", _CESIUM_JS)
            .replace("__LAYERS__", "<br>".join(layers))
            .replace("__BOUNDS__", json.dumps(
                {"west": w, "south": s, "east": e, "north": n}))
            .replace("__CODE__", "\n".join(code)))
    target = Path(out) if out else (root / "preview.html")
    target.write_text(html, encoding="utf-8")
    return target

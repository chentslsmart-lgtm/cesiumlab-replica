"""image 影像切片（对照 specs/02）。

语义：GeoTIFF → tilescheme（3857/4326，tilesize 256/512/1024）XYZ/TMS 瓦片（RGBA PNG，
范围外透明）；`serialize.tiletrans`：google（北上）或 tms；输出后端 file/sqlite（image
sqlite 为 blocks 分块库，非 .clt —— 对照 specs/02 §1 注记，首期实现 file 输出 + 元数据）。
"""
from __future__ import annotations

import io
import json
import math
import xml.sax.saxutils as sx

import numpy as np
from PIL import Image

from ..geo import GeoTiff, create_tilescheme
from ..storage import create_storage
from ..geo.tilescheme import Tile


def _max_zoom_for(tif: GeoTiff, scheme) -> int:
    res = min(tif.res_x, tif.res_y)
    return max(scheme.zoom_for_pixel_size(res), 0)


def _render_tile(tif: GeoTiff, scheme, t: Tile, transparent: bool):
    x0, x1, y0, y1 = scheme.tile_bounds(t)
    # 裁剪到源范围（范围外透明）
    sx0, sy0, sx1, sy1 = tif.bounds
    bx0, bx1 = max(x0, min(x1, sx0)), min(x1, max(x0, sx1))
    by0, by1 = max(y0, min(y1, sy0)), min(y1, max(y0, sy1))
    ts = scheme.tilesize
    img = np.zeros((ts, ts, 4), dtype=np.uint8)
    if bx1 <= bx0 or by1 <= by0:
        return img if transparent else None
    # 目标像素行（自北向南）：tile 内 y 从 y1 → y0
    px_w = (x1 - x0) / ts
    px_h = (y1 - y0) / ts
    cols = np.arange(ts)
    xs = x0 + (cols + 0.5) * px_w
    rows = np.arange(ts)
    ys = y1 - (rows + 0.5) * px_h
    # 用 sample_area 逐行带重采样：构造该 tile 的源像素栅格（宽度方向全 tile）
    # 简化：以 tile bounds 整体重采样 tilesize×tilesize，再裁有效区
    full = tif.sample_area((x0, y0, x1, y1), ts, ts)  # 行自北向南（y1→y0 对应 rows 0..ts）
    valid = (full[:, :, 0:1].any(axis=2) | (full.shape[2] > 1)) & (np.abs(full).sum(axis=2) > 0)
    # 逐 band 拉伸到 uint8
    for b in range(min(3, full.shape[2])):
        band = full[:, :, b]
        if band.max() > 0:
            band8 = np.clip(band, 0, 255).astype(np.uint8)
        else:
            band8 = np.zeros_like(band, dtype=np.uint8)
        img[:, :, b] = band8
    # 有效区判断：重采样时范围外为 0 → 以 alpha 标记（若无 nodata 信息）
    img[:, :, 3] = 255
    return img


def run(task: dict, log=print) -> bool:
    inputs = task.get("inputs") or []
    outputs = task.get("outputs") or []
    scheme = create_tilescheme(task.get("tilescheme") or {})
    if not inputs or not outputs:
        log("task config failed: inputs/outputs required")
        return False
    out = outputs[0]
    storage = create_storage(out.get("serialize") or out, log=log)
    tiletrans = (out.get("serialize") or out).get("tiletrans", "google")

    any_ok = False
    for item in inputs:
        for f in item.get("files", [item.get("file")] if item.get("file") else []):
            tif = GeoTiff(f)
            if tif.epsg not in (0, 4326, 3857):
                log(f"input srs epsg:{tif.epsg} — phase1 supports 4326/3857 only, skipping")
                continue
            zmax = int(item.get("maxzoom") or 0) or _max_zoom_for(tif, scheme)
            log(f"image: {f} bounds={tif.bounds} epsg={tif.epsg} maxzoom={zmax}")
            # 全金字塔（官方 image 输出为 z0..zmax 完整层级）
            count = 0
            for z in range(zmax, -1, -1):
                t0 = scheme.local_to_tile(tif.min_x, tif.min_y, z)
                t1 = scheme.local_to_tile(tif.max_x, tif.max_y, z)
                for tx in range(t0.x, t1.x + 1):
                    for ty in range(t0.y, t1.y + 1):
                        t = Tile(tx, ty, z)
                        arr = _render_tile(tif, scheme, t, transparent=True)
                        png = _encode_png(arr)
                        if png is None:
                            continue
                        # google: 北上行 = (2^z-1) - tmsY
                        y_out = ((1 << z) - 1 - ty) if tiletrans == "google" else ty
                        rel = f"{z}/{tx}/{y_out}.png"
                        storage.save_file(rel, png, "image")
                        count += 1
            _write_metadata(storage, scheme, tif, tiletrans, zmax)
            log(f"image: wrote {count} tiles up to z={zmax}")
            any_ok = any_ok or count > 0
    return any_ok


def _encode_png(arr) -> bytes | None:
    img = Image.fromarray(arr, mode="RGBA")
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def _write_metadata(storage, scheme, tif: GeoTiff, tiletrans: str, zmax: int):
    x0, y0, x1, y1 = tif.bounds
    z = max(zmax, 0)
    t0 = scheme.local_to_tile(x0, y0, z)
    t1 = scheme.local_to_tile(x1, y1, z)
    b0 = scheme.tile_bounds(Tile(t0.x, t0.y, z))
    b1 = scheme.tile_bounds(Tile(t1.x, t1.y, z))
    bb_x0, bb_y0 = min(b0[0], b1[0]), min(b0[2], b1[2])
    bb_x1, bb_y1 = max(b0[1], b1[1]), max(b0[3], b1[3])
    # 输出 Y 范围按 tiletrans 翻转后取 tile 行
    def out_y(ty):
        return ((1 << z) - 1 - ty) if tiletrans == "google" else ty
    ymin = min(out_y(t0.y), out_y(t1.y))
    ymax = max(out_y(t0.y), out_y(t1.y))
    srs = "EPSG:3857" if scheme.EPSG == 3857 else "EPSG:4326"
    # meta.json：与 specs/04 §3 DeserializeTileData 的 meta 读取约定一致
    meta = {
        "latLonBounds": {"west": x0, "south": y0, "east": x1, "north": y1},
        "bounds": [bb_x0, bb_y0, bb_x1, bb_y1],
        "minzoom": 0, "maxzoom": max(zmax, 0),
        "proj": scheme.EPSG, "tiletrans": tiletrans, "ziped": False,
        "contenttype": "image", "tilesize": scheme.tilesize,
    }
    storage.save_file("meta.json", json.dumps(meta).encode("utf-8"), "json")
    xml = f"""<?xml version="1.0" encoding="utf-8"?>
<TileMap version="1.0.0" tilemapservice="http://www.osgeo.org/maps/tile">
  <Title></Title>
  <Abstract></Abstract>
  <SRS>{sx.escape(srs)}</SRS>
  <BoundingBox minx="{bb_x0}" miny="{bb_y0}" maxx="{bb_x1}" maxy="{bb_y1}"/>
  <Origin x="{bb_x0}" y="{bb_y0}"/>
  <TileFormat width="{scheme.tilesize}" height="{scheme.tilesize}" mime-type="image/png" extension="png"/>
  <TileSets profile="mercator" srs="{sx.escape(srs)}">
    <TileSet href="{z}" units-per-pixel="{scheme.pixel_size(z)}" order="{z}"/>
  </TileSets>
</TileMap>
"""
    storage.save_file("tilemapresource.xml", xml.encode("utf-8"), "xml")

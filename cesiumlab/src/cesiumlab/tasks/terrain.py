"""terrain 地形切片（对照 specs/01）。

- tilescheme.type 为字符串 "4326"/"3857"（注意与 image 任务传整数不同）；tilesize 默认 65
  = 每瓦片**区间数**，顶点网格 N=tilesize+1（相邻瓦片共享边界顶点行/列）。
- tmscompatible=true → 4326 span=180/2^z（z0 两块：0/0/0、1/0/0，与 §5 missedTopTile 一致）。
- maxzoom：ZoomForPixelSize(DEM 分辨率)，可被 task 覆盖/加 offset。
- 输出 file：<z>/<x>/<y>.terrain（tiletrans tms；google 时文件名 y=(2^z)-y-1，与官方 transformTile 一致）
  + layer.json（available 逐级矩形、scheme tms）+ meta.json。
"""
from __future__ import annotations

import json

import numpy as np

from ..geo import GeoTiff
from ..geo.tilescheme import Tile, TileScheme3857, TileScheme4326
from ..quantizedmesh import encode_terrain
from ..storage import TilesStorageFile, create_storage
from ..storage.sqlite import gzip_compress


def create_terrain_tilescheme(tilescheme: dict):
    t = tilescheme or {}
    ttype = str(t.get("type", "4326")).strip().lower().replace("epsg:", "")
    tilesize = int(t.get("tilesize", 65))
    if ttype == "3857":
        return TileScheme3857(tilesize=tilesize)
    return TileScheme4326(tilesize=tilesize, tmscompatible=bool(t.get("tmscompatible", True)))


def _transform_bounds(bounds, src_epsg, dst_epsg):
    if src_epsg == dst_epsg or not src_epsg or not dst_epsg:
        return bounds
    from pyproj import Transformer
    tr = Transformer.from_crs(f"EPSG:{src_epsg}", f"EPSG:{dst_epsg}", always_xy=True)
    x0, y0, x1, y1 = bounds
    pts = [tr.transform(x, y) for x, y in ((x0, y0), (x1, y1), (x0, y1), (x1, y0))]
    xs, ys = [p[0] for p in pts], [p[1] for p in pts]
    return (min(xs), min(ys), max(xs), max(ys))


def _res_in_scheme(tif: GeoTiff, dst_epsg) -> float:
    """源分辨率换算到方案坐标（近似：转换一个小位移向量）。"""
    if tif.epsg in (0, dst_epsg):
        return min(tif.res_x, tif.res_y)
    from pyproj import Transformer
    tr = Transformer.from_crs(f"EPSG:{tif.epsg}", f"EPSG:{dst_epsg}", always_xy=True)
    cx, cy = (tif.min_x + tif.max_x) / 2, (tif.min_y + tif.max_y) / 2
    p1 = tr.transform(cx, cy)
    p2 = tr.transform(cx + tif.res_x, cy)
    p3 = tr.transform(cx, cy + tif.res_y)
    return min(abs(p2[0] - p1[0]), abs(p3[1] - p1[1]))


def _sample_tile(tif: GeoTiff, scheme, t: Tile, n_grid: int) -> np.ndarray | None:
    """瓦片顶点网格（N×N 顶点、含共享边，行自南向北）；无有效数据返回 None。

    顶点坐标取精确边界 linspace（两端恰在瓦片边界）→ 相邻瓦片公共边采样点
    完全一致，公共边高程逐点相等（验收标准 #4）。
    """
    x0, x1, y0, y1 = scheme.tile_bounds(t)
    sx0, sy0, sx1, sy1 = _transform_bounds(tif.bounds, tif.epsg, scheme.EPSG)
    if min(x1, sx1) <= max(x0, sx0) or min(y1, sy1) <= max(y0, sy0):
        return None
    xs = np.linspace(x0, x1, n_grid)          # 西→东
    ys = np.linspace(y0, y1, n_grid)          # 南→北
    X, Y = np.meshgrid(xs, ys)                # 形状 (n_grid, n_grid)，行对应 ys
    if tif.epsg and tif.epsg != scheme.EPSG:
        from pyproj import Transformer
        tr = Transformer.from_crs(f"EPSG:{scheme.EPSG}", f"EPSG:{tif.epsg}", always_xy=True)
        SX, SY = tr.transform(X, Y)
    else:
        SX, SY = X, Y
    grid = tif.sample_points(SX, SY)[:, :, 0]
    # 源范围外 NODATA → 高度 0（对照官方）
    mask = (SX >= sx0) & (SX <= sx1) & (SY >= sy0) & (SY <= sy1)
    return np.where(mask, grid, 0.0)


def _root_tiles(scheme):
    """z=0 应有的根瓦片（specs/01 §5 missedTopTile）：4326 tmscompatible 为 2×1，其余 1×1。"""
    if scheme.EPSG == 4326 and getattr(scheme, "tmscompatible", True):
        return [(0, 0), (1, 0)]
    return [(0, 0)]


def _descendant_ranges(level_tiles, z: int, x: int, y: int, zl: int):
    """level_tiles（zl 级 (tx,ty) 集合）中属于瓦片 (z,x,y) 后代的矩形列表。

    返回 [{startX,startY,endX,endY}]（TMS y，同行相邻 x 合并、同列同宽相邻行合并）。
    """
    k = zl - z
    rows = {}
    for tx, ty in level_tiles:
        if (tx >> k) == x and (ty >> k) == y:
            rows.setdefault(ty, []).append(tx)
    rects = []
    for ty in sorted(rows):
        xs = sorted(rows[ty])
        runs = []
        s = e = xs[0]
        for v in xs[1:]:
            if v == e + 1:
                e = v
            else:
                runs.append((s, e))
                s = e = v
        runs.append((s, e))
        for s, e in runs:
            if rects and rects[-1]["startX"] == s and rects[-1]["endX"] == e \
                    and rects[-1]["endY"] == ty - 1:
                rects[-1]["endY"] = ty
            else:
                rects.append({"startX": s, "startY": ty, "endX": e, "endY": ty})
    return rects


def _tile_metadata(z: int, x: int, y: int, produced: dict, maxzoom: int,
                   levels: int = 10) -> dict:
    """quantized-mesh metadata 扩展内容（Cesium metadataAvailability=10 语义）：
    available[k] 描述 level z+k+1 上属于本瓦片后代的范围（对象形式，TMS y）。"""
    avail = []
    for zl in range(z + 1, min(z + levels, maxzoom) + 1):
        avail.append(_descendant_ranges(produced.get(zl, ()), z, x, y, zl))
    while avail and not avail[-1]:
        avail.pop()
    return {"available": avail}


def run(task: dict, log=print) -> bool:
    inputs = task.get("inputs") or []
    outputs = task.get("outputs") or []
    if not inputs or not outputs:
        log("task config failed: inputs/outputs required")
        return False
    out = outputs[0]
    ser = out.get("serialize") or {}
    scheme = create_terrain_tilescheme(task.get("tilescheme") or {})
    tiletrans = ser.get("tiletrans", "tms")
    zip_tiles = bool(ser.get("zip", False))
    storage = create_storage(ser, log=log)
    n_grid = scheme.tilesize + 1

    # 第一遍：确定每个输入覆盖的瓦片集合（与 _sample_tile 相同的相交判定，不采样高程）
    produced = {}  # z -> set[(x,y)]
    prepared = []  # (tif, zmax)
    data_bounds = None  # 源数据在方案坐标系中的真实范围（meta.json 语义，非瓦片对齐）
    for item in inputs:
        files = item.get("files", [item.get("file")] if item.get("file") else [])
        for f in files:
            tif = GeoTiff(f)
            tb = _transform_bounds(tif.bounds, tif.epsg, scheme.EPSG)
            if data_bounds is None:
                data_bounds = list(tb)
            else:
                data_bounds[0] = min(data_bounds[0], tb[0])
                data_bounds[1] = min(data_bounds[1], tb[1])
                data_bounds[2] = max(data_bounds[2], tb[2])
                data_bounds[3] = max(data_bounds[3], tb[3])
            zmax = int(item.get("maxzoom") or 0) or scheme.zoom_for_pixel_size(_res_in_scheme(tif, scheme.EPSG))
            zmax += int(item.get("maxzoom_offset") or 0)
            zmax = max(zmax, 0)
            log(f"terrain: {f} bounds={tb} "
                f"epsg={tif.epsg} maxzoom={zmax}")
            for z in range(zmax, -1, -1):
                t0 = scheme.local_to_tile(*_scheme_bounds_min(tb), z)
                t1 = scheme.local_to_tile(*_scheme_bounds_max(tb), z)
                for tx in range(t0.x, t1.x + 1):
                    for ty in range(t0.y, t1.y + 1):
                        x0, x1b, y0, y1b = scheme.tile_bounds(Tile(tx, ty, z))
                        if min(x1b, tb[2]) <= max(x0, tb[0]) or \
                                min(y1b, tb[3]) <= max(y0, tb[1]):
                            continue
                        produced.setdefault(z, set()).add((tx, ty))
            prepared.append((tif, tb, zmax))
    if not produced:
        log("terrain: no tiles produced")
        return False
    # 缺失的 z=0 根瓦片：合成零高程瓦片（specs/01 §5 missedTopTile / setZero / metadataFor000|010）
    missing_roots = [t for t in _root_tiles(scheme)
                     if t not in produced.get(0, set())]
    for t in missing_roots:
        produced.setdefault(0, set()).add(t)
    maxzoom = max(produced)
    produced_sets = {z: set(v) for z, v in produced.items()}

    # 第二遍：采样 → 编码（带 metadata 扩展）→ 写出
    written = set()
    for tif, tb, zmax in prepared:
        for z in range(zmax, -1, -1):
            t0 = scheme.local_to_tile(*_scheme_bounds_min(tb), z)
            t1 = scheme.local_to_tile(*_scheme_bounds_max(tb), z)
            for tx in range(t0.x, t1.x + 1):
                for ty in range(t0.y, t1.y + 1):
                    t = Tile(tx, ty, z)
                    heights = _sample_tile(tif, scheme, t, n_grid)
                    if heights is None:
                        continue
                    x0, x1b, y0, y1b = scheme.tile_bounds(t)
                    blob = encode_terrain(
                        x0, x1b, y0, y1b, heights, z,
                        metadata=_tile_metadata(z, tx, ty, produced_sets, maxzoom))
                    if zip_tiles:
                        blob = gzip_compress(blob)
                    ty_out = ((1 << z) - 1 - ty) if tiletrans == "google" else ty
                    storage.save_file(f"{z}/{tx}/{ty_out}.terrain", blob, "terrain")
                    written.add((z, tx, ty))
    for tx, ty in sorted(missing_roots):
        x0, x1b, y0, y1b = scheme.tile_bounds(Tile(tx, ty, 0))
        heights = np.zeros((n_grid, n_grid))
        blob = encode_terrain(x0, x1b, y0, y1b, heights, 0,
                              metadata=_tile_metadata(0, tx, ty, produced_sets, maxzoom))
        if zip_tiles:
            blob = gzip_compress(blob)
        ty_out = ((1 << 0) - 1 - ty) if tiletrans == "google" else ty
        storage.save_file(f"0/{tx}/{ty_out}.terrain", blob, "terrain")
        written.add((0, tx, ty))
    if isinstance(storage, TilesStorageFile):
        _write_layer_json(storage, scheme, produced_sets)
        _write_meta_json(storage, scheme, produced_sets, tiletrans, zip_tiles, data_bounds)
    log(f"terrain: finished, levels {min(produced)}..{max(produced)}, "
        f"tiles {sum(len(v) for v in produced.values())}")
    return True


def _scheme_bounds_min(b):
    return b[0], b[1]


def _scheme_bounds_max(b):
    return b[2], b[3]


def _merge_rects(coords):
    """坐标集合 → 逐行 [startX,endX,startY,endY] 矩形（available 结构）。"""
    rects = []
    by_y = {}
    for x, y in coords:
        by_y.setdefault(y, []).append(x)
    for y in sorted(by_y):
        xs = sorted(by_y[y])
        s = e = xs[0]
        for x in xs[1:]:
            if x == e + 1:
                e = x
            else:
                rects.append([s, e, y, y])
                s = e = x
        rects.append([s, e, y, y])
    return rects


def _write_layer_json(storage: TilesStorageFile, scheme, produced: dict, name="world"):
    maxzoom = max(produced)
    levels = []
    for z in range(0, maxzoom + 1):
        rects = _merge_rects(produced.get(z, []))
        levels.append(rects)
    layer = {
        "tilejson": "1.0", "name": name,
        "description": "cesiumlab-replica", "version": "1.0.0",
        "format": "quantized-mesh-1.0", "attribution": "cesiumlab-replica",
        "scheme": "tms", "tiles": ["{z}/{x}/{y}.terrain"],
        "extensions": ["octvertexnormals"],
        "minzoom": 0, "maxzoom": maxzoom,
        "metadataAvailability": 10,
        "bounds": [-180, -90, 180, 90] if scheme.EPSG == 4326
        else [-20037508.342789244, -20037508.342789244, 20037508.342789244, 20037508.342789244],
        "projection": f"EPSG:{scheme.EPSG}",
        "available": levels,
    }
    storage.save_file("layer.json", json.dumps(layer).encode("utf-8"), "json")


def _write_meta_json(storage: TilesStorageFile, scheme, produced: dict, tiletrans,
                     ziped, data_bounds):
    """meta.json 边界 = 源数据真实范围（官方语义：后续 imageandterrain 以此判定根级别）。"""
    west, south, east, north = data_bounds
    z_max = max(produced)
    meta = {
        "west": west, "east": east, "north": north, "south": south,
        "contentType": "quantizedmesh", "minzoom": 0, "maxzoom": z_max,
        "proj": scheme.EPSG, "tiletrans": tiletrans, "type": "terrain", "ziped": ziped,
        # imageandterrain 的 DeserializeTileData 读取嵌套 latLonBounds（specs/04 §3）
        "latLonBounds": {"west": west, "south": south, "east": east, "north": north},
    }
    storage.save_file("meta.json", json.dumps(meta).encode("utf-8"), "json")

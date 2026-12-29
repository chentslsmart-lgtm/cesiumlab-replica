"""pdtile_v4 点云切片（对照 specs/08）。

输入 LAS 1.2/1.4、CSV、SHP 点 → 简单四叉树（simple）切分 → 3D Tiles 1.0 `.pnts` + tileset.json：
- 根 ENU 原点 = 所有点经纬度/高程均值；`enuRoot=true` 时 tileset 根 transform = ENU→ECEF，
  点位置为根 ENU 局部坐标；`enuRoot=false` 时直接用 ECEF 坐标（无 transform）。
- 每叶节点 `POINTS_LENGTH ≤ maxPointCount`（根层可超限时继续细分，直到 `maxZoom` 深度上限）。
- `saveColor=true` 输出 RGB（uint8）；`fields` 列表写入 BatchTable（LAS 维度名或 CSV 列名）。
- 每个 `.pnts`：28 字节头 + featureTable JSON/BIN（POSITION/RGB/RTC_CENTER）+ batchTable JSON。
- 缓存（`cach.sqlite.path`）：导入阶段把点列按源写入 sqlite（skipImport 续跑时直接读取）。
- 首期降级（如实标注）：`method="s2"` 未实现（按 simple 处理并告警）；Draco 点云压缩未实现。
"""
from __future__ import annotations

import json
import sqlite3
import struct
from pathlib import Path

import numpy as np

from ..gltf import box_json, bbox_diag, enu_transform, ecef_to_enu, lonlat_to_ecef
from ..readers import _LAS_CLASS_NAMES, read_points_auto
from ..storage import create_storage

_COORD_KEYS = {"x", "y", "z", "lon", "lat", "longitude", "latitude", "height",
               "elevation", "altitude", "h", "easting", "northing", "r", "g", "b",
               "red", "green", "blue"}


def _to_lonlat(x, y, z, edit: dict, log):
    """按 edit.srs / srsorigin 把输入坐标转到 WGS84 经纬度。"""
    origin = edit.get("srsorigin") or "0,0,0"
    if isinstance(origin, str):
        parts = [float(p) for p in origin.split(",")]
        ox, oy, oz = (parts + [0.0, 0.0, 0.0])[:3]
    else:
        ox, oy, oz = 0.0, 0.0, 0.0
    x = np.asarray(x, dtype=np.float64) + ox
    y = np.asarray(y, dtype=np.float64) + oy
    z = np.asarray(z, dtype=np.float64) + oz
    srs = (edit.get("srs") or "").strip()
    if not srs or srs.upper() in ("EPSG:4326", "4326", "WGS84", "CRS:84"):
        return x, y, z
    if srs.upper().startswith("ENU:"):
        parts = [float(p) for p in srs.split(":", 1)[1].split(",")]
        lat0, lon0 = parts[0], parts[1]
        h0 = parts[2] if len(parts) > 2 else 0.0
        from pyproj import Geod
        geod = Geod(ellps="WGS84")
        lon, lat, _ = geod.fwd(np.full(x.shape, lon0), np.full(y.shape, lat0),
                               np.degrees(np.arctan2(x, y)), np.hypot(x, y))
        return np.asarray(lon), np.asarray(lat), z + h0
    try:
        from pyproj import Transformer
        tr = Transformer.from_crs(srs, "EPSG:4326", always_xy=True)
        lon, lat = tr.transform(x, y)
        return np.asarray(lon, dtype=np.float64), np.asarray(lat, dtype=np.float64), z
    except Exception as e:  # noqa: BLE001
        log(f"pdtile: srs {srs!r} transform failed ({e}), treat as lon/lat")
        return x, y, z


def _field_values(fields: list, columns: dict, n: int) -> dict:
    """按 fields 提取 BatchTable 列。"""
    bt = {}
    for f in fields or []:
        key = _LAS_CLASS_NAMES.get(f, f)
        if key in columns:
            arr = columns[key]
        else:
            match = next((k for k in columns if k.lower() == str(f).lower()
                          or k.lower() == key.lower()), None)
            if match is None:
                continue
            arr = columns[match]
        if isinstance(arr, np.ndarray) and arr.dtype.kind in "fiu":
            vals = [float(v) if arr.dtype.kind == "f" else int(v) for v in arr[:n]]
        elif isinstance(arr, np.ndarray):
            vals = [str(v) for v in arr[:n]]
        else:
            vals = list(arr)[:n]
        bt[f] = vals
    return bt


def _build_pnts(positions_local, center_local, rgb, batch_json: dict) -> bytes:
    n = len(positions_local)
    pos = (np.asarray(positions_local, dtype=np.float64)
           - np.asarray(center_local, dtype=np.float64)).astype("<f4")
    ft = {"POINTS_LENGTH": n, "RTC_CENTER": [float(c) for c in center_local],
          "POSITION": {"byteOffset": 0}}
    ft_bin = pos.tobytes()
    if rgb is not None:
        ft["RGB"] = {"byteOffset": 12 * n}
        ft_bin += np.asarray(rgb, dtype=np.uint8).reshape(n, 3).tobytes()
    ft_bin += b"\x00" * ((-len(ft_bin)) % 8)
    ft_json = json.dumps(ft, separators=(",", ":")).encode("utf-8")
    ft_json += b" " * ((-len(ft_json)) % 8)
    bt_json = json.dumps(batch_json, separators=(",", ":")).encode("utf-8") if batch_json else b""
    bt_json += b" " * ((-len(bt_json)) % 8)
    total = 28 + len(ft_json) + len(ft_bin) + len(bt_json)
    head = struct.pack("<4s6I", b"pnts", 1, total, len(ft_json), len(ft_bin),
                       len(bt_json), 0)
    return head + ft_json + ft_bin + bt_json


def _save_cache(path: str, points: dict, log) -> bool:
    """把点列写入 sqlite 缓存（skipImport 续跑读取）。"""
    try:
        p = Path(path)
        p.parent.mkdir(parents=True, exist_ok=True)
        con = sqlite3.connect(str(p))
        con.execute("DROP TABLE IF EXISTS points")
        con.execute("CREATE TABLE points (name TEXT, type TEXT, data BLOB)")
        for k, v in points["columns"].items():
            if isinstance(v, np.ndarray) and v.dtype.kind in "fiu":
                con.execute("INSERT INTO points VALUES (?,?,?)",
                            (k, str(v.dtype), v.astype("<f8").tobytes()))
        if points.get("rgb") is not None:
            con.execute("INSERT INTO points VALUES (?,?,?)",
                        ("__rgb__", "uint8", np.asarray(points["rgb"], dtype=np.uint8).tobytes()))
        con.commit()
        con.close()
        return True
    except sqlite3.Error as e:
        log(f"pdtile: cache write failed: {e}")
        return False


def _load_cache(path: str, log):
    if not path or not Path(path).is_file():
        return None
    try:
        con = sqlite3.connect(path)
        rows = con.execute("SELECT name, type, data FROM points").fetchall()
        con.close()
    except sqlite3.Error as e:
        log(f"pdtile: cache read failed: {e}")
        return None
    cols, rgb = {}, None
    for name, typ, blob in rows:
        if name == "__rgb__":
            rgb = np.frombuffer(blob, dtype=np.uint8).reshape(-1, 3).copy()
        else:
            cols[name] = np.frombuffer(blob, dtype="<f8").copy()
    return {"columns": cols, "rgb": rgb}


def run(task: dict, log=print) -> bool:
    inputs = task.get("inputs") or []
    out = task.get("output") or {}
    if not out.get("path"):
        log("pdtile: output.path empty")
        return False
    method = (task.get("method") or "simple").lower()
    if method not in ("simple", "s2"):
        log(f"TileMethod::create failed: {method}")
        return False
    if method == "s2":
        log("pdtile: method s2 not implemented, falling back to simple quadtree")
    max_pts = int(task.get("maxPointCount") or 1000000)
    max_zoom = int(task.get("maxZoom") or 20)
    save_color = bool(task.get("saveColor", True))
    fields = task.get("fields") or []
    enu_root = bool(task.get("enuRoot", True))
    skip_import = bool(task.get("skipImport", False))
    cach_path = ((task.get("cach") or {}).get("sqlite") or {}).get("path") or ""
    draco = task.get("draco") or {}
    if draco.get("dracoCompression"):
        log("pdtile: draco compression not implemented, writing uncompressed pnts")

    # ---- 导入（或从缓存续跑）----
    points = None
    if skip_import and cach_path:
        points = _load_cache(cach_path, log)
        if points is None:
            log("pdtile: skipImport cache not found, importing inputs")
    if points is None:
        xs, ys, zs, rgbs, cols_acc = [], [], [], [], {}
        for item in inputs:
            edit = item.get("edit") or {}
            files = item.get("files") or ([item["file"]] if item.get("file") else [])
            for f in files:
                try:
                    r = read_points_auto(f)
                except (ValueError, OSError) as e:
                    log(f"pdtile: read {f} failed: {e}")
                    return False
                lon, lat, h = _to_lonlat(r["x"], r["y"], r["z"], edit, log)
                xs.append(lon); ys.append(lat); zs.append(h)
                rgbs.append(r.get("rgb"))
                for k, v in r["columns"].items():
                    if k.lower() in _COORD_KEYS:
                        continue
                    cols_acc.setdefault(k, []).append(v)
        if not xs:
            log("pdtile: no input points")
            return False
        lon = np.concatenate(xs); lat = np.concatenate(ys); h = np.concatenate(zs)
        rgb = None
        if all(r is not None for r in rgbs) and rgbs:
            rgb = np.concatenate(rgbs, axis=0)
        columns = {"lon": lon, "lat": lat, "height": h}
        for k, vs in cols_acc.items():
            if isinstance(vs[0], np.ndarray):
                columns[k] = np.concatenate(vs)
            else:
                columns[k] = [x for v in vs for x in v]
        points = {"columns": columns, "rgb": rgb}
        if cach_path:
            _save_cache(cach_path, points, log)
    else:
        lon = points["columns"]["lon"]; lat = points["columns"]["lat"]; h = points["columns"]["height"]
        rgb = points["rgb"]

    n = len(lon)
    if n == 0:
        log("pdtile: no points")
        return False
    # ---- 坐标：根 ENU（或 ECEF）----
    if enu_root:
        olon, olat, oh = float(lon.mean()), float(lat.mean()), float(h.mean())
        transform, R, P0 = enu_transform(olon, olat, oh)
        local = ecef_to_enu(lonlat_to_ecef(lon, lat, h), R, P0)
    else:
        transform = None
        local = lonlat_to_ecef(lon, lat, h)
    if save_color and rgb is None:
        rgb = None  # 无颜色源：不写 RGB
    bt = _field_values(fields, points["columns"], n)

    try:
        storage = create_storage(out, log=log)
    except (RuntimeError, NotImplementedError) as e:
        log(f"init storage failed: {e}")
        return False

    # ---- 四叉树切分 ----
    nodes = []  # 每个 node: dict(uri, box, ge, children)
    counter = [0]

    def build(idx: np.ndarray, depth: int):
        pts = local[idx]
        mn, mx = pts.min(axis=0), pts.max(axis=0)
        box = box_json(mn, mx)
        ge = bbox_diag(mn, mx) * 0.5
        if len(idx) <= max_pts or depth >= max_zoom:
            uri = f"content/{counter[0]}.pnts"
            counter[0] += 1
            center = (mn + mx) * 0.5
            sub_rgb = rgb[idx] if rgb is not None else None
            sub_bt = {k: [v[i] for i in idx] for k, v in bt.items()}
            data = _build_pnts(pts, center, sub_rgb, sub_bt)
            if not storage.save_file(uri, data, "pnts"):
                raise RuntimeError(f"pnts save failed: {uri}")
            return {"boundingVolume": {"box": box}, "geometricError": 0.0,
                    "refine": "REPLACE", "content": {"uri": uri}}
        cx, cy = (mn[0] + mx[0]) * 0.5, (mn[1] + mx[1]) * 0.5
        children = []
        for qx, qy in ((0, 0), (1, 0), (0, 1), (1, 1)):
            mask = ((pts[:, 0] >= cx) == bool(qx)) & ((pts[:, 1] >= cy) == bool(qy))
            sub = idx[mask]
            if len(sub) == 0:
                continue
            children.append(build(sub, depth + 1))
        return {"boundingVolume": {"box": box}, "geometricError": ge,
                "refine": "REPLACE", "children": children}

    try:
        root = build(np.arange(n), 0)
    except RuntimeError as e:
        log(str(e))
        return False
    if transform is not None:
        root["transform"] = transform
    ts = {
        "asset": {"version": "1.0", "generatetool": "pdtile@www.cesiumlab.com"},
        "geometricError": root["geometricError"],
        "root": root,
    }
    ok = storage.save_file("tileset.json", json.dumps(ts, indent=1).encode("utf-8"), "json")
    log(f"pdtile: {n} points -> {counter[0]} pnts tiles")
    return ok

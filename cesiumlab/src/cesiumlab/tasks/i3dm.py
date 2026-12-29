"""i3dm 实例模型切片（对照 specs/09）。

点数据（CSV/SHP，lon/lat[/height] + 属性）+ 单个模型 glb → 3D Tiles `.i3dm`：
- 每点一个实例；heading/scale/height/xOffset/yOffset/zOffset 支持 [min,max] 随机
  （确定性 seed，默认 0）或按属性字段（field）取值。
- 根 ENU 原点 = 所有实例经纬度/高程均值；tileset 根 transform = ENU→ECEF 列主序 4×4。
- 实例位置：经度/纬度/高程(+height+zOffset) → ECEF → 根 ENU 局部坐标 + (xOffset,yOffset)。
- 朝向：EAST_NORTH_UP=true，NORMAL_UP=(0,0,1)，NORMAL_RIGHT=(cos h, -sin h, 0)。
- `.i3dm` 32 字节头 + featureTable JSON/BIN（POSITION/SCALE/NORMAL_UP/NORMAL_RIGHT）
  + batchTable JSON（点属性列）+ 内嵌 glb（gltfFormat=1）。
- terrains：可选高程修正（同 specs/03 SampleTerrain 源结构，DEM 栅格）。
"""
from __future__ import annotations

import json
import struct
from pathlib import Path

import numpy as np

from ..gltf import box_json, enu_transform, ecef_to_enu, lonlat_to_ecef
from ..readers import read_points_auto
from ..storage import create_storage
from .heightmap import _build_sources

_COORD_KEYS = {"x", "y", "z", "lon", "lat", "longitude", "latitude", "height",
               "elevation", "altitude", "h", "easting", "northing"}


def _param(spec, columns: dict, n: int, default: float, rng, name: str, log) -> np.ndarray:
    """解析 min/max/field 参数 → 长度 n 的 float64 数组。"""
    if spec is None:
        return np.full(n, float(default))
    if isinstance(spec, (int, float)):
        return np.full(n, float(spec))
    field = (spec.get("field") or "").strip()
    if field:
        if field in columns:
            try:
                return np.asarray(columns[field], dtype=np.float64)[:n]
            except (TypeError, ValueError):
                log(f"i3dm: field {field!r} not numeric, fallback to min/max")
        else:
            log(f"i3dm: field {field!r} not found in input, fallback to min/max")
    lo = float(spec.get("min", default))
    hi = float(spec.get("max", lo))
    if hi == lo:
        return np.full(n, lo)
    if hi < lo:
        lo, hi = hi, lo
    return rng.uniform(lo, hi, size=n)


def _batch_table(columns: dict, n: int) -> dict:
    bt = {}
    for k, v in columns.items():
        if k.lower() in _COORD_KEYS:
            continue
        if isinstance(v, np.ndarray):
            if v.dtype.kind in "fiu":
                bt[k] = [float(x) if v.dtype.kind == "f" else int(x) for x in v[:n]]
            else:
                bt[k] = [str(x) for x in v[:n]]
        elif isinstance(v, list):
            bt[k] = v[:n]
    return bt


def _build_i3dm(positions, scales, up, right, batch_json: dict, glb: bytes) -> bytes:
    n = len(positions)
    ft = {
        "INSTANCES_LENGTH": n,
        "EAST_NORTH_UP": True,
        "POSITION": {"byteOffset": 0},
        "SCALE": {"byteOffset": 12 * n},
        "NORMAL_UP": {"byteOffset": 16 * n},
        "NORMAL_RIGHT": {"byteOffset": 28 * n},
    }
    ft_json = json.dumps(ft, separators=(",", ":")).encode("utf-8")
    ft_json += b" " * ((-len(ft_json)) % 8)
    ft_bin = (np.asarray(positions, dtype="<f4").tobytes()
              + np.asarray(scales, dtype="<f4").tobytes()
              + np.asarray(up, dtype="<f4").tobytes()
              + np.asarray(right, dtype="<f4").tobytes())
    ft_bin += b"\x00" * ((-len(ft_bin)) % 8)
    bt_json = json.dumps(batch_json, separators=(",", ":")).encode("utf-8") if batch_json else b""
    bt_json += b" " * ((-len(bt_json)) % 8)
    total = 32 + len(ft_json) + len(ft_bin) + len(bt_json) + len(glb)
    head = struct.pack("<4s7I", b"i3dm", 1, total, len(ft_json), len(ft_bin),
                       len(bt_json), 0, 1)  # gltfFormat=1（glb）
    return head + ft_json + ft_bin + bt_json + glb


def run(task: dict, log=print) -> bool:
    inp = task.get("input") or {}
    file = inp.get("file")
    if not file or not Path(file).is_file():
        log(f"i3dm: input file not found: {file}")
        return False
    model_path = (task.get("model") or {}).get("path")
    if not model_path or not Path(model_path).is_file():
        log("model config failed")
        return False
    out = task.get("output") or {}
    if not out.get("path"):
        log("i3dm: output.path empty")
        return False
    glb = Path(model_path).read_bytes()
    if glb[:4] != b"glTF":
        log(f"model config failed: {model_path} is not a glb")
        return False
    try:
        pts = read_points_auto(file)
    except (ValueError, OSError) as e:
        log(f"i3dm: read points failed: {e}")
        return False
    lon = np.asarray(pts["x"], dtype=np.float64)
    lat = np.asarray(pts["y"], dtype=np.float64)
    h0 = np.asarray(pts["z"], dtype=np.float64)
    n = len(lon)
    if n == 0:
        log("i3dm: no points")
        return False
    # terrains 高程修正
    terrains = inp.get("terrains")
    if isinstance(terrains, list) and terrains:
        sources = _build_sources(terrains, log)
        if not sources:
            log('i3dm: task["terrains"] init failed')
            return False
        th = np.empty(n, dtype=np.float64)
        for i in range(n):
            hh = None
            for src in reversed(sources):
                hh = src.get_height(float(lon[i]), float(lat[i]))
                if hh is not None:
                    break
            th[i] = hh if hh is not None else h0[i]
        h0 = th
    rng = np.random.default_rng(int(task.get("seed", 0)))
    heading = _param(inp.get("heading"), pts["columns"], n, 0.0, rng, "heading", log)
    scale = _param(inp.get("scale"), pts["columns"], n, 1.0, rng, "scale", log)
    height = _param(inp.get("height"), pts["columns"], n, 0.0, rng, "height", log)
    xoff = _param(inp.get("xOffset"), pts["columns"], n, 0.0, rng, "xOffset", log)
    yoff = _param(inp.get("yOffset"), pts["columns"], n, 0.0, rng, "yOffset", log)
    zoff = _param(inp.get("zOffset"), pts["columns"], n, 0.0, rng, "zOffset", log)
    # 根 ENU 原点 = 均值
    olon, olat, oh = float(lon.mean()), float(lat.mean()), float(h0.mean())
    transform, R, P0 = enu_transform(olon, olat, oh)
    ecef = lonlat_to_ecef(lon, lat, h0 + height + zoff)
    local = ecef_to_enu(ecef, R, P0)
    local[:, 0] += xoff
    local[:, 1] += yoff
    hrad = np.radians(heading)
    up = np.tile(np.array([0.0, 0.0, 1.0]), (n, 1))
    right = np.column_stack([np.cos(hrad), -np.sin(hrad), np.zeros(n)])
    bt = _batch_table(pts["columns"], n)
    data = _build_i3dm(local, scale, up, right, bt, glb)
    try:
        storage = create_storage(out, log=log)
    except (RuntimeError, NotImplementedError) as e:
        log(f"init storage failed: {e}")
        return False
    mn, mx = local.min(axis=0), local.max(axis=0)
    ts = {
        "asset": {"version": "1.0", "generatetool": "i3dm@www.cesiumlab.com"},
        "geometricError": 0.0,
        "root": {
            "transform": transform,
            "boundingVolume": {"box": box_json(mn, mx)},
            "geometricError": 0.0,
            "refine": "ADD",
            "content": {"uri": "instances.i3dm"},
        },
    }
    ok = storage.save_file("instances.i3dm", data, "i3dm")
    ok = storage.save_file("tileset.json",
                           json.dumps(ts, indent=1).encode("utf-8"), "json") and ok
    log(f"save i3dm finished: {n} instances")
    return ok

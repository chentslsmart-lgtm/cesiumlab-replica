"""3dgs 3D 高斯泼溅切片（对照 specs/10）。

输入 3DGS `.ply`（binary_little_endian / ascii；属性 x,y,z,f_dc_0..2,opacity,
scale_0..2,rot_0..3）→ 3D Tiles 1.1 瓦片化 glb + tileset.json：
- 四叉树切分（XY 平面）：叶节点 splat 数 ≤ `maxPointCount`，深度 ≤ `maxZoom`。
- 每叶 glb：`KHR_gaussian_splatting` 扩展，primitive mode=POINTS，属性
  POSITION(VEC3)/_ROTATION(VEC4 xyzw)/_SCALE(VEC3)/_OPACITY(SCALAR)/COLOR_0(VEC4)。
- tileset.json：version "1.1"，extensionsUsed = ["3DTILES_content_gltf",
  "KHR_gaussian_splatting", "KHR_gaussian_splatting_compression_spz_2",
  "KHR_spz_gaussian_splats_compression"]；extensionsRequired = ["3DTILES_content_gltf",
  "KHR_gaussian_splatting"]（SPZ 压缩未实现，如实降级：`spz` 标志接受但输出未压缩属性）。
- 可选 `origin: {lon,lat,height}` → 根 transform = ENU→ECEF。
- 首期降级（如实标注）：SPZ 压缩未实现；COLMAP 目录输入 / metadata.xml 地理参考 /
  histogramParms 过滤 / task2 单 glb 模式未实现。
"""
from __future__ import annotations

import json
from pathlib import Path

import numpy as np

from ..gltf import FLOAT, Glb, bbox_diag, box_json, enu_transform
from ..readers import read_ply_gaussians
from ..storage import create_storage

_GENERATOR = "XbsjGSTiler@www.cesiumlab.com"
_EXT_USED = ["3DTILES_content_gltf", "KHR_gaussian_splatting",
             "KHR_gaussian_splatting_compression_spz_2",
             "KHR_spz_gaussian_splats_compression"]
_EXT_REQUIRED = ["3DTILES_content_gltf", "KHR_gaussian_splatting"]


def _splat_glb(pos, colors, opacity, scales, rotations) -> bytes:
    g = Glb(_GENERATOR)
    g.extensions_used = ["KHR_gaussian_splatting"]
    g.extensions_required = ["KHR_gaussian_splatting"]
    pos = np.asarray(pos, dtype=np.float32)
    n = len(pos)
    custom = {
        "_ROTATION": (np.asarray(rotations, dtype=np.float32), "VEC4", FLOAT),
        "_SCALE": (np.asarray(scales, dtype=np.float32), "VEC3", FLOAT),
        "_OPACITY": (np.asarray(opacity, dtype=np.float32).reshape(n, 1), "SCALAR", FLOAT),
        "COLOR_0": (np.column_stack([np.asarray(colors, dtype=np.float32),
                                     np.ones(n, dtype=np.float32)]), "VEC4", FLOAT),
    }
    prim = g.add_primitive(pos, indices=None, mode=0, custom=custom,
                           extra_extensions={"KHR_gaussian_splatting": {"kernel": "ellipse"}})
    mesh = g.add_mesh([prim])
    node = g.add_node(mesh=mesh)
    return g.build(scene_nodes=[node],
                   extensions={"KHR_gaussian_splatting": {"kernel": "ellipse"}})


def run(task: dict, log=print) -> bool:
    inputs = task.get("inputs") or []
    files = []
    for item in inputs:
        if isinstance(item, str):
            files.append(item)
        elif isinstance(item, dict):
            if item.get("files"):
                files.extend(item["files"])
            elif item.get("file"):
                files.append(item["file"])
    if not files:
        log("3dgs: no inputs")
        return False
    out = task.get("output") or {}
    if not out.get("path"):
        log("3dgs: output.path empty")
        return False
    max_pts = int(task.get("maxPointCount") or 20000)
    max_zoom = int(task.get("maxZoom") or 20)
    if task.get("spz", True):
        log("3dgs: spz compression not implemented, writing uncompressed KHR_gaussian_splatting glb")
    if task.get("histogramParms"):
        log("3dgs: histogramParms filter not implemented, ignored")

    all_pos, all_col, all_op, all_sc, all_rot = [], [], [], [], []
    for f in files:
        if not Path(f).is_file():
            log(f"3dgs: input not found: {f}")
            return False
        try:
            r = read_ply_gaussians(f)
        except (OSError, ValueError) as e:
            log(f"3dgs: read {f} failed: {e}")
            return False
        all_pos.append(r["positions"])
        all_col.append(r["colors"])
        all_op.append(r["opacity"])
        all_sc.append(r["scales"])
        all_rot.append(r["rotations"])
    pos = np.concatenate(all_pos, axis=0)
    col = np.concatenate(all_col, axis=0)
    op = np.concatenate(all_op, axis=0)
    sc = np.concatenate(all_sc, axis=0)
    rot = np.concatenate(all_rot, axis=0)
    n = len(pos)
    if n == 0:
        log("3dgs: has no gaussian splats!")
        return False

    try:
        storage = create_storage(out, log=log)
    except (RuntimeError, NotImplementedError) as e:
        log(f"init storage failed: {e}")
        return False

    counter = [0]

    def build(idx: np.ndarray, depth: int) -> dict:
        pts = pos[idx]
        mn, mx = pts.min(axis=0), pts.max(axis=0)
        box = box_json(mn, mx)
        ge = bbox_diag(mn, mx) * 0.5
        if len(idx) <= max_pts or depth >= max_zoom:
            uri = f"content{counter[0]}.glb"
            counter[0] += 1
            glb = _splat_glb(pos[idx], col[idx], op[idx], sc[idx], rot[idx])
            if not storage.save_file(uri, glb, "tile"):
                raise RuntimeError(f"3dgs: save content failed: {uri}")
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
    origin = task.get("origin")
    if isinstance(origin, dict) and "lon" in origin and "lat" in origin:
        root["transform"] = enu_transform(float(origin["lon"]), float(origin["lat"]),
                                          float(origin.get("height", 0.0)))[0]
    ts = {
        "asset": {"version": "1.1", "generatetool": _GENERATOR},
        "extensionsUsed": list(_EXT_USED),
        "extensionsRequired": list(_EXT_REQUIRED),
        "geometricError": root["geometricError"],
        "root": root,
    }
    ok = storage.save_file("tileset.json", json.dumps(ts, indent=1).encode("utf-8"), "json")
    log(f"3dgs: {n} splats -> {counter[0]} glb tiles; saved tileset.json")
    return ok

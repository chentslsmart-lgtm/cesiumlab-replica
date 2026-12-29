"""model 通用模型切片（对照 specs/07）。

输入 OBJ（单/多文件）→ 三条处理路径（`mode` 键，默认 `lod`）：
- `lod`：八叉树细分（OctreeProcessor 语义）→ 每叶节点一个 glb/b3dm + tileset 层级，
  geometricError 逐层递减（子 = 父 / 2，叶 = 0）；三角形按质心归属八叉象限，无丢失。
- `nolod`：单层合批（NoLod 语义）→ 根节点单内容（`nolod.cmptMaxSize`/`b3dmMaxSize` 接受）。
- `gltf`：直接 glTF 输出（GltfProcessor 语义）→ 单 `model.glb` + tileset.json。
- `output.outPutb3dm`（或 task.outPutb3dm）→ b3dm（28 字节头）包装，否则 glb。
- 可选 `origin: {lon,lat,height}` → tileset 根 transform = ENU→ECEF（否则本地坐标系）。
- 首期降级（如实标注）：仅 OBJ 输入（FBX/SKP/IFC/CLM/SHP/DATASMITH 导入插件未实现）；
  meshopt/Draco/纹理压缩未实现；属性 BatchTable 未实现。
"""
from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np

from ..gltf import Glb, b3dm_wrap, bbox_diag, box_json, enu_transform
from ..readers import read_obj
from ..storage import create_storage

_GENERATOR = "model2tiles@www.cesiumlab.com"


def _read_inputs(inputs) -> list[str]:
    files = []
    for item in inputs or []:
        if isinstance(item, str):
            files.append(item)
        elif isinstance(item, dict):
            if item.get("files"):
                files.extend(item["files"])
            elif item.get("file"):
                files.append(item["file"])
    return files


def _merge_meshes(meshes: list[dict]) -> dict:
    """合并多个 OBJ 网格（索引偏移）；贴图取首个非空。"""
    pos_list, nrm_list, uv_list, idx_list = [], [], [], []
    v_off = 0
    tex = None
    tex_name = None
    for m in meshes:
        pos = np.asarray(m["positions"], dtype=np.float64)
        pos_list.append(pos)
        n = m.get("normals")
        nrm_list.append(np.asarray(n, dtype=np.float64) if n is not None
                        else np.zeros_like(pos))
        u = m.get("uvs")
        uv_list.append(np.asarray(u, dtype=np.float64) if u is not None
                       else np.zeros((len(pos), 2)))
        idx_list.append(np.asarray(m["indices"], dtype=np.uint32) + v_off)
        v_off += len(pos)
        if tex is None and m.get("texture"):
            tex = m["texture"]
            tex_name = m.get("texture_name")
    return {"positions": np.concatenate(pos_list, axis=0),
            "normals": np.concatenate(nrm_list, axis=0),
            "uvs": np.concatenate(uv_list, axis=0),
            "indices": np.concatenate(idx_list, axis=0),
            "texture": tex, "texture_name": tex_name}


def _subset_glb(mesh: dict, tri_idx: np.ndarray, generator: str = _GENERATOR) -> bytes:
    """按三角形子集（tri_idx 指向 mesh["indices"] 的行）构建 GLB（重编号顶点）。"""
    tris = mesh["indices"][tri_idx]
    used, inv = np.unique(tris, return_inverse=True)
    remap = inv.reshape(tris.shape).astype(np.uint32)
    pos = mesh["positions"][used]
    nrm = mesh["normals"][used]
    uv = mesh["uvs"][used]
    g = Glb(generator)
    tex_idx = None
    if mesh.get("texture"):
        tex_idx = g.add_texture(mesh["texture"])
    mat = g.add_material(texture=tex_idx, double_sided=False)
    prim = g.add_primitive(pos, remap, nrm, uv, material=mat)
    m = g.add_mesh([prim])
    node = g.add_node(mesh=m)
    return g.build(scene_nodes=[node])


def _wrap(glb: bytes, b3dm: bool) -> bytes:
    return b3dm_wrap(glb) if b3dm else glb


def _octree(mesh: dict, max_depth: int, leaf_tris: int):
    """八叉树细分：返回根节点 dict（含 triangles 索引与 children）。"""
    pos = mesh["positions"]
    idx = mesh["indices"]
    cent = pos[idx].mean(axis=1)  # 三角形质心

    def build(tri: np.ndarray, depth: int):
        pts = pos[idx[tri].reshape(-1)]
        mn, mx = pts.min(axis=0), pts.max(axis=0)
        node = {"tris": tri, "mn": mn, "mx": mx, "depth": depth, "children": []}
        if len(tri) <= leaf_tris or depth >= max_depth:
            return node
        c = (mn + mx) * 0.5
        cc = cent[tri]
        octant = ((cc[:, 0] >= c[0]).astype(int)
                  + 2 * (cc[:, 1] >= c[1]).astype(int)
                  + 4 * (cc[:, 2] >= c[2]).astype(int))
        groups = [tri[octant == k] for k in range(8)]
        groups = [g for g in groups if len(g) > 0]
        if len(groups) <= 1:
            return node
        node["children"] = [build(g, depth + 1) for g in groups]
        return node

    return build(np.arange(len(idx)), 0)


def run(task: dict, log=print) -> bool:
    inputs = _read_inputs(task.get("inputs"))
    if not inputs:
        log("model: no inputs")
        return False
    out = task.get("output") or {}
    if not out.get("path"):
        log("model: output.path empty")
        return False
    mode = (task.get("mode") or ("gltf" if task.get("gltf") else "lod")).lower()
    if mode not in ("lod", "nolod", "gltf"):
        log(f"model: unknown mode {mode!r} (lod/nolod/gltf)")
        return False
    out_b3dm = bool(out.get("outPutb3dm", task.get("outPutb3dm", False)))
    ext = ".b3dm" if out_b3dm else ".glb"
    meshes = []
    for f in inputs:
        if not Path(f).is_file():
            log(f"model: input not found: {f}")
            return False
        try:
            meshes.append(read_obj(f))
        except (OSError, ValueError) as e:
            log(f"model: read {f} failed: {e}")
            return False
    mesh = _merge_meshes(meshes)
    n_tris = len(mesh["indices"])
    if n_tris == 0:
        log("model: input has no triangles")
        return False
    try:
        storage = create_storage(out, log=log)
    except (RuntimeError, NotImplementedError) as e:
        log(f"init storage failed: {e}")
        return False

    all_pts = mesh["positions"][mesh["indices"].reshape(-1)]
    mn, mx = all_pts.min(axis=0), all_pts.max(axis=0)
    root_box = box_json(mn, mx)
    root_diag = bbox_diag(mn, mx)
    root: dict = {"boundingVolume": {"box": root_box}, "geometricError": root_diag,
                  "refine": "REPLACE"}
    origin = task.get("origin")
    if isinstance(origin, dict) and "lon" in origin and "lat" in origin:
        root["transform"] = enu_transform(float(origin["lon"]), float(origin["lat"]),
                                          float(origin.get("height", 0.0)))[0]

    counter = [0]

    def write_content(tri: np.ndarray) -> str:
        uri = f"content{counter[0]}{ext}"
        counter[0] += 1
        glb = _subset_glb(mesh, tri)
        if not storage.save_file(uri, _wrap(glb, out_b3dm), "tile"):
            raise RuntimeError(f"model: save content failed: {uri}")
        return uri

    try:
        if mode in ("nolod", "gltf"):
            uri = "model.glb" if mode == "gltf" else f"content0{ext}"
            glb = _subset_glb(mesh, np.arange(n_tris))
            if mode == "gltf":
                # GltfProcessor：直接 glTF 输出（始终 glb）
                data = glb
            else:
                data = _wrap(glb, out_b3dm)
            storage.save_file(uri, data, "tile")
            root["geometricError"] = 0.0
            root["content"] = {"uri": uri}
            n_tiles = 1
        else:
            lod = task.get("lod") or {}
            max_depth = int(lod.get("maxDepth", task.get("maxDepth", 4)))
            leaf_tris = int(lod.get("leafSize", task.get("leafSize", 2000)))
            tree = _octree(mesh, max_depth, leaf_tris)
            n_tiles = 0

            def to_json(node: dict, ge: float) -> dict:
                nonlocal n_tiles
                mn_n, mx_n = node["mn"], node["mx"]
                obj = {"boundingVolume": {"box": box_json(mn_n, mx_n)},
                       "geometricError": 0.0 if not node["children"] else ge,
                       "refine": "REPLACE"}
                if not node["children"]:
                    obj["content"] = {"uri": write_content(node["tris"])}
                    n_tiles += 1
                else:
                    obj["children"] = [to_json(ch, ge * 0.5) for ch in node["children"]]
                return obj

            r = to_json(tree, root_diag)
            root.update(r)
            root["geometricError"] = root_diag
    except RuntimeError as e:
        log(str(e))
        return False
    ts = {"asset": {"version": "1.0", "generatetool": _GENERATOR},
          "geometricError": root["geometricError"], "root": root}
    ok = storage.save_file("tileset.json", json.dumps(ts, indent=1).encode("utf-8"), "json")
    log(f"model: mode={mode} tris={n_tris} tiles={n_tiles}")
    return ok

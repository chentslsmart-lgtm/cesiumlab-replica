"""osgb 倾斜模型切片（对照 specs/06）。

数据组织：`<input.path>/Data/<folder>/<folder>.obj`（+ .mtl/贴图）→ 每 folder 一个瓦片
（glb 或 b3dm）+ tileset.json：
- `in_srs`：`ENU:lat,lon`（本地 ENU 米，OBJ y-up → ENU (x,-z,y)）或 EPSG 串（经 pyproj 转经纬度）；
  `srsorigin` 为 ENU 偏移（east,north,up）。`towgs84` 非空仅告警忽略（对照 §4）。
- `outPutb3dm`：true → b3dm（28 字节头），false → glb；`reverseTriangle` 翻转三角形绕序。
- `mergeTop`：把全部子瓦片合并为顶层瓦片（root.content），子瓦片保留；`mergeTopMaxTextureSize` 记录。
- `enuPerTile`：每瓦片节点各自 ENU transform，内容坐标为瓦片局部坐标；否则共享根 transform。
- `cach.path` → `cache.db`（表 `[tiles](id, json, bin BLOB)`）；`recover=true` 从 cache.db 重建 tileset。
- `tileset.json`：`asset.generatetool = "osgb2tiles5@www.cesiumlab.com"`（specs/06 §6）。
- 首期降级（如实标注）：`.osgb` 二进制场景图不解析（几何输入用 OBJ/MTL）；Draco/KTX2 未实现。
"""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

import numpy as np

from ..gltf import (Glb, b3dm_wrap, bbox_diag, box_json, enu_transform,
                    ecef_to_enu, lonlat_to_ecef)
from ..readers import read_obj
from ..storage import create_storage

_GENERATOR = "osgb2tiles5@www.cesiumlab.com"
_CACHE_DDL = "CREATE TABLE if not exists [tiles] (id, json, bin BLOB)"


def _srs_origin(in_srs: str, srsorigin: str, log):
    """解析 in_srs + srsorigin → (mode, lon, lat, offset(e,n,u))。

    mode="enu"：本地 ENU 米（根 ENU 在 (lat,lon)）；mode="geo"：坐标为投影/经纬度。
    """
    off = np.zeros(3)
    if srsorigin:
        try:
            parts = [float(p) for p in str(srsorigin).split(",")]
            off = np.array((parts + [0.0, 0.0, 0.0])[:3])
        except ValueError:
            log(f"osgb: invalid srsorigin {srsorigin!r}, ignored")
    s = (in_srs or "").strip()
    if s.upper().startswith("ENU:"):
        try:
            parts = [float(p) for p in s.split(":", 1)[1].split(",")]
            lat, lon = parts[0], parts[1]
            return "enu", lon, lat, off
        except (ValueError, IndexError):
            log(f"osgb: invalid ENU srs {s!r}")
            return None
    return "geo", 0.0, 0.0, off


def _geo_coords(pos: np.ndarray, in_srs: str, log):
    """OBJ 坐标（投影/经纬度）→ (lon, lat, h)；失败返回 None。"""
    s = (in_srs or "").strip()
    try:
        if s.upper() in ("EPSG:4326", "4326", "WGS84", "CRS:84", ""):
            lon, lat = pos[:, 0], pos[:, 1]
        else:
            from pyproj import Transformer
            tr = Transformer.from_crs(s, "EPSG:4326", always_xy=True)
            lon, lat = tr.transform(pos[:, 0], pos[:, 1])
    except Exception as e:  # noqa: BLE001
        log(f"osgb: SpatialReference::create failed ({e})")
        return None
    return (np.asarray(lon, dtype=np.float64), np.asarray(lat, dtype=np.float64),
            np.asarray(pos[:, 2], dtype=np.float64))


def _obj_to_enu(mesh: dict, mode: str, in_srs: str, off, origin, log):
    """OBJ 顶点 → 根 ENU 局部坐标。返回 (local (N,3), transform, origin) 或 None。"""
    pos = np.asarray(mesh["positions"], dtype=np.float64)
    if len(pos) == 0:
        return None
    if mode == "enu":
        # OBJ y-up：east=x, north=-z, up=y
        local = np.column_stack([pos[:, 0], -pos[:, 2], pos[:, 1]]) + off
        olon, olat, oh = origin
        transform, _R, _P0 = enu_transform(olon, olat, oh)
        return local, transform, origin
    gc = _geo_coords(pos, in_srs, log)
    if gc is None:
        return None
    lon, lat, h = gc
    olon, olat, oh = origin
    transform, R, P0 = enu_transform(olon, olat, oh)
    local = ecef_to_enu(lonlat_to_ecef(lon, lat, h), R, P0) + off
    return local, transform, origin


def _texture_mime(name: str | None, data: bytes) -> str:
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if data[:2] == b"\xff\xd8":
        return "image/jpeg"
    return "image/png"


def _mesh_glb(mesh: dict, local: np.ndarray, generator: str = _GENERATOR) -> bytes:
    """mesh（uv/normal/indices）+ 局部坐标 → glb。"""
    g = Glb(generator)
    tex_idx = None
    if mesh.get("texture"):
        tex_idx = g.add_texture(mesh["texture"], _texture_mime(mesh.get("texture_name"),
                                                               mesh["texture"]))
    mat = g.add_material(texture=tex_idx, double_sided=False)
    prim = g.add_primitive(local, mesh.get("indices"), mesh.get("normals"), mesh.get("uvs"),
                           material=mat)
    m = g.add_mesh([prim])
    node = g.add_node(mesh=m)
    return g.build(scene_nodes=[node])


def _write_cache(db_path: str, tiles: list[dict], log) -> bool:
    try:
        p = Path(db_path)
        p.parent.mkdir(parents=True, exist_ok=True)
        con = sqlite3.connect(str(p))
        con.execute(_CACHE_DDL)
        con.execute("DELETE FROM tiles")
        for t in tiles:
            con.execute("INSERT INTO tiles (id, json, bin) VALUES (?,?,?)",
                        (t["id"], json.dumps({"box": t["box"], "geometricError": t["geometricError"],
                                              "transform": t.get("transform")}),
                         t["bin"]))
        con.commit()
        con.close()
        return True
    except sqlite3.Error as e:
        log(f"osgb: cache.db write failed: {e}")
        return False


def _read_cache(db_path: str, log):
    if not db_path or not Path(db_path).is_file():
        return None
    try:
        con = sqlite3.connect(db_path)
        rows = con.execute("SELECT id, json, bin FROM tiles").fetchall()
        con.close()
    except sqlite3.Error as e:
        log(f"osgb: cache.db read failed: {e}")
        return None
    out = []
    for tid, js, blob in rows:
        meta = json.loads(js) if js else {}
        out.append({"id": tid, "box": meta.get("box"), "geometricError": meta.get("geometricError", 0.0),
                    "bin": blob, "transform": meta.get("transform")})
    return out


def run(task: dict, log=print) -> bool:
    inp = task.get("input") or {}
    out = task.get("output") or {}
    if not out.get("path"):
        log("osgb: output.path empty")
        return False
    if (inp.get("towgs84") or "").strip():
        log("do not support towgs84")
    in_srs = inp.get("in_srs") or ""
    so = _srs_origin(in_srs, inp.get("srsorigin") or "", log)
    if so is None:
        log("SpatialReference::create failed")
        return False
    mode, olon, olat, off = so
    origin = (olon, olat, 0.0) if mode == "enu" else None
    reverse_tri = bool(task.get("reverseTriangle", False))
    out_b3dm = bool(task.get("outPutb3dm", False))
    merge_top = bool(task.get("mergeTop", False))
    enu_per_tile = bool(task.get("enuPerTile", False))
    recover = bool(task.get("recover", False))
    cach_path = (task.get("cach") or {}).get("path") or ""
    ext = ".b3dm" if out_b3dm else ".glb"
    try:
        storage = create_storage(out, log=log)
    except (RuntimeError, NotImplementedError) as e:
        log(f"init storage failed: {e}")
        return False

    tiles = []  # dict(id, uri, box, local positions, indices, mesh, center)
    root_transform = None
    if recover and cach_path:
        cached = _read_cache(cach_path, log)
        if cached is None:
            log("osgb: recover cache not found, falling back to normal run")
            recover = False
        else:
            for c in cached:
                storage.save_file(c["id"], c["bin"], "tile")
                t = {"uri": c["id"], "box": c["box"] or [0] * 12,
                     "geometricError": c["geometricError"]}
                if c.get("transform") is not None:
                    t["transform"] = c["transform"]
                    if root_transform is None:
                        root_transform = c["transform"]
                tiles.append(t)
            log(f"osgb: recovered {len(tiles)} tiles from cache.db")

    if not recover:
        root_path = Path(inp.get("path") or "")
        if not root_path.is_dir():
            log(f"osgb: input path not found: {root_path}")
            return False
        data_dir = root_path / "Data" if (root_path / "Data").is_dir() else root_path
        folders = sorted([p for p in data_dir.iterdir() if p.is_dir()])
        valid = []
        for folder in folders:
            obj = folder / f"{folder.name}.obj"
            if not obj.is_file():
                objs = sorted(folder.glob("*.obj"))
                obj = objs[0] if objs else None
            if obj is None:
                continue
            valid.append((folder, obj))
        log(f"init osgb folders count:{len(folders)},valid:{len(valid)}")
        if not valid:
            log("osgb.init(taskConfig) failed: no valid osgb folder")
            return False
        # 先读全部 OBJ；geo 模式用全部顶点均值统一根 ENU 原点
        meshes = []
        for folder, obj in valid:
            try:
                mesh = read_obj(str(obj))
            except (OSError, ValueError) as e:
                log(f"osg load file failed: {obj} ({e})")
                continue
            if len(mesh["positions"]) == 0:
                log(f"osg load file failed: {obj} (empty)")
                continue
            if reverse_tri and len(mesh["indices"]):
                mesh["indices"] = mesh["indices"][:, [0, 2, 1]]
            meshes.append((folder.name, mesh))
        if mode == "geo" and meshes:
            lons, lats, hs = [], [], []
            for _name, mesh in meshes:
                gc = _geo_coords(np.asarray(mesh["positions"], dtype=np.float64), in_srs, log)
                if gc is None:
                    log("SpatialReference::create failed")
                    return False
                lons.append(gc[0]); lats.append(gc[1]); hs.append(gc[2])
            origin = (float(np.concatenate(lons).mean()),
                      float(np.concatenate(lats).mean()),
                      float(np.concatenate(hs).mean()))
        raw = []
        for name, mesh in meshes:
            res = _obj_to_enu(mesh, mode, in_srs, off, origin, log)
            if res is None:
                log("SpatialReference::create failed")
                return False
            local, transform, origin = res
            raw.append((name, mesh, local, transform))
        if not raw:
            log("osgb.init(taskConfig) failed")
            return False
        root_transform = raw[0][3]
        for name, mesh, local, _t in raw:
            mn, mx = local.min(axis=0), local.max(axis=0)
            box = box_json(mn, mx)
            center = (mn + mx) * 0.5
            if enu_per_tile:
                # 内容坐标相对瓦片中心；瓦片节点 transform = [R | P0 + R·center]
                t_transform, _R, _P0 = enu_transform(olon, olat, 0.0)
                rel = local - center
                m = np.eye(4)
                m[:3, :3] = _R
                m[:3, 3] = _P0 + _R @ center
                t_transform = [float(m[r, c]) for c in range(4) for r in range(4)]
                glb = _mesh_glb(mesh, rel)
                content = b3dm_wrap(glb) if out_b3dm else glb
                uri = f"{name}{ext}"
                storage.save_file(uri, content, "tile")
                tiles.append({"uri": uri, "box": box, "geometricError": 0.0,
                              "mesh": mesh, "local": local, "center": center,
                              "transform": t_transform})
            else:
                glb = _mesh_glb(mesh, local)
                content = b3dm_wrap(glb) if out_b3dm else glb
                uri = f"{name}{ext}"
                storage.save_file(uri, content, "tile")
                tiles.append({"uri": uri, "box": box, "geometricError": 0.0,
                              "mesh": mesh, "local": local, "center": center,
                              "bin": content})
            log(f"osgb: tile {name} verts={len(mesh['positions'])} tris={len(mesh['indices'])}")

    if not tiles:
        log("osgb: no tiles")
        return False

    # ---- mergeTop：合并全部子瓦片为顶层内容 ----
    top_uri = None
    top_box = None
    if merge_top:
        all_local = np.concatenate([t["local"] for t in tiles if "local" in t], axis=0) \
            if all("local" in t for t in tiles) else None
        if all_local is not None:
            # 合并几何（保留各自索引偏移）
            pos_list, idx_list, nrm_list, uv_list = [], [], [], []
            v_off = 0
            for t in tiles:
                m = t["mesh"]
                pos_list.append(t["local"])
                idx_list.append(np.asarray(m["indices"], dtype=np.uint32) + v_off)
                nrm_list.append(m.get("normals"))
                uv_list.append(m.get("uvs"))
                v_off += len(t["local"])
            merged = {
                "positions": np.zeros((0, 3)),
                "indices": np.concatenate(idx_list, axis=0),
                "normals": np.concatenate(nrm_list, axis=0) if all(n is not None for n in nrm_list) else None,
                "uvs": np.concatenate(uv_list, axis=0) if all(u is not None for u in uv_list) else None,
                "texture": None,
                "texture_name": None,
            }
            glb = _mesh_glb(merged, all_local)
            content = b3dm_wrap(glb) if out_b3dm else glb
            top_uri = f"top{ext}"
            storage.save_file(top_uri, content, "tile")
            mn, mx = all_local.min(axis=0), all_local.max(axis=0)
            top_box = box_json(mn, mx)
            log(f"merge top finished: {len(tiles)} tiles -> top{ext}")
        else:
            log("osgb: mergeTop skipped (recovered tiles have no geometry)")

    # ---- cache.db ----
    if cach_path and not recover:
        cache_tiles = [{"id": t["uri"], "box": t["box"], "geometricError": 0.0,
                        "bin": t.get("bin") or b"", "transform": root_transform} for t in tiles]
        if _write_cache(cach_path, cache_tiles, log):
            log(f"osgb: cache.db written ({len(cache_tiles)} tiles)")

    # ---- tileset.json ----
    all_boxes = [t["box"] for t in tiles]
    root_box = top_box or all_boxes[0]
    if top_box is None:
        # 根 box 取所有子 box 的并集（轴对齐）
        mins, maxs = [], []
        for b in all_boxes:
            c = np.array(b[0:3])
            h = np.array([b[3], b[7], b[11]])
            mins.append(c - h)
            maxs.append(c + h)
        root_box = box_json(np.min(mins, axis=0), np.max(maxs, axis=0))
    children = []
    for t in tiles:
        node = {"boundingVolume": {"box": t["box"]}, "geometricError": 0.0,
                "content": {"uri": t["uri"]}}
        if "transform" in t:
            node["transform"] = t["transform"]
        children.append(node)
    if root_transform is None:
        root_transform = enu_transform(0.0, 0.0, 0.0)[0]
    root = {"transform": root_transform, "boundingVolume": {"box": root_box},
            "geometricError": bbox_diag([root_box[0] - root_box[3], root_box[1] - root_box[7],
                                         root_box[2] - root_box[11]],
                                        [root_box[0] + root_box[3], root_box[1] + root_box[7],
                                         root_box[2] + root_box[11]]),
            "refine": "ADD", "children": children}
    if top_uri:
        root["content"] = {"uri": top_uri}
    ts = {"asset": {"version": "1.0", "generatetool": _GENERATOR},
          "geometricError": root["geometricError"], "root": root}
    ok = storage.save_file("tileset.json", json.dumps(ts, indent=1).encode("utf-8"), "json")
    log("finished")
    return ok

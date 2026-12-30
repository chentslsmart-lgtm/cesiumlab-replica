"""imageandterrain 地形影像合并切片（对照 specs/04）。

地形 quantized-mesh 瓦片 → 带影像纹理的 glb/b3dm 3D Tiles：
- 根级别 = 从 terrain maxzoom 向下第一个「单瓦片覆盖数据范围」的级别（§2 步骤 5）。
- 中心 = (cx, cy, (minH+maxH)/2)，minH/maxH 扫根级瓦片 88 字节头 0x18/0x1c（§2 步骤 8）；
  所有顶点输出为以中心为原点的局部 ENU 坐标，tileset 根 transform = ENU→ECEF 矩阵。
- 顶点 (lon,lat,h) → ENU；UV = (u, 1-v) 归一化裁剪 [0,1]（§5 步骤 3）；裙边
  dup 顶点 z -= bboxX宽/32，每段 2 三角（§5 步骤 6）。
- 隐式瓦片（默认）：content{gid}/{level}_{x}_{y} 模板 + subtrees{gid}/…subtree
  （24 字节 "subt\\x01" 容器，§7/§8）；implicitTiling:false → 显式 children 树。
- 缺影像 → 白模（无纹理材质，§5 步骤 1）。
- 首期仅支持散列目录输入（terrain/image 任务自身输出）；.pak/sqlite 输入不支持。
- 无授权/auth 逻辑；3dtiles.b3dm 选项中 alphaMode/wrap/doubleSided 已复刻，纹理压缩
  （webp/ktx2/dxt/draco）首期不做，仅 jpgorpng（PNG 原样嵌入）。
"""
from __future__ import annotations

import gzip
import json
import math
import struct
from pathlib import Path

import numpy as np

from ..geo.tilescheme import Tile, TileScheme4326
from ..quantizedmesh import decode_terrain, to_ecef
from ..storage import create_storage
from ..storage.sqlite import gzip_decompress

_EXT_B3DM = ".b3dm"
_EXT_GLB = ".glb"


def _enu_rotation(lon: float, lat: float) -> np.ndarray:
    lam, phi = math.radians(lon), math.radians(lat)
    east = np.array([-math.sin(lam), math.cos(lam), 0.0])
    north = np.array([-math.sin(phi) * math.cos(lam),
                      -math.sin(phi) * math.sin(lam), math.cos(phi)])
    up = np.array([math.cos(phi) * math.cos(lam),
                   math.cos(phi) * math.sin(lam), math.sin(phi)])
    return np.column_stack([east, north, up])  # R: (e,n,u) → ECEF


def _make_transform(center):
    """返回 (glTF 列主序 4×4, (R, P0))；ENU 原点 = center。"""
    R = _enu_rotation(center[0], center[1])
    P0 = np.array(to_ecef(center[0], center[1], center[2]))
    m = np.eye(4)
    m[:3, :3] = R
    m[:3, 3] = P0
    col_major = [float(m[r, c]) for c in range(4) for r in range(4)]
    return col_major, (R, P0)


def _load_meta(root: Path, log):
    meta_path = root / "meta.json"
    if not meta_path.is_file():
        log(f"{meta_path} does not exist!")
        return None
    try:
        return json.loads(meta_path.read_text(encoding="utf-8"))
    except ValueError as e:
        log(f"meta.json invalid: {e}")
        return None


def _bounds_from_meta(meta: dict, path: str, log):
    """specs/04 §3 FUN_14001c630：proj 必须 4326。"""
    llb = meta.get("latLonBounds") or {}
    try:
        def _v(k):
            if k in llb:
                return llb[k]
            if k in meta:
                return meta[k]
            raise KeyError(k)
        b = {
            "west": float(_v("west")),
            "south": float(_v("south")),
            "east": float(_v("east")),
            "north": float(_v("north")),
            "minzoom": int(meta.get("minzoom", 0)),
            "maxzoom": int(meta.get("maxzoom", 0)),
            "ziped": bool(meta.get("ziped", False)),
        }
    except (KeyError, TypeError, ValueError) as e:
        log(f"{path} init failed! ({e})")
        return None
    if meta.get("proj") != 4326:
        log("不是经纬度投影!")
        return None
    return b


def _is_loose_dir(path: str) -> bool:
    """有扩展名 → sqlite/pak 模式（首期不支持）；无扩展名 → 散列目录。"""
    return Path(path).suffix == "" and Path(path).is_dir()


def _enumerate_terrain(root: Path, level: int, ziped: bool):
    """散列目录枚举 <root>/<level>/<x>/<y>.terrain（specs/04 §3）。"""
    out = []
    lvl = root / str(level)
    if not lvl.is_dir():
        return out
    for xp in sorted(lvl.iterdir(), key=lambda p: p.name):
        if not xp.is_dir():
            continue
        try:
            x = int(xp.name)
        except ValueError:
            continue
        for fp in sorted(xp.glob("*.terrain"), key=lambda p: p.name):
            try:
                y = int(fp.stem)
            except ValueError:
                continue
            blob = fp.read_bytes()
            if ziped and blob[:2] == b"\x1f\x8b":
                blob = gzip_decompress(blob)
            out.append((x, y, blob))
    return out


def _read_image_tile(image_root: Path, z: int, x: int, y: int, source_tms: bool,
                     ziped: bool) -> bytes | None:
    y_tms = y if source_tms else (1 << z) - 1 - y
    p = image_root / str(z) / str(x) / f"{y_tms}.png"
    if not p.is_file():
        return None
    blob = p.read_bytes()
    if ziped and blob[:2] == b"\x1f\x8b":
        blob = gzip_decompress(blob)
    return blob


def _tile_intersects(tb, bounds) -> bool:
    tw, te, ts, tn = tb
    return tw <= bounds["east"] and bounds["west"] <= te and \
        ts <= bounds["north"] and bounds["south"] <= tn


def _qm_min_max_h(blob: bytes):
    return struct.unpack_from("<2f", blob, 0x18)  # 88 字节头 0x18/0x1c


def _to_local(lons, lats, hs, R, P0):
    """(lon,lat,h) → ENU 局部坐标（向量化）。"""
    lam = np.radians(lons)
    phi = np.radians(lats)
    n = 6378137.0 / np.sqrt(1.0 - (2 - 1 / 298.257223563) * (1 / 298.257223563)
                            * np.sin(phi) ** 2)
    ecef = np.column_stack([
        (n + hs) * np.cos(phi) * np.cos(lam),
        (n + hs) * np.cos(phi) * np.sin(lam),
        (n * (1 - (2 - 1 / 298.257223563) * (1 / 298.257223563)) + hs) * np.sin(phi),
    ])
    return (ecef - P0) @ R  # = R^T @ (ecef-P0)


def _build_glb(positions, uvs, indices, png: bytes | None, center,
               alpha_mode="MASK", double_sided=False):
    """最小合法 glTF 2.0 GLB（POSITION/TEXCOORD_0/indices + 可选 PNG 纹理）。

    3D Tiles 1.1 的 glTF 内容按 Y-up 解释，Cesium 会乘 Axis.Y_UP_TO_Z_UP
    ((x,y,z)→(x,-z,y)) 转回 Z-up ENU；因此这里先做逆变换 Z_UP_TO_Y_UP：
    (x,y,z)→(x,z,-y)，否则铺开的地形片会被旋转 90° 成竖直薄片（浏览器走查发现）。
    """
    def z_up_to_y_up(v):
        v = np.asarray(v, dtype=np.float64)
        return np.stack([v[..., 0], v[..., 2], -v[..., 1]], axis=-1)

    pos = z_up_to_y_up(positions).astype(np.float32)
    tr = z_up_to_y_up(center).tolist()
    uv = np.asarray(uvs, dtype=np.float32)
    idx = np.asarray(indices, dtype=np.uint32)
    chunks = []
    views = []
    off = 0

    def add(data: bytes) -> int:
        nonlocal off
        pad = (-len(data)) % 4
        chunks.append(data + b"\x00" * pad)
        views.append({"buffer": 0, "byteOffset": off, "byteLength": len(data)})
        off += len(data) + pad
        return len(views) - 1

    v_pos = add(pos.tobytes())
    v_uv = add(uv.tobytes())
    v_idx = add(idx.tobytes())
    accessors = [
        {"bufferView": v_pos, "componentType": 5126, "count": len(pos),
         "type": "VEC3", "min": pos.min(axis=0).tolist(), "max": pos.max(axis=0).tolist()},
        {"bufferView": v_uv, "componentType": 5126, "count": len(uv), "type": "VEC2"},
        {"bufferView": v_idx, "componentType": 5125, "count": len(idx), "type": "SCALAR"},
    ]
    material = {"pbrMetallicRoughness": {"metallicFactor": 0.0},
                "alphaMode": alpha_mode, "doubleSided": bool(double_sided)}
    gltf = {
        "asset": {"version": "2.0", "generator": "demtotiles@www.cesiumlab.com"},
        "scene": 0, "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "translation": [float(c) for c in tr]}],
        "meshes": [{"primitives": [{"attributes": {"POSITION": 0, "TEXCOORD_0": 1},
                                    "indices": 2, "material": 0, "mode": 4}]}],
        "materials": [material],
        "accessors": accessors,
        "bufferViews": views,
        "buffers": [{"byteLength": off}],
    }
    if png:
        v_img = add(png)
        material["pbrMetallicRoughness"]["baseColorTexture"] = {"index": 0}
        gltf["textures"] = [{"source": 0, "sampler": 0}]
        gltf["images"] = [{"bufferView": v_img, "mimeType": "image/png"}]
        gltf["samplers"] = [{"wrapS": 0x812f, "wrapT": 0x812f}]
    json_bytes = json.dumps(gltf, separators=(",", ":")).encode("utf-8")
    json_pad = json_bytes + b" " * ((-len(json_bytes)) % 4)
    bin_data = b"".join(chunks)
    bin_pad = bin_data + b"\x00" * ((-len(bin_data)) % 4)
    total = 12 + 8 + len(json_pad) + (8 + len(bin_pad) if bin_pad else 0)
    out = struct.pack("<4sII", b"glTF", 2, total)
    out += struct.pack("<I4s", len(json_pad), b"JSON") + json_pad
    if bin_pad:
        out += struct.pack("<I4s", len(bin_pad), b"BIN\x00") + bin_pad
    return out


def _b3dm_wrap(glb: bytes) -> bytes:
    """28 字节头：magic+version 1+byteLength+4×0（specs/04 §5 步骤 8）。"""
    return struct.pack("<4s6I", b"b3dm", 1, len(glb) + 28, 0, 0, 0, 0) + glb


def _box_json(bbox) -> list:
    """center + halfAxes（轴对齐 → 三个半轴向量），12 数（specs/04 §7）。"""
    mn, mx = np.asarray(bbox[0], float), np.asarray(bbox[1], float)
    c = ((mn + mx) * 0.5)
    h = ((mx - mn) * 0.5)
    return [c[0], c[1], c[2], h[0], 0.0, 0.0, 0.0, h[1], 0.0, 0.0, 0.0, h[2]]


def _diag(bbox) -> float:
    mn, mx = np.asarray(bbox[0], float), np.asarray(bbox[1], float)
    d = mx - mn
    return float(math.sqrt(float(d @ d)))


def _pack_bits(bits) -> bytes:
    arr = bytearray((len(bits) + 7) // 8)
    for i, b in enumerate(bits):
        if b:
            arr[i >> 3] |= 1 << (i & 7)
    return bytes(arr)


def _morton2d(x: int, y: int) -> int:
    """Morton 编码（Cesium MortonOrder.encode2D：x 在偶数位、y 在奇数位）。

    隐式瓦片可用性位流按 Morton 序索引（tileIndex = 层偏移 + morton；childSubtreeIndex
    = morton），不是行主序 —— 见 Cesium ImplicitTileCoordinates.tileIndex / mortonIndex。
    """
    m = 0
    bit = 0
    while x or y:
        m |= ((x & 1) << (2 * bit)) | ((y & 1) << (2 * bit + 1))
        x >>= 1
        y >>= 1
        bit += 1
    return m


def _write_subtree(storage, gid: int, sroot, group_tiles: list, depth: int):
    """一个 .subtree 文件（specs/04 §8）：tile/content/childSubtree 可用性位流。"""
    Sz, Sx, Sy = sroot
    tile_bits = []
    content_bits = []
    for l in range(depth):
        width = 1 << l
        tb = [0] * (width * width)
        cb = [0] * (width * width)
        for t in group_tiles:
            lz = t["rz"] - Sz
            if lz != l:
                continue
            lx = t["rx"] - Sx * width
            ly = t["ry"] - Sy * width
            if not (0 <= lx < width and 0 <= ly < width):
                continue
            i = _morton2d(lx, ly)
            tb[i] = 1
            if t["created"]:
                cb[i] = 1
        tile_bits.extend(tb)
        content_bits.extend(cb)
    # childSubtreeAvailability：本 subtree 的下一组子树根（深度 Sz+depth），
    # 按 Morton 索引置位（位流 LSB-first，specs/04 §8）
    cw = 1 << depth
    child_bits = [0] * (cw * cw)
    for t in group_tiles:
        if t["rz"] == Sz + depth:
            lx = t["rx"] - Sx * cw
            ly = t["ry"] - Sy * cw
            if 0 <= lx < cw and 0 <= ly < cw:
                child_bits[_morton2d(lx, ly)] = 1

    bin_parts = []
    views = []

    def add_stream(bits) -> dict:
        total = len(bits)
        cnt = sum(bits)
        if cnt == 0:
            return {"constant": 0}
        if cnt == total:
            return {"constant": 1}
        data = _pack_bits(bits)
        views.append({"buffer": 0, "byteOffset": len(b"".join(bin_parts)),
                      "byteLength": len(data)})
        bin_parts.append(data)
        return {"bitstream": len(views) - 1, "availableCount": cnt}

    tile_obj = add_stream(tile_bits)
    content_obj = add_stream(content_bits)
    child_obj = add_stream(child_bits)
    binary = b"".join(bin_parts)
    doc = {
        "buffers": [{"byteLength": len(binary)}],
        "bufferViews": views,
        "tileAvailability": tile_obj,
        "contentAvailability": [content_obj],
        "childSubtreeAvailability": child_obj,
    }
    json_bytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
    json_pad = json_bytes + b" " * ((-len(json_bytes)) % 8)
    header = struct.pack("<4sIQQ", b"subt", 1, len(json_pad), len(binary))
    storage.save_file(f"subtrees{gid}/{Sz}_{Sx}_{Sy}.subtree",
                      header + json_pad + binary, "subtree")


def _collect_explicit_children(group_tiles, root_tile, ext, gid):
    """显式树（implicitTiling:false）：递归 childTiles（specs/04 §7）。"""
    by_parent = {}
    for t in group_tiles:
        if t["rz"] > 0:
            by_parent.setdefault((t["rz"] - 1, t["rx"] >> 1, t["ry"] >> 1), []).append(t)
    out = []

    def node_of(t):
        ge = _diag(t["bbox"]) / 32.0
        node = {
            "boundingVolume": {"box": _box_json(t["bbox"])},
            "geometricError": ge,
            "refine": "REPLACE",
            "content": {"uri": f"content{gid}/{t['rz']}_{t['rx']}_{t['ry']}{ext}"},
        }
        kids = sorted(by_parent.get((t["rz"], t["rx"], t["ry"]), []),
                      key=lambda k: (k["rx"], k["ry"]))
        if kids:
            node["children"] = [node_of(k) for k in kids]
        return node

    return node_of(root_tile)


def run(task: dict, log=print) -> bool:
    terrain_path = task.get("terrain")
    image_path = task.get("image")
    if not terrain_path or not image_path:
        log("task config failed: terrain/image required")
        return False
    if not _is_loose_dir(str(terrain_path)) or not _is_loose_dir(str(image_path)):
        log("imageandterrain: only loose directory inputs supported in phase 1")
        return False
    terrain_root, image_root = Path(terrain_path), Path(image_path)

    t_meta = _load_meta(terrain_root, log)
    i_meta = _load_meta(image_root, log)
    if t_meta is None or i_meta is None:
        log(f"{terrain_path} init failed!")
        return False
    tb = _bounds_from_meta(t_meta, str(terrain_path), log)
    ib = _bounds_from_meta(i_meta, str(image_path), log)
    if tb is None or ib is None:
        return False
    source_tms = i_meta.get("tiletrans") == "tms"

    # tilescheme 默认注入（specs/04 §2 步骤 1）；tilesize 只影响分辨率不影响瓦片跨度
    scheme = TileScheme4326(tilesize=64, tmscompatible=True)

    # 根级别搜索（§2 步骤 5）
    cx = (tb["west"] + tb["east"]) * 0.5
    cy = (tb["south"] + tb["north"]) * 0.5
    w = tb["east"] - tb["west"]
    h = tb["north"] - tb["south"]
    root_level = None
    for z in range(tb["maxzoom"], tb["minzoom"] - 1, -1):
        t = scheme.local_to_tile(cx, cy, z)
        tw, te, ts, tn = scheme.tile_bounds(t)
        if w < te - tw or h < tn - ts:
            root_level = z
            break
    if root_level is None:
        log("数据范围不足以覆盖数据的最大级别")
        return False
    max_level = tb["maxzoom"]
    if "maxLevel" in task and task["maxLevel"] is not None:
        ml = int(task["maxLevel"])
        if root_level < ml < tb["maxzoom"]:
            max_level = ml
            log(f"采用用户设置的最大级别：{ml}")
        else:
            log(f"用户设置的最大级别：{ml}")

    out_put_b3dm = bool(task.get("outPutb3dm", False))
    implicit = bool(task.get("implicitTiling", True))
    # outputWihoutImage（官方拼写 Wihout）：缺影像时允许白模（缺省 true）
    task.get("outputWihoutImage", True)

    ext = _EXT_B3DM if out_put_b3dm else _EXT_GLB

    # 根级高度扫描（§2 步骤 8）：仅根级瓦片头 minH/maxH
    root_blobs = [(x, y, blob) for x, y, blob in
                  _enumerate_terrain(terrain_root, root_level, tb["ziped"])
                  if _tile_intersects(scheme.tile_bounds(
                      __import__("cesiumlab.geo.tilescheme",
                                 fromlist=["Tile"]).Tile(x, y, root_level)), tb)]
    if not root_blobs:
        log("minHeight:0,maxHeight:0")
        return False
    min_h = min(_qm_min_max_h(b)[0] for _, _, b in root_blobs)
    max_h = max(_qm_min_max_h(b)[1] for _, _, b in root_blobs)
    log(f"minHeight:{min_h},maxHeight:{max_h}")
    center = (cx, cy, (min_h + max_h) * 0.5)
    transform16, (R, P0) = _make_transform(center)

    out_ser = task.get("output") or {}
    storage = create_storage(out_ser, log=log)

    # 瓦片处理（§4/§5）
    tiles = {}  # (z,x,y) 绝对坐标 → info；info 内 rx/ry/rz 为子树相对坐标

    def process_tile(x, y, z, blob, gid, rx, ry, rz):
        tbounds = scheme.tile_bounds(Tile(x, y, z))
        png = _read_image_tile(image_root, z, x, y, source_tms, ib["ziped"])
        d = decode_terrain(blob)
        west, east, south, north = tbounds
        u = np.array(d["u"], dtype=np.float64)
        v = np.array(d["v"], dtype=np.float64)
        hq = np.array(d["h"], dtype=np.float64)
        lon = u / 32767.0 * (east - west) + west
        lat = v / 32767.0 * (north - south) + south
        hh = hq / 32767.0 * (d["maxH"] - d["minH"]) + d["minH"]
        local = _to_local(lon, lat, hh, R, P0)
        mn, mx = local.min(axis=0), local.max(axis=0)
        t_center = (mn + mx) * 0.5
        drop = float(mx[0] - mn[0]) * 0.03125
        uv = np.column_stack([(lon - west) / (east - west),
                              1.0 - (lat - south) / (north - south)]).clip(0.0, 1.0)
        all_idx = list(d["indices"])
        base_pos = local - t_center
        pos_parts = [base_pos]
        uv_parts = [uv]
        # 裙边：dup 顶点 z -= drop；west/east 按纬度排序，south/north 按经度排序；
        # 每段 2 个三角形（specs/04 §5 步骤 6）
        for name, key_arr in (("west", lat), ("south", lon),
                              ("east", lat), ("north", lon)):
            ids = sorted(d["edges"][name], key=lambda i: key_arr[i])
            base = len(base_pos) + sum(len(p) for p in pos_parts[1:])
            dup_pos = base_pos[ids] - np.array([0.0, 0.0, drop])
            pos_parts.append(dup_pos)
            uv_parts.append(uv[ids])
            for k in range(len(ids) - 1):
                a, b = base + k, base + k + 1
                oa, ob = ids[k], ids[k + 1]
                all_idx += [oa, a, ob, ob, a, b]
        pos = np.concatenate(pos_parts)
        uv_all = np.concatenate(uv_parts)
        glb = _build_glb(pos, uv_all, all_idx, png, t_center)
        data = _b3dm_wrap(glb) if out_put_b3dm else glb
        uri = f"content{gid}/{rz}_{rx}_{ry}{ext}"
        ok = storage.save_file(uri, data, "tile")
        info = {"gid": gid, "rx": rx, "ry": ry, "rz": rz, "created": bool(ok),
                "bbox": (mn, mx)}
        tiles[(z, x, y)] = info
        return ok

    gid = 0
    root_keys = []
    for x, y, blob in root_blobs:
        if process_tile(x, y, root_level, blob, gid, 0, 0, 0):
            root_keys.append((root_level, x, y))
        gid += 1  # 每个根瓦片一个组（groupId=running counter）
    if not root_keys:
        log("imageandterrain: no root tiles created")
        return False

    # 子级别（§4.2）
    for lv in range(root_level + 1, max_level + 1):
        for x, y, blob in _enumerate_terrain(terrain_root, lv, tb["ziped"]):
            parent = (lv - 1, x >> 1, y >> 1)
            if parent not in tiles:
                log(f"level:{lv},x:{x},y:{y} can not find valid parent tile")
                continue
            p = tiles[parent]
            process_tile(x, y, lv, blob, p["gid"],
                         2 * p["rx"] + (x & 1), 2 * p["ry"] + (y & 1), p["rz"] + 1)

    # 汇总每组的瓦片与深度
    groups = {}
    for info in tiles.values():
        groups.setdefault(info["gid"], []).append(info)

    def group_max_depth(gtiles):
        return max(t["rz"] for t in gtiles)

    # tileset.json（§7）
    root_bboxes = [tiles[k]["bbox"] for k in root_keys]
    g_mn = np.min([b[0] for b in root_bboxes], axis=0)
    g_mx = np.max([b[1] for b in root_bboxes], axis=0)
    asset = {"version": "1.0" if out_put_b3dm else "1.1",
             "generatetool": "demtotiles@www.cesiumlab.com"}
    if not out_put_b3dm:
        asset["extensionsUsed"] = ["3DTILES_content_gltf"]
        asset["extensionsRequired"] = ["3DTILES_content_gltf"]
    tileset = {
        "asset": asset,
        "geometricError": _diag((g_mn, g_mx)),
        "root": {
            "boundingVolume": {"box": _box_json((g_mn, g_mx))},
            "geometricError": _diag((g_mn, g_mx)),
            "refine": "REPLACE",
            "transform": transform16,
            "children": [],
        },
    }
    for key in root_keys:
        info = tiles[key]
        gid_i = info["gid"]
        gtiles = groups[gid_i]
        max_depth = group_max_depth(gtiles)
        depth = max(2, math.ceil((max_depth + 1) * 0.5))
        if implicit:
            node = {
                "boundingVolume": {"box": _box_json(info["bbox"])},
                "geometricError": _diag(info["bbox"]) / 32.0,
                "refine": "REPLACE",
                "content": {"uri": f"content{gid_i}/{{level}}_{{x}}_{{y}}{ext}"},
                "implicitTiling": {
                    "subdivisionScheme": "QUADTREE",
                    "availableLevels": max_depth + 1,
                    "subtreeLevels": depth,
                    "subtrees": {"uri": f"subtrees{gid_i}/{{level}}_{{x}}_{{y}}.subtree"},
                },
                "children": [],
            }
            # 子树根：深度 s = 0, depth, 2·depth, …；每个「有瓦片落入其 [s, s+depth) 范围」
            # 的子树根 (s, sx, sy) 写一个 <s>_<sx>_<sy>.subtree 文件（§8）
            s = 0
            while s <= max_depth:
                width = 1 << s
                for sx in range(width):
                    for sy in range(width):
                        exists = any(
                            s <= t["rz"] < s + depth
                            and (t["rx"] >> (t["rz"] - s)) == sx
                            and (t["ry"] >> (t["rz"] - s)) == sy
                            for t in gtiles)
                        if exists:
                            _write_subtree(storage, gid_i, (s, sx, sy), gtiles, depth)
                s += depth
        else:
            node = _collect_explicit_children(gtiles, info, ext, gid_i)
        tileset["root"]["children"].append(node)
    storage.save_file("tileset.json",
                      json.dumps(tileset, separators=(",", ":")).encode("utf-8"),
                      "json")
    log(f"minLevel:{root_level},maxLevel:{max_level},"
        f"rootTilesCount:{len(root_keys)}")
    return True

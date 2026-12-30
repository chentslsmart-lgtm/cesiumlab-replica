"""imageandterrain 测试（对照 specs/04；验收标准 #6）。

夹具：terrain（tilesize=65、tms、z0..z4）+ image（256、tms、z0..z4）→ 合并切片。
断言：tileset.json（implicit/explicit、transform、geometricError）、subtree 24 字节
容器与可用性位流、GLB/b3dm 头、纹理嵌入与白模回退、google 影像翻转。
"""
from __future__ import annotations

import json
import math
import shutil
import struct

import numpy as np
import pytest
import tifffile

from cesiumlab.tasks import run_task

RES = 0.05


def _write_dem(path, min_x=100.0, max_y=46.0, w=400, h=320):
    lon = min_x + (np.arange(w) + 0.5) * RES
    lat = max_y - (np.arange(h) + 0.5) * RES
    LON, LAT = np.meshgrid(lon, lat)
    data = ((LON - 100.0) * 20.0 + (LAT - 30.0) * 10.0).astype(np.float32)
    tifffile.imwrite(path, data, photometric="minisblack", extratags=[
        (33550, 12, 3, (RES, RES, 0.0), True),
        (33922, 12, 6, (0.0, 0.0, 0.0, min_x, max_y, 0.0), True),
        (34735, 3, 12, (1, 1, 0, 3, 1024, 0, 1, 2, 2048, 0, 1, 4326), True),
    ])


def _run_terrain_image(base, tiletrans="tms"):
    ter, img = base / "ter", base / "img"
    assert run_task({"type": "terrain",
                     "inputs": [{"files": [str(base / "dem.tif")], "maxzoom": 4}],
                     "outputs": [{"type": "terrain",
                                  "serialize": {"type": "file", "path": str(ter),
                                                "tiletrans": "tms"}}],
                     "tilescheme": {"type": "4326", "tilesize": 65,
                                    "tmscompatible": True}}, log=lambda *_: None)
    assert run_task({"type": "image",
                     "inputs": [{"files": [str(base / "img.tif")], "maxzoom": 4}],
                     "outputs": [{"type": "image",
                                  "serialize": {"type": "file", "path": str(img),
                                                "tiletrans": tiletrans}}],
                     "tilescheme": {"type": 4326, "tilesize": 256}},
                    log=lambda *_: None)
    return ter, img


@pytest.fixture(scope="module")
def implicit_out(tmp_path_factory):
    base = tmp_path_factory.mktemp("i3t_imp")
    _write_dem(base / "dem.tif")
    _write_dem(base / "img.tif")
    ter, img = _run_terrain_image(base)
    out = base / "out"
    assert run_task({"type": "imageandterrain", "terrain": str(ter), "image": str(img),
                     "output": {"type": "file", "path": str(out)}},
                    log=lambda *_: None)
    return out


@pytest.fixture(scope="module")
def explicit_out(tmp_path_factory):
    base = tmp_path_factory.mktemp("i3t_exp")
    _write_dem(base / "dem.tif")
    _write_dem(base / "img.tif")
    ter, img = _run_terrain_image(base)
    out = base / "out"
    assert run_task({"type": "imageandterrain", "terrain": str(ter), "image": str(img),
                     "output": {"type": "file", "path": str(out)},
                     "implicitTiling": False}, log=lambda *_: None)
    return out


@pytest.fixture(scope="module")
def b3dm_out(tmp_path_factory):
    base = tmp_path_factory.mktemp("i3t_b3dm")
    _write_dem(base / "dem.tif")
    _write_dem(base / "img.tif")
    ter, img = _run_terrain_image(base)
    out = base / "out"
    assert run_task({"type": "imageandterrain", "terrain": str(ter), "image": str(img),
                     "output": {"type": "file", "path": str(out)},
                     "outPutb3dm": True}, log=lambda *_: None)
    return out


def _parse_glb(path) -> dict:
    data = path.read_bytes()
    magic, ver, total = struct.unpack_from("<4sII", data, 0)
    assert magic == b"glTF" and ver == 2 and total == len(data)
    jlen, jtype = struct.unpack_from("<I4s", data, 12)
    assert jtype == b"JSON"
    return json.loads(data[20:20 + jlen].decode("utf-8"))


def _parse_subtree(path):
    data = path.read_bytes()
    magic, ver, jlen, blen = struct.unpack_from("<4sIQQ", data, 0)
    assert magic == b"subt" and ver == 1
    assert jlen % 8 == 0 and len(data) == 24 + jlen + blen
    doc = json.loads(data[24:24 + jlen].decode("utf-8"))
    return doc, data[24 + jlen:24 + jlen + blen]


def test_tileset_implicit_structure(implicit_out):
    ts = json.loads((implicit_out / "tileset.json").read_text())
    assert ts["asset"]["version"] == "1.1"
    assert ts["asset"]["generatetool"] == "demtotiles@www.cesiumlab.com"
    assert ts["asset"]["extensionsRequired"] == ["3DTILES_content_gltf"]
    # 根 transform：16 数列主序，旋转部分正交，平移 = 中心 ECEF
    t = ts["root"]["transform"]
    assert len(t) == 16
    R = np.array([[t[0], t[4], t[8]], [t[1], t[5], t[9]], [t[2], t[6], t[10]]])
    assert np.allclose(R @ R.T, np.eye(3), atol=1e-9)
    assert np.all(np.isfinite(t[12:15]))
    assert ts["root"]["refine"] == "REPLACE"
    assert len(ts["root"]["boundingVolume"]["box"]) == 12
    # 根级别 = z3（20°×16° 在 22.5° 跨度内）→ 4 个根瓦片，各为一个隐式组
    children = ts["root"]["children"]
    assert len(children) == 4
    for i, node in enumerate(children):
        assert node["refine"] == "REPLACE"
        assert node["content"]["uri"] == f"content{i}/{{level}}_{{x}}_{{y}}.glb"
        it = node["implicitTiling"]
        assert it["subdivisionScheme"] == "QUADTREE"
        assert it["availableLevels"] == 2       # 根级 + z4 子级
        assert it["subtreeLevels"] == 2
        assert it["subtrees"]["uri"] == f"subtrees{i}/{{level}}_{{x}}_{{y}}.subtree"
        assert node["geometricError"] > 0


def test_subtree_availability(implicit_out):
    """根子树：tileAvailability = 1 根 + 4 子 = 5（全可用 → constant:1 快捷路径，
    specs/04 §8）；content 全可用；无更深层子树。"""
    doc, binary = _parse_subtree(implicit_out / "subtrees0" / "0_0_0.subtree")
    assert len(binary) == doc["buffers"][0]["byteLength"]
    ta = doc["tileAvailability"]
    if "bitstream" in ta:  # 非全可用时走位流路径
        vw = doc["bufferViews"][ta["bitstream"]]
        bits = binary[vw["byteOffset"]:vw["byteOffset"] + vw["byteLength"]]
        cnt = sum((b >> i) & 1 for b in bits for i in range(8))
        assert cnt == ta["availableCount"] == 5  # 位流 LSB-first
    else:
        assert ta == {"constant": 1}  # 5/5 全可用 → 快捷路径
    assert doc["contentAvailability"] == [{"constant": 1}]
    assert doc["childSubtreeAvailability"] == {"constant": 0}
    # 四个组各有一个根子树文件
    for gid in range(4):
        assert (implicit_out / f"subtrees{gid}" / "0_0_0.subtree").is_file()


def test_glb_mesh_and_texture(implicit_out):
    gltf = _parse_glb(implicit_out / "content0" / "0_0_0.glb")
    prim = gltf["meshes"][0]["primitives"][0]
    assert prim["attributes"]["POSITION"] == 0
    assert prim["attributes"]["TEXCOORD_0"] == 1
    assert prim["mode"] == 4
    pos_acc = gltf["accessors"][0]
    # 66×66 顶点 + 4 边裙边 dup（各 66）
    assert pos_acc["count"] == 66 * 66 + 4 * 66
    idx_acc = gltf["accessors"][2]
    # 8450 三角 ×3 + 4 边 ×65 段 ×2 三角 ×3
    assert idx_acc["count"] == 8450 * 3 + 4 * 65 * 2 * 3
    assert idx_acc["componentType"] == 5125
    # 纹理：PNG 嵌入 bufferView，CLAMP_TO_EDGE 采样
    assert gltf["images"][0]["mimeType"] == "image/png"
    assert gltf["samplers"][0]["wrapS"] == 0x812F
    node = gltf["nodes"][0]
    assert len(node["translation"]) == 3
    assert "baseColorTexture" in gltf["materials"][0]["pbrMetallicRoughness"]
    # 裙边顶点：POSITION min.z 应低于地表（z −= bboxX/32）
    assert pos_acc["min"][2] < 0.0


def test_explicit_tree(explicit_out):
    ts = json.loads((explicit_out / "tileset.json").read_text())
    assert ts["asset"]["version"] == "1.1"
    children = ts["root"]["children"]
    assert len(children) == 4
    n0 = children[0]
    assert n0["content"]["uri"] == "content0/0_0_0.glb"
    assert "implicitTiling" not in n0
    # 子级：content uri 为子树相对坐标 1_x_y
    kid = n0["children"][0]
    assert kid["content"]["uri"].startswith("content0/1_")
    assert kid["refine"] == "REPLACE"
    assert kid["geometricError"] > 0
    assert not list(explicit_out.rglob("*.subtree"))


def test_b3dm_output(b3dm_out):
    ts = json.loads((b3dm_out / "tileset.json").read_text())
    assert ts["asset"]["version"] == "1.0"       # b3dm → 1.0，无 extensions
    assert "extensionsRequired" not in ts["asset"]
    files = sorted(str(p.relative_to(b3dm_out)) for p in b3dm_out.rglob("*.b3dm"))
    assert files and files[0].startswith("content0/0_0_0.b3dm")
    data = (b3dm_out / files[0]).read_bytes()
    magic, ver, byte_len, fj, fb, bj, bb = struct.unpack_from("<4s6I", data, 0)
    assert magic == b"b3dm" and ver == 1 and byte_len == len(data)
    assert (fj, fb, bj, bb) == (0, 0, 0, 0)
    glb = _parse_glb_path = data[28:]
    assert glb[:4] == b"glTF"


def test_white_model_without_image(tmp_path):
    """缺影像瓦片 → 白模（材质无纹理），其余瓦片仍带纹理。"""
    base = tmp_path
    _write_dem(base / "dem.tif")
    _write_dem(base / "img.tif")
    ter, img = _run_terrain_image(base)
    # 删除根瓦片 (12,5) 对应影像（gid0）
    (img / "3" / "12" / "5.png").unlink()
    out = base / "out"
    assert run_task({"type": "imageandterrain", "terrain": str(ter), "image": str(img),
                     "output": {"type": "file", "path": str(out)}},
                    log=lambda *_: None)
    white = _parse_glb(out / "content0" / "0_0_0.glb")
    assert "images" not in white and "textures" not in white
    assert "baseColorTexture" not in white["materials"][0]["pbrMetallicRoughness"]
    textured = _parse_glb(out / "content1" / "0_0_0.glb")
    assert "images" in textured


def test_google_image_flip(tmp_path):
    """影像为 google 翻转输出：sourceTms=false → y 翻转查找，纹理仍然命中。"""
    base = tmp_path
    _write_dem(base / "dem.tif")
    _write_dem(base / "img.tif")
    ter, img = _run_terrain_image(base, tiletrans="google")
    out = base / "out"
    assert run_task({"type": "imageandterrain", "terrain": str(ter), "image": str(img),
                     "output": {"type": "file", "path": str(out)}},
                    log=lambda *_: None)
    gltf = _parse_glb(out / "content0" / "0_0_0.glb")
    assert "images" in gltf  # 翻转查找成功 → 非白模


def test_non_4326_rejected(tmp_path):
    """影像 proj != 4326 → 不是经纬度投影 → 任务失败。"""
    base = tmp_path
    _write_dem(base / "dem.tif")
    _write_dem(base / "img.tif")
    ter, img = _run_terrain_image(base)
    meta = json.loads((img / "meta.json").read_text())
    meta["proj"] = 3857
    (img / "meta.json").write_text(json.dumps(meta))
    out = base / "out"
    assert not run_task({"type": "imageandterrain", "terrain": str(ter),
                         "image": str(img),
                         "output": {"type": "file", "path": str(out)}},
                        log=lambda *_: None)


def _bits_of(doc, binary, key):
    obj = doc[key]
    if "constant" in obj:
        return None, obj["constant"]
    vw = doc["bufferViews"][obj["bitstream"]]
    bits = binary[vw["byteOffset"]:vw["byteOffset"] + vw["byteLength"]]
    return [((b >> i) & 1) for b in bits for i in range(8)], obj.get("availableCount")


def test_implicit_child_subtrees(tmp_path):
    """maxLevel=5（相对深度 2）→ 根子树 childSubtreeAvailability 按 Morton 序指向
    level-2 子子树（Cesium getChildSubtreeIndex = morton(x,y)）；每个可用子子树一个
    2_<x>_<y>.subtree 文件，内含该瓦片可用位。"""
    from cesiumlab.tasks.imageandterrain import _morton2d
    base = tmp_path
    _write_dem(base / "dem.tif")
    _write_dem(base / "img.tif")
    ter, img = base / "ter", base / "img"
    assert run_task({"type": "terrain",
                     "inputs": [{"files": [str(base / "dem.tif")], "maxzoom": 5}],
                     "outputs": [{"type": "terrain",
                                  "serialize": {"type": "file", "path": str(ter),
                                                "tiletrans": "tms"}}],
                     "tilescheme": {"type": "4326", "tilesize": 65,
                                    "tmscompatible": True}}, log=lambda *_: None)
    assert run_task({"type": "image",
                     "inputs": [{"files": [str(base / "img.tif")], "maxzoom": 5}],
                     "outputs": [{"type": "image",
                                  "serialize": {"type": "file", "path": str(img),
                                                "tiletrans": "tms"}}],
                     "tilescheme": {"type": 4326, "tilesize": 256}},
                    log=lambda *_: None)
    out = base / "out"
    assert run_task({"type": "imageandterrain", "terrain": str(ter), "image": str(img),
                     "output": {"type": "file", "path": str(out)}},
                    log=lambda *_: None)
    ts = json.loads((out / "tileset.json").read_text())
    children = ts["root"]["children"]
    total_child_files = 0
    for gid, node in enumerate(children):
        it = node["implicitTiling"]
        assert it["availableLevels"] == 3 and it["subtreeLevels"] == 2
        root_doc, root_bin = _parse_subtree(out / f"subtrees{gid}" / "0_0_0.subtree")
        bits, cnt = _bits_of(root_doc, root_bin, "childSubtreeAvailability")
        assert bits is not None and cnt == sum(bits) and cnt > 0
        assert len(bits) == 16  # cw = 2^2
        level2_tiles = 0
        for idx, b in enumerate(bits):
            if not b:
                continue
            # 反查 Morton 索引 → (lx, ly)
            lx, ly = next((x, y) for x in range(4) for y in range(4)
                          if _morton2d(x, y) == idx)
            sub_path = out / f"subtrees{gid}" / f"2_{lx}_{ly}.subtree"
            assert sub_path.is_file(), sub_path
            total_child_files += 1
            doc, binary = _parse_subtree(sub_path)
            tb, c1 = _bits_of(doc, binary, "tileAvailability")
            assert (tb is None and c1 == 1) or (tb is not None and tb[0] == 1)
            ca = doc["contentAvailability"][0]
            if "constant" in ca:
                assert ca["constant"] == 1
            else:
                vw = doc["bufferViews"][ca["bitstream"]]
                assert binary[vw["byteOffset"]] & 1 == 1
            assert doc["childSubtreeAvailability"].get("constant") == 0
            assert (out / f"content{gid}" / f"2_{lx}_{ly}.glb").is_file()
            level2_tiles += 1
        assert level2_tiles == cnt
    # 子子树文件数与根子树位流置位数一致（无多余文件）
    root_doc, root_bin = _parse_subtree(out / "subtrees0" / "0_0_0.subtree")
    bits0, cnt0 = _bits_of(root_doc, root_bin, "childSubtreeAvailability")
    names = sorted(p.name for p in (out / "subtrees0").glob("2_*.subtree"))
    assert len(names) == cnt0
    assert total_child_files > 0


def test_glb_y_up_for_3dtiles(implicit_out):
    """Cesium 3D Tiles 1.1 对 glTF 内容应用 Y_UP_TO_Z_UP ((x,y,z)→(x,-z,y))；
    glb 顶点与 node.translation 必须预做逆变换 Z_UP_TO_Y_UP，否则铺开的地形片
    会旋转 90° 成竖直薄片（浏览器走查发现）。"""
    import struct as _st
    ts = json.loads((implicit_out / "tileset.json").read_text())
    root_m = np.array(ts["root"]["transform"]).reshape(4, 4).T
    p = implicit_out / "content0" / "0_0_0.glb"
    gltf = _parse_glb(p)
    # 读 BIN chunk
    b = p.read_bytes()
    jlen, _ = _st.unpack_from("<I4s", b, 12)
    off = 20 + jlen
    blen, _ = _st.unpack_from("<I4s", b, off)
    off += 8
    binb = b[off:off + blen]
    bv = gltf["bufferViews"][gltf["accessors"][0]["bufferView"]]
    pos = np.frombuffer(binb[bv["byteOffset"]:bv["byteOffset"] + bv["byteLength"]],
                        dtype="<f4").reshape(-1, 3)
    tr = np.array(gltf["nodes"][0]["translation"])
    # Cesium 的 Y_UP_TO_Z_UP 逆变换回 ENU Z-up
    enu = np.stack([pos[:, 0], -pos[:, 2], pos[:, 1]], axis=-1)
    enu_tr = np.array([tr[0], -tr[2], tr[1]])
    ecef = (root_m[:3, :3] @ (enu + enu_tr).T).T + root_m[:3, 3]
    # 转回 ENU Z-up 后，顶点均值应落在 tileset 根包围盒内（而非被旋转到竖直方向）
    box = ts["root"]["boundingVolume"]["box"]
    enu_from_ecef = (ecef - root_m[:3, 3]) @ root_m[:3, :3]
    center = np.array(box[:3])
    half = np.array([box[3], box[7], box[11]])
    assert (np.abs(enu_from_ecef.mean(axis=0) - center) <= half).all()
    # Z-up 后水平跨度远大于垂直跨度（地形片是铺开的，不是竖直薄片）
    span = enu.max(axis=0) - enu.min(axis=0)
    assert span[0] > 1e5 and span[1] > 1e5
    assert span[2] < span[0] * 0.5

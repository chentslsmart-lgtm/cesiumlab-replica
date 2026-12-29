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

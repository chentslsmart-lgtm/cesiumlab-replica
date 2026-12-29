"""osgb 倾斜模型切片测试（对照 specs/06；验收标准 #9）。"""
from __future__ import annotations

import json
import sqlite3

import numpy as np
import pytest

from cesiumlab.gltf import parse_glb, read_accessor
from cesiumlab.tasks import run_task


def _write_obj(folder, name, verts, faces, with_uv=True):
    folder.mkdir(parents=True, exist_ok=True)
    lines = []
    for v in verts:
        lines.append(f"v {v[0]} {v[1]} {v[2]}")
    if with_uv:
        for i in range(len(verts)):
            lines.append(f"vt {0.5 if i % 2 else 0.0} {0.5 if i >= 2 else 0.0}")
    for f in faces:
        if with_uv:
            lines.append("f " + " ".join(f"{i + 1}/{i + 1}" for i in f))
        else:
            lines.append("f " + " ".join(str(i + 1) for i in f))
    p = folder / f"{name}.obj"
    p.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return p


QUAD = [(0, 0, 0), (2, 0, 0), (2, 1, -2), (0, 1, -2)]
QUAD_FACES = [(0, 1, 2), (0, 2, 3)]
QUAD2 = [(10, 0, 0), (12, 0, 0), (12, 2, -2), (10, 2, -2)]


@pytest.fixture()
def osgb_data(tmp_path):
    data = tmp_path / "Data"
    _write_obj(data / "tileA", "tileA", QUAD, QUAD_FACES)
    _write_obj(data / "tileB", "tileB", QUAD2, QUAD_FACES)
    return tmp_path, data


def _base_task(data, out, **kw):
    t = {
        "type": "osgb",
        "input": {"path": str(data), "in_srs": "ENU:40.0,116.0", "srsorigin": "0,0,0"},
        "reverseTriangle": False, "fullTree": True, "tileNameType": "auto",
        "enuPerTile": False, "mergeTop": False, "outPutb3dm": False,
        "output": {"path": str(out), "type": "file"},
    }
    t.update(kw)
    return t


def _tile_content(out_dir, uri):
    raw = (out_dir / uri).read_bytes()
    if raw[:4] == b"b3dm":
        assert len(raw) == int.from_bytes(raw[8:12], "little")
        glb = raw[28:]
    else:
        glb = raw
    assert glb[:4] == b"glTF"
    return parse_glb(glb)


def test_osgb_basic_tiles_and_positions(osgb_data):
    tmp, data = osgb_data
    out = tmp / "out"
    assert run_task(_base_task(data, out), log=lambda *_: None)
    ts = json.loads((out / "tileset.json").read_text())
    assert ts["asset"]["generatetool"] == "osgb2tiles5@www.cesiumlab.com"
    assert len(ts["root"]["transform"]) == 16
    assert len(ts["root"]["boundingVolume"]["box"]) == 12
    kids = ts["root"]["children"]
    assert len(kids) == 2
    assert sorted(k["content"]["uri"] for k in kids) == ["tileA.glb", "tileB.glb"]
    # 顶点位置：OBJ (x,y,z) → ENU (x,-z,y)（srsorigin=0）
    glb = _tile_content(out, "tileA.glb")
    prim = glb["json"]["meshes"][0]["primitives"][0]
    pos = read_accessor(glb, prim["attributes"]["POSITION"]).astype(np.float64)
    exp = np.array([[v[0], -v[2], v[1]] for v in QUAD], dtype=np.float64)
    assert np.abs(pos - exp).max() <= 1e-3
    idx = read_accessor(glb, prim["indices"])
    assert idx.tolist() == [0, 1, 2, 0, 2, 3]
    assert "TEXCOORD_0" in prim["attributes"]  # 有 vt → uv 写入


def test_osgb_b3dm_and_reverse_triangle(osgb_data):
    tmp, data = osgb_data
    out = tmp / "out_b3dm"
    task = _base_task(data, out, outPutb3dm=True, reverseTriangle=True,
                      input={"path": str(data), "in_srs": "ENU:40.0,116.0",
                             "srsorigin": "100,200,5"})
    assert run_task(task, log=lambda *_: None)
    ts = json.loads((out / "tileset.json").read_text())
    uris = [k["content"]["uri"] for k in ts["root"]["children"]]
    assert all(u.endswith(".b3dm") for u in uris)
    raw = (out / uris[0]).read_bytes()
    assert raw[:4] == b"b3dm" and raw[4:8] == (1).to_bytes(4, "little")
    assert int.from_bytes(raw[8:12], "little") == len(raw)
    glb = parse_glb(raw[28:])
    prim = glb["json"]["meshes"][0]["primitives"][0]
    idx = read_accessor(glb, prim["indices"])
    # reverseTriangle 翻转绕序
    assert idx.tolist() == [0, 2, 1, 0, 3, 2]
    # srsorigin 偏移 (100,200,5) 加到 ENU
    pos = read_accessor(glb, prim["attributes"]["POSITION"]).astype(np.float64)
    assert np.allclose(pos[0], [100.0, 200.0, 5.0], atol=1e-3)


def test_osgb_merge_top(osgb_data):
    tmp, data = osgb_data
    out = tmp / "out_merge"
    assert run_task(_base_task(data, out, mergeTop=True), log=lambda *_: None)
    ts = json.loads((out / "tileset.json").read_text())
    root = ts["root"]
    assert root["content"]["uri"] == "top.glb"
    assert len(root["children"]) == 2
    glb = _tile_content(out, "top.glb")
    prim = glb["json"]["meshes"][0]["primitives"][0]
    pos = read_accessor(glb, prim["attributes"]["POSITION"])
    idx = read_accessor(glb, prim["indices"])
    assert len(pos) == 8  # 两个 4 顶点瓦片合并
    assert len(idx) == 12
    # 顶层顶点数 = 各子瓦片顶点数之和
    child_verts = 0
    for k in root["children"]:
        g = _tile_content(out, k["content"]["uri"])
        child_verts += g["json"]["accessors"][g["json"]["meshes"][0]["primitives"][0]["attributes"]["POSITION"]]["count"]
    assert len(pos) == child_verts


def test_osgb_cache_and_recover(osgb_data):
    tmp, data = osgb_data
    out = tmp / "out_cache"
    cache = tmp / "cach" / "cache.db"
    task = _base_task(data, out, cach={"path": str(cache)})
    assert run_task(task, log=lambda *_: None)
    assert cache.is_file()
    con = sqlite3.connect(str(cache))
    tables = [r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'")]
    assert "tiles" in tables
    ddl = con.execute("SELECT sql FROM sqlite_master WHERE name='tiles'").fetchone()[0]
    assert "id" in ddl and "json" in ddl and "bin BLOB" in ddl
    n_rows = con.execute("SELECT COUNT(*) FROM tiles").fetchone()[0]
    con.close()
    assert n_rows == 2
    # recover：输入目录不可用，仍能从 cache.db 重建 tileset
    out2 = tmp / "out_recover"
    task2 = _base_task(tmp / "nonexistent", out2, recover=True, cach={"path": str(cache)})
    assert run_task(task2, log=lambda *_: None)
    ts = json.loads((out2 / "tileset.json").read_text())
    assert len(ts["root"]["children"]) == 2
    assert all((out2 / k["content"]["uri"]).is_file() for k in ts["root"]["children"])


def test_osgb_enu_per_tile(osgb_data):
    tmp, data = osgb_data
    out = tmp / "out_enu"
    assert run_task(_base_task(data, out, enuPerTile=True), log=lambda *_: None)
    ts = json.loads((out / "tileset.json").read_text())
    for k in ts["root"]["children"]:
        assert len(k["transform"]) == 16
        g = _tile_content(out, k["content"]["uri"])
        prim = g["json"]["meshes"][0]["primitives"][0]
        pos = read_accessor(g, prim["attributes"]["POSITION"]).astype(np.float64)
        # 内容坐标为瓦片局部（相对瓦片中心）→ 绝对值应接近半尺寸
        assert np.abs(pos).max() <= 5.0


def test_osgb_no_valid_folder(tmp_path):
    (tmp_path / "Data").mkdir()
    logs = []
    task = _base_task(tmp_path / "Data", tmp_path / "o")
    assert not run_task(task, log=logs.append)
    assert any("no valid osgb folder" in l for l in logs)

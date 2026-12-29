"""model 通用模型切片测试（对照 specs/07；验收标准 #10）。"""
from __future__ import annotations

import json

import numpy as np
import pytest

from cesiumlab.gltf import parse_glb, read_accessor
from cesiumlab.tasks import run_task


def _write_grid_obj(path, nx=8, ny=8, step=1.0):
    """nx×ny 网格 OBJ：顶点 (nx+1)(ny+1)，三角形 2·nx·ny。"""
    lines = []
    for j in range(ny + 1):
        for i in range(nx + 1):
            lines.append(f"v {i * step} {j * step} {0.1 * ((i + j) % 3)}")
    lines.append(f"vt 0 0")
    for j in range(ny):
        for i in range(nx):
            a = j * (nx + 1) + i + 1
            b = a + 1
            c = a + (nx + 1)
            d = c + 1
            lines.append(f"f {a}/1 {b}/1 {d}/1")
            lines.append(f"f {a}/1 {d}/1 {c}/1")
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return (nx + 1) * (ny + 1), 2 * nx * ny


def _leaf_nodes(node):
    out = []
    if "content" in node:
        out.append(node)
    for c in node.get("children", []):
        out.extend(_leaf_nodes(c))
    return out


def _glb_of(out_dir, uri):
    raw = (out_dir / uri).read_bytes()
    if raw[:4] == b"b3dm":
        assert int.from_bytes(raw[8:12], "little") == len(raw)
        glb = parse_glb(raw[28:])
    else:
        glb = parse_glb(raw)
    return glb


@pytest.fixture()
def grid_obj(tmp_path):
    p = tmp_path / "grid.obj"
    nv, nt = _write_grid_obj(p)
    return tmp_path, p, nv, nt


def test_model_lod_octree_conserves_triangles(grid_obj):
    tmp, obj, nv, nt = grid_obj
    out = tmp / "out_lod"
    task = {
        "type": "model", "mode": "lod",
        "inputs": [str(obj)],
        "lod": {"leafSize": 20, "maxDepth": 4},
        "output": {"path": str(out), "type": "file"},
    }
    assert run_task(task, log=lambda *_: None)
    ts = json.loads((out / "tileset.json").read_text())
    assert ts["asset"]["generatetool"] == "model2tiles@www.cesiumlab.com"
    root = ts["root"]
    assert len(root["boundingVolume"]["box"]) == 12
    leaves = _leaf_nodes(root)
    assert len(leaves) >= 2  # 128 三角形 / 20 → 必须细分
    # geometricError 逐层递减
    for c in root.get("children", []):
        assert c["geometricError"] < root["geometricError"]
    # 叶子三角形总数 == 源三角形数（无丢失）
    total_tris = 0
    total_verts = 0
    for leaf in leaves:
        glb = _glb_of(out, leaf["content"]["uri"])
        prim = glb["json"]["meshes"][0]["primitives"][0]
        idx = read_accessor(glb, prim["indices"])
        pos = read_accessor(glb, prim["attributes"]["POSITION"])
        assert len(idx) % 3 == 0
        total_tris += len(idx) // 3
        total_verts += len(pos)
    assert total_tris == nt
    assert total_verts >= nv  # 边界顶点可能重复
    # 每个叶子三角形数 ≤ leafSize
    for leaf in leaves:
        glb = _glb_of(out, leaf["content"]["uri"])
        prim = glb["json"]["meshes"][0]["primitives"][0]
        assert len(read_accessor(glb, prim["indices"])) // 3 <= 20


def test_model_nolod_and_gltf(grid_obj):
    tmp, obj, nv, nt = grid_obj
    # nolod：单层单内容
    out = tmp / "out_nolod"
    assert run_task({"type": "model", "mode": "nolod", "inputs": [str(obj)],
                     "nolod": {"cmptMaxSize": 1000000, "b3dmMaxSize": 1000000},
                     "output": {"path": str(out), "type": "file"}}, log=lambda *_: None)
    ts = json.loads((out / "tileset.json").read_text())
    root = ts["root"]
    assert root["geometricError"] == 0.0
    assert root["content"]["uri"] == "content0.glb"
    glb = _glb_of(out, root["content"]["uri"])
    prim = glb["json"]["meshes"][0]["primitives"][0]
    assert len(read_accessor(glb, prim["indices"])) == nt * 3
    # gltf：直接 model.glb
    out2 = tmp / "out_gltf"
    assert run_task({"type": "model", "inputs": [str(obj)],
                     "output": {"path": str(out2), "type": "file", "outPutb3dm": False},
                     "gltf": True}, log=lambda *_: None)
    ts2 = json.loads((out2 / "tileset.json").read_text())
    assert ts2["root"]["content"]["uri"] == "model.glb"
    assert (out2 / "model.glb").read_bytes()[:4] == b"glTF"


def test_model_b3dm_and_origin(grid_obj):
    tmp, obj, nv, nt = grid_obj
    out = tmp / "out_b3dm"
    task = {
        "type": "model", "mode": "nolod", "inputs": [str(obj)],
        "origin": {"lon": 116.0, "lat": 40.0, "height": 100.0},
        "output": {"path": str(out), "type": "file", "outPutb3dm": True},
    }
    assert run_task(task, log=lambda *_: None)
    ts = json.loads((out / "tileset.json").read_text())
    assert len(ts["root"]["transform"]) == 16
    raw = (out / "content0.b3dm").read_bytes()
    assert raw[:4] == b"b3dm" and int.from_bytes(raw[8:12], "little") == len(raw)
    glb = parse_glb(raw[28:])
    assert glb["json"]["meshes"][0]["primitives"][0]["indices"] is not None


def test_model_multi_input_and_errors(grid_obj):
    tmp, obj, nv, nt = grid_obj
    obj2 = tmp / "grid2.obj"
    _write_grid_obj(obj2, nx=2, ny=2)
    out = tmp / "out_multi"
    assert run_task({"type": "model", "mode": "nolod",
                     "inputs": [{"files": [str(obj)]}, str(obj2)],
                     "output": {"path": str(out), "type": "file"}},
                    log=lambda *_: None)
    glb = _glb_of(out, "content0.glb")
    prim = glb["json"]["meshes"][0]["primitives"][0]
    assert len(read_accessor(glb, prim["indices"])) == (nt + 8) * 3
    # 未知模式
    logs = []
    assert not run_task({"type": "model", "mode": "bogus", "inputs": [str(obj)],
                         "output": {"path": str(tmp / "x"), "type": "file"}},
                        log=logs.append)
    assert any("unknown mode" in l for l in logs)
    # 缺失输入
    logs2 = []
    assert not run_task({"type": "model", "inputs": [str(tmp / "none.obj")],
                         "output": {"path": str(tmp / "y"), "type": "file"}},
                        log=logs2.append)
    assert any("input not found" in l for l in logs2)

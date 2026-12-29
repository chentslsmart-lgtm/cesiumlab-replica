"""i3dm 实例模型切片测试（对照 specs/09；验收标准 #12）。"""
from __future__ import annotations

import json
import struct

import numpy as np
import pytest

from cesiumlab.gltf import (Glb, enu_transform, ecef_to_enu, lonlat_to_ecef)
from cesiumlab.tasks import run_task


def _make_model_glb(path):
    g = Glb("test")
    prim = g.add_primitive(np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0]], dtype=np.float32),
                           indices=np.array([0, 1, 2], dtype=np.uint32))
    mesh = g.add_mesh([prim])
    node = g.add_node(mesh=mesh)
    path.write_bytes(g.build(scene_nodes=[node]))


def _write_csv(path, rows):
    lines = ["lon,lat,height,name,rot"]
    for r in rows:
        lines.append(",".join(str(x) for x in r))
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _parse_i3dm(data: bytes):
    magic, ver, total, ftj, ftb, btj, btb, gfmt = struct.unpack_from("<4s7I", data, 0)
    assert magic == b"i3dm" and ver == 1
    assert total == len(data)
    off = 32
    ft_json = json.loads(data[off:off + ftj].decode("utf-8"))
    off += ftj
    ft_bin = data[off:off + ftb]
    off += ftb
    bt_json = json.loads(data[off:off + btj].decode("utf-8")) if btj else {}
    off += btj
    glb = data[off:off + total - off]
    return {"ft": ft_json, "bin": ft_bin, "bt": bt_json, "glb": glb, "gfmt": gfmt}


def _decode_instances(parsed):
    n = parsed["ft"]["INSTANCES_LENGTH"]
    b = parsed["bin"]
    pos = np.frombuffer(b, dtype="<f4", count=3 * n, offset=0).reshape(n, 3)
    sc = np.frombuffer(b, dtype="<f4", count=n, offset=12 * n)
    up = np.frombuffer(b, dtype="<f4", count=3 * n, offset=16 * n).reshape(n, 3)
    right = np.frombuffer(b, dtype="<f4", count=3 * n, offset=28 * n).reshape(n, 3)
    return pos.astype(np.float64), sc, up.astype(np.float64), right.astype(np.float64)


@pytest.fixture()
def i3dm_env(tmp_path):
    model = tmp_path / "tree.glb"
    _make_model_glb(model)
    rows = [(116.0, 40.0, 50.0, "a", 0.0), (116.001, 40.001, 55.0, "b", 90.0),
            (116.002, 40.0, 60.0, "c", 180.0)]
    csv = tmp_path / "pts.csv"
    _write_csv(csv, rows)
    return tmp_path, model, csv, rows


def test_i3dm_binary_and_positions(i3dm_env):
    tmp, model, csv, rows = i3dm_env
    out = tmp / "out"
    task = {
        "type": "i3dm",
        "input": {"file": str(csv),
                  "heading": {"min": 0, "max": 0, "field": "rot"},
                  "scale": {"min": 2.0, "max": 2.0, "field": ""},
                  "height": {"min": 10.0, "max": 10.0, "field": ""},
                  "xOffset": {"min": 5.0, "max": 5.0},
                  "yOffset": {"min": 0, "max": 0},
                  "zOffset": {"min": 0, "max": 0}},
        "model": {"path": str(model)},
        "output": {"path": str(out), "type": "file"},
    }
    assert run_task(task, log=lambda *_: None)
    parsed = _parse_i3dm((out / "instances.i3dm").read_bytes())
    assert parsed["gfmt"] == 1
    assert parsed["glb"][:4] == b"glTF"
    assert parsed["ft"]["EAST_NORTH_UP"] is True
    n = parsed["ft"]["INSTANCES_LENGTH"]
    assert n == 3
    pos, sc, up, right = _decode_instances(parsed)
    # 期望位置：经纬度/高程(+10) → 根 ENU 局部 + xOffset 5
    lon = np.array([r[0] for r in rows]); lat = np.array([r[1] for r in rows])
    h = np.array([r[2] for r in rows]) + 10.0
    olon, olat, oh = lon.mean(), lat.mean(), (np.array([r[2] for r in rows])).mean()
    _tf, R, P0 = enu_transform(olon, olat, oh)
    exp = ecef_to_enu(lonlat_to_ecef(lon, lat, h), R, P0)
    exp[:, 0] += 5.0
    assert np.abs(pos - exp).max() <= 1e-2
    assert np.allclose(sc, 2.0)
    assert np.allclose(up, [[0, 0, 1]] * 3)
    # heading: 0→(1,0,0), 90→(0,-1,0), 180→(-1,0,0)
    exp_right = np.array([[1, 0, 0], [0, -1, 0], [-1, 0, 0]], dtype=np.float64)
    assert np.abs(right - exp_right).max() <= 1e-5
    # BatchTable 含属性列
    assert parsed["bt"]["name"] == ["a", "b", "c"]
    assert parsed["bt"]["rot"] == [0.0, 90.0, 180.0]
    # tileset
    ts = json.loads((out / "tileset.json").read_text())
    assert ts["asset"]["version"] == "1.0"
    assert len(ts["root"]["transform"]) == 16
    assert len(ts["root"]["boundingVolume"]["box"]) == 12
    assert ts["root"]["content"]["uri"] == "instances.i3dm"
    # transform 第 4 列 = 根 ENU 原点 ECEF
    tf = ts["root"]["transform"]
    assert np.allclose(tf[12:15], lonlat_to_ecef([olon], [olat], [oh])[0], atol=1e-3)


def test_i3dm_random_range_and_errors(i3dm_env):
    tmp, model, csv, _rows = i3dm_env
    out = tmp / "out2"
    task = {
        "type": "i3dm", "seed": 7,
        "input": {"file": str(csv), "scale": {"min": 1.0, "max": 3.0, "field": ""}},
        "model": {"path": str(model)},
        "output": {"path": str(out), "type": "file"},
    }
    assert run_task(task, log=lambda *_: None)
    parsed = _parse_i3dm((out / "instances.i3dm").read_bytes())
    _pos, sc, _up, _r = _decode_instances(parsed)
    assert sc.min() >= 1.0 and sc.max() <= 3.0
    # 缺模型 → model config failed
    bad = {"type": "i3dm", "input": {"file": str(csv)},
           "model": {"path": str(tmp / "nope.glb")},
           "output": {"path": str(out), "type": "file"}}
    logs = []
    assert not run_task(bad, log=logs.append)
    assert any("model config failed" in l for l in logs)

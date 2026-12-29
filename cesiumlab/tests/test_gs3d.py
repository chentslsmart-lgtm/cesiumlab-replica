"""3dgs 3D 高斯泼溅切片测试（对照 specs/10；验收标准 #13）。"""
from __future__ import annotations

import json

import numpy as np
import pytest

from cesiumlab.gltf import parse_glb, read_accessor
from cesiumlab.readers import read_ply_gaussians
from cesiumlab.tasks import run_task

PROPS = ["x", "y", "z", "f_dc_0", "f_dc_1", "f_dc_2", "opacity",
         "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"]
C0 = 0.28209479177387814


def write_gs_ply(path, n=40, ascii_mode=False, seed=1):
    rng = np.random.default_rng(seed)
    xyz = rng.uniform(0, 10, (n, 3))
    fdc = rng.uniform(-1, 1, (n, 3))
    op = rng.uniform(-2, 2, n)
    sc = rng.uniform(-3, -1, (n, 3))
    rot = rng.normal(0, 1, (n, 4))
    vals = np.column_stack([xyz, fdc, op, sc, rot])
    fmt = "ascii 1.0" if ascii_mode else "binary_little_endian 1.0"
    head = ["ply", f"format {fmt}", f"element vertex {n}"]
    head += [f"property float {p}" for p in PROPS]
    head += ["end_header"]
    if ascii_mode:
        body = "\n".join(" ".join(f"{v:.6f}" for v in row) for row in vals)
        path.write_text("\n".join(head) + "\n" + body + "\n", encoding="utf-8")
    else:
        path.write_bytes(("\n".join(head) + "\n").encode("utf-8")
                         + vals.astype("<f4").tobytes())
    return vals


def _leaf_nodes(node):
    out = []
    if "content" in node:
        out.append(node)
    for c in node.get("children", []):
        out.extend(_leaf_nodes(c))
    return out


def test_gs3d_tiles_and_extensions(tmp_path):
    ply = tmp_path / "scene.ply"
    write_gs_ply(ply, n=40)
    out = tmp_path / "out"
    task = {
        "type": "3dgs",
        "inputs": [{"files": [str(ply)]}],
        "maxPointCount": 10, "maxZoom": 6, "spz": True,
        "output": {"path": str(out), "type": "file"},
    }
    logs = []
    assert run_task(task, log=logs.append)
    assert any("spz compression not implemented" in l for l in logs)
    ts = json.loads((out / "tileset.json").read_text())
    assert ts["asset"]["version"] == "1.1"
    assert ts["asset"]["generatetool"] == "XbsjGSTiler@www.cesiumlab.com"
    for ext in ("3DTILES_content_gltf", "KHR_gaussian_splatting",
                "KHR_gaussian_splatting_compression_spz_2",
                "KHR_spz_gaussian_splats_compression"):
        assert ext in ts["extensionsUsed"]
    assert "3DTILES_content_gltf" in ts["extensionsRequired"]
    assert "KHR_gaussian_splatting" in ts["extensionsRequired"]
    root = ts["root"]
    assert len(root["boundingVolume"]["box"]) == 12
    assert root["refine"] == "REPLACE"
    leaves = _leaf_nodes(root)
    assert len(leaves) >= 2
    total = 0
    for leaf in leaves:
        glb = parse_glb((out / leaf["content"]["uri"]).read_bytes())
        doc = glb["json"]
        assert "KHR_gaussian_splatting" in doc["extensionsUsed"]
        assert "KHR_gaussian_splatting" in doc["extensionsRequired"]
        prim = doc["meshes"][0]["primitives"][0]
        assert prim["mode"] == 0  # POINTS
        attrs = prim["attributes"]
        for k in ("POSITION", "_ROTATION", "_SCALE", "_OPACITY", "COLOR_0"):
            assert k in attrs, k
        n = doc["accessors"][attrs["POSITION"]]["count"]
        assert n <= 10
        total += n
        rot = read_accessor(glb, attrs["_ROTATION"])
        assert np.allclose(np.linalg.norm(rot, axis=1), 1.0, atol=1e-4)
    assert total == 40


def test_gs3d_values_roundtrip(tmp_path):
    ply = tmp_path / "scene.ply"
    vals = write_gs_ply(ply, n=12, seed=5)
    out = tmp_path / "out"
    task = {"type": "3dgs", "inputs": [{"files": [str(ply)]}],
            "maxPointCount": 100, "maxZoom": 2, "spz": False,
            "output": {"path": str(out), "type": "file"}}
    assert run_task(task, log=lambda *_: None)
    ts = json.loads((out / "tileset.json").read_text())
    leaf = _leaf_nodes(ts["root"])[0]
    glb = parse_glb((out / leaf["content"]["uri"]).read_bytes())
    prim = glb["json"]["meshes"][0]["primitives"][0]
    attrs = prim["attributes"]
    pos = read_accessor(glb, attrs["POSITION"]).astype(np.float64)
    op = read_accessor(glb, attrs["_OPACITY"]).astype(np.float64).reshape(-1)
    sc = read_accessor(glb, attrs["_SCALE"]).astype(np.float64)
    col = read_accessor(glb, attrs["COLOR_0"]).astype(np.float64)
    rot = read_accessor(glb, attrs["_ROTATION"]).astype(np.float64)
    # 位置（顺序保持）
    assert np.abs(pos - vals[:, 0:3]).max() <= 1e-4
    # opacity = sigmoid；scale = exp；color = clip(0.5 + C0*f_dc)；alpha=1
    exp_op = 1.0 / (1.0 + np.exp(-vals[:, 6]))
    assert np.abs(op - exp_op).max() <= 1e-4
    exp_sc = np.exp(vals[:, 7:10])
    assert np.abs(sc - exp_sc).max() <= 1e-3
    exp_col = np.clip(0.5 + C0 * vals[:, 3:6], 0, 1)
    assert np.abs(col[:, :3] - exp_col).max() <= 1e-3
    assert np.allclose(col[:, 3], 1.0)
    # 四元数归一化（xyzw ← rot_1,2,3,0）
    q = np.column_stack([vals[:, 11], vals[:, 12], vals[:, 13], vals[:, 10]])
    q = q / np.linalg.norm(q, axis=1, keepdims=True)
    assert np.abs(rot - q).max() <= 1e-4


def test_ply_reader_ascii_and_errors(tmp_path):
    ply = tmp_path / "a.ply"
    write_gs_ply(ply, n=8, ascii_mode=True)
    r = read_ply_gaussians(str(ply))
    assert r["count"] == 8
    assert r["positions"].shape == (8, 3)
    assert r["scales"].shape == (8, 3) and r["rotations"].shape == (8, 4)
    bad = tmp_path / "bad.ply"
    bad.write_text("not a ply\n")
    with pytest.raises(ValueError, match="not a \\.ply file"):
        read_ply_gaussians(str(bad))
    bad2 = tmp_path / "bad2.ply"
    bad2.write_text("ply\nformat binary_little_endian 1.0\nelement vertex 1\n"
                    "property float x\nproperty float y\nend_header\n")
    with pytest.raises(ValueError, match="unsupported \\.ply format"):
        read_ply_gaussians(str(bad2))

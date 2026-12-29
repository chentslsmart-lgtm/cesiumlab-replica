"""输入读取器测试（OBJ / SHP+DBF / CSV / LAS 1.4）。"""
from __future__ import annotations

import struct

import numpy as np
import pytest

from cesiumlab.readers import (read_csv_points, read_las, read_obj,
                               read_points_auto, read_shp_points)
from cesiumlab.tasks import run_task


def write_shp_points(path, pts, attrs=None):
    """写点 shapefile（type 1）+ 同名 DBF。pts: [(x,y), ...]；attrs: [(name, value), ...]。"""
    recs = bytearray()
    for i, (x, y) in enumerate(pts):
        content = struct.pack("<i2d", 1, x, y)
        recs += struct.pack(">2i", i + 1, len(content) // 2) + content
    header = bytearray(100)
    struct.pack_into(">i", header, 0, 9994)
    struct.pack_into(">i", header, 24, 100 + len(recs))
    struct.pack_into("<i", header, 28, 1000)
    struct.pack_into("<i", header, 32, 1)  # Point
    xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
    struct.pack_into("<4d", header, 36, min(xs), min(ys), max(xs), max(ys))
    path.write_bytes(bytes(header) + bytes(recs))
    if attrs:
        # DBF：字段名最多 10 字节，C 型 20 字节
        fields = [(n[:10], v) for n, v in attrs]
        fh = bytearray(32)
        fh[0] = 0x03
        struct.pack_into("<I", fh, 4, len(pts))
        struct.pack_into("<H", fh, 8, 32 + 32 * len(fields) + 1)
        struct.pack_into("<H", fh, 10, 1 + 20 * len(fields))
        fdefs = bytearray()
        for name, _v in fields:
            fd = bytearray(32)
            nb = name.encode("utf-8")[:10]
            fd[0:len(nb)] = nb
            fd[11] = ord("C")
            fd[16] = 20
            fdefs += fd
        fdefs += b"\x0d"
        body = bytearray()
        for i in range(len(pts)):
            body += b" "
            for _n, v in fields:
                s = str(v).encode("utf-8")[:20]
                body += s + b" " * (20 - len(s))
        body += b"\x1a"
        dbf = path.with_suffix(".dbf")
        dbf.write_bytes(bytes(fh) + bytes(fdefs) + bytes(body))


def test_shp_points_reader(tmp_path):
    shp = tmp_path / "pts.shp"
    write_shp_points(shp, [(116.0, 40.0), (116.5, 40.5), (117.0, 41.0)],
                     attrs=[("NAME", "alpha"), ("H", "12")])
    r = read_shp_points(str(shp))
    assert len(r["x"]) == 3
    assert np.allclose(r["x"], [116.0, 116.5, 117.0])
    assert np.allclose(r["y"], [40.0, 40.5, 41.0])
    assert r["columns"]["NAME"] == ["alpha"] * 3
    assert np.allclose(r["columns"]["H"], [12.0, 12.0, 12.0])
    # pdtile 直接消费 SHP
    out = tmp_path / "o"
    task = {"type": "pdtile_v4", "inputs": [{"files": [str(shp)]}],
            "maxPointCount": 10, "maxZoom": 3, "fields": ["H"],
            "output": {"path": str(out), "type": "file"}}
    assert run_task(task, log=lambda *_: None)
    import json
    ts = json.loads((out / "tileset.json").read_text())
    assert ts["root"]["boundingVolume"]["box"]


def test_csv_points_reader(tmp_path):
    csv = tmp_path / "p.csv"
    csv.write_text("lon,lat,height,r,g,b,cls,name\n"
                   "116.0,40.0,10,255,0,0,2,a\n116.1,40.1,20,0,255,0,3,b\n",
                   encoding="utf-8")
    r = read_csv_points(str(csv))
    assert np.allclose(r["x"], [116.0, 116.1])
    assert np.allclose(r["z"], [10.0, 20.0])
    assert r["rgb"].tolist() == [[255, 0, 0], [0, 255, 0]]
    assert r["columns"]["name"] == ["a", "b"]
    # 自动分派
    assert read_points_auto(str(csv))["header"] == r["header"]
    with pytest.raises(ValueError, match="unsupported point file type"):
        read_points_auto(str(tmp_path / "x.xyz"))


def test_obj_negative_index_and_mtl(tmp_path):
    (tmp_path / "tex.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 16)
    (tmp_path / "m.mtl").write_text("newmtl a\nmap_Kd tex.png\n", encoding="utf-8")
    obj = tmp_path / "a.obj"
    obj.write_text("mtllib m.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nvt 0 0\nvt 1 0\nvt 0 1\n"
                   "f -3/-3 -2/-2 -1/-1\n", encoding="utf-8")
    r = read_obj(str(obj))
    assert len(r["positions"]) == 3
    assert r["indices"].tolist() == [[0, 1, 2]]
    assert r["texture"] is not None and r["texture_name"] == "tex.png"
    assert r["normals"].shape == (3, 3)
    assert np.allclose(np.abs(r["normals"][0]), [0, 0, 1])


def test_las14_format6_reader(tmp_path):
    """LAS 1.4 format 6：返回 info 与扩展点数。"""
    n = 4
    head = bytearray(375)
    head[0:4] = b"LASF"
    head[24], head[25] = 1, 4
    struct.pack_into("<H", head, 94, 375)
    struct.pack_into("<I", head, 96, 375)
    head[104] = 6
    struct.pack_into("<H", head, 105, 30)
    struct.pack_into("<Q", head, 247, n)
    struct.pack_into("<3d", head, 131, 0.01, 0.01, 0.01)
    struct.pack_into("<3d", head, 155, 0.0, 0.0, 0.0)
    recs = bytearray()
    for i in range(n):
        rec = bytearray(30)
        struct.pack_into("<3i", rec, 0, 100 + i, 200 + i, 50 + i)
        struct.pack_into("<H", rec, 12, 100 + i)
        rec[14] = 2 | (3 << 4)          # return 2 of 3
        rec[15] = (1 << 4) | 0x01       # scanner channel 1, synthetic
        rec[16] = 5                     # classification
        struct.pack_into("<h", rec, 18, -100)  # scan angle
        struct.pack_into("<H", rec, 20, 7)      # point source id
        struct.pack_into("<d", rec, 22, 1234.5 + i)
        recs += rec
    las = tmp_path / "v14.las"
    las.write_bytes(bytes(head) + bytes(recs))
    r = read_las(str(las))
    assert r["version"] == "1.4" and r["count"] == n
    assert np.allclose(r["columns"]["x"], [1.0, 1.01, 1.02, 1.03])
    assert r["columns"]["return_number"].tolist() == [2] * n
    assert r["columns"]["number_of_returns"].tolist() == [3] * n
    assert r["columns"]["scanner_channel"].tolist() == [1] * n
    assert r["columns"]["classification"].tolist() == [5] * n
    assert r["columns"]["point_source_id"].tolist() == [7] * n
    assert np.allclose(r["columns"]["gps_time"], [1234.5 + i for i in range(n)])

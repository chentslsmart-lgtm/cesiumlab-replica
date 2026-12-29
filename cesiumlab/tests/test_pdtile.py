"""pdtile_v4 点云切片测试（对照 specs/08；验收标准 #11）。"""
from __future__ import annotations

import json
import struct

import numpy as np
import pytest

from cesiumlab.gltf import enu_transform, ecef_to_enu, lonlat_to_ecef
from cesiumlab.readers import read_las
from cesiumlab.tasks import run_task


def write_las12(path, lon, lat, h, intensity=None, classification=None,
                rgb=None, gps_time=None):
    """写 LAS 1.2 format 3（GPS time + RGB）。"""
    lon = np.asarray(lon, dtype=np.float64)
    lat = np.asarray(lat, dtype=np.float64)
    h = np.asarray(h, dtype=np.float64)
    n = len(lon)
    intensity = np.zeros(n, dtype=np.int32) if intensity is None else np.asarray(intensity)
    classification = np.zeros(n, dtype=np.int32) if classification is None else np.asarray(classification)
    gps_time = np.zeros(n, dtype=np.float64) if gps_time is None else np.asarray(gps_time)
    rgb = np.zeros((n, 3), dtype=np.uint16) if rgb is None else np.asarray(rgb, dtype=np.uint16)
    sx, sy, sz = 1e-7, 1e-7, 1e-3
    ox, oy, oz = float(lon.min()), float(lat.min()), float(h.min())
    head = bytearray(227)
    head[0:4] = b"LASF"
    head[24] = 1
    head[25] = 2
    struct.pack_into("<H", head, 94, 227)
    struct.pack_into("<I", head, 96, 227)
    struct.pack_into("<I", head, 100, 0)
    head[104] = 3
    struct.pack_into("<H", head, 105, 34)
    struct.pack_into("<I", head, 107, n)
    struct.pack_into("<5I", head, 111, n, 0, 0, 0, 0)
    struct.pack_into("<3d", head, 131, sx, sy, sz)
    struct.pack_into("<3d", head, 155, ox, oy, oz)
    struct.pack_into("<6d", head, 179, float(lon.max()), float(lon.min()),
                     float(lat.max()), float(lat.min()), float(h.max()), float(h.min()))
    recs = bytearray()
    for i in range(n):
        ix = int(round((lon[i] - ox) / sx))
        iy = int(round((lat[i] - oy) / sy))
        iz = int(round((h[i] - oz) / sz))
        rec = bytearray(34)
        struct.pack_into("<3i", rec, 0, ix, iy, iz)
        struct.pack_into("<H", rec, 12, int(intensity[i]))
        rec[14] = 1 | (1 << 3)  # return 1 of 1
        rec[15] = int(classification[i]) & 0x1F
        struct.pack_into("<H", rec, 18, 0)
        struct.pack_into("<d", rec, 20, float(gps_time[i]))
        struct.pack_into("<3H", rec, 28, *[int(c) for c in rgb[i]])
        recs += rec
    path.write_bytes(bytes(head) + bytes(recs))


def _parse_pnts(data: bytes):
    magic, ver, total, ftj, ftb, btj, btb = struct.unpack_from("<4s6I", data, 0)
    assert magic == b"pnts" and ver == 1
    assert total == len(data)
    off = 28
    ft = json.loads(data[off:off + ftj].decode("utf-8"))
    off += ftj
    ft_bin = data[off:off + ftb]
    off += ftb
    bt = json.loads(data[off:off + btj].decode("utf-8")) if btj else {}
    return {"ft": ft, "bin": ft_bin, "bt": bt}


def _walk_tiles(node):
    out = [node]
    for c in node.get("children", []):
        out.extend(_walk_tiles(c))
    return out


def _all_pnts(out_dir, ts):
    res = []
    for node in _walk_tiles(ts["root"]):
        if "content" in node:
            uri = node["content"]["uri"]
            res.append((node, _parse_pnts((out_dir / uri).read_bytes())))
    return res


@pytest.fixture()
def las_env(tmp_path):
    rng = np.random.default_rng(42)
    n = 60
    lon = 116.0 + rng.uniform(0, 0.002, n)
    lat = 40.0 + rng.uniform(0, 0.002, n)
    h = 50.0 + rng.uniform(0, 20, n)
    intensity = rng.integers(0, 1000, n)
    cls = rng.integers(1, 6, n)
    rgb = rng.integers(0, 65535, (n, 3), dtype=np.uint16)
    gps = 100000.0 + rng.uniform(0, 10, n)
    las = tmp_path / "cloud.las"
    write_las12(las, lon, lat, h, intensity, cls, rgb, gps)
    return tmp_path, las, dict(lon=lon, lat=lat, h=h, intensity=intensity,
                               cls=cls, rgb=rgb, gps=gps)


def test_las_reader_roundtrip(las_env):
    _tmp, las, src = las_env
    r = read_las(str(las))
    assert r["count"] == 60
    assert np.abs(r["columns"]["x"] - src["lon"]).max() <= 1e-7
    assert np.abs(r["columns"]["z"] - src["h"]).max() <= 1e-3
    assert np.array_equal(r["columns"]["classification"], src["cls"])
    assert np.array_equal(r["columns"]["intensity"], src["intensity"])
    assert np.array_equal(r["rgb"], (src["rgb"] >> 8).astype(np.uint8))


def test_pdtile_quadtree_and_points_conservation(las_env):
    tmp, las, src = las_env
    out = tmp / "pnts_out"
    task = {
        "type": "pdtile_v4",
        "inputs": [{"files": [str(las)], "edit": {"srs": "EPSG:4326", "srsorigin": "0,0,0"}}],
        "enuRoot": True, "maxPointCount": 10, "maxZoom": 6,
        "saveColor": True, "features": True,
        "fields": ["Classification", "Intensity", "GpsTime"],
        "output": {"path": str(out), "type": "file"},
    }
    assert run_task(task, log=lambda *_: None)
    ts = json.loads((out / "tileset.json").read_text())
    assert ts["asset"]["version"] == "1.0"
    assert len(ts["root"]["transform"]) == 16
    pnts = _all_pnts(out, ts)
    assert len(pnts) >= 2  # 60 点 / 10 → 必须切分
    total = sum(p["ft"]["POINTS_LENGTH"] for _n, p in pnts)
    assert total == 60
    # 叶节点点数 ≤ maxPointCount
    for node, p in pnts:
        assert p["ft"]["POINTS_LENGTH"] <= 10
    # 位置解码：RTC_CENTER + POSITION → 根 ENU 局部，与源 ENU 一致（≤1e-2m）
    lon, lat, h = src["lon"], src["lat"], src["h"]
    _tf, R, P0 = enu_transform(float(lon.mean()), float(lat.mean()), float(h.mean()))
    exp = ecef_to_enu(lonlat_to_ecef(lon, lat, h), R, P0)
    got = []
    for _node, p in pnts:
        n = p["ft"]["POINTS_LENGTH"]
        pos = np.frombuffer(p["bin"], dtype="<f4", count=3 * n, offset=0).reshape(n, 3)
        rtc = np.array(p["ft"]["RTC_CENTER"], dtype=np.float64)
        got.append(pos.astype(np.float64) + rtc)
    got = np.concatenate(got, axis=0)
    # 按最近邻匹配（顺序不保证）
    for g in got:
        d = np.linalg.norm(exp - g, axis=1).min()
        assert d <= 1e-2
    # BatchTable
    bt_cls, bt_int, bt_gps = [], [], []
    for _node, p in pnts:
        bt_cls.extend(p["bt"]["Classification"])
        bt_int.extend(p["bt"]["Intensity"])
        bt_gps.extend(p["bt"]["GpsTime"])
    assert sorted(bt_cls) == sorted(int(c) for c in src["cls"])
    assert sorted(bt_int) == sorted(int(c) for c in src["intensity"])
    assert np.allclose(sorted(bt_gps), sorted(src["gps"]), atol=1e-6)
    # RGB 保留
    rgb_got = []
    for _node, p in pnts:
        n = p["ft"]["POINTS_LENGTH"]
        assert "RGB" in p["ft"]
        off = p["ft"]["RGB"]["byteOffset"]
        rgb_got.append(np.frombuffer(p["bin"], dtype=np.uint8, count=3 * n, offset=off).reshape(n, 3))
    rgb_got = np.concatenate(rgb_got, axis=0)
    assert sorted(map(tuple, rgb_got.tolist())) == sorted(map(tuple, (src["rgb"] >> 8).tolist()))


def test_pdtile_csv_fields_and_maxzoom(tmp_path):
    csv = tmp_path / "pts.csv"
    lines = ["lon,lat,z,r,g,b,cls"]
    for i in range(8):
        lines.append(f"{116.0 + i * 0.0001},{40.0 + i * 0.0001},{10 + i},255,0,0,{i % 3}")
    csv.write_text("\n".join(lines) + "\n", encoding="utf-8")
    out = tmp_path / "csv_out"
    task = {
        "type": "pdtile_v4",
        "inputs": [{"files": [str(csv)]}],
        "maxPointCount": 100, "maxZoom": 0, "saveColor": True,
        "fields": ["cls"],
        "output": {"path": str(out), "type": "file"},
    }
    assert run_task(task, log=lambda *_: None)
    ts = json.loads((out / "tileset.json").read_text())
    pnts = _all_pnts(out, ts)
    assert len(pnts) == 1
    p = pnts[0][1]
    assert p["ft"]["POINTS_LENGTH"] == 8
    assert p["bt"]["cls"] == [i % 3 for i in range(8)]
    rgb = np.frombuffer(p["bin"], dtype=np.uint8, count=24,
                        offset=p["ft"]["RGB"]["byteOffset"]).reshape(8, 3)
    assert np.all(rgb == [255, 0, 0])
    # enuRoot=False：无 transform，RTC_CENTER 为 ECEF
    out2 = tmp_path / "csv_out_ecef"
    task2 = dict(task, enuRoot=False, output={"path": str(out2), "type": "file"})
    assert run_task(task2, log=lambda *_: None)
    ts2 = json.loads((out2 / "tileset.json").read_text())
    assert "transform" not in ts2["root"]
    p2 = _all_pnts(out2, ts2)[0][1]
    rtc = np.array(p2["ft"]["RTC_CENTER"])
    assert np.linalg.norm(rtc) > 6.0e6  # ECEF 量级


def test_pdtile_cache_and_skip_import(las_env):
    tmp, las, _src = las_env
    out = tmp / "cache_out"
    cache = tmp / "cache.db"
    task = {
        "type": "pdtile_v4",
        "inputs": [{"files": [str(las)], "edit": {"srs": "EPSG:4326"}}],
        "maxPointCount": 20, "maxZoom": 4,
        "cach": {"sqlite": {"path": str(cache)}},
        "output": {"path": str(out), "type": "file"},
    }
    assert run_task(task, log=lambda *_: None)
    assert cache.is_file()
    # 续跑：skipImport=True 且输入为空 → 从缓存读取
    out2 = tmp / "cache_out2"
    task2 = {
        "type": "pdtile_v4", "inputs": [],
        "maxPointCount": 20, "maxZoom": 4, "skipImport": True,
        "cach": {"sqlite": {"path": str(cache)}},
        "output": {"path": str(out2), "type": "file"},
    }
    assert run_task(task2, log=lambda *_: None)
    ts = json.loads((out2 / "tileset.json").read_text())
    total = sum(p["ft"]["POINTS_LENGTH"] for _n, p in _all_pnts(out2, ts))
    assert total == 60


def test_pdtile_method_validation(tmp_path):
    csv = tmp_path / "p.csv"
    csv.write_text("lon,lat,z\n116,40,1\n116.001,40.001,2\n", encoding="utf-8")
    base = {"type": "pdtile_v4", "inputs": [{"files": [str(csv)]}],
            "output": {"path": str(tmp_path / "o"), "type": "file"}}
    logs = []
    assert not run_task(dict(base, method="bogus"), log=logs.append)
    assert any("TileMethod::create failed" in l for l in logs)
    # s2 未实现 → 回退 simple 并告警
    logs2 = []
    assert run_task(dict(base, method="s2"), log=logs2.append)
    assert any("s2 not implemented" in l for l in logs2)

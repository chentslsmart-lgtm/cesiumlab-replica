"""terrain 地形切片测试（对照 specs/01；验收标准 #4）。

源 DEM 为线性坡面 h = (lon-100)*20 + (lat-30)*10（100°E–130°E，30°N–34°N，
0.05° 分辨率），可解析验证顶点高程反算与相邻瓦片公共边一致性。
tilescheme：type=4326 字符串、tilesize=65（区间数 → 66×66 顶点）、tmscompatible。
"""
from __future__ import annotations

import json

import numpy as np
import pytest
import tifffile

from cesiumlab.quantizedmesh import decode_terrain
from cesiumlab.tasks import run_task

N = 66          # tilesize=65 → 每边 66 个顶点
SPAN_Z3 = 22.5  # z3 每瓦片 180/8 = 22.5°


def _write_dem(path, res=0.05, min_x=100.0, max_y=34.0, w=600, h=80):
    lon = min_x + np.arange(w) * res
    lat = max_y - np.arange(h) * res
    LON, LAT = np.meshgrid(lon, lat)  # 行自北向南
    data = ((LON - 100.0) * 20.0 + (LAT - 30.0) * 10.0).astype(np.float32)
    tifffile.imwrite(
        path, data, photometric="minisblack",
        extratags=[
            (33550, 12, 3, (res, res, 0.0), True),
            (33922, 12, 6, (0.0, 0.0, 0.0, min_x, max_y, 0.0), True),
            (34735, 3, 12, (1, 1, 0, 3, 1024, 0, 1, 2, 2048, 0, 1, 4326), True),
        ],
    )


def _run_task(tmp_path, tiletrans="tms", zipped=False, maxzoom=3):
    src = tmp_path / "dem.tif"
    out = tmp_path / "tiles"
    _write_dem(src)
    ok = run_task({
        "type": "terrain",
        "inputs": [{"files": [str(src)], "maxzoom": maxzoom}],
        "outputs": [{"type": "terrain",
                     "serialize": {"type": "file", "path": str(out),
                                   "tiletrans": tiletrans, "zip": zipped}}],
        "tilescheme": {"type": "4326", "tilesize": 65, "tmscompatible": True},
    }, log=lambda *_: None)
    assert ok
    return out


def _ramp(lon, lat):
    """源 DEM 解析值；范围外 NODATA → 0。"""
    if 100.0 <= lon <= 130.0 and 30.0 <= lat <= 34.0:
        return (lon - 100.0) * 20.0 + (lat - 30.0) * 10.0
    return 0.0


def _grid(d):
    """解码结果 → (u, v, hq) 三张 n×n 表（行自南向北）。"""
    u = np.array(d["u"], dtype=np.float64).reshape(N, N)
    v = np.array(d["v"], dtype=np.float64).reshape(N, N)
    h = np.array(d["h"], dtype=np.float64).reshape(N, N)
    return u, v, h


def _dequant(d, hq):
    return d["minH"] + hq / 32767.0 * (d["maxH"] - d["minH"])


def test_terrain_tiles_layer_meta(tmp_path):
    """z0..z3 瓦片齐全；layer.json / meta.json 字段符合 specs/01 §9。"""
    out = _run_task(tmp_path)
    for rel in ("0/1/0.terrain", "1/3/1.terrain", "2/6/2.terrain",
                "3/12/5.terrain", "3/13/5.terrain"):
        assert (out / rel).is_file(), rel
    layer = json.loads((out / "layer.json").read_text())
    assert layer["format"] == "quantized-mesh-1.0"
    assert layer["scheme"] == "tms"
    assert layer["extensions"] == ["octvertexnormals"]
    assert layer["maxzoom"] == 3
    assert [12, 13, 5, 5] in layer["available"][3]  # z3 两块相邻瓦片合并为一个矩形
    meta = json.loads((out / "meta.json").read_text())
    assert meta["contentType"] == "quantizedmesh"
    assert meta["tiletrans"] == "tms" and meta["ziped"] is False
    assert meta["maxzoom"] == 3 and meta["proj"] == 4326


def test_terrain_vertex_roundtrip(tmp_path):
    """瓦片 (3,12,5)：头/网格规模正确；顶点反算高程 vs 源 DEM ≤ 1m。"""
    out = _run_task(tmp_path)
    d = decode_terrain((out / "3/12/5.terrain").read_bytes())
    assert d["vertexCount"] == N * N
    assert d["triangleCount"] == (N - 1) * (N - 1) * 2
    assert min(d["u"]) == 0 and max(d["u"]) == 32767
    assert min(d["v"]) == 0 and max(d["v"]) == 32767
    # 瓦片西侧（lon 90–100）NODATA→0，东侧到 lon 112.5 处坡面最大值
    assert d["minH"] == pytest.approx(0.0, abs=1e-3)
    assert d["maxH"] == pytest.approx(_ramp(112.5, 34.0), abs=2.0)
    x0, x1 = 12 * SPAN_Z3 - 180.0, 13 * SPAN_Z3 - 180.0   # 90, 112.5
    y0, y1 = 5 * SPAN_Z3 - 90.0, 6 * SPAN_Z3 - 90.0       # 22.5, 45
    u, v, hq = _grid(d)
    lon = x0 + u / 32767.0 * (x1 - x0)
    lat = y0 + v / 32767.0 * (y1 - y0)
    truth = np.vectorize(_ramp)(lon, lat)
    err = np.abs(_dequant(d, hq) - truth)
    assert err.max() <= 1.0, f"max height error {err.max():.3f} m"


def test_terrain_shared_edge_consistency(tmp_path):
    """相邻瓦片 (3,12,5) 东边 vs (3,13,5) 西边：公共边高程一致（≤1m）。

    顶点经高水位重编号后不再保持行主序，故用边索引列表 + 解码出的 u/v 定位公共边。
    """
    out = _run_task(tmp_path)
    dw = decode_terrain((out / "3/12/5.terrain").read_bytes())
    de = decode_terrain((out / "3/13/5.terrain").read_bytes())
    for d in (dw, de):
        assert len(d["edges"]["east"]) == N and len(d["edges"]["west"]) == N

    def edge_pts(d, name):
        idxs = d["edges"][name]
        u = np.array([d["u"][i] for i in idxs], dtype=np.float64)
        v = np.array([d["v"][i] for i in idxs], dtype=np.float64)
        h = _dequant(d, np.array([d["h"][i] for i in idxs], dtype=np.float64))
        o = np.argsort(v)  # 南→北
        return u[o], v[o], h[o]

    uw, vw, hw = edge_pts(dw, "east")
    ue, ve, he = edge_pts(de, "west")
    assert uw.max() == 32767 and ue.min() == 0  # 恰在公共经线 112.5°
    assert np.abs(hw - he).max() <= 1.0
    # 与公共边理论高程比对（lat 由 v 反算：22.5°→45°）
    lat = 5 * SPAN_Z3 - 90.0 + vw / 32767.0 * SPAN_Z3
    truth = np.array([_ramp(112.5, la) for la in lat])
    assert np.abs(hw - truth).max() <= 1.0


def test_terrain_google_flip(tmp_path):
    """tiletrans=google：文件名 y=(2^z)-y-1，meta 记录翻转。"""
    out = _run_task(tmp_path, tiletrans="google")
    assert (out / "3/12/2.terrain").is_file()  # 2^3-1-5 = 2
    assert not (out / "3/12/5.terrain").exists()
    meta = json.loads((out / "meta.json").read_text())
    assert meta["tiletrans"] == "google"


def test_terrain_zipped(tmp_path):
    """serialize.zip=true：瓦片 gzip 压缩，解压后仍可解码。"""
    out = _run_task(tmp_path, zipped=True)
    raw = (out / "3/12/5.terrain").read_bytes()
    assert raw[:2] == b"\x1f\x8b"
    from cesiumlab.storage.sqlite import gzip_decompress
    d = decode_terrain(gzip_decompress(raw))
    assert d["vertexCount"] == N * N
    meta = json.loads((out / "meta.json").read_text())
    assert meta["ziped"] is True

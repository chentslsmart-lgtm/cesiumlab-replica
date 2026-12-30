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


def test_terrain_triangle_winding_matches_cesium(tmp_path):
    """三角绕序必须为 u 东 / v 北平面逆时针（cross > 0），
    使 ENU 面法线朝上；顺时针会被 Cesium 球面背面剔除（浏览器实测 dotUp=-0.97）。"""
    out = _run_task(tmp_path)
    for rel in ("0/1/0.terrain", "3/12/5.terrain", "3/13/5.terrain"):
        d = decode_terrain((out / rel).read_bytes())
        idx = np.array(d["indices"], dtype=np.int64).reshape(-1, 3)
        u = np.array(d["u"], dtype=np.float64)[idx]
        v = np.array(d["v"], dtype=np.float64)[idx]
        cross = (u[:, 1] - u[:, 0]) * (v[:, 2] - v[:, 0]) - \
            (u[:, 2] - u[:, 0]) * (v[:, 1] - v[:, 0])
        assert (cross > 0).all(), f"{rel}: {(cross <= 0).sum()} 个绕序错误三角形"


def test_terrain_root_synthesis_and_metadata(tmp_path):
    """z=0 缺失根瓦片合成（零高程，specs/01 §5 missedTopTile）；每瓦片带
    metadata 扩展（id=4），available 逐级给出后代范围（Cesium metadataAvailability）。"""
    out = _run_task(tmp_path)
    # 0/0/0 为合成零高程瓦片
    d0 = decode_terrain((out / "0" / "0" / "0.terrain").read_bytes())
    assert d0["vertexCount"] == N * N
    assert d0["minH"] == 0.0 and d0["maxH"] == 0.0
    assert d0["metadata"] == {"available": []}
    # 0/1/0 有后代：available[k] 指向 z=1..3 的后代（对象形式，TMS y）
    d1 = decode_terrain((out / "0" / "1" / "0.terrain").read_bytes())
    meta = d1["metadata"]
    assert meta is not None and len(meta["available"]) == 3
    assert meta["available"][0] == [{"startX": 3, "startY": 1, "endX": 3, "endY": 1}]
    assert meta["available"][1] == [{"startX": 6, "startY": 2, "endX": 6, "endY": 2}]
    assert meta["available"][2] == [{"startX": 12, "startY": 5, "endX": 13, "endY": 5}]
    # 叶子瓦片无后代；扩展段不影响解码出的网格
    leaf = decode_terrain((out / "3" / "12" / "5.terrain").read_bytes())
    assert leaf["metadata"] == {"available": []}
    assert leaf["vertexCount"] == N * N
    # layer.json 保持 specs/01 §9.1 schema（metadataAvailability=10，extensions 仅列适用项）
    layer = json.loads((out / "layer.json").read_text())
    assert layer["metadataAvailability"] == 10
    assert layer["extensions"] == ["octvertexnormals"]
    assert [0, 1, 0, 0] in layer["available"][0]  # 合成后 z0 两个根瓦片均可用

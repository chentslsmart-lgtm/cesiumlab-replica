"""heightmap 高度图测试（对照 specs/03；验收标准 #5）。

源 DEM：4326，lon 100–104 / lat 28–34，坡面 h=(lon-100)*1000+(lat-30)*100。
网格 W=H=14（sectionSize=7 × sectionNumber=2），resolution=1000m。
"""
from __future__ import annotations

import json
import math

import numpy as np
import pytest
import tifffile
from PIL import Image
from pyproj import Geod

from cesiumlab.tasks import run_task
from cesiumlab.tasks.heightmap import FLT_MAX, init_options

RES = 0.01
W = H = 14
GRID_RES = 1000.0


def _write_dem(path, min_x=100.0, max_y=34.0, w=400, h=600):
    # 像元值写在像元中心（与 STGdalInput 采样约定一致）
    lon = min_x + (np.arange(w) + 0.5) * RES
    lat = max_y - (np.arange(h) + 0.5) * RES
    LON, LAT = np.meshgrid(lon, lat)  # 行自北向南
    data = ((LON - 100.0) * 1000.0 + (LAT - 30.0) * 100.0).astype(np.float32)
    tifffile.imwrite(path, data, photometric="minisblack", extratags=[
        (33550, 12, 3, (RES, RES, 0.0), True),
        (33922, 12, 6, (0.0, 0.0, 0.0, min_x, max_y, 0.0), True),
        (34735, 3, 12, (1, 1, 0, 3, 1024, 0, 1, 2, 2048, 0, 1, 4326), True),
    ])


def _task(src, out, lon=102.0, lat=31.0, height=50.0):
    return {
        "type": "heightmap",
        "terrains": [{"file": str(src)}],
        "options": {"resolution": GRID_RES, "sectionSize": 7,
                    "sectionNumberX": 2, "sectionNumberY": 2,
                    "lonLatHeight": f"{lon},{lat},{height}"},
        "output": str(out),
    }


def _ramp(lon, lat):
    return (lon - 100.0) * 1000.0 + (lat - 30.0) * 100.0


def _expected_grid(lon0=102.0, lat0=31.0, height=50.0):
    """独立重算期望高度图：ENU 网格公式 + 测地线正算 + 源 DEM 值直接取角。"""
    geod = Geod(ellps="WGS84")
    hs = np.zeros((H, W))
    ok = np.zeros((H, W), dtype=bool)
    for row in range(H):
        y_local = ((H // 2 - row) - 0.5) * GRID_RES
        for col in range(W):
            x_local = ((col - W // 2) + 0.5) * GRID_RES
            lon, lat, _ = geod.fwd(lon0, lat0,
                                   math.degrees(math.atan2(x_local, y_local)),
                                   math.hypot(x_local, y_local))
            if 100.0 <= lon <= 104.0 and 28.0 <= lat <= 34.0:
                ok[row, col] = True
                hs[row, col] = _ramp(lon, lat) - height
    return hs, ok


def test_heightmap_options_validation():
    assert init_options({})["width"] == 504          # native 默认 63×8
    o = init_options({"sectionSize": 63, "sectionNumberX": 5, "sectionNumberY": 5})
    assert (o["width"], o["height_px"]) == (315, 315)  # UI 默认
    assert init_options({"resolution": 0.001}) is None
    assert init_options({"sectionSize": 9}) is None
    assert init_options({"sectionSize": 63, "sectionNumberX": 1}) is None
    assert init_options({"sectionSize": 63, "sectionNumberX": 33}) is None   # > 32
    assert init_options({"sectionSize": 63, "sectionNumberX": 131}) is None  # ≥ 8191
    assert init_options({"lonLatHeight": "200,0,0"}) is None                 # lon 越界


def test_heightmap_png_roundtrip(tmp_path):
    src = tmp_path / "dem.tif"
    _write_dem(src)
    out = tmp_path / "hm.png"
    assert run_task(_task(src, out), log=lambda *_: None)

    img = Image.open(out)
    assert img.mode == "I;16"
    assert img.size == (W, H)
    arr = np.asarray(img).astype(np.int64)

    expected, ok = _expected_grid()
    assert ok.all()  # 网格全部落在 DEM 内
    min_z, max_z = expected.min(), expected.max()
    rng = (max_z - min_z) or 1.0

    # 像素值反算高程 vs 解析坡面 ≤ 2 DN
    deq = min_z + arr / 65535.0 * rng
    tol = 2.0 * rng / 65535.0
    assert np.abs(deq - expected).max() <= tol, \
        f"max err {np.abs(deq - expected).max():.5f} m (tol {tol:.5f})"
    # DN 级一致（截断 + 平面近似的浮点噪声 ≤ 2 DN）
    v_exp = np.trunc((expected - min_z) / rng * 65535.0)
    assert np.abs(arr - v_exp).max() <= 2
    # 归一化：有 0 也有 65535
    assert arr.min() == 0 and arr.max() == 65535
    # 方向：row0 最北（lat 随行减小 → 坡面高度递减），col 增大（东移 → 递增）
    assert arr[0].mean() > arr[-1].mean()
    assert arr[:, -1].mean() > arr[:, 0].mean()


def test_heightmap_uesetting(tmp_path):
    src = tmp_path / "dem.tif"
    _write_dem(src)
    out = tmp_path / "hm.png"
    assert run_task(_task(src, out), log=lambda *_: None)
    expected, _ = _expected_grid()
    min_z, max_z = expected.min(), expected.max()

    setting = json.loads((tmp_path / "hm.uesetting").read_text())
    assert list(setting) == ["CesiumGeoreference", "Landscape", "Options",
                            "minHeight", "maxHeight"]
    assert setting["CesiumGeoreference"] == {"Longitude": 102.0, "Latitude": 31.0,
                                             "Height": 50.0}
    opt = setting["Options"]
    assert (opt["Width"], opt["Height"]) == (14, 14)
    assert opt["SectionSize"] == 7 and opt["SectionNumberX"] == 2
    ls = setting["Landscape"]
    assert ls["PositionX"] == pytest.approx(7 * (-1000.0 * 100.0), rel=1e-6)
    assert ls["PositionY"] == pytest.approx(7 * (-1000.0 * 100.0), rel=1e-6)
    assert ls["PositionZ"] == pytest.approx((min_z + max_z) * 0.5 * 100.0, abs=0.05)  # float32 中间精度
    assert ls["ScaleX"] == pytest.approx(100000.0, rel=1e-6)
    assert ls["ScaleY"] == pytest.approx(100000.0, rel=1e-6)
    assert ls["ScaleZ"] == pytest.approx((max_z - min_z) * 100.0 * 0.5 / 255.0, rel=1e-6)
    assert setting["minHeight"] == pytest.approx(min_z, abs=0.01)
    assert setting["maxHeight"] == pytest.approx(max_z, abs=0.01)


def test_heightmap_partial_nodata(tmp_path):
    """原点东移至 DEM 东边界附近：部分采样失败 → FLT_MAX → 像素 0，min/max 只含成功值。"""
    src = tmp_path / "dem.tif"
    _write_dem(src)  # 东边界 lon=104.0
    out = tmp_path / "hm.png"
    assert run_task(_task(src, out, lon=104.02), log=lambda *_: None)
    arr = np.asarray(Image.open(out)).astype(np.int64)
    assert (arr == 0).any()  # 失败采样 → minZ → 0
    setting = json.loads((tmp_path / "hm.uesetting").read_text())
    # 成功采样集中在 lon∈[103.96,104.0]、lat∈[30.94,31.06] → 高程 ~3930..4110
    assert 3900.0 < setting["minHeight"] < 4120.0
    assert setting["maxHeight"] < 4120.0
    assert setting["minHeight"] < setting["maxHeight"]


def test_heightmap_all_samples_failed(tmp_path):
    """原点完全在 DEM 外：全部采样失败 → minZ>maxZ → 任务失败。"""
    src = tmp_path / "dem.tif"
    _write_dem(src)
    out = tmp_path / "hm.png"
    assert not run_task(_task(src, out, lon=105.0), log=lambda *_: None)
    assert not out.exists()

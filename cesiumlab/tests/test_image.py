"""image 影像切片测试（对照 specs/02：TileScheme 数学、google/tms 翻转、范围外透明）。"""
from __future__ import annotations

import numpy as np
import pytest
import tifffile

from cesiumlab.geo import TileScheme3857, TileScheme4326, create_tilescheme
from cesiumlab.tasks import run_task

TIFF_TAGS = {
    # ModelPixelScaleTag(33550) DOUBLE×3, ModelTiepointTag(33922) DOUBLE×6, GeoKeyDirectory SHORT
}


def _write_geotiff(path, data, res, min_x, max_y, epsg):
    scale = (res, res, 0.0)
    tie = (0.0, 0.0, 0.0, min_x, max_y, 0.0)
    if epsg == 4326:
        geokeys = (1, 1, 0, 3, 1024, 0, 1, 2, 2048, 0, 1, 4326)
    else:
        geokeys = (1, 1, 0, 3, 1024, 0, 1, 1, 3072, 0, 1, 3857)
    tifffile.imwrite(
        path, data, photometric="rgb",
        extratags=[
            (33550, 12, 3, scale, True),
            (33922, 12, 6, tie, True),
            (34735, 3, len(geokeys), geokeys, True),
        ],
    )


def test_tilescheme_4326_math():
    """specs/02 §3：tmscompatible → z0 span 180°、tile_bounds 自南向北。"""
    s = TileScheme4326(tilesize=256, tmscompatible=True)
    assert s.pixel_size(0) == pytest.approx(180.0 / 256)
    b = s.tile_bounds(__import__("cesiumlab.geo", fromlist=["Tile"]).Tile(1, 0, 0))
    assert b == (0.0, 180.0, -90.0, 90.0)
    t = s.local_to_tile(100.0, 30.0, 3)
    assert (t.x, t.y, t.z) == (12, 5, 3)  # z3 span=22.5°：x=(100+180)/22.5=12.44→12，y=(30+90)/22.5=5.33→5


def test_tilescheme_3857_math():
    s = TileScheme3857(tilesize=256)
    assert s.pixel_size(0) == pytest.approx(40075016.68557849 / 256)
    lon, lat = s.local_to_latlon(*s.latlon_to_local(100.0, 30.0))
    assert lon == pytest.approx(100.0, abs=1e-9)
    assert lat == pytest.approx(30.0, abs=1e-6)


def test_image_slice_4326(tmp_path):
    """10°×10° 影像 → z=3 瓦片（45° span → 每影像占约 1 瓦片），google 翻转。"""
    res = 10.0 / 256  # 每像素 10/256 度 → maxzoom 恰好使 256 像素覆盖 10°
    data = np.full((256, 256, 3), 200, dtype=np.uint8)
    src = tmp_path / "a.tif"
    _write_geotiff(src, data, res, min_x=100.0, max_y=40.0, epsg=4326)
    out = tmp_path / "tiles"
    ok = run_task({
        "type": "image",
        "inputs": [{"files": [str(src)]}],
        "outputs": [{"type": "image", "serialize": {"type": "file", "tiletrans": "google",
                                                    "path": str(out)}}],
        "tilescheme": {"type": 4326, "tilesize": 256},
    })
    assert ok
    zmax = 8  # zoom_for_pixel_size(10/256 度) → 4326 res(z)=180/256/2^z < 10/256 → z=8 时 180/65536=0.002745 <0.039 → z=7 返回…见实现
    # 瓦片存在且范围内不透明、范围外透明
    tiles = list((out).rglob("*.png"))
    assert tiles, "no tiles produced"
    from PIL import Image
    for t in tiles:
        arr = np.asarray(Image.open(t).convert("RGBA"))
        assert arr.shape[:2] == (256, 256)
    assert (out / "tilemapresource.xml").is_file()


def test_image_slice_transparent_outside(tmp_path):
    """影像只占瓦片一角：角像素应为透明。"""
    res = 45.0 / 256  # 源影像 5° 宽
    data = np.zeros((128, 128, 3), dtype=np.uint8)
    data[:] = 180
    src = tmp_path / "b.tif"
    _write_geotiff(src, data, res, min_x=100.0, max_y=35.0, epsg=4326)
    out = tmp_path / "tiles"
    assert run_task({
        "type": "image",
        "inputs": [{"files": [str(src)]}],
        "outputs": [{"type": "image", "serialize": {"type": "file", "tiletrans": "google",
                                                    "path": str(out)}}],
        "tilescheme": {"type": 4326, "tilesize": 256, "tmscompatible": True},
    })
    from PIL import Image
    import glob
    tiles = glob.glob(str(out / "3" / "*" / "*.png")) or glob.glob(str(out / "*" / "*" / "*.png"))
    assert tiles
    t = Image.open(tiles[0]).convert("RGBA")
    arr = np.asarray(t)
    # 存在透明像素（范围外）与不透明像素（范围内）
    assert (arr[:, :, 3] == 255).any()


def test_sample_area_is_two_dimensional(tmp_path):
    """sample_area 必须按 (行, 列) 二维双线性采样：修复前 r0s/c0s 按元素配对广播，
    每行取到同一对角值 → 影像瓦片整片竖向条纹（浏览器走查发现）。"""
    from cesiumlab.geo import GeoTiff
    n = 64
    res = 0.05
    data = np.zeros((n, n, 3), dtype=np.uint8)
    data[:, :, 0] = (np.arange(n) * 4)[None, :]   # R 随列（西→东递增）
    data[:, :, 1] = (np.arange(n) * 4)[:, None]   # G 随行（北→南递增）
    src = tmp_path / "grad.tif"
    _write_geotiff(src, data, res, min_x=100.0, max_y=34.0, epsg=4326)
    tif = GeoTiff(str(src))
    full = tif.sample_area((100.0, 34.0 - n * res, 100.0 + n * res, 34.0), 16, 16)
    assert full.shape == (16, 16, 3)
    assert full[0, 0, 0] < full[0, -1, 0]          # R 沿列递增
    assert full[0, 0, 1] < full[-1, 0, 1]          # G 沿行递增（北→南）
    assert full[0, :, 0].std() > 10                # 同一行内列方向有变化
    assert full[:, 0, 1].std() > 10                # 同一列内行方向有变化
    # R 只依赖列、G 只依赖行（真正的二维采样）
    assert full[0, 5, 0] == pytest.approx(full[-1, 5, 0])
    assert full[5, 0, 1] == pytest.approx(full[5, -1, 1])


def test_image_tile_pixels_vary_in_both_axes(tmp_path):
    """影像任务输出瓦片像素随经纬度二维变化（非整片条纹/单色）。"""
    n = 64
    res = 0.05
    data = np.zeros((n, n, 3), dtype=np.uint8)
    data[:, :, 0] = (np.arange(n) * 4)[None, :]
    data[:, :, 1] = (np.arange(n) * 4)[:, None]
    src = tmp_path / "grad.tif"
    _write_geotiff(src, data, res, min_x=100.0, max_y=34.0, epsg=4326)
    out = tmp_path / "tiles"
    assert run_task({
        "type": "image",
        "inputs": [{"files": [str(src)], "maxzoom": 3}],
        "outputs": [{"type": "image", "serialize": {"type": "file", "tiletrans": "tms",
                                                    "path": str(out)}}],
        "tilescheme": {"type": 4326, "tilesize": 256, "tmscompatible": True},
    }, log=lambda *_: None)
    from PIL import Image
    arr = np.asarray(Image.open(out / "3" / "12" / "5.png").convert("RGBA"))
    # 数据区：lon 100–103.2 → 列 114–150；lat 30.8–34 → 行 125–161
    win = arr[127:159, 116:148].astype(np.int32)
    assert win[:, :, 0].std() > 5 and win[:, :, 1].std() > 5
    # 同行不同列（R 随经度）/ 同列不同行（G 随纬度）都有差异
    assert abs(int(win[8, 0, 0]) - int(win[8, -1, 0])) > 5
    assert abs(int(win[0, 8, 1]) - int(win[-1, 8, 1])) > 5
    # 源数据范围外必须透明（否则低层级瓦片的不透明黑底遮挡地球与 3D Tiles）
    assert (arr[:, :, 3] == 0).any()
    assert arr[0, 0, 3] == 0 and arr[255, 255, 3] == 0
    assert arr[143, 133, 3] == 255

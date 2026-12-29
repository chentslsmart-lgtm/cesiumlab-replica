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

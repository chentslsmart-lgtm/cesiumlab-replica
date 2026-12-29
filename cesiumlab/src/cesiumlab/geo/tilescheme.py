"""TileScheme —— 影像/地形瓦片方案数学（对照 specs/02 §3）。

内部网格统一 **TMS 对齐**（y 自南向北递增）；`google`（XYZ 北上）翻转在序列化层做。
- 3857：origin=20037508.342789244，initRes=40075016.68557849/tilesize
- 4326：tmscompatible=True → initRes=180/tilesize（z0 为 2×1 瓦片）；False → 360/tilesize
"""
from __future__ import annotations

from dataclasses import dataclass

ORIGIN_3857 = 20037508.342789244
WORLD_3857 = 40075016.68557849


@dataclass(frozen=True)
class Tile:
    x: int
    y: int
    z: int


class TileScheme3857:
    EPSG = 3857

    def __init__(self, tilesize: int = 256, **_):
        self.tilesize = tilesize
        self.init_res = WORLD_3857 / tilesize

    def pixel_size(self, z: int) -> float:
        return self.init_res / (1 << (z & 31))

    def tile_bounds(self, t: Tile):
        """返回 (minX, maxX, minY, maxY)，y 自南向北。"""
        ps = self.pixel_size(t.z)
        span = self.tilesize * ps
        return (t.x * span - ORIGIN_3857, (t.x + 1) * span - ORIGIN_3857,
                t.y * span - ORIGIN_3857, (t.y + 1) * span - ORIGIN_3857)

    def local_to_tile(self, x: float, y: float, z: int) -> Tile:
        ps = self.pixel_size(z)
        tx = int((x + ORIGIN_3857) / ps / self.tilesize)
        ty = int((y + ORIGIN_3857) / ps / self.tilesize)
        return Tile(tx, ty, z)

    def latlon_to_local(self, lon: float, lat: float):
        x = lon * ORIGIN_3857 / 180.0
        import math
        y = math.log(math.tan((90.0 + lat) * math.pi / 360.0)) * ORIGIN_3857 / math.pi
        return x, y

    def local_to_latlon(self, x: float, y: float):
        import math
        lon = x / ORIGIN_3857 * 180.0
        lat = (2 * math.atan(math.exp(y / ORIGIN_3857 * math.pi)) - math.pi / 2) * 180.0 / math.pi
        return lon, lat

    def zoom_for_pixel_size(self, res: float) -> int:
        for i in range(32):
            if self.pixel_size(i) < res:
                return max(i - 1, 0)
        return 32


class TileScheme4326(TileScheme3857):
    EPSG = 4326

    def __init__(self, tilesize: int = 256, tmscompatible: bool = True, **_):
        self.tilesize = tilesize
        self.tmscompatible = tmscompatible
        self.init_res = (180.0 if tmscompatible else 360.0) / tilesize

    def tile_bounds(self, t: Tile):
        ps = self.pixel_size(t.z)
        span = self.tilesize * ps
        return (t.x * span - 180.0, (t.x + 1) * span - 180.0,
                t.y * span - 90.0, (t.y + 1) * span - 90.0)

    def local_to_tile(self, x: float, y: float, z: int) -> Tile:
        ps = self.pixel_size(z)
        return Tile(int((x + 180.0) / ps / self.tilesize),
                    int((y + 90.0) / ps / self.tilesize), z)

    def latlon_to_local(self, lon: float, lat: float):
        return lon, lat

    def local_to_latlon(self, x: float, y: float):
        return x, y


def create_tilescheme(tilescheme: dict):
    """task["tilescheme"] → 方案对象。type 为整数 3857/4326（specs/02 §1）。"""
    t = tilescheme or {}
    ttype = t.get("type", 3857)
    if isinstance(ttype, str) and ttype.strip().lower() in ("4326", "epsg:4326", "wgs84"):
        ttype = 4326
    elif isinstance(ttype, str):
        ttype = 3857
    tilesize = int(t.get("tilesize", 256))
    if ttype == 4326:
        return TileScheme4326(tilesize=tilesize, tmscompatible=bool(t.get("tmscompatible", True)))
    return TileScheme3857(tilesize=tilesize)

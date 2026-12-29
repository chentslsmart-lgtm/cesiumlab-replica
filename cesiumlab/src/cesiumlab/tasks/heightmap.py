"""heightmap 高度图导出（对照 specs/03）。

- ENU 采样网格：row0=最北（yLocal=(H/2-row-0.5)*res），col0=最西（xLocal=(col-W/2+0.5)*res），
  W=sectionSize*sectionNumberX，H=sectionSize*sectionNumberY（对照 §3/§4）。
- ENU→经纬度：WGS84 测地线正算（对照官方 eastNorthUpMatrix+Transform 的椭球精确语义）。
- h = terrainH(lon,lat) - options.height；采样失败 → FLT_MAX 哨兵（编码为 minZ → 像素 0）。
- PNG：16 位灰度；v = trunc((h-minZ)/range*65535)，range=max(maxZ-minZ, 1.0)（§6）。
- .uesetting：与 PNG 同目录同名，字段/公式按 §7（float32 中间精度按 native 复刻）。
- 地形源首期仅 STGdalInput 语义（GeoTIFF/DEM 栅格；非 4326 源按点变换采样，等价于
  官方 warp-to-4326 后查询）；.pak / 散列 terrain 目录 / tileset.json 输入如实报不支持。
- 官方 fopen 失败会静默跳过写 PNG；复刻版改为自动创建父目录（偏差已注明）。
"""
from __future__ import annotations

import json
import math
import struct
from pathlib import Path

import numpy as np

FLT_MAX = struct.unpack("<f", b"\xff\x7f\x7f\x7f")[0]  # 0x7f7fffff，native 哨兵

SECTION_SIZES = (7, 15, 31, 63, 127, 255)


def _f32(x) -> float:
    return float(np.float32(x))


def init_options(options: dict, log=print):
    """对照 specs/03 §3 FUN_140013310：校验 + 计算 width/height；失败返回 None。"""
    o = dict(options or {})
    resolution = 1.0
    if "resolution" in o:
        resolution = float(o["resolution"])
        if resolution <= 0.01:
            log("resolution <= 0.01")
            return None
    section_size = int(o.get("sectionSize", 63))
    if section_size not in SECTION_SIZES:
        log("sectionSize invalid (must be one of 7/15/31/63/127/255)")
        return None
    num_x = int(o.get("sectionNumberX", 8))
    num_y = int(o.get("sectionNumberY", 8))
    for name, n in (("sectionNumberX", num_x), ("sectionNumberY", num_y)):
        if n < 2 or n * section_size >= 8191:
            log(f"{name} <= 1 || {name} * sectionSize >= 8191")
            return None
        if n > 32:
            log(f"{name} > 32")
            return None
    lon = lat = height = 0.0
    llh = o.get("lonLatHeight")
    if isinstance(llh, str):
        parts = [p.strip() for p in llh.split(",")]
        if len(parts) == 3:
            lon, lat, height = float(parts[0]), float(parts[1]), float(parts[2])
    else:
        lon = float(o.get("lon", 0.0))
        lat = float(o.get("lat", 0.0))
        height = float(o.get("height", 0.0))
    if not (math.isfinite(lon) and -180.0 <= lon <= 180.0
            and math.isfinite(lat) and -90.0 <= lat <= 90.0
            and math.isfinite(height)):
        log("lonLatHeight invalid")
        return None
    return {
        "resolution": resolution, "sectionSize": section_size,
        "sectionNumberX": num_x, "sectionNumberY": num_y,
        "lon": lon, "lat": lat, "height": height,
        "width": section_size * num_x, "height_px": section_size * num_y,
    }


class _GdalSource:
    """STGdalInput 语义（specs/03 §5.3）：边界检查 + 2×2 窗口三角形插值。

    像元值按中心约定（与 GeoTiff.sample_points 一致）；对角线切分取
    (0,0)-(1,1) 反对角两侧两三角形的重心坐标插值。
    """

    def __init__(self, tif):
        self.tif = tif
        self._tr = None
        if tif.epsg not in (0, 4326):
            from pyproj import Transformer
            self._tr = Transformer.from_crs("EPSG:4326", f"EPSG:{tif.epsg}", always_xy=True)

    def get_height(self, lon: float, lat: float):
        tif = self.tif
        x, y = (self._tr.transform(lon, lat) if self._tr is not None else (lon, lat))
        if not (tif.min_x <= x <= tif.max_x and tif.min_y <= y <= tif.max_y):
            return None
        d = tif.data[:, :, 0].astype(np.float64)
        h, w = d.shape
        fc = (x - tif.min_x) / tif.res_x - 0.5
        fr = (tif.max_y - y) / tif.res_y - 0.5
        c0 = min(max(int(math.floor(fc)), 0), w - 2)
        r0 = min(max(int(math.floor(fr)), 0), h - 2)
        fx = min(max(fc - c0, 0.0), 1.0)
        fy = min(max(fr - r0, 0.0), 1.0)
        p00 = d[r0, c0]
        p10 = d[r0, c0 + 1]      # 同排（北侧）东邻
        p01 = d[r0 + 1, c0]      # 南侧
        p11 = d[r0 + 1, c0 + 1]
        if fx + fy <= 1.0:
            return float(p00 + (p10 - p00) * fx + (p01 - p00) * fy)
        return float(p11 + (p01 - p11) * (1.0 - fx) + (p10 - p11) * (1.0 - fy))


def _build_sources(terrains, log):
    """对照 specs/03 §5.1：tileset.json/pak/目录输入首期不支持，仅 GDAL 栅格。"""
    sources = []
    for el in terrains:
        f = (el or {}).get("file")
        if not f:
            continue
        s = str(f)
        if "tileset.json" in s or s.lower().endswith(".pak") or Path(s).is_dir():
            log(f"heightmap: terrain source not supported in phase 1 (GDAL raster only): {s}")
            continue
        from ..geo import GeoTiff
        sources.append(_GdalSource(GeoTiff(s)))
    return sources


def run(task: dict, log=print) -> bool:
    opts = init_options(task.get("options"), log)
    if opts is None:
        log("options.init failed")
        return False
    terrains = task.get("terrains")
    if not isinstance(terrains, list) or not terrains:
        log("SampleTerrain::init config.is_array() array")
        return False
    sources = _build_sources(terrains, log)
    if not sources:
        log('sample->init(task["terrains"] failed')
        return False
    out = task.get("output")
    if not isinstance(out, str) or not out:
        log("outputFile.empty()")
        return False

    W, H, res = opts["width"], opts["height_px"], opts["resolution"]
    # 采样网格（specs/03 §4）：行 0 最北，列 0 最西
    x_local = ((np.arange(W) - W // 2) + 0.5) * res            # 西→东
    y_local = ((H // 2 - np.arange(H)) - 0.5) * res            # 北→南
    X, Y = np.meshgrid(x_local, y_local)                        # (H, W)
    from pyproj import Geod
    geod = Geod(ellps="WGS84")
    lon_g, lat_g, _ = geod.fwd(np.full(X.shape, opts["lon"]),
                               np.full(X.shape, opts["lat"]),
                               np.degrees(np.arctan2(X, Y)), np.hypot(X, Y))
    log(f"option config sucess,width:{W} height:{H}")

    heights = np.full((H, W), FLT_MAX)
    min_z, max_z = FLT_MAX, -FLT_MAX
    for r in range(H):
        for c in range(W):
            th = None
            for src in reversed(sources):  # 官方 push_front → 数组末项优先
                th = src.get_height(lon_g[r, c], lat_g[r, c])
                if th is not None:
                    break
            if th is not None:
                h = th - opts["height"]
                heights[r, c] = h
                min_z = min(min_z, h)
                max_z = max(max_z, h)
    if min_z > max_z:
        log("minH > maxH")
        return False
    rng = (max_z - min_z) if (max_z - min_z) > 0.0 else 1.0
    log(f"minZ:{min_z},maxZ:{max_z}")
    log(f"z range:{rng}")

    # PNG：16 位灰度，row0=北/顶；失败采样 → minZ → 像素 0（specs/03 §6）
    v = np.trunc((np.where(heights == FLT_MAX, min_z, heights) - min_z) / rng * 65535.0)
    v = np.clip(v, 0, 65535).astype(np.uint16)
    outp = Path(out)
    outp.parent.mkdir(parents=True, exist_ok=True)
    from PIL import Image
    Image.fromarray(v).save(outp)  # uint16 灰度 → PNG 16-bit（自动 I;16 模式）

    # .uesetting（specs/03 §7，float32 中间精度复刻）
    resf = np.float32(res)
    px = float(np.float32(W // 2) * np.float32(-resf * np.float32(100.0)))
    py = float(np.float32(H // 2) * np.float32(-resf * np.float32(100.0)))
    pz = float(np.float32(np.float32(min_z) + np.float32(max_z)) * np.float32(0.5)) * 100.0
    sx = float(np.float32(resf * np.float32(100.0)))
    dz = float(np.float32(max_z) - np.float32(min_z))
    doc = {
        "CesiumGeoreference": {
            "Longitude": opts["lon"], "Latitude": opts["lat"], "Height": opts["height"],
        },
        "Landscape": {
            "PositionX": px, "PositionY": py, "PositionZ": pz,
            "ScaleX": sx, "ScaleY": sx,
            "ScaleZ": dz * 100.0 * 0.5 / 255.0,
        },
        "Options": {
            "Width": W, "Height": H, "Resolution": float(resf),
            "SectionSize": opts["sectionSize"],
            "SectionNumberX": opts["sectionNumberX"], "SectionNumberY": opts["sectionNumberY"],
        },
        "minHeight": float(np.float32(min_z)),
        "maxHeight": float(np.float32(max_z)),
    }
    setting = outp.with_suffix(".uesetting")
    setting.write_text(json.dumps(doc, indent=4, ensure_ascii=False), encoding="utf-8")
    log(f"save settingfile:{setting}")
    log("finished")
    return True

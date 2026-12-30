"""GeoTIFF 读取（tifffile 实现，无系统 GDAL 依赖）。

支持北朝上（north-up）GeoTIFF：ModelPixelScale(33550) + ModelTiepoint(33922) + GeoKeyDirectory(34735)。
解析 EPSG：GTModelTypeGeoKey(1024)=2 地理 → GeographicTypeGeoKey(2048)；=1 投影 → ProjectedCSTypeGeoKey(3072)。
"""
from __future__ import annotations

import numpy as np
import tifffile

TAG_PIXEL_SCALE = 33550
TAG_TIEPOINT = 33922
TAG_GEOKEYS = 34735


class GeoTiff:
    """北朝上 GeoTIFF：data[row, col]（row 自北向南），bounds=(minX,minY,maxX,maxY)。"""

    def __init__(self, path: str):
        with tifffile.TiffFile(path) as tf:
            page = tf.pages[0]
            self.data = page.asarray()
            if self.data.ndim == 2:
                self.data = self.data[:, :, np.newaxis]
            self.epsg = 0
            self.res_x = self.res_y = 0.0
            self.min_x = self.min_y = self.max_x = self.max_y = 0.0
            self._parse_geo(page)

    def _parse_geo(self, page):
        tags = {t.code: t for t in page.tags.values()}
        scale = tags.get(TAG_PIXEL_SCALE)
        tie = tags.get(TAG_TIEPOINT)
        keys = tags.get(TAG_GEOKEYS)
        if keys is not None:
            k = keys.value
            i = 4
            while i + 3 < len(k) + 1 and i + 3 <= len(k):
                key_id, loc, cnt, val = k[i], k[i + 1], k[i + 2], k[i + 3]
                if key_id == 1024 and cnt == 1 and loc == 0:
                    self._model_type = val
                if key_id == 2048 and cnt == 1 and loc == 0:
                    self.epsg = val
                if key_id == 3072 and cnt == 1 and loc == 0:
                    self.epsg = val
                if key_id == 2048 and loc != 0:  # 值在 ASCII/ doubles 附加区：暂不支持
                    self.epsg = self.epsg or 0
                i += 4
        if scale is not None and tie is not None:
            self.res_x, self.res_y = float(scale.value[0]), float(scale.value[1])
            tp = tie.value  # (i,j,k, x,y,z)
            self.min_x = float(tp[3])
            self.min_y = float(tp[4]) - self.res_y * self.data.shape[0]
            self.max_x = self.min_x + self.res_x * self.data.shape[1]
            self.max_y = float(tp[4])
        else:
            raise ValueError(f"not a georeferenced GeoTIFF: missing pixel scale/tiepoint")

    @property
    def bounds(self):
        return (self.min_x, self.min_y, self.max_x, self.max_y)

    def sample_points(self, xs, ys) -> np.ndarray:
        """在给定坐标（与源同 SRS）处双线性采样，返回 broadcast 形状 + (bands,)。

        坐标 clamp 到栅格范围（半像素外取边缘像素值），供地形顶点网格使用：
        相邻瓦片在公共边以完全相同的坐标采样 → 高程逐点一致。
        """
        import numpy as np
        xs = np.asarray(xs, dtype=np.float64)
        ys = np.asarray(ys, dtype=np.float64)
        h, w = self.data.shape[:2]
        cols = np.clip((xs - self.min_x) / self.res_x - 0.5, 0.0, w - 1.0)
        rows = np.clip((self.max_y - ys) / self.res_y - 0.5, 0.0, h - 1.0)
        c0 = np.clip(np.floor(cols).astype(np.int64), 0, w - 2)
        r0 = np.clip(np.floor(rows).astype(np.int64), 0, h - 2)
        fc = cols - c0
        fr = rows - r0
        d = self.data.astype(np.float64)
        out = np.zeros(np.broadcast(xs, ys).shape + (self.data.shape[2],), dtype=np.float64)
        for band in range(self.data.shape[2]):
            v = (d[r0, c0, band] * (1 - fr) * (1 - fc) + d[r0, c0 + 1, band] * (1 - fr) * fc +
                 d[r0 + 1, c0, band] * fr * (1 - fc) + d[r0 + 1, c0 + 1, band] * fr * fc)
            out[..., band] = v
        return out

    def sample_area(self, bounds, out_w: int, out_h: int) -> np.ndarray:
        """按目标 bounds 双线性重采样为 (out_h, out_w, bands)。

        目标 bounds 与源同为投影/经纬度坐标（调用方负责 SRS 转换）。
        范围外填充 0。
        """
        import numpy as np
        x0, y0, x1, y1 = bounds
        h, w = self.data.shape[:2]
        # 目标像素中心 → 源连续坐标（自北向南行序：row = (maxY - y)/res）
        xs = np.linspace(x0, x1, out_w, endpoint=False) + (x1 - x0) / (2 * out_w)
        ys = np.linspace(y1, y0, out_h, endpoint=False) + (y0 - y1) / (2 * out_h)
        cols = (xs - self.min_x) / self.res_x - 0.5
        rows = (self.max_y - ys) / self.res_y - 0.5
        c0 = np.floor(cols).astype(np.int64); r0 = np.floor(rows).astype(np.int64)
        # 行/列方向分别广播成 (out_h, 1) 与 (1, out_w)，否则 r0s/c0s 会按元素配对
        # 广播成 (out_h,)，每行采样同一个对角值（影像切片整片条纹的错误来源）
        fc = (cols - c0)[None, :]
        fr = (rows - r0)[:, None]
        valid = ((c0 >= 0) & (c0 + 1 < w))[None, :] & ((r0 >= 0) & (r0 + 1 < h))[:, None]
        c0s = np.clip(c0, 0, w - 2)[None, :]; c1s = c0s + 1
        r0s = np.clip(r0, 0, h - 2)[:, None]; r1s = r0s + 1
        out = np.zeros((out_h, out_w, self.data.shape[2]), dtype=np.float64)
        d = self.data.astype(np.float64)
        for band in range(self.data.shape[2]):
            v = (d[r0s, c0s, band] * (1 - fr) * (1 - fc) + d[r0s, c1s, band] * (1 - fr) * fc +
                 d[r1s, c0s, band] * fr * (1 - fc) + d[r1s, c1s, band] * fr * fc)
            out[:, :, band] = np.where(valid, v, 0.0)
        return out

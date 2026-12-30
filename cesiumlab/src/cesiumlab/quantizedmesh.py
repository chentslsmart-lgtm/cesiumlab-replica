"""Quantized-Mesh 1.0 编码器（对照 specs/01 §8，byte-exact）。

- 88 字节头：center(3×f64, 中点经纬度+中高程→ECEF)、minH/maxH(f32)、bounding sphere(4×f64)、
  horizon occlusion point(3×f64；z<2 写 quiet NaN)
- 顶点 u/v/h 全 int16，三组 u16 zigzag 增量；h 量化 round((h-minH)*32767/(maxH-minH))
- 三角索引 u16 高水位编码；四边索引列表 west/south/east/north（u32 count + u16[]）
"""
from __future__ import annotations

import json
import math
import struct

# WGS84 椭球
_A = 6378137.0
_E2 = (2 - 1 / 298.257223563) * (1 / 298.257223563)  # 2f - f² = e²


def to_ecef(lon: float, lat: float, h: float):
    lam = math.radians(lon)
    phi = math.radians(lat)
    n = _A / math.sqrt(1 - _E2 * math.sin(phi) ** 2)
    return ((n + h) * math.cos(phi) * math.cos(lam),
            (n + h) * math.cos(phi) * math.sin(lam),
            (n * (1 - _E2) + h) * math.sin(phi))


def zigzag_encode(d: int) -> int:
    return (d << 1) ^ (d >> 15) if d >= 0 else ((-d) << 1) - 1


def _bounding_sphere_scaled(points):
    """缩放空间包围球（中心+半径，Ritter 近似：中心=均值，半径=最大距离）。"""
    n = len(points)
    cx = sum(p[0] for p in points) / n
    cy = sum(p[1] for p in points) / n
    cz = sum(p[2] for p in points) / n
    r = max(math.dist((cx, cy, cz), p) for p in points)
    return (cx, cy, cz), r


def horizon_occlusion_point(ecef_points, ellipsoid_center=(0.0, 0.0, 0.0)):
    """对照 Cesium HorizonOcclusionPoint：缩放空间（坐标/椭球半径）包围球 →
    指向椭球中心方向的球面点 → 逆缩放。"""
    radii = (_A, _A, _A * (1 - _E2))
    scaled = [((p[0] - ellipsoid_center[0]) / radii[0],
               (p[1] - ellipsoid_center[1]) / radii[1],
               (p[2] - ellipsoid_center[2]) / radii[2]) for p in ecef_points]
    (cx, cy, cz), r = _bounding_sphere_scaled(scaled)
    ex = -ellipsoid_center[0] / radii[0]
    ey = -ellipsoid_center[1] / radii[1]
    ez = -ellipsoid_center[2] / radii[2]
    dx, dy, dz = ex - cx, ey - cy, ez - cz
    m = math.dist((0, 0, 0), (dx, dy, dz)) or 1.0
    px, py, pz = cx + dx / m * r, cy + dy / m * r, cz + dz / m * r
    return (px * radii[0], py * radii[1], pz * radii[2])


def _oct_encode_enu_normals(hs, lon_west: float, lon_east: float,
                            lat_south: float, lat_north: float) -> bytes:
    """按高度网格计算 ENU 顶点法线并做八面体归一化编码（Cesium octvertexnormals，
    每顶点 2 字节，SNorm8 [-127..127]→[0..255]）。"""
    import numpy as np
    n_rows, n_cols = hs.shape
    lat_mid = math.radians((lat_south + lat_north) / 2.0)
    dx = max((lon_east - lon_west) * 111320.0 * math.cos(lat_mid) / max(n_cols - 1, 1), 1e-6)
    dy = max((lat_north - lat_south) * 110574.0 / max(n_rows - 1, 1), 1e-6)
    # 中心差分坡度（东向 / 北向），边界用单边差分
    dh_de = np.zeros_like(hs, dtype=np.float64)
    dh_dn = np.zeros_like(hs, dtype=np.float64)
    dh_de[:, 1:-1] = (hs[:, 2:] - hs[:, :-2]) / (2 * dx)
    dh_de[:, 0] = (hs[:, 1] - hs[:, 0]) / dx
    dh_de[:, -1] = (hs[:, -1] - hs[:, -2]) / dx
    dh_dn[1:-1, :] = (hs[2:, :] - hs[:-2, :]) / (2 * dy)
    dh_dn[0, :] = (hs[1, :] - hs[0, :]) / dy
    dh_dn[-1, :] = (hs[-1, :] - hs[-2, :]) / dy
    nx, ny, nz = -dh_de, -dh_dn, np.ones_like(hs, dtype=np.float64)
    inv = 1.0 / np.sqrt(nx * nx + ny * ny + nz * nz)
    nx, ny, nz = nx * inv, ny * inv, nz * inv
    l1 = np.abs(nx) + np.abs(ny) + np.abs(nz)
    ox, oy = nx / l1, ny / l1
    neg = nz < 0
    sn = lambda v: np.where(v >= 0, 1.0, -1.0)
    ox = np.where(neg, (1.0 - np.abs(oy)) * sn(ox), ox)
    oy = np.where(neg, (1.0 - np.abs(ox)) * sn(oy), oy)
    qx = np.clip(np.round((np.clip(ox, -1.0, 1.0) + 1.0) * 127.5), 0, 255).astype(np.uint8)
    qy = np.clip(np.round((np.clip(oy, -1.0, 1.0) + 1.0) * 127.5), 0, 255).astype(np.uint8)
    return np.stack([qx, qy], axis=-1).reshape(-1).tobytes()


def encode_terrain(lon_west: float, lon_east: float, lat_south: float, lat_north: float,
                   heights, z: int, edge_indices=None, uvs=None, normal_ext=None,
                   metadata=None, with_normals: bool = True):
    """编码一个 quantized-mesh 瓦片。

    heights: 顶点网格二维数组，row0=南（自南向北递增），col0=西；行列数=每边顶点数 N。
    metadata: 可选 dict → 追加 metadata 扩展（id=4，payload = u32 长度 + JSON），
      内容为 {"available": [[{startX,startY,endX,endY}, ...], ...]}（下一级起的可用范围，
      供 CesiumTerrainProvider 动态发现可用性，对应 layer.json 的 metadataAvailability）。
    返回 bytes。
    """
    import numpy as np
    hs = np.asarray(heights, dtype=np.float64)
    n_rows, n_cols = hs.shape  # (N+1, N+1)
    min_h = float(hs.min())
    max_h = float(hs.max())
    rng = (max_h - min_h) or 1.0

    lon_mid = (lon_west + lon_east) / 2.0
    lat_mid = (lat_south + lat_north) / 2.0
    h_mid = (min_h + max_h) / 2.0
    center = to_ecef(lon_mid, lat_mid, h_mid)

    # 顶点网格 ECEF（用于包围球/horizon）
    lat_step = (lat_north - lat_south) / max(n_rows - 1, 1)
    lon_step = (lon_east - lon_west) / max(n_cols - 1, 1)
    ecef = [to_ecef(lon_west + c * lon_step, lat_south + r * lat_step, hs[r, c])
            for r in range(n_rows) for c in range(n_cols)]
    all_ecef = ecef + [center]
    bx = max(p[0] for p in all_ecef) - min(p[0] for p in all_ecef)
    by = max(p[1] for p in all_ecef) - min(p[1] for p in all_ecef)
    bz = max(p[2] for p in all_ecef) - min(p[2] for p in all_ecef)
    radius = math.sqrt(bx * bx + by * by + bz * bz) / 2.0
    cx, cy, cz = center
    hop = (math.nan, math.nan, math.nan) if z < 2 else horizon_occlusion_point(all_ecef)

    header = struct.pack('<3d2f4d3d',
                         cx, cy, cz, min_h, max_h, cx, cy, cz, radius, *hop)
    assert len(header) == 88, len(header)

    # 顶点：u 东向、v 北向（row0=南 → v 直接按行）
    u = np.round(np.linspace(0, 32767, n_cols)).astype(np.int64)
    v = np.round(np.linspace(0, 32767, n_rows)).astype(np.int64)
    hq = np.round((hs - min_h) * 32767.0 / rng).astype(np.int64)
    vertex_count = n_rows * n_cols

    def zz_array(arr):
        out = bytearray()
        prev = 0
        for cur in arr:
            d = int(cur) - prev
            prev = int(cur)
            out += struct.pack('<H', zigzag_encode(d))
        return bytes(out)

    verts = (struct.pack('<I', vertex_count)
             + zz_array(np.tile(u, n_rows))
             + zz_array(np.repeat(v, n_cols))
             + zz_array(hq.reshape(-1)))

    # 三角索引：每 quad 两个三角，对角线按 (row+col)%2 交替（Cesium 惯例）。
    # 绕序必须是 u 东 / v 北平面逆时针（SW, SE, NW / SW, SE, NE）：
    # 经 Cesium 1.119 实测，原生高度图网格面法线朝上（dotUp≈+0.97），顺时针会被球面背面剔除。
    N_c, N_r = n_cols, n_rows
    tris = []
    for row in range(N_r - 1):
        for col in range(N_c - 1):
            i = row * N_c + col
            j = (row + 1) * N_c + col
            if (row + col) % 2 == 0:
                tris += [i, i + 1, j, i + 1, j + 1, j]
            else:
                tris += [i, i + 1, j + 1, i, j + 1, j]
    tri_count = len(tris) // 3
    # 高水位编码要求顶点按首次出现次序 0,1,2,… 引入（新索引必须恰为当前最高值），
    # 行主序网格编号不满足 → 先按索引流首次出现顺序重编号，顶点属性与边索引同步重映射
    # （与官方地形工具做法一致；u/v/h 随顶点重排，几何与解码结果不变）。
    seen: dict[int, int] = {}
    renum = []
    for vidx in tris:
        new = seen.get(vidx)
        if new is None:
            new = len(seen)
            seen[vidx] = new
        renum.append(new)
    order = [0] * vertex_count  # order[new] = old
    for old, new in seen.items():
        order[new] = old
    verts = (struct.pack('<I', vertex_count)
             + zz_array(np.tile(u, n_rows)[order])
             + zz_array(np.repeat(v, n_cols)[order])
             + zz_array(hq.reshape(-1)[order]))

    idx = bytearray()
    highest = 0
    for code_src in renum:
        code = highest - code_src
        idx += struct.pack('<H', code)
        if code == 0:
            highest += 1
    mesh = verts + struct.pack('<I', tri_count) + bytes(idx)

    # 四边索引：west/south/east/north（Cesium 约定：west/east 南→北，south/north 西→东；
    # 行序南→北 → row0 是南边，row N-1 是北边）。边内顶点按重编号后的索引写入，
    # 但保持沿边方向的顺序不变。
    def edge_list(idxs):
        b = struct.pack('<I', len(idxs))
        for i in idxs:
            b += struct.pack('<H', seen[i])
        return b
    west = [row * N_c for row in range(N_r)]                # col 0，南→北
    south = [c for c in range(N_c)]                         # row 0（南边），西→东
    east = [row * N_c + (N_c - 1) for row in range(N_r)]    # 末列，南→北
    north = [(N_r - 1) * N_c + c for c in range(N_c)]       # 末行（北边），西→东
    mesh += edge_list(west) + edge_list(south) + edge_list(east) + edge_list(north)

    # 扩展：octvertexnormals（id=1，layer.json 声明该扩展时必须逐顶点提供 2 字节，
    # 否则 Cesium 用 (0,0) 解码为朝下法线，地形光照全黑）
    if normal_ext is None and with_normals:
        all_normals = _oct_encode_enu_normals(hs, lon_west, lon_east, lat_south, lat_north)
        n2 = all_normals
        normal_ext = b"".join(n2[2 * old:2 * old + 2] for old in order)
    if normal_ext is not None:
        body = bytes(normal_ext)
        mesh += struct.pack('<BI', 1, len(body)) + body
    # 扩展：metadata（id=4；extensionLength = 4 + JSON 字节数，payload 首 4 字节为字符串长度）
    if metadata is not None:
        js = json.dumps(metadata, separators=(",", ":")).encode("utf-8")
        body = struct.pack('<I', len(js)) + js
        mesh += struct.pack('<BI', 4, len(body)) + body
    return header + mesh


def decode_terrain(data: bytes):
    """独立解码器（验收标准 4：可被独立解码器解析）。返回 dict。"""
    cx, cy, cz, min_h, max_h, bx, by, bz, r, hx, hy, hz = struct.unpack_from('<3d2f4d3d', data, 0)
    off = 88
    (vertex_count,) = struct.unpack_from('<I', data, off)
    off += 4
    vals = []
    for _ in range(3):
        prev = 0
        arr = []
        for _ in range(vertex_count):
            (code,) = struct.unpack_from('<H', data, off)
            off += 2
            d = (code >> 1) ^ -(code & 1)
            prev += d
            arr.append(prev)
        vals.append(arr)
    u, v, h = vals
    (tri_count,) = struct.unpack_from('<I', data, off)
    off += 4
    highest = 0
    indices = []
    for _ in range(tri_count * 3):
        (code,) = struct.unpack_from('<H', data, off)
        off += 2
        if code == 0:
            idx = highest
            highest += 1
        else:
            idx = highest - code
        indices.append(idx)
    edges = {}
    for name in ('west', 'south', 'east', 'north'):
        (cnt,) = struct.unpack_from('<I', data, off)
        off += 4
        e = list(struct.unpack_from(f'<{cnt}H', data, off)) if cnt else []
        off += 2 * cnt
        edges[name] = e
    # 尾部扩展段：u8 id + u32 len + payload（id 1=octvertexnormals, 2=watermask, 4=metadata）
    extensions = {}
    while off + 5 <= len(data):
        eid, elen = struct.unpack_from('<BI', data, off)
        off += 5
        payload = data[off:off + elen]
        off += elen
        if eid == 1:
            extensions['normals'] = payload
        elif eid == 2:
            extensions['watermask'] = payload
        elif eid == 4 and len(payload) >= 4:
            (slen,) = struct.unpack_from('<I', payload, 0)
            try:
                extensions['metadata'] = json.loads(payload[4:4 + slen].decode('utf-8'))
            except ValueError:
                pass
        else:
            extensions.setdefault('other', []).append((eid, payload))
    return {
        'center': (cx, cy, cz), 'minH': min_h, 'maxH': max_h,
        'boundingSphere': (bx, by, bz, r), 'horizon': (hx, hy, hz),
        'vertexCount': vertex_count, 'u': u, 'v': v, 'h': h,
        'triangleCount': tri_count, 'indices': indices, 'edges': edges,
        'extensions': extensions, 'metadata': extensions.get('metadata'),
    }

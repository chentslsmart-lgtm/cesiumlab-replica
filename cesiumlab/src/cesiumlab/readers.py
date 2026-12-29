"""净室输入读取器（二期任务共用）：OBJ/MTL、LAS、CSV 点、SHP/DBF 点、3DGS PLY。

全部按公开格式规范独立实现，不依赖 GDAL / laspy / pyshp 等第三方库。
"""
from __future__ import annotations

import math
import struct
from pathlib import Path

import numpy as np


# --------------------------------------------------------------------------
# OBJ / MTL
# --------------------------------------------------------------------------
def read_obj(path: str) -> dict:
    """读取 OBJ（v/vt/vn/f，支持负索引与 v/vt/vn 组合）；返回：
    positions (N,3) float64, normals (N,3)|None, uvs (N,2)|None, indices (T,3) uint32,
    texture bytes|None, texture_name str|None。
    顶点按 (v,vt,vn) 去重组合展开；未提供法线时用面法线（平直法线）。
    """
    p = Path(path)
    vs, vts, vns = [], [], []
    faces = []  # list of [(v_idx, vt_idx, vn_idx), ...] 0-based
    mtllib = None
    cur_tex = None
    for line in p.read_text(encoding="utf-8", errors="replace").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        tag = parts[0]
        if tag == "v":
            vs.append((float(parts[1]), float(parts[2]), float(parts[3])))
        elif tag == "vt":
            vts.append((float(parts[1]), float(parts[2])))
        elif tag == "vn":
            vns.append((float(parts[1]), float(parts[2]), float(parts[3])))
        elif tag == "mtllib":
            mtllib = " ".join(parts[1:])
        elif tag == "usemtl":
            pass
        elif tag == "f":
            poly = []
            for tok in parts[1:]:
                comps = tok.split("/")
                vi = int(comps[0])
                ti = int(comps[1]) if len(comps) > 1 and comps[1] else None
                ni = int(comps[2]) if len(comps) > 2 and comps[2] else None
                vi = vi - 1 if vi > 0 else len(vs) + vi
                if ti is not None:
                    ti = ti - 1 if ti > 0 else len(vts) + ti
                if ni is not None:
                    ni = ni - 1 if ni > 0 else len(vns) + ni
                poly.append((vi, ti, ni))
            # 扇形三角化（凸多边形）
            for k in range(1, len(poly) - 1):
                faces.append((poly[0], poly[k], poly[k + 1]))
    # 读取 MTL 中的贴图
    texture = None
    texture_name = None
    if mtllib:
        mtl = p.parent / mtllib
        if mtl.is_file():
            for line in mtl.read_text(encoding="utf-8", errors="replace").splitlines():
                s = line.strip()
                if s.startswith("map_Kd"):
                    texture_name = " ".join(s.split()[1:])
                    tp = (p.parent / texture_name)
                    if tp.is_file():
                        texture = tp.read_bytes()
                    break

    v_arr = np.array(vs, dtype=np.float64) if vs else np.zeros((0, 3))
    if not faces:
        return {"positions": v_arr, "normals": None, "uvs": None,
                "indices": np.zeros((0, 3), dtype=np.uint32),
                "texture": texture, "texture_name": texture_name}
    # 组合去重
    key_map: dict = {}
    out_pos, out_uv, out_nrm = [], [], []
    idx = np.empty((len(faces), 3), dtype=np.uint32)
    for fi, tri in enumerate(faces):
        for j, key in enumerate(tri):
            if key not in key_map:
                key_map[key] = len(out_pos)
                vi, ti, ni = key
                out_pos.append(v_arr[vi])
                out_uv.append(vts[ti] if ti is not None else (0.0, 0.0))
                out_nrm.append(vns[ni] if ni is not None else None)
            idx[fi, j] = key_map[key]
    pos = np.array(out_pos, dtype=np.float64)
    has_vn = all(n is not None for n in out_nrm)
    if has_vn:
        nrm = np.array(out_nrm, dtype=np.float64)
        # OBJ 的 v 是逆时针 → 保持
    else:
        # 面法线
        nrm = np.zeros_like(pos)
        a = pos[idx[:, 0]]
        b = pos[idx[:, 1]]
        c = pos[idx[:, 2]]
        fn = np.cross(b - a, c - a)
        for k in range(3):
            np.add.at(nrm, idx[:, k], fn)
        lens = np.linalg.norm(nrm, axis=1, keepdims=True)
        lens[lens == 0] = 1.0
        nrm = nrm / lens
    uvs = np.array(out_uv, dtype=np.float64)
    return {"positions": pos, "normals": nrm, "uvs": uvs, "indices": idx,
            "texture": texture, "texture_name": texture_name}


# --------------------------------------------------------------------------
# LAS（1.2 格式 0–3，1.4 格式 6–7）
# --------------------------------------------------------------------------
_LAS_CLASS_NAMES = {
    "Classification": "classification", "Intensity": "intensity",
    "GpsTime": "gps_time", "PointSourceID": "point_source_id",
    "ReturnNumber": "return_number", "NumberofReturns": "number_of_returns",
    "ScanAngle": "scan_angle", "UserData": "user_data",
    "EdgeofFlightLine": "edge_of_flight_line",
    "ScanDirectionFlag": "scan_direction_flag",
    "ScannerChannel": "scanner_channel",
    "ClassificationFlags": "classification_flags",
}


def read_las(path: str) -> dict:
    """读取 LAS 点云；返回 columns 字典（x/y/z 为 float64 世界坐标）与 rgb (N,3) uint8|None。"""
    data = Path(path).read_bytes()
    if data[:4] != b"LASF":
        raise ValueError("file isn't las format,signature test failed")
    ver_major, ver_minor = data[24], data[25]
    header_size = struct.unpack_from("<H", data, 94)[0]
    offset = struct.unpack_from("<I", data, 96)[0]
    fmt = data[104]
    rec_len = struct.unpack_from("<H", data, 105)[0]
    legacy_n = struct.unpack_from("<I", data, 107)[0]
    n = legacy_n
    if ver_minor >= 4 and header_size >= 375:
        ext_n = struct.unpack_from("<Q", data, 247)[0]
        if legacy_n == 0 or ext_n > 0:
            n = ext_n if ext_n else legacy_n
    sx, sy, sz = struct.unpack_from("<3d", data, 131)
    ox, oy, oz = struct.unpack_from("<3d", data, 155)
    xs = np.empty(n, dtype=np.float64)
    ys = np.empty(n, dtype=np.float64)
    zs = np.empty(n, dtype=np.float64)
    cols: dict = {}
    is14 = fmt >= 6
    # 逐点解析（numpy 结构化视图提速）
    raw = np.frombuffer(data, dtype=np.uint8, count=n * rec_len, offset=offset)
    raw = raw.reshape(n, rec_len)
    ix = np.ascontiguousarray(raw[:, 0:4]).view("<i4").reshape(n).astype(np.float64)
    iy = np.ascontiguousarray(raw[:, 4:8]).view("<i4").reshape(n).astype(np.float64)
    iz = np.ascontiguousarray(raw[:, 8:12]).view("<i4").reshape(n).astype(np.float64)
    xs = ix * sx + ox
    ys = iy * sy + oy
    zs = iz * sz + oz
    cols["x"], cols["y"], cols["z"] = xs, ys, zs
    cols["intensity"] = np.ascontiguousarray(raw[:, 12:14]).view("<u2").reshape(n).astype(np.int32)
    if is14:
        flags = raw[:, 14]
        cols["return_number"] = (flags & 0x0F).astype(np.int32)
        cols["number_of_returns"] = ((flags >> 4) & 0x0F).astype(np.int32)
        cf = raw[:, 15]
        cols["classification_flags"] = (cf & 0x0F).astype(np.int32)
        cols["scanner_channel"] = ((cf >> 4) & 0x03).astype(np.int32)
        cols["scan_direction_flag"] = ((cf >> 6) & 0x01).astype(np.int32)
        cols["edge_of_flight_line"] = ((cf >> 7) & 0x01).astype(np.int32)
        cols["classification"] = raw[:, 16].astype(np.int32)
        cols["user_data"] = raw[:, 17].astype(np.int32)
        cols["scan_angle"] = np.ascontiguousarray(raw[:, 18:20]).view("<i2").reshape(n).astype(np.int32)
        cols["point_source_id"] = np.ascontiguousarray(raw[:, 20:22]).view("<u2").reshape(n).astype(np.int32)
        gps_off = 22
    else:
        flags = raw[:, 14]
        cols["return_number"] = (flags & 0x07).astype(np.int32)
        cols["number_of_returns"] = ((flags >> 3) & 0x07).astype(np.int32)
        cols["scan_direction_flag"] = ((flags >> 6) & 0x01).astype(np.int32)
        cols["edge_of_flight_line"] = ((flags >> 7) & 0x01).astype(np.int32)
        cls = raw[:, 15]
        cols["classification"] = (cls & 0x1F).astype(np.int32)
        cols["classification_flags"] = ((cls >> 5) & 0x07).astype(np.int32)
        cols["scan_angle"] = np.ascontiguousarray(raw[:, 16:17]).view("<i1").reshape(n).astype(np.int32)
        cols["user_data"] = raw[:, 17].astype(np.int32)
        cols["point_source_id"] = np.ascontiguousarray(raw[:, 18:20]).view("<u2").reshape(n).astype(np.int32)
        gps_off = 20
    cols["gps_time"] = np.ascontiguousarray(raw[:, gps_off:gps_off + 8]).view("<f8").reshape(n).astype(np.float64) \
        if fmt in (1, 3, 4, 5, 6, 7, 8, 9, 10) else None
    rgb = None
    if fmt == 2:
        rgb16 = np.ascontiguousarray(raw[:, 20:26]).view("<u2").reshape(n, 3).astype(np.uint16)
        rgb = (rgb16 >> 8).astype(np.uint8)
    elif fmt == 3:
        rgb16 = np.ascontiguousarray(raw[:, 28:34]).view("<u2").reshape(n, 3).astype(np.uint16)
        rgb = (rgb16 >> 8).astype(np.uint8)
    elif fmt in (7, 8, 10):
        rgb16 = np.ascontiguousarray(raw[:, 30:36]).view("<u2").reshape(n, 3).astype(np.uint16)
        rgb = (rgb16 >> 8).astype(np.uint8)
    return {"columns": cols, "rgb": rgb, "count": n, "format": fmt,
            "version": f"{ver_major}.{ver_minor}"}


# --------------------------------------------------------------------------
# CSV 点
# --------------------------------------------------------------------------
def read_csv_points(path: str) -> dict:
    """CSV 点：首行表头，列名含 x/y/z 或 lon/lat/height，可含 r/g/b 或 red/green/blue 与属性列。"""
    lines = [l.strip() for l in Path(path).read_text(encoding="utf-8-sig",
                                                      errors="replace").splitlines() if l.strip()]
    header = [h.strip() for h in lines[0].split(",")]
    rows = []
    for l in lines[1:]:
        parts = [p.strip() for p in l.split(",")]
        rows.append(parts)
    cols: dict = {}
    lower = [h.lower() for h in header]
    for i, h in enumerate(header):
        vals = [r[i] if i < len(r) else "" for r in rows]
        try:
            arr = np.array([float(v) for v in vals], dtype=np.float64)
            cols[h] = arr
        except ValueError:
            cols[h] = vals

    def _pick(*names):
        for nm in names:
            if nm in cols:
                return np.asarray(cols[nm], dtype=np.float64)
        return None

    x = _pick("x", "lon", "longitude", "easting")
    y = _pick("y", "lat", "latitude", "northing")
    z = _pick("z", "height", "elevation", "altitude", "h")
    if x is None or y is None:
        raise ValueError(f"csv missing coordinate columns: {header}")
    if z is None:
        z = np.zeros_like(x)
    rgb = None
    r, g, b = _pick("r", "red"), _pick("g", "green"), _pick("b", "blue")
    if r is not None and g is not None and b is not None:
        rgb = np.stack([r, g, b], axis=1)
        if rgb.max() <= 1.0:
            rgb = rgb * 255.0
        rgb = np.clip(rgb, 0, 255).astype(np.uint8)
    return {"columns": cols, "x": x, "y": y, "z": z, "rgb": rgb, "header": header}


# --------------------------------------------------------------------------
# SHP / DBF 点
# --------------------------------------------------------------------------
def _read_dbf(path: str) -> tuple[list[str], list[dict]]:
    data = Path(path).read_bytes()
    num_rec = struct.unpack_from("<I", data, 4)[0]
    header_len = struct.unpack_from("<H", data, 8)[0]
    rec_len = struct.unpack_from("<H", data, 10)[0]
    fields = []
    off = 32
    while off < header_len - 1 and data[off] != 0x0D:
        name = data[off:off + 11].split(b"\x00")[0].decode("utf-8", errors="replace")
        ftype = chr(data[off + 11])
        flen = data[off + 16]
        fdec = data[off + 17]
        fields.append((name, ftype, flen, fdec))
        off += 32
    records = []
    pos = header_len
    for _ in range(num_rec):
        rec = data[pos:pos + rec_len]
        pos += rec_len
        if len(rec) < rec_len:
            break
        cur = 1
        row = {}
        for name, ftype, flen, fdec in fields:
            raw = rec[cur:cur + flen]
            cur += flen
            s = raw.decode("utf-8", errors="replace").strip("\x00 ").strip()
            if ftype in ("N", "F"):
                try:
                    row[name] = float(s) if (fdec > 0 or "." in s) else int(s)
                except ValueError:
                    row[name] = 0.0
            else:
                row[name] = s
        records.append(row)
    return [f[0] for f in fields], records


def read_shp_points(path: str) -> dict:
    """SHP 点（shape type 1 Point / 11 PointZ / 21 PointM）+ 同名 DBF 属性。"""
    p = Path(path)
    data = p.read_bytes()
    if struct.unpack_from(">i", data, 0)[0] != 9994:
        raise ValueError("not a shapefile")
    off = 100
    xs, ys, zs = [], [], []
    n = len(data)
    while off + 8 <= n:
        _recno, clen = struct.unpack_from(">2i", data, off)
        content = data[off + 8: off + 8 + clen * 2]
        off += 8 + clen * 2
        if len(content) < 4:
            break
        stype = struct.unpack_from("<i", content, 0)[0]
        if stype == 1:
            x, y = struct.unpack_from("<2d", content, 4)
            xs.append(x); ys.append(y); zs.append(0.0)
        elif stype == 11:
            x, y, z = struct.unpack_from("<3d", content, 4)
            xs.append(x); ys.append(y); zs.append(z)
        elif stype == 21:
            x, y = struct.unpack_from("<2d", content, 4)
            xs.append(x); ys.append(y); zs.append(0.0)
        else:
            continue
    x = np.array(xs, dtype=np.float64)
    y = np.array(ys, dtype=np.float64)
    z = np.array(zs, dtype=np.float64)
    cols = {"x": x, "y": y, "z": z}
    dbf = p.with_suffix(".dbf")
    if dbf.is_file():
        try:
            names, recs = _read_dbf(str(dbf))
            for nm in names:
                vals = [r.get(nm, "") for r in recs]
                try:
                    cols[nm] = np.array([float(v) for v in vals], dtype=np.float64)
                except ValueError:
                    cols[nm] = vals
        except Exception:
            pass
    return {"columns": cols, "x": x, "y": y, "z": z, "rgb": None,
            "header": list(cols.keys())}


# --------------------------------------------------------------------------
# 3DGS PLY
# --------------------------------------------------------------------------
def read_ply_gaussians(path: str) -> dict:
    """读取 3DGS PLY（ascii / binary_little_endian）。

    返回 positions (N,3) float32、colors (N,3) float32 0..1（SH DC 转换）、
    opacity (N,) float32（sigmoid 后 0..1）、scales (N,3) float32（exp 后）、
    rotations (N,4) float32（归一化 xyzw）、sh_degree int。
    """
    data = Path(path).read_bytes()
    end = data.find(b"end_header")
    if not data.startswith(b"ply") or end < 0:
        raise ValueError("not a .ply file")
    header = data[:end].decode("utf-8", errors="replace").splitlines()
    fmt = None
    n_vert = 0
    props: list[tuple[str, str]] = []
    in_vertex = False
    for line in header:
        parts = line.strip().split()
        if not parts:
            continue
        if parts[0] == "format":
            fmt = parts[1]
        elif parts[0] == "element":
            in_vertex = parts[1] == "vertex"
            if in_vertex:
                n_vert = int(parts[2])
        elif parts[0] == "property" and in_vertex:
            props.append((parts[1], parts[2]))
    if fmt not in ("ascii", "binary_little_endian"):
        raise ValueError(f"unsupported .ply format: {fmt}")
    pnames = [p[1] for p in props]
    if not all(k in pnames for k in ("x", "y", "z", "opacity",
                                     "scale_0", "scale_1", "scale_2",
                                     "rot_0", "rot_1", "rot_2", "rot_3")):
        raise ValueError("unsupported .ply format: missing gaussian properties")
    body = data[end + len(b"end_header"):].lstrip(b"\r\n")
    if fmt == "ascii":
        rows = [l.split() for l in body.decode("utf-8", errors="replace").splitlines()
                if l.strip()][:n_vert]
        arr = np.array([[float(v) for v in r] for r in rows], dtype=np.float64)
        col = {nm: arr[:, i] for i, nm in enumerate(pnames)}
    else:
        type_map = {"float": "<f4", "float32": "<f4", "double": "<f8", "float64": "<f8",
                    "uchar": "<u1", "uint8": "<u1", "int": "<i4", "int32": "<i4",
                    "short": "<i2", "ushort": "<u2"}
        dt = np.dtype([(nm, type_map[t]) for t, nm in props])
        rec = np.frombuffer(body, dtype=dt, count=n_vert)
        col = {nm: np.asarray(rec[nm], dtype=np.float64) for nm in pnames}
    pos = np.stack([col["x"], col["y"], col["z"]], axis=1).astype(np.float32)
    sh_deg = 0
    n_rest = sum(1 for nm in pnames if nm.startswith("f_rest_"))
    if n_rest >= 45:
        sh_deg = 3
    elif n_rest >= 24:
        sh_deg = 2
    elif n_rest >= 9:
        sh_deg = 1
    c0 = 0.28209479177387814
    if all(k in col for k in ("f_dc_0", "f_dc_1", "f_dc_2")):
        colors = np.stack([0.5 + c0 * col["f_dc_0"], 0.5 + c0 * col["f_dc_1"],
                           0.5 + c0 * col["f_dc_2"]], axis=1)
    else:
        colors = np.full((n_vert, 3), 0.5)
    colors = np.clip(colors, 0.0, 1.0).astype(np.float32)
    opacity = (1.0 / (1.0 + np.exp(-col["opacity"]))).astype(np.float32)
    scales = np.exp(np.stack([col["scale_0"], col["scale_1"], col["scale_2"]], axis=1)).astype(np.float32)
    rot = np.stack([col["rot_1"], col["rot_2"], col["rot_3"], col["rot_0"]], axis=1).astype(np.float64)
    rl = np.linalg.norm(rot, axis=1, keepdims=True)
    rl[rl == 0] = 1.0
    rot = (rot / rl).astype(np.float32)  # xyzw
    return {"positions": pos, "colors": colors, "opacity": opacity,
            "scales": scales, "rotations": rot, "sh_degree": sh_deg, "count": n_vert}


# --------------------------------------------------------------------------
# 通用辅助
# --------------------------------------------------------------------------
def read_points_auto(path: str) -> dict:
    """按扩展名读点（.las/.csv/.shp），统一返回 columns/x/y/z/rgb。"""
    ext = Path(path).suffix.lower()
    if ext == ".las":
        r = read_las(path)
        return {"columns": r["columns"], "x": r["columns"]["x"], "y": r["columns"]["y"],
                "z": r["columns"]["z"], "rgb": r["rgb"], "header": list(r["columns"])}
    if ext == ".csv":
        return read_csv_points(path)
    if ext == ".shp":
        return read_shp_points(path)
    raise ValueError(f"unsupported point file type: {ext}")


def sh_to_rgb(colors: np.ndarray) -> np.ndarray:
    """float 0..1 颜色 → uint8。"""
    return np.clip(np.asarray(colors) * 255.0 + 0.5, 0, 255).astype(np.uint8)

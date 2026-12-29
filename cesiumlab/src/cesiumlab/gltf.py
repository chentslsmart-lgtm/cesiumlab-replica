"""glTF/GLB 构建器与 3D Tiles 通用工具（二期任务共用）。

- Glb：增量收集 bufferView/accessor/texture/material/mesh/node，最终 build() 成 GLB 字节；
  支持自定义 primitive 属性（3dgs 的 _ROTATION/_SCALE/_OPACITY 等）与顶层 extensions。
- b3dm_wrap：28 字节头（magic b3dm + version 1 + byteLength + 4×0）。
- enu_transform / box_json / bbox_diag：ENU→ECEF 列主序矩阵、tileset boundingVolume.box、对角线。
"""
from __future__ import annotations

import json
import math
import struct

import numpy as np

from .quantizedmesh import to_ecef

# glTF 常量
FLOAT = 5126
UINT32 = 5125
UINT16 = 5123
UINT8 = 5121
SHORT = 5122
ARRAY_BUFFER = 34962
ELEMENT_ARRAY_BUFFER = 34963


def enu_rotation(lon: float, lat: float) -> np.ndarray:
    lam, phi = math.radians(lon), math.radians(lat)
    east = np.array([-math.sin(lam), math.cos(lam), 0.0])
    north = np.array([-math.sin(phi) * math.cos(lam),
                      -math.sin(phi) * math.sin(lam), math.cos(phi)])
    up = np.array([math.cos(phi) * math.cos(lam),
                   math.cos(phi) * math.sin(lam), math.sin(phi)])
    return np.column_stack([east, north, up])  # R: (e,n,u) → ECEF


def enu_transform(lon: float, lat: float, height: float = 0.0):
    """返回 (列主序 4×4 列表, R, P0)。"""
    R = enu_rotation(lon, lat)
    P0 = np.array(to_ecef(lon, lat, height))
    m = np.eye(4)
    m[:3, :3] = R
    m[:3, 3] = P0
    col_major = [float(m[r, c]) for c in range(4) for r in range(4)]
    return col_major, R, P0


def lonlat_to_ecef(lons, lats, hs):
    """(lon,lat,h) → ECEF (N,3)，向量化。"""
    lons = np.asarray(lons, dtype=np.float64)
    lats = np.asarray(lats, dtype=np.float64)
    hs = np.asarray(hs, dtype=np.float64)
    lam = np.radians(lons)
    phi = np.radians(lats)
    f = 1 / 298.257223563
    e2 = f * (2 - f)
    n = 6378137.0 / np.sqrt(1.0 - e2 * np.sin(phi) ** 2)
    return np.column_stack([
        (n + hs) * np.cos(phi) * np.cos(lam),
        (n + hs) * np.cos(phi) * np.sin(lam),
        (n * (1 - e2) + hs) * np.sin(phi),
    ])


def ecef_to_enu(ecef, R, P0):
    """ECEF (N,3) → 以 (R,P0) 为原点的 ENU 局部坐标。"""
    return (np.asarray(ecef, dtype=np.float64) - P0) @ R


def box_json(mn, mx) -> list:
    """轴对齐 bbox → tileset boundingVolume.box（12 数）。"""
    mn = np.asarray(mn, dtype=np.float64)
    mx = np.asarray(mx, dtype=np.float64)
    c = (mn + mx) * 0.5
    h = (mx - mn) * 0.5
    return [float(c[0]), float(c[1]), float(c[2]),
            float(h[0]), 0.0, 0.0, 0.0, float(h[1]), 0.0, 0.0, 0.0, float(h[2])]


def box_json_transform(box: list, m: np.ndarray) -> list:
    """把局部 box 变换到父坐标（4×4 仿射 m）：center→m@c，半轴→线性部分。"""
    c = np.array(box[0:3], dtype=np.float64)
    axes = [np.array(box[3:6]), np.array(box[6:9]), np.array(box[9:12])]
    c2 = m[:3, :3] @ c + m[:3, 3]
    a2 = [m[:3, :3] @ a for a in axes]
    return [float(x) for x in (*c2, *a2[0], *a2[1], *a2[2])]


def bbox_diag(mn, mx) -> float:
    d = np.asarray(mx, dtype=np.float64) - np.asarray(mn, dtype=np.float64)
    return float(math.sqrt(float(d @ d)))


def b3dm_wrap(glb: bytes) -> bytes:
    """28 字节 b3dm 头 + glb（featureTable/batchTable 均空）。"""
    return struct.pack("<4s6I", b"b3dm", 1, len(glb) + 28, 0, 0, 0, 0) + glb


def parse_glb(data: bytes) -> dict:
    """解析 GLB（测试/验证用）：返回 {json, bin, total}。"""
    if data[:4] != b"glTF":
        raise ValueError("not a glb")
    version, total = struct.unpack_from("<II", data, 4)
    if version != 2:
        raise ValueError(f"unsupported glb version {version}")
    off = 12
    doc = None
    binary = b""
    while off + 8 <= len(data):
        clen, ctype = struct.unpack_from("<I4s", data, off)
        chunk = data[off + 8: off + 8 + clen]
        if ctype == b"JSON":
            doc = json.loads(chunk.decode("utf-8"))
        elif ctype == b"BIN\x00":
            binary = chunk
        off += 8 + clen
    if doc is None:
        raise ValueError("glb has no JSON chunk")
    return {"json": doc, "bin": binary, "total": total}


def read_accessor(glb: dict, idx: int) -> np.ndarray:
    """按 accessor 读出 numpy 数组（仅测试/验证用，支持常见类型）。"""
    doc, binary = glb["json"], glb["bin"]
    acc = doc["accessors"][idx]
    view = doc["bufferViews"][acc["bufferView"]]
    comp = {FLOAT: ("<f4", 4), UINT32: ("<u4", 4), UINT16: ("<u2", 2),
            UINT8: ("<u1", 1), SHORT: ("<i2", 2)}[acc["componentType"]]
    ncomp = {"SCALAR": 1, "VEC2": 2, "VEC3": 3, "VEC4": 4, "MAT4": 16}[acc["type"]]
    start = view.get("byteOffset", 0) + acc.get("byteOffset", 0)
    count = acc["count"]
    arr = np.frombuffer(binary, dtype=comp[0], count=count * ncomp, offset=start)
    return arr.reshape(count, ncomp) if ncomp > 1 else arr


class Glb:
    """最小但完整的 glTF 2.0 GLB 构建器。"""

    def __init__(self, generator: str = "cesiumlab-replica@www.cesiumlab.com"):
        self.generator = generator
        self.views: list[dict] = []
        self.accessors: list[dict] = []
        self.buffers: list[bytes] = []
        self.off = 0
        self.meshes: list[dict] = []
        self.nodes: list[dict] = []
        self.materials: list[dict] = []
        self.textures: list[dict] = []
        self.images: list[dict] = []
        self.samplers: list[dict] = []
        self.extensions_used: list[str] = []
        self.extensions_required: list[str] = []

    # ---- 底层 ----
    def add_view(self, data: bytes, target: int | None = None) -> int:
        pad = (-len(data)) % 4
        self.buffers.append(data + b"\x00" * pad)
        v = {"buffer": 0, "byteOffset": self.off, "byteLength": len(data)}
        if target is not None:
            v["target"] = target
        self.views.append(v)
        self.off += len(data) + pad
        return len(self.views) - 1

    def add_accessor(self, arr, type_str: str, component_type: int | None = None,
                     target: int | None = None, minmax: bool = False,
                     normalized: bool = False) -> int:
        a = np.ascontiguousarray(arr)
        if component_type is None:
            component_type = {np.dtype("float32"): FLOAT, np.dtype("uint32"): UINT32,
                              np.dtype("uint16"): UINT16, np.dtype("uint8"): UINT8,
                              np.dtype("int16"): SHORT}[a.dtype]
        view = self.add_view(a.tobytes(), target)
        acc = {"bufferView": view, "componentType": component_type,
               "count": int(a.shape[0]) if a.ndim > 1 else int(a.shape[0]),
               "type": type_str}
        if normalized:
            acc["normalized"] = True
        if minmax and a.ndim == 2:
            acc["min"] = [float(x) for x in a.min(axis=0)]
            acc["max"] = [float(x) for x in a.max(axis=0)]
        self.accessors.append(acc)
        return len(self.accessors) - 1

    def add_texture(self, png: bytes, mime: str = "image/png") -> int:
        view = self.add_view(png)
        self.images.append({"bufferView": view, "mimeType": mime})
        self.samplers.append({"wrapS": 10497, "wrapT": 10497,
                              "magFilter": 9729, "minFilter": 9987})
        self.textures.append({"source": len(self.images) - 1,
                              "sampler": len(self.samplers) - 1})
        return len(self.textures) - 1

    def add_material(self, texture: int | None = None, double_sided: bool = False,
                     metallic: float = 0.0, alpha_mode: str | None = None,
                     base_color: tuple | None = None) -> int:
        mat = {"pbrMetallicRoughness": {"metallicFactor": float(metallic),
                                        "roughnessFactor": 1.0},
               "doubleSided": bool(double_sided)}
        if base_color is not None:
            mat["pbrMetallicRoughness"]["baseColorFactor"] = list(base_color)
        if texture is not None:
            mat["pbrMetallicRoughness"]["baseColorTexture"] = {"index": int(texture)}
        if alpha_mode:
            mat["alphaMode"] = alpha_mode
        self.materials.append(mat)
        return len(self.materials) - 1

    def add_primitive(self, positions, indices=None, normals=None, uvs=None,
                      material: int | None = None, mode: int = 4,
                      custom: dict | None = None,
                      extra_extensions: dict | None = None) -> dict:
        pos = np.asarray(positions, dtype=np.float32)
        attrs = {"POSITION": self.add_accessor(pos, "VEC3", FLOAT, ARRAY_BUFFER,
                                               minmax=True)}
        if normals is not None:
            attrs["NORMAL"] = self.add_accessor(np.asarray(normals, dtype=np.float32),
                                                "VEC3", FLOAT, ARRAY_BUFFER)
        if uvs is not None:
            attrs["TEXCOORD_0"] = self.add_accessor(np.asarray(uvs, dtype=np.float32),
                                                    "VEC2", FLOAT, ARRAY_BUFFER)
        if custom:
            for name, (arr, type_str, comp) in custom.items():
                attrs[name] = self.add_accessor(np.ascontiguousarray(arr), type_str,
                                                comp, ARRAY_BUFFER)
        prim = {"attributes": attrs, "mode": mode}
        if indices is not None:
            idx = np.asarray(indices, dtype=np.uint32).reshape(-1)
            prim["indices"] = self.add_accessor(idx, "SCALAR", UINT32,
                                                ELEMENT_ARRAY_BUFFER)
        if material is not None:
            prim["material"] = material
        if extra_extensions:
            prim["extensions"] = extra_extensions
        return prim

    def add_mesh(self, primitives: list[dict]) -> int:
        self.meshes.append({"primitives": primitives})
        return len(self.meshes) - 1

    def add_node(self, mesh: int | None = None, translation=None, rotation=None,
                 scale=None, children=None, matrix=None, name: str | None = None) -> int:
        node: dict = {}
        if mesh is not None:
            node["mesh"] = mesh
        if matrix is not None:
            node["matrix"] = [float(x) for x in matrix]
        if translation is not None:
            node["translation"] = [float(x) for x in translation]
        if rotation is not None:
            node["rotation"] = [float(x) for x in rotation]
        if scale is not None:
            node["scale"] = [float(x) for x in scale]
        if children:
            node["children"] = list(children)
        if name:
            node["name"] = name
        self.nodes.append(node)
        return len(self.nodes) - 1

    def build(self, scene_nodes=None, extras: dict | None = None,
              extensions: dict | None = None) -> bytes:
        doc: dict = {
            "asset": {"version": "2.0", "generator": self.generator},
            "scene": 0,
            "scenes": [{"nodes": list(scene_nodes if scene_nodes is not None
                                      else range(len(self.nodes)))}],
            "nodes": self.nodes,
        }
        if self.meshes:
            doc["meshes"] = self.meshes
        if self.materials:
            doc["materials"] = self.materials
        if self.textures:
            doc["textures"] = self.textures
        if self.images:
            doc["images"] = self.images
        if self.samplers:
            doc["samplers"] = self.samplers
        doc["accessors"] = self.accessors
        doc["bufferViews"] = self.views
        doc["buffers"] = [{"byteLength": self.off}]
        if self.extensions_used:
            doc["extensionsUsed"] = list(self.extensions_used)
        if self.extensions_required:
            doc["extensionsRequired"] = list(self.extensions_required)
        if extensions:
            doc["extensions"] = extensions
        if extras:
            doc["extras"] = extras
        json_bytes = json.dumps(doc, separators=(",", ":")).encode("utf-8")
        json_pad = json_bytes + b" " * ((-len(json_bytes)) % 4)
        bin_data = b"".join(self.buffers)
        bin_pad = bin_data + b"\x00" * ((-len(bin_data)) % 4)
        total = 12 + 8 + len(json_pad) + (8 + len(bin_pad) if bin_pad else 0)
        out = struct.pack("<4sII", b"glTF", 2, total)
        out += struct.pack("<I4s", len(json_pad), b"JSON") + json_pad
        if bin_pad:
            out += struct.pack("<I4s", len(bin_pad), b"BIN\x00") + bin_pad
        return out


def build_mesh_glb(positions, indices=None, normals=None, uvs=None,
                   texture_png: bytes | None = None, generator: str = "",
                   translation=None, double_sided: bool = False,
                   alpha_mode: str | None = None, base_color=None) -> bytes:
    """单 mesh 单 node 的常见 GLB 快捷构造（osgb/model/i3dm 复用）。"""
    g = Glb(generator or "cesiumlab-replica@www.cesiumlab.com")
    tex = g.add_texture(texture_png) if texture_png else None
    mat = g.add_material(texture=tex, double_sided=double_sided,
                         alpha_mode=alpha_mode, base_color=base_color)
    prim = g.add_primitive(positions, indices, normals, uvs, material=mat)
    mesh = g.add_mesh([prim])
    node = g.add_node(mesh=mesh, translation=translation)
    return g.build(scene_nodes=[node])

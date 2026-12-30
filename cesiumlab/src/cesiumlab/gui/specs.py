"""桌面 GUI 任务定义与字段 schema（纯数据，便于自动化测试）。

字段与 CLI task JSON 契约一一对应；GUI 表单与 JSON 视图共用同一套定义。
"""
from __future__ import annotations

from dataclasses import dataclass, field


@dataclass(frozen=True)
class Field:
    key: str
    label: str
    kind: str  # files/file/dir/save_dir/save_file/path/text/int/float/bool/choice
    default: object = ""
    choices: tuple[str, ...] = ()
    required: bool = False
    hint: str = ""
    file_filter: str = ""


@dataclass(frozen=True)
class TaskSpec:
    key: str
    name: str
    summary: str
    fields: tuple[Field, ...] = field(default_factory=tuple)


def _f(key: str, label: str, kind: str, default="", **kw) -> Field:
    return Field(key=key, label=label, kind=kind, default=default, **kw)


TASK_SPECS: dict[str, TaskSpec] = {
    "terrain": TaskSpec(
        "terrain", "地形切片", "DEM GeoTIFF → quantized-mesh 瓦片 + layer.json",
        fields=(
            _f("inputs", "DEM 文件（可多选）", "files", required=True,
               file_filter="GeoTIFF (*.tif *.tiff);;所有文件 (*)"),
            _f("maxzoom", "最大级别（0=自动）", "int", 0),
            _f("output", "输出目录", "save_dir", required=True),
            _f("scheme", "瓦片方案", "choice", "4326", choices=("4326", "3857")),
            _f("tilesize", "瓦片网格区间数", "int", 65),
            _f("tiletrans", "行号方向", "choice", "tms", choices=("tms", "google")),
            _f("zip", "gzip 压缩瓦片", "bool", False),
        ),
    ),
    "image": TaskSpec(
        "image", "影像切片", "影像 GeoTIFF → XYZ/TMS PNG 瓦片 + tilemapresource.xml",
        fields=(
            _f("inputs", "影像文件（可多选）", "files", required=True,
               file_filter="GeoTIFF (*.tif *.tiff);;所有文件 (*)"),
            _f("maxzoom", "最大级别（0=自动）", "int", 0),
            _f("output", "输出目录", "save_dir", required=True),
            _f("scheme", "瓦片方案", "choice", "3857", choices=("3857", "4326")),
            _f("tilesize", "瓦片尺寸", "choice", "256", choices=("256", "512", "1024")),
            _f("tiletrans", "行号方向", "choice", "google", choices=("google", "tms")),
            _f("tmscompatible", "TMS 兼容", "bool", True),
        ),
    ),
    "heightmap": TaskSpec(
        "heightmap", "高程图导出", "DEM → 16 位灰度 PNG + .uesetting",
        fields=(
            _f("terrains", "DEM 文件（可多选）", "files", required=True,
               file_filter="GeoTIFF (*.tif *.tiff);;所有文件 (*)"),
            _f("output", "输出 PNG 文件", "save_file", required=True,
               file_filter="PNG (*.png);;所有文件 (*)"),
            _f("lon", "中心经度", "float", 100.0),
            _f("lat", "中心纬度", "float", 34.0),
            _f("height", "中心高程", "float", 0.0),
            _f("resolution", "网格分辨率（米）", "float", 1.0),
            _f("sectionSize", "分段大小", "choice", "63",
               choices=("7", "15", "31", "63", "127", "255")),
            _f("sectionNumberX", "横向分段数", "int", 8),
            _f("sectionNumberY", "纵向分段数", "int", 8),
        ),
    ),
    "imageandterrain": TaskSpec(
        "imageandterrain", "地形影像合并", "地形瓦片 + 影像瓦片 → 带纹理 3D Tiles",
        fields=(
            _f("terrain", "地形瓦片目录", "dir", required=True),
            _f("image", "影像瓦片目录", "dir", required=True),
            _f("output", "输出目录", "save_dir", required=True),
            _f("maxLevel", "最大级别（-1=自动）", "int", -1),
            _f("outPutb3dm", "输出 b3dm（否则 glb）", "bool", False),
            _f("implicitTiling", "隐式瓦片（subtree）", "bool", True),
        ),
    ),
    "tile2tile": TaskSpec(
        "tile2tile", "格式转换", "散列目录 ⇄ .clt 紧凑存储双向转换",
        fields=(
            _f("direction", "转换方向", "choice", "pack", choices=("pack", "unpack")),
            _f("source", "源路径（目录或 .clt）", "path", required=True),
            _f("output", "目标路径（.clt 或目录）", "path", required=True),
            _f("zip", "打包时 gzip 压缩", "bool", True),
            _f("tiletrans", "解包时行号方向", "choice", "tms", choices=("tms", "google")),
        ),
    ),
    "osgb": TaskSpec(
        "osgb", "倾斜模型切片", "OBJ/MTL 倾斜目录 → 3D Tiles（generatetool=osgb2tiles5）",
        fields=(
            _f("input_dir", "模型根目录", "dir", required=True),
            _f("in_srs", "空间参考", "choice", "ENU", choices=("ENU", "EPSG:4326", "EPSG:3857")),
            _f("srsorigin", "原点 lon,lat,height", "text",
               hint="ENU 时必填，如 116.4,39.9,0"),
            _f("output", "输出目录", "save_dir", required=True),
            _f("reverseTriangle", "翻转三角形绕序", "bool", False),
            _f("outPutb3dm", "输出 b3dm（否则 glb）", "bool", False),
            _f("mergeTop", "顶层合并", "bool", False),
            _f("enuPerTile", "逐瓦片 ENU", "bool", False),
            _f("recover", "从 cache.db 续跑", "bool", False),
            _f("cache_path", "缓存文件 cache.db", "save_file",
               file_filter="SQLite (*.db *.sqlite);;所有文件 (*)"),
        ),
    ),
    "model": TaskSpec(
        "model", "通用模型切片", "OBJ 模型 → 3D Tiles 渐进加载（lod/nolod/gltf）",
        fields=(
            _f("inputs", "OBJ 文件（可多选）", "files", required=True,
               file_filter="OBJ (*.obj);;所有文件 (*)"),
            _f("output", "输出目录", "save_dir", required=True),
            _f("mode", "切片模式", "choice", "lod", choices=("lod", "nolod", "gltf")),
            _f("outPutb3dm", "输出 b3dm（否则 glb）", "bool", False),
            _f("origin", "原点 lon,lat,height", "text", hint="留空则按源 bbox 自动生成"),
            _f("maxDepth", "LOD 最大深度", "int", 4),
            _f("leafSize", "叶子三角形阈值", "int", 2000),
        ),
    ),
    "pdtile_v4": TaskSpec(
        "pdtile_v4", "点云切片", "LAS/CSV/SHP 点 → 3D Tiles 点云（.pnts）",
        fields=(
            _f("inputs", "点云文件（可多选）", "files", required=True,
               file_filter="点云 (*.las *.csv *.shp);;所有文件 (*)"),
            _f("output", "输出目录", "save_dir", required=True),
            _f("maxPointCount", "每瓦片最大点数", "int", 1000000),
            _f("maxZoom", "最大级别", "int", 20),
            _f("saveColor", "保留 RGB", "bool", True),
            _f("enuRoot", "根 ENU 变换", "bool", True),
            _f("fields", "BatchTable 属性字段", "text", hint="逗号分隔，如 intensity,classification"),
        ),
    ),
    "i3dm": TaskSpec(
        "i3dm", "实例化模型切片", "点 CSV/SHP + glb 模型 → 3D Tiles 实例（.i3dm）",
        fields=(
            _f("input_file", "点位文件", "file", required=True,
               file_filter="点数据 (*.csv *.shp);;所有文件 (*)"),
            _f("model_file", "实例模型 .glb", "file", required=True,
               file_filter="GLB (*.glb);;所有文件 (*)"),
            _f("output", "输出目录", "save_dir", required=True),
            _f("heading", "朝向（数值/[min,max]/字段）", "text"),
            _f("scale", "缩放（数值/[min,max]/字段）", "text"),
            _f("height", "高度（数值/[min,max]/字段）", "text"),
            _f("xOffset", "X 偏移", "text"),
            _f("yOffset", "Y 偏移", "text"),
            _f("zOffset", "Z 偏移", "text"),
            _f("seed", "随机种子", "int", 0),
        ),
    ),
    "3dgs": TaskSpec(
        "3dgs", "3DGS 切片", "3D Gaussian Splatting .ply → 3D Tiles 1.1 glb",
        fields=(
            _f("inputs", "PLY 文件（可多选）", "files", required=True,
               file_filter="PLY (*.ply);;所有文件 (*)"),
            _f("output", "输出目录", "save_dir", required=True),
            _f("maxPointCount", "每瓦片最大高斯数", "int", 20000),
            _f("maxZoom", "最大级别", "int", 20),
            _f("spz", "SPZ 压缩标志（未实现，如实降级）", "bool", True),
            _f("origin", "原点 lon,lat,height", "text"),
        ),
    ),
}

TASK_ORDER = tuple(TASK_SPECS.keys())

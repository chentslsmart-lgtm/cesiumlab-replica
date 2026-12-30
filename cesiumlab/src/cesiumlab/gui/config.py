"""GUI 表单 ↔ CLI task JSON 双向转换与校验（无 Qt 依赖）。

保证 GUI 执行的任务与 `python -m cesiumlab --task=task.json` 完全等价（AC G2/G3）。
"""
from __future__ import annotations

import json
from pathlib import Path

from .specs import TASK_SPECS

TRUE_WORDS = {"1", "true", "yes", "on", "是", "开"}
FALSE_WORDS = {"", "0", "false", "no", "off", "否", "关"}


def defaults(ttype: str) -> dict:
    spec = TASK_SPECS.get(ttype)
    if spec is None:
        raise ValueError(f"未知任务类型: {ttype}")
    return {f.key: f.default for f in spec.fields}


def _as_list(v) -> list[str]:
    if v is None or v == "":
        return []
    if isinstance(v, (list, tuple)):
        return [str(x).strip() for x in v if str(x).strip()]
    return [p.strip() for p in str(v).split(";") if p.strip()]


def _bool(v, default=False) -> bool:
    if isinstance(v, bool):
        return v
    if isinstance(v, (int, float)):
        return bool(v)
    s = str(v).strip().lower()
    if s in TRUE_WORDS:
        return True
    if s in FALSE_WORDS:
        return False
    raise ValueError(f"布尔值无法解析: {v!r}")


def _int(v, default: int, label: str = "") -> int:
    if v is None or str(v).strip() == "":
        return default
    try:
        return int(str(v).strip())
    except ValueError as e:
        raise ValueError(f"{label or '整数'} 不是合法整数: {v!r}") from e


def _float(v, default: float, label: str = "") -> float:
    if v is None or str(v).strip() == "":
        return default
    try:
        return float(str(v).strip())
    except ValueError as e:
        raise ValueError(f"{label or '数值'} 不是合法数字: {v!r}") from e


def _origin(v):
    """'lon,lat,height' → dict，空串 → None。"""
    if not isinstance(v, str) or not v.strip():
        return None
    parts = [p.strip() for p in v.split(",")]
    if len(parts) != 3:
        raise ValueError(f"原点格式应为 lon,lat,height: {v!r}")
    return {"lon": _float(parts[0], 0, "经度"),
            "lat": _float(parts[1], 0, "纬度"),
            "height": _float(parts[2], 0, "高程")}


def _serialize(path: str, extra: dict | None = None) -> dict:
    d = {"type": "file", "path": path}
    if extra:
        d.update(extra)
    return d


def build_task(ttype: str, values: dict, strict: bool = True) -> dict:
    """把表单值组装成 CLI task JSON。strict=True（执行时）校验必填项。"""
    spec = TASK_SPECS.get(ttype)
    if spec is None:
        raise ValueError(f"未知任务类型: {ttype}")
    v = dict(defaults(ttype))
    v.update({k: val for k, val in values.items() if val is not None})
    if strict:
        for f in spec.fields:
            if f.required and not str(v.get(f.key) or "").strip():
                raise ValueError(f"请填写「{f.label}」")

    if ttype == "terrain":
        return {
            "type": "terrain",
            "inputs": [{"files": _as_list(v["inputs"]), "maxzoom": _int(v["maxzoom"], 0, "最大级别")}],
            "outputs": [{"serialize": _serialize(str(v["output"]), {
                "tiletrans": str(v["tiletrans"]), "zip": _bool(v["zip"])})}],
            "tilescheme": {"type": str(v["scheme"]), "tilesize": _int(v["tilesize"], 65, "tilesize"),
                           "tmscompatible": True},
        }
    if ttype == "image":
        return {
            "type": "image",
            "inputs": [{"files": _as_list(v["inputs"]), "maxzoom": _int(v["maxzoom"], 0, "最大级别")}],
            "outputs": [{"serialize": _serialize(str(v["output"]), {
                "tiletrans": str(v["tiletrans"])})}],
            "tilescheme": {"type": int(v["scheme"]), "tilesize": int(v["tilesize"]),
                           "tmscompatible": _bool(v["tmscompatible"])},
        }
    if ttype == "heightmap":
        return {
            "type": "heightmap",
            "terrains": _as_list(v["terrains"]),
            "output": str(v["output"]),
            "options": {
                "lon": _float(v["lon"], 0.0, "中心经度"),
                "lat": _float(v["lat"], 0.0, "中心纬度"),
                "height": _float(v["height"], 0.0, "中心高程"),
                "resolution": _float(v["resolution"], 1.0, "分辨率"),
                "sectionSize": int(v["sectionSize"]),
                "sectionNumberX": _int(v["sectionNumberX"], 8, "横向分段数"),
                "sectionNumberY": _int(v["sectionNumberY"], 8, "纵向分段数"),
            },
        }
    if ttype == "imageandterrain":
        ml = _int(v["maxLevel"], -1, "最大级别")
        t = {"type": "imageandterrain", "terrain": str(v["terrain"]),
             "image": str(v["image"]),
             "output": _serialize(str(v["output"])),
             "outPutb3dm": _bool(v["outPutb3dm"]),
             "implicitTiling": _bool(v["implicitTiling"])}
        if ml >= 0:
            t["maxLevel"] = ml
        return t
    if ttype == "tile2tile":
        direction = str(v["direction"])
        if direction == "pack":
            return {"type": "tile2tile",
                    "input": {"file": {"path": str(v["source"])}},
                    "output": {"type": "sqlite", "sqlite": {"path": str(v["output"]),
                                                            "zip": _bool(v["zip"], True)}}}
        return {"type": "tile2tile",
                "input": {"sqlite": {"path": str(v["source"])}},
                "output": {"type": "file", "path": str(v["output"]),
                           "tiletrans": str(v["tiletrans"])}}
    if ttype == "osgb":
        t = {"type": "osgb",
             "input": {"path": str(v["input_dir"]), "in_srs": str(v["in_srs"]),
                       "srsorigin": str(v.get("srsorigin") or "")},
             "output": _serialize(str(v["output"])),
             "reverseTriangle": _bool(v["reverseTriangle"]),
             "outPutb3dm": _bool(v["outPutb3dm"]),
             "mergeTop": _bool(v["mergeTop"]),
             "enuPerTile": _bool(v["enuPerTile"]),
             "recover": _bool(v["recover"])}
        if str(v.get("cache_path") or "").strip():
            t["cach"] = {"path": str(v["cache_path"])}
        return t
    if ttype == "model":
        t = {"type": "model", "inputs": _as_list(v["inputs"]),
             "output": _serialize(str(v["output"])),
             "mode": str(v["mode"]),
             "outPutb3dm": _bool(v["outPutb3dm"]),
             "lod": {"maxDepth": _int(v["maxDepth"], 4, "LOD 深度"),
                     "leafSize": _int(v["leafSize"], 2000, "叶子阈值")}}
        o = _origin(v.get("origin"))
        if o:
            t["origin"] = o
        return t
    if ttype == "pdtile_v4":
        fields = [s.strip() for s in str(v.get("fields") or "").split(",") if s.strip()]
        return {"type": "pdtile_v4",
                "inputs": [{"files": _as_list(v["inputs"])}],
                "output": _serialize(str(v["output"])),
                "maxPointCount": _int(v["maxPointCount"], 1000000, "每瓦片最大点数"),
                "maxZoom": _int(v["maxZoom"], 20, "最大级别"),
                "saveColor": _bool(v["saveColor"], True),
                "enuRoot": _bool(v["enuRoot"], True),
                "fields": fields}
    if ttype == "i3dm":
        t = {"type": "i3dm",
             "input": {"file": str(v["input_file"])},
             "model": {"path": str(v["model_file"])},
             "output": _serialize(str(v["output"])),
             "seed": _int(v["seed"], 0, "随机种子")}
        for k in ("heading", "scale", "height", "xOffset", "yOffset", "zOffset"):
            val = str(v.get(k) or "").strip()
            if val:
                t[k] = val
        return t
    if ttype == "3dgs":
        t = {"type": "3dgs",
             "inputs": [{"files": _as_list(v["inputs"])}],
             "output": _serialize(str(v["output"])),
             "maxPointCount": _int(v["maxPointCount"], 20000, "每瓦片最大高斯数"),
             "maxZoom": _int(v["maxZoom"], 20, "最大级别"),
             "spz": _bool(v["spz"], True)}
        o = _origin(v.get("origin"))
        if o:
            t["origin"] = o
        return t
    raise ValueError(f"未支持的任务类型: {ttype}")


def _first_files(inputs) -> list[str]:
    if not inputs:
        return []
    first = inputs[0]
    if isinstance(first, str):
        return [first]
    if isinstance(first, dict):
        return _as_list(first.get("files") or ([first["file"]] if first.get("file") else []))
    return []


def _fmt_list(paths: list[str]) -> str:
    return ";".join(paths)


def _fmt_origin(o) -> str:
    if isinstance(o, dict) and "lon" in o and "lat" in o:
        return f"{o.get('lon')},{o.get('lat')},{o.get('height', 0)}"
    return ""


def parse_task(task: dict) -> tuple[str, dict]:
    """把 CLI task JSON 反向映射为 (任务类型, 表单值)，供导入配置使用。"""
    if not isinstance(task, dict):
        raise ValueError("任务配置必须是 JSON 对象")
    ttype = str(task.get("type") or task.get("_type") or "")
    if ttype not in TASK_SPECS:
        raise ValueError(f"未知任务类型: {ttype!r}（支持: {', '.join(TASK_SPECS)}）")
    v = defaults(ttype)
    inputs = task.get("inputs") or []
    outputs = task.get("outputs") or []
    ser = (outputs[0].get("serialize") if outputs and isinstance(outputs[0], dict) else None) or {}
    ts = task.get("tilescheme") or {}
    out = task.get("output") or {}

    if ttype == "terrain":
        v["inputs"] = _fmt_list(_first_files(inputs))
        v["maxzoom"] = (inputs[0].get("maxzoom", 0) if inputs and isinstance(inputs[0], dict) else 0)
        v["output"] = ser.get("path", "")
        v["scheme"] = str(ts.get("type", "4326"))
        v["tilesize"] = ts.get("tilesize", 65)
        v["tiletrans"] = ser.get("tiletrans", "tms")
        v["zip"] = ser.get("zip", False)
    elif ttype == "image":
        v["inputs"] = _fmt_list(_first_files(inputs))
        v["maxzoom"] = (inputs[0].get("maxzoom", 0) if inputs and isinstance(inputs[0], dict) else 0)
        v["output"] = ser.get("path", "")
        v["scheme"] = str(ts.get("type", 3857))
        v["tilesize"] = str(ts.get("tilesize", 256))
        v["tiletrans"] = ser.get("tiletrans", "google")
        v["tmscompatible"] = ts.get("tmscompatible", True)
    elif ttype == "heightmap":
        v["terrains"] = _fmt_list(_as_list(task.get("terrains")))
        v["output"] = out if isinstance(out, str) else ""
        o = task.get("options") or {}
        llh = o.get("lonLatHeight")
        if isinstance(llh, str) and len(llh.split(",")) == 3:
            lon, lat, h = [p.strip() for p in llh.split(",")]
            v["lon"], v["lat"], v["height"] = lon, lat, h
        else:
            v["lon"], v["lat"], v["height"] = o.get("lon", 0), o.get("lat", 0), o.get("height", 0)
        for k in ("resolution", "sectionSize", "sectionNumberX", "sectionNumberY"):
            if k in o:
                v[k] = o[k]
        v["sectionSize"] = str(v["sectionSize"])
    elif ttype == "imageandterrain":
        v["terrain"] = task.get("terrain", "")
        v["image"] = task.get("image", "")
        v["output"] = out.get("path", "") if isinstance(out, dict) else ""
        v["maxLevel"] = task.get("maxLevel", -1)
        v["outPutb3dm"] = task.get("outPutb3dm", False)
        v["implicitTiling"] = task.get("implicitTiling", True)
    elif ttype == "tile2tile":
        inp = task.get("input") or {}
        if "sqlite" in inp:
            v["direction"] = "unpack"
            v["source"] = inp["sqlite"].get("path", "")
            v["output"] = out.get("path", "") if isinstance(out, dict) else ""
            v["tiletrans"] = out.get("tiletrans", "tms") if isinstance(out, dict) else "tms"
        else:
            v["direction"] = "pack"
            v["source"] = inp.get("file", {}).get("path", "")
            sq = out.get("sqlite") or {}
            v["output"] = sq.get("path", "")
            v["zip"] = sq.get("zip", True)
    elif ttype == "osgb":
        inp = task.get("input") or {}
        v["input_dir"] = inp.get("path", "")
        v["in_srs"] = inp.get("in_srs", "ENU")
        v["srsorigin"] = inp.get("srsorigin", "")
        v["output"] = out.get("path", "") if isinstance(out, dict) else ""
        for k in ("reverseTriangle", "outPutb3dm", "mergeTop", "enuPerTile", "recover"):
            v[k] = task.get(k, False)
        v["cache_path"] = (task.get("cach") or {}).get("path", "")
    elif ttype == "model":
        v["inputs"] = _fmt_list(_as_list(task.get("inputs")))
        v["output"] = out.get("path", "") if isinstance(out, dict) else ""
        v["mode"] = task.get("mode", "lod")
        v["outPutb3dm"] = task.get("outPutb3dm", False)
        v["origin"] = _fmt_origin(task.get("origin"))
        lod = task.get("lod") or {}
        v["maxDepth"] = lod.get("maxDepth", task.get("maxDepth", 4))
        v["leafSize"] = lod.get("leafSize", task.get("leafSize", 2000))
    elif ttype == "pdtile_v4":
        v["inputs"] = _fmt_list(_first_files(inputs))
        v["output"] = out.get("path", "") if isinstance(out, dict) else ""
        for k in ("maxPointCount", "maxZoom", "saveColor", "enuRoot"):
            v[k] = task.get(k, v[k])
        v["fields"] = ",".join(task.get("fields") or [])
    elif ttype == "i3dm":
        v["input_file"] = (task.get("input") or {}).get("file", "")
        v["model_file"] = (task.get("model") or {}).get("path", "")
        v["output"] = out.get("path", "") if isinstance(out, dict) else ""
        for k in ("heading", "scale", "height", "xOffset", "yOffset", "zOffset", "seed"):
            if k in task:
                v[k] = task[k]
    elif ttype == "3dgs":
        files = []
        for item in inputs:
            if isinstance(item, str):
                files.append(item)
            elif isinstance(item, dict):
                files.extend(_as_list(item.get("files") or ([item["file"]] if item.get("file") else [])))
        v["inputs"] = _fmt_list(files)
        v["output"] = out.get("path", "") if isinstance(out, dict) else ""
        for k in ("maxPointCount", "maxZoom", "spz"):
            v[k] = task.get(k, v[k])
        v["origin"] = _fmt_origin(task.get("origin"))
    return ttype, v


def validate_task(task: dict) -> list[str]:
    """检查任务 JSON 的核心必填键（表单与 JSON 视图执行前统一校验）。"""
    ttype = str(task.get("type") or "")
    if ttype not in TASK_SPECS:
        return [f"未知任务类型: {ttype!r}"]
    errors: list[str] = []
    if ttype in ("terrain", "image", "pdtile_v4", "3dgs", "model"):
        if not _first_files(task.get("inputs") or []):
            errors.append("请填写输入文件")
    elif ttype == "heightmap":
        if not _as_list(task.get("terrains")):
            errors.append("请填写 DEM 文件")
    elif ttype == "imageandterrain":
        if not task.get("terrain"):
            errors.append("请填写地形瓦片目录")
        if not task.get("image"):
            errors.append("请填写影像瓦片目录")
    elif ttype == "tile2tile":
        inp = task.get("input") or {}
        if "sqlite" in inp:
            if not inp["sqlite"].get("path"):
                errors.append("请填写 .clt 源路径")
        elif "file" in inp:
            if not inp["file"].get("path"):
                errors.append("请填写散列源目录")
        else:
            errors.append("input 必须包含 file 或 sqlite")
    elif ttype == "osgb":
        if not (task.get("input") or {}).get("path"):
            errors.append("请填写模型根目录")
    elif ttype == "i3dm":
        if not (task.get("input") or {}).get("file"):
            errors.append("请填写点位文件")
        if not (task.get("model") or {}).get("path"):
            errors.append("请填写实例模型 .glb")
    out = task.get("output")
    if isinstance(out, dict):
        if not out.get("path") and not (out.get("sqlite") or {}).get("path"):
            errors.append("请填写输出路径")
    elif isinstance(out, str) and out.strip():
        pass
    else:
        outs = task.get("outputs") or []
        if not any(isinstance(o, dict) and (o.get("serialize") or {}).get("path") for o in outs):
            errors.append("请填写输出路径")
    return errors


def validate_inputs(task: dict) -> list[str]:
    """提交前检查输入路径是否存在，返回可读错误列表（不阻断 JSON 高级模式）。"""
    errors: list[str] = []
    ttype = task.get("type", "")
    paths: list[str] = []
    if ttype in ("terrain", "image", "pdtile_v4", "3dgs", "model"):
        inputs = task.get("inputs") or []
        paths.extend(_first_files(inputs))
    elif ttype == "heightmap":
        paths.extend(_as_list(task.get("terrains")))
    elif ttype == "imageandterrain":
        paths.extend([str(task.get("terrain") or ""), str(task.get("image") or "")])
    elif ttype == "tile2tile":
        inp = task.get("input") or {}
        if "sqlite" in inp:
            paths.append(str(inp["sqlite"].get("path") or ""))
        elif "file" in inp:
            paths.append(str(inp["file"].get("path") or ""))
    elif ttype == "osgb":
        paths.append(str((task.get("input") or {}).get("path") or ""))
    elif ttype == "i3dm":
        paths.append(str((task.get("input") or {}).get("file") or ""))
        paths.append(str((task.get("model") or {}).get("path") or ""))
    for p in paths:
        if not p:
            continue
        if not Path(p).exists():
            errors.append(f"输入路径不存在: {p}")
    return errors


def load_task_file(path: str | Path) -> dict:
    return json.loads(Path(path).read_text(encoding="utf-8"))


def save_task_file(task: dict, path: str | Path) -> None:
    Path(path).write_text(json.dumps(task, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

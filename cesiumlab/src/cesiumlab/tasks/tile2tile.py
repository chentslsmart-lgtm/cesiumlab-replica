"""tile2tile —— 散列 3D Tiles 目录 ⇄ `.clt` 紧凑容器（对照 specs/05）。

方向由 task["input"] 形状决定（官方 `FUN_1400038d0` 输入工厂）：
- `{"sqlite": {"path": clt}}` → 解包到 output（file）
- `{"file": {"path": dir}}`   → 打包为 output（sqlite），目录为 tileset.json 父目录
信封/任务结构见 specs/05 §1；taskjson 解析（加密/明文）见 specs/05 §2（加密分支待服务端接入，当前仅明文）。
"""
from __future__ import annotations

import os
from pathlib import Path

from ..storage import TilesStorageFile, TilesStorageSqlite, create_storage


def _iter_files(root: Path):
    """对照 InputStorageFile：递归枚举普通文件，相对路径保持输入根（反斜杠由写侧归一为正斜杠）。"""
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            full = Path(dirpath) / name
            if full.is_file():
                rel = full.relative_to(root)
                yield rel, full


def run(task: dict, log=print) -> bool:
    inp = task.get("input") or {}
    out = task.get("output") or {}
    if "sqlite" in inp:
        # ---------- 解包：.clt → 散列 ----------
        clt_path = inp["sqlite"].get("path")
        if not clt_path or not Path(clt_path).is_file():
            log(f"not found: {clt_path}")
            return False
        src = TilesStorageSqlite(log=log)
        if not src.config({"path": clt_path}):
            return False
        dst = create_storage(out, log=log)
        if not isinstance(dst, TilesStorageFile):
            log("output config failed: unpack requires file output")
            return False
        ok = True
        for rel, content in src.items():
            # .clt 内 path 以 / 分隔；写散列时按官方 TilesStorageFile 直接拼接
            if not dst.save_file(rel, content):
                ok = False
        src.close()
        return ok
    if "file" in inp:
        # ---------- 打包：散列 → .clt ----------
        root = Path(inp["file"].get("path", ""))
        if not root.is_dir():
            log(f"not found: {root}")
            return False
        dst = create_storage(out, log=log)
        if not isinstance(dst, TilesStorageSqlite):
            log("output config failed: pack requires sqlite output")
            return False
        ok = True
        for rel, full in _iter_files(root):
            content = full.read_bytes()
            if not dst.save_file(str(rel), content, "file"):
                ok = False
        dst.close()
        return ok
    log("task config failed: input must contain file or sqlite")
    return False

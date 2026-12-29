"""任务分发与公共解析。"""
from __future__ import annotations

import json
from pathlib import Path

from . import (gs3d, heightmap, i3dm, image, imageandterrain, model, osgb, pdtile,
               terrain, tile2tile)

TASK_TYPES = {
    # 首期：五类精确级任务
    "tile2tile": tile2tile.run,
    "image": image.run,
    "terrain": terrain.run,
    "heightmap": heightmap.run,
    "imageandterrain": imageandterrain.run,
    # 二期：五类模型/点云任务（specs/06–10）
    "osgb": osgb.run,
    "model": model.run,
    "pdtile_v4": pdtile.run,
    "i3dm": i3dm.run,
    "3dgs": gs3d.run,
}


def load_task(task_file: str, log=print) -> dict | None:
    """对照 specs/05 §2 / specs/06 §2：读 task 文件；无扩展名 → 加密 taskjson（仅明文）。"""
    p = Path(task_file)
    if not p.is_file():
        log(f"task file not found: {task_file}")
        return None
    content = p.read_text(encoding="utf-8", errors="replace")
    if not p.suffix:  # 加密任务文件分支（DecryptTaskJson）——未实现，如实报错
        log("encrypted taskjson not supported; pass a plain .json task file")
        return None
    try:
        task = json.loads(content)
    except ValueError as e:
        log(f"task config failed: invalid json ({e})")
        return None
    log("task config success")
    return task


def run_task(task: dict, log=print) -> bool:
    ttype = task.get("type") or task.get("_type") or ""
    # CLI task.json 顶层即任务体；官方信封 type 在外层，taskjson 为加密串。
    runner = TASK_TYPES.get(ttype)
    if runner is None:
        log(f"task config failed: unknown task type {ttype!r} (supported: "
            + ", ".join(sorted(TASK_TYPES)) + ")")
        return False
    return runner(task, log=log)

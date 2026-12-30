"""CLI 入口：python -m cesiumlab --task=task.json

gflags 风格参数与官方对齐：--task / --taskname / --taskserver / --inputinfo。
另提供分发服务：python -m cesiumlab serve --root <数据目录> [--port 8000]
"""
from __future__ import annotations

import argparse
import sys

from .tasks import load_task, run_task


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(
        prog="cesiumlab",
        description="CesiumLab 基础数据处理平台复刻（M1：五类精确级任务 + 二期五类模型/点云任务）",
    )
    sub = ap.add_subparsers(dest="cmd")
    sub.add_parser("gui", help="启动桌面 GUI 切片工具（PySide6）")
    sp = sub.add_parser("serve", help="瓦片数据分发服务（CORS/Range/防穿越）")
    sp.add_argument("--root", required=True, help="数据根目录")
    sp.add_argument("--host", default="0.0.0.0")
    sp.add_argument("--port", type=int, default=8000)

    task_p = ap.add_argument("--task", required=False, help="任务 JSON 文件路径")
    ap.add_argument("--taskname", default="")
    ap.add_argument("--taskserver", default="")
    ap.add_argument("--inputinfo", default="")
    ap.add_argument("--recover", action="store_true",
                    help="osgb 断点续跑：从 cache.db 恢复（对照 specs/06 §2）")
    args = ap.parse_args(argv)

    if args.cmd == "gui":
        try:
            from .gui.app import main as gui_main
        except ImportError as e:
            print(f"GUI 依赖未安装: {e}\n请执行: pip install PySide6")
            return 1
        return gui_main([])

    if args.cmd == "serve":
        from .server import serve
        serve(args.root, host=args.host, port=args.port)
        return 0

    if not args.task:
        task_p.error("--task is required (or use subcommand serve)")
    task = load_task(args.task)
    if task is None:
        return 1
    if args.recover:
        task["recover"] = True
    ok = run_task(task)
    print("finished" if ok else "failed")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())

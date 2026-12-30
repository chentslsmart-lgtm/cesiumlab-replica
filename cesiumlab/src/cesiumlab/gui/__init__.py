"""桌面 GUI 切片工具（PySide6）。"""
from .config import build_task, defaults, parse_task, validate_inputs
from .specs import TASK_ORDER, TASK_SPECS

__all__ = ["TASK_ORDER", "TASK_SPECS", "build_task", "defaults", "parse_task", "validate_inputs"]

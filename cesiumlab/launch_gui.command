#!/bin/bash
# macOS 双击启动 CesiumLab 复刻桌面切片工具
cd "$(dirname "$0")" || exit 1
export PYTHONPATH="$(pwd)/src:$PYTHONPATH"
exec python3 -m cesiumlab gui

"""TilesStorageFile —— 散列输出（对照 specs/05 §6）。

语义：相对路径拼接到根目录；逐文件 mkdirs；裸 ofstream 写（无压缩、无 md5）。
失败语义与官方一致：mkDirs failed / ofstream failed → 返回 False。
"""
from __future__ import annotations

import os
from pathlib import Path


class TilesStorageFile:
    def __init__(self, log=print):
        self.log = log
        self.root: str = ""

    def config(self, output: dict) -> bool:
        path = output.get("path")
        if not path or not isinstance(path, str):
            self.log('"path" error (TilesStorageFile.cpp:0x69 equivalent)')
            return False
        self.root = path
        Path(self.root).mkdir(parents=True, exist_ok=True)
        return True

    def save_file(self, path: str, content: bytes, ftype: str = "file") -> bool:
        """path 为相对路径（相对 tileset.json 目录）；绝对路径则原样使用。"""
        p = Path(path)
        if not p.is_absolute():
            p = Path(self.root) / path
        try:
            p.parent.mkdir(parents=True, exist_ok=True)
        except OSError:
            self.log("mkDirs failed (TilesStorageFile.cpp:0x62)")
            return False
        try:
            p.write_bytes(content)
            return True
        except OSError:
            self.log("ofstream failed (TilesStorageFile.cpp:0x68)")
            return False

    def get_file(self, path: str) -> bytes | None:
        p = Path(path)
        if not p.is_absolute():
            p = Path(self.root) / path
        if p.is_file():
            return p.read_bytes()
        return None

    def count(self) -> int:
        n = 0
        for _, _, files in os.walk(self.root):
            n += len(files)
        return n

    def save_json(self, js: str, path: str = "tileset.json") -> bool:
        return self.save_file(path, js.encode("utf-8"), "json")

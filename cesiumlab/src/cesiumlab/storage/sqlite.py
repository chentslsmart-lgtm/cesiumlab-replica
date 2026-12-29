"""TilesStorageSqlite —— `.clt` 紧凑存储（对照 specs/00 §2 / specs/05 §6）。

与官方 `XBSJ::TilesStorageSqlite`（XbsjStorage.dll）逐项对齐：
- DDL：`tiles(md5 VARCHAR(16), path text, tile blob, type VARCHAR(20))`
       + `CREATE UNIQUE INDEX if not exists tiles_md5key ON tiles (md5);`
       + `infos(params text)`
- saveFile：路径反斜杠转正斜杠；**md5 = md5(路径)**（非内容！）；**blob 无条件 gzip**（windowBits 31）；
  `replace into tiles values(?,?,?,?)`；每 commitCount 行 commit+begin（commitCount<=0 → 每行一提交）。
- config：建表后写 `infos` 行 `{"zip":true}`（官方硬编码，不走配置键）。
- 读取：`select tile from tiles where path=?`；zip=true 时先 gunzip。
"""
from __future__ import annotations

import hashlib
import json
import sqlite3
import zlib
from pathlib import Path

_DDL_TILES = (
    "CREATE TABLE if not exists tiles (md5 VARCHAR(16), path text, tile blob, type VARCHAR(20));"
)
_DDL_INDEX = "CREATE UNIQUE INDEX  if not exists tiles_md5key ON tiles  (md5);"
_DDL_INFOS = "CREATE TABLE if not exists infos (params text);"
SQL_INSERT = "replace into tiles values(?,?,?,?)"
SQL_EXISTS = "select md5 from  tiles where md5=?"
SQL_GET = "select tile from  tiles where path=?"
SQL_COUNT = "select count(1) from tiles"
SQL_PARAMS = "select params from infos limit 1"


def gzip_compress(data: bytes, level: int = -1) -> bytes:
    """对照 XbsjMiscUtil::compress：gzip 封装（windowBits 31），level -1 为 zlib 默认。"""
    c = zlib.compressobj(level, zlib.DEFLATED, 31, 8, 0)
    return c.compress(data) + c.flush()


def gzip_decompress(data: bytes) -> bytes:
    """对照 XbsjMiscUtil::uncompress：优先 gzip（31），回退 zlib（15）。"""
    try:
        return zlib.decompress(data, 31)
    except zlib.error:
        return zlib.decompress(data, 15)


class TilesStorageSqlite:
    def __init__(self, log=print):
        self.log = log
        self.path: str = ""
        self.db: sqlite3.Connection | None = None
        self.ziped = False
        self.commit_count = 0
        self._pending = 0

    def config(self, cfg: dict) -> bool:
        path = cfg.get("path")
        if not path or not isinstance(path, str):
            self.log('"path" error (TilesStorageSqlite.cpp:0x69)')
            return False
        self.path = path
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        cc = cfg.get("commitCount")
        if isinstance(cc, (int, float)) and not isinstance(cc, bool):
            self.commit_count = int(cc)
        self.db = sqlite3.connect(self.path)
        for ddl in (_DDL_TILES, _DDL_INDEX, _DDL_INFOS):
            self.db.execute(ddl)
        # 官方 config 硬编码写 {"zip": true}（FUN_18000c2e0）；已存在则不重复写入
        # （读取已有 .clt 时 config 也会被调用，避免 infos 表追加重复行）
        row = self.db.execute("select count(*) from infos").fetchone()
        if not row or row[0] == 0:
            self.db.execute("replace into infos values(?)", (json.dumps({"zip": True}),))
        self.db.commit()
        self.ziped = True
        return True

    # ---------- 写 ----------
    def save_file(self, path: str, content: bytes, ftype: str = "file") -> bool:
        path = path.replace("\\", "/")
        md5 = hashlib.md5(path.encode("utf-8")).hexdigest()  # 官方语义：md5(路径)
        blob = gzip_compress(content)  # 官方语义：无条件 gzip
        self.db.execute(SQL_INSERT, (md5, path, blob, ftype))
        if self.commit_count <= 0:
            self.db.commit()
        else:
            self._pending += 1
            if self._pending >= self.commit_count:
                self._pending = 0
                self.db.commit()
        return True

    def save_json(self, js: str, path: str = "tileset.json") -> bool:
        return self.save_file(path, js.encode("utf-8"), "json")

    # ---------- 读 ----------
    def _ziped(self) -> bool:
        if self.db is None:
            return False
        row = self.db.execute(SQL_PARAMS).fetchone()
        if not row:
            return False
        try:
            return bool(json.loads(row[0]).get("zip", False))
        except (ValueError, TypeError):
            return False

    def get_file(self, path: str) -> bytes | None:
        path = path.replace("\\", "/")
        row = self.db.execute(SQL_GET, (path,)).fetchone()
        if not row:
            return None
        blob = row[0]
        if self._ziped():
            return gzip_decompress(blob)
        return blob

    def exists(self, path: str) -> bool:
        md5 = hashlib.md5(path.replace("\\", "/").encode("utf-8")).hexdigest()
        return self.db.execute(SQL_EXISTS, (md5,)).fetchone() is not None

    def count(self) -> int:
        return int(self.db.execute(SQL_COUNT).fetchone()[0])

    def items(self):
        """迭代 (path, 原始内容) —— zip=true 时自动 gunzip（对照 InputStorageSqlite::convert）。"""
        ziped = self._ziped()
        for path, blob in self.db.execute("select path,tile from tiles"):
            yield path, (gzip_decompress(blob) if ziped else blob)

    def close(self):
        if self.db is not None:
            self.db.commit()
            self.db.close()
            self.db = None

"""TilesStorage 输出后端（对照 specs/00 §2 / specs/05 §3、§6）。

工厂分派序与官方 `XBSJ::TilesStorage::createStorage` 一致：
sqlite → mongodb → postgres → minio → 默认 file。
首期实现 sqlite 与 file；mongodb/postgres/minio 未实现（抛 NotImplementedError）。
"""
from __future__ import annotations

from .file import TilesStorageFile
from .sqlite import TilesStorageSqlite

__all__ = ["create_storage", "TilesStorageFile", "TilesStorageSqlite"]


def create_storage(output: dict, log=print):
    """按 task["output"] 创建存储后端（对照 specs/05 §3 分派序）。

    output 形如 {"path": ..., "type": "file"} 或 {"type": "sqlite", "sqlite": {"path": ...}}。
    """
    otype = output.get("type", "")
    if otype == "sqlite" or "sqlite" in output:
        cfg = output.get("sqlite") or {"path": output.get("path", "")}
        st = TilesStorageSqlite(log=log)
        if st.config(cfg):
            return st
        raise RuntimeError("init storage failed: sqlite config failed")
    if otype in ("mongodb", "postgres", "minio", "mongo"):
        raise NotImplementedError(f"存储后端 {otype} 未在首期实现（二期纳入）")
    # 默认 file
    st = TilesStorageFile(log=log)
    if st.config(output):
        return st
    raise RuntimeError("init storage failed: file config failed")

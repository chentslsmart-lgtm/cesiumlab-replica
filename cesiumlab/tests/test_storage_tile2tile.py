"""tile2tile 与存储层一致性测试（对照 specs/00、05 与 verify/run_verify.py 的结论）。"""
from __future__ import annotations

import hashlib
import json
import sqlite3

import pytest

from cesiumlab.storage import TilesStorageSqlite, create_storage
from cesiumlab.storage.sqlite import gzip_decompress
from cesiumlab.tasks import run_task

FILES = {
    "tileset.json": b'{"asset":{"version":"1.0"}}',
    "1/0_0_0.b3dm": bytes(range(64)),
    "1/0_0_1.b3dm": b"\x00" * 32,
}


@pytest.fixture()
def loose(tmp_path):
    for rel, data in FILES.items():
        p = tmp_path / "in" / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    return tmp_path / "in"


def test_sqlite_storage_spec_conformance(tmp_path):
    """B1–B5：DDL / infos / md5=路径 / type / blob gzip。"""
    clt = tmp_path / "a.clt"
    st = TilesStorageSqlite()
    assert st.config({"path": str(clt)})
    for rel, data in FILES.items():
        st.save_file(rel, data)
    st.close()

    db = sqlite3.connect(clt)
    ddl = db.execute("select sql from sqlite_master where name='tiles'").fetchone()[0]
    assert "md5 VARCHAR(16)" in ddl and "tile blob" in ddl and "type VARCHAR(20)" in ddl
    infos = json.loads(db.execute("select params from infos limit 1").fetchone()[0])
    assert infos == {"zip": True}
    md5, path, blob, ftype = db.execute(
        "select md5,path,tile,type from tiles where path='tileset.json'").fetchone()
    assert md5 == hashlib.md5(b"tileset.json").hexdigest()
    assert ftype == "file" and blob[:2] == b"\x1f\x8b"
    db.close()


def test_pack_unpack_roundtrip(tmp_path, loose):
    """B6：散列 → .clt → 散列 字节级往返一致（验收标准 2）。"""
    clt = tmp_path / "t.clt"
    out = tmp_path / "out"
    assert run_task({"type": "tile2tile",
                     "input": {"file": {"path": str(loose)}},
                     "output": {"path": str(clt), "type": "sqlite"}})
    assert run_task({"type": "tile2tile",
                     "input": {"sqlite": {"path": str(clt)}},
                     "output": {"path": str(out), "type": "file"}})
    for rel, data in FILES.items():
        assert (out / rel).read_bytes() == data


def test_unpack_gunzip_when_zip_true(tmp_path):
    """官方解包语义：infos.zip=true 时逐行 gunzip。"""
    clt = tmp_path / "b.clt"
    st = TilesStorageSqlite()
    assert st.config({"path": str(clt)})
    st.save_file("x.txt", b"hello gzip")
    st.close()
    st2 = TilesStorageSqlite()
    st2.config({"path": str(clt)})
    assert st2.get_file("x.txt") == b"hello gzip"
    assert st2.count() == 1
    st2.close()


def test_create_storage_dispatch(tmp_path):
    """specs/05 §3 分派：sqlite 优先、默认 file、未知后端报未实现。"""
    f = create_storage({"path": str(tmp_path / "d"), "type": "file"})
    assert f.root == str(tmp_path / "d")
    s = create_storage({"type": "sqlite", "sqlite": {"path": str(tmp_path / "c.clt")}})
    assert s.db is not None
    s.close()
    with pytest.raises(NotImplementedError):
        create_storage({"type": "minio", "minio": {}})

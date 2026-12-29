"""分发服务与预览生成测试（验收标准 #7 / #8 / #1）。"""
from __future__ import annotations

import json
import struct
import urllib.request

import pytest

from cesiumlab.demo import generate
from cesiumlab.server import TileServer


@pytest.fixture(scope="module")
def served(tmp_path_factory):
    """一组瓦片数据 + 运行中的分发服务。"""
    root = tmp_path_factory.mktemp("serve_root")
    ter = root / "ter"
    (ter / "3" / "12").mkdir(parents=True)
    (ter / "0").mkdir()
    (ter / "layer.json").write_text(json.dumps({"format": "quantized-mesh-1.0"}))
    (ter / "meta.json").write_text(json.dumps(
        {"latLonBounds": {"west": 100.0, "south": 30.0, "east": 120.0, "north": 46.0},
         "proj": 4326, "maxzoom": 3, "tiletrans": "tms", "ziped": False}))
    (ter / "3" / "12" / "5.terrain").write_bytes(b"\x00" * 1000)
    img = root / "img"
    (img / "4" / "24").mkdir(parents=True)
    (img / "tilemapresource.xml").write_text("<TileMap/>")
    (img / "4" / "24" / "10.png").write_bytes(b"\x89PNG\r\n\x1a\n" + b"A" * 500)
    srv = TileServer(root, port=0).start()
    yield srv.url
    srv.stop()


def _get(url, headers=None):
    req = urllib.request.Request(url, headers=headers or {})
    try:
        with urllib.request.urlopen(req) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()


def test_serve_cors_and_content_type(served):
    st, hdr, body = _get(served + "ter/3/12/5.terrain")
    assert st == 200
    assert hdr["Content-Type"] == "application/vnd.quantized-mesh"
    assert hdr["Access-Control-Allow-Origin"] == "*"
    assert hdr["Accept-Ranges"] == "bytes"
    assert len(body) == 1000
    st, hdr, body = _get(served + "ter/layer.json")
    assert st == 200 and hdr["Content-Type"] == "application/json"
    assert json.loads(body)["format"] == "quantized-mesh-1.0"


def test_serve_range_request(served):
    st, hdr, body = _get(served + "ter/3/12/5.terrain",
                         headers={"Range": "bytes=10-19"})
    assert st == 206
    assert hdr["Content-Range"] == "bytes 10-19/1000"
    assert len(body) == 10
    st, hdr, body = _get(served + "img/4/24/10.png",
                         headers={"Range": "bytes=-100"})
    assert st == 206 and len(body) == 100
    st, hdr, _ = _get(served + "ter/3/12/5.terrain",
                      headers={"Range": "bytes=5000-6000"})
    assert st == 416


def test_serve_path_traversal_blocked(served):
    st, _, _ = _get(served + "../etc/passwd")
    assert st in (403, 404)
    st, _, _ = _get(served + "ter/../../../etc/passwd")
    assert st in (403, 404)
    st, _, _ = _get(served + "%2e%2e/%2e%2e/etc/passwd")
    assert st in (403, 404)
    st, _, _ = _get(served + "missing.json")
    assert st == 404


def test_serve_head_and_options(served):
    req = urllib.request.Request(served + "ter/layer.json", method="HEAD")
    with urllib.request.urlopen(req) as r:
        assert r.status == 200
        assert r.headers["Content-Type"] == "application/json"
    req = urllib.request.Request(served + "ter/layer.json", method="OPTIONS")
    with urllib.request.urlopen(req) as r:
        assert r.status == 204


def test_demo_generation(tmp_path):
    """preview.html 生成：含 Cesium CDN、terrain/imagery 加载与数据范围。"""
    root = tmp_path
    ter = root / "ter"
    ter.mkdir()
    (ter / "meta.json").write_text(json.dumps(
        {"latLonBounds": {"west": 100.0, "south": 30.0, "east": 120.0, "north": 46.0}}))
    (ter / "layer.json").write_text("{}")
    img = root / "img"
    img.mkdir()
    (img / "tilemapresource.xml").write_text("<TileMap/>")
    out = generate(str(root), log=lambda *_: None)
    html = out.read_text(encoding="utf-8")
    assert "Cesium.js" in html
    assert 'new Cesium.CesiumTerrainProvider({url: "ter"})' in html
    assert "TileMapServiceImageryProvider" in html
    assert '"west": 100.0' in html and '"north": 46.0' in html
    # google 模式改用 UrlTemplate
    out2 = generate(str(root), image_tiletrans="google",
                    out=str(root / "preview_google.html"), log=lambda *_: None)
    assert "UrlTemplateImageryProvider" in out2.read_text(encoding="utf-8")

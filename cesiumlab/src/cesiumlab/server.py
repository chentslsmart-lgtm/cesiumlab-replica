"""瓦片分发服务（验收标准 #7）。

行为对齐官方发布服务的关键语义：
- CORS：所有响应带 Access-Control-Allow-Origin（Cesium 前端跨域加载必需）；
- Content-Type 按扩展名（.terrain → application/vnd.quantized-mesh 等）；
- Range/206 断点续传（影像/大文件）；
- 路径穿越防护：解析后必须落在数据根内，越界一律 403；
- layer.json / tileset.json / meta.json 等元数据按普通文件发现（无额外路由）。
"""
from __future__ import annotations

import re
import socketserver
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

CONTENT_TYPES = {
    ".terrain": "application/vnd.quantized-mesh",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ktx2": "image/ktx2",
    ".json": "application/json",
    ".xml": "text/xml",
    ".html": "text/html",
    ".subtree": "application/octet-stream",
    ".b3dm": "model/b3dm",
    ".glb": "model/gltf-binary",
    ".pnts": "application/octet-stream",
    ".uesetting": "application/json",
}

_RANGE_RE = re.compile(r"bytes=(\d*)-(\d*)$")


class _Handler(BaseHTTPRequestHandler):
    server_version = "cesiumlab-replica/0.1"
    protocol_version = "HTTP/1.1"
    root: Path = Path(".")

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Range, Origin, Content-Type")

    def do_OPTIONS(self):  # noqa: N802
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def _resolve(self, path: str) -> Path | None:
        rel = unquote(urlsplit(path).path).lstrip("/")
        if not rel:
            return None
        candidate = (self.root / rel).resolve()
        root = self.root.resolve()
        if candidate != root and root not in candidate.parents:
            return None  # 路径穿越
        return candidate

    def _serve(self, head_only: bool):
        target = self._resolve(self.path)
        if target is None or not target.is_file():
            self.send_response(404 if target is not None else 403)
            self._cors()
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        size = target.stat().st_size
        ctype = CONTENT_TYPES.get(target.suffix.lower(), "application/octet-stream")
        rng = self.headers.get("Range")
        start, end = 0, size - 1
        partial = False
        if rng:
            m = _RANGE_RE.match(rng.strip())
            if m and size > 0:
                a, b = m.group(1), m.group(2)
                if a == "" and b:            # bytes=-N 尾部区间
                    start = max(size - int(b), 0)
                    end = size - 1
                else:
                    start = int(a) if a else 0
                    end = int(b) if b else size - 1
                if start > end or start >= size:
                    self.send_response(416)
                    self._cors()
                    self.send_header("Content-Range", f"bytes */{size}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                end = min(end, size - 1)
                partial = True
        length = end - start + 1
        self.send_response(206 if partial else 200)
        self._cors()
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        if partial:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.send_header("Content-Length", str(length))
        self.end_headers()
        if head_only:
            return
        with target.open("rb") as f:
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(65536, remaining))
                if not chunk:
                    break
                try:
                    self.wfile.write(chunk)
                except BrokenPipeError:
                    return
                remaining -= len(chunk)

    def do_GET(self):  # noqa: N802
        self._serve(head_only=False)

    def do_HEAD(self):  # noqa: N802
        self._serve(head_only=True)

    def log_message(self, fmt, *args):  # 静默，测试可见性靠断言
        pass


class TileServer:
    """数据根目录分发服务：serve(root).start()/stop()。"""

    def __init__(self, root, host="127.0.0.1", port=0):
        self.root = Path(root).resolve()
        self.host = host
        handler = type("_H", (_Handler,), {"root": self.root})
        self.httpd = ThreadingHTTPServer((host, port), handler)
        self.port = self.httpd.server_address[1]
        self._thread = None

    def start(self):
        self._thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self._thread.start()
        return self

    def stop(self):
        self.httpd.shutdown()
        self.httpd.server_close()
        if self._thread:
            self._thread.join(timeout=5)

    @property
    def url(self) -> str:
        return f"http://{self.host}:{self.port}/"


def serve(root, host="0.0.0.0", port=8000) -> TileServer:
    """前台启动（CLI 用）。"""
    srv = TileServer(root, host=host, port=port)
    print(f"serving {srv.root} at {srv.url}")
    srv.httpd.serve_forever()
    return srv

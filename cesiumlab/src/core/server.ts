// 分发服务：静态文件 + /api/layers 自动发现 + CORS + gzip 地形 + 路径穿越防护
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readdir, readFile, stat } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { ecefToLonLat, type BBox } from "./geo.js";
import type { LayerJson } from "./terrain.js";
import type { ImageryMetadata } from "./imagery.js";
import type { Tileset } from "./tileset.js";

export interface LayersResponse {
  terrain: { url: string; bounds: BBox; minzoom: number; maxzoom: number } | null;
  imagery: Array<{
    name: string;
    url: string;
    bounds: BBox;
    minzoom: number;
    maxzoom: number;
    tileSize: number;
    format: string;
  }>;
  tilesets: Array<{
    name: string;
    url: string;
    bounds?: BBox;
    center?: [number, number, number];
    radius?: number;
  }>;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".bin": "application/octet-stream",
  ".pnts": "application/octet-stream",
  ".b3dm": "application/octet-stream",
  ".i3dm": "application/octet-stream",
  ".terrain": "application/vnd.quantized-mesh",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

async function listDirs(path: string): Promise<string[]> {
  try {
    const entries = await readdir(path, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** 扫描分发根目录，发现可用的地形 / 影像 / 3D Tiles 数据集 */
export async function discoverLayers(root: string): Promise<LayersResponse> {
  const result: LayersResponse = { terrain: null, imagery: [], tilesets: [] };

  const layer = await readJson<LayerJson>(join(root, "terrain", "layer.json"));
  if (layer) {
    result.terrain = { url: "/terrain/", bounds: layer.bounds, minzoom: layer.minzoom, maxzoom: layer.maxzoom };
  }

  for (const name of (await listDirs(join(root, "imagery"))).sort()) {
    const meta = await readJson<ImageryMetadata>(join(root, "imagery", name, "metadata.json"));
    if (!meta) continue;
    result.imagery.push({
      name,
      url: `/imagery/${name}/{z}/{x}/{y}.${meta.extension}`,
      bounds: meta.bounds,
      minzoom: meta.minzoom,
      maxzoom: meta.maxzoom,
      tileSize: meta.tileSize,
      format: meta.format,
    });
  }

  for (const name of (await listDirs(join(root, "tiles"))).sort()) {
    const tileset = await readJson<Tileset>(join(root, "tiles", name, "tileset.json"));
    if (!tileset) continue;
    const item: LayersResponse["tilesets"][number] = { name, url: `/tiles/${name}/tileset.json` };
    const box = tileset.root?.boundingVolume?.box;
    if (box && box.length === 12) {
      const [lon, lat, h] = ecefToLonLat(box[0]!, box[1]!, box[2]!);
      item.center = [lon, lat, h];
      item.radius = Math.hypot(box[3]!, box[7]!, box[11]!);
      const dLon = (item.radius / (111320 * Math.cos((lat * Math.PI) / 180))) * 1.2;
      const dLat = (item.radius / 110540) * 1.2;
      item.bounds = [lon - dLon, lat - dLat, lon + dLon, lat + dLat];
    }
    result.tilesets.push(item);
  }
  return result;
}

export interface ServeOptions {
  root: string;
  port?: number;
  host?: string;
  quiet?: boolean;
}

export interface RunningServer {
  server: Server;
  port: number;
  url: string;
  root: string;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
  });
  res.end(buf);
}

/** 解析并校验请求路径，越界 / 非法返回 null */
export function safeResolve(root: string, rawPath: string): string | null {
  let pathname: string;
  try {
    pathname = decodeURIComponent(rawPath.split("?")[0] ?? "/");
  } catch {
    return null;
  }
  if (pathname.includes("\0") || pathname.includes("\\")) return null;
  const segments = pathname.split("/");
  if (segments.some((s) => s === ".." || s === ".")) return null;
  const absRoot = resolve(root);
  const target = resolve(absRoot, `.${pathname.startsWith("/") ? pathname : "/" + pathname}`);
  if (target !== absRoot && !target.startsWith(absRoot + sep)) return null;
  return target;
}

export function createStaticServer(opts: ServeOptions): Server {
  const root = resolve(opts.root);
  const quiet = opts.quiet ?? false;
  const log = (line: string): void => {
    if (!quiet) console.log(line);
  };

  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Range");
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    if (method !== "GET" && method !== "HEAD") {
      sendJson(res, 405, { error: "Method Not Allowed" });
      return;
    }
    const pathname = url.split("?")[0] ?? "/";

    try {
      if (pathname === "/api/health") {
        sendJson(res, 200, { status: "ok", service: "cesiumlab-replica", version: "0.1.0" });
        return;
      }
      if (pathname === "/api/layers") {
        sendJson(res, 200, await discoverLayers(root));
        return;
      }
      if (pathname === "/" || pathname === "/viewer") {
        res.writeHead(302, { Location: "/viewer/" });
        res.end();
        return;
      }
      let rel = pathname;
      if (rel === "/viewer/") rel = "/viewer/index.html";
      const target = safeResolve(root, rel);
      if (!target) {
        sendJson(res, 400, { error: "Bad Request: invalid path" });
        log(`${method} ${url} -> 400`);
        return;
      }
      let info;
      try {
        info = await stat(target);
      } catch {
        sendJson(res, 404, { error: "Not Found", path: pathname });
        log(`${method} ${url} -> 404`);
        return;
      }
      if (!info.isFile()) {
        sendJson(res, 404, { error: "Not Found", path: pathname });
        log(`${method} ${url} -> 404`);
        return;
      }
      const ext = extname(target).toLowerCase();
      const buf = await readFile(target);
      const headers: Record<string, string | number> = {
        "Content-Type": MIME[ext] ?? "application/octet-stream",
        "Content-Length": buf.length,
        "Cache-Control": ext === ".json" || ext === ".html" ? "no-cache" : "public, max-age=3600",
      };
      if (ext === ".terrain") headers["Content-Encoding"] = "gzip";
      res.writeHead(200, headers);
      if (method === "HEAD") res.end();
      else res.end(buf);
      log(`${method} ${url} -> 200 (${buf.length}B)`);
    } catch (err) {
      sendJson(res, 500, { error: "Internal Server Error", detail: err instanceof Error ? err.message : String(err) });
      log(`${method} ${url} -> 500 ${err instanceof Error ? err.message : String(err)}`);
    }
  });
}

/** 启动服务；port=0 时由系统分配空闲端口 */
export function startServer(opts: ServeOptions): Promise<RunningServer> {
  const server = createStaticServer(opts);
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 8080;
  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      const actualPort = typeof addr === "object" && addr ? addr.port : port;
      resolvePromise({ server, port: actualPort, url: `http://${host}:${actualPort}`, root: resolve(opts.root) });
    });
  });
}

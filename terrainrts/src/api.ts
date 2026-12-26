// TerrainRTS HTTP API：数据集 CRUD、实时瓦片、编辑任务、融合、缓存
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { TerrainService } from "./service.js";

export interface ApiOptions {
  port?: number;
  host?: string;
  gridSize?: number;
  cacheSize?: number;
  quiet?: boolean;
  service?: TerrainService;
}

export interface RunningApi {
  server: Server;
  port: number;
  url: string;
  service: TerrainService;
}

const API_DOC = {
  name: "terrainrts-replica",
  version: "0.1.0",
  endpoints: [
    { method: "GET", path: "/api/health", desc: "健康检查" },
    { method: "GET", path: "/api/datasets", desc: "数据集列表" },
    { method: "POST", path: "/api/datasets", body: "{id?,name?,demPath}", desc: "注册 DEM 数据集（EPSG:4326 GeoTIFF）" },
    { method: "GET", path: "/api/datasets/:id", desc: "数据集详情" },
    { method: "DELETE", path: "/api/datasets/:id", desc: "删除数据集" },
    { method: "POST", path: "/api/datasets/:id/edits", body: "{flatten?|flattenList?,hole?|holeList?,fillHoles?,normals?}", desc: "设置地形编辑算子并清空缓存" },
    { method: "DELETE", path: "/api/datasets/:id/edits", desc: "清空编辑算子" },
    { method: "POST", path: "/api/fusion", body: "{id,name?,members:[id...]}", desc: "创建融合数据集（成员按精度从高到低）" },
    { method: "GET", path: "/terrain/:id/layer.json", desc: "layer.json" },
    { method: "GET", path: "/terrain/:id/:z/:x/:y.terrain", desc: "实时生成 quantized-mesh（gzip）" },
    { method: "GET", path: "/api/cache/stats", desc: "缓存统计" },
    { method: "POST", path: "/api/cache/clear", desc: "清空缓存" },
    { method: "GET", path: "/api/docs", desc: "API 文档" },
  ],
};

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": buf.length, "Cache-Control": "no-store", ...extra });
  res.end(buf);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const v = JSON.parse(text) as unknown;
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error("JSON body 必须是对象");
    return v as Record<string, unknown>;
  } catch (e) {
    throw new Error(`请求体不是合法 JSON: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export function createApiServer(opts: ApiOptions = {}): { server: Server; service: TerrainService } {
  const service = opts.service ?? new TerrainService({ gridSize: opts.gridSize, cacheSize: opts.cacheSize });
  const quiet = opts.quiet ?? false;
  const log = (line: string): void => {
    if (!quiet) console.log(line);
  };

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = decodeURIComponent(url.pathname);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.setHeader("Access-Control-Expose-Headers", "X-Terrain-Cache, X-Encode-Ms");
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    try {
      if (path === "/api/health") {
        sendJson(res, 200, { status: "ok", service: "terrainrts-replica", version: "0.1.0" });
        return;
      }
      if (path === "/api/docs") {
        sendJson(res, 200, API_DOC);
        return;
      }
      if (path === "/api/datasets" && method === "GET") {
        sendJson(res, 200, { datasets: service.listDatasets() });
        return;
      }
      if (path === "/api/datasets" && method === "POST") {
        const body = await readBody(req);
        const info = await service.addDataset({
          id: typeof body.id === "string" ? body.id : undefined,
          name: typeof body.name === "string" ? body.name : undefined,
          demPath: typeof body.demPath === "string" ? body.demPath : "",
        });
        sendJson(res, 201, info);
        log(`POST /api/datasets -> 201 ${info.id}`);
        return;
      }
      if (path === "/api/fusion" && method === "POST") {
        const body = await readBody(req);
        const members = Array.isArray(body.members) ? (body.members as unknown[]).map(String) : [];
        const info = service.createFused({ id: String(body.id ?? ""), name: typeof body.name === "string" ? body.name : undefined, members });
        sendJson(res, 201, info);
        return;
      }
      if (path === "/api/cache/stats" && method === "GET") {
        sendJson(res, 200, service.cacheStats());
        return;
      }
      if (path === "/api/cache/clear" && method === "POST") {
        service.clearCache();
        sendJson(res, 200, { cleared: true, ...service.cacheStats() });
        return;
      }

      // /api/datasets/:id[/edits]
      let m = /^\/api\/datasets\/([^/]+)(\/edits)?$/.exec(path);
      if (m) {
        const id = m[1]!;
        const edits = m[2];
        const info = service.getDataset(id);
        if (!info) {
          sendJson(res, 404, { error: "Dataset Not Found", id });
          return;
        }
        if (edits && method === "POST") {
          const body = await readBody(req);
          const updated = service.setEdits(id, body as Parameters<TerrainService["setEdits"]>[1]);
          sendJson(res, 200, updated);
          return;
        }
        if (edits && method === "DELETE") {
          sendJson(res, 200, service.clearEdits(id));
          return;
        }
        if (!edits && method === "GET") {
          sendJson(res, 200, info);
          return;
        }
        if (!edits && method === "DELETE") {
          service.removeDataset(id);
          sendJson(res, 200, { deleted: true, id });
          return;
        }
      }

      // /api/datasets/:id/layer.json 或 /terrain/:id/layer.json
      m = /^\/(?:api\/datasets|terrain)\/([^/]+)\/layer\.json$/.exec(path);
      if (m && method === "GET") {
        const id = m[1]!;
        if (!service.getDataset(id)) {
          sendJson(res, 404, { error: "Dataset Not Found", id });
          return;
        }
        sendJson(res, 200, service.getLayerJson(id));
        return;
      }

      // /terrain/:id/:z/:x/:y.terrain
      m = /^\/terrain\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.terrain$/.exec(path);
      if (m && method === "GET") {
        const id = m[1]!;
        if (!service.getDataset(id)) {
          sendJson(res, 404, { error: "Dataset Not Found", id });
          return;
        }
        const z = Number(m[2]);
        const x = Number(m[3]);
        const y = Number(m[4]);
        const tile = service.getTile(id, z, x, y);
        if (!tile) {
          sendJson(res, 404, { error: "Tile Not Found", id, z, x, y });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/vnd.quantized-mesh",
          "Content-Encoding": "gzip",
          "Content-Length": tile.buffer.length,
          "Cache-Control": "no-cache",
          "X-Terrain-Cache": tile.cached ? "hit" : "miss",
          "X-Encode-Ms": tile.encodeMs.toFixed(2),
        });
        res.end(tile.buffer);
        log(`GET ${path} -> 200 ${tile.cached ? "hit" : "miss"} ${tile.bytes}B`);
        return;
      }

      sendJson(res, 404, { error: "Not Found", path });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /已存在|不存在|至少需要|必须是|仅支持|缺少/.test(msg) ? 400 : 500;
      sendJson(res, status, { error: msg });
      log(`${method} ${path} -> ${status} ${msg}`);
    }
  });
  return { server, service };
}

export function startApi(opts: ApiOptions = {}): Promise<RunningApi> {
  const { server, service } = createApiServer(opts);
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 8090;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, port: addr.port, url: `http://${host}:${addr.port}`, service });
    });
  });
}

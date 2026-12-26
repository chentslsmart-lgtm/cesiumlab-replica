// PointRTS HTTP API：数据集/任务/瓦片/样式/拾取/融合/导出/Swagger
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { PointService } from "./service.js";

export interface ApiOptions {
  storeDir: string;
  port?: number;
  host?: string;
  quiet?: boolean;
  service?: PointService;
}

export interface RunningApi {
  server: Server;
  port: number;
  url: string;
  service: PointService;
}

function openApiDoc(): Record<string, unknown> {
  return {
    openapi: "3.0.3",
    info: { title: "PointRTS Replica API", version: "0.1.0", description: "点云实时切片与服务平台（净室复刻）" },
    paths: {
      "/api/health": { get: { summary: "健康检查", responses: { "200": { description: "ok" } } } },
      "/api/datasets": {
        get: { summary: "数据集列表", responses: { "200": { description: "数据集数组" } } },
        post: {
          summary: "创建 LAS 入库任务（out-of-core 流式入库）",
          requestBody: { content: { "application/json": { schema: { type: "object", required: ["lasPath"], properties: { id: { type: "string" }, name: { type: "string" }, lasPath: { type: "string" }, maxPointsPerBlock: { type: "integer" }, srs: { type: "string", enum: ["epsg:4326", "epsg:3857"] }, token: { type: "string" } } } } } },
          responses: { "202": { description: "任务已入队" }, "400": { description: "参数错误" } },
        },
      },
      "/api/datasets/{id}": { get: { summary: "数据集详情" }, delete: { summary: "删除数据集" } },
      "/api/datasets/{id}/style": { post: { summary: "设置着色样式（rgb / scalar）" } },
      "/api/datasets/{id}/pick": { get: { summary: "属性拾取：按经纬度与半径查询最近点" } },
      "/api/datasets/{id}/export": { post: { summary: "静态导出 3D Tiles 1.1（tileset.json + glb）" } },
      "/api/tasks": { get: { summary: "任务列表" } },
      "/api/tasks/{id}": { get: { summary: "任务详情与进度" } },
      "/api/fusion": { post: { summary: "多数据集融合发布" } },
      "/tiles/{id}/tileset.json": { get: { summary: "3D Tiles 1.1 tileset.json（需 token 时校验）" } },
      "/tiles/{id}/{nodeId}.glb": { get: { summary: "点云瓦片 GLB（POINTS 图元）" } },
      "/api/docs": { get: { summary: "OpenAPI 文档" } },
    },
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": buf.length, "Cache-Control": "no-store", ...extra });
  res.end(buf);
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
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

function tokenOf(req: IncomingMessage, url: URL): string | null {
  const q = url.searchParams.get("token");
  if (q) return q;
  const auth = req.headers.authorization;
  if (auth && auth.startsWith("Bearer ")) return auth.slice(7).trim();
  const x = req.headers["x-token"];
  return typeof x === "string" ? x : null;
}

export function createApiServer(opts: ApiOptions): { server: Server; service: PointService } {
  const service = opts.service ?? new PointService({ storeDir: opts.storeDir });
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
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Token");
    res.setHeader("Access-Control-Expose-Headers", "X-Tile-Cache");
    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }
    try {
      if (path === "/api/health") {
        sendJson(res, 200, { status: "ok", service: "pointrts-replica", version: "0.1.0", ...service.stats() });
        return;
      }
      if (path === "/api/docs") {
        sendJson(res, 200, openApiDoc());
        return;
      }
      if (path === "/api/stats") {
        sendJson(res, 200, service.stats());
        return;
      }
      if (path === "/api/tasks" && method === "GET") {
        sendJson(res, 200, { tasks: service.listTasks() });
        return;
      }
      let m = /^\/api\/tasks\/([^/]+)$/.exec(path);
      if (m && method === "GET") {
        const t = service.getTask(m[1]!);
        if (!t) {
          sendJson(res, 404, { error: "Task Not Found", id: m[1] });
          return;
        }
        sendJson(res, 200, t);
        return;
      }
      if (path === "/api/datasets" && method === "GET") {
        sendJson(res, 200, { datasets: service.listDatasets().map((d) => ({ ...d, token: d.token ? "***" : undefined })) });
        return;
      }
      if (path === "/api/datasets" && method === "POST") {
        const body = await readBody(req);
        const task = service.enqueueIngest({
          id: typeof body.id === "string" ? body.id : undefined,
          name: typeof body.name === "string" ? body.name : undefined,
          lasPath: typeof body.lasPath === "string" ? body.lasPath : "",
          maxPointsPerBlock: typeof body.maxPointsPerBlock === "number" ? body.maxPointsPerBlock : undefined,
          srs: body.srs === "epsg:3857" ? "epsg:3857" : body.srs === "epsg:4326" ? "epsg:4326" : undefined,
          token: typeof body.token === "string" ? body.token : undefined,
        });
        sendJson(res, 202, { taskId: task.id, datasetId: task.datasetId, task });
        log(`POST /api/datasets -> 202 task=${task.id} dataset=${task.datasetId}`);
        return;
      }
      if (path === "/api/fusion" && method === "POST") {
        const body = await readBody(req);
        const members = Array.isArray(body.members) ? (body.members as unknown[]).map(String) : [];
        const info = service.createFused({ id: String(body.id ?? ""), name: typeof body.name === "string" ? body.name : undefined, members });
        sendJson(res, 201, info);
        return;
      }
      m = /^\/api\/datasets\/([^/]+)(?:\/(style|pick|export))?$/.exec(path);
      if (m) {
        const id = m[1]!;
        const action = m[2];
        if (action === "style" && method === "POST") {
          const body = await readBody(req);
          const style = service.setStyle(id, {
            mode: body.mode === "scalar" ? "scalar" : "rgb",
            field: typeof body.field === "string" ? (body.field as "height" | "intensity" | "classification") : undefined,
            palette: typeof body.palette === "string" ? (body.palette as "terrain") : undefined,
          });
          sendJson(res, 200, { id, style });
          return;
        }
        if (action === "pick" && method === "GET") {
          const lon = Number(url.searchParams.get("lon"));
          const lat = Number(url.searchParams.get("lat"));
          const radius = Number(url.searchParams.get("radius") ?? "50");
          const limit = Number(url.searchParams.get("limit") ?? "10");
          if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
            sendJson(res, 400, { error: "pick 需要 lon 与 lat 参数" });
            return;
          }
          const points = await service.pick(id, lon, lat, Math.max(0.1, radius), Math.max(1, Math.min(1000, limit)));
          sendJson(res, 200, { id, count: points.length, points });
          return;
        }
        if (action === "export" && method === "POST") {
          const body = await readBody(req);
          const outDir = typeof body.outDir === "string" ? body.outDir : "";
          if (!outDir) {
            sendJson(res, 400, { error: "export 需要 outDir" });
            return;
          }
          const result = await service.exportStatic(id, outDir);
          sendJson(res, 200, result);
          return;
        }
        if (!action && method === "GET") {
          if (!service.getDataset(id) && !service.isFused(id)) {
            sendJson(res, 404, { error: "Dataset Not Found", id });
            return;
          }
          const d = service.listDatasets().find((x) => x.id === id);
          sendJson(res, 200, d);
          return;
        }
        if (!action && method === "DELETE") {
          if (!service.removeDataset(id)) {
            sendJson(res, 404, { error: "Dataset Not Found", id });
            return;
          }
          sendJson(res, 200, { deleted: true, id });
          return;
        }
      }
      // 3D Tiles：tileset.json 与 glb（Token 鉴权）
      m = /^\/tiles\/([^/]+)\/(tileset\.json|\d+\.glb)$/.exec(path);
      if (m && method === "GET") {
        const id = m[1]!;
        const what = m[2]!;
        if (!service.getDataset(id) && !service.isFused(id)) {
          sendJson(res, 404, { error: "Dataset Not Found", id });
          return;
        }
        const auth = service.checkToken(id, tokenOf(req, url));
        if (auth === "missing") {
          sendJson(res, 401, { error: "Unauthorized: missing token" }, { "WWW-Authenticate": "Bearer" });
          return;
        }
        if (auth === "wrong") {
          sendJson(res, 403, { error: "Forbidden: invalid token" });
          return;
        }
        if (what === "tileset.json") {
          sendJson(res, 200, service.getTileset(id));
          return;
        }
        const nodeId = Number(what.replace(/\.glb$/, ""));
        const tile = await service.getTile(id, nodeId);
        if (!tile) {
          sendJson(res, 404, { error: "Tile Not Found", id, nodeId });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "model/gltf-binary",
          "Content-Length": tile.glb.length,
          "Cache-Control": "no-cache",
          "X-Tile-Cache": tile.cached ? "hit" : "miss",
        });
        res.end(tile.glb);
        log(`GET ${path} -> 200 ${tile.cached ? "hit" : "miss"} ${tile.glb.length}B ${tile.points}pts`);
        return;
      }
      sendJson(res, 404, { error: "Not Found", path });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const status = /已存在|不存在|至少需要|不支持|缺少|仅支持|需要/.test(msg) ? 400 : 500;
      sendJson(res, status, { error: msg });
      log(`${method} ${path} -> ${status} ${msg}`);
    }
  });
  return { server, service };
}

export async function startApi(opts: ApiOptions): Promise<RunningApi> {
  const { server, service } = createApiServer(opts);
  await service.init();
  const host = opts.host ?? "127.0.0.1";
  const port = opts.port ?? 8091;
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, port: addr.port, url: `http://${host}:${addr.port}`, service });
    });
  });
}

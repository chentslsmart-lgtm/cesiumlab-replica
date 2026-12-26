// 桌面壳（零依赖降级版）：启动本地分发服务并调用系统浏览器打开预览页
// 需要原生窗口/安装包时可在 desktop/ 下使用 Electron 配置（见 README）
import { spawn } from "node:child_process";
import { startServer, type RunningServer } from "./server.js";

export interface DesktopOptions {
  root: string;
  port?: number;
  host?: string;
  /** 是否调用系统浏览器打开（测试时可传 false） */
  open?: boolean;
  quiet?: boolean;
}

export interface DesktopSession {
  url: string;
  server: RunningServer;
  stop: () => void;
}

/** 按平台选择打开 URL 的命令 */
export function openerCommand(url: string, platform: NodeJS.Platform = process.platform): { cmd: string; args: string[] } {
  if (platform === "darwin") return { cmd: "open", args: [url] };
  if (platform === "win32") return { cmd: "cmd", args: ["/c", "start", "", url] };
  return { cmd: "xdg-open", args: [url] };
}

export async function launchDesktop(opts: DesktopOptions): Promise<DesktopSession> {
  const server = await startServer({ root: opts.root, port: opts.port ?? 8080, host: opts.host ?? "127.0.0.1", quiet: opts.quiet ?? true });
  const url = `${server.url}/`;
  if (opts.open !== false) {
    try {
      const { cmd, args } = openerCommand(url);
      const child = spawn(cmd, args, { stdio: "ignore", detached: true });
      child.on("error", () => {});
      child.unref();
    } catch {
      // 无图形环境时忽略打开失败，用户可手动访问 url
    }
  }
  return {
    url,
    server,
    stop: () => {
      server.server.close();
    },
  };
}

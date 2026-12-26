// 构建后处理：把预览页静态资源与本地 CesiumJS 拷贝到 dist/viewer
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const viewerSrc = join(pkgRoot, "src", "viewer");
const viewerDst = join(pkgRoot, "dist", "viewer");
// cesium 包在 1.x 中构建目录为 Build/Cesium（macOS 大小写不敏感会掩盖错误，Linux 上必须精确匹配）
const cesiumCandidates = [
  join(pkgRoot, "node_modules", "cesium", "Build", "Cesium"),
  join(pkgRoot, "node_modules", "cesium", "build", "Cesium"),
];
const cesiumBuild = cesiumCandidates.find((p) => existsSync(p));

if (!cesiumBuild) {
  console.error(`找不到 CesiumJS 构建目录: ${cesiumCandidates.join(" 或 ")}（请先 npm install）`);
  process.exit(1);
}
mkdirSync(viewerDst, { recursive: true });
cpSync(viewerSrc, viewerDst, { recursive: true });
rmSync(join(viewerDst, "cesium"), { recursive: true, force: true });
cpSync(cesiumBuild, join(viewerDst, "cesium"), { recursive: true });
console.log(`viewer 资源已拷贝到 ${viewerDst}（含本地 CesiumJS）`);

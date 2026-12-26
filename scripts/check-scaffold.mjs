#!/usr/bin/env node
// 校验仓库脚手架：每个产品独立目录 + 必备文档 + 根文档
import { existsSync, readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const products = [
  ["cesiumlab", "CesiumLab"],
  ["cimrts", "CIMRTS"],
  ["pipeser", "PipeSer"],
  ["modelser", "ModelSer"],
  ["terrainrts", "TerrainRTS"],
  ["vectorrts", "VectorRTS"],
  ["dwgrts", "DWGRTS"],
  ["pointrts", "PointRTS"],
  ["earthsdk", "EarthSDK"],
  ["esss", "ESSS"],
];
const requiredDocs = [
  "README.md",
  "docs/products.md",
  "docs/roadmap.md",
  "docs/architecture.md",
  ".github/workflows/ci.yml",
];
const requiredHeadings = ["## 定位", "## 官网能力清单", "## 复刻范围", "## 验收标准", "## 当前状态"];

let failed = 0;
const ok = (msg) => console.log(`  ok   ${msg}`);
const bad = (msg) => {
  failed++;
  console.error(`  FAIL ${msg}`);
};

console.log("== 根文档 ==");
for (const f of requiredDocs) {
  if (existsSync(join(root, f))) ok(f);
  else bad(`缺少 ${f}`);
}

console.log("== 产品目录 ==");
for (const [slug, name] of products) {
  const dir = join(root, slug);
  const readme = join(dir, "README.md");
  if (!existsSync(dir)) {
    bad(`${slug}/ 目录不存在`);
    continue;
  }
  if (!existsSync(readme)) {
    bad(`${slug}/README.md 不存在`);
    continue;
  }
  const text = readFileSync(readme, "utf8");
  const missing = requiredHeadings.filter((h) => !text.includes(h));
  if (missing.length) bad(`${slug}/README.md 缺少章节: ${missing.join(", ")}`);
  else if (!text.includes(name)) bad(`${slug}/README.md 未提及产品名 ${name}`);
  else ok(`${slug}/ (${name})`);
}

if (failed) {
  console.error(`\n脚手架校验失败：${failed} 项`);
  process.exit(1);
}
console.log(`\n脚手架校验通过：${products.length} 个产品目录 + ${requiredDocs.length} 份根文档`);

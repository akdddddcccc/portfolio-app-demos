import fs from "node:fs";
import path from "node:path";
import { readRegistry, repoRoot } from "./lib.mjs";

const assets = path.join(repoRoot, "directory");
const dist = path.join(repoRoot, "dist");
fs.cpSync(assets, path.join(dist, "directory"), { recursive: true });

function escapeHtml(value) {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

const cards = readRegistry().apps.map(({ title, slug, publicPath }) => {
  const preview = `previews/${slug}.webp`;
  const image = fs.existsSync(path.join(assets, preview))
    ? `<img class="app-card__preview" src="./directory/${escapeHtml(preview)}" alt="">`
    : "";
  return `      <a class="app-card" href=".${escapeHtml(publicPath)}">
        ${image}
        <span class="app-card__title">${escapeHtml(title)}</span>
        <span class="app-card__path" aria-hidden="true">${escapeHtml(publicPath)}</span>
      </a>`;
}).join("\n");

fs.writeFileSync(path.join(dist, "index.html"), `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>Portfolio App Demos</title>
    <link rel="stylesheet" href="./directory/index.css">
  </head>
  <body>
    <main>
      <h1 lang="en">App Demos</h1>
      <p>作品集中的可交互 App 体验。</p>
      <nav aria-label="App 体验">
${cards}
      </nav>
    </main>
  </body>
</html>\n`);

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { publicPaths, renderPageHtml } from "../server/seo-html";

const publicDir = path.resolve("dist/public");
const template = await readFile(path.join(publicDir, "index.html"), "utf8");
const { render } = await import(pathToFileURL(path.resolve("dist/server/entry-server.js")).href);

for (const route of [...publicPaths, "/not-found"]) {
  const html = renderPageHtml(template, route, render(route));
  const output = route === "/"
    ? path.join(publicDir, "index.html")
    : route === "/not-found"
      ? path.join(publicDir, "404.html")
      : path.join(publicDir, route.slice(1), "index.html");
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, html);
  console.log(`Pre-rendered ${route}`);
}
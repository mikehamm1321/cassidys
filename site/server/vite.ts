import express, { type Express } from "express";
import fs from "fs";
import path from "path";
import { createServer as createViteServer, createLogger } from "vite";
import { type Server } from "http";
import viteConfig from "../vite.config";
import { nanoid } from "nanoid";
import { publicPaths, renderPageHtml } from "./seo-html";

const viteLogger = createLogger();

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

export async function setupVite(app: Express, server: Server) {
  const serverOptions = {
    middlewareMode: true,
    hmr: { server },
    allowedHosts: true,
  } as const;

  const vite = await createViteServer({
    ...viteConfig,
    configFile: false,
    customLogger: {
      ...viteLogger,
      error: (msg, options) => {
        viteLogger.error(msg, options);
        process.exit(1);
      },
    },
    server: serverOptions,
    appType: "custom",
  });

  app.use(vite.middlewares);
  app.get(/^\/(menu|about|full-menu)\/$/, (req, res) => res.redirect(301, req.path.slice(0, -1)));
  app.use("*", async (req, res, next) => {
    const url = req.originalUrl;
    // In an app.use("*") handler Express rewrites req.url/req.path to "/".
    // The original URL retains the actual route needed for SSR and metadata.
    const route = new URL(url, "http://localhost").pathname;

    try {
      const clientTemplate = path.resolve(
        import.meta.dirname,
        "..",
        "client",
        "index.html",
      );

      // always reload the index.html file from disk incase it changes
      let template = await fs.promises.readFile(clientTemplate, "utf-8");
      template = template.replace(
        `src="/src/main.tsx"`,
        `src="/src/main.tsx?v=${nanoid()}"`,
      );
      const page = await vite.transformIndexHtml(url, template);
      const { render } = await vite.ssrLoadModule("/src/entry-server.tsx");
      const known = publicPaths.includes(route);
      const html = renderPageHtml(page, route, render(route));
      res.status(known ? 200 : 404).type("html").end(html);
    } catch (e) {
      vite.ssrFixStacktrace(e as Error);
      next(e);
    }
  });
}

export function serveStatic(app: Express) {
  const distPath = path.resolve(import.meta.dirname, "public");

  if (!fs.existsSync(distPath)) {
    throw new Error(
      `Could not find the build directory: ${distPath}, make sure to build the client first`,
    );
  }

  for (const route of publicPaths) {
    const file = route === "/"
      ? path.join(distPath, "index.html")
      : path.join(distPath, route.slice(1), "index.html");
    app.get(route, (req, res) => {
      if (req.path !== route) return res.redirect(301, route);
      return res.sendFile(file);
    });
  }
  app.use(express.static(distPath, { index: false, redirect: false }));
  app.use("*", (_req, res) => res.status(404).sendFile(path.join(distPath, "404.html")));
}

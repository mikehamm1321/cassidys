import { pageSeo } from "../client/src/seo";

export const publicPaths = Object.keys(pageSeo);

export function renderPageHtml(template: string, path: string, body: string) {
  const seo = pageSeo[path as keyof typeof pageSeo];
  const title = seo?.title ?? "Page not found | Cassidy's Pizza";
  const description = seo?.description ?? "The requested page could not be found.";
  const url = `https://cassidyspizza.com${path}`;
  const escapeAttribute = (value: string) =>
    value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

  return template
    .replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`)
    .replace(/(<meta name="description" content=")[^"]*(")/, `$1${escapeAttribute(description)}$2`)
    .replace(/(<meta property="og:title" content=")[^"]*(")/, `$1${escapeAttribute(title)}$2`)
    .replace(/(<meta property="og:description" content=")[^"]*(")/, `$1${escapeAttribute(description)}$2`)
    .replace(/(<meta property="og:url" content=")[^"]*(")/, `$1${escapeAttribute(url)}$2`)
    .replace(/(<link rel="canonical" href=")[^"]*(")/, `$1${escapeAttribute(url)}$2`)
    .replace('<div id="root"></div>', `<div id="root">${body}</div>`)
    .replace("</head>", seo ? "</head>" : '<meta name="robots" content="noindex" /></head>')
    .replace(/<link rel="canonical" href="[^"]*" \/>/, (tag) => seo ? tag : "");
}
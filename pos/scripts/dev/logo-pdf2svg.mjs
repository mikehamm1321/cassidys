// Convert a vector logo PDF (CorelDRAW: m/l/c/h paths, f/f* fills, RGB colours) to SVG.
//   node scripts/dev/logo-pdf2svg.mjs <logo.pdf> <out.svg>
// Used for apps/pos/src/assets/cassidys-logo.svg (docs/specifications/POS_LAYOUT.md).
// Paths only: a PDF with text, images or other operators needs a real converter.
import { readFileSync, writeFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

const [pdfPath, outPath] = process.argv.slice(2);
if (!pdfPath || !outPath) {
  console.error('usage: logo-pdf2svg.mjs <logo.pdf> <out.svg>');
  process.exit(2);
}
const pdf = readFileSync(pdfPath);
const text = pdf.toString('latin1');
// The page content is the first Flate stream.
const at = text.indexOf('/FlateDecode');
let start = text.indexOf('stream', at) + 'stream'.length;
if (text[start] === '\r') start++;
if (text[start] === '\n') start++;
const src = inflateSync(pdf.subarray(start, text.indexOf('endstream', start))).toString('latin1');

const tokens = src.split(/\s+/).filter(Boolean);
const stack = [];
let d = '';
let fill = '#000000';
const paths = [];
let minX = Infinity;
let minY = Infinity;
let maxX = -Infinity;
let maxY = -Infinity;
const pt = (x, y) => {
  minX = Math.min(minX, x);
  maxX = Math.max(maxX, x);
  minY = Math.min(minY, y);
  maxY = Math.max(maxY, y);
  return `${x.toFixed(2)} ${y.toFixed(2)}`;
};
const hex = (r, g, b) =>
  '#' +
  [r, g, b]
    .map((v) =>
      Math.round(Number(v) * 255)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('');
for (const tok of tokens) {
  if (/^-?[\d.]+$/.test(tok)) {
    stack.push(Number(tok));
    continue;
  }
  switch (tok) {
    case 'm': {
      const [x, y] = stack.splice(-2);
      d += `M${pt(x, y)} `;
      break;
    }
    case 'l': {
      const [x, y] = stack.splice(-2);
      d += `L${pt(x, y)} `;
      break;
    }
    case 'c': {
      const [a, b, c, e, x, y] = stack.splice(-6);
      d += `C${pt(a, b)} ${pt(c, e)} ${pt(x, y)} `;
      break;
    }
    case 'h':
      d += 'Z ';
      break;
    case 'scn':
    case 'sc':
    case 'rg': {
      const [r, g, b] = stack.splice(-3);
      fill = hex(r, g, b);
      break;
    }
    case 'f':
    case 'f*':
    case 'F':
      paths.push({ d: d.trim(), fill, rule: tok === 'f*' ? 'evenodd' : 'nonzero' });
      d = '';
      break;
    case 'n':
      d = '';
      break;
    default:
      stack.length = 0; // operators this logo does not need (cm, gs, q, Q, cs, BDC, EMC, names)
  }
}
const pad = 4;
const w = maxX - minX + pad * 2;
const h = maxY - minY + pad * 2;
// PDF y grows upward: flip inside a group.
const body = paths
  .map(
    (p) =>
      `<path d="${p.d}" fill="${p.fill}"${p.rule === 'evenodd' ? ' fill-rule="evenodd"' : ''}/>`,
  )
  .join('\n  ');
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w.toFixed(2)} ${h.toFixed(2)}" role="img" aria-label="Cassidy's Pizza">
 <g transform="translate(${(pad - minX).toFixed(2)} ${(maxY + pad).toFixed(2)}) scale(1 -1)">
  ${body}
 </g>
</svg>
`;
writeFileSync(outPath, svg);
console.log(
  `paths ${String(paths.length)}, fills ${[...new Set(paths.map((p) => p.fill))].join(' ')}, ${w.toFixed(0)} x ${h.toFixed(0)}`,
);

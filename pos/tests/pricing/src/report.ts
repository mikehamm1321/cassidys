import { resolve } from 'node:path';
import { REQUIRED_TAGS } from './fixture-schema';
import { runAll } from './runner';

/** `pnpm test:pricing` — runs every golden fixture and prints the coverage report. */
const dir = resolve(import.meta.dirname, '..', 'fixtures');
const r = runAll(dir);

console.log(`golden pricing fixtures: ${r.passed}/${r.total} pass`);
console.log(`  verified ${r.byStatus.verified} · placeholder ${r.byStatus.placeholder}`);
console.log(
  `  by area: ${Object.entries(r.byArea)
    .map(([a, n]) => `${a} ${n}`)
    .join(', ')}`,
);
console.log(
  `  required rules covered: ${REQUIRED_TAGS.length - r.missingRequiredTags.length}/${REQUIRED_TAGS.length}`,
);
if (r.missingRequiredTags.length > 0) {
  console.log(`  not yet covered: ${r.missingRequiredTags.join(', ')}`);
}
for (const f of r.failed) {
  console.log(`FAIL ${f.id} (${f.file})`);
  for (const p of f.problems) console.log(`    ${p}`);
}
process.exitCode = r.failed.length === 0 ? 0 : 1;

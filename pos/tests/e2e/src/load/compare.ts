/**
 * Two load-test results side by side: the plan's mix and what the hub ended with. A replay of
 * one seed must match in the plan and in every count the plan decides; the counts that depend
 * on timing (how the planner grouped runs, how many tickets fell inside the printer outage,
 * how many commands had to be resent) are listed apart.
 *
 *   node --import tsx src/load/compare.ts ../../logs/load-report-1.json ../../logs/load-report-2.json
 */
import { readFile } from 'node:fs/promises';

const TIMING = [
  'runs started',
  'runs returned',
  'prints retried',
  'kitchen refreshes',
  'manager PIN',
];

interface Summary {
  seed: number;
  pass: boolean;
  plan: Record<string, number>;
  outcome: Record<string, number>;
  replayedCommands: number;
}

const [a, b] = await Promise.all(
  process.argv.slice(2, 4).map(async (f) => JSON.parse(await readFile(f, 'utf8')) as Summary),
);
if (!a || !b) throw new Error('Give two result files');
const diff = (x: Record<string, number>, y: Record<string, number>) =>
  [...new Set([...Object.keys(x), ...Object.keys(y)])]
    .sort()
    .filter((k) => x[k] !== y[k])
    .map((k) => `${k}: ${String(x[k] ?? 0)} vs ${String(y[k] ?? 0)}`);
const planDiff = diff(a.plan, b.plan);
const outcomeDiff = diff(a.outcome, b.outcome);
const timing = outcomeDiff.filter((d) => TIMING.some((t) => d.startsWith(t)));
const decided = outcomeDiff.filter((d) => !TIMING.some((t) => d.startsWith(t)));
console.info(
  `seeds ${String(a.seed)} and ${String(b.seed)}; pass ${String(a.pass)} and ${String(b.pass)}`,
);
console.info(`plan: ${planDiff.length === 0 ? 'identical' : planDiff.join('; ')}`);
console.info(
  `outcome decided by the plan: ${decided.length === 0 ? 'identical' : decided.join('; ')}`,
);
console.info(
  `outcome that depends on timing: ${timing.length === 0 ? 'identical' : timing.join('; ')}`,
);
console.info(`commands resent: ${String(a.replayedCommands)} and ${String(b.replayedCommands)}`);

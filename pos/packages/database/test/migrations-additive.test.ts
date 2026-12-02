import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * M10-T03d (upgrade and rollback without data loss): a rollback switches the hub back to the
 * previous release's code on the newer database. That works only while every migration adds
 * (tables, columns with defaults, indexes, constraints that hold for existing rows) and never
 * removes, renames, retypes or newly requires something the previous release uses. BLUEPRINT
 * §10.2 rule 7 (forward-only migrations in production).
 *
 * A migration that must break the rule says so on its own line, which needs the owner's
 * destructive-data approval (H-DATA) and a two-step release (stop using it, then remove it):
 *   // destructive-migration: approved <date> <why>
 * Only the `up` part is checked; `down` is for development.
 */
const FORBIDDEN = [
  /dropTable\(/i,
  /dropColumn\(/i,
  /renameColumn\(/i,
  /renameTo\(/i,
  /\bDROP\s+TABLE\b/i,
  /\bDROP\s+COLUMN\b/i,
  /\bRENAME\s+COLUMN\b/i,
  /\bRENAME\s+TO\b/i,
  /\bALTER\s+COLUMN\s+\w+\s+(?:SET\s+DATA\s+)?TYPE\b/i,
  /\bSET\s+NOT\s+NULL\b/i,
  /setNotNull\(/i,
  /setDataType\(/i,
];

/**
 * Removing an index, constraint, trigger, function, view or type can break the previous code too
 * (an ON CONFLICT that needs a unique index, a trigger it relies on). Refused from the first
 * release after the go-live baseline: earlier migrations never ran on a shop hub, so no rollback
 * crosses them. A replacement that the previous code survives (a looser check, a trigger that
 * allows more) says why on its own line:
 *   // rollback-safe: <why>
 */
const FORBIDDEN_AFTER_BASELINE = [
  /dropIndex\(/i,
  /dropConstraint\(/i,
  /\bDROP\s+(?:INDEX|CONSTRAINT|TRIGGER|FUNCTION|VIEW|TYPE)\b/i,
];
const BASELINE = '2026110909_print_job_checks.ts';

const folder = new URL('../migrations/', import.meta.url);
const files = readdirSync(folder)
  .filter((f) => f.endsWith('.ts'))
  .sort();

describe('migrations only add (rollback keeps working)', () => {
  it('finds the migrations', () => {
    expect(files.length).toBeGreaterThan(40);
  });

  it.each(files)('%s removes, renames or retypes nothing in up()', (file) => {
    const text = readFileSync(new URL(file, folder), 'utf8');
    if (/^\s*\/\/ destructive-migration: approved \S+ .+$/m.test(text)) return;
    const start = text.indexOf('export async function up');
    expect(start, 'an up() migration').toBeGreaterThanOrEqual(0);
    const end = text.indexOf('export async function down', start);
    const up = text.slice(start, end === -1 ? undefined : end);
    const strict = file > BASELINE && !/^\s*\/\/ rollback-safe: .+$/m.test(text);
    const rules = strict ? [...FORBIDDEN, ...FORBIDDEN_AFTER_BASELINE] : FORBIDDEN;
    const hits = rules.filter((pattern) => pattern.test(up)).map(String);
    expect(hits).toEqual([]);
  });

  it('the baseline exists, so the stricter rule starts where it says', () => {
    expect(files).toContain(BASELINE);
    const sample = 'export async function up(db) { await sql`DROP INDEX orders_key`; }';
    expect(FORBIDDEN_AFTER_BASELINE.some((p) => p.test(sample))).toBe(true);
  });

  it('catches a destructive one (the rule itself works)', () => {
    const sample =
      'export async function up(db) { await sql`ALTER TABLE orders DROP COLUMN note`; }';
    expect(FORBIDDEN.some((p) => p.test(sample))).toBe(true);
  });
});

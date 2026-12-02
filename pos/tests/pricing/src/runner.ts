import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  CartSchema,
  PricingContextSchema,
  type MenuDocument,
  type QuoteResult,
} from '@cassidys/contracts';
import { price } from '@cassidys/pricing';
import { cassidysMenu, placeholderMenu } from '@cassidys/testing';
import { FixtureSchema, REQUIRED_TAGS, type Fixture } from './fixture-schema';

export interface LoadedFixture {
  file: string;
  fixture: Fixture;
}

/** Recursively load every *.json under `dir`; invalid fixtures throw with their path. */
export function loadFixtures(dir: string): LoadedFixture[] {
  const out: LoadedFixture[] = [];
  const walk = (d: string): void => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.json')) {
        const raw: unknown = JSON.parse(readFileSync(p, 'utf8'));
        const parsed = FixtureSchema.safeParse(raw);
        if (!parsed.success) {
          const issues = parsed.error.issues
            .map((i) => `  ${i.path.join('.')}: ${i.message}`)
            .join('\n');
          throw new Error(`Invalid fixture ${relative(dir, p)}:\n${issues}`);
        }
        out.push({ file: relative(dir, p).replace(/\\/g, '/'), fixture: parsed.data });
      }
    }
  };
  walk(dir);
  const ids = new Map<string, string>();
  for (const { file, fixture } of out) {
    const dup = ids.get(fixture.id);
    if (dup !== undefined)
      throw new Error(`Duplicate fixture id ${fixture.id} in ${file} and ${dup}`);
    ids.set(fixture.id, file);
  }
  return out;
}

export function menuFor(fixture: Fixture): MenuDocument {
  const spec = fixture.menu;
  if (spec.kind === 'inline') return spec.document;
  if (spec.kind === 'cassidys') {
    const real = cassidysMenu(spec.locationId);
    if (spec.policies !== undefined) Object.assign(real.policies, spec.policies);
    return real;
  }
  const menu = placeholderMenu(spec.locationId);
  if (spec.policies !== undefined) Object.assign(menu.policies, spec.policies);
  if (spec.patch?.hours !== undefined) menu.hours = spec.patch.hours;
  if (spec.patch?.delivery?.feeTaxable !== undefined)
    menu.delivery.feeTaxable = spec.patch.delivery.feeTaxable;
  if (spec.patch?.delivery?.taxCategoryId !== undefined)
    menu.delivery.taxCategoryId = spec.patch.delivery.taxCategoryId;
  if (spec.patch?.taxRatesBps !== undefined) {
    for (const t of menu.taxCategories) {
      const rate = spec.patch.taxRatesBps[t.id];
      if (rate !== undefined) t.rateBps = rate;
    }
  }
  return menu;
}

export function runFixture(fixture: Fixture): QuoteResult {
  const menu = menuFor(fixture);
  const ctx = PricingContextSchema.parse({
    ...fixture.context,
    locationId: fixture.context.locationId ?? menu.locationId,
  });
  return price(CartSchema.parse(fixture.cart), menu, ctx);
}

/** Compare a result with the fixture's expectation; returns human-readable mismatches. */
export function diffExpectation(fixture: Fixture, result: QuoteResult): string[] {
  const problems: string[] = [];
  const exp = fixture.expected;
  if (!exp.ok) {
    if (result.ok)
      return [
        `expected failure ${exp.errorCodes.join(',')} but quote succeeded with total ${result.totalCents}`,
      ];
    const codes = result.errors.map((e) => e.code);
    if (JSON.stringify(codes) !== JSON.stringify(exp.errorCodes))
      problems.push(`error codes ${JSON.stringify(codes)} ≠ ${JSON.stringify(exp.errorCodes)}`);
    for (const needle of exp.messageIncludes ?? []) {
      if (!result.errors.some((e) => e.message.includes(needle)))
        problems.push(`no error message includes "${needle}"`);
    }
    return problems;
  }
  if (!result.ok)
    return [
      `expected total ${exp.totalCents} but quote failed: ${result.errors.map((e) => `${e.code} ${e.message}`).join('; ')}`,
    ];

  const num = (name: string, got: number, want: number | undefined): void => {
    if (want !== undefined && got !== want) problems.push(`${name} ${got} ≠ ${want}`);
  };
  num('subtotalCents', result.subtotalCents, exp.subtotalCents);
  num('discountCents', result.discountCents, exp.discountCents);
  num('feeCents', result.feeCents, exp.feeCents);
  num('taxCents', result.taxCents, exp.taxCents);
  num('totalCents', result.totalCents, exp.totalCents);

  (exp.lines ?? []).forEach((want, i) => {
    const got =
      want.lineId === undefined
        ? result.lines[i]
        : result.lines.find((l) => l.lineId === want.lineId);
    const tag = `lines[${want.lineId ?? i}]`;
    if (got === undefined) {
      problems.push(`${tag} missing`);
      return;
    }
    num(`${tag}.unitCents`, got.unitCents, want.unitCents);
    num(`${tag}.extendedCents`, got.extendedCents, want.extendedCents);
    num(`${tag}.discountCents`, got.discountCents, want.discountCents);
    num(`${tag}.taxableCents`, got.taxableCents, want.taxableCents);
    if (want.toppingCount !== undefined && Math.abs(got.toppingCount - want.toppingCount) > 1e-9) {
      problems.push(`${tag}.toppingCount ${got.toppingCount} ≠ ${want.toppingCount}`);
    }
  });
  for (const want of exp.complimentary ?? []) {
    const got = result.complimentary.find((c) => c.ruleId === want.ruleId);
    if (got === undefined) {
      problems.push(`complimentary ${want.ruleId} missing`);
      continue;
    }
    if (got.quantity !== want.quantity)
      problems.push(`complimentary ${want.ruleId} quantity ${got.quantity} ≠ ${want.quantity}`);
    if (want.declined !== undefined && got.declined !== want.declined)
      problems.push(`complimentary ${want.ruleId} declined ${got.declined} ≠ ${want.declined}`);
    // Which lines earned it: the whole list, in order (owner, 2026-11-24).
    const list = (sources: readonly { lineId: string; quantity: number }[]): string =>
      `[${sources.map((s) => `${s.lineId} × ${s.quantity}`).join(', ')}]`;
    if (got.sources === undefined) problems.push(`complimentary ${want.ruleId} has no sources`);
    else if (list(got.sources) !== list(want.sources))
      problems.push(
        `complimentary ${want.ruleId} sources ${list(got.sources)} ≠ ${list(want.sources)}`,
      );
  }
  // A fixture that lists free items lists all of them: `[]` says the order earns none.
  if (exp.complimentary !== undefined) {
    const listed = new Set(exp.complimentary.map((c) => c.ruleId));
    for (const got of result.complimentary)
      if (!listed.has(got.ruleId))
        problems.push(`complimentary ${got.ruleId} not expected (quantity ${got.quantity})`);
  }
  for (const want of exp.adjustments ?? []) {
    const got = result.adjustments.find(
      (a) =>
        (want.id !== undefined && a.id === want.id) ||
        (want.code !== undefined && a.code === want.code),
    );
    if (got === undefined)
      problems.push(
        `adjustment ${want.id ?? want.code ?? '?'} missing (have ${result.adjustments.map((a) => a.id).join(', ') || 'none'})`,
      );
    else if (got.cents !== want.cents)
      problems.push(`adjustment ${got.id} cents ${got.cents} ≠ ${want.cents}`);
  }
  if (exp.adjustments !== undefined && result.adjustments.length !== exp.adjustments.length) {
    problems.push(`adjustment count ${result.adjustments.length} ≠ ${exp.adjustments.length}`);
  }
  for (const want of exp.fees ?? []) {
    const got = result.fees.find((f) => f.kind === want.kind);
    if (got === undefined) problems.push(`fee ${want.kind} missing`);
    else if (got.cents !== want.cents)
      problems.push(`fee ${want.kind} cents ${got.cents} ≠ ${want.cents}`);
  }
  for (const needle of exp.explanationIncludes ?? []) {
    if (!result.explanation.some((l) => l.includes(needle)))
      problems.push(`explanation lacks "${needle}"`);
  }
  if (exp.suggestionComboIds !== undefined) {
    const got = result.suggestions.map((s) => s.comboId);
    if (JSON.stringify(got) !== JSON.stringify(exp.suggestionComboIds))
      problems.push(
        `suggestions ${JSON.stringify(got)} ≠ ${JSON.stringify(exp.suggestionComboIds)}`,
      );
  }
  return problems;
}

export interface Report {
  total: number;
  passed: number;
  failed: { id: string; file: string; problems: string[] }[];
  byStatus: Record<'placeholder' | 'verified', number>;
  byArea: Record<string, number>;
  tagCounts: Record<string, number>;
  missingRequiredTags: string[];
}

export function runAll(dir: string): Report {
  const fixtures = loadFixtures(dir);
  const report: Report = {
    total: fixtures.length,
    passed: 0,
    failed: [],
    byStatus: { placeholder: 0, verified: 0 },
    byArea: {},
    tagCounts: {},
    missingRequiredTags: [],
  };
  for (const { file, fixture } of fixtures) {
    report.byStatus[fixture.status]++;
    const area = file.split('/')[0] ?? '(root)';
    report.byArea[area] = (report.byArea[area] ?? 0) + 1;
    for (const t of fixture.tags) report.tagCounts[t] = (report.tagCounts[t] ?? 0) + 1;
    const problems = diffExpectation(fixture, runFixture(fixture));
    if (problems.length === 0) report.passed++;
    else report.failed.push({ id: fixture.id, file, problems });
  }
  report.missingRequiredTags = REQUIRED_TAGS.filter((t) => (report.tagCounts[t] ?? 0) === 0);
  return report;
}

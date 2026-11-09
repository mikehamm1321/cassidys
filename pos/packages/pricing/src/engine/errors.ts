import type { PricingError, PricingErrorCode } from '@cassidys/contracts';

/** Collects every problem in a cart so a caller can fix them all at once. */
export class ErrorCollector {
  readonly errors: PricingError[] = [];

  add(
    code: PricingErrorCode,
    message: string,
    where: { path?: string; lineId?: string; groupId?: string; suggestions?: string[] } = {},
  ): void {
    this.errors.push({
      code,
      message,
      ...(where.path === undefined ? {} : { path: where.path }),
      ...(where.lineId === undefined ? {} : { lineId: where.lineId }),
      ...(where.groupId === undefined ? {} : { groupId: where.groupId }),
      suggestions: where.suggestions ?? [],
    });
  }

  get hasErrors(): boolean {
    return this.errors.length > 0;
  }
}

/** Up to `limit` names that look like `needle`, for "did you mean" hints. */
export function similarNames(needle: string, candidates: Iterable<string>, limit = 3): string[] {
  const n = needle.toLowerCase();
  const scored: { name: string; score: number }[] = [];
  for (const c of candidates) {
    const score = similarity(n, c.toLowerCase());
    if (score > 0) scored.push({ name: c, score });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((s) => s.name);
}

function similarity(n: string, l: string): number {
  if (l === n) return 100;
  if (l.startsWith(n) || n.startsWith(l)) return 80;
  if (l.includes(n) || n.includes(l)) return 60;
  const distance = editDistance(n, l);
  if (distance <= Math.max(1, Math.floor(n.length / 4))) return 50 - distance;
  const shared = [...new Set(n.split(/[_\s]+/))].filter((t) => t.length > 2 && l.includes(t));
  return shared.length * 20;
}

/** Levenshtein distance; inputs are short ids, so the simple O(n·m) form is fine. */
function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min((prev[j] ?? 0) + 1, (cur[j - 1] ?? 0) + 1, (prev[j - 1] ?? 0) + cost);
    }
    prev = cur;
  }
  return prev[b.length] ?? 0;
}

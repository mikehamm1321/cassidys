// A small line-based diff (longest common subsequence) for "before / after" views.
export type DiffOp = { kind: "same" | "added" | "removed"; text: string };

/** Lines are compared exactly. Common lines at the start and end are matched first, so a typical
 *  edit leaves only a small middle for the LCS table. A very large middle falls back to
 *  "all old removed, all new added", which is still correct, just less tidy. */
export function diffLines(before: string, after: string, maxCells = 4_000_000): DiffOp[] {
  const a = before.split("\n"), b = after.split("\n");
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length, endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

  const out: DiffOp[] = a.slice(0, start).map((text) => ({ kind: "same", text }));
  const midA = a.slice(start, endA), midB = b.slice(start, endB);
  const n = midA.length, m = midB.length;
  if (n * m > maxCells) {
    midA.forEach((text) => out.push({ kind: "removed", text }));
    midB.forEach((text) => out.push({ kind: "added", text }));
  } else {
    // lcs[i][j] = LCS length of midA[i..] and midB[j..], stored flat.
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * w + j] = midA[i] === midB[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
      }
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) { out.push({ kind: "same", text: midA[i] }); i++; j++; }
      else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) { out.push({ kind: "removed", text: midA[i] }); i++; }
      else { out.push({ kind: "added", text: midB[j] }); j++; }
    }
    while (i < n) out.push({ kind: "removed", text: midA[i++] });
    while (j < m) out.push({ kind: "added", text: midB[j++] });
  }
  a.slice(endA).forEach((text) => out.push({ kind: "same", text }));
  return out;
}

export function diffCounts(ops: DiffOp[]): { added: number; removed: number } {
  let added = 0, removed = 0;
  for (const o of ops) { if (o.kind === "added") added++; else if (o.kind === "removed") removed++; }
  return { added, removed };
}

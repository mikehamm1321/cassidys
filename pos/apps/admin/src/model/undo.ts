import type { MenuDocument } from '@cassidys/contracts';

/**
 * Undo for the menu draft (backlog 10).
 *
 * The draft is changed only by building a new document that shares every untouched part with
 * the old one (sections use `{ ...doc, items: replaceAt(...) }`), so a step keeps a
 * reference to the document as it was, never a copy: twenty steps of a large menu cost
 * twenty references plus the few objects each change made new.
 *
 * Not every keystroke is a step. Each change is classified by walking only the parts whose
 * reference changed:
 * - a removal, an addition or a reorder in a list of rows (items, sizes, coupons…) is
 *   always its own step;
 * - typing in one field (one value, or one list of plain values like aliases or picks) is
 *   one step however many keystrokes it takes, until another field or row is touched;
 * - anything else that changes several values at once is its own step.
 */

/** What one change to the draft did. */
export type DraftChange =
  | { kind: 'none' }
  /** One field changed; `path` like "items.3.name". Typing on in the same field is the same step. */
  | { kind: 'field'; path: string }
  /** Rows were added, removed or moved, or several fields changed at once. */
  | { kind: 'structure'; removed: RemovedRow | undefined };

/** The one row a change removed, named for "Removed Large Pepperoni.". */
export interface RemovedRow {
  name: string;
  /** The row it was inside ("Pepperoni" for its size "Large"), when it was not a top list. */
  parentName: string | undefined;
}

type Json = unknown;

const isObject = (v: Json): v is Record<string, Json> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/** A row's id, for telling a removal or a move from an edit. */
const idOf = (v: Json): string | undefined =>
  isObject(v) && typeof v['id'] === 'string' ? v['id'] : undefined;

/** How a row is named on screen: its name, else its code (a coupon). */
function nameOf(v: Json): string | undefined {
  if (!isObject(v)) return undefined;
  for (const key of ['name', 'code', 'description', 'label']) {
    const text = v[key];
    if (typeof text === 'string' && text.trim() !== '') return text.trim();
  }
  return undefined;
}

interface Walk {
  leaves: string[];
  structural: boolean;
  removed: RemovedRow[];
}

function walk(before: Json, after: Json, path: string, parent: Json, w: Walk): void {
  if (before === after || w.leaves.length > 1) return;
  if (Array.isArray(before) && Array.isArray(after)) {
    const a = before as readonly Json[];
    const b = after as readonly Json[];
    const rows = [...a, ...b].some((v) => v !== null && typeof v === 'object');
    if (!rows) {
      // A list of plain values (aliases, picked ids): one field.
      if (a.length !== b.length || a.some((v, i) => v !== b[i])) w.leaves.push(path);
      return;
    }
    const idsA = a.map(idOf);
    const idsB = b.map(idOf);
    // Same rows in the same order. One row whose id changed is that row's Id being typed
    // (a move changes at least two places).
    const moved = idsA.filter((id, i) => id !== undefined && id !== idsB[i]).length;
    const sameRows = a.length === b.length && moved <= 1;
    if (!sameRows) {
      w.structural = true;
      if (b.length === a.length - 1) {
        // The one row that is gone: by id when rows have them, else the first that differs.
        const byId = a.find((v, i) => idsA[i] !== undefined && !idsB.includes(idsA[i]));
        const gone = byId ?? a.find((v, i) => v !== b[i]);
        const name = nameOf(gone);
        if (name !== undefined)
          w.removed.push({ name, parentName: path.includes('.') ? nameOf(parent) : undefined });
      }
      return;
    }
    for (let i = 0; i < a.length; i++) walk(a[i], b[i], `${path}.${String(i)}`, a[i], w);
    return;
  }
  if (isObject(before) && isObject(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const next = path === '' ? key : `${path}.${key}`;
      // An optional field appearing or going (setOpt) is a change to that one field.
      walk(before[key], after[key], next, before, w);
    }
    return;
  }
  w.leaves.push(path);
}

/** What changed from `before` to `after` (see the module comment). */
export function classifyChange(before: MenuDocument, after: MenuDocument): DraftChange {
  const w: Walk = { leaves: [], structural: false, removed: [] };
  walk(before, after, '', undefined, w);
  if (w.structural || w.leaves.length > 1) {
    return { kind: 'structure', removed: w.removed.length === 1 ? w.removed[0] : undefined };
  }
  const leaf = w.leaves[0];
  return leaf === undefined ? { kind: 'none' } : { kind: 'field', path: leaf };
}

/** "Removed Large Pepperoni." / "Removed Large from Pepperoni." */
export function removedText(row: RemovedRow): string {
  return row.parentName === undefined
    ? `Removed ${row.name}.`
    : `Removed ${row.name} from ${row.parentName}.`;
}

/** How many steps back Undo reaches. */
export const UNDO_LIMIT = 20;

/**
 * The draft's undo and redo steps: each is the whole document as it was (a reference).
 * Mutable, held in a ref by the editor hook; `version` changes on every change so the
 * screen knows to redraw the Undo and Redo buttons.
 */
export class DraftHistory {
  private past: MenuDocument[] = [];
  private future: MenuDocument[] = [];
  /** The field being typed in, while the last step is that typing. */
  private typing: string | undefined;
  version = 0;

  get canUndo(): boolean {
    return this.past.length > 0;
  }
  get canRedo(): boolean {
    return this.future.length > 0;
  }

  /** Note a change from `before` to `after`; says what it was. */
  record(before: MenuDocument, after: MenuDocument): DraftChange {
    const change = classifyChange(before, after);
    if (change.kind === 'none') return change;
    if (change.kind === 'field' && change.path === this.typing) {
      // Still typing in the same field: the step taken at its first keystroke covers it.
      this.future = [];
      this.version++;
      return change;
    }
    this.past.push(before);
    if (this.past.length > UNDO_LIMIT) this.past.shift();
    this.future = [];
    this.typing = change.kind === 'field' ? change.path : undefined;
    this.version++;
    return change;
  }

  /** The document to go back to, given the one on screen; undefined when there is none. */
  undo(current: MenuDocument): MenuDocument | undefined {
    const back = this.past.pop();
    if (back === undefined) return undefined;
    this.future.push(current);
    this.typing = undefined;
    this.version++;
    return back;
  }

  redo(current: MenuDocument): MenuDocument | undefined {
    const forward = this.future.pop();
    if (forward === undefined) return undefined;
    this.past.push(current);
    this.typing = undefined;
    this.version++;
    return forward;
  }

  /** Forget every step (after Save draft, Reload and Publish). */
  clear(): void {
    this.past = [];
    this.future = [];
    this.typing = undefined;
    this.version++;
  }
}

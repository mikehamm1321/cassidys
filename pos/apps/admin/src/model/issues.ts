import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';

/** A validation problem at a dotted path into the document (`items.3.variants.1.priceCents`). */
export interface Issue {
  path: string;
  message: string;
}

export type EditorSection =
  | 'details'
  | 'taxCategories'
  | 'categories'
  | 'items'
  | 'recipes'
  | 'modifierGroups'
  | 'modifiers'
  | 'combos'
  | 'coupons'
  | 'policies'
  | 'hours'
  | 'delivery'
  | 'priceRules';

export const SECTION_LABELS: Record<EditorSection, string> = {
  details: 'Menu details',
  taxCategories: 'Tax categories',
  categories: 'Categories',
  items: 'Items & sizes',
  recipes: 'Recipes',
  modifierGroups: 'Modifier groups',
  modifiers: 'Toppings & modifiers',
  combos: 'Combos',
  coupons: 'Coupons',
  policies: 'Pricing policies',
  priceRules: 'Time-based prices',
  hours: 'Store hours',
  delivery: 'Delivery zones',
};

/** Validate with the shared schema; the result is the parsed document (defaults applied) or the issues. */
export function validateDocument(
  doc: MenuDocument,
): { ok: true; document: MenuDocument } | { ok: false; issues: Issue[] } {
  const result = MenuDocumentSchema.safeParse(doc);
  if (result.success) return { ok: true, document: result.data };
  return {
    ok: false,
    issues: result.error.issues.map((i) => ({
      path: i.path.map(String).join('.'),
      message: i.message,
    })),
  };
}

/** Which editor section shows the row an issue path points at. */
export function sectionOf(path: string): EditorSection {
  const head = path.split('.')[0] ?? '';
  switch (head) {
    case 'taxCategories':
    case 'categories':
    case 'items':
    case 'modifierGroups':
    case 'modifiers':
    case 'combos':
    case 'coupons':
    case 'policies':
    case 'priceRules':
    case 'hours':
    case 'delivery':
      return head;
    case 'lastOrder':
      return 'hours';
    default:
      return 'details';
  }
}

/** `items.3` → the DOM id of that row, so a 422 can scroll to it. */
export function rowDomId(rowPath: string): string {
  return `row-${rowPath.replaceAll('.', '-')}`;
}

/** The row an issue belongs to: the collection plus its index (`items.3`), or the section for scalars. */
export function rowPathOf(path: string): string {
  const parts = path.split('.');
  const [head, second] = parts;
  if (head !== undefined && second !== undefined && /^\d+$/.test(second))
    return `${head}.${second}`;
  return head ?? '';
}

/** Issues indexed so a row can ask "what is wrong with me?" without scanning. */
export class IssueIndex {
  private readonly byRow = new Map<string, Issue[]>();
  constructor(readonly all: readonly Issue[]) {
    for (const issue of all) {
      const row = rowPathOf(issue.path);
      const list = this.byRow.get(row);
      if (list === undefined) this.byRow.set(row, [issue]);
      else list.push(issue);
    }
  }

  get isEmpty(): boolean {
    return this.all.length === 0;
  }

  /** Issues for one row, with the path made relative to the row (`variants.1.priceCents`). */
  forRow(rowPath: string): Issue[] {
    return (this.byRow.get(rowPath) ?? []).map((i) => ({
      path: i.path === rowPath ? '' : i.path.slice(rowPath.length + 1),
      message: i.message,
    }));
  }

  countFor(section: EditorSection): number {
    return this.all.filter((i) => sectionOf(i.path) === section).length;
  }
}

export const NO_ISSUES = new IssueIndex([]);

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AUDIT_ACTION_LABELS, auditActionLabel, isOwnerOnlyAuditEntry } from '@cassidys/contracts';

/**
 * M6-T10: every action the hub writes to the audit log has a plain-English label. The test
 * reads the hub's source for audit writes, so a new action without a label fails here.
 */
const root = fileURLToPath(new URL('../../../', import.meta.url));
const SOURCES = ['apps/api/src', 'packages/database/src'];

/**
 * Writers whose action is not a literal on the `action:` line, with what they write. A new
 * file of this kind fails the test until it is listed here (and labelled).
 */
const DYNAMIC: Record<string, { codes: string[]; literal: (code: string) => string }> = {
  'apps/api/src/routes/online-ordering.ts': {
    codes: [
      'ONLINE_DELIVERY_ON',
      'ONLINE_DELIVERY_OFF',
      'ONLINE_ORDERING_PAUSED',
      'ONLINE_ORDERING_RESUMED',
    ],
    literal: (c) => `'${c}'`,
  },
  'packages/database/src/store-settings.ts': {
    codes: [
      'ROUTE_SUGGESTION_SETTINGS_CHANGED',
      'STAFFING_SETTINGS_CHANGED',
      'ORDER_TEXTS_SETTINGS_CHANGED',
    ],
    literal: (c) => `'${c}'`,
  },
  'packages/database/src/menu/availability.ts': {
    codes: ['MENU_ITEM_AVAILABILITY', 'MENU_MODIFIER_AVAILABILITY', 'MENU_SIZE_AVAILABILITY'],
    literal: (c) => `'${c}'`,
  },
  // `PRINT_${input.action}` over the input's action union.
  'packages/database/src/production/manager.ts': {
    codes: ['PRINT_TEST', 'PRINT_RETRY', 'PRINT_REPRINT', 'PRINT_CHECK'],
    literal: (c) => `'${c.slice('PRINT_'.length)}'`,
  },
  'packages/database/src/accounting/checkout-recovery.ts': {
    codes: ['CARD_READER_CANCEL_STOPPED', 'CARD_READER_RELEASED'],
    literal: (c) => `audit('${c}'`,
  },
  // StaffStore.audit itself: its callers (auth/service.ts) are scanned as literals.
  'packages/database/src/staff/store.ts': { codes: [], literal: (c) => c },
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return path.endsWith('.ts') && !path.endsWith('schema.ts') ? [path] : [];
  });
}

/** Actions written by the source: literal ones, and the dynamic writers' files. */
function scan(): { literal: Map<string, string>; dynamicFiles: Set<string> } {
  const literal = new Map<string, string>();
  const dynamicFiles = new Set<string>();
  for (const path of SOURCES.flatMap((s) => files(join(root, s)))) {
    const file = relative(root, path).replaceAll('\\', '/');
    const lines = readFileSync(path, 'utf8').split('\n');
    lines.forEach((line, i) => {
      if (!/insertInto\('audit_logs'\)|\.audit\(\{/.test(line)) return;
      const actionLine = lines.slice(i, i + 20).find((l) => /^\s*action[:,]/.test(l));
      if (actionLine === undefined) throw new Error(`${file}:${String(i + 1)}: no action line`);
      const codes = [...actionLine.matchAll(/'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1] ?? '');
      if (codes.length === 0) dynamicFiles.add(file);
      for (const code of codes) literal.set(code, `${file}:${String(i + 1)}`);
    });
  }
  return { literal, dynamicFiles };
}

describe('audit action labels (M6-T10)', () => {
  const found = scan();

  it('finds the audit writers it knows about', () => {
    expect(found.literal.size).toBeGreaterThan(30);
    expect(found.literal.has('STAFF_PIN_SET')).toBe(true);
    expect(found.literal.has('CARD_SETTLEMENT_CORRECTED')).toBe(true);
    expect(found.literal.get('RECEIPT_REPRINT')).toMatch(
      /^packages\/database\/src\/production\/receipt-print\.ts:/,
    );
  });

  it('every action written with a literal code has a label', () => {
    const missing = [...found.literal.entries()]
      .filter(([code]) => AUDIT_ACTION_LABELS[code] === undefined)
      .map(([code, at]) => `${code} (${at})`);
    expect(missing).toEqual([]);
  });

  it('every writer with a computed action is listed, and what it writes is labelled', () => {
    expect([...found.dynamicFiles].sort()).toEqual(Object.keys(DYNAMIC).sort());
    for (const [file, { codes, literal }] of Object.entries(DYNAMIC)) {
      const text = readFileSync(join(root, file), 'utf8');
      for (const code of codes) {
        expect(text, `${file} no longer writes ${code}`).toContain(literal(code));
        expect(AUDIT_ACTION_LABELS[code], code).toBeDefined();
      }
    }
  });

  it('an unknown action shows its code', () => {
    expect(auditActionLabel('NO_SALE')).toBe('No sale (drawer opened)');
    expect(auditActionLabel('RECEIPT_REPRINT')).toBe('Receipt printed again');
    expect(auditActionLabel('SOMETHING_NEW')).toBe('SOMETHING_NEW');
  });

  it('staff, PIN and role actions are the owner’s; other actions are not', () => {
    for (const code of Object.keys(AUDIT_ACTION_LABELS)) {
      const owner = isOwnerOnlyAuditEntry(code, null);
      const staffish =
        /(^|_)(STAFF|PINS?|ROLES?|OWNERS?)(_|$)/.test(code) ||
        ['DEVICE_LOCKED', 'MANAGER_OVERRIDE', 'OVERRIDE_DENIED'].includes(code);
      expect(owner, code).toBe(staffish);
    }
    // Not fooled by a word that merely contains PIN.
    expect(isOwnerOnlyAuditEntry('SHIPPING_CHANGED', null)).toBe(false);
    expect(isOwnerOnlyAuditEntry('ANYTHING', 'employee')).toBe(true);
  });
});

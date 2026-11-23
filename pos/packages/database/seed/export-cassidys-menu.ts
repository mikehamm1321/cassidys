import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { cassidysMenuInput } from '@cassidys/testing';
import { FIRST_MENU_FILE_LOCATION } from '../src/menu/first-menu';

/**
 * Writes the code's Cassidy's menu to `seed/cassidys-menu.json`, the file a new hub's first
 * menu is loaded from (`pnpm hub:setup menu --file packages/database/seed/cassidys-menu.json`,
 * R-100). Run it after any change to the menu in code, then format the file:
 *
 *   pnpm --filter @cassidys/database menu:export
 *   pnpm exec prettier --write packages/database/seed/cassidys-menu.json
 *
 * A test (`test/first-menu.test.ts`) fails while the file and the code differ.
 */
const file = resolve(import.meta.dirname, 'cassidys-menu.json');
writeFileSync(file, `${JSON.stringify(cassidysMenuInput(FIRST_MENU_FILE_LOCATION), null, 2)}\n`);
process.stdout.write(`wrote ${file}\n`);

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import { Button } from '../src/button/Button';
import { Numpad } from '../src/numpad/Numpad';
import { PinPad } from '../src/pinpad/PinPad';
import { Sheet } from '../src/sheet/Sheet';
import { StatusHeader } from '../src/status/StatusHeader';
import { Tile, TileGrid } from '../src/tile/Tile';
import { ToastCard } from '../src/toast/Toast';
import { TARGET_CLASS, touch } from '../src/tokens/tokens';

/*
 * jsdom has no layout engine, so we cannot measure pixels. The guarantee is made
 * structurally instead: tokens.css pins --ui-target to 56 px and --ui-target-lg to
 * 72 px (test/tokens.test.ts), the .ui-target / .ui-target-lg classes apply them
 * as min-height and min-width, and this test proves every interactive element the
 * kit renders carries one of those classes.
 */

const SIZE_CLASSES = new Set<string>(Object.values(TARGET_CLASS));

function interactiveWithout(root: ParentNode): string[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, [role="button"]'),
  )
    .filter((el) => !Array.from(el.classList).some((c) => SIZE_CLASSES.has(c)))
    .map((el) => el.outerHTML.slice(0, 120));
}

const noop = () => undefined;

const cases: Record<string, () => ReactElement> = {
  Button: () => (
    <>
      <Button>Default</Button>
      <Button size="lg" variant="primary" loading>
        Large
      </Button>
      <Button variant="ghost" shortcut="F2" icon="+">
        Ghost
      </Button>
    </>
  ),
  TileGrid: () => (
    <TileGrid label="Items">
      <Tile label="A" />
      <Tile label="B" selected badge={2} />
      <Tile label="C" disabled badge="86" />
      <Tile label="D" size="lg" />
    </TileGrid>
  ),
  PinPad: () => <PinPad onSubmit={noop} />,
  Numpad: () => (
    <Numpad value="12" onChange={noop} onEnter={noop} quick={[{ label: '$20', value: '2000' }]} />
  ),
  Toast: () => (
    <ToastCard
      toast={{
        id: 't',
        kind: 'error',
        title: 'Printer offline',
        durationMs: 0,
        action: { label: 'Reroute', onPress: noop },
      }}
      onDismiss={noop}
    />
  ),
  StatusHeader: () => (
    <StatusHeader
      locationName="Main"
      lights={[
        { id: 'hub', label: 'Hub', state: 'ok', onPress: noop },
        { id: 'printer', label: 'Printer', state: 'down', queued: 2, onPress: noop },
      ]}
    >
      <Button>Sign out</Button>
    </StatusHeader>
  ),
  Sheet: () => (
    <Sheet open onClose={noop} title="S" actions={<Button variant="primary">Save</Button>}>
      <Button>Inside</Button>
    </Sheet>
  ),
};

describe('minimum touch target (BLUEPRINT §13.1: >= 56 px, 8 px gaps)', () => {
  it('pins the constants', () => {
    expect(touch.minTarget).toBeGreaterThanOrEqual(56);
    expect(touch.largeTarget).toBeGreaterThanOrEqual(touch.minTarget);
    expect(touch.gap).toBe(8);
  });

  for (const [name, Case] of Object.entries(cases)) {
    it(`${name}: every interactive element carries ui-target or ui-target-lg`, () => {
      const { baseElement } = render(<Case />);
      expect(interactiveWithout(baseElement)).toEqual([]);
      expect(baseElement.querySelectorAll('button').length).toBeGreaterThan(0);
    });
  }

  it('keypads use the 72 px class for their keys', () => {
    const { container } = render(<PinPad onSubmit={noop} />);
    const keys = container.querySelectorAll('.ui-key');
    expect(keys).toHaveLength(12);
    for (const key of keys) expect(key.className).toContain(TARGET_CLASS.lg);
  });

  it('grids and stacks space targets with the 8 px gap token', () => {
    const read = (file: string) =>
      readFileSync(join(process.cwd(), 'src', file), 'utf8').replace(/\s+/g, ' ');
    expect(read('tile/tile.css')).toContain('.ui-tile-grid { display: grid; gap: var(--ui-gap);');
    expect(read('pinpad/pinpad.css')).toContain('gap: var(--ui-gap)');
    expect(read('numpad/numpad.css')).toContain('gap: var(--ui-gap)');
    expect(read('toast/toast.css')).toContain('gap: var(--ui-gap)');
    expect(read('status/status.css')).toContain('.ui-lights { display: flex; gap: var(--ui-gap);');
    expect(read('sheet/sheet.css')).toContain('gap: var(--ui-gap)');
  });
});

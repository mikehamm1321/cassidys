import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AliasesField, parseAliases } from '../src/components/fields';
import { sectionOf, validateDocument } from '../src/model/issues';
import { smallMenu } from './fixtures/menu';

describe('alias editing (M7-T02)', () => {
  it('reads a comma list into trimmed names and drops empties', () => {
    expect(parseAliases(' pep,roni , ,  ')).toEqual(['pep', 'roni']);
    expect(parseAliases('')).toEqual([]);
  });

  it('keeps what the owner types, saves the list, and follows outside changes', () => {
    const saved = vi.fn();
    function Harness() {
      const [aliases, setAliases] = useState<string[]>(['pep']);
      return (
        <>
          <AliasesField
            label="Other names"
            value={aliases}
            onChange={(next) => {
              saved(next);
              setAliases(next);
            }}
          />
          <button
            type="button"
            onClick={() => {
              setAliases(['roni']);
            }}
          >
            Undo
          </button>
        </>
      );
    }
    render(<Harness />);
    const input = screen.getByLabelText<HTMLInputElement>('Other names');
    expect(input.value).toBe('pep');
    // A trailing comma stays while typing; the document gets the parsed list.
    fireEvent.change(input, { target: { value: 'pep, ' } });
    expect(input.value).toBe('pep, ');
    expect(saved).toHaveBeenLastCalledWith(['pep']);
    fireEvent.change(input, { target: { value: 'pep, roni' } });
    expect(saved).toHaveBeenLastCalledWith(['pep', 'roni']);
    // An outside change (undo, reload) replaces the text.
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(input.value).toBe('roni');
  });

  it('shows an alias that names another item as an issue on that item', () => {
    const doc = smallMenu();
    const [first, second] = doc.items;
    if (!first || !second) throw new Error('fixture too small');
    first.aliases = [second.name.toUpperCase()];
    const result = validateDocument(doc);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const issue = result.issues.find((i) => i.path === 'items.0.aliases.0');
    expect(issue?.message).toContain(`already names "${second.name}"`);
    expect(sectionOf('items.0.aliases.0')).toBe('items');
  });
});

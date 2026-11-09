import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Tile, TileGrid } from '../src/tile/Tile';

describe('TileGrid', () => {
  it('is a labelled group with the gap-driven grid class', () => {
    render(
      <TileGrid label="Categories" minTileWidth={160}>
        <Tile label="Pizza" />
      </TileGrid>,
    );
    const group = screen.getByRole('group', { name: 'Categories' });
    expect(group.className).toContain('ui-tile-grid');
    expect(group.style.getPropertyValue('--ui-tile-min')).toBe('160px');
  });

  it('supports a fixed column count', () => {
    render(
      <TileGrid label="Sizes" columns={4}>
        <Tile label="S" />
      </TileGrid>,
    );
    // jsdom normalises `0` to `0px`.
    expect(screen.getByRole('group', { name: 'Sizes' }).style.gridTemplateColumns).toMatch(
      /^repeat\(4, minmax\(0(px)?, 1fr\)\)$/,
    );
  });
});

describe('Tile', () => {
  it('shows a picture above the label without changing its name', () => {
    render(<Tile label="Pizza" icon={<svg data-testid="pic" />} />);
    const button = screen.getByRole('button', { name: 'Pizza' });
    expect(button.className).toContain('ui-tile-pictured');
    const picture = screen.getByTestId('pic').parentElement;
    expect(picture?.getAttribute('aria-hidden')).toBe('true');
    expect(button.firstElementChild).toBe(picture);
  });

  it('is a real button carrying the 56 px target class', () => {
    render(<Tile label="Wings" detail="12 pc" />);
    // Accessible names concatenate inline spans without a separator in jsdom (no CSS display).
    const tile = screen.getByRole('button', { name: /^Wings\s?12 pc$/ });
    expect(tile.tagName).toBe('BUTTON');
    expect(tile.className).toContain('ui-target');
  });

  it('reports selection with aria-pressed and calls onPress', () => {
    const onPress = vi.fn();
    const { rerender } = render(<Tile label="Large" selected={false} onPress={onPress} />);
    const tile = screen.getByRole('button', { name: 'Large' });
    expect(tile.getAttribute('aria-pressed')).toBe('false');
    expect(tile.className).not.toContain('ui-tile-selected');
    fireEvent.click(tile);
    expect(onPress).toHaveBeenCalledTimes(1);
    rerender(<Tile label="Large" selected onPress={onPress} />);
    expect(tile.getAttribute('aria-pressed')).toBe('true');
    expect(tile.className).toContain('ui-tile-selected');
  });

  it('has no aria-pressed when it is not a toggle', () => {
    render(<Tile label="Repeat last" />);
    expect(screen.getByRole('button', { name: 'Repeat last' }).hasAttribute('aria-pressed')).toBe(
      false,
    );
  });

  it('shows a count badge', () => {
    render(<Tile label="Pepperoni" badge={2} />);
    const tile = screen.getByRole('button', { name: /^Pepperoni\s?2$/ });
    expect(tile.querySelector('.ui-tile-badge')?.textContent).toBe('2');
  });

  it('renders the 86 state: disabled, danger badge, spoken as sold out', () => {
    const onPress = vi.fn();
    render(
      <Tile
        label="Anchovies"
        badge="86"
        badgeTone="danger"
        badgeLabel="sold out"
        disabled
        onPress={onPress}
      />,
    );
    const tile = screen.getByRole('button', { name: /^Anchovies\s?sold out$/ });
    expect(tile.textContent).not.toContain('86 86');
    expect(tile).toHaveProperty('disabled', true);
    expect(tile.className).toContain('ui-tile-disabled');
    expect(tile.querySelector('.ui-tile-badge-danger')).not.toBeNull();
    fireEvent.click(tile);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('exposes a category colour as a custom property', () => {
    render(<Tile label="Drinks" color="#1f5fbf" />);
    const tile = screen.getByRole('button', { name: 'Drinks' });
    expect(tile.className).toContain('ui-tile-colored');
    expect(tile.style.getPropertyValue('--ui-tile-color')).toBe('#1f5fbf');
  });

  it('uses the 72 px class for size lg', () => {
    render(<Tile label="Delivery" size="lg" />);
    expect(screen.getByRole('button', { name: 'Delivery' }).className).toContain('ui-target-lg');
  });
});

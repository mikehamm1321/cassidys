import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { Button } from '../src/button/Button';

describe('Button', () => {
  it('renders a real <button type="button"> with the md target class by default', () => {
    render(<Button>Send</Button>);
    const button = screen.getByRole('button', { name: 'Send' });
    expect(button.tagName).toBe('BUTTON');
    expect(button).toHaveProperty('type', 'button');
    expect(button.className).toContain('ui-button-secondary');
    expect(button.className).toContain('ui-button-md');
    expect(button.className).toContain('ui-target');
    expect(button.className).not.toContain('ui-target-lg');
  });

  it('applies variant, size and block classes', () => {
    render(
      <Button variant="danger" size="lg" block className="extra">
        Void
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Void' });
    expect(button.className).toContain('ui-button-danger');
    expect(button.className).toContain('ui-button-lg');
    expect(button.className).toContain('ui-target-lg');
    expect(button.className).toContain('ui-button-block');
    expect(button.className).toContain('extra');
  });

  it('fires onClick and can submit a form', () => {
    const onClick = vi.fn();
    render(
      <Button type="submit" onClick={onClick}>
        Pay
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Pay' });
    expect(button).toHaveProperty('type', 'submit');
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('ignores presses while loading but stays focusable', () => {
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Send
      </Button>,
    );
    const button = screen.getByRole('button', { name: /Send/ });
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(button).toHaveProperty('disabled', false);
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
    expect(screen.getByText('Working').className).toContain('ui-sr-only');
  });

  it('is really disabled when disabled', () => {
    const onClick = vi.fn();
    render(
      <Button disabled onClick={onClick}>
        Send
      </Button>,
    );
    const button = screen.getByRole('button', { name: 'Send' });
    expect(button).toHaveProperty('disabled', true);
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
  });

  it('shows a shortcut hint in the corner without polluting the accessible name', () => {
    render(<Button shortcut="F1">Pizza</Button>);
    const button = screen.getByRole('button', { name: 'Pizza' });
    expect(button.getAttribute('aria-keyshortcuts')).toBe('F1');
    const kbd = button.querySelector('kbd');
    expect(kbd?.textContent).toBe('F1');
    expect(kbd?.getAttribute('aria-hidden')).toBe('true');
  });

  it('renders the icon slot hidden from assistive tech', () => {
    render(<Button icon={<svg data-testid="icon" />}>Print</Button>);
    const icon = screen.getByTestId('icon');
    expect(icon.parentElement?.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByRole('button', { name: 'Print' })).toBeDefined();
  });
});

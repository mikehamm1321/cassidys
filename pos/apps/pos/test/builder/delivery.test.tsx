import { expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { PricingErrorCode, QuoteResult } from '@cassidys/contracts';
import { PizzaBuilder } from '../../src/builder';
import { item, menu } from './harness';

it.each<{ codes: PricingErrorCode[]; allow: boolean; done: boolean }>([
  { codes: ['OUT_OF_ZONE'], allow: true, done: true },
  { codes: ['DELIVERY_UNRESOLVED'], allow: true, done: true },
  { codes: ['BELOW_DELIVERY_MINIMUM'], allow: true, done: true },
  { codes: ['OUT_OF_ZONE', 'MODIFIER_UNAVAILABLE'], allow: true, done: false },
  { codes: ['OUT_OF_ZONE'], allow: false, done: false },
])(
  'allows an unpriced delivery pizza only for incomplete delivery details: $codes / $allow',
  async ({ codes, allow, done }) => {
    const onDone = vi.fn();
    const result: QuoteResult = {
      ok: false,
      errors: codes.map((code) => ({ code, message: `Hub error ${code}`, suggestions: [] })),
    };
    render(
      <PizzaBuilder
        menu={menu}
        item={item('pizza_cheese')}
        allowIncompleteDelivery={allow}
        quote={() => Promise.resolve(result)}
        onDone={onDone}
        onCancel={vi.fn()}
      />,
    );
    await screen.findByText(`Hub error ${codes[0]}`);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Done' });
    await waitFor(() => {
      expect(button.disabled).toBe(!done);
    });
    expect(screen.queryByLabelText('Unit price')).toBeNull();
    fireEvent.keyDown(screen.getByRole('region', { name: 'Pizza builder' }), { key: 'Enter' });
    if (done) expect(onDone).toHaveBeenCalledOnce();
    else expect(onDone).not.toHaveBeenCalled();
  },
);

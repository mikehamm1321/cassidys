import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { AllergyNotice, allergyMentions } from '../src/order/AllergyNotice';

// Risk R-07 (playbook CH-13): allergies said on an AI call must not hide in a note.
describe('allergy notice (R-07)', () => {
  it('finds the notes that mention an allergy, however it is said', () => {
    expect(
      allergyMentions([
        'Severe peanut allergy',
        'kid is allergic to dairy',
        'gluten free crust if possible',
        'has an EpiPen',
        'no nuts please',
        'celiac',
        'Ring the bell twice',
        'extra crispy',
        undefined,
      ]),
    ).toEqual([
      'Severe peanut allergy',
      'kid is allergic to dairy',
      'gluten free crust if possible',
      'has an EpiPen',
      'no nuts please',
      'celiac',
    ]);
  });

  it('shows nothing when no note mentions one', () => {
    const { container } = render(<AllergyNotice notes={['Ring the bell', undefined]} />);
    expect(container.textContent).toBe('');
  });

  it('quotes each note and says what to do', () => {
    render(<AllergyNotice notes={['No pepperoni', 'Shellfish allergy']} />);
    const alert = screen.getByRole('alert', { name: 'Allergy mentioned' });
    expect(alert.textContent).toMatch(/“Shellfish allergy”/);
    expect(alert.textContent).not.toMatch(/pepperoni/);
    expect(alert.textContent).toMatch(/Confirm it with the caller/);
  });
});

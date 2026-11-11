import { useMemo, useState } from 'react';
import { cents, splitDue, type SplitPlan } from '@cassidys/domain';
import { Button, Numpad } from '@cassidys/ui';
import { money } from './menuView';

/** One order line a guest can pay for: what it costs before tax and fees. */
export interface PayLine {
  lineId: string;
  label: string;
  cents: number;
}

export interface SplitChooserProps {
  /** The hub's balance: every plan made here adds up to exactly this. */
  dueCents: number;
  /** The order's lines, only while they still add up to the balance (nothing paid yet). */
  lines?: readonly PayLine[] | undefined;
  /** A split is already chosen: offer to drop it. */
  hasPlan: boolean;
  /** The shares, in the order they will be recorded. */
  onPlan: (shares: number[]) => void;
  onNoSplit: () => void;
  onBack: () => void;
}

const WAYS = [2, 3, 4] as const;

/** The shares of a plan, or null when the plan cannot be made from this balance. */
function sharesOf(dueCents: number, plan: SplitPlan): number[] | null {
  try {
    return splitDue(cents(dueCents), plan);
  } catch {
    return null;
  }
}

/**
 * M6-T07b: how to share what an order still owes. This only proposes amounts (`splitDue`);
 * each share is then one payment the hub checks against its own balance.
 */
export function SplitChooser({
  dueCents,
  lines,
  hasPlan,
  onPlan,
  onNoSplit,
  onBack,
}: SplitChooserProps) {
  const [mode, setMode] = useState<'menu' | 'amount' | 'items'>('menu');
  const [typed, setTyped] = useState('');
  const [guests, setGuests] = useState(2);
  const [guestOf, setGuestOf] = useState<Record<string, number>>({});

  const typedCents = typed === '' ? 0 : Number(typed);
  const byAmount =
    typedCents > 0 && typedCents < dueCents
      ? sharesOf(dueCents, { kind: 'AMOUNTS', amounts: [cents(typedCents)] })
      : null;

  const byItem = useMemo(() => {
    if (lines === undefined) return null;
    const groups = Array.from({ length: guests }, () => 0);
    for (const line of lines) {
      const guest = Math.min(guestOf[line.lineId] ?? 0, guests - 1);
      groups[guest] = (groups[guest] ?? 0) + line.cents;
    }
    if (groups.some((group) => group <= 0)) return null;
    return sharesOf(dueCents, { kind: 'ITEMS', groups: groups.map((group) => cents(group)) });
  }, [lines, guests, guestOf, dueCents]);

  if (mode === 'amount')
    return (
      <div className="pos-pay-other">
        <h3>Split {money(dueCents)} by amount</h3>
        <Numpad
          value={typed}
          onChange={setTyped}
          maxLength={7}
          label="This payment"
          display={money(typedCents)}
          displayLabel="This payment"
          keyboardAnywhere
          enterLabel="Use this amount"
          onEnter={() => {
            if (byAmount !== null) onPlan(byAmount);
          }}
        />
        <p className="pos-pay-hint">
          {byAmount !== null
            ? `Leaves ${money(dueCents - typedCents)} for the next payment.`
            : `Type this payment: less than ${money(dueCents)}.`}
        </p>
        <Button
          variant="secondary"
          onClick={() => {
            setMode('menu');
          }}
        >
          Back
        </Button>
      </div>
    );

  if (mode === 'items' && lines !== undefined)
    return (
      <div className="pos-split-items">
        <h3>Split {money(dueCents)} by item</h3>
        <div className="pos-split-guests" role="group" aria-label="Number of guests">
          {WAYS.map((count) => (
            <Button
              key={count}
              variant={guests === count ? 'primary' : 'secondary'}
              aria-pressed={guests === count}
              onClick={() => {
                setGuests(count);
              }}
            >
              {count} guests
            </Button>
          ))}
        </div>
        <ul className="pos-split-lines">
          {lines.map((line) => {
            const current = Math.min(guestOf[line.lineId] ?? 0, guests - 1);
            return (
              <li key={line.lineId} className="pos-split-line">
                <span>
                  {line.label} <small>{money(line.cents)}</small>
                </span>
                <span className="pos-split-pick" role="group" aria-label={`Who pays ${line.label}`}>
                  {Array.from({ length: guests }, (_, guest) => (
                    <Button
                      key={guest}
                      variant={current === guest ? 'primary' : 'secondary'}
                      aria-pressed={current === guest}
                      aria-label={`Guest ${String(guest + 1)} pays ${line.label}`}
                      onClick={() => {
                        setGuestOf((all) => ({ ...all, [line.lineId]: guest }));
                      }}
                    >
                      {guest + 1}
                    </Button>
                  ))}
                </span>
              </li>
            );
          })}
        </ul>
        <p className="pos-pay-hint" aria-live="polite">
          {byItem !== null
            ? byItem.map((share, guest) => `Guest ${String(guest + 1)} ${money(share)}`).join(' · ')
            : 'Every guest needs at least one item that costs something.'}
        </p>
        <p className="pos-pay-hint">Tax and fees follow the items. A line cannot be divided.</p>
        <div className="pos-pay-buttons pos-pay-buttons-split">
          <Button
            size="lg"
            variant="primary"
            disabled={byItem === null}
            onClick={() => {
              if (byItem !== null) onPlan(byItem);
            }}
          >
            Use this split
          </Button>
          <Button
            size="lg"
            variant="secondary"
            onClick={() => {
              setMode('menu');
            }}
          >
            Back
          </Button>
        </div>
      </div>
    );

  return (
    <div className="pos-split-menu">
      <h3>Split {money(dueCents)}</h3>
      <div className="pos-pay-group" role="group" aria-label="Split evenly">
        <h3>Evenly</h3>
        <div className="pos-pay-buttons">
          {WAYS.filter((ways) => ways <= dueCents).map((ways) => (
            <Button
              key={ways}
              size="lg"
              onClick={() => {
                const shares = sharesOf(dueCents, { kind: 'EVEN', ways });
                if (shares !== null) onPlan(shares);
              }}
            >
              {ways} ways
            </Button>
          ))}
        </div>
      </div>
      <div className="pos-pay-group" role="group" aria-label="Other ways to split">
        <h3>Or</h3>
        <div className="pos-pay-buttons">
          <Button
            size="lg"
            onClick={() => {
              setTyped('');
              setMode('amount');
            }}
          >
            An amount
          </Button>
          {lines !== undefined && lines.length >= 2 && (
            <Button
              size="lg"
              onClick={() => {
                setMode('items');
              }}
            >
              By item
            </Button>
          )}
        </div>
      </div>
      <div className="pos-pay-group pos-pay-buttons">
        {hasPlan && (
          <Button size="lg" variant="secondary" onClick={onNoSplit}>
            No split
          </Button>
        )}
        <Button size="lg" variant="secondary" onClick={onBack}>
          Back
        </Button>
      </div>
    </div>
  );
}

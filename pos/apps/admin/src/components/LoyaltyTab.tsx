import { useEffect, useState } from 'react';
import type {
  CustomerSearch,
  LoyaltyAccount,
  LoyaltyEntry,
  LoyaltySettings,
} from '@cassidys/contracts';
import { searchCustomers } from '../api/customers';
import {
  adjustLoyalty,
  getLoyaltyAccount,
  getLoyaltySettings,
  saveLoyaltySettings,
  setLoyaltyMembership,
} from '../api/loyalty';
import { describeError } from '../state/useMenuEditor';
import { useUnsavedChanges, useUnsavedWork } from '../state/unsaved';
import { formatShopDateTime } from '../model/shop-time';
import { useShopTime } from '../api/reports';

/** The open customer's points correction, for the question when it is closed. */
const CUSTOMER = { group: 'loyalty-customer' } as const;

/**
 * M8-T10a loyalty points: the switch and rate, then a customer's balance and history, their
 * yes or no, and a manager's correction. Points cannot be spent yet. The hub checks every
 * right; a cashier who opens this sees the hub's refusal.
 */
export function LoyaltyTab() {
  const [phone, setPhone] = useState('');
  const [results, setResults] = useState<CustomerSearch | undefined>(undefined);
  const [chosen, setChosen] = useState<{ name: string; account: LoyaltyAccount } | undefined>(
    undefined,
  );
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const unsaved = useUnsavedChanges();

  // A new search or Back closes the customer, and with it a points correction being typed:
  // that asks first (the settings form above stays open, so it is not asked about).
  const find = () => {
    unsaved.leave(CUSTOMER, search);
  };
  const search = () => {
    setBusy(true);
    setError(undefined);
    setChosen(undefined);
    searchCustomers(phone)
      .then(setResults)
      .catch((cause: unknown) => {
        setResults(undefined);
        setError(describeError(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };
  const choose = (id: string, name: string) => {
    setError(undefined);
    getLoyaltyAccount(id)
      .then((account) => {
        setChosen({ name, account });
      })
      .catch((cause: unknown) => {
        setError(describeError(cause));
      });
  };

  return (
    <section className="reports" aria-labelledby="loyalty-title">
      <div className="reports-head">
        <h2 id="loyalty-title">Loyalty</h2>
        <p className="muted">
          Customers who joined earn points on completed orders. A refund takes points back. Points
          cannot be spent yet.
        </p>
      </div>
      <LoyaltySettingsForm />
      <form
        className="timeclock-editor-row"
        aria-label="Find a customer"
        onSubmit={(e) => {
          e.preventDefault();
          find();
        }}
      >
        <label className="reports-date">
          Phone
          <input
            type="tel"
            value={phone}
            onChange={(e) => {
              setPhone(e.target.value);
            }}
          />
        </label>
        <button type="submit" className="btn btn-primary" disabled={busy || phone.trim() === ''}>
          {busy ? 'Finding…' : 'Find'}
        </button>
      </form>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      {results !== undefined && chosen === undefined && (
        <ul className="timeclock-shifts" aria-label="Customers found">
          {results.customers.length === 0 && (
            <li className="muted">No customer with that phone.</li>
          )}
          {results.customers.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                className="btn btn-small"
                onClick={() => {
                  choose(c.id, c.name);
                }}
              >
                {c.name}
              </button>
              <span className="muted"> {c.phones.map((p) => p.number).join(', ')}</span>
            </li>
          ))}
          {results.truncated && <li className="muted">More match: type more of the number.</li>}
        </ul>
      )}
      {chosen !== undefined && (
        <CustomerPoints
          name={chosen.name}
          account={chosen.account}
          onChange={(account) => {
            setChosen({ name: chosen.name, account });
          }}
          onBack={() => {
            unsaved.leave(CUSTOMER, () => {
              setChosen(undefined);
            });
          }}
        />
      )}
    </section>
  );
}

function LoyaltySettingsForm() {
  const [saved, setSaved] = useState<LoyaltySettings | undefined>(undefined);
  const [enabled, setEnabled] = useState(false);
  const [rate, setRate] = useState('1');
  const [error, setError] = useState<string | undefined>(undefined);
  const [notice, setNotice] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    getLoyaltySettings()
      .then((s) => {
        setSaved(s);
        setEnabled(s.enabled);
        setRate(String(s.pointsPerDollar));
      })
      .catch((cause: unknown) => {
        setError(describeError(cause));
      });
  }, []);

  const points = Number(rate);
  const valid = Number.isInteger(points) && points >= 1 && points <= 100;
  const changed =
    saved !== undefined && (saved.enabled !== enabled || saved.pointsPerDollar !== points);
  // Compared with what the hub has, so switching back is not a change; a save updates it.
  useUnsavedWork(changed ? 'the loyalty settings' : undefined);
  const save = () => {
    setBusy(true);
    setError(undefined);
    setNotice(undefined);
    saveLoyaltySettings({ enabled, pointsPerDollar: points })
      .then((s) => {
        setSaved(s);
        setNotice(
          s.enabled ? 'Saved. Customers who joined now earn points.' : 'Saved. Points are off.',
        );
      })
      .catch((cause: unknown) => {
        setError(describeError(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <form
      className="reports-section"
      aria-label="Loyalty settings"
      onSubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div className="timeclock-editor-row">
        <label>
          <input
            type="checkbox"
            checked={enabled}
            disabled={saved === undefined}
            onChange={(e) => {
              setEnabled(e.target.checked);
            }}
          />{' '}
          Earn points
        </label>
        <label className="reports-date">
          Points per dollar
          <input
            type="number"
            min={1}
            max={100}
            step={1}
            value={rate}
            disabled={saved === undefined}
            onChange={(e) => {
              setRate(e.target.value);
            }}
          />
        </label>
        <button type="submit" className="btn" disabled={busy || !changed || !valid}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>
      <p className="muted">
        Counted on the food after discounts, before tax, fees and tips. Cents do not count: $23.99
        earns 23 points at 1 per dollar.
      </p>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      {notice !== undefined && (
        <div className="banner" role="status">
          {notice}
        </div>
      )}
    </form>
  );
}

function entryText(e: LoyaltyEntry): string {
  const order = e.orderNumber === null ? 'an order' : `order #${String(e.orderNumber)}`;
  switch (e.kind) {
    case 'EARN':
      return `Earned on ${order}`;
    case 'REVERSE': {
      // An order cancelled after the sale takes its points back too; that is not a refund.
      const why = e.cause === 'ORDER_CANCELLED' ? 'Cancelled' : 'Refund on';
      return e.clampedPoints > 0
        ? `${why} ${order} (${String(e.clampedPoints)} not taken back: balance was too low)`
        : `${why} ${order}`;
    }
    case 'ADJUST':
      // The reason is sent only to someone who may make corrections.
      return e.reason ? `Correction: ${e.reason}` : 'Correction';
  }
}

function signed(points: number): string {
  return points > 0 ? `+${String(points)}` : String(points);
}

function CustomerPoints({
  name,
  account,
  onChange,
  onBack,
}: {
  name: string;
  account: LoyaltyAccount;
  onChange: (account: LoyaltyAccount) => void;
  onBack: () => void;
}) {
  const [points, setPoints] = useState('');
  const [reason, setReason] = useState('');
  const shop = useShopTime();
  // One key per correction typed: a retry of the same press is not counted twice.
  const [key, setKey] = useState(() => crypto.randomUUID());
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  // Cleared once the correction is saved.
  useUnsavedWork(
    points.trim() !== '' || reason.trim() !== '' ? `the points correction for ${name}` : undefined,
    CUSTOMER,
  );

  const run = (work: () => Promise<LoyaltyAccount>, after?: () => void) => {
    setBusy(true);
    setError(undefined);
    work()
      .then((next) => {
        onChange(next);
        after?.();
      })
      .catch((cause: unknown) => {
        setError(describeError(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };
  const amount = Number(points);
  const canAdjust =
    account.memberships.length > 0 &&
    Number.isInteger(amount) &&
    amount !== 0 &&
    reason.trim() !== '';

  return (
    <section className="reports-section" aria-label={name}>
      <div className="reports-section-head">
        <h3>{name}</h3>
        <button type="button" className="btn btn-small" onClick={onBack}>
          Back
        </button>
      </div>
      <p>
        <strong>{account.balance} points</strong>{' '}
        <span className="muted">
          {account.member ? 'Member' : account.memberships.length > 0 ? 'Left' : 'Not joined'}
        </span>
      </p>
      <div className="timeclock-editor-row">
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => {
            run(() => setLoyaltyMembership(account.customerId, account.member ? 'leave' : 'join'));
          }}
        >
          {account.member ? 'Leave (stop earning)' : 'Join (customer said yes)'}
        </button>
      </div>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      <form
        className="timeclock-editor-row"
        aria-label="Correct points"
        onSubmit={(e) => {
          e.preventDefault();
          if (!canAdjust) return;
          run(
            () => adjustLoyalty(account.customerId, amount, reason.trim(), key),
            () => {
              setPoints('');
              setReason('');
              setKey(crypto.randomUUID());
            },
          );
        }}
      >
        <label className="reports-date">
          Points (+ or −)
          <input
            type="number"
            step={1}
            value={points}
            onChange={(e) => {
              setPoints(e.target.value);
              setKey(crypto.randomUUID());
            }}
          />
        </label>
        <label className="reports-date">
          Reason
          <input
            type="text"
            maxLength={200}
            value={reason}
            onChange={(e) => {
              setReason(e.target.value);
              setKey(crypto.randomUUID());
            }}
          />
        </label>
        <button type="submit" className="btn" disabled={busy || !canAdjust}>
          Correct
        </button>
      </form>
      <ul className="timeclock-shifts" aria-label={`Points history for ${name}`}>
        {account.entries.length === 0 && <li className="muted">No points yet.</li>}
        {account.entries.map((e) => (
          <li key={e.id}>
            {signed(e.points)} · {entryText(e)}{' '}
            <span className="muted">{formatShopDateTime(e.at, shop.timeZone)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

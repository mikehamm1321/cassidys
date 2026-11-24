import { useState } from 'react';
import type { Customer, CustomerErasureReason, CustomerSearch } from '@cassidys/contracts';
import { orderLabel } from '@cassidys/domain';
import { eraseCustomer, exportCustomer, getCustomer, searchCustomers } from '../api/customers';
import { ApiError } from '../api/menu-admin';
import { describeError } from '../state/useMenuEditor';
import { getShopTime } from '../model/shop-time';

/**
 * M10-T08 customer privacy (docs/security/PRIVACY.md): the owner or a manager finds a
 * customer by phone, downloads everything the hub holds about them, or erases them. Erasing
 * cannot be undone, so it asks for a reason and a confirmation first.
 */
export function CustomersTab() {
  const [phone, setPhone] = useState('');
  const [results, setResults] = useState<CustomerSearch | undefined>(undefined);
  const [chosen, setChosen] = useState<Customer | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  const [done, setDone] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const find = () => {
    setBusy(true);
    setError(undefined);
    setDone(undefined);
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
  const choose = (id: string) => {
    setError(undefined);
    setDone(undefined);
    getCustomer(id)
      .then(setChosen)
      .catch((cause: unknown) => {
        setError(describeError(cause));
      });
  };

  return (
    <section className="reports" aria-labelledby="customers-title">
      <div className="reports-head">
        <h2 id="customers-title">Customers</h2>
        <p className="muted">
          When a customer asks what we keep about them, or asks to be forgotten. Find them by phone,
          then download their data or erase them. Erasing removes their name, phones, addresses and
          notes; their past orders stay for the books and show “Erased customer”.
        </p>
      </div>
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
      {done !== undefined && (
        <div className="banner" role="status">
          {done}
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
                  choose(c.id);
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
        <CustomerPrivacy
          customer={chosen}
          onBack={() => {
            setChosen(undefined);
          }}
          onErased={(message) => {
            setChosen(undefined);
            setResults(undefined);
            setDone(message);
          }}
        />
      )}
    </section>
  );
}

function CustomerPrivacy({
  customer,
  onBack,
  onErased,
}: {
  customer: Customer;
  onBack: () => void;
  onErased: (message: string) => void;
}) {
  const name = customer.details.name;
  const [erasing, setErasing] = useState(false);
  const [reason, setReason] = useState<CustomerErasureReason | undefined>(undefined);
  const [sure, setSure] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  const download = () => {
    setError(undefined);
    exportCustomer(customer.id)
      .then((data) => {
        const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `customer-${customer.id}.json`;
        a.click();
        URL.revokeObjectURL(url);
      })
      .catch((cause: unknown) => {
        setError(describeError(cause));
      });
  };
  const erase = () => {
    if (reason === undefined || !sure) return;
    setBusy(true);
    setError(undefined);
    eraseCustomer(customer.id, reason)
      .then((result) => {
        onErased(
          `${name} was erased. ${String(result.ordersRedacted)} past order(s) now show “Erased customer”.`,
        );
      })
      .catch((cause: unknown) => {
        setError(openOrdersMessage(cause) ?? describeError(cause));
      })
      .finally(() => {
        setBusy(false);
      });
  };

  return (
    <section className="reports-section" aria-label={name}>
      <div className="reports-section-head">
        <h3>{name}</h3>
        <button type="button" className="btn btn-small" onClick={onBack}>
          Back
        </button>
      </div>
      <ul className="timeclock-shifts" aria-label={`What we keep about ${name}`}>
        {customer.details.phones.map((p) => (
          <li key={p.id}>
            Phone {p.number}
            {p.label === '' ? '' : ` (${p.label})`}
          </li>
        ))}
        {customer.details.addresses.map((a) => (
          <li key={a.id}>
            Address {a.line1}, {a.city}
            {a.label === '' ? '' : ` (${a.label})`}
          </li>
        ))}
        {customer.details.notes !== '' && <li>Private notes</li>}
      </ul>
      <div className="timeclock-editor-row">
        <button type="button" className="btn" onClick={download}>
          Download their data
        </button>
        <button
          type="button"
          className="btn btn-danger"
          aria-expanded={erasing}
          onClick={() => {
            setErasing(!erasing);
            setError(undefined);
          }}
        >
          {erasing ? 'Keep this customer' : 'Erase customer…'}
        </button>
      </div>
      {error !== undefined && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      {erasing && (
        <form
          className="timeclock-editor"
          aria-label={`Erase ${name}`}
          onSubmit={(e) => {
            e.preventDefault();
            erase();
          }}
        >
          <fieldset className="privacy-reason">
            <legend>Why</legend>
            <label>
              <input
                type="radio"
                name="reason"
                checked={reason === 'CUSTOMER_REQUEST'}
                onChange={() => {
                  setReason('CUSTOMER_REQUEST');
                }}
              />{' '}
              The customer asked
            </label>
            <label>
              <input
                type="radio"
                name="reason"
                checked={reason === 'OWNER_DECISION'}
                onChange={() => {
                  setReason('OWNER_DECISION');
                }}
              />{' '}
              Our decision
            </label>
          </fieldset>
          <label>
            <input
              type="checkbox"
              checked={sure}
              onChange={(e) => {
                setSure(e.target.checked);
              }}
            />{' '}
            I understand this cannot be undone
          </label>
          <div className="timeclock-editor-row">
            <button
              type="submit"
              className="btn btn-danger"
              disabled={busy || reason === undefined || !sure}
            >
              {busy ? 'Erasing…' : `Erase ${name}`}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

/**
 * The hub refuses while orders are open: say which. By number; an order taken for a later day
 * has none yet and is named by its time, as the terminal names it (R-90; it used to read
 * "a draft", which it is not).
 */
function openOrdersMessage(cause: unknown): string | undefined {
  if (!(cause instanceof ApiError) || cause.code !== 'CUSTOMER_ORDERS_OPEN') return undefined;
  const open = (
    cause.details as
      { openOrders?: { displayNumber: number | null; scheduledAt?: string | null }[] } | undefined
  )?.openOrders;
  const shop = { timeZone: getShopTime().timeZone };
  const numbers = (open ?? []).map((o) => {
    const label = orderLabel({ displayNumber: o.displayNumber, scheduledAt: o.scheduledAt }, shop);
    if (o.displayNumber !== null) return label;
    return label === '—' ? 'an order with no number yet' : `the order for ${label}`;
  });
  return `Not erased: finish, settle or cancel their open order${numbers.length === 1 ? '' : 's'} first (${numbers.join(', ')}).`;
}

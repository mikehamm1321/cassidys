import { useId, useState } from 'react';
import { Button, Sheet } from '@cassidys/ui';
import { normalizeCustomerPhone } from '@cassidys/domain';

export interface TypedCustomerSheetProps {
  /** May this cashier save customers? The hub asks for it when it makes the file. */
  canEdit: boolean;
  /** What was typed for this order already, to change it. */
  typed?: { name: string; phone: string } | undefined;
  /** Puts the typed customer on the order (it waits with the order for the hub). */
  onUse: (customer: { name: string; phone: string }) => Promise<boolean>;
  onClose: () => void;
}

/**
 * Q-94 (owner, 2026-11-23): the customer list is on the hub, so with the hub away a
 * customer can be neither looked up nor saved, and every pickup or dine-in order needs one
 * (Q-67). The cashier types a name and a phone and carries on. Both go with the order when
 * the hub is back, and the hub finds that customer's file or makes one. Nothing about a
 * customer is kept or made up here: no file, no address, no history.
 */
export function TypedCustomerSheet({ canEdit, typed, onUse, onClose }: TypedCustomerSheetProps) {
  const [name, setName] = useState(typed?.name ?? '');
  const [phone, setPhone] = useState(typed?.phone ?? '');
  const [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false);
  const nameId = useId();
  const phoneId = useId();
  const problemsId = useId();
  const problems = [
    ...(name.trim() === '' ? ['Enter the name for the order'] : []),
    ...(phoneOk(phone) ? [] : ['Enter a complete phone number with its area code']),
  ];
  const use = async () => {
    setChecked(true);
    if (problems.length > 0 || busy) return;
    setBusy(true);
    try {
      if (await onUse({ name: name.trim(), phone: phone.trim() })) onClose();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Sheet
      open
      title="Customer"
      onClose={onClose}
      actions={
        <>
          <Button variant="secondary" onClick={onClose}>
            Close
          </Button>
          <Button
            variant="primary"
            disabled={!canEdit || busy}
            onClick={() => {
              void use();
            }}
          >
            Use for this order
          </Button>
        </>
      }
    >
      <div className="pos-typed-customer">
        <p role="status">
          <strong>The hub is not answering</strong>, so customers cannot be looked up or saved right
          now. Type the name and phone for this order. When the hub is back it finds this
          customer&apos;s file, or makes one.
        </p>
        {!canEdit && <p role="alert">Adding a customer needs someone who may save customers.</p>}
        <label className="pos-field" htmlFor={nameId}>
          <span>Name for the order</span>
          <input
            id={nameId}
            className="pos-input"
            value={name}
            maxLength={200}
            autoComplete="off"
            disabled={!canEdit || busy}
            aria-describedby={checked && problems.length > 0 ? problemsId : undefined}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
        </label>
        <label className="pos-field" htmlFor={phoneId}>
          <span>Phone</span>
          <input
            id={phoneId}
            className="pos-input"
            type="tel"
            inputMode="tel"
            value={phone}
            maxLength={40}
            autoComplete="off"
            disabled={!canEdit || busy}
            aria-describedby={checked && problems.length > 0 ? problemsId : undefined}
            onChange={(event) => {
              setPhone(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === 'Enter') void use();
            }}
          />
        </label>
        {checked && problems.length > 0 && (
          <ul id={problemsId} role="alert" className="pos-typed-customer-problems">
            {problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        )}
        <p className="pos-muted">
          A delivery needs the address checked by the hub: take it as a pickup, or write it on paper
          until the hub is back.
        </p>
      </div>
    </Sheet>
  );
}

/** The hub's own rule for a phone, so a typed one is not refused when the order is sent. */
function phoneOk(phone: string): boolean {
  try {
    normalizeCustomerPhone(phone.trim());
    return true;
  } catch {
    return false;
  }
}

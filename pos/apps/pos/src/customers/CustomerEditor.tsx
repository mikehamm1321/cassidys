import { useId } from 'react';
import type { CustomerInput } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';

export interface CustomerEditorProps {
  value: CustomerInput;
  onChange: (value: CustomerInput) => void;
  disabled: boolean;
}
export function CustomerEditor({ value, onChange, disabled }: CustomerEditorProps) {
  const prefix = useId();
  const field = (
    label: string,
    text: string,
    change: (text: string) => void,
    maxLength = 200,
    type = 'text',
  ) => (
    <label className="pos-field">
      <span>{label}</span>
      <input
        className="pos-input"
        type={type}
        value={text}
        maxLength={maxLength}
        onChange={(e) => {
          change(e.target.value);
        }}
      />
    </label>
  );
  return (
    <fieldset className="pos-customer-editor" disabled={disabled}>
      <legend className="pos-muted">Customer profile</legend>
      {field('Customer name', value.name, (name) => {
        onChange({ ...value, name });
      })}
      <div className="pos-customer-options">
        {(['VIP', 'NO_DELIVERY'] as const).map((flag) => (
          <label className="pos-customer-choice" key={flag}>
            <input
              type="checkbox"
              checked={value.flags.includes(flag)}
              onChange={(e) => {
                onChange({
                  ...value,
                  flags: e.target.checked
                    ? [...value.flags, flag]
                    : value.flags.filter((v) => v !== flag),
                });
              }}
            />
            {flag === 'VIP' ? 'VIP' : 'No delivery'}
          </label>
        ))}
      </div>
      <h3>Phone numbers</h3>
      {value.phones.map((phone, i) => (
        <fieldset className="pos-customer-card" key={phone.id}>
          <legend>Phone {i + 1}</legend>
          {field(
            `Phone ${i + 1}`,
            phone.number,
            (number) => {
              onChange({
                ...value,
                phones: value.phones.map((p) => (p.id === phone.id ? { ...p, number } : p)),
              });
            },
            100,
            'tel',
          )}
          {field(
            `Phone ${i + 1} label`,
            phone.label,
            (label) => {
              onChange({
                ...value,
                phones: value.phones.map((p) => (p.id === phone.id ? { ...p, label } : p)),
              });
            },
            60,
          )}
          <div className="pos-customer-options">
            <label className="pos-customer-choice">
              <input
                type="radio"
                name={`${prefix}-primary-phone`}
                checked={phone.primary}
                onChange={() => {
                  onChange({
                    ...value,
                    phones: value.phones.map((p) => ({ ...p, primary: p.id === phone.id })),
                  });
                }}
              />
              Primary phone {i + 1}
            </label>
            <Button
              variant="secondary"
              onClick={() => {
                onChange({ ...value, phones: value.phones.filter((p) => p.id !== phone.id) });
              }}
            >
              Remove phone {i + 1}
            </Button>
          </div>
        </fieldset>
      ))}
      <Button
        variant="secondary"
        disabled={value.phones.length >= 10}
        onClick={() => {
          onChange({
            ...value,
            phones: [
              ...value.phones,
              {
                id: crypto.randomUUID(),
                number: '',
                label: '',
                primary: value.phones.length === 0,
              },
            ],
          });
        }}
      >
        Add phone
      </Button>
      <h3>Addresses</h3>
      <p className="pos-muted">Address entry does not confirm delivery coverage.</p>
      {value.addresses.map((address, i) => (
        <fieldset className="pos-customer-card" key={address.id}>
          <legend>Address {i + 1}</legend>
          <div className="pos-customer-fields">
            {(
              [
                ['label', 'Label', 60],
                ['line1', 'Street', 200],
                ['line2', 'Unit / suite', 200],
                ['city', 'City', 100],
                ['region', 'State / region', 100],
                ['postalCode', 'Postal code', 20],
                ['country', 'Country code', 2],
              ] as const
            ).map(([key, label, max]) => (
              <div key={key}>
                {field(
                  `Address ${i + 1} ${label}`,
                  address[key],
                  (text) => {
                    onChange({
                      ...value,
                      addresses: value.addresses.map((a) =>
                        a.id === address.id
                          ? { ...a, [key]: key === 'country' ? text.toUpperCase() : text }
                          : a,
                      ),
                    });
                  },
                  max,
                )}
              </div>
            ))}
          </div>
          <div className="pos-field">
            <label htmlFor={`${prefix}-instructions-${address.id}`}>
              Address {i + 1} delivery instructions
            </label>
            <textarea
              id={`${prefix}-instructions-${address.id}`}
              rows={2}
              maxLength={1000}
              value={address.instructions}
              onChange={(e) => {
                onChange({
                  ...value,
                  addresses: value.addresses.map((a) =>
                    a.id === address.id ? { ...a, instructions: e.target.value } : a,
                  ),
                });
              }}
            />
          </div>
          <div className="pos-customer-options">
            <label className="pos-customer-choice">
              <input
                type="radio"
                name={`${prefix}-primary-address`}
                checked={address.primary}
                onChange={() => {
                  onChange({
                    ...value,
                    addresses: value.addresses.map((a) => ({ ...a, primary: a.id === address.id })),
                  });
                }}
              />
              Primary address {i + 1}
            </label>
            <Button
              variant="secondary"
              onClick={() => {
                onChange({
                  ...value,
                  addresses: value.addresses.filter((a) => a.id !== address.id),
                });
              }}
            >
              Remove address {i + 1}
            </Button>
          </div>
        </fieldset>
      ))}
      <Button
        variant="secondary"
        disabled={value.addresses.length >= 20}
        onClick={() => {
          onChange({
            ...value,
            addresses: [
              ...value.addresses,
              {
                id: crypto.randomUUID(),
                label: '',
                line1: '',
                line2: '',
                city: '',
                region: '',
                postalCode: '',
                country: 'US',
                instructions: '',
                primary: value.addresses.length === 0,
              },
            ],
          });
        }}
      >
        Add address
      </Button>
      <div className="pos-field">
        <label htmlFor={`${prefix}-notes`}>Private customer notes</label>
        <textarea
          id={`${prefix}-notes`}
          rows={3}
          maxLength={2000}
          value={value.notes}
          onChange={(e) => {
            onChange({ ...value, notes: e.target.value });
          }}
        />
      </div>
      <p className="pos-muted">Private notes stay in the customer profile.</p>
    </fieldset>
  );
}

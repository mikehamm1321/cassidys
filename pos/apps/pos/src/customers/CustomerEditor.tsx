import { useId, useState } from 'react';
import type { AddressSuggestion, CustomerInput } from '@cassidys/contracts';
import { Button } from '@cassidys/ui';
import { searchCustomers, suggestAddresses } from '../api/customers';
import { ADDRESS_FIELDS, addressKey, phoneKey, type AddressPrefill } from './customerForm';
import { StreetField, type Suggest } from './StreetField';
import { PhoneField, type PhoneLookup } from './PhoneField';
import { forgetPickedPosition, rememberPickedPosition } from '../maps/pickedPosition';

export interface CustomerEditorProps {
  value: CustomerInput;
  onChange: (value: CustomerInput) => void;
  disabled: boolean;
  /** Problems to show next to their fields, by field key (see customerForm). */
  problems?: Readonly<Record<string, string>> | undefined;
  /** City and state for a new address row, from the shop's own address when it has one. */
  prefill?: AddressPrefill | undefined;
  /** Street suggestions; defaults to the hub's. */
  suggest?: Suggest | undefined;
  /** V-3: existing customers by phone while typing; defaults to the hub's phone search. */
  lookup?: PhoneLookup | undefined;
  /** The customer being edited (absent for a new one): never its own duplicate. */
  customerId?: string | undefined;
  /** Use an existing customer for the order. Without it, no suggestions are shown. */
  onUseCustomer?: ((customerId: string) => void) | undefined;
}

const errorStyle = { color: 'var(--ui-danger)', fontWeight: 600 } as const;
const invalidStyle = { borderColor: 'var(--ui-danger)' } as const;

export function CustomerEditor({
  value,
  onChange,
  disabled,
  problems = {},
  prefill,
  suggest = suggestAddresses,
  lookup = searchCustomers,
  customerId,
  onUseCustomer,
}: CustomerEditorProps) {
  const prefix = useId();
  // Once the hub says no lookup service is set up, stop asking for this form.
  const [suggestionsOff, setSuggestionsOff] = useState(false);
  const errorId = (key: string) => `${prefix}-error-${key}`;
  const fieldError = (key: string) =>
    problems[key] ? (
      <span id={errorId(key)} style={errorStyle}>
        {problems[key]}
      </span>
    ) : null;
  const field = (
    key: string,
    label: string,
    name: string,
    text: string,
    change: (text: string) => void,
    maxLength = 200,
  ) => (
    <label className="pos-field">
      <span>{label}</span>
      <input
        className="pos-input"
        type="text"
        value={text}
        maxLength={maxLength}
        aria-label={name}
        data-field={key}
        aria-invalid={problems[key] ? true : undefined}
        aria-describedby={problems[key] ? errorId(key) : undefined}
        style={problems[key] ? invalidStyle : undefined}
        onChange={(e) => {
          change(e.target.value);
        }}
      />
      {fieldError(key)}
    </label>
  );
  const setAddress = (id: string, patch: Partial<CustomerInput['addresses'][number]>) => {
    onChange({
      ...value,
      addresses: value.addresses.map((a) => (a.id === id ? { ...a, ...patch } : a)),
    });
  };
  const pick = (id: string, s: AddressSuggestion) => {
    const patch = {
      line1: s.line1,
      ...(s.city ? { city: s.city } : {}),
      ...(s.region ? { region: s.region } : {}),
      ...(s.postalCode ? { postalCode: s.postalCode } : {}),
    };
    const current = value.addresses.find((a) => a.id === id);
    // Wave 12: the suggestion's position draws a pin on the delivery map until the hub has
    // located the saved address. Kept in memory only; it is not part of the saved profile.
    if (current) rememberPickedPosition(id, { ...current, ...patch }, s.coordinates);
    setAddress(id, patch);
  };
  // A hand edit means the picked position may no longer be this address.
  const editAddress = (id: string, patch: Partial<CustomerInput['addresses'][number]>) => {
    forgetPickedPosition(id);
    setAddress(id, patch);
  };
  return (
    <fieldset className="pos-customer-editor" disabled={disabled}>
      <legend className="pos-muted">Customer profile</legend>
      {field('name', 'Customer name', 'Customer name', value.name, (name) => {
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
      {fieldError('phones')}
      {value.phones.map((phone, i) => (
        <fieldset className="pos-customer-card" key={phone.id}>
          <legend>Phone {i + 1}</legend>
          {/* V-3: no label box (owner, 2026-11-23). A stored label stays in the draft as it
              was loaded and is sent back unchanged; a new phone row starts with none. */}
          <PhoneField
            label={`Phone ${String(i + 1)}`}
            name={`Phone ${String(i + 1)}`}
            value={phone.number}
            fieldKey={phoneKey(phone.id)}
            error={problems[phoneKey(phone.id)]}
            errorId={errorId(phoneKey(phone.id))}
            enabled={!disabled && onUseCustomer !== undefined}
            lookup={lookup}
            excludeId={customerId}
            onChange={(number) => {
              onChange({
                ...value,
                phones: value.phones.map((p) => (p.id === phone.id ? { ...p, number } : p)),
              });
            }}
            onUse={(id) => {
              onUseCustomer?.(id);
            }}
          />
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
      <p className="pos-muted">
        A name and phone are enough to save. An address left empty is not saved. Entering an address
        does not confirm delivery to it.
      </p>
      {fieldError('addresses')}
      {value.addresses.map((address, i) => {
        const n = String(i + 1);
        return (
          <fieldset className="pos-customer-card" key={address.id}>
            <legend>Address {n}</legend>
            <div className="pos-customer-fields">
              {ADDRESS_FIELDS.map(([key, label, max]) => {
                const k = addressKey(address.id, key);
                if (key === 'line1')
                  return (
                    <StreetField
                      key={key}
                      label={label}
                      name={`Address ${n} ${label}`}
                      value={address.line1}
                      fieldKey={k}
                      error={problems[k]}
                      errorId={errorId(k)}
                      enabled={!suggestionsOff && !disabled}
                      suggest={suggest}
                      onNotConfigured={() => {
                        setSuggestionsOff(true);
                      }}
                      onChange={(line1) => {
                        editAddress(address.id, { line1 });
                      }}
                      onPick={(s) => {
                        pick(address.id, s);
                      }}
                    />
                  );
                return (
                  <div key={key}>
                    {field(
                      k,
                      label,
                      `Address ${n} ${label}`,
                      address[key],
                      (text) => {
                        editAddress(address.id, { [key]: text });
                      },
                      max,
                    )}
                  </div>
                );
              })}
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
                  setAddress(address.id, { instructions: e.target.value });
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
                      addresses: value.addresses.map((a) => ({
                        ...a,
                        primary: a.id === address.id,
                      })),
                    });
                  }}
                />
                Primary address {i + 1}
              </label>
              <Button
                variant="secondary"
                onClick={() => {
                  forgetPickedPosition(address.id);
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
        );
      })}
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
                city: prefill?.city ?? '',
                region: prefill?.region ?? '',
                postalCode: '',
                // Not shown: addresses are in the shop's own country.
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

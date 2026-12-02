import { useState } from 'react';
import {
  ChannelSchema,
  CouponTypeSchema,
  DayOfWeekSchema,
  FulfillmentTypeSchema,
  type MenuCoupon,
} from '@cassidys/contracts';
import { sizeKeysOf, slugId } from '../../model/document';
import {
  enumOptions,
  listOrUndefined,
  removeAt,
  replaceAt,
  setOpt,
  toOptions,
} from '../../model/edit';
import { rowDomId } from '../../model/issues';
import { enumLabel } from '../../model/labels';
import {
  AddButton,
  MoneyField,
  MultiPick,
  NumberField,
  PercentField,
  RowCard,
  SelectField,
  TextField,
  Toggle,
} from '../fields';
import type { SectionProps } from './types';

const TYPE_OPTIONS = enumOptions(CouponTypeSchema.options, enumLabel);
const CHANNEL_OPTIONS = enumOptions(ChannelSchema.options, enumLabel);
// Catering is not offered (Q-62). The type stays valid in the menu, so a coupon saved with it
// still shows it, pressed, until someone takes it off (`fulfillmentOptions`).
const FULFILLMENT_OPTIONS = enumOptions(
  FulfillmentTypeSchema.options.filter((t) => t !== 'CATERING'),
  enumLabel,
);
const fulfillmentOptions = (selected: readonly string[]) =>
  selected.includes('CATERING')
    ? [...FULFILLMENT_OPTIONS, { value: 'CATERING', label: enumLabel('CATERING') }]
    : FULFILLMENT_OPTIONS;
const DAY_OPTIONS = enumOptions(DayOfWeekSchema.options, (d) => d);

type Selector = MenuCoupon['appliesTo'];

export function CouponsSection({ doc, onChange, issues }: SectionProps) {
  const [justAdded, setJustAdded] = useState<string | undefined>(undefined);
  const itemOptions = toOptions(doc.items);
  const categoryOptions = toOptions(doc.categories);
  const sizeOptions = sizeKeysOf(doc).map((k) => ({ value: k, label: k }));
  const set = (i: number, next: MenuCoupon) => {
    onChange({ ...doc, coupons: replaceAt(doc.coupons, i, next) });
  };

  const selectorFields = (
    label: string,
    sel: Selector,
    update: (next: Selector) => void,
    hint: string,
  ) => (
    <div className="sub-card">
      <strong>{label}</strong>
      <p className="help">{hint}</p>
      <MultiPick
        label={`${label}: items`}
        options={itemOptions}
        selected={sel.itemIds}
        onChange={(ids) => {
          update({ ...sel, itemIds: ids });
        }}
      />
      <MultiPick
        label={`${label}: categories`}
        options={categoryOptions}
        selected={sel.categoryIds}
        onChange={(ids) => {
          update({ ...sel, categoryIds: ids });
        }}
      />
      <MultiPick
        label={`${label}: sizes`}
        options={sizeOptions}
        selected={sel.sizeKeys}
        onChange={(ids) => {
          update({ ...sel, sizeKeys: ids });
        }}
      />
    </div>
  );

  return (
    <div className="section">
      <h2>Coupons &amp; deals</h2>
      <p className="help">
        A coupon with a code is typed at the register or online. An automatic deal applies by itself
        when the cart qualifies. Stacking follows the policy in Pricing policies (Q-05).
      </p>
      {doc.coupons.map((coupon, i) => (
        <RowCard
          key={coupon.id}
          domId={rowDomId(`coupons.${i}`)}
          title={`${coupon.code} · ${coupon.description}`}
          subtitle={`${enumLabel(coupon.type)}${coupon.automatic ? ' · automatic' : ''}${coupon.active ? '' : ' · off'}`}
          issues={issues.forRow(`coupons.${i}`)}
          defaultOpen={coupon.id === justAdded}
          onRemove={() => {
            onChange({ ...doc, coupons: removeAt(doc.coupons, i) });
          }}
        >
          <div className="grid-3">
            <TextField
              label="Code (letters and numbers)"
              mono
              value={coupon.code}
              onChange={(v) => {
                set(i, { ...coupon, code: v.toUpperCase() });
              }}
            />
            <TextField
              label="Description (what the customer sees)"
              value={coupon.description}
              onChange={(v) => {
                set(i, { ...coupon, description: v });
              }}
            />
            <SelectField
              label="Type"
              value={coupon.type}
              options={TYPE_OPTIONS}
              onChange={(v) => {
                const parsed = CouponTypeSchema.safeParse(v);
                if (parsed.success) set(i, { ...coupon, type: parsed.data });
              }}
            />
          </div>

          <div className="grid-3">
            {coupon.type === 'PERCENT' && (
              <PercentField
                label="Percent off"
                bps={coupon.percentBps ?? 0}
                onChange={(bps) => {
                  set(i, { ...coupon, percentBps: bps });
                }}
              />
            )}
            {coupon.type === 'FIXED' && (
              <MoneyField
                label="Dollars off"
                cents={coupon.amountCents ?? 0}
                onChange={(c) => {
                  set(i, { ...coupon, amountCents: c ?? 0 });
                }}
              />
            )}
            {coupon.type === 'FIXED_PRICE_SET' && (
              <>
                <MoneyField
                  label="Set price"
                  cents={coupon.setPriceCents ?? 0}
                  onChange={(c) => {
                    set(i, { ...coupon, setPriceCents: c ?? 0 });
                  }}
                />
                <NumberField
                  label="Items per set"
                  value={coupon.setSize}
                  min={1}
                  onChange={(v) => {
                    set(i, { ...coupon, setSize: v ?? 1 });
                  }}
                />
              </>
            )}
            {coupon.type === 'FREE_ITEM' && (
              <SelectField
                label="Free item"
                value={coupon.freeItemId ?? ''}
                options={itemOptions}
                blankLabel="Pick the free item"
                onChange={(v) => {
                  set(i, setOpt(coupon, 'freeItemId', v === '' ? undefined : v));
                }}
              />
            )}
            {coupon.type === 'BOGO' && (
              <>
                <NumberField
                  label="Buy this many"
                  value={coupon.bogo?.buy ?? 1}
                  min={1}
                  onChange={(v) => {
                    set(i, {
                      ...coupon,
                      bogo: {
                        buy: v ?? 1,
                        get: coupon.bogo?.get ?? 1,
                        discountBps: coupon.bogo?.discountBps ?? 10_000,
                      },
                    });
                  }}
                />
                <NumberField
                  label="Get this many"
                  value={coupon.bogo?.get ?? 1}
                  min={1}
                  onChange={(v) => {
                    set(i, {
                      ...coupon,
                      bogo: {
                        buy: coupon.bogo?.buy ?? 1,
                        get: v ?? 1,
                        discountBps: coupon.bogo?.discountBps ?? 10_000,
                      },
                    });
                  }}
                />
                <PercentField
                  label="Off the ones you get (100 = free)"
                  bps={coupon.bogo?.discountBps ?? 10_000}
                  onChange={(bps) => {
                    set(i, {
                      ...coupon,
                      bogo: {
                        buy: coupon.bogo?.buy ?? 1,
                        get: coupon.bogo?.get ?? 1,
                        discountBps: bps,
                      },
                    });
                  }}
                />
              </>
            )}
            <MoneyField
              label="Minimum subtotal"
              cents={coupon.minSubtotalCents}
              onChange={(c) => {
                set(i, { ...coupon, minSubtotalCents: c ?? 0 });
              }}
            />
          </div>

          <div className="toggles">
            <Toggle
              label="Active"
              offLabel="Turned off"
              checked={coupon.active}
              onChange={(v) => {
                set(i, { ...coupon, active: v });
              }}
            />
            <Toggle
              label="Applies automatically"
              offLabel="Needs the code"
              checked={coupon.automatic}
              onChange={(v) => {
                set(i, { ...coupon, automatic: v });
              }}
            />
            <Toggle
              label="Stacks with an order coupon"
              offLabel="Does not stack"
              checked={coupon.stackable}
              onChange={(v) => {
                set(i, { ...coupon, stackable: v });
              }}
            />
            <Toggle
              label="First order only"
              offLabel="Any order"
              checked={coupon.firstOrderOnly}
              onChange={(v) => {
                set(i, { ...coupon, firstOrderOnly: v });
              }}
            />
          </div>

          {selectorFields(
            'Applies to',
            coupon.appliesTo,
            (next) => {
              set(i, { ...coupon, appliesTo: next });
            },
            'Nothing picked = the whole order.',
          )}
          {selectorFields(
            'Never applies to',
            coupon.excludes,
            (next) => {
              set(i, { ...coupon, excludes: next });
            },
            'Items or categories this deal skips.',
          )}

          <div className="grid-2">
            <MultiPick
              label="Channels (none = all)"
              options={CHANNEL_OPTIONS}
              selected={coupon.channels ?? []}
              onChange={(ids) => {
                set(
                  i,
                  setOpt(
                    coupon,
                    'channels',
                    listOrUndefined(ids as NonNullable<MenuCoupon['channels']>),
                  ),
                );
              }}
            />
            <MultiPick
              label="Order types (none = all)"
              options={fulfillmentOptions(coupon.fulfillmentTypes ?? [])}
              selected={coupon.fulfillmentTypes ?? []}
              onChange={(ids) => {
                set(
                  i,
                  setOpt(
                    coupon,
                    'fulfillmentTypes',
                    listOrUndefined(ids as NonNullable<MenuCoupon['fulfillmentTypes']>),
                  ),
                );
              }}
            />
            <MultiPick
              label="Days (none = every day)"
              options={DAY_OPTIONS}
              selected={coupon.days ?? []}
              onChange={(ids) => {
                set(
                  i,
                  setOpt(coupon, 'days', listOrUndefined(ids as NonNullable<MenuCoupon['days']>)),
                );
              }}
            />
            <div className="grid-2">
              <TextField
                label="From (HH:MM)"
                value={coupon.startTime ?? ''}
                placeholder="11:00"
                onChange={(v) => {
                  set(i, setOpt(coupon, 'startTime', v === '' ? undefined : v));
                }}
              />
              <TextField
                label="Until (HH:MM)"
                value={coupon.endTime ?? ''}
                placeholder="14:00"
                onChange={(v) => {
                  set(i, setOpt(coupon, 'endTime', v === '' ? undefined : v));
                }}
              />
              <TextField
                label="Start date (YYYY-MM-DD)"
                value={coupon.startDate ?? ''}
                onChange={(v) => {
                  set(i, setOpt(coupon, 'startDate', v === '' ? undefined : v));
                }}
              />
              <TextField
                label="End date (YYYY-MM-DD)"
                value={coupon.endDate ?? ''}
                onChange={(v) => {
                  set(i, setOpt(coupon, 'endDate', v === '' ? undefined : v));
                }}
              />
              <NumberField
                label="Maximum uses (blank = unlimited)"
                value={coupon.maxUses ?? null}
                min={1}
                allowBlank
                onChange={(v) => {
                  set(i, setOpt(coupon, 'maxUses', v ?? undefined));
                }}
              />
              <TextField
                label="Id"
                mono
                value={coupon.id}
                onChange={(v) => {
                  set(i, { ...coupon, id: v });
                }}
              />
            </div>
          </div>
        </RowCard>
      ))}
      <AddButton
        label="Add coupon or deal"
        onClick={() => {
          const id = slugId(
            'new coupon',
            doc.coupons.map((c) => c.id),
          );
          setJustAdded(id);
          onChange({
            ...doc,
            coupons: [
              ...doc.coupons,
              {
                id,
                code: id.toUpperCase().replace(/[^A-Z0-9_-]/g, ''),
                description: 'New deal',
                type: 'FIXED',
                amountCents: 0,
                setSize: 1,
                appliesTo: { itemIds: [], categoryIds: [], sizeKeys: [] },
                excludes: { itemIds: [], categoryIds: [], sizeKeys: [] },
                minSubtotalCents: 0,
                automatic: false,
                stackable: false,
                firstOrderOnly: false,
                active: true,
              },
            ],
          });
        }}
      />
    </div>
  );
}

import { PortionSchema, SectionStyleSchema, type MenuPolicies } from '@cassidys/contracts';
import { enumOptions } from '../../model/edit';
import { rowDomId } from '../../model/issues';
import { enumLabel } from '../../model/labels';
import {
  MoneyField,
  MultiPick,
  NumberField,
  PercentField,
  RowIssues,
  SelectField,
} from '../fields';
import type { SectionProps } from './types';

const PORTION_OPTIONS = enumOptions(PortionSchema.options, (p) => p);
const SPLIT_OPTIONS = enumOptions(
  ['MAX_SECTION', 'HIGHER_HALF', 'AVERAGE', 'SUM_OF_HALVES'],
  enumLabel,
);
const PARTIAL_OPTIONS = enumOptions(['FLAT_HALF', 'BY_FRACTION'], enumLabel);
const STYLE_OPTIONS = enumOptions(SectionStyleSchema.options, enumLabel);
const LIGHT_OPTIONS = enumOptions(['SAME_AS_NORMAL', 'FREE'], enumLabel);
const SUB_LOWER_OPTIONS = enumOptions(['FREE', 'FULL_PRICE'], enumLabel);
const SUB_HIGHER_OPTIONS = enumOptions(
  ['CHARGE_DIFFERENCE', 'FULL_PRICE', 'NOT_ALLOWED'],
  enumLabel,
);
const STACK_OPTIONS = enumOptions(['ONE_ORDER_COUPON_PLUS_LINE_DEALS', 'NONE', 'ANY'], enumLabel);

function pick<T extends string>(allowed: readonly T[], value: string, fallback: T): T {
  return (allowed as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** The owner-dependent pricing rules (BLUEPRINT §9.3–9.8). Each carries its open question number. */
export function PoliciesSection({ doc, onChange, issues }: SectionProps) {
  const p = doc.policies;
  const set = (patch: Partial<MenuPolicies>) => {
    onChange({ ...doc, policies: { ...p, ...patch } });
  };
  return (
    <div className="section" id={rowDomId('policies')}>
      <h2>Pricing policies</h2>
      <p className="help">
        These answer the open questions in <code>docs/OPEN_QUESTIONS.md</code>. Until the owner
        confirms one, the value shown is the placeholder default.
      </p>
      <RowIssues issues={issues.forRow('policies')} />

      <h3>Half toppings (Q-02)</h3>
      <div className="grid-3">
        <NumberField
          label="Half-topping price: numerator"
          value={p.halfPortionFactor.numerator}
          min={0}
          hint="A topping on half the pizza costs topping price × numerator ÷ denominator."
          onChange={(v) => {
            set({ halfPortionFactor: { ...p.halfPortionFactor, numerator: v ?? 0 } });
          }}
        />
        <NumberField
          label="Half-topping price: denominator"
          value={p.halfPortionFactor.denominator}
          min={1}
          onChange={(v) => {
            set({ halfPortionFactor: { ...p.halfPortionFactor, denominator: v ?? 1 } });
          }}
        />
      </div>
      <MultiPick
        label="Portions the pizza builder offers"
        options={PORTION_OPTIONS}
        selected={p.portionModes}
        onChange={(ids) => {
          set({
            portionModes: ids.filter(
              (id): id is MenuPolicies['portionModes'][number] =>
                PortionSchema.safeParse(id).success,
            ),
          });
        }}
        hint="WHOLE, LEFT and RIGHT are the usual three. Q1–Q4 are quarters, T1–T3 thirds."
      />

      <h3>Split pizzas: halves, thirds, quarters (Q-02, Q-03)</h3>
      <MultiPick
        label="Split styles offered"
        options={STYLE_OPTIONS}
        selected={p.sectionStyles}
        onChange={(ids) => {
          set({
            sectionStyles: ids.filter(
              (id): id is MenuPolicies['sectionStyles'][number] =>
                SectionStyleSchema.safeParse(id).success,
            ),
          });
        }}
        hint="A pizza uses one style; Personal sizes can refuse splitting on the size itself."
      />
      <SelectField
        label="A split pizza's price is"
        value={p.splitPricing}
        options={SPLIT_OPTIONS}
        onChange={(v) => {
          set({
            splitPricing: pick(
              ['MAX_SECTION', 'HIGHER_HALF', 'AVERAGE', 'SUM_OF_HALVES'],
              v,
              'MAX_SECTION',
            ),
          });
        }}
      />
      <SelectField
        label="A topping on one section costs"
        value={p.partialToppingPricing}
        options={PARTIAL_OPTIONS}
        onChange={(v) => {
          set({ partialToppingPricing: pick(['FLAT_HALF', 'BY_FRACTION'], v, 'FLAT_HALF') });
        }}
      />

      <h3>Extra, double, light and specialty swaps (Q-04)</h3>
      <div className="grid-3">
        <NumberField
          label='"Extra" counts as this many toppings'
          value={p.extraCountsAsToppings}
          min={1}
          onChange={(v) => {
            set({ extraCountsAsToppings: v ?? 1 });
          }}
        />
        <NumberField
          label='"Double" counts as this many toppings'
          value={p.doubleCountsAsToppings}
          min={1}
          onChange={(v) => {
            set({ doubleCountsAsToppings: v ?? 2 });
          }}
        />
        <SelectField
          label='"Light" topping costs'
          value={p.lightPricing}
          options={LIGHT_OPTIONS}
          onChange={(v) => {
            set({ lightPricing: pick(['SAME_AS_NORMAL', 'FREE'], v, 'SAME_AS_NORMAL') });
          }}
        />
        <MoneyField
          label="Credit when a specialty topping is removed"
          cents={p.removalCreditCents}
          hint="Usually $0.00: taking the mushrooms off a Combination does not make it cheaper."
          onChange={(c) => {
            set({ removalCreditCents: c ?? 0 });
          }}
        />
        <SelectField
          label="Swap an included topping for one of the same or lower tier"
          value={p.substitutionEqualOrLowerTier}
          options={SUB_LOWER_OPTIONS}
          onChange={(v) => {
            set({ substitutionEqualOrLowerTier: pick(['FREE', 'FULL_PRICE'], v, 'FREE') });
          }}
        />
        <SelectField
          label="Swap for a higher-tier topping"
          value={p.substitutionHigherTier}
          options={SUB_HIGHER_OPTIONS}
          onChange={(v) => {
            set({
              substitutionHigherTier: pick(
                ['CHARGE_DIFFERENCE', 'FULL_PRICE', 'NOT_ALLOWED'],
                v,
                'FULL_PRICE',
              ),
            });
          }}
        />
      </div>

      <h3>Coupons (Q-05)</h3>
      <SelectField
        label="Coupon stacking"
        value={p.couponStacking}
        options={STACK_OPTIONS}
        onChange={(v) => {
          set({
            couponStacking: pick(
              ['ONE_ORDER_COUPON_PLUS_LINE_DEALS', 'NONE', 'ANY'],
              v,
              'ONE_ORDER_COUPON_PLUS_LINE_DEALS',
            ),
          });
        }}
      />

      <h3>Manager approval for discounts (Q-07)</h3>
      <div className="grid-3">
        <PercentField
          label="Manager PIN needed for a manual discount over"
          bps={p.managerDiscountThreshold.percentBps}
          onChange={(bps) => {
            set({ managerDiscountThreshold: { ...p.managerDiscountThreshold, percentBps: bps } });
          }}
        />
        <MoneyField
          label="…or over this amount"
          cents={p.managerDiscountThreshold.amountCents}
          onChange={(c) => {
            set({
              managerDiscountThreshold: { ...p.managerDiscountThreshold, amountCents: c ?? 0 },
            });
          }}
        />
        <PercentField
          label="Service fee (Q-17)"
          bps={p.serviceFeeBps}
          hint="0 unless the owner adds a surcharge."
          onChange={(bps) => {
            set({ serviceFeeBps: bps });
          }}
        />
      </div>

      <h3>Delivery fee tax (Q-06)</h3>
      <SelectField
        label="Is the delivery fee taxable?"
        value={doc.delivery.feeTaxable ? 'yes' : 'no'}
        options={[
          { value: 'no', label: 'No' },
          { value: 'yes', label: 'Yes' },
        ]}
        onChange={(v) => {
          onChange({ ...doc, delivery: { ...doc.delivery, feeTaxable: v === 'yes' } });
        }}
      />
    </div>
  );
}

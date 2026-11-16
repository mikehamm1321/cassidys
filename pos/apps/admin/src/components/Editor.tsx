import { useCallback, useRef, useState } from 'react';
import type { MenuDocument } from '@cassidys/contracts';
import { SECTION_LABELS, type EditorSection, type IssueIndex } from '../model/issues';
import { useUnsavedWork } from '../state/unsaved';
import { CategoriesSection } from './sections/CategoriesSection';
import { CombosSection } from './sections/CombosSection';
import { CouponsSection } from './sections/CouponsSection';
import { DeliveryAreaSection } from './sections/DeliveryAreaSection';
import { DetailsSection } from './sections/DetailsSection';
import { ItemsSection } from './sections/ItemsSection';
import { ModifierGroupsSection } from './sections/ModifierGroupsSection';
import { ModifiersSection } from './sections/ModifiersSection';
import { PoliciesSection } from './sections/PoliciesSection';
import { ReadOnlySection } from './sections/ReadOnlySection';
import { RecipesSection } from './sections/RecipesSection';

export const SECTIONS: EditorSection[] = [
  'categories',
  'items',
  'recipes',
  'modifierGroups',
  'modifiers',
  'combos',
  'coupons',
  'policies',
  'taxCategories',
  'details',
  'priceRules',
  'hours',
  'delivery',
];

interface EditorProps {
  doc: MenuDocument;
  onChange: (next: MenuDocument) => void;
  issues: IssueIndex;
  section: EditorSection;
  onSectionChange: (section: EditorSection) => void;
  /** Viewing a published version: every control is disabled. */
  readOnly?: boolean;
}

/** Left navigation of sections plus the active section's editor. */
export function Editor(props: EditorProps) {
  const { doc, onChange, issues, section, onSectionChange, readOnly = false } = props;
  const sectionProps = { doc, onChange, issues };
  // Wave 15: the recipe open in Recipes ("Edit amounts" on an item opens its one), and the
  // question Recipes asks before the editor leaves it with unsaved amounts.
  const [recipeKey, setRecipeKey] = useState<string | undefined>();
  const leaveGuard = useRef<(() => boolean) | undefined>(undefined);
  // Recipes sets a guard only while it has unsaved amounts: the shell's side menu, Sign out
  // and closing the page ask about them through the shared question (useUnsavedChanges).
  const [recipeUnsaved, setRecipeUnsaved] = useState(false);
  const registerLeaveGuard = useCallback((guard: (() => boolean) | undefined) => {
    leaveGuard.current = guard;
    setRecipeUnsaved(guard !== undefined);
  }, []);
  const recipeItem =
    recipeKey === undefined ? undefined : doc.items.find((i) => i.id === recipeKey)?.name;
  useUnsavedWork(
    recipeUnsaved && !readOnly
      ? recipeItem === undefined
        ? 'the recipe amounts'
        : `the amounts for ${recipeItem}`
      : undefined,
  );
  const go = (next: EditorSection) => {
    if (next !== section && leaveGuard.current !== undefined && !leaveGuard.current()) return;
    onSectionChange(next);
  };
  const counts: Record<string, number> = {
    categories: doc.categories.length,
    items: doc.items.length,
    modifierGroups: doc.modifierGroups.length,
    modifiers: doc.modifiers.length,
    combos: doc.combos.length,
    coupons: doc.coupons.length,
    taxCategories: doc.taxCategories.length,
    priceRules: doc.priceRules.length,
    delivery: doc.delivery.zones.length,
  };

  let body: React.JSX.Element;
  switch (section) {
    case 'details':
    case 'taxCategories':
      body = <DetailsSection {...sectionProps} />;
      break;
    case 'categories':
      body = <CategoriesSection {...sectionProps} />;
      break;
    case 'items':
      body = (
        <ItemsSection
          {...sectionProps}
          onEditAmounts={(itemId) => {
            setRecipeKey(itemId);
            go('recipes');
          }}
        />
      );
      break;
    case 'recipes':
      body = (
        <RecipesSection
          doc={doc}
          recipeKey={recipeKey}
          onRecipeKeyChange={setRecipeKey}
          registerLeaveGuard={registerLeaveGuard}
          readOnly={readOnly}
        />
      );
      break;
    case 'modifierGroups':
      body = <ModifierGroupsSection {...sectionProps} />;
      break;
    case 'modifiers':
      body = <ModifiersSection {...sectionProps} />;
      break;
    case 'combos':
      body = <CombosSection {...sectionProps} />;
      break;
    case 'coupons':
      body = <CouponsSection {...sectionProps} />;
      break;
    case 'policies':
      body = <PoliciesSection {...sectionProps} />;
      break;
    case 'priceRules':
      body = (
        <ReadOnlySection
          {...sectionProps}
          field="priceRules"
          title="Time-based prices"
          explanation="Lunch specials and day-of-week prices. An editor for these comes later; shown as data for now."
        />
      );
      break;
    case 'hours':
      body = (
        <ReadOnlySection
          {...sectionProps}
          field="hours"
          title="Store hours"
          explanation="Opening hours by day (24-hour clock). An hours editor comes with Settings; shown as data for now."
        />
      );
      break;
    case 'delivery':
      // Wave 11: the owner sets a radius around the shop; other zones show as stored data.
      body = <DeliveryAreaSection {...sectionProps} />;
      break;
  }

  return (
    <div className="editor">
      <nav className="section-nav" aria-label="Menu sections">
        {SECTIONS.map((s) => {
          const problems = issues.countFor(s);
          const count = counts[s];
          return (
            <button
              key={s}
              type="button"
              className={`section-link${s === section ? ' section-link-active' : ''}`}
              aria-current={s === section ? 'page' : undefined}
              onClick={() => {
                go(s);
              }}
            >
              <span>{SECTION_LABELS[s]}</span>
              {count !== undefined && <span className="count">{count}</span>}
              {problems > 0 && <span className="badge badge-error">{problems}</span>}
            </button>
          );
        })}
      </nav>
      <fieldset className={`section-panel${readOnly ? ' readonly' : ''}`} disabled={readOnly}>
        {body}
      </fieldset>
    </div>
  );
}

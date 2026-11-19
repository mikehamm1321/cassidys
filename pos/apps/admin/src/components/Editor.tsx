import { useState } from 'react';
import type { MenuDocument } from '@cassidys/contracts';
import type { IdHistory } from '../model/document';
import { SECTION_LABELS, type EditorSection, type IssueIndex } from '../model/issues';
import { useUnsavedChanges } from '../state/unsaved';
import { EditorReadOnly } from './fields';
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
import { RECIPE_WORK, RecipesSection } from './sections/RecipesSection';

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
  /**
   * Looking, not changing (no MENU_EDIT, or a published version): sections and rows still
   * open, every editing control is disabled, Add and Remove are not offered.
   */
  readOnly?: boolean;
  /** Showing a published version (Versions tab): recipe amounts are not part of it. */
  version?: boolean;
  /** Item and size ids on the live menu or used before (audit A9-02). */
  ids?: IdHistory;
}

/**
 * Sections made of rows that open (and a search): read only, they stay usable so a person can
 * look inside a row, and each row disables what is in it (RowCard). The others are one flat
 * form with nothing to open, disabled as a whole.
 */
const BROWSABLE = new Set<EditorSection>([
  'categories',
  'items',
  'recipes',
  'modifierGroups',
  'modifiers',
  'combos',
  'coupons',
  'details',
  'taxCategories',
]);

/** Left navigation of sections plus the active section's editor. */
export function Editor(props: EditorProps) {
  const { doc, onChange, issues, section, onSectionChange, readOnly = false } = props;
  const version = props.version === true;
  const sectionProps = { doc, onChange, issues };
  const unsaved = useUnsavedChanges();
  // Wave 15: the recipe open in Recipes ("Edit amounts" on an item opens its one).
  const [recipeKey, setRecipeKey] = useState<string | undefined>();
  // Recipes registers its unsaved amounts (RECIPE_WORK) with the shared question, so the
  // side menu, Sign out, closing the page and another section here all ask the same way.
  const go = (next: EditorSection) => {
    if (next === section) return;
    unsaved.leave(RECIPE_WORK, () => {
      onSectionChange(next);
    });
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
          {...(props.ids === undefined ? {} : { ids: props.ids })}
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
          readOnly={readOnly}
          version={version}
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
      <EditorReadOnly value={readOnly}>
        <fieldset
          className={`section-panel${readOnly ? ' readonly' : ''}`}
          disabled={readOnly && !BROWSABLE.has(section)}
        >
          {body}
        </fieldset>
      </EditorReadOnly>
    </div>
  );
}

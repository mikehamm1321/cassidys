import { rowDomId } from '../../model/issues';
import { RowIssues } from '../fields';
import type { SectionProps } from './types';

interface Props extends SectionProps {
  field: 'hours' | 'delivery' | 'priceRules';
  title: string;
  explanation: string;
}

/** Parts of the document that get their own editor later (zones in M5, hours and time-based prices after). Shown as JSON so nothing is hidden. */
export function ReadOnlySection({ doc, field, title, explanation, issues }: Props) {
  return (
    <div className="section" id={rowDomId(field)}>
      <h2>{title}</h2>
      <p className="help">{explanation}</p>
      <RowIssues
        issues={issues.all
          .filter((i) => i.path.startsWith(field))
          .map((i) => ({ ...i, path: i.path.slice(field.length + 1) }))}
      />
      <pre className="json">{JSON.stringify(doc[field], null, 2)}</pre>
    </div>
  );
}

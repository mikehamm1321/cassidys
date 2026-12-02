import type { MenuDocument } from '@cassidys/contracts';
import type { IssueIndex } from '../../model/issues';

export interface SectionProps {
  doc: MenuDocument;
  onChange: (next: MenuDocument) => void;
  issues: IssueIndex;
}

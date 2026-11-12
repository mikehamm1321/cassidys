import { Button, Sheet } from '@cassidys/ui';
import { TypeChoices, type OrderTypeChoice } from '../../orderType/TypeChoices';

export interface FinishOrderSheetProps {
  busy: boolean;
  /** What happens after: "Send to kitchen" or "Send & pay". */
  then: string;
  onChoose: (choice: OrderTypeChoice) => void;
  onClose: () => void;
}

/** Q-67: the order type is asked when the order is finished, with the same four keys. */
export function FinishOrderSheet({ busy, then, onChoose, onClose }: FinishOrderSheetProps) {
  return (
    <Sheet
      open
      title="Finish order"
      size="md"
      onClose={onClose}
      actions={
        <Button disabled={busy} onClick={onClose}>
          Back to the order
        </Button>
      }
    >
      <p className="pos-muted">Pickup, delivery or dine-in? Then {then.toLowerCase()}.</p>
      <TypeChoices disabled={busy} keys="dialog" label="Order type" onChoose={onChoose} />
    </Sheet>
  );
}

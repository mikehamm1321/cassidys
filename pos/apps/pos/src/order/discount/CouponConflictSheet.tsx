import { Button, Sheet } from '@cassidys/ui';

export interface CouponConflictSheetProps {
  /** The coupon's name from the menu. */
  label: string;
  busy: boolean;
  onRemoveAndChange: () => void;
  onKeep: () => void;
}

/**
 * The change takes away what a coupon needs (wave 20): one clear choice, take the coupon off
 * and make the change, or keep the order as it is. The hub prices whatever is chosen.
 */
export function CouponConflictSheet({
  label,
  busy,
  onRemoveAndChange,
  onKeep,
}: CouponConflictSheetProps) {
  return (
    <Sheet
      open
      onClose={onKeep}
      title="The discount no longer fits"
      actions={
        <>
          <Button variant="secondary" size="lg" disabled={busy} onClick={onKeep}>
            Keep the order as it is
          </Button>
          <Button size="lg" loading={busy} onClick={onRemoveAndChange}>
            Remove the {label} discount and make the change
          </Button>
        </>
      }
    >
      <p className="pos-sheet-note">
        {label} needs the item you are changing. Nothing has changed yet.
      </p>
    </Sheet>
  );
}

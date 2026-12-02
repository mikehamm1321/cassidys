import { Button } from '@cassidys/ui';
import { belowWords } from './layout';

/** Fixed strip at the bottom edge: tickets are off the screen. Tap to bring the next row up. */
export function MoreBelow({ count, onPress }: { count: number; onPress: () => void }) {
  if (count <= 0) return null;
  return (
    <div className="kds-below">
      <Button variant="primary" onClick={onPress}>
        {`▼ ${belowWords(count)}`}
      </Button>
    </div>
  );
}

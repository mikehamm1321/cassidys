import type { CSSProperties, ReactNode } from 'react';
import { cx, targetClass } from '../internal/cx';
import type { TargetSize } from '../tokens/tokens';
import './tile.css';

export type BadgeTone = 'neutral' | 'accent' | 'danger';

export interface TileProps {
  label: string;
  /** A picture above the label (an icon or photo); decorative: the label names the tile. */
  icon?: ReactNode;
  /** Second line: price, size, count. Never computed here; the caller formats it. */
  detail?: string | undefined;
  /** Corner badge: a count, or "86" for sold out. */
  badge?: string | number | undefined;
  badgeTone?: BadgeTone | undefined;
  /** Spoken version of the badge, e.g. "sold out" for "86". */
  badgeLabel?: string | undefined;
  /** Toggle state. Leave undefined for tiles that are not toggles (plain actions). */
  selected?: boolean | undefined;
  /** Out of stock / unavailable look; the tile cannot be pressed. */
  disabled?: boolean | undefined;
  /** Category colour, drawn as a stripe. Any CSS colour. */
  color?: string | undefined;
  size?: TargetSize | undefined;
  onPress?: (() => void) | undefined;
  id?: string | undefined;
  'aria-label'?: string | undefined;
  className?: string | undefined;
}

/** One cell of the order-screen grid: a real button with a selected state and a corner badge. */
export function Tile({
  label,
  icon,
  detail,
  badge,
  badgeTone = 'neutral',
  badgeLabel,
  selected,
  disabled = false,
  color,
  size = 'md',
  onPress,
  id,
  'aria-label': ariaLabel,
  className,
}: TileProps) {
  const style = color === undefined ? undefined : ({ '--ui-tile-color': color } as CSSProperties);
  return (
    <button
      type="button"
      id={id}
      className={cx(
        'ui-tile',
        targetClass(size),
        `ui-tile-${size}`,
        selected === true && 'ui-tile-selected',
        disabled && 'ui-tile-disabled',
        color !== undefined && 'ui-tile-colored',
        badge !== undefined && 'ui-tile-badged',
        icon !== undefined && 'ui-tile-pictured',
        className,
      )}
      style={style}
      aria-pressed={selected}
      aria-label={ariaLabel}
      disabled={disabled}
      onClick={() => {
        onPress?.();
      }}
    >
      {icon !== undefined && (
        <span className="ui-tile-icon" aria-hidden="true">
          {icon}
        </span>
      )}
      <span className="ui-tile-label">{label}</span>
      {detail !== undefined && <span className="ui-tile-detail">{detail}</span>}
      {badge !== undefined && (
        <span className={`ui-tile-badge ui-tile-badge-${badgeTone}`}>
          <span aria-hidden={badgeLabel === undefined ? undefined : 'true'}>{badge}</span>
          {badgeLabel !== undefined && <span className="ui-sr-only">{badgeLabel}</span>}
        </span>
      )}
    </button>
  );
}

export interface TileGridProps {
  children: ReactNode;
  /** Accessible name for the group, e.g. "Categories". */
  label?: string | undefined;
  /** Tiles wrap to fit; each is at least this wide (px). Default 128. */
  minTileWidth?: number | undefined;
  /** Fixed column count instead of auto-fill. */
  columns?: number | undefined;
  className?: string | undefined;
}

/** Responsive grid of tiles with the 8 px gap from the tokens. */
export function TileGrid({
  children,
  label,
  minTileWidth = 128,
  columns,
  className,
}: TileGridProps) {
  const style = {
    '--ui-tile-min': `${minTileWidth}px`,
    ...(columns === undefined ? {} : { gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }),
  } as CSSProperties;
  return (
    <div role="group" aria-label={label} className={cx('ui-tile-grid', className)} style={style}>
      {children}
    </div>
  );
}

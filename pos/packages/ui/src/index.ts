/**
 * @cassidys/ui — shared touch-first React components (BLUEPRINT §13.1, M3-T05).
 * Plain CSS with custom properties; every interactive element is at least 56 px.
 */
import './tokens/tokens.css';

export const PACKAGE_NAME = '@cassidys/ui' as const;

export {
  touch,
  space,
  radius,
  typeScale,
  fonts,
  lightColors,
  darkColors,
  cssVariables,
  darkCssVariables,
  cssVar,
  TARGET_CLASS,
} from './tokens/tokens';
export type { ColorRole, TargetSize } from './tokens/tokens';

export { Button } from './button/Button';
export type { ButtonProps, ButtonSize, ButtonVariant } from './button/Button';

export { Tile, TileGrid } from './tile/Tile';
export type { BadgeTone, TileGridProps, TileProps } from './tile/Tile';
export { PagedGrid, pageLayout } from './tile/PagedGrid';
export type { PagedGridProps, PageSlice } from './tile/PagedGrid';

export { PinPad } from './pinpad/PinPad';
export type { PinPadProps } from './pinpad/PinPad';

export { Numpad, appendDigit, removeLastDigit } from './numpad/Numpad';
export type { AppendDigitOptions, NumpadProps, QuickButton } from './numpad/Numpad';

export { ToastProvider, ToastCard, useToast, DEFAULT_TOAST_DURATION_MS } from './toast/Toast';
export type {
  ToastAction,
  ToastApi,
  ToastCardProps,
  ToastCorner,
  ToastKind,
  ToastOptions,
  ToastProviderProps,
  ToastRecord,
} from './toast/Toast';

export { StatusHeader, StatusLight, STATUS_TEXT } from './status/StatusHeader';
export type { StatusHeaderProps, StatusLightProps, StatusState } from './status/StatusHeader';

export { ErrorBoundary } from './error/ErrorBoundary';
export type { ErrorBoundaryProps } from './error/ErrorBoundary';

export { VersionTag, loadHubVersion } from './version/VersionTag';
export type { VersionTagProps } from './version/VersionTag';

export { Sheet } from './sheet/Sheet';
export type { SheetProps, SheetSide, SheetSize } from './sheet/Sheet';
export { CashWorkspace } from './cash/CashWorkspace';
export type { CashAdapter, CashWorkspaceProps } from './cash/CashWorkspace';
export type { CashScope, SavedCashAction } from './cash/pending';

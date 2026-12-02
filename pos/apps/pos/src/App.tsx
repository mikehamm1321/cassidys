import { ToastProvider } from '@cassidys/ui';
import type { OutboxStore } from './outbox/types';
import { Shell } from './shell/Shell';
import './styles.css';
import './look.css';

export interface AppProps {
  /** The terminal outbox; the shell opens IndexedDB when none is given (tests pass a memory one). */
  outbox?: OutboxStore | undefined;
}

/** Root of the employee POS: the touch kit's toast stack around the shell (M3-T06). */
export function App({ outbox }: AppProps = {}) {
  return (
    <ToastProvider corner="top-right">
      <Shell outbox={outbox} />
    </ToastProvider>
  );
}

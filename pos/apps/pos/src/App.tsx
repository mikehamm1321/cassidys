import { ToastProvider } from '@cassidys/ui';
import { Shell } from './shell/Shell';
import './styles.css';

/** Root of the employee POS: the touch kit's toast stack around the shell (M3-T06). */
export function App() {
  return (
    <ToastProvider corner="top-right">
      <Shell />
    </ToastProvider>
  );
}

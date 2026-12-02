import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from '@cassidys/ui/error-boundary';
import { App } from './App';
import { supportReporter } from './support';
const root = document.getElementById('root');
if (root === null) throw new Error('index.html is missing root');
// Support S0: report crashes, errors and freezes to the hub; check in every 30 seconds.
supportReporter.start();
createRoot(root).render(
  <ErrorBoundary
    screen="the kitchen screen"
    reassurance="No ticket is lost: they are kept on the hub."
    onError={(error, stack) => {
      console.error('screen crashed', error, stack);
      supportReporter.crash(error, stack);
    }}
  >
    <App />
  </ErrorBoundary>,
);

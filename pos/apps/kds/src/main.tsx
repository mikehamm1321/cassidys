import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from '@cassidys/ui/error-boundary';
import { App } from './App';
const root = document.getElementById('root');
if (root === null) throw new Error('index.html is missing root');
createRoot(root).render(
  <ErrorBoundary
    screen="the kitchen screen"
    reassurance="No ticket is lost: they are kept on the hub."
    onError={(error, stack) => {
      console.error('screen crashed', error, stack);
    }}
  >
    <App />
  </ErrorBoundary>,
);

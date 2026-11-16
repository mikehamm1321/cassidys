import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from '@cassidys/ui/error-boundary';
import { App } from './App';
const root = document.getElementById('root');
if (!root) throw new Error('index.html is missing root');
createRoot(root).render(
  <ErrorBoundary
    screen="the driver page"
    reassurance="Your run is kept on the hub."
    onError={(error, stack) => {
      console.error('screen crashed', error, stack);
    }}
  >
    <App />
  </ErrorBoundary>,
);

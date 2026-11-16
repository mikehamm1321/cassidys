import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from '@cassidys/ui/error-boundary';
import { App } from './App';
import './styles.css';

const root = document.getElementById('root');
if (root === null) throw new Error('Missing #root');
createRoot(root).render(
  <StrictMode>
    <ErrorBoundary
      screen="this page"
      reassurance="Your order has not been sent unless you saw a confirmation."
      help="If it keeps happening, please call the shop."
      onError={(error, stack) => {
        console.error('screen crashed', error, stack);
      }}
    >
      <App />
    </ErrorBoundary>
  </StrictMode>,
);

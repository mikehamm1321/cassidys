import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from '@cassidys/ui/error-boundary';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './App';
import { supportReporter } from './support';
import { browserEnv, registerServiceWorker } from './sw/register';

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } },
});

const root = document.getElementById('root');
if (root === null) throw new Error('index.html is missing <div id="root">');

// Support S0: report crashes, errors and freezes to the hub; check in every 30 seconds.
supportReporter.start();
createRoot(root).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ErrorBoundary
        screen="the order screen"
        reassurance="The order you were taking is kept on this terminal."
        onError={(error, stack) => {
          console.error('screen crashed', error, stack);
          supportReporter.crash(error, stack);
        }}
      >
        <App />
      </ErrorBoundary>
    </QueryClientProvider>
  </StrictMode>,
);

// Backlog 3: lets the POS open with the hub down. After the first render; failure is harmless.
try {
  registerServiceWorker(browserEnv());
} catch {
  // Some browsers throw on reading navigator.serviceWorker: no worker, nothing else changes.
}

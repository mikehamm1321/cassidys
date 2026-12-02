import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { ErrorBoundary } from '@cassidys/ui/error-boundary';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { App } from './components/App';
import { supportReporter } from './support';
// The typeface is bundled (OFL, Public Sans): the hub serves it, no font from another site.
import '@fontsource-variable/public-sans/wght.css';
import './tokens.css';
import './styles.css';
import './dashboard.css';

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
        screen="the back office"
        reassurance="Everything you saved is kept."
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

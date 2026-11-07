import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { Gallery } from './Gallery';

const root = document.getElementById('root');
if (root === null) throw new Error('gallery: #root is missing from index.html');
createRoot(root).render(
  <StrictMode>
    <Gallery />
  </StrictMode>,
);

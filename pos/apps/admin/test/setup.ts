import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

// jsdom has no layout, so scrollIntoView is missing; the editor calls it after a 422.
Element.prototype.scrollIntoView = () => undefined;

afterEach(() => {
  cleanup();
});

import { afterEach, beforeEach } from 'vitest';
import { cleanup } from '@testing-library/react';

// jsdom has no layout, so scrollIntoView is missing; the editor calls it after a 422.
Element.prototype.scrollIntoView = () => undefined;

// Most tests start already paired and signed in; the sign-in tests clear these.
beforeEach(() => {
  localStorage.setItem('cassidys.admin.deviceToken', 'dev-device');
  sessionStorage.setItem('cassidys.admin.staffToken', 'dev-staff');
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
});

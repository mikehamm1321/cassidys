import { afterEach, beforeEach } from 'vitest';
import { cleanup, configure } from '@testing-library/react';

// How long findBy and waitFor keep looking. The default second is enough on a developer's
// PC and too short on a loaded one (GitHub's two-core check failed on a first render that
// took longer). A passing test is no slower; a failing one waits longer before it says so.
configure({ asyncUtilTimeout: 5000 });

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

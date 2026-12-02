import { afterEach } from 'vitest';
import { cleanup, configure } from '@testing-library/react';

// How long findBy and waitFor keep looking. The default second is enough on a developer's
// PC and too short on a loaded one (GitHub's two-core check failed on a first render that
// took longer). A passing test is no slower; a failing one waits longer before it says so.
configure({ asyncUtilTimeout: 5000 });

afterEach(() => {
  cleanup();
});

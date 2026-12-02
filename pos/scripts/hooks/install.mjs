// Points git at this folder's hooks (run by `pnpm install`, the `prepare` script). The path is
// from the repo's top, so it works when the POS is its own repo and when it is pos/ inside
// mikehamm1321/cassidys (since Dec 2, 2026). Outside a git checkout it does nothing.
import { execFileSync } from 'node:child_process';

try {
  const prefix = execFileSync('git', ['rev-parse', '--show-prefix'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['config', 'core.hooksPath', `${prefix}scripts/hooks`]);
} catch {
  // Not a git checkout (a release folder copied without .git): no hooks to install.
}

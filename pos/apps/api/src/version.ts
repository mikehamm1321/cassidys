import { execFileSync } from 'node:child_process';

/**
 * Which build is this hub? Every screen shows it, so "what version are you on?" has an
 * answer on the phone with the shop (quality review, 2026-11-15: it was always 0.0.1).
 *
 * An explicit APP_VERSION wins. Otherwise the release folder is a git checkout (the
 * installer and upgrade script work that way), so the version is what git calls this commit:
 * a tag when the release was tagged (`v1.4.0`), else the short commit (`e84ea54`), with
 * `-dirty` when files were changed by hand on the hub. With neither, the fallback.
 */
export const FALLBACK_VERSION = '0.0.1';

export function resolveVersion(
  explicit: string | undefined,
  describe: () => string | undefined,
): string {
  const given = explicit?.trim();
  if (given !== undefined && given !== '' && given !== FALLBACK_VERSION) return clean(given);
  let described: string | undefined;
  try {
    described = describe()?.trim();
  } catch {
    described = undefined;
  }
  return described !== undefined && described !== '' ? clean(described) : FALLBACK_VERSION;
}

/** A version is shown on screens and sent in a header-safe field: short, plain characters only. */
function clean(value: string): string {
  const safe = value.replace(/[^0-9A-Za-z._+-]/g, '').slice(0, 40);
  return safe === '' ? FALLBACK_VERSION : safe;
}

/** `git describe` in `cwd`; undefined when git or the checkout is not there. Never throws. */
export function gitDescribe(cwd: string): string | undefined {
  try {
    return execFileSync('git', ['describe', '--tags', '--always', '--dirty'], {
      cwd,
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return undefined;
  }
}

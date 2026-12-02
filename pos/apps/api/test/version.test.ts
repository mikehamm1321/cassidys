import { describe, expect, it } from 'vitest';
import { FALLBACK_VERSION, gitDescribe, resolveVersion } from '../src/version';

describe('which build the hub says it is', () => {
  const none = () => undefined;

  it('an explicit version wins over git', () => {
    expect(resolveVersion('1.4.0', () => 'e84ea54')).toBe('1.4.0');
  });

  it('with none set (or the old placeholder) it is what git calls the commit', () => {
    expect(resolveVersion(undefined, () => 'e84ea54\n')).toBe('e84ea54');
    expect(resolveVersion('', () => 'v1.4.0-3-ge84ea54-dirty')).toBe('v1.4.0-3-ge84ea54-dirty');
    expect(resolveVersion(FALLBACK_VERSION, () => 'v1.4.0')).toBe('v1.4.0');
  });

  it('falls back when there is no git or no checkout, and never throws', () => {
    expect(resolveVersion(undefined, none)).toBe(FALLBACK_VERSION);
    expect(resolveVersion(undefined, () => '   ')).toBe(FALLBACK_VERSION);
    expect(
      resolveVersion(undefined, () => {
        throw new Error('git is not installed');
      }),
    ).toBe(FALLBACK_VERSION);
  });

  it('keeps only short, plain text: it is shown on screens', () => {
    expect(resolveVersion('1.4.0 <script>alert(1)</script>', none)).toBe('1.4.0scriptalert1script');
    expect(resolveVersion('x'.repeat(200), none)).toHaveLength(40);
    expect(resolveVersion('<<>>', none)).toBe(FALLBACK_VERSION);
  });

  it('reads this checkout with git, and gives nothing for a folder that is not one', () => {
    const here = gitDescribe(process.cwd());
    // The repository the tests run in is a git checkout wherever git is installed.
    if (here !== undefined) expect(here.trim()).toMatch(/^[0-9A-Za-z._+-]+$/);
    expect(gitDescribe('Z:\\no\\such\\folder\\anywhere')).toBeUndefined();
  });
});

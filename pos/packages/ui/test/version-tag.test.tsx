import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { loadHubVersion, VersionTag } from '../src/version/VersionTag';

const answer = (body: unknown, status = 200) =>
  vi.fn(() =>
    Promise.resolve(new Response(JSON.stringify(body), { status })),
  ) as unknown as typeof fetch;

describe('the version on a sign-in screen', () => {
  it('shows what the hub says', async () => {
    render(<VersionTag load={() => Promise.resolve('e84ea54')} />);
    expect(await screen.findByText('Version e84ea54')).toBeTruthy();
  });

  it('shows nothing when the hub cannot say, or the read fails', async () => {
    const quiet = vi.fn(() => Promise.resolve(undefined));
    const view = render(<VersionTag load={quiet} />);
    await waitFor(() => {
      expect(quiet).toHaveBeenCalled();
    });
    expect(view.container.textContent).toBe('');
    view.unmount();
    const failing = vi.fn(() => Promise.reject(new Error('hub away')));
    const other = render(<VersionTag load={failing} />);
    await waitFor(() => {
      expect(failing).toHaveBeenCalled();
    });
    expect(other.container.textContent).toBe('');
  });

  it('reads the version from the health answer, also from a 503 "degraded" one', async () => {
    expect(await loadHubVersion(answer({ status: 'ok', version: 'v1.4.0' }))).toBe('v1.4.0');
    expect(await loadHubVersion(answer({ status: 'degraded', version: 'e84ea54' }, 503))).toBe(
      'e84ea54',
    );
  });

  it('takes only short plain text as a version', async () => {
    expect(await loadHubVersion(answer({ version: '<b>1</b>' }))).toBeUndefined();
    expect(await loadHubVersion(answer({ version: 'x'.repeat(41) }))).toBeUndefined();
    expect(await loadHubVersion(answer({ version: 7 }))).toBeUndefined();
    expect(await loadHubVersion(answer({}))).toBeUndefined();
    expect(await loadHubVersion(answer('not an object'))).toBeUndefined();
  });

  it('gives nothing when the hub is unreachable or answers something that is not JSON', async () => {
    const down = vi.fn(() =>
      Promise.reject(new TypeError('Failed to fetch')),
    ) as unknown as typeof fetch;
    expect(await loadHubVersion(down)).toBeUndefined();
    const html = vi.fn(() => Promise.resolve(new Response('<html>'))) as unknown as typeof fetch;
    expect(await loadHubVersion(html)).toBeUndefined();
  });
});

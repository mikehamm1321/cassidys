import { useEffect, useState } from 'react';

export interface VersionTagProps {
  /** Reads the hub's version; replaced in tests. The default asks GET /v1/health once. */
  load?: (() => Promise<string | undefined>) | undefined;
  className?: string | undefined;
}

/** The hub's version from its public health answer; undefined when it cannot be had. */
export async function loadHubVersion(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 5000,
): Promise<string | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, timeoutMs);
  try {
    // 503 "degraded" still carries the version: read the body whatever the status.
    const response = await fetchImpl('/v1/health', {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    const body: unknown = await response.json();
    const version =
      body !== null && typeof body === 'object'
        ? (body as { version?: unknown }).version
        : undefined;
    return typeof version === 'string' && /^[0-9A-Za-z._+-]{1,40}$/.test(version)
      ? version
      : undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * "Version e84ea54", small, on a sign-in screen: the answer to "what version are you on?"
 * when the shop is on the phone. The screens are served by the hub, so the hub's version is
 * theirs. Shows nothing until it knows, and nothing if the hub cannot say.
 */
export function VersionTag({ load, className }: VersionTagProps) {
  const [version, setVersion] = useState<string>();
  useEffect(() => {
    let live = true;
    void (load ?? loadHubVersion)().then(
      (value) => {
        if (live) setVersion(value);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [load]);
  if (version === undefined) return null;
  return (
    <p
      className={className ?? 'ui-version-tag'}
      style={
        className === undefined
          ? { margin: '16px 0 0', fontSize: '0.8125rem', opacity: 0.7, textAlign: 'center' }
          : undefined
      }
    >
      Version {version}
    </p>
  );
}

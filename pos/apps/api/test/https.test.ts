import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app';
import { ConfigError, loadConfig } from '../src/config';

/**
 * M10-T03 (threat T-06, risk R-25): the hub serves HTTPS with its own certificate, so PINs and
 * session tokens are not readable on the shop's Wi-Fi. The test makes a throwaway certificate
 * with openssl (skipped where openssl is missing) and checks a client that trusts only it.
 */
const openssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe.skipIf(!openssl)('HTTPS on the shop network (M10-T03)', () => {
  let dir: string;
  let cert: string;
  const config = (extra: Record<string, string>) =>
    loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'loc_test', ...extra });

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'cassidys-https-'));
    const key = join(dir, 'hub.key');
    const crt = join(dir, 'hub.crt');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-days',
        '2',
        '-keyout',
        key,
        '-out',
        crt,
        '-subj',
        '/CN=localhost',
        '-addext',
        'subjectAltName=DNS:localhost,IP:127.0.0.1',
      ],
      { stdio: 'ignore' },
    );
    await writeFile(join(dir, 'pass.txt'), 'synthetic-pass\n');
    execFileSync(
      'openssl',
      [
        'pkcs12',
        '-export',
        '-inkey',
        key,
        '-in',
        crt,
        '-out',
        join(dir, 'hub.pfx'),
        '-passout',
        'pass:synthetic-pass',
      ],
      { stdio: 'ignore' },
    );
    cert = await readFile(crt, 'utf8');
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('answers over HTTPS with the hub certificate', async () => {
    const app = buildApp({
      config: config({
        HTTPS_PFX_FILE: join(dir, 'hub.pfx'),
        HTTPS_PFX_PASSPHRASE_FILE: join(dir, 'pass.txt'),
      }),
    });
    await app.listen({ host: '127.0.0.1', port: 0 });
    try {
      const address = app.server.address();
      if (address === null || typeof address === 'string') throw new Error('no port');
      const body = await new Promise<string>((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port: address.port,
            path: '/v1/health',
            ca: cert,
            servername: 'localhost',
          },
          (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => (text += chunk));
            res.on('end', () => {
              resolve(text);
            });
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(JSON.parse(body)).toMatchObject({ status: 'ok' });
      // Browsers are told to keep to HTTPS.
      expect(
        (await app.inject({ method: 'GET', url: '/v1/health' })).headers[
          'strict-transport-security'
        ],
      ).toBe('max-age=31536000');
    } finally {
      await app.close();
    }
  });

  it('refuses a half-set certificate, and a wrong passphrase stops the hub at start', async () => {
    await writeFile(join(dir, 'wrong.txt'), 'not-the-pass');
    expect(() =>
      buildApp({
        config: config({
          HTTPS_PFX_FILE: join(dir, 'hub.pfx'),
          HTTPS_PFX_PASSPHRASE_FILE: join(dir, 'wrong.txt'),
        }),
      }),
    ).toThrow();
    expect(() => config({ HTTPS_PFX_FILE: join(dir, 'hub.pfx') })).toThrow(ConfigError);
    expect(() =>
      buildApp({
        config: config({
          HTTPS_PFX_FILE: join(dir, 'hub.pfx'),
          HTTPS_PFX_PASSPHRASE_FILE: join(dir, 'missing.txt'),
        }),
      }),
    ).toThrow();
  });
});

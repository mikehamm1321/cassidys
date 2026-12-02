import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { fileURLToPath, URL } from 'node:url';
import { join } from 'node:path';
import process from 'node:process';
if (process.platform === 'win32') {
  const root = fileURLToPath(new URL('../', import.meta.url));
  mkdirSync(join(root, 'dist/native'), { recursive: true });
  const compiler = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'Microsoft.NET/Framework64/v4.0.30319/csc.exe',
  );
  execFileSync(
    compiler,
    [
      '/nologo',
      '/target:exe',
      '/reference:System.Web.Extensions.dll',
      `/out:${join(root, 'dist/native/RawPrinter.exe')}`,
      join(root, 'native/RawPrinter.cs'),
    ],
    { windowsHide: true, stdio: 'pipe' },
  );
}

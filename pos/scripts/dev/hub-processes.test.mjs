import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isWorkspaceHub } from './hub-processes.mjs';

test('identifies only workspace node hub commands, including tsx children', () => {
  const root = 'C:\\Dev\\cassidys-pos';
  const check = (CommandLine, Name = 'node.exe') => isWorkspaceHub({ Name, CommandLine }, root);
  assert.equal(
    check(
      'node "C:\\Dev\\cassidys-pos\\apps\\api\\node_modules\\tsx\\cli.mjs" watch src/server.ts',
    ),
    true,
  );
  assert.equal(
    check('node --import file:///C:/Dev/cassidys-pos/node_modules/tsx/loader.mjs src/server.ts'),
    true,
  );
  assert.equal(check('node C:\\Dev\\other\\src\\server.ts'), false);
  assert.equal(check('node C:\\Dev\\cassidys-pos-copy\\tsx.mjs src/server.ts'), false);
  assert.equal(check('node C:\\Dev\\cassidys-pos\\apps\\pos\\vite.js'), false);
  assert.equal(check('node C:\\Dev\\cassidys-pos\\tsx.mjs src/server.ts', 'powershell.exe'), false);
  assert.equal(check(null), false);
});

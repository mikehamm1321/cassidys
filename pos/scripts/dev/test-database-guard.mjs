// Is a test database configured? The PostgreSQL suites skip themselves without one, and a
// check that skipped them still passes, so `ship.mjs` asks this before it runs the gate.
// The environment wins over `.env`, the same order the test configs use. Only whether a
// value is there is looked at; the value itself is never printed.

/**
 * @param {Record<string, string | undefined>} env the process environment
 * @param {Record<string, string>} dotEnv what `.env` holds
 * @returns {boolean}
 */
export function hasTestDatabase(env, dotEnv) {
  const value = env['TEST_DATABASE_URL'] ?? dotEnv['TEST_DATABASE_URL'];
  return typeof value === 'string' && /^postgres(ql)?:\/\/\S+/.test(value.trim());
}

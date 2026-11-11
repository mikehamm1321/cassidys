import pg from 'pg';

const NAME_PATTERN = /^[a-z_][a-z0-9_]{0,62}$/;

/**
 * Which database URL integration tests may use, if any.
 *
 * Locally the tests drop and recreate schemas, so they only ever use
 * TEST_DATABASE_URL, never DATABASE_URL (the dev data). In CI (CI=true) the
 * DATABASE_URL points at a throwaway container and may be used directly.
 */
export function testDatabaseBaseUrl(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const explicit = env['TEST_DATABASE_URL'];
  if (explicit !== undefined && explicit !== '') return explicit;
  if (env['CI'] !== undefined && env['DATABASE_URL'] !== undefined && env['DATABASE_URL'] !== '') {
    return env['DATABASE_URL'];
  }
  return undefined;
}

/**
 * The database a suite uses. With TEST_DATABASE_SUFFIX set (one value per git worktree,
 * e.g. "w1"), every suite's database gets that ending, so several checkouts of the project
 * can run their tests against the same PostgreSQL server at once without resetting each
 * other's schema.
 */
export function testDatabaseName(
  suite: string,
  env: Record<string, string | undefined> = process.env,
): string {
  const suffix = env['TEST_DATABASE_SUFFIX'];
  return suffix === undefined || suffix === '' ? suite : `${suite}_${suffix}`;
}

/**
 * Gives a test suite its own database so suites running in parallel (Turbo
 * runs packages concurrently) never reset each other's schema. Creates
 * `<name>` on the same server as `baseUrl` if it does not exist and returns
 * the URL pointing at it. The base URL's role must be allowed to create
 * databases (true for the dev container and the CI service).
 */
export async function ensureTestDatabase(baseUrl: string, suite: string): Promise<string> {
  const name = testDatabaseName(suite);
  if (!NAME_PATTERN.test(name)) {
    throw new Error(`Test database name "${name}" must match ${NAME_PATTERN.source}`);
  }
  const client = new pg.Client({ connectionString: baseUrl });
  await client.connect();
  try {
    const found = await client.query('select 1 from pg_database where datname = $1', [name]);
    if (found.rowCount === 0) {
      try {
        await client.query(`create database "${name}"`);
      } catch (err) {
        // Another suite may have created it between our check and our create.
        if ((err as { code?: string }).code !== '42P04') throw err;
      }
    }
  } finally {
    await client.end();
  }
  const url = new URL(baseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

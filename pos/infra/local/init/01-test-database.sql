-- Runs once when the dev container is first created: a separate database for tests,
-- so `pnpm db:reset` on the test database never touches dev data.
CREATE DATABASE cassidys_test OWNER cassidys;

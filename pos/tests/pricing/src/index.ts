/** Golden pricing fixtures and runner */
export const PACKAGE_NAME = '@cassidys/test-pricing' as const;

export { FixtureSchema, REQUIRED_TAGS, type Fixture, type FixtureInput } from './fixture-schema';
export { loadFixtures, menuFor, runFixture, diffExpectation, runAll, type Report } from './runner';

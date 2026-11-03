/**
 * Guard rail for integration tests: they must run against a dedicated test database.
 * Refuses any DATABASE_URL whose database name does not end in "_test", so a developer
 * can never point the suite at a development or production database by accident.
 */
export default function setup(): void {
  const raw = process.env.DATABASE_URL;
  if (!raw) {
    throw new Error(
      'Integration tests require DATABASE_URL pointing at a *_test database (see docs/LOCAL-SETUP.md).',
    );
  }

  let databaseName: string;
  try {
    databaseName = decodeURIComponent(new URL(raw).pathname.replace(/^\//, ''));
  } catch {
    throw new Error('Integration tests: DATABASE_URL is not a valid URL.');
  }

  if (!databaseName.endsWith('_test')) {
    throw new Error(
      `Integration tests refuse to run: database "${databaseName}" does not end in "_test".`,
    );
  }
}

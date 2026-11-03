import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Prisma 7 does not load .env files automatically. Load apps/api/.env for local work only;
// in CI and on Railway the variables come from the environment.
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

// `prisma generate` and `prisma validate` do not need a database, so a placeholder is used
// when DATABASE_URL is absent. Commands that touch a database fail fast against it.
const databaseUrl =
  process.env.DATABASE_URL ?? 'postgresql://unset:unset@127.0.0.1:1/database_url_not_set';

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: {
    path: 'prisma/migrations',
  },
  datasource: {
    url: databaseUrl,
    ...(process.env.SHADOW_DATABASE_URL
      ? { shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL }
      : {}),
  },
});

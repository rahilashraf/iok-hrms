# P1-B1 / SF-1 — `mysql2` GHSA-f763-mv98-7rv9: scoped override

- **Authorized:** 2027-01-01, Owner "Phase 1 — Finalized completion plan and development authorization" (P1-B1). A narrow Prisma-specific override was approved for investigation and implementation in a Draft PR, subject to compatibility verification. No Prisma major upgrade.
- **Baseline:** `main` `80106918fbbebabb15ae6872e217730c5f3879fc`.
- **Branch:** `feature/p1b1-sf1-mysql2`.
- **Change:** one override line in `pnpm-workspace.yaml` and the resulting `pnpm-lock.yaml` update. No application code, migration, schema or configuration change.

## 1. Advisory

| Field              | Value                                                                           |
| ------------------ | ------------------------------------------------------------------------------- |
| Advisory           | GHSA-f763-mv98-7rv9 (severity **high**)                                         |
| Package            | `mysql2`                                                                        |
| Vulnerable range   | `<=3.24.6` (from `pnpm audit --json`, `vulnerable_versions`)                    |
| Patched range      | `>=3.25.0`                                                                      |
| Installed (before) | `mysql2` 3.24.4, the only copy                                                  |
| Installed (after)  | `mysql2` 3.25.0, the only copy                                                  |
| Reported by        | `pnpm audit --prod --audit-level high`, the report-only CI step (docs/CI.md §1) |

## 2. Dependency path and exposure

`pnpm why mysql2 -r` (before and after, same shape):

```
mysql2
└─┬ prisma@7.10.1
  ├── @iok/api (devDependencies)
  └─┬ @prisma/client@7.10.1
    └── @iok/api (dependencies)
```

- `prisma` 7.10.1 pins `mysql2` **exactly** (`3.24.4`). 7.10.1 is the latest 7.x release. The next Prisma release that pins a patched `mysql2` is 8.x, a major upgrade that is not approved.
- The Prisma CLI loads `mysql2` in one place only: a dynamic `import("mysql2/promise")` in the MySQL executor of the bundled Studio (`prisma/build/cli.js`). Executors are chosen by datasource provider. This project's provider is `postgresql`, so the MySQL executor never runs. The CLI does not bundle its own copy of `mysql2` (unlike `effect`, see phase-4/BATCH-4.1B-NOTES.md §3): the only source of the code is the installed package, which the override replaces.
- **Production images.** The api, web and migrate services each run a workspace-wide `pnpm install --frozen-lockfile` (DEPLOYMENT.md §3), which installs development dependencies, so `mysql2` is _present_ in all three images. It is never _loaded_: the API runtime uses `@prisma/client` with `@prisma/adapter-pg`, the migrate service runs `prisma migrate deploy` against PostgreSQL, and the web application does not use Prisma.
- **Assessment.** Exposure before the change was "installed, unreachable through this project's configuration". The override removes the vulnerable version from the tree, so the advisory is resolved rather than suppressed.

## 3. Change

```yaml
overrides:
  '@prisma/config>effect': 3.22.5
  'prisma>mysql2': 3.25.0
```

- **Scope.** The selector `prisma>mysql2` applies only where `mysql2` is a direct dependency of `prisma`. Nothing else in the tree depends on `mysql2`.
- **Version.** 3.25.0 is the smallest release that is outside the vulnerable range, and it stays on the same major (3.x) that Prisma pins. Its engine requirement is `node >= 8.0`.
- **Lockfile effect** (three packages):
  - `mysql2` 3.24.4 → 3.25.0;
  - `sql-escaper` 1.5.2 → 1.10.6 (3.25.0 requires `^1.10.0`);
  - `named-placeholders` 1.1.6 removed (3.25.0 no longer depends on it).
- **Not an upgrade of Prisma.** `prisma`, `@prisma/client`, `@prisma/adapter-pg` and `@prisma/engines` stay at 7.10.1.

## 4. Ownership and removal criteria

- **Owner.** The project Owner owns this exception to Prisma's pinned dependency. It is listed in the dependency-audit policy that P1-B3 (D12/X-42) introduces.
- **Remove the override when either:**
  1. the Prisma version the project adopts pins `mysql2 >=3.25.0` (Prisma 8.x already does, but adopting 8.x needs separate approval); or
  2. the Prisma CLI no longer depends on `mysql2`.
- **Review the override when:**
  - Prisma is upgraded, even within 7.x (a newer pin may be patched, making the override redundant, or may be a newer major, making 3.25.0 a downgrade);
  - a new `mysql2` advisory affects 3.25.0.
- **Removal check.** Delete the line, run `pnpm install`, and confirm that `pnpm why mysql2 -r` shows only patched versions and that `pnpm audit --prod --audit-level high` reports no `mysql2` advisory.

## 5. Verification (local, synthetic; Docker PostgreSQL 17)

| Check                                                      | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm install` (lockfile update) then `--frozen-lockfile`  | Pass; `+2 -3` packages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `pnpm why mysql2 -r`                                       | One version: 3.25.0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pnpm audit --prod` (before, `main`)                       | 1 high: `mysql2` GHSA-f763-mv98-7rv9                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `pnpm audit --prod` (after)                                | **No known vulnerabilities**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `pnpm audit` (all dependencies, before → after)            | 8 → 7. The remaining 7 are pre-existing low/moderate development-only `minimatch` and `@isaacs/nonrecursive-glob-match` advisories, unchanged by this branch and outside SF-1 scope (reported for P1-B3)                                                                                                                                                                                                                                                                                                                                                                                                               |
| `mysql2/promise` resolves from `prisma`                    | 3.25.0; `createConnection` is exported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `prisma generate`                                          | Pass (Prisma Client 7.10.1)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `prisma validate`                                          | Pass                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `prisma migrate deploy` (fresh database, guarded)          | Pass; 61 migrations applied                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `prisma migrate status`                                    | Up to date                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Drift check (`pnpm db:drift`)                              | No difference                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `pnpm verify` (format check, lint, typecheck, unit, build) | Pass. Unit: contracts 202, web 379, api 709 (the same counts as `main`'s post-merge CI). The build runs `prisma generate` and the api, contracts and web production builds                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Integration suite (fresh database)                         | 2,071 passed, 1 skipped, 1 failed (2,073). The failure is a 15 s test timeout in `supervision-migration.int-spec.ts` ("the PRIMARY guard migration refuses existing violations…"), which runs the Prisma CLI four times. It is not caused by this change: run alone three times on each side, clean `main` and this branch each timed out once, with similar durations (`main` 14.6/15.0/14.9 s, this branch 13.4/15.0/12.8 s). This sandbox is slower than the CI runner, where the whole file takes about 16 s (`scripts/ci/test-shard-timings.json`). The timeout was not changed. CI is the authoritative full run |

The full required CI workflow runs on the Draft PR's final head.

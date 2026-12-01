# Continuous integration

The workflow is `.github/workflows/ci.yml`. It runs on every pull request and on pushes to `main`, with three jobs:

1. **Lint, typecheck, test, migrate, build:** format check, lint, typecheck, unit tests, Prisma validate, migrations against the guarded test database, drift check, integration tests, the scheduling performance smoke, the build, and a report-only `pnpm audit --prod --audit-level high`.
2. **Browser tests:** Playwright against the real API.
3. **Secret scan:** gitleaks over the full history.

## Lint heap limit (CI maintenance, 2026-12-01)

**Symptom.** On the first CI run in weeks (security PR #51, 2026-12-01), the lint step failed with `FATAL ERROR: Ineffective mark-compacts near heap limit … JavaScript heap out of memory` (exit 134). Every later step in that job was skipped.

**Inherited, not caused by that PR:**

- From 2026-11-08 onwards, CI did not run any checks on `main`:
  - the 2026-11-08 run on `main` was not started, because of an account billing or spending-limit notice;
  - later commits carried `[skip ci]`.
- The last executed run on `main` was 2026-11-04, and it passed.
- The lint workload grew in the commits CI never saw.
- Approved `main` (`2d23134`) reproduces the out-of-memory error locally under the same roughly 2 GB heap.

**Cause:**

- Type-aware ESLint (`typescript-eslint`) over the whole workspace needs about 2.2 GB of heap.
- The `ubuntu-24.04` runner's default Node heap limit is about 2 GB. The Node default scales with machine memory, so this points to a machine of about 7–8 GB.
- Local machines with more memory have a larger default (8 GB on the development container), which is why local lint passed.

**Measurements** (approved `main`, `eslint . --max-warnings=0`):

| `--max-old-space-size` | Result        | Peak heap |
| ---------------------- | ------------- | --------- |
| 2048                   | Out of memory | —         |
| 2560                   | Pass          | 2,208 MB  |
| 3072                   | Pass          | 2,365 MB  |
| 4096                   | Pass          | 2,741 MB  |

**Fix.** `NODE_OPTIONS: --max-old-space-size=4096` on the lint step only.

- **Unchanged:** the ESLint configuration and rules, the files linted, `--max-warnings=0`, and every other step.
- **Why 4096:**
  - 2560 passes with only about 20% headroom, and the codebase is still growing;
  - 4096 is Node's own default on 16 GB machines;
  - it peaks at about 3.1 GB of resident memory, within the runner's memory.

**Watch for:** lint memory grows with the codebase. If lint approaches the new limit, investigate the ESLint configuration (for example, the type-aware project setup) instead of raising the limit again without review.

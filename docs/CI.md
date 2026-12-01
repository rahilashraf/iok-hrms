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
- Node's default heap limit does not grow with machine memory beyond about 2 GB:
  - Node 24.22.1 defaults to 2,240 MB on a 16 GB machine;
  - the runner failed at about 2,030 MB.
- The runner's actual memory was not measured and is not part of this fix.
- Local lint passed only because the development container sets `NODE_OPTIONS=--max-old-space-size=8192` in its environment, not because of a larger default.

**Measurements** (approved `main`, `eslint . --max-warnings=0`):

| `--max-old-space-size` | Result        | Peak heap |
| ---------------------- | ------------- | --------- |
| 2048                   | Out of memory | —         |
| 2560                   | Pass          | 2,208 MB  |
| 3072                   | Pass          | 2,365 MB  |
| 4096                   | Pass          | 2,741 MB  |

Peak heap rises with the limit because garbage collection runs less often under a larger cap. The need is about 2.2 GB.

**Fix.** `NODE_OPTIONS: --max-old-space-size=4096` on the lint step only.

- **Unchanged:** the ESLint configuration and rules, the files linted, `--max-warnings=0`, and every other step.
- **Why 4096:**
  - 2560 passes with only about 20% headroom, and the codebase is still growing;
  - 4096 gives comfortable headroom over the roughly 2.2 GB need;
  - the measured peak was about 3.1 GB of resident memory.
  - The limit is a ceiling, not a reservation, and it does not change lint rules or results.

**Watch for:** lint memory grows with the codebase. If lint approaches the new limit, investigate the ESLint configuration (for example, the type-aware project setup) instead of raising the limit again without review.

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

## Verify job timeout (CI maintenance, 2026-12-01)

**Symptom.** After the lint heap fix, the first full run of the verify job ("Lint, typecheck, test, migrate, build") on PR #52 (`9c717e2`) reached the integration tests and was cancelled at its 20-minute `timeout-minutes`. The performance smoke, build and audit steps did not run. The browser and secret-scan jobs passed.

**Steps in that run** (job 20:27:35–20:47:58 UTC):

| Step                               | Duration              |
| ---------------------------------- | --------------------- |
| Set up, Postgres service, checkout | about 19 s            |
| pnpm, Node, install                | about 25 s            |
| Format check                       | 28 s                  |
| Lint                               | 1 min 23 s            |
| Typecheck                          | 41 s                  |
| Unit tests                         | 42 s                  |
| Prisma validate, migrations, drift | 6 s                   |
| Integration tests                  | 16 min 7 s, cancelled |
| Perf smoke, build, audit           | not run               |

**Cause:**

- The integration suite runs its 122 files one at a time against one shared database (`fileParallelism: false`).
- It now takes about 17–19 minutes locally, and about 1.5 times as long on the runner.
- CI last ran the full job on `main` on 2026-11-04 (see the lint section). The suite has grown since, in commits CI never ran.
- The 20-minute limit was set when the suite was much smaller.

**Measurement.** The cancelled run completed 59 of the 122 files: 1,101 of 1,526 tests, with 855 s of file time. The same 59 files take 575 s locally, so the runner is about 1.49 times slower. Scaling the remaining files' local time (297 s) by that factor gives:

| Part                                         | Projected on the runner |
| -------------------------------------------- | ----------------------- |
| Steps before integration                     | about 4 min             |
| Integration tests, including start-up        | about 24–25 min         |
| Scheduling performance smoke (282 s locally) | about 7 min             |
| Build (21 s locally) and audit               | about 1 min             |
| **Verify job total**                         | **about 37 min**        |

**Fix.** The verify job's `timeout-minutes` goes from 20 to 45.

- **Unchanged:** every command, test, assertion, threshold, lint rule, security check and failure behaviour; the browser job (25 min) and the secret-scan job (10 min).
- **Why 45:** it is about 8 minutes, or 20%, over the projected 37 minutes. That is enough for runner variance. It still stops a hung job well before GitHub's 6-hour default.

**Watch for:**

- If the verify job regularly runs past about 40 minutes, do not just raise the limit again.
- Instead, look at the integration suite's run time, for example by sharding it across jobs or giving the slowest files their own databases. That needs its own review.

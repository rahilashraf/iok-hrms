# Phase 4, Batch 4.1B — Dependency Security Remediation: Notes

- **Authorized:** 2026-11-21 (Owner decisions 1–3).
- **Baseline:** `main` `a3ecc49238ae017790e106c7a248893072f34669` (tree `02aeec50ddba5f81fc4c81865be082f4ba463a43`; rahilashraf/iok-hrms#41 merged; repository private).
- **Branch:** `feature/phase-4-batch-4.1b-dependency-security`.
- **Verification:** BATCH-4.1B-LOCAL-VERIFICATION.md.
- **Review:** BATCH-4.1B-SECURITY-REVIEW.md.

## 1. Summary

| Area                                              | Status                                                                                                                                     |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Package audit, production (`pnpm audit --prod`)   | **Clean: 0 advisories**                                                                                                                    |
| Package audit, all dependencies (`pnpm audit`)    | **1 moderate, development-only:** `minimatch` GHSA-g3hv-75wg-m249 (§5; Owner decision needed)                                              |
| Next.js (seven advisories)                        | **Remediated:** `next` 16.4.6; the security build refusals stopped (§4)                                                                    |
| `effect` GHSA-7589-6fvf-x4pw, installed package   | **Remediated:** the only installed copy is 3.22.5 (scoped override)                                                                        |
| `effect` GHSA-7589-6fvf-x4pw, bundled Prisma code | **Not remediated:** the Prisma CLI bundle embeds `effect` 3.20.0 (§3). Tooling-only exposure; waiting on an upstream stable Prisma release |
| Runtime exposure (API and web)                    | None for `effect` (never loaded at runtime); Next.js fixed                                                                                 |
| Production readiness                              | **Not ready:** the bundled residual, the minimatch decision, F8 and every existing prerequisite remain                                     |

**Complete dependency-security remediation is not claimed.** A clean package audit shows that no _installed package_ has a known advisory. It does not show that no vulnerable _code_ is present. The Prisma CLI ships its own copy of `effect` 3.20.0 inside one bundled file, which package auditing cannot see.

## 2. Advisories (live data, 2026-11-21) and dispositions

| Advisory                                                                                                                                                     | Package (before → after) | Path                                                                                         | Disposition                                                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| GHSA-7589-6fvf-x4pw (high)                                                                                                                                   | `effect` 3.20.0 → 3.22.5 | `apps/api > prisma > @prisma/config > effect` (also via `@prisma/client`)                    | Installed package fixed; **bundled CLI copy unresolved** (§3)                      |
| GHSA-mfr8-8qww-v76h, GHSA-vc7v-qv4w-wrv8, GHSA-7qx7-33qx-rqx2, GHSA-f3mh-rxg3-f5g2, GHSA-pc58-hwjq-p385, GHSA-rhh4-g77r-r9qj, GHSA-vvgp-ww4w-46vf (moderate) | `next` 16.4.2 → 16.4.6   | `apps/web > next`                                                                            | **Remediated** (patched in ≥ 16.4.5)                                               |
| GHSA-g3hv-75wg-m249 (moderate, development only)                                                                                                             | `minimatch` 10.2.6       | `eslint > minimatch`; `typescript-eslint > @typescript-eslint/typescript-estree > minimatch` | **Open:** the approved ESLint 10.15.0 upgrade does not eliminate it; reverted (§5) |

The Batch 4.1A report counted eight because it used `--prod`. The `minimatch` advisory affects only development dependencies and is visible only in the full audit.

## 3. `effect` / Prisma

**Upstream state.**

- Prisma 7.10.1 (2026-10-15) is the newest stable release. Its `@prisma/config` pins `effect` at exactly 3.20.0.
- The only newer line is Prisma 8, which is release candidates only (`8.0.0-rc.34`). It is not adopted (Owner decision 1).

**Change.** A scoped pnpm override in `pnpm-workspace.yaml`, beside the existing pnpm settings:

```yaml
overrides:
  '@prisma/config>effect': 3.22.5
```

**Why 3.22.5 is compatible.**

- 3.22.5 is a semver minor upgrade within `effect` 3.x.
- `@prisma/config` uses only `Schema.Struct`, `Schema.String`, `Schema.optional`, `Schema.NullOr`, `Schema.Array`, `Schema.Boolean`, `Schema.decodeUnknownEither`, the `Either` combinators and `Function.pipe`. These are stable 3.x APIs.
- The runtime dependencies are unchanged (`fast-check`, `@standard-schema/spec`).
- Verified by Prisma's own commands: `--version`, `validate`, `generate`, `format --check`, `migrate deploy` (fresh and repeated), `migrate status` and drift. Also by the full unit, integration (with transactions), browser, performance and S31 suites (LOCAL-VERIFICATION).

**Installed-package result.**

- `node_modules/.pnpm` holds one `effect` copy, 3.22.5, and `@prisma/config` resolves to it.
- No 3.20.0 package remains installed through any other path.
- The production and full audits no longer report GHSA-7589-6fvf-x4pw.

**Bundled code (unresolved residual).**

- `prisma/build/cli.js`, the bundled Prisma CLI, contains an inlined copy of `effect` 3.20.0 (`var x7t="3.20.0"`), including the `Schema.TemplateLiteral` implementation. The override cannot change it, and the CLI was not edited (Owner instruction).
- **Exposure:**
  - **Runtime:** the API and web runtimes never load `effect`. There are no references in `src`, `dist` or the generated client.
  - **Tooling:** the bundle runs in development tooling and in the deployment-time `prisma migrate deploy` step.
  - **Input:** the inputs are local configuration, schema files and CLI arguments, controlled by developers and operators, not by end users.
  - This is not treated as "not exploitable". It is an accepted, tracked tooling residual.
- **Version choice (review SR2):** 3.22.5 was published on 2026-11-19, with the same publisher, maintainers and dependencies as 3.20.0. It is the version the Owner approved; 3.22.1–3.22.4 are also outside the advisory range if a longer track record is preferred.
- **Upgrade checklist (review SR3):** `@prisma/config` pins `effect` exactly, so re-check or remove the override on every Prisma upgrade. Otherwise it could hold `effect` back.
- **Remediation path:** an upstream **stable** Prisma release whose bundle contains `effect` ≥ 3.22.1. At that point, upgrade Prisma and remove the override. No automated monitoring is added in this batch (Owner instruction).

## 4. Next.js 16.4.2 → 16.4.6

- **Changes:** `next` (apps/web) and `@next/eslint-plugin-next` (root), both 16.4.6.
- **Compatibility:**
  - Patch releases within the 16.4 line.
  - Peer dependencies are identical to 16.4.2, so React 19.3.1, React DOM 19.3.1 and TypeScript 6.0.3 are unchanged.
  - Runtime dependencies are unchanged apart from `@next/env` and the `@next/swc-*` binaries moving to 16.4.6.
- **Application code:** no change was needed.
- **Build gate (D-10).** The earlier `SecurityFatalError` refusals were Next.js's own "agent upgrade" nudge (`next/dist/lib/upgrade/nudge.js`):
  - 16.4.x defaults `experimental.agentUpgrade` to `'security'`.
  - When an AI agent is detected (this environment sets `CLAUDECODE=1`) and the installed version has a published advisory, the first `next build` fails deliberately.
  - Next then writes a receipt in `.next/cache/next-agentic-upgrade-retries/` that allows a retry within 5 minutes.
  - So the refusals were deterministic, not intermittent, and every passing retry was Next's own one-time acknowledgement, not a fix.
- **After the upgrade:** three consecutive cold production builds, under the same agent conditions and with the receipts deleted, all succeeded. None refused, and none logged an advisory-check failure. The full verification's builds behaved the same (LOCAL-VERIFICATION). The gate was neither bypassed nor disabled.

## 5. `minimatch` (Owner decision 3): workstream stopped

- **Tried:** ESLint 10.14.0 → 10.15.0 replaces the `eslint > minimatch` path with `minimatch` 11.0.9.
- **Remaining paths:** `minimatch` 10.2.6 stays installed because three packages require 10.x: `eslint` 10.14.0 (^10.2.6), `@eslint/config-array` 0.23.5 (^10.2.6) and `@typescript-eslint/typescript-estree` 8.72.1 (^10.2.2). With ESLint 10.15.0, the last of these still holds it (security review SR4). The read-only assessment missed this because `pnpm audit` prints one path per advisory.
- **Action:** as instructed, the workstream was stopped. ESLint was reverted to 10.14.0, and the lockfile was rebuilt from the baseline so that no orphaned entries remain.
- **Smallest safe alternative (Owner decision needed):** ESLint 10.15.0 **and** `typescript-eslint` 8.72.1 → 8.73.0 (2026-11-16).
  - Its `@typescript-eslint/typescript-estree` requires `minimatch` ^11.0.1.
  - Its peer ranges are unchanged (`eslint` ^10, `typescript` < 6.1.0).
  - Both are development-only.
  - `minimatch` 11 is **not** forced beneath a parent that expects ^10 (Owner instruction).

## 6. Files changed

- `apps/web/package.json`: `next` 16.4.6.
- `package.json`: `@next/eslint-plugin-next` 16.4.6.
- `pnpm-workspace.yaml`: the scoped `overrides` block, with a comment.
- `pnpm-lock.yaml`: only `next`, `@next/env`, `@next/eslint-plugin-next` and `@next/swc-*` (16.4.2 → 16.4.6), `effect` (3.20.0 → 3.22.5) and the `overrides` record. No downgrade, no removal, no new package; `pnpm install --frozen-lockfile` succeeds.
- Documentation: this file, LOCAL-VERIFICATION, SECURITY-REVIEW, `phase-3/OPEN-DECISIONS.md` (D-10) and `phase-4/ROADMAP.md`.

No application source, migration, configuration or test changed.

## 7. Mutation testing

**Not applicable.** No application source changed, so there is no new behaviour for a mutant to alter. The dependency changes are checked by the full existing suites, including every security and authorization regression test, and by direct checks: the resolved versions, the audit, Prisma tooling, and builds with the gate active.

## 8. Residuals and prerequisites

- **Bundled `effect` 3.20.0 in the Prisma CLI** (§3): tooling-only. Upstream stable Prisma is needed.
- **`minimatch` GHSA-g3hv-75wg-m249** (§5): development-only. Owner decision needed.
- **Unchanged:** F8, F3/P4-R3, D-5, D-7, D-8, D-G13, D-4, P38C-L2, P4-R1, P4-R2, the 4.1A-Q2a limitations and real-clock verification, and every accepted scheduling and attendance residual.
- **Not production-ready.**

# Phase 4, Batch 4.1B — Dependency Security Remediation: Notes

- **Authorized:** 2026-11-21 (Owner decisions 1–3). Closeout decisions approved 2026-11-21 (OPEN-DECISIONS §0c).
- **Baseline:** `main` `a3ecc49238ae017790e106c7a248893072f34669` (tree `02aeec50ddba5f81fc4c81865be082f4ba463a43`; rahilashraf/iok-hrms#41 merged; repository private).
- **Branch:** `feature/phase-4-batch-4.1b-dependency-security`.
- **Dependency commits:**
  - `d854b00`: Next.js and the `effect` override.
  - `29f0284`: ESLint and `typescript-eslint`, 4.1B-Q1.
  - Every other commit is documentation only.
- **Verification:** BATCH-4.1B-LOCAL-VERIFICATION.md.
- **Review:** BATCH-4.1B-SECURITY-REVIEW.md.

## 1. Summary

| Area                                                  | Status                                                                                                                                                                                                        |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Next.js (seven advisories) and D-10                   | **Remediated:** `next` 16.4.6; the security build refusals stopped (§4). D-10 is implemented and verified, and closes on merge                                                                                |
| `effect` GHSA-7589-6fvf-x4pw, installed package       | **Remediated:** the only installed copy is 3.22.5 (scoped override, kept at 3.22.5 by Owner decision)                                                                                                         |
| `effect` GHSA-7589-6fvf-x4pw, bundled Prisma CLI code | **Open; not remediated.** The Prisma CLI bundle embeds `effect` 3.20.0 (§3). Accepted temporarily for private development only. Production acceptance needs a patched stable Prisma or an approved mitigation |
| `minimatch` GHSA-g3hv-75wg-m249, installed packages   | **Remediated:** ESLint 10.15.0 and `typescript-eslint` 8.73.0; the only installed copy is 11.0.9 (§5)                                                                                                         |
| `minimatch` GHSA-g3hv-75wg-m249, bundled Next.js code | **Open; not remediated.** Next.js 16.4.6 compiles its own pre-11 `minimatch` into its build-time file tracer (§5, re-review RR1). No stable Next.js release fixes it yet                                      |
| Package audit, production (`pnpm audit --prod`)       | **Clean: 0 advisories**                                                                                                                                                                                       |
| Package audit, all dependencies (`pnpm audit`)        | **Clean: 0 advisories**                                                                                                                                                                                       |
| Runtime exposure (API and web server)                 | None known: `effect` is never loaded at runtime, the Next.js advisories are fixed, and the bundled `minimatch` runs only in `next build`                                                                      |
| Production readiness                                  | **Not ready:** the two bundled residuals, F8, the 4.1A-Q2a clock-verification requirements, the safeguarding restrictions and every other existing prerequisite remain (§8)                                   |

**Complete dependency-security remediation is not claimed.** A clean package audit shows that no _installed package_ has a known advisory. It does not show that no vulnerable _code_ is present. Two bundled copies are invisible to package auditing:

- the Prisma CLI ships its own `effect` 3.20.0;
- Next.js ships its own pre-11 `minimatch`.

## 2. Advisories (live data, 2026-11-21) and dispositions

| Advisory                                                                                                                                                     | Package (before → after)    | Path                                                                                                                                      | Disposition                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| GHSA-7589-6fvf-x4pw (high)                                                                                                                                   | `effect` 3.20.0 → 3.22.5    | `apps/api > prisma > @prisma/config > effect` (also via `@prisma/client`)                                                                 | Installed package fixed; **bundled CLI copy open** (§3)                   |
| GHSA-mfr8-8qww-v76h, GHSA-vc7v-qv4w-wrv8, GHSA-7qx7-33qx-rqx2, GHSA-f3mh-rxg3-f5g2, GHSA-pc58-hwjq-p385, GHSA-rhh4-g77r-r9qj, GHSA-vvgp-ww4w-46vf (moderate) | `next` 16.4.2 → 16.4.6      | `apps/web > next`                                                                                                                         | **Remediated** (patched in ≥ 16.4.5)                                      |
| GHSA-g3hv-75wg-m249 (moderate, development only)                                                                                                             | `minimatch` 10.2.6 → 11.0.9 | `eslint > minimatch`; `eslint > @eslint/config-array > minimatch`; `typescript-eslint > @typescript-eslint/typescript-estree > minimatch` | Installed packages fixed (4.1B-Q1); **copy bundled in Next.js open** (§5) |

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

**Bundled code: open residual, temporarily accepted for private development only (Owner, 2026-11-21).**

- `prisma/build/cli.js`, the bundled Prisma CLI, contains an inlined copy of `effect` 3.20.0 (`var x7t="3.20.0"`), including the `Schema.TemplateLiteral` implementation.
  - The override cannot change it.
  - The CLI was not edited, and must not be (Owner instruction).
- **Exposure:**
  - **Runtime:** the API and web runtimes never load `effect`. There are no references in `src`, `dist` or the generated client.
  - **Development and deployment tooling:** the bundle runs in development tooling and in the deployment-time `prisma migrate deploy` step.
  - **Input:** the inputs are local configuration, schema files and CLI arguments, controlled by developers and operators, not by end users.
- **Status:** this is **not** a declaration that the vulnerability is resolved or not exploitable. GHSA-7589-6fvf-x4pw stays **open** for the bundled Prisma CLI code.
- **Before production acceptance:** a patched stable upstream Prisma release (bundled `effect` ≥ 3.22.1), or a separately approved security mitigation. No release-candidate Prisma, and no automated monitoring in this batch.
- **Version choice (review SR2):** 3.22.5 is kept by Owner decision. It was published on 2026-11-19, with the same publisher, maintainers and dependencies as 3.20.0. Do not downgrade to 3.22.4.
- **Upgrade checklist (review SR3, Owner requirement):** reassess on **every** Prisma upgrade.
  - Check the bundled `effect` version.
  - Re-check or remove the override: `@prisma/config` pins `effect` exactly, so a stale override could hold it back.

## 4. Next.js 16.4.2 → 16.4.6

- **Changes:** `next` (apps/web) and `@next/eslint-plugin-next` (root), both 16.4.6. 16.4.6 is the latest stable release (2026-11-09).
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
- **After the upgrade:**
  - Three consecutive cold production builds succeeded under the same agent conditions, with the receipts deleted first. None refused, and none logged an advisory-check failure.
  - Every build in the full verification runs behaved the same (LOCAL-VERIFICATION).
  - The gate was neither bypassed nor disabled.
- **D-10:** implemented and verified; closes on merge.

## 5. `minimatch` GHSA-g3hv-75wg-m249

**First attempt (Owner decision 3): stopped.**

- ESLint 10.14.0 → 10.15.0 alone left `minimatch` 10.2.6 installed. Three packages required 10.x: `eslint` 10.14.0, `@eslint/config-array` 0.23.5 and `@typescript-eslint/typescript-estree` 8.72.1.
- As instructed, the workstream stopped. ESLint was reverted, the lockfile was rebuilt from the baseline, and 4.1B-Q1 was raised.

**Approved remedy (4.1B-Q1, implemented in `29f0284`).**

- **Upgrades:** ESLint 10.14.0 → 10.15.0 and `typescript-eslint` 8.72.1 → 8.73.0. Both are development-only.
- **Resolution:** every installed `minimatch` is 11.0.9, and `pnpm why` finds one version. The three dependents now declare `^11.0.5` (`eslint`, `@eslint/config-array` 0.23.6) and `^11.0.1` (`typescript-estree` 8.73.0). No parent declares ^10, and no override or resolution was added.
- **Peers:**
  - `typescript-eslint` 8.73.0 requires `eslint` ^8.57 || ^9 || ^10 and `typescript` ≥ 4.8.4 < 6.1.0, so TypeScript 6.0.3 is unchanged.
  - `eslint-plugin-react-hooks` 7.1.1 and `@eslint/js` 10.0.1 accept ESLint 10.
  - `@next/eslint-plugin-next` 16.4.6 declares no peers.
  - The new optional peer `@typescript/native` is not installed, and is not needed with TypeScript 6.
  - The install passed with `strictPeerDependencies: true`.
- **Engines:** Node 24.22.1 satisfies `eslint` (^20.19 || ^22.13 || ≥ 24), `minimatch` (20 || ≥ 22) and `typescript-eslint`.
- **Lint:** the configuration (`eslint.config.mjs`) and its rules are unchanged, and `pnpm lint` passes with 0 errors and 0 warnings.
- **Lockfile:** the review found exactly the intended changes (§6).
- **New package:** `@isaacs/nonrecursive-glob-match` 1.1.0, a dependency of `minimatch` 11.
  - Same sole maintainer as `minimatch`; no dependencies; no install scripts.
  - Published 2026-11-05, without a provenance attestation (re-review RR3).
- **Audit:** the full audit is clean.

**Bundled copy in Next.js: open residual (re-review RR1).**

- **What:** `next/dist/compiled/@vercel/nft/index.js` (16.4.6, the latest stable) compiles its own `minimatch`.
- **Fingerprint:** it has the v7+ options (`optimizationLevel`, `preserveMultipleSlashes`, `maxExtglobRecursion`) and none of the 11.x fix markers (`@isaacs/nonrecursive-glob-match`, `MAX_EXTGLOBS`). It is therefore very likely in the advisory range `>=7.0.0 <11.0.1`. This is an inference from fingerprinting, not an exact version.
- **History:** it was already present in the baseline's Next.js, and no ESLint change can affect it.
- **Exposure:** it runs only during `next build` file tracing (`collect-build-traces`). Its patterns come from Next.js itself, because `apps/web/next.config.ts` sets no tracing includes or excludes, so the inputs are developer-controlled. It does not run in the web server at runtime.
- **Disposition:** recorded as open.
  - The bundle is not patched.
  - Remediation waits for an upstream Next.js release.
  - Accepting it is Owner decision 4.1B-Q2.
- **Other bundled copies (RR2):** older pre-v7 `minimatch` copies in Next's compiled `glob` and `serve-handler`, and in the Prisma CLI. Their versions were not determined, and they are outside this advisory's range.

## 6. Files changed

- `apps/web/package.json`: `next` 16.4.6.
- `package.json`: `@next/eslint-plugin-next` 16.4.6, `eslint` 10.15.0, `typescript-eslint` 8.73.0.
- `pnpm-workspace.yaml`: the scoped `overrides` block, with a comment.
- `pnpm-lock.yaml`. Every new entry has a sha512 integrity hash, and `pnpm install --frozen-lockfile` succeeds.
  - **`d854b00`:**
    - `next`, `@next/env`, `@next/eslint-plugin-next` and the eight `@next/swc-*` packages, 16.4.2 → 16.4.6.
    - `effect` 3.20.0 → 3.22.5.
    - The `overrides` record.
  - **`29f0284`, versions changed:**
    - `eslint` 10.14.0 → 10.15.0.
    - `@eslint/config-array` 0.23.5 → 0.23.6.
    - `minimatch` 10.2.6 → 11.0.9.
    - `typescript-eslint` and ten `@typescript-eslint/*` packages, 8.72.1 → 8.73.0.
  - **`29f0284`, new package:** `@isaacs/nonrecursive-glob-match` 1.1.0.
  - **`29f0284`, other entries:** peer-suffix renames only, on `@eslint/js`, `@next/eslint-plugin-next`, `eslint-plugin-react-hooks` and `@eslint-community/eslint-utils`.
  - Nothing else was upgraded, downgraded or removed.
- Documentation: this file, LOCAL-VERIFICATION, SECURITY-REVIEW, `phase-4/OPEN-DECISIONS.md` (§0c), `phase-3/OPEN-DECISIONS.md` (D-10) and `phase-4/ROADMAP.md`.

No application source, migration, lint configuration, test or fixture changed.

## 7. Mutation testing

**Not applicable.** No application source changed, so there is no new behaviour for a mutant to alter. The dependency changes are checked by:

- the full existing suites, including every security and authorization regression test;
- direct checks: the resolved versions, the audits, Prisma tooling, lint with unchanged configuration, and builds with the gate active.

## 8. Residuals and prerequisites

- **Bundled `effect` 3.20.0 in the Prisma CLI** (§3): GHSA-7589-6fvf-x4pw is open. It is accepted temporarily for private development only, and is development and deployment tooling only. Production acceptance requires a patched stable Prisma release or an approved mitigation. Reassess on every Prisma upgrade.
- **Bundled pre-11 `minimatch` in Next.js** (§5, RR1): GHSA-g3hv-75wg-m249 is open for that code. It is build-time only, and waits for an upstream Next.js release. **Owner decision 4.1B-Q2** (OPEN-DECISIONS §0c) is needed before production acceptance.
- **Test fixture:** the randomized Person-fixture name collision (about 14% of full integration runs) is deferred to a future test-infrastructure maintenance workstream (Owner decision). Full integration runs use fresh disposable databases.
- **Unchanged:** F8, F3/P4-R3, D-5, D-7, D-8, D-G13, D-4, P38C-L2, P4-R1, P4-R2, the 4.1A-Q2a limitations and real-clock verification, the safeguarding restrictions, and every accepted scheduling and attendance residual.
- **Not production-ready.**

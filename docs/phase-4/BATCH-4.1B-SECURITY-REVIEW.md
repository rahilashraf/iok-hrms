# Phase 4, Batch 4.1B — Independent Security Review

**Status:**

- First review: completed on 2026-11-21 against `d854b00` (Next.js and `effect`), §1–§5.
- Re-review: completed on 2026-11-21 against `29f0284` (ESLint and `typescript-eslint`, 4.1B-Q1), §6.
- Every other commit on the branch is documentation only.

## 1. Method

- **Reviewer:** an independent agent with no authorship of the batch.
- **Read-only access:** `git show`/`diff`, installed files under `node_modules`, npm registry metadata and `pnpm audit`.
- **One non-mutating command:** a `node -e` call that loads `effect` 3.22.5 and decodes a schema.
- **Not run:** no install, build or test.
- **Limitation:** the GitHub advisory API was not reachable from the session, so advisory ranges come from `pnpm audit` (npm's bulk advisory endpoint).
- **Subject:** `d854b00` against `a3ecc49`.

## 2. Verdict

**Approve as scoped.**

- The seven Next.js advisories are remediated.
- The `effect` override is correctly scoped, effective, and compatible with how `@prisma/config` uses `effect`.
- The lockfile contains only the intended changes.
- The `effect` 3.20.0 embedded in the Prisma CLI is still present and is correctly recorded as **unresolved**.
- The author's ESLint/`minimatch` conclusion is correct but was incomplete (SR4).

## 3. Findings and dispositions

| #   | Severity                        | Finding                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Disposition                                                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SR1 | Low (residual, unresolved)      | `prisma/build/cli.js` bundles `effect` 3.20.0, including the `TemplateLiteral` factory and its regex parser. Static analysis found no bundle code that builds a `TemplateLiteral` schema; it is used only inside the library's own parser. A dynamic path cannot be ruled out. The bundle runs only as development and deployment tooling, with developer-controlled inputs. `pnpm audit` cannot see bundled code. This is the only bundled copy under `node_modules/.pnpm`. | **Recorded as an unresolved residual** (NOTES §3). `cli.js` was not patched. Waiting for a stable Prisma release with patched bundled code.                                                                                                                                                                                                                               |
| SR2 | Low (supply chain)              | `effect` 3.22.5 was published 2026-11-19, about 30 hours before the commit. It has the same trusted-publisher OIDC configuration, maintainers and dependencies as 3.20.0. Versions 3.22.1–3.22.4 also fall outside the advisory range; 3.22.4 has a longer track record.                                                                                                                                                                                                     | **Kept 3.22.5,** the version the Owner explicitly approved (decision 1). Recorded so the Owner can choose 3.22.4 instead if preferred.                                                                                                                                                                                                                                    |
| SR3 | Info                            | `@prisma/config` pins `effect` exactly. The override forces 3.22.5 regardless, so after a later Prisma upgrade it could silently hold `effect` back.                                                                                                                                                                                                                                                                                                                         | **Recorded:** re-check or remove the override on every Prisma upgrade (NOTES §3, `pnpm-workspace.yaml` comment).                                                                                                                                                                                                                                                          |
| SR4 | Medium (development-only, open) | Three packages keep `minimatch` on 10.x: `eslint` 10.14.0 (^10.2.6), `@eslint/config-array` 0.23.5 (^10.2.6) and `@typescript-eslint/typescript-estree` 8.72.1 (^10.2.2). ESLint 10.15.0 alone does not clear the advisory.                                                                                                                                                                                                                                                  | **Owner decision 4.1B-Q1: approved and implemented in `29f0284`** (§6). At the time of this review: the smallest fix is unchanged and verified by the reviewer: ESLint 10.15.0 (which brings `@eslint/config-array` ^0.23.6) plus `typescript-eslint` 8.73.0. All three would resolve `minimatch` 11.0.9. Peer ranges fit; the new peer `@typescript/native` is optional. |
| SR5 | Info                            | `node_modules/.pnpm` held unlinked leftovers from the reverted ESLint experiment.                                                                                                                                                                                                                                                                                                                                                                                            | **Done:** `node_modules` deleted and reinstalled with `pnpm install --frozen-lockfile`. The final verification ran on that clean install (LOCAL-VERIFICATION).                                                                                                                                                                                                            |
| SR6 | Info                            | The `SecurityFatalError` refusals come from Next's `agentUpgrade` nudge, which defaults to `'security'`. With 16.4.6 they should stop, but they will return whenever a new Next.js advisory is published.                                                                                                                                                                                                                                                                    | **Recorded** (NOTES §4). Turning the nudge off (`agentUpgrade: false`) would be an Owner decision; it was not done.                                                                                                                                                                                                                                                       |

## 4. Verified by the reviewer

- **Next.js:**
  - `next`, `@next/env`, `@next/eslint-plugin-next` and the SWC binary are 16.4.6; no 16.4.2 copy remains.
  - React 19.3.1, TypeScript and `@types` are unchanged.
  - 16.4.2 and 16.4.6 have identical `next` dependencies, the same trusted-publisher configuration and maintainers, and registry signatures.
- **Lockfile (at `d854b00`):** 12 package-version pairs changed, plus the importer specifiers and the `overrides` record. Every new entry has a sha512 integrity hash. No downgrades, no unexpected additions or removals.
- **`effect`:**
  - `@prisma/config` resolves to 3.22.5; no other installed copy exists.
  - `prisma/config.js` (which `apps/api/prisma.config.ts` imports) and `cli.js` both load `@prisma/config` from outside the bundle, so loading the configuration uses 3.22.5.
  - The `effect` APIs `@prisma/config` uses all exist in 3.22.5, and a sample decode returned the expected Right and Left results.
- **Audit (at `d854b00`):** 0 critical, 0 high, 1 moderate (`minimatch`, development-only). No advisories against `next` 16.4.6 or `effect` 3.22.5. After `29f0284`, both audits are clean (§6).

## 5. Package audit versus remediation

A clean `pnpm audit --prod` means that no installed **package** version matches a published advisory. It does not mean that no vulnerable **code** is present.

The Prisma CLI ships `effect` 3.20.0 compiled into one bundled file. That copy carries no separate package metadata, so the audit cannot see it. It stays until Prisma publishes a stable release whose bundle contains `effect` ≥ 3.22.1.

## 6. Re-review of `29f0284` (4.1B-Q1: ESLint 10.15.0, `typescript-eslint` 8.73.0)

**Method.**

- An independent agent, read-only, with no authorship of the change.
- Inputs: `git` diffs, installed files, `pnpm why`, `pnpm audit`, `npm view` and the npm bulk advisory endpoint.
- Run while the full verification suite ran on a clean `--frozen-lockfile` install.

**Verdict: approve with fixes. The fixes are documentation only, and have been applied.**

| #   | Severity                                          | Finding                                                                                                                                                                                                                                                                             | Disposition                                                                                                  |
| --- | ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| RR1 | Medium (bundled, build-time, present at baseline) | `next/dist/compiled/@vercel/nft/index.js` bundles a v7+ `minimatch` without the 11.x fix markers, so it is very likely in the GHSA-g3hv range (fingerprint inference). It runs only in `next build` file tracing. Package audit cannot see it. 16.4.6 is the latest stable Next.js. | **Recorded as an open residual** (NOTES §5, §8). The bundle is not patched. **Owner decision 4.1B-Q2.**      |
| RR2 | Low / Info                                        | Older pre-v7 bundled `minimatch` copies in Next's compiled `glob` and `serve-handler`, and in the Prisma CLI. Versions not determined; outside GHSA-g3hv.                                                                                                                           | Recorded (NOTES §5). Out of scope.                                                                           |
| RR3 | Low (supply chain)                                | New transitive `@isaacs/nonrecursive-glob-match` 1.1.0, required by `minimatch` 11: sole maintainer `isaacs` (the `minimatch` maintainer); published 2026-11-05 with no provenance attestation; no dependencies; no install scripts; integrity hash present.                        | Accepted and recorded (NOTES §5).                                                                            |
| RR4 | Info                                              | `minimatch` 11 is a young major line (11.0.0 on 2026-10-27; 11.0.9 on 2026-11-16, trusted publishing).                                                                                                                                                                              | Accepted. Expect patch releases.                                                                             |
| RR5 | Info                                              | `eslint` 10.15.0 has no provenance attestation, the same as 10.14.0. The `typescript-eslint` 8.73.0 packages and `@eslint/config-array` 0.23.6 have OIDC/SLSA provenance, the same as their predecessors.                                                                           | None.                                                                                                        |
| RR6 | Info                                              | New optional peer `@typescript/native` (TypeScript 7 native preview). It is not installed and not needed with TypeScript 6.0.3.                                                                                                                                                     | None.                                                                                                        |
| RR7 | Low (docs)                                        | NOTES, SECURITY-REVIEW, LOCAL-VERIFICATION, OPEN-DECISIONS and ROADMAP still described `minimatch` as open, "1 moderate", or ESLint as reverted.                                                                                                                                    | **Fixed** in this documentation update.                                                                      |
| RR8 | Info                                              | LOCAL-VERIFICATION named `d854b00` as the final executable code.                                                                                                                                                                                                                    | **Fixed:** the final executable code is `29f0284`, and the full suite was re-run on it (LOCAL-VERIFICATION). |

**Verified by the reviewer.**

- **`minimatch`:**
  - Every installed `minimatch` is 11.0.9, wherever it sits, and `pnpm why` reports one version.
  - The only dependents are `eslint` 10.15.0 (^11.0.5), `@eslint/config-array` 0.23.6 (^11.0.5) and `typescript-estree` 8.73.0 (^11.0.1). No parent declares ^10.
  - There is no `minimatch` override or resolution; the only override is `@prisma/config>effect`.
  - The `minimatch` references inside the eslint and `@typescript-eslint` dist files are imports, not bundled copies.
- **Peers and engines:**
  - TypeScript 6.0.3 satisfies `>=4.8.4 <6.1.0`.
  - ESLint 10.15.0 satisfies every plugin's peer range: `typescript-eslint`, `@eslint/js` 10.0.1, `eslint-plugin-react-hooks` 7.1.1 and `@eslint-community/eslint-utils`. `@next/eslint-plugin-next` declares no peers.
  - Node 24.22.1 satisfies every engine.
- **Lockfile (`d854b00` → `29f0284`):**
  - Changed: 14 package-version pairs removed and 15 added, namely `eslint`, `@eslint/config-array`, `minimatch`, `typescript-eslint` and ten `@typescript-eslint/*` packages, plus the new `@isaacs/nonrecursive-glob-match`.
  - Otherwise only peer-suffix renames.
  - Every entry has a sha512 integrity hash, and nothing else changed.
- **Configuration:** `eslint.config.mjs` and every other configuration file are unchanged since `a3ecc49`.
- **Audit:** `pnpm audit --prod` and `pnpm audit` both report "No known vulnerabilities found" (0 across all severities). The npm advisory endpoint returns no advisories for any new version.
- **Earlier items still hold:**
  - `effect` 3.22.5 is the only installed copy.
  - `prisma/build/cli.js` **still embeds `effect` 3.20.0** (an open, accepted residual).
  - `next` 16.4.6 is the only copy.

**Package audit versus bundled code (updated).** Both package audits are now clean. Vulnerable code still ships inside two bundles that auditing cannot see:

- the Prisma CLI's `effect` 3.20.0 (GHSA-7589-6fvf-x4pw);
- Next.js's build-time `minimatch` (GHSA-g3hv-75wg-m249).

Complete dependency-security remediation is therefore **not** claimed.

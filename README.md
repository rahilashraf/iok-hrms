# IOK-HRMS

Custom Human Resource Management System for the Institute of Knowledge Foundation.

Project status: **Phase 1 (Foundation, Authentication & Access Control) in progress.**
Batches 1–9 provide the pnpm workspace, NestJS API skeleton, PostgreSQL/Prisma foundation,
health endpoints, shared contracts, CI, standardized errors and validation, structured logging,
security middleware, the append-only audit trail, password authentication with secure
server-side sessions, role-based access control with scoped permissions, and account
invitations, activation, administrator password resets, a one-time Owner bootstrap command,
user administration (directory, account lifecycle, administrative sessions), TOTP
multi-factor authentication (mandatory for Owner, Admin and Payroll Staff), and the
Next.js web app foundation: sign-in, MFA verification and enrollment, recovery codes,
account activation, password-reset completion, the authenticated application shell, and the
administration pages for users, invitations, roles, permissions, role grants, sessions and
account security, and a read-only, permission-controlled audit-log viewer. Phase 1 readiness:
[`docs/PHASE-1-READINESS.md`](docs/PHASE-1-READINESS.md); release candidate acceptance report
(not deployed): [`docs/PHASE-1-ACCEPTANCE.md`](docs/PHASE-1-ACCEPTANCE.md).

- Design baseline: [`docs/HRMS-SPEC.md`](docs/HRMS-SPEC.md),
  [`docs/IMPLEMENTATION-PLAN.md`](docs/IMPLEMENTATION-PLAN.md),
  [`docs/DECISIONS.md`](docs/DECISIONS.md)
- Local development: [`docs/LOCAL-SETUP.md`](docs/LOCAL-SETUP.md)
- API conventions: [`docs/API-CONVENTIONS.md`](docs/API-CONVENTIONS.md)
- Access control: [`docs/ACCESS-CONTROL.md`](docs/ACCESS-CONTROL.md)
- Accounts (invitations, bootstrap, resets): [`docs/ACCOUNTS.md`](docs/ACCOUNTS.md)
- User administration: [`docs/USER-ADMINISTRATION.md`](docs/USER-ADMINISTRATION.md)
- Multi-factor authentication: [`docs/MFA.md`](docs/MFA.md)
- Web app (structure, proxy, flows, tests, screenshots): [`docs/FRONTEND.md`](docs/FRONTEND.md)
- Audit log (read API and viewer): [`docs/AUDIT-LOG.md`](docs/AUDIT-LOG.md)
- Organization and program structure (Phase 2, Batch 2.1): [`docs/ORGANIZATION.md`](docs/ORGANIZATION.md)
- Deployment runbook (not yet deployed): [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)
- Backup and disaster recovery: [`docs/BACKUP-RECOVERY.md`](docs/BACKUP-RECOVERY.md)
- Security operations: [`docs/SECURITY-OPERATIONS.md`](docs/SECURITY-OPERATIONS.md)
- Phase 1 acceptance report: [`docs/PHASE-1-ACCEPTANCE.md`](docs/PHASE-1-ACCEPTANCE.md)
- Phase 2 design package (proposal, not yet approved): [`docs/phase-2/README.md`](docs/phase-2/README.md)

Work proceeds phase by phase through reviewed pull requests; nothing is merged or deployed
without explicit approval.

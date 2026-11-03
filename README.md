# IOK-HRMS

Custom Human Resource Management System for the Institute of Knowledge Foundation.

Project status: **Phase 1 (Foundation, Authentication & Access Control) in progress.**
Batches 1–3 provide the pnpm workspace, NestJS API skeleton, PostgreSQL/Prisma foundation,
health endpoints, shared contracts, CI, standardized errors and validation, structured logging,
security middleware, the append-only audit trail, password authentication with secure
server-side sessions, and role-based access control with scoped permissions. No account-creation flow, user data or web app exists yet.

- Design baseline: [`docs/HRMS-SPEC.md`](docs/HRMS-SPEC.md),
  [`docs/IMPLEMENTATION-PLAN.md`](docs/IMPLEMENTATION-PLAN.md),
  [`docs/DECISIONS.md`](docs/DECISIONS.md)
- Local development: [`docs/LOCAL-SETUP.md`](docs/LOCAL-SETUP.md)
- API conventions: [`docs/API-CONVENTIONS.md`](docs/API-CONVENTIONS.md)
- Access control: [`docs/ACCESS-CONTROL.md`](docs/ACCESS-CONTROL.md)

Work proceeds phase by phase through reviewed pull requests; nothing is merged or deployed
without explicit approval.

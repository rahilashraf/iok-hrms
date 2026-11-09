-- Phase 3, Batch 3.1A (decision S11, Option A): `btree_gist` supplies GiST operator classes for
-- scalar types (here `uuid WITH =`), which the deferrable exclusion constraints on scheduled
-- duties need. It is a TRUSTED contrib extension (PostgreSQL 13+): the non-superuser migration
-- owner (database owner, `CREATE` on the database) installs it. Verified on Railway PostgreSQL
-- 17.11 with btree_gist 1.7 (docs/phase-3/S11-VERIFICATION.md). The trigger-based fallback is
-- not approved; if this statement fails, stop (OPEN-DECISIONS §0.4).
CREATE EXTENSION IF NOT EXISTS "btree_gist";

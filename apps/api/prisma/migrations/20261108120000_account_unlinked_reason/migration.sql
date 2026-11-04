-- Phase 2, Batch 2.5 (part 1 of 2): a grant revocation reason for unlinking an account from its
-- Person. In its own migration, before anything uses the value (PostgreSQL cannot use a new
-- enum value in the transaction that adds it). Existing revocation history is not rewritten.

-- AlterEnum
ALTER TYPE "grant_revocation_reason" ADD VALUE IF NOT EXISTS 'ACCOUNT_UNLINKED';

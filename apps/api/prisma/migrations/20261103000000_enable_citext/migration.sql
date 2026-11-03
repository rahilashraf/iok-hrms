-- Phase 1 / Batch 1: database foundation.
-- citext provides case-insensitive text, used by later batches for email addresses and names.
CREATE EXTENSION IF NOT EXISTS "citext";

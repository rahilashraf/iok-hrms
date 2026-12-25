/**
 * PostgreSQL startup options the API sends on every connection it opens (review S4, Owner
 * decision of 2026-12-25; SECURITY-OPERATIONS.md "Database roles").
 *
 * A client option outranks a role or database preset (`ALTER ROLE … SET`), so a preset of
 * `default_transaction_isolation` made with the runtime credential cannot change the isolation
 * level of the API's transactions. Attendance writes are refused at any level other than READ
 * COMMITTED (DEPLOYMENT.md §4). The option is set in code, not in `DATABASE_URL`; a URL that
 * carries its own `options` parameter would replace it, so the configuration refuses one.
 */
export const DATABASE_SESSION_OPTIONS = '-c default_transaction_isolation=read\\ committed';

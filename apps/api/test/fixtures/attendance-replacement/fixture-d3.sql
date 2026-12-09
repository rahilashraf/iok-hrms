-- Batch 4.6-min B invariant fixture, part 2 (test databases only): loaded after fixture.sql.
-- D3 fixture: S6 UNRESOLVED (09:00 on 2026-12-03) + OPEN MISSING_CLOCK_OUT x30; orphan CLOCK_OUT e80 at 00:20 on 2026-12-05 with MCI x40
BEGIN;
SELECT pe(60,'CLOCK_IN','2026-12-03 09:00-05'); SELECT ps(6,60,'2026-12-03 09:00-05');
SELECT punres(6,61); SELECT pexc(30,'MISSING_CLOCK_OUT',6);
SELECT pe(80,'CLOCK_OUT','2026-12-05 00:20-05');
SELECT pmci(40,80,'2026-12-05','MISSING_CLOCK_IN:'||e(80));
COMMIT;

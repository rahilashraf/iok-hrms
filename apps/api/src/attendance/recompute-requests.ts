import { uuid7 } from '../scheduling/uuid7.js';
import type { Prisma } from '../generated/prisma/client.js';

type Tx = Prisma.TransactionClient;

/**
 * The durable recompute-request producer (review F5; 4.3-Q9; Batch 4.3B decision 4.3B-D7).
 *
 * Called inside the transaction that writes attendance evidence, while the Person row is locked.
 * One pending request exists per Person-day (`processed_at IS NULL`; `processed_at` is reserved
 * for the full derivation of Batch 4.5). A new input for a Person-day that already has a pending
 * request advances its PHYSICAL generation, so the physical consumer recomputes the day again;
 * the generation never decreases. Because the producer holds the Person lock, and the consumer
 * reads the generation under the same lock, a generation is never acknowledged without the
 * evidence it stands for.
 */
export async function requestRecompute(
  tx: Tx,
  input: {
    readonly personId: string;
    readonly dates: Iterable<string>;
    readonly eventId: string;
    readonly now: Date;
  },
): Promise<void> {
  for (const date of new Set(input.dates)) {
    await tx.$executeRaw`
      INSERT INTO attendance_recompute_requests (id, person_id, local_date, reason, source_ref, created_at)
      VALUES (${uuid7(input.now.getTime())}::uuid, ${input.personId}::uuid, ${date}::date, 'EVENT',
              ${input.eventId}::uuid, ${input.now}::timestamptz)
      ON CONFLICT (person_id, local_date) WHERE processed_at IS NULL DO UPDATE
        SET physical_generation = attendance_recompute_requests.physical_generation + 1,
            physical_next_attempt_at = NULL`;
  }
}

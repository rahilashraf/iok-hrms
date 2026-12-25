import { beforeAll } from 'vitest';
import { seedEmployeeIds } from './support/employee-ids.js';

/** Seeds the synthetic employee ID counter before each test file (`support/employee-ids.ts`). */
beforeAll(async () => {
  await seedEmployeeIds();
});

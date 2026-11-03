import { describe, expect, it } from 'vitest';
import { ERROR_CODES, problemDetailsSchema, problemTypeFor } from './problem.js';

describe('problem contract', () => {
  it('derives stable type URIs from codes', () => {
    expect(problemTypeFor('VALIDATION_FAILED')).toBe('urn:iok-hrms:problem:validation-failed');
    expect(problemTypeFor('ROUTE_NOT_FOUND')).toBe('urn:iok-hrms:problem:route-not-found');
  });

  it('has unique error codes', () => {
    expect(new Set(ERROR_CODES).size).toBe(ERROR_CODES.length);
  });

  it('accepts a full validation problem', () => {
    const problem = {
      type: 'urn:iok-hrms:problem:validation-failed',
      title: 'Validation failed',
      status: 400,
      code: 'VALIDATION_FAILED',
      detail: 'The request body is invalid.',
      instance: '/api/v1/x',
      correlationId: 'c-12345678',
      errors: [{ location: 'body', path: 'email', code: 'invalid_format', message: 'Invalid' }],
    };
    expect(problemDetailsSchema.parse(problem)).toEqual(problem);
  });

  it('rejects unknown codes, non-error statuses and extra (leaky) fields', () => {
    const base = { type: 't', title: 't', status: 400, code: 'BAD_REQUEST', correlationId: 'c' };
    expect(problemDetailsSchema.safeParse({ ...base, code: 'OOPS' }).success).toBe(false);
    expect(problemDetailsSchema.safeParse({ ...base, status: 200 }).success).toBe(false);
    expect(problemDetailsSchema.safeParse({ ...base, stack: 'Error: at x' }).success).toBe(false);
    expect(
      problemDetailsSchema.safeParse({
        ...base,
        errors: [{ location: 'body', path: 'p', code: 'c', message: 'm', received: 'secret' }],
      }).success,
    ).toBe(false);
  });
});

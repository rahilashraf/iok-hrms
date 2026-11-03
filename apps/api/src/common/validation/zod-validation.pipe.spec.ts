import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { AppException } from '../errors/app-exception.js';
import { ZodValidationPipe } from './zod-validation.pipe.js';

const schema = z
  .object({
    email: z.email(),
    age: z.coerce.number().int().min(18),
    roles: z.array(z.string()).optional(),
  })
  .strict();

function captured(fn: () => unknown): AppException {
  try {
    fn();
  } catch (error) {
    if (error instanceof AppException) return error;
    throw error;
  }
  throw new Error('expected AppException');
}

describe('ZodValidationPipe', () => {
  it('returns the parsed (coerced) value', () => {
    const pipe = new ZodValidationPipe(schema, 'query');
    expect(pipe.transform({ email: 'a@example.org', age: '21' })).toEqual({
      email: 'a@example.org',
      age: 21,
    });
  });

  it('throws VALIDATION_FAILED with located field errors', () => {
    const error = captured(() =>
      new ZodValidationPipe(schema, 'body').transform({ email: 'nope', age: 12, roles: [1] }),
    );
    expect(error.code).toBe('VALIDATION_FAILED');
    expect(error.status).toBe(400);
    expect(error.detail).toBe('The request body is invalid.');
    expect(error.errors?.map((e) => `${e.location}:${e.path}:${e.code}`).sort()).toEqual([
      'body:age:too_small',
      'body:email:invalid_format',
      'body:roles.0:invalid_type',
    ]);
  });

  it('never includes the submitted values in messages', () => {
    const error = captured(() =>
      new ZodValidationPipe(schema, 'body').transform({ email: 'secret-value@@', age: 'p4ssw0rd' }),
    );
    expect(JSON.stringify(error.errors)).not.toContain('secret-value');
    expect(JSON.stringify(error.errors)).not.toContain('p4ssw0rd');
  });

  it('rejects undefined input (missing body)', () => {
    const error = captured(() => new ZodValidationPipe(schema, 'body').transform(undefined));
    expect(error.errors).toEqual([expect.objectContaining({ location: 'body', path: '' })]);
  });
});

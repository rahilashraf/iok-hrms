import {
  BadRequestException,
  ConflictException,
  HttpException,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { problemDetailsSchema } from '@iok/contracts';
import { describe, expect, it } from 'vitest';
import { AppException, ERROR_DEFINITIONS } from './app-exception.js';
import { buildProblem, normalizeError } from './problem-details.js';

describe('normalizeError', () => {
  it('keeps the code, detail, field errors and headers of an AppException', () => {
    const error = new AppException('VALIDATION_FAILED', {
      detail: 'The request body is invalid.',
      errors: [
        { location: 'body', path: 'email', code: 'invalid_format', message: 'Invalid email' },
      ],
      headers: { 'Retry-After': '5' },
      cause: new Error('internal'),
    });
    expect(normalizeError(error)).toEqual({
      code: 'VALIDATION_FAILED',
      status: 400,
      detail: 'The request body is invalid.',
      errors: error.errors,
      headers: { 'Retry-After': '5' },
      unexpected: false,
    });
  });

  it.each([
    [new BadRequestException('raw parser text {"password":"x"}'), 'BAD_REQUEST', 400],
    [new NotFoundException('Cannot GET /api/v1/x'), 'ROUTE_NOT_FOUND', 404],
    [
      new ConflictException('duplicate key value violates unique constraint "users_email_key"'),
      'CONFLICT',
      409,
    ],
    [new HttpException('teapot', 418), 'BAD_REQUEST', 400],
    [new InternalServerErrorException('stack details'), 'INTERNAL_ERROR', 500],
  ])('maps framework exceptions by status and drops their message (%#)', (error, code, status) => {
    const normalized = normalizeError(error);
    expect(normalized).toMatchObject({ code, status, detail: undefined });
  });

  it.each([
    new Error('boom'),
    new TypeError('x is undefined'),
    'a string',
    { message: 'object' },
    null,
  ])('treats anything else as an unexpected 500 (%#)', (error) => {
    expect(normalizeError(error)).toMatchObject({
      code: 'INTERNAL_ERROR',
      status: 500,
      detail: undefined,
      unexpected: true,
    });
  });
});

describe('buildProblem', () => {
  it('produces a contract-valid RFC 9457 body', () => {
    const problem = buildProblem(
      normalizeError(new AppException('RATE_LIMITED')),
      'corr-1234',
      '/api/v1/x',
    );
    expect(problemDetailsSchema.parse(problem)).toEqual({
      type: 'urn:iok-hrms:problem:rate-limited',
      title: 'Too many requests',
      status: 429,
      code: 'RATE_LIMITED',
      correlationId: 'corr-1234',
      instance: '/api/v1/x',
    });
  });

  it('has a definition with a consistent status for every code', () => {
    for (const [code, definition] of Object.entries(ERROR_DEFINITIONS)) {
      const problem = buildProblem(
        normalizeError(new AppException(code as keyof typeof ERROR_DEFINITIONS)),
        'c-12345678',
      );
      expect(problem.status).toBe(definition.status);
      expect(problemDetailsSchema.safeParse(problem).success).toBe(true);
    }
  });
});

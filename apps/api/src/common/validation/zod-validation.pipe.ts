import {
  type ArgumentMetadata,
  Body,
  Injectable,
  Param,
  type PipeTransform,
  Query,
} from '@nestjs/common';
import type { FieldError, ValidationLocation } from '@iok/contracts';
import type { z } from 'zod';
import { AppException } from '../errors/app-exception.js';

/** Convert zod issues into client-safe field errors (paths and messages, never values). */
export function toFieldErrors(location: ValidationLocation, error: z.ZodError): FieldError[] {
  return error.issues.map((issue) => ({
    location,
    path: issue.path.map(String).join('.'),
    code: issue.code,
    message: issue.message,
  }));
}

/**
 * Validate (and transform) a request value with a zod schema before the handler runs.
 * Failures become a 400 `VALIDATION_FAILED` problem listing every field error at once.
 *
 * Use the decorators below rather than this class directly:
 *   handler(@ValidatedBody(createThingSchema) body: CreateThing) { ... }
 */
@Injectable()
export class ZodValidationPipe<S extends z.ZodType> implements PipeTransform<unknown, z.output<S>> {
  constructor(
    private readonly schema: S,
    private readonly location: ValidationLocation,
  ) {}

  transform(value: unknown, _metadata?: ArgumentMetadata): z.output<S> {
    // Express gives `undefined` for a missing body; validate it as an empty value.
    const result = this.schema.safeParse(value);
    if (!result.success) {
      throw new AppException('VALIDATION_FAILED', {
        detail: `The request ${this.location} is invalid.`,
        errors: toFieldErrors(this.location, result.error),
      });
    }
    return result.data;
  }
}

/** Validated request body. */
export const ValidatedBody = (schema: z.ZodType) => Body(new ZodValidationPipe(schema, 'body'));

/** Validated query string (all values arrive as strings; use `z.coerce` for numbers). */
export const ValidatedQuery = (schema: z.ZodType) => Query(new ZodValidationPipe(schema, 'query'));

/** Validated route parameters (the whole params object). */
export const ValidatedParams = (schema: z.ZodType) =>
  Param(new ZodValidationPipe(schema, 'params'));

import { Injectable } from '@nestjs/common';
import { PASSWORD_MAX_LENGTH, PASSWORD_MIN_LENGTH } from '@iok/contracts';
import { dictionary } from '@zxcvbn-ts/language-common';
import { normalizePassword } from './password-hasher.js';

export interface PasswordContext {
  readonly email: string;
  readonly displayName: string;
  /** When changing a password: the new one must differ. */
  readonly currentPassword?: string;
}

/** Words tied to this system that make a password easy to guess for this organisation. */
const ORGANISATION_WORDS = ['instituteofknowledge', 'iokhrms', 'iokfoundation'];

const MIN_DISTINCT_CHARACTERS = 5;
const MIN_IDENTITY_TOKEN_LENGTH = 4;

/**
 * Password policy (NIST SP 800-63B style): length 12–128 code points, no composition rules,
 * and rejection of known-compromised, repetitive and identity-derived passwords.
 *
 * The compromised-password list is the zxcvbn-ts common-password dictionary (~49k entries,
 * MIT), checked entirely in-process. Passwords are never sent to an external service.
 * Messages describe the rule broken and never echo the password.
 */
@Injectable()
export class PasswordPolicy {
  private common: ReadonlySet<string> | undefined;

  /** Problems with `password`; an empty list means it is acceptable. */
  check(password: string, context: PasswordContext): string[] {
    const normalized = normalizePassword(password);
    const length = [...normalized].length;
    const problems: string[] = [];

    if (length < PASSWORD_MIN_LENGTH) {
      problems.push(`must be at least ${PASSWORD_MIN_LENGTH} characters`);
    }
    if (length > PASSWORD_MAX_LENGTH) {
      problems.push(`must be at most ${PASSWORD_MAX_LENGTH} characters`);
    }
    if (normalized.trim() === '') {
      problems.push('must not be blank');
    }
    if (problems.length > 0) return problems;

    const lower = normalized.toLowerCase();
    if (this.isCommon(lower)) {
      problems.push('is too common or appears in known password lists');
    }
    if (new Set(lower).size < MIN_DISTINCT_CHARACTERS || /^(.{1,6})\1+$/u.test(lower)) {
      problems.push('is too repetitive');
    }
    if (this.containsIdentity(lower, context)) {
      problems.push('must not contain your email address, name or the organisation name');
    }
    if (
      context.currentPassword !== undefined &&
      normalizePassword(context.currentPassword) === normalized
    ) {
      problems.push('must be different from the current password');
    }
    return problems;
  }

  /**
   * Exact match, or a common password decorated with digits/symbols at either end
   * ("Password123456", "!!Welcome2026!!"): the list itself rarely has 12+ character entries.
   */
  private isCommon(lower: string): boolean {
    this.common ??= new Set(dictionary['passwords-common'] as readonly string[]);
    if (this.common.has(lower)) return true;
    const core = lower.replace(/^[^\p{L}]+|[^\p{L}]+$/gu, '');
    return core.length >= MIN_IDENTITY_TOKEN_LENGTH && this.common.has(core);
  }

  private containsIdentity(lower: string, context: PasswordContext): boolean {
    const compact = lower.replace(/[^\p{L}\p{N}]/gu, '');
    const [localPart = '', domain = ''] = context.email.toLowerCase().split('@');
    const tokens = [
      localPart,
      ...localPart.split(/[^\p{L}\p{N}]+/u),
      domain.split('.')[0] ?? '',
      ...context.displayName.toLowerCase().split(/[^\p{L}\p{N}]+/u),
      ...ORGANISATION_WORDS,
    ]
      .map((token) => token.replace(/[^\p{L}\p{N}]/gu, ''))
      .filter((token) => token.length >= MIN_IDENTITY_TOKEN_LENGTH);
    return tokens.some((token) => compact.includes(token));
  }
}

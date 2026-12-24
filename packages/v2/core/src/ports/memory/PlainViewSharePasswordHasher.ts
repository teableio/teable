import { ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import type { DomainError } from '../../domain/shared/DomainError';
import type { IViewSharePasswordHasher } from '../ViewSharePasswordHasher';

/** For test containers only: it keeps a share password as typed. */
export class PlainViewSharePasswordHasher implements IViewSharePasswordHasher {
  async hash(password: string): Promise<Result<string, DomainError>> {
    return ok(password);
  }

  async hashInUse(password: string): Promise<Result<string, DomainError>> {
    return ok(password);
  }

  isHashed(_value: string): boolean {
    return false;
  }

  async matches(stored: string, typed: string): Promise<Result<boolean, DomainError>> {
    return ok(stored === typed);
  }
}

import type { Result } from 'neverthrow';

import type { DomainError } from '../domain/shared/DomainError';

/**
 * The stored form of a View's share password (`ViewShareMetaValue.password`). The host that checks
 * what visitors type decides on it, so that storing a password and checking one agree.
 */
export interface IViewSharePasswordHasher {
  /** What to store for a password someone typed. */
  hash(password: string): Promise<Result<string, DomainError>>;
  /**
   * What to store for a password that visitors of the link `shareId` may have entered while it was
   * stored as typed: they are not to be asked for it again.
   */
  hashInUse(password: string, shareId: string | undefined): Promise<Result<string, DomainError>>;
  /** Whether a value is in the stored form already, rather than as someone typed it. */
  isHashed(value: string): boolean;
  /** Whether a typed password is the one stored, in whichever form that is. */
  matches(stored: string, typed: string): Promise<Result<boolean, DomainError>>;
}

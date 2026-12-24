import { err, ok } from 'neverthrow';
import type { Result } from 'neverthrow';

import { domainError, type DomainError } from '../../domain/shared/DomainError';
import { VIEW_SHARE_PASSWORD_RECORD_PREFIX } from '../../domain/table/views/ViewProperties';
import type { IViewSharePasswordHasher } from '../ViewSharePasswordHasher';

/** A record has a version after the prefix; without one, someone typed it. */
const RECORD = new RegExp(`^${VIEW_SHARE_PASSWORD_RECORD_PREFIX}v\\d+:`);

const unavailable = () =>
  err(
    domainError.invariant({
      code: 'view.share_password_hasher_missing',
      message: 'This runtime cannot store share passwords: it has no share password hasher',
    })
  );

/**
 * Default for a runtime that was given no hasher. It refuses to store a password, so that one is
 * never kept as plain text because a host forgot to bring its own. What is stored already stays.
 */
export class UnavailableViewSharePasswordHasher implements IViewSharePasswordHasher {
  async hash(_password: string): Promise<Result<string, DomainError>> {
    return unavailable();
  }

  async hashInUse(
    _password: string,
    _shareId: string | undefined
  ): Promise<Result<string, DomainError>> {
    return unavailable();
  }

  isHashed(value: string): boolean {
    return RECORD.test(value);
  }

  async matches(stored: string, typed: string): Promise<Result<boolean, DomainError>> {
    return ok(!this.isHashed(stored) && stored === typed);
  }
}

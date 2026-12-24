import { Injectable } from '@nestjs/common';
import { domainError, type DomainError, type IViewSharePasswordHasher } from '@teable/v2-core';
import { err, ok, type Result } from 'neverthrow';
import {
  encodeNewSharePassword,
  encodeUsedSharePassword,
  isSharePasswordRecord,
  verifySharePassword,
} from '../../utils/share-password-hash';
import { TeableJwtService } from '../auth/jwt/teable-jwt.service';

const settle = async <T>(work: Promise<T>): Promise<Result<T, DomainError>> => {
  try {
    return ok(await work);
  } catch (error) {
    return err(
      domainError.unexpected({
        message: 'Failed to hash a share password',
        details: { cause: error instanceof Error ? error.message : String(error) },
      })
    );
  }
};

/** The stored form `ShareAuthService` checks a visitor's password against. */
@Injectable()
export class V2ViewSharePasswordHasher implements IViewSharePasswordHasher {
  constructor(private readonly jwtService: TeableJwtService) {}

  hash(password: string) {
    return settle(encodeNewSharePassword(password));
  }

  hashInUse(password: string, shareId: string | undefined) {
    return settle(encodeUsedSharePassword(this.jwtService, shareId ?? null, password));
  }

  isHashed(value: string) {
    return isSharePasswordRecord(value);
  }

  matches(stored: string, typed: string) {
    return settle(verifySharePassword(stored, typed));
  }
}

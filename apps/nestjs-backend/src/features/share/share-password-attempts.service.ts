import { isIPv6 } from 'node:net';
import { Injectable, Logger } from '@nestjs/common';
import { HttpErrorCode } from '@teable/core';
import { ClsService } from 'nestjs-cls';
import { CacheService } from '../../cache/cache.service';
import { CustomHttpException } from '../../custom.exception';
import type { IClsStore } from '../../types/cls';

const WINDOW_SECONDS = 15 * 60;
/** Wrong passwords one visitor (by IP) may try on one share within the window. */
export const MAX_ATTEMPTS_PER_VISITOR = 10;
/**
 * Once a share has taken this many wrong passwords from all its visitors, each of them gets only
 * `MAX_ATTEMPTS_UNDER_GUESSING`, so changing addresses brings fewer tries. The form is never
 * closed for everyone: whoever has the link could then keep the real visitors out.
 */
export const GUESSING_THRESHOLD = 100;
export const MAX_ATTEMPTS_UNDER_GUESSING = 3;

export type ISharePasswordKind = 'view' | 'base';

/** Who is trying: the address, or for IPv6 its /64, since one visitor has all of that. */
export const visitorOf = (ip: string | undefined): string => {
  if (!ip || !isIPv6(ip)) return ip || 'unknown';
  const mapped = /^::ffff:(\d+(?:\.\d+){3})$/i.exec(ip);
  if (mapped) return mapped[1];
  const [head, tail] = ip.split('::').map((part) => (part ? part.split(':') : []));
  const groups = tail
    ? [...head, ...Array<string>(8 - head.length - tail.length).fill('0'), ...tail]
    : head;
  const network = groups.slice(0, 4).map((group) => parseInt(group, 16));
  // ::/64 is no network: it holds the loopback and the addresses that stand for an IPv4 one.
  return network.some(Boolean) ? network.map((group) => group.toString(16)).join(':') : ip;
};

/**
 * The limit on guessing a share's password. The link alone reaches the password form, and the
 * password is the only thing between the two, so guesses are counted before they are compared:
 * past the limit a visitor's right password is refused as well, until the window has passed.
 * Visitors who already entered it hold a cookie and never come through here.
 */
@Injectable()
export class SharePasswordAttemptsService {
  private readonly logger = new Logger(SharePasswordAttemptsService.name);

  constructor(
    private readonly cacheService: CacheService,
    private readonly cls: ClsService<IClsStore>
  ) {}

  /** Runs the comparison as one attempt on the share; a right password does not use any up. */
  async attempt(
    kind: ISharePasswordKind,
    shareId: string,
    matches: () => boolean | Promise<boolean>
  ): Promise<boolean> {
    const visitorKey =
      `share:password-attempts:${kind}:${shareId}:${visitorOf(this.cls.get('origin')?.ip)}` as const;
    const guessingKey = `share:password-guessing:${kind}:${shareId}` as const;
    const limit = (await this.cacheService.get(guessingKey))
      ? MAX_ATTEMPTS_UNDER_GUESSING
      : MAX_ATTEMPTS_PER_VISITOR;
    // Counted first: parallel guesses must not all be compared before any of them is counted.
    const tried = await this.cacheService.incr(visitorKey, WINDOW_SECONDS);
    if (tried > limit) {
      throw new CustomHttpException('Too many requests', HttpErrorCode.TOO_MANY_REQUESTS, {
        localization: { i18nKey: 'httpErrors.tooManyRequests' },
      });
    }
    if (await matches()) {
      await this.cacheService.del(visitorKey);
      return true;
    }
    const triedByAll = await this.cacheService.incr(
      `share:password-attempts:${kind}:${shareId}`,
      WINDOW_SECONDS
    );
    if (triedByAll >= GUESSING_THRESHOLD) {
      await this.cacheService.set(guessingKey, true, WINDOW_SECONDS);
      if (triedByAll === GUESSING_THRESHOLD) {
        this.logger.warn(`The password of ${kind} share ${shareId} is being guessed`);
      }
    }
    return false;
  }
}

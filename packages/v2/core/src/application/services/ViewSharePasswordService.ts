import { inject, injectable } from '@teable/v2-di';
import { err, ok, type Result } from 'neverthrow';

import type { DomainError } from '../../domain/shared/DomainError';
import type { View } from '../../domain/table/views/View';
import {
  validateNewViewSharePassword,
  type ViewShareMetaValue,
} from '../../domain/table/views/ViewProperties';
import { v2CoreTokens } from '../../ports/tokens';
import type { IViewSharePasswordHasher } from '../../ports/ViewSharePasswordHasher';

type ShareMeta = ViewShareMetaValue | undefined;
type CurrentView = Pick<View, 'shareId' | 'shareMeta'> | undefined;

/**
 * Puts the password in share metadata into its stored form before the Table aggregate takes it.
 *
 * Metadata is sent as a whole on every change, so the password in it is mostly the one the View
 * has: as it is stored, or as typed when the sender read it before it was hashed. Either leaves a
 * hashed one untouched, and with it the visitors who already entered it. One still stored as typed
 * is hashed on the way, for the same visitors.
 *
 * Whether a password is the View's own shows in the answer, so ask only for members who may share
 * the View (`needsStoring` says when there is something to ask).
 */
@injectable()
export class ViewSharePasswordService {
  constructor(
    @inject(v2CoreTokens.viewSharePasswordHasher)
    private readonly hasher: IViewSharePasswordHasher
  ) {}

  /** Whether `next` has a password, other than the hashed one the View has word for word. */
  needsStoring(current: CurrentView, next: ShareMeta): boolean {
    const typed = next?.password;
    if (typed === undefined) return false;
    return typed !== current?.shareMeta()?.password || !this.hasher.isHashed(typed);
  }

  /** For metadata a member sends. A password that is new has to meet the rules for one. */
  async forMember(current: CurrentView, next: ShareMeta): Promise<Result<ShareMeta, DomainError>> {
    const typed = next?.password;
    if (typed === undefined || !this.needsStoring(current, next)) return ok(next);

    const own = await this.asOwn(current, typed);
    if (own.isErr()) return err(own.error);
    if (own.value !== undefined) return ok({ ...next, password: own.value });

    const valid = validateNewViewSharePassword(typed);
    if (valid.isErr()) return err(valid.error);
    return (await this.hasher.hash(typed)).map((password) => ({ ...next, password }));
  }

  /**
   * For metadata undo and redo bring back. The server took it down itself, from this View: a hashed
   * password is one it stored, and one as typed was in use on the View's link before it was hashed.
   *
   * Settings the View has already come back as they are, a password still stored as typed included:
   * they are not written, and hashing it would make undoing a rename a change to the share.
   */
  async forReplay(current: CurrentView, next: ShareMeta): Promise<Result<ShareMeta, DomainError>> {
    const typed = next?.password;
    if (typed === undefined || this.hasher.isHashed(typed)) return ok(next);
    if (JSON.stringify(next) === JSON.stringify(current?.shareMeta())) return ok(next);

    const own = await this.asOwn(current, typed);
    if (own.isErr()) return err(own.error);
    if (own.value !== undefined) return ok({ ...next, password: own.value });

    const hashed = await this.hasher.hashInUse(typed, current?.shareId());
    return hashed.map((password) => ({ ...next, password }));
  }

  /** What to store when `typed` is the password the View has; undefined when it is another one. */
  private async asOwn(
    current: CurrentView,
    typed: string
  ): Promise<Result<string | undefined, DomainError>> {
    const stored = current?.shareMeta()?.password;
    if (stored === undefined) return ok(undefined);
    const matches = await this.hasher.matches(stored, typed);
    if (matches.isErr()) return err(matches.error);
    if (!matches.value) return ok(undefined);
    return this.hasher.isHashed(stored)
      ? ok(stored)
      : this.hasher.hashInUse(stored, current?.shareId());
  }
}

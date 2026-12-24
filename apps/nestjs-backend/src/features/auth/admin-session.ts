import type { ClsService } from 'nestjs-cls';
import type { IClsStore } from '../../types/cls';

/**
 * Whether an instance admin is acting from their own session. An access token, the base-scoped
 * token handed to a script and an AI sandbox's token all carry the admin flag of their user, but
 * reach only what they were granted: what opens to a person for being an admin stays closed to them.
 */
export const isAdminSession = (cls: Pick<ClsService<IClsStore>, 'get'>): boolean =>
  Boolean(cls.get('user.isAdmin')) &&
  !cls.get('accessTokenId') &&
  !cls.get('tempAuthBaseId') &&
  !cls.get('baseScopedUserToken') &&
  !cls.get('authSource');

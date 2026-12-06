import type { ConfigType } from '@nestjs/config';
import type { ClsService } from 'nestjs-cls';
import { mockDeep, mockReset } from 'vitest-mock-extended';
import type { authConfig } from '../../../configs/auth.config';
import type { IClsStore } from '../../../types/cls';
import {
  SANDBOX_ACCESS_TOKEN_CLIENT_ID,
  type AccessTokenService,
} from '../../access-token/access-token.service';
import type { UserService } from '../../user/user.service';
import { AccessTokenStrategy } from './access-token.strategy';

describe('AccessTokenStrategy', () => {
  const accessTokenService = mockDeep<AccessTokenService>();
  const userService = mockDeep<UserService>();
  const cls = mockDeep<ClsService<IClsStore>>();
  let strategy: AccessTokenStrategy;

  beforeEach(() => {
    strategy = new AccessTokenStrategy(
      {} as ConfigType<typeof authConfig>,
      userService,
      cls,
      accessTokenService
    );
    userService.getUserById.mockResolvedValue({
      id: 'usr1',
      name: 'Ada',
      email: 'ada@example.com',
      isAdmin: false,
      isSystem: false,
      deactivatedTime: null,
      notifyMeta: {},
      avatar: null,
      password: null,
    } as never);
  });

  afterEach(() => {
    mockReset(accessTokenService);
    mockReset(userService);
    mockReset(cls);
  });

  it('acts for the user alone with their personal access token', async () => {
    accessTokenService.validate.mockResolvedValue({ userId: 'usr1', accessTokenId: 'acc1' });
    await strategy.validate({ accessTokenId: 'acc1', sign: 'sign' });
    expect(cls.set).toHaveBeenCalledWith('user.id', 'usr1');
    expect(cls.set).toHaveBeenCalledWith('accessTokenId', 'acc1');
    expect(cls.set).not.toHaveBeenCalledWith('authSource', expect.anything());
    expect(cls.set).not.toHaveBeenCalledWith('sandboxPrincipal', expect.anything());
  });

  it("keeps a sandbox's project token marked as the sandbox's, as the sandbox's own token is", async () => {
    accessTokenService.validate.mockResolvedValue({
      userId: 'usr1',
      accessTokenId: 'acc2',
      clientId: SANDBOX_ACCESS_TOKEN_CLIENT_ID,
    });
    await strategy.validate({ accessTokenId: 'acc2', sign: 'sign' });
    expect(cls.set).toHaveBeenCalledWith('accessTokenId', 'acc2');
    expect(cls.set).toHaveBeenCalledWith('authSource', 'sandbox');
    expect(cls.set).toHaveBeenCalledWith('sandboxPrincipal', {
      principalType: 'user',
      principalId: 'usr1',
    });
  });

  it("does not take another client's token for a sandbox's", async () => {
    accessTokenService.validate.mockResolvedValue({
      userId: 'usr1',
      accessTokenId: 'acc3',
      clientId: 'plgSomePlugin',
    });
    await strategy.validate({ accessTokenId: 'acc3', sign: 'sign' });
    expect(cls.set).not.toHaveBeenCalledWith('authSource', expect.anything());
  });
});

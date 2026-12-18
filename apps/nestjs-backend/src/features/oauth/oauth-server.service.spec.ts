/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable sonarjs/no-duplicate-string */
import { Logger, UnauthorizedException } from '@nestjs/common';
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { HttpErrorCode, teableNextCliOAuthApp } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { ClsService } from 'nestjs-cls';
import type { Mock, MockInstance } from 'vitest';
import { mockDeep } from 'vitest-mock-extended';
import { CacheService } from '../../cache/cache.service';
import { EventEmitterService } from '../../event-emitter/event-emitter.service';
import { Events, OAuthAppTokenIssueEvent } from '../../event-emitter/events';
import { GlobalModule } from '../../global/global.module';
import type { IClsStore } from '../../types/cls';
import { TeableJwtService } from '../auth/jwt/teable-jwt.service';
import { OAuthServerService } from './oauth-server.service';
import { OAuthTokenError } from './oauth-token.error';
import { OAuthModule } from './oauth.module';

describe('OAuthServerService', () => {
  let service: OAuthServerService;
  let module: TestingModule;
  const prismaService = mockDeep<PrismaService>();
  const cacheService = mockDeep<CacheService>();
  const jwtService = mockDeep<TeableJwtService>();

  beforeEach(async () => {
    module = await Test.createTestingModule({
      imports: [GlobalModule, OAuthModule],
    })
      .overrideProvider(PrismaService)
      .useValue(prismaService)
      .overrideProvider(CacheService)
      .useValue(cacheService)
      .overrideProvider(TeableJwtService)
      .useValue(jwtService)
      .compile();

    service = module.get<OAuthServerService>(OAuthServerService);

    prismaService.txClient.mockImplementation(() => {
      return prismaService;
    });

    prismaService.$tx.mockImplementation(async (fn) => {
      return await fn(prismaService);
    });

    // Default: rate limit not exceeded
    cacheService.incr.mockResolvedValue(1);
  });

  afterEach(async () => {
    await module.close();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('authorizeValidate', () => {
    let done: Mock;
    beforeEach(() => {
      done = vitest.fn();
      // // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vitest.spyOn(service as any, 'getOAuthApp').mockResolvedValueOnce({
        redirectUris: ['http://localhost/callback'],
        scopes: ['user|email_read'],
      });
    });

    afterEach(() => {
      done.mockReset();
      vitest.restoreAllMocks();
    });

    it('should pass with valid scopes and redirectUri', async () => {
      await service['authorizeValidate'](
        {
          clientID: 'clientId',
          redirectURI: 'http://localhost/callback',
          scope: ['user|email_read'],
          type: 'code',
          state: 'sample state',
          transactionID: 'transactionID',
        },
        done
      );
      expect(done).toHaveBeenCalledWith(
        null,
        {
          clientId: 'clientId',
          scopes: ['user|email_read'],
          redirectUri: 'http://localhost/callback',
        },
        'http://localhost/callback'
      );
    });

    it('should fail with invalid scopes', async () => {
      await service['authorizeValidate'](
        {
          clientID: 'clientId',
          redirectURI: 'http://localhost/callback',
          scope: ['table|read'],
          state: 'sample state',
          type: 'code',
          transactionID: 'transactionID',
        },
        done
      );
      expect(done).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Invalid scopes: table|read',
          code: HttpErrorCode.VALIDATION_ERROR,
          data: undefined,
        })
      );
    });

    it('should fail if no redirectUri configured', async () => {
      vitest.resetAllMocks();
      vitest.spyOn(service as any, 'getOAuthApp').mockResolvedValue({
        redirectUris: [],
        scopes: ['user|email_read'],
      });
      await service['authorizeValidate'](
        {
          clientID: 'clientId',
          redirectURI: 'http://localhost/callback',
          scope: ['user|email_read'],
          state: 'sample state',
          type: 'code',
          transactionID: 'transactionID',
        },
        done
      );
      expect(done).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Redirect uri not configured',
          code: HttpErrorCode.VALIDATION_ERROR,
          data: undefined,
        })
      );
    });

    it('should fail with invalid redirectUri', async () => {
      await service['authorizeValidate'](
        {
          clientID: 'clientId',
          redirectURI: 'http://invalid/callback',
          scope: ['user|email_read'],
          state: 'sample state',
          type: 'code',
          transactionID: 'transactionID',
        },
        done
      );

      expect(done).toHaveBeenCalledWith(new UnauthorizedException('Invalid redirectUri'));
    });

    it('should pass with default redirectUri if none is provided', async () => {
      await service['authorizeValidate'](
        {
          clientID: 'clientId',
          redirectURI: 'http://localhost/callback',
          scope: ['user|email_read'],
          state: 'sample state',
          type: 'code',
          transactionID: 'transactionID',
        },
        done
      );
      expect(done).toHaveBeenCalledWith(
        null,
        {
          clientId: 'clientId',
          scopes: ['user|email_read'],
          redirectUri: 'http://localhost/callback',
        },
        'http://localhost/callback'
      );
    });

    it('should handle errors from getOAuthApp', async () => {
      const error = new Error('Database error');
      vitest.restoreAllMocks();
      vitest.spyOn(service as any, 'getOAuthApp').mockRejectedValueOnce(error);
      await service['authorizeValidate'](
        {
          clientID: 'clientId',
          redirectURI: 'http://localhost/callback',
          scope: ['read'],
          state: 'sample state',
          type: 'code',
          transactionID: 'transactionID',
        },
        done
      );
      expect(done).toHaveBeenCalledWith(error);
    });
  });

  describe('authorizeImmediate', () => {
    const client = {
      clientId: 'clientId',
      scopes: ['user|email_read', 'user|spaces_read'],
      redirectUri: 'http://localhost/callback',
    };
    const user = { id: 'userId' } as any;
    let done: Mock;
    let touchAuthorize: MockInstance;

    // approved `daysAgo`, and the app holding tokens with these scope sets
    const approved = (daysAgo: number, ...held: string[][]) => {
      prismaService.oAuthAppAuthorized.findUnique.mockResolvedValue({
        authorizedTime: new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000),
      } as any);
      prismaService.accessToken.findMany.mockResolvedValue(
        held.map((scopes) => ({ scopes: JSON.stringify(scopes) })) as any
      );
    };
    const immediate = () =>
      service['authorizeImmediate'](client, user, [], 'code', {} as any, done as any);

    beforeEach(() => {
      done = vitest.fn();
      touchAuthorize = vitest.spyOn(service as any, 'touchAuthorize').mockResolvedValue(undefined);
    });

    afterEach(() => {
      vitest.restoreAllMocks();
    });

    it('skips the consent screen for scopes the app already holds, across its tokens', async () => {
      approved(1, ['user|email_read'], ['user|spaces_read', 'user|integrations']);
      await immediate();
      expect(done).toHaveBeenCalledWith(null, true, undefined, undefined);
      expect(touchAuthorize).toHaveBeenCalledWith('clientId', 'userId', client.scopes);
      // only the tokens it could still refresh count
      expect(prismaService.accessToken.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            clientId: 'clientId',
            userId: 'userId',
            createdTime: { gt: expect.any(Date) },
          }),
        })
      );
    });

    it('asks again when the app asks for a scope it does not hold', async () => {
      approved(1, ['user|email_read']);
      await immediate();
      expect(done).toHaveBeenCalledWith(null, false, undefined, undefined);
      expect(touchAuthorize).not.toHaveBeenCalled();
    });

    it('asks again when the app got no token out of the approval', async () => {
      approved(1);
      await immediate();
      expect(done).toHaveBeenCalledWith(null, false, undefined, undefined);
    });

    it('asks again once the approval has lapsed, whatever the app holds', async () => {
      approved(8, ['user|email_read', 'user|spaces_read']);
      await immediate();
      expect(done).toHaveBeenCalledWith(null, false, undefined, undefined);
    });

    it('asks a user who never approved the app', async () => {
      prismaService.oAuthAppAuthorized.findUnique.mockResolvedValue(null);
      await immediate();
      expect(done).toHaveBeenCalledWith(null, false, undefined, undefined);
    });
  });

  describe('codeExchange', () => {
    let mockDone: Mock;
    let mockGenerateAccessToken: MockInstance;
    let mockGetRefreshToken: MockInstance;
    beforeEach(() => {
      mockDone = vitest.fn();
      mockGenerateAccessToken = vitest.spyOn(service as any, 'generateAccessToken');
      mockGetRefreshToken = vitest.spyOn(service as any, 'getRefreshToken');
    });

    afterEach(() => {
      mockDone.mockReset();
      mockGetRefreshToken.mockReset();
      mockGenerateAccessToken.mockReset();
    });

    it('should exchange code for tokens successfully', async () => {
      const mockClient = {
        clientId: 'clientId',
        name: 'clientName',
        secretId: 'secretId',
        type: 'secret',
        clientSecret: 'clientSecret',
      };
      const mockCode = 'validCode';
      const mockRedirectUri = 'http://redirect.uri';
      const mockCodeState = {
        clientId: 'clientId',
        redirectUri: 'http://redirect.uri',
        user: { id: 'userId' },
        scopes: ['user|email_read'],
        type: 'secret',
      };

      cacheService.get.mockResolvedValue(mockCodeState);
      cacheService.del.mockResolvedValue(true);
      const mockAccessToken = { id: 'accessTokenId', token: 'accessToken' };
      mockGenerateAccessToken.mockResolvedValue(mockAccessToken);
      const mockRefreshToken = 'refreshToken';
      mockGetRefreshToken.mockResolvedValue(mockRefreshToken);

      let transactionCommitted = false;
      prismaService.$tx.mockImplementationOnce(async (fn) => {
        const result = await fn(prismaService);
        transactionCommitted = true;
        return result;
      });
      mockDone.mockImplementation(() => {
        expect(transactionCommitted).toBe(true);
      });

      await service['codeExchange'](mockClient, mockCode, mockRedirectUri, mockDone);
      expect(mockDone).toHaveBeenCalledWith(null, mockAccessToken.token, mockRefreshToken, {
        scopes: mockCodeState.scopes,
        expires_in: expect.any(Number),
        refresh_expires_in: expect.any(Number),
      });
      expect(cacheService.get).toHaveBeenCalledWith(`oauth:code:${mockCode}`);
      expect(cacheService.del).toHaveBeenCalledWith(`oauth:code:${mockCode}`);
      expect(service['generateAccessToken']).toHaveBeenCalledWith({
        clientId: mockClient.clientId,
        clientName: mockClient.name,
        userId: mockCodeState.user.id,
        scopes: mockCodeState.scopes,
      });
      expect(service['getRefreshToken']).toHaveBeenCalledWith(
        mockClient,
        mockAccessToken.id,
        expect.any(String)
      );
      expect(prismaService.txClient().oAuthAppToken.create).toHaveBeenCalledWith({
        data: {
          clientId: mockClient.clientId,
          refreshTokenSign: expect.any(String),
          appSecretId: mockClient.secretId,
          createdBy: mockCodeState.user.id,
          expiredTime: expect.any(String),
        },
      });
    });

    it('answers invalid_grant for an unknown or used code', async () => {
      const mockClient = { clientId: 'clientId', name: 'clientName', secretId: 'secretId' };
      const mockCode = 'invalidCode';
      const mockRedirectUri = 'http://redirect.uri';

      cacheService.get.mockResolvedValue(undefined);

      await service['codeExchange'](mockClient, mockCode, mockRedirectUri, mockDone);

      expect(cacheService.get).toHaveBeenCalledWith(`oauth:code:${mockCode}`);
      expect(mockDone).toHaveBeenCalledWith(
        new OAuthTokenError(
          'invalid_grant',
          'Authorization code is invalid, expired or already used'
        )
      );
      expect(mockDone.mock.calls[0][0].getStatus()).toBe(400);
    });

    it('answers invalid_grant for a code issued to another client', async () => {
      const mockClient = { clientId: 'clientId', name: 'clientName', secretId: 'secretId' };
      const mockCode = 'validCode';
      const mockRedirectUri = 'http://redirect.uri';
      const mockCodeState = {
        clientId: 'invalidClientId',
        redirectUri: 'http://redirect.uri',
        user: { id: 'userId' },
        scopes: ['user|email_read'],
      };

      cacheService.get.mockResolvedValue(mockCodeState);

      await service['codeExchange'](mockClient, mockCode, mockRedirectUri, mockDone);

      expect(cacheService.get).toHaveBeenCalledWith(`oauth:code:${mockCode}`);
      expect(mockDone).toHaveBeenCalledWith(
        new OAuthTokenError('invalid_grant', 'Authorization code was issued to another client')
      );
    });

    it('answers invalid_grant when the redirect_uri differs from the authorization request', async () => {
      const mockClient = { clientId: 'clientId', name: 'clientName', secretId: 'secretId' };
      const mockCode = 'validCode';
      const mockRedirectUri = 'http://invalid.redirect.uri';
      const mockCodeState = {
        clientId: 'clientId',
        redirectUri: 'http://redirect.uri',
        user: { id: 'userId' },
        scopes: ['user|email_read'],
      };

      cacheService.get.mockResolvedValue(mockCodeState);

      await service['codeExchange'](mockClient, mockCode, mockRedirectUri, mockDone);

      expect(cacheService.get).toHaveBeenCalledWith(`oauth:code:${mockCode}`);
      expect(mockDone).toHaveBeenCalledWith(
        new OAuthTokenError(
          'invalid_grant',
          'redirect_uri does not match the authorization request'
        )
      );
    });

    it('should catch and handle errors', async () => {
      const mockClient = { clientId: 'clientId', name: 'clientName', secretId: 'secretId' };
      const mockCode = 'validCode';
      const mockRedirectUri = 'http://redirect.uri';

      cacheService.get.mockRejectedValue(new Error('Some error'));

      await service['codeExchange'](mockClient, mockCode, mockRedirectUri, mockDone);

      expect(cacheService.get).toHaveBeenCalledWith(`oauth:code:${mockCode}`);
      expect(mockDone).toHaveBeenCalledWith(new Error('Some error'));
    });
  });

  describe('refreshTokenExchange', () => {
    let mockDone: Mock;
    let mockFindAccessToken: MockInstance;
    let mockGenerateAccessToken: MockInstance;
    let mockGetRefreshToken: MockInstance;
    let mockGetRefreshTokenExpireTime: MockInstance;
    let mockUpdateRefreshToken: MockInstance;
    let mockFindAuthorized: MockInstance;

    beforeEach(() => {
      mockDone = vitest.fn();
      mockFindAccessToken = prismaService.txClient().accessToken.findUnique as any;
      mockGenerateAccessToken = vitest.spyOn(service as any, 'generateAccessToken');
      mockGetRefreshToken = vitest.spyOn(service as any, 'getRefreshToken');
      mockGetRefreshTokenExpireTime = vitest.spyOn(service as any, 'getRefreshTokenExpireTime');
      mockUpdateRefreshToken = prismaService.txClient().oAuthAppToken.updateMany as any;
      mockFindAuthorized = prismaService.txClient().oAuthAppAuthorized.findUnique as any;
    });

    afterEach(() => {
      mockGetRefreshTokenExpireTime?.mockReset();
      mockFindAccessToken?.mockReset();
      mockGetRefreshToken?.mockReset();
      mockGenerateAccessToken?.mockReset();
      mockUpdateRefreshToken?.mockReset();
      mockDone.mockReset();
    });

    it('should refresh token successfully', async () => {
      const client = {
        type: 'secret',
        clientId: 'client1',
        clientSecret: 'secret',
        name: 'testApp',
        secretId: 'secretId',
      } as const;
      const refreshToken = 'validRefreshToken';

      const verifiedToken = {
        clientId: 'client1',
        secret: 'secret',
        accessTokenId: 'accessTokenId',
        sign: 'sign',
      };

      const oldAccessToken = {
        userId: 'userId',
        scopes: JSON.stringify(['user|email_read']),
      };

      const newAccessToken = { token: 'newAccessToken', id: 'newAccessTokenId' };
      const newRefreshToken = 'newRefreshToken';
      jwtService.verifyAsync.mockResolvedValue(verifiedToken);
      mockGenerateAccessToken.mockResolvedValue(newAccessToken);
      mockGetRefreshToken.mockResolvedValue(newRefreshToken);
      mockFindAccessToken.mockResolvedValue(oldAccessToken);
      mockUpdateRefreshToken.mockResolvedValue({ count: 1 });
      mockFindAuthorized.mockResolvedValueOnce({
        clientId: client.clientId,
        userId: 'userId',
      });
      let transactionCommitted = false;
      prismaService.$tx.mockImplementationOnce(async (fn) => {
        const result = await fn(prismaService);
        transactionCommitted = true;
        return result;
      });
      mockDone.mockImplementation(() => {
        expect(transactionCommitted).toBe(true);
      });

      await service['refreshTokenExchange'](client, refreshToken, mockDone);

      expect(jwtService.verifyAsync).toHaveBeenCalledWith(refreshToken);
      expect(prismaService.txClient().accessToken.findUnique).toHaveBeenCalledWith({
        where: { id: verifiedToken.accessTokenId },
      });
      expect(service['generateAccessToken']).toHaveBeenCalledWith({
        clientId: client.clientId,
        clientName: client.name,
        userId: oldAccessToken.userId,
        scopes: ['user|email_read'],
      });
      expect(mockUpdateRefreshToken).toHaveBeenCalledWith({
        where: {
          clientId: client.clientId,
          refreshTokenSign: verifiedToken.sign,
          appSecretId: client.secretId,
          createdBy: oldAccessToken.userId,
        },
        data: {
          refreshTokenSign: expect.any(String),
          expiredTime: expect.any(String),
        },
      });
      expect(service['getRefreshToken']).toHaveBeenCalledWith(
        client,
        newAccessToken.id,
        mockUpdateRefreshToken.mock.calls[0][0].data.refreshTokenSign,
        expect.any(Number)
      );
      expect(mockDone).toHaveBeenCalledWith(null, newAccessToken.token, newRefreshToken, {
        scopes: ['user|email_read'],
        expires_in: expect.any(Number),
        refresh_expires_in: expect.any(Number),
      });
    });

    it('answers invalid_grant for a refresh token that fails verification', async () => {
      const client = {
        clientId: 'client1',
        clientSecret: 'secret',
        name: 'testApp',
        secretId: 'secretId',
        type: 'secret',
      } as const;
      jwtService.verifyAsync.mockRejectedValue(new Error('jwt expired'));

      await service['refreshTokenExchange'](client, 'expiredRefreshToken', mockDone);

      expect(mockDone).toHaveBeenCalledWith(
        new OAuthTokenError('invalid_grant', 'Refresh token is invalid or expired')
      );
      expect(mockDone.mock.calls[0][0].getStatus()).toBe(400);
    });

    it('answers invalid_grant for a refresh token issued to another client', async () => {
      const client = {
        clientId: 'client1',
        clientSecret: 'secret',
        name: 'testApp',
        secretId: 'secretId',
        type: 'secret',
      } as const;
      const refreshToken = 'validRefreshToken';

      const verifiedToken = {
        clientId: 'client2', // Invalid clientId
        secret: 'secret',
        accessTokenId: 'accessTokenId',
        sign: 'sign',
      };

      jwtService.verifyAsync.mockResolvedValue(verifiedToken);

      await service['refreshTokenExchange'](client, refreshToken, mockDone);

      expect(mockDone).toHaveBeenCalledWith(
        new OAuthTokenError('invalid_grant', 'Refresh token was issued to another client')
      );
    });

    it('answers invalid_grant for a refresh token bound to other client credentials', async () => {
      const client = {
        clientId: 'client1',
        clientSecret: 'secret',
        name: 'testApp',
        secretId: 'secretId',
        type: 'secret',
      } as const;
      const refreshToken = 'validRefreshToken';

      const verifiedToken = {
        clientId: 'client1',
        secret: 'invalidSecret', // Invalid secret
        accessTokenId: 'accessTokenId',
        sign: 'sign',
      };

      jwtService.verifyAsync.mockResolvedValue(verifiedToken);
      mockFindAuthorized.mockResolvedValueOnce({
        clientId: client.clientId,
        userId: 'userId',
      });
      await service['refreshTokenExchange'](client, refreshToken, mockDone);

      expect(mockDone).toHaveBeenCalledWith(
        new OAuthTokenError(
          'invalid_grant',
          'Refresh token was issued under different client credentials'
        )
      );
    });

    it('answers invalid_grant once the access token row behind the refresh token is gone', async () => {
      const client = {
        clientId: 'client1',
        clientSecret: 'secret',
        name: 'testApp',
        secretId: 'secretId',
        type: 'secret',
      } as const;
      const refreshToken = 'validRefreshToken';

      const verifiedToken = {
        clientId: 'client1',
        secret: 'secret',
        accessTokenId: 'accessTokenId',
        sign: 'sign',
      };

      jwtService.verifyAsync.mockResolvedValue(verifiedToken);

      await service['refreshTokenExchange'](client, refreshToken, mockDone);

      expect(mockDone).toHaveBeenCalledWith(
        new OAuthTokenError('invalid_grant', 'Refresh token has been revoked')
      );
    });

    const rotatedTokenSetup = () => {
      const client = {
        clientId: 'client1',
        clientSecret: 'secret',
        name: 'testApp',
        secretId: 'secretId',
        type: 'secret',
      } as const;
      jwtService.verifyAsync.mockResolvedValue({
        clientId: 'client1',
        secret: 'secret',
        accessTokenId: 'accessTokenId',
        sign: 'sign',
      });
      mockFindAccessToken.mockResolvedValueOnce({
        userId: 'userId',
        scopes: JSON.stringify(['user|email_read']),
      });
      mockFindAuthorized.mockResolvedValueOnce({
        clientId: client.clientId,
        userId: 'userId',
      });
      mockGenerateAccessToken.mockResolvedValue({ id: 'accessTokenId', token: 'accessToken' });
      return client;
    };

    it('answers invalid_grant for a refresh token that was already rotated (no row to update)', async () => {
      const client = rotatedTokenSetup();
      mockUpdateRefreshToken.mockResolvedValueOnce({ count: 0 });

      await service['refreshTokenExchange'](client, 'usedRefreshToken', mockDone, 'a'.repeat(64));
      expect(mockGenerateAccessToken).not.toHaveBeenCalled();

      expect(mockDone).toHaveBeenCalledWith(
        new OAuthTokenError('invalid_grant', 'Refresh token has already been used or revoked')
      );
    });

    it.each(['expired receipt', 'revoked grant', 'deleted access token'])(
      'refuses a gateway retry with a %s',
      async (reason) => {
        const client = { type: 'pkce', ...teableNextCliOAuthApp } as const;
        jwtService.verifyAsync.mockResolvedValue({
          clientId: client.clientId,
          accessTokenId: 'old',
          sign: 'oldSign',
        });
        mockFindAccessToken.mockResolvedValueOnce({ userId: 'userId' }).mockResolvedValueOnce(null);
        mockFindAuthorized.mockResolvedValueOnce({ userId: 'userId' });
        mockUpdateRefreshToken.mockResolvedValueOnce({ count: 0 });
        const receipt = {
          refreshTokenSign: 'newSign',
          accessTokenId: 'newId',
          issuedAt: Math.floor(Date.now() / 1000) - (reason === 'expired receipt' ? 121 : 1),
        };
        cacheService.get.mockResolvedValueOnce(receipt);
        const grant = prismaService.txClient().oAuthAppToken.findUnique as Mock;
        grant.mockReset();
        grant.mockResolvedValueOnce(
          reason === 'revoked grant' ? null : { expiredTime: new Date(Date.now() + 60_000) }
        );
        await service['refreshTokenExchange'](client, 'oldToken', mockDone, 'b'.repeat(64));
        expect(grant).toHaveBeenCalledTimes(reason === 'expired receipt' ? 0 : 1);
        expect(mockFindAccessToken).toHaveBeenCalledTimes(
          reason === 'deleted access token' ? 2 : 1
        );
        expect(mockGenerateAccessToken).not.toHaveBeenCalled();
        expect(mockDone).toHaveBeenCalledWith(expect.objectContaining({ error: 'invalid_grant' }));
      }
    );

    it('passes a database failure through instead of calling the grant invalid', async () => {
      const client = rotatedTokenSetup();
      const outage = new Error('Database error');
      mockUpdateRefreshToken.mockRejectedValueOnce(outage);

      await service['refreshTokenExchange'](client, 'validRefreshToken', mockDone);

      expect(mockDone).toHaveBeenCalledWith(outage);
      expect(mockDone.mock.calls[0][0]).not.toBeInstanceOf(OAuthTokenError);
    });

    it('answers invalid_grant for a verified token whose payload lacks the sign', async () => {
      const client = {
        clientId: 'client1',
        clientSecret: 'secret',
        name: 'testApp',
        secretId: 'secretId',
        type: 'secret',
      } as const;
      jwtService.verifyAsync.mockResolvedValue({ clientId: 'client1', secret: 'secret' });

      await service['refreshTokenExchange'](client, 'oddRefreshToken', mockDone);

      expect(mockDone).toHaveBeenCalledWith(
        new OAuthTokenError('invalid_grant', 'Refresh token is malformed')
      );
      expect(mockFindAccessToken).not.toHaveBeenCalled();
    });
  });

  describe('checkTokenRateLimit', () => {
    it('should pass when request count is within limit', async () => {
      cacheService.incr.mockResolvedValue(15);
      await expect(service['checkTokenRateLimit']('clientId', 'userId')).resolves.toBeUndefined();
      expect(cacheService.incr).toHaveBeenCalledWith(
        'oauth:token-rate:clientId:userId',
        expect.any(Number)
      );
    });

    it('should pass when request count equals the limit', async () => {
      cacheService.incr.mockResolvedValue(30);
      await expect(service['checkTokenRateLimit']('clientId', 'userId')).resolves.toBeUndefined();
    });

    it('refuses with too_many_requests and the seconds left in the window once over the limit', async () => {
      cacheService.incr.mockResolvedValue(31);
      cacheService.ttl.mockResolvedValue(123);

      const error = await service['checkTokenRateLimit']('clientId', 'userId').catch((e) => e);

      expect(error).toBeInstanceOf(OAuthTokenError);
      expect(error.error).toBe('too_many_requests');
      expect(error.getStatus()).toBe(429);
      expect(error.retryAfter).toBe(123);
      expect(cacheService.ttl).toHaveBeenCalledWith('oauth:token-rate:clientId:userId');
    });

    it('tells the client to retry right away when the window key has already lapsed', async () => {
      cacheService.incr.mockResolvedValue(31);
      cacheService.ttl.mockResolvedValue(-2);

      const error = await service['checkTokenRateLimit']('clientId', 'userId').catch((e) => e);

      expect(error.retryAfter).toBe(1);
    });

    it('warns once per window, on the first refused request, not on every one', async () => {
      const warn = vitest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      cacheService.ttl.mockResolvedValue(60);

      cacheService.incr.mockResolvedValue(31);
      await service['checkTokenRateLimit']('clientId', 'userId').catch(() => undefined);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('client clientId user userId');

      cacheService.incr.mockResolvedValue(32);
      await service['checkTokenRateLimit']('clientId', 'userId').catch(() => undefined);
      cacheService.incr.mockResolvedValue(26_000);
      await service['checkTokenRateLimit']('clientId', 'userId').catch(() => undefined);
      expect(warn).toHaveBeenCalledTimes(1);
      warn.mockRestore();
    });

    it('should use clientId:userId as the rate limit key', async () => {
      cacheService.incr.mockResolvedValue(1);
      await service['checkTokenRateLimit']('app-1', 'user-abc');
      expect(cacheService.incr).toHaveBeenCalledWith(
        'oauth:token-rate:app-1:user-abc',
        expect.any(Number)
      );
    });
  });

  describe('codeExchange rate limit', () => {
    it('should reject code exchange when rate limited', async () => {
      const mockDone = vitest.fn();
      const mockCodeState = {
        clientId: 'clientId',
        redirectUri: 'http://redirect.uri',
        user: { id: 'userId' },
        scopes: ['user|email_read'],
      };
      cacheService.get.mockResolvedValue(mockCodeState);
      cacheService.incr.mockResolvedValue(31);

      await service['codeExchange'](
        { clientId: 'clientId', name: 'clientName', secretId: 'secretId' },
        'code',
        'http://redirect.uri',
        mockDone
      );

      expect(cacheService.incr).toHaveBeenCalledWith(
        'oauth:token-rate:clientId:userId',
        expect.any(Number)
      );
      expect(mockDone).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Token request rate limit exceeded, please try again later',
        })
      );
    });
  });

  describe('refreshTokenExchange rate limit', () => {
    it('should reject refresh token exchange when rate limited', async () => {
      const mockDone = vitest.fn();

      const client = {
        clientId: 'client1',
        clientSecret: 'secret',
        name: 'testApp',
        secretId: 'secretId',
        type: 'secret',
      } as const;

      jwtService.verifyAsync.mockResolvedValue({
        clientId: 'client1',
        secret: 'secret',
        accessTokenId: 'accessTokenId',
        sign: 'sign',
      });
      (prismaService.txClient().accessToken.findUnique as any).mockResolvedValue({
        userId: 'userId',
        scopes: JSON.stringify(['user|email_read']),
      });
      cacheService.incr.mockResolvedValue(31);

      await service['refreshTokenExchange'](client, 'refreshToken', mockDone);

      expect(cacheService.incr).toHaveBeenCalledWith(
        'oauth:token-rate:client1:userId',
        expect.any(Number)
      );
      expect(mockDone).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Token request rate limit exceeded, please try again later',
        })
      );
    });
  });

  describe('deviceCodeExchange', () => {
    const pkceClient = { clientId: 'client1', name: 'Teable CLI', type: 'pkce' };
    const approvedState = {
      clientId: 'client1',
      scopes: ['record|read'],
      userCode: 'BBBB-CCCC',
      status: 'approved' as const,
      user: { id: 'userId', name: 'Boris', email: 'boris@teable.io' },
      expiresAt: Date.now() + 60_000,
    };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let deviceService: any;
    let mockGenerateAccessToken: MockInstance;
    let mockGetRefreshToken: MockInstance;

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const makeReq = (overrides: Record<string, any> = {}) => ({
      user: pkceClient,
      body: { device_code: 'device-code-1' },
      ...overrides,
    });
    const makeRes = () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const res: any = { statusCode: 200 };
      res.setHeader = vitest.fn();
      res.end = vitest.fn();
      return res;
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const exchange = (req: any, res: any, next: Mock) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (service as any).deviceCodeExchange(req, res, next);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sentJson = (res: any) => JSON.parse(res.end.mock.calls[0][0]);

    beforeEach(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      deviceService = (service as any).deviceService;
      mockGenerateAccessToken = vitest.spyOn(service as any, 'generateAccessToken');
      mockGetRefreshToken = vitest.spyOn(service as any, 'getRefreshToken');
    });

    afterEach(() => {
      vitest.restoreAllMocks();
    });

    it('rejects a request with no authenticated client', async () => {
      const res = makeRes();
      const next = vitest.fn();

      await exchange(makeReq({ user: undefined }), res, next);

      expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'Invalid client' }));
      expect(res.end).not.toHaveBeenCalled();
    });

    it('answers invalid_request when device_code is missing', async () => {
      const res = makeRes();
      const next = vitest.fn();

      await exchange(makeReq({ body: {} }), res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(sentJson(res)).toEqual({
        error: 'invalid_request',
        // eslint-disable-next-line @typescript-eslint/naming-convention
        error_description: 'device_code is required',
      });
    });

    it('answers authorization_pending as a 400 payload, not an exception', async () => {
      vitest.spyOn(deviceService, 'poll').mockResolvedValue({ status: 'pending' });
      const res = makeRes();
      const next = vitest.fn();

      await exchange(makeReq(), res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(400);
      expect(sentJson(res)).toEqual({ error: 'authorization_pending' });
    });

    it('mints a token pair for an approved poll, with no secret for a PKCE client', async () => {
      vitest
        .spyOn(deviceService, 'poll')
        .mockResolvedValue({ status: 'approved', state: approvedState });
      mockGenerateAccessToken.mockResolvedValue({ id: 'atk1', token: 'access' });
      mockGetRefreshToken.mockResolvedValue('refresh');
      const res = makeRes();
      const next = vitest.fn();

      await exchange(makeReq(), res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      expect(sentJson(res)).toMatchObject({
        // eslint-disable-next-line @typescript-eslint/naming-convention
        access_token: 'access',
        // eslint-disable-next-line @typescript-eslint/naming-convention
        refresh_token: 'refresh',
        // eslint-disable-next-line @typescript-eslint/naming-convention
        token_type: 'Bearer',
        scopes: ['record|read'],
      });
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
      // issueTokenPair is shared with the code grant; a PKCE client has no
      // secret and the token row must record that, not crash on it.
      expect(prismaService.oAuthAppToken.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          clientId: 'client1',
          appSecretId: undefined,
          createdBy: 'userId',
        }),
      });
    });

    it('reports the issuance, with the client header, once the transaction commits', async () => {
      vitest
        .spyOn(deviceService, 'poll')
        .mockResolvedValue({ status: 'approved', state: approvedState });
      mockGenerateAccessToken.mockResolvedValue({ id: 'atk1', token: 'access' });
      mockGetRefreshToken.mockResolvedValue('refresh');
      const afterCommit: Array<() => Promise<void>> = [];
      prismaService.afterCommit.mockImplementation((callback) => {
        afterCommit.push(callback);
        return true;
      });
      const emit = vitest.spyOn(module.get(EventEmitterService), 'emit');
      const cls = module.get<ClsService<IClsStore>>(ClsService);
      const issued = [Events.OAUTH_APP_TOKEN_ISSUE, expect.anything()];

      await cls.run(async () => {
        cls.set('origin', { client: 'cli/0.6.59; host=claude-code' } as IClsStore['origin']);
        await exchange(makeReq(), makeRes(), vitest.fn());
        expect(emit).not.toHaveBeenCalledWith(...issued);
        await afterCommit[0]();
      });

      expect(emit).toHaveBeenCalledWith(
        Events.OAUTH_APP_TOKEN_ISSUE,
        new OAuthAppTokenIssueEvent('client1', 'userId', 'cli/0.6.59; host=claude-code')
      );
    });

    it('still answers with the tokens when reporting the issuance throws', async () => {
      vitest
        .spyOn(deviceService, 'poll')
        .mockResolvedValue({ status: 'approved', state: approvedState });
      const restore = vitest.spyOn(deviceService, 'restore').mockResolvedValue(undefined);
      mockGenerateAccessToken.mockResolvedValue({ id: 'atk1', token: 'access' });
      mockGetRefreshToken.mockResolvedValue('refresh');
      // As the real $tx does: commit, then await each after-commit callback.
      const afterCommit: Array<() => Promise<void>> = [];
      prismaService.afterCommit.mockImplementation((callback) => {
        afterCommit.push(callback);
        return true;
      });
      prismaService.$tx.mockImplementationOnce(async (fn) => {
        const result = await fn(prismaService);
        for (const callback of afterCommit) await callback();
        return result;
      });
      vitest.spyOn(module.get(EventEmitterService), 'emit').mockImplementation(() => {
        throw new Error('listener failed');
      });
      const res = makeRes();
      const next = vitest.fn();

      await exchange(makeReq(), res, next);

      expect(afterCommit).toHaveLength(1);
      expect(next).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      // eslint-disable-next-line @typescript-eslint/naming-convention
      expect(sentJson(res)).toMatchObject({ access_token: 'access', refresh_token: 'refresh' });
    });

    it('restores the claimed approval when issuance fails, then reports the error', async () => {
      vitest
        .spyOn(deviceService, 'poll')
        .mockResolvedValue({ status: 'approved', state: approvedState });
      const restore = vitest.spyOn(deviceService, 'restore').mockResolvedValue(undefined);
      // The real checkTokenRateLimit trips: poll consumed the code, issuance
      // cannot proceed — the approval must go back for the next poll.
      cacheService.incr.mockResolvedValue(9999);
      const res = makeRes();
      const next = vitest.fn();

      await exchange(makeReq(), res, next);

      expect(restore).toHaveBeenCalledWith('device-code-1', approvedState);
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Token request rate limit exceeded, please try again later',
        })
      );
      expect(res.end).not.toHaveBeenCalled();
    });
  });
});

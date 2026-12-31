/* eslint-disable @typescript-eslint/no-explicit-any */
import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import type { ClsService } from 'nestjs-cls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockDeep, mockReset } from 'vitest-mock-extended';
import { GlobalModule } from '../../global/global.module';
import type { IClsStore } from '../../types/cls';
import { AuthModule } from './auth.module';
import { AuthService } from './auth.service';
import type { TeableJwtService } from './jwt/teable-jwt.service';
import type { PermissionService } from './permission.service';
import { JwtAuthInternalType } from './strategies/types';

describe('AuthService', () => {
  let service: AuthService;
  let module: TestingModule;

  beforeEach(async () => {
    module = await Test.createTestingModule({
      imports: [GlobalModule, AuthModule],
    }).compile();

    service = module.get<AuthService>(AuthService);
  });

  afterEach(async () => {
    await module.close();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

describe('AuthService.getTempToken', () => {
  const jwtService = mockDeep<TeableJwtService>();
  const cls = { get: (key: string) => (key === 'user.id' ? 'usr1' : undefined) };
  const service = new AuthService(
    cls as unknown as ClsService<IClsStore>,
    mockDeep<PermissionService>(),
    jwtService
  );
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  const secondsFromNow = (seconds: number) => now / 1000 + seconds;

  beforeEach(() => {
    vi.useFakeTimers({ now, toFake: ['Date'] });
    mockReset(jwtService);
    jwtService.signAsync.mockResolvedValue('token');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('lasts ten minutes when nothing limits it', async () => {
    const { expiresTime } = await service.getTempToken();

    expect(jwtService.signAsync).toHaveBeenCalledWith(
      { purpose: 'user-token', userId: 'usr1' },
      { expiresIn: '10m' }
    );
    expect(expiresTime).toBe('2026-01-01T00:10:00.000Z');
  });

  it('ends at notAfter when that comes first', async () => {
    const { expiresTime } = await service.getTempToken({ notAfter: secondsFromNow(90) });

    expect(jwtService.signAsync).toHaveBeenCalledWith({
      purpose: 'user-token',
      userId: 'usr1',
      exp: secondsFromNow(90),
    });
    expect(expiresTime).toBe('2026-01-01T00:01:30.000Z');
  });

  it('keeps its own lifetime when notAfter comes later', async () => {
    const { expiresTime } = await service.getTempToken({ notAfter: secondsFromNow(86_400) });

    expect(jwtService.signAsync).toHaveBeenCalledWith({
      purpose: 'user-token',
      userId: 'usr1',
      exp: secondsFromNow(600),
    });
    expect(expiresTime).toBe('2026-01-01T00:10:00.000Z');
  });

  it('fixes the end before signing when notAfter is just past its own lifetime', async () => {
    // Signed a second later, a relative lifetime would end after notAfter.
    vi.setSystemTime(now + 900);

    const { expiresTime } = await service.getTempToken({ notAfter: secondsFromNow(601) });

    expect(jwtService.signAsync).toHaveBeenCalledWith({
      purpose: 'user-token',
      userId: 'usr1',
      exp: secondsFromNow(600),
    });
    expect(expiresTime).toBe('2026-01-01T00:10:00.000Z');
  });
});

describe('AuthService.getTempInternalToken', () => {
  const jwtService = mockDeep<TeableJwtService>();
  const service = new AuthService(
    mockDeep<ClsService<IClsStore>>(),
    mockDeep<PermissionService>(),
    jwtService
  );

  beforeEach(() => {
    mockReset(jwtService);
    jwtService.signAsync.mockResolvedValue('token');
  });

  it('gives every App token its own jti', async () => {
    await service.getTempInternalToken('bse1', JwtAuthInternalType.App, '10y');
    await service.getTempInternalToken('bse1', JwtAuthInternalType.App, '10y');

    const [first, second] = jwtService.signAsync.mock.calls.map(([, options]) => options?.jwtid);
    expect(first).toEqual(expect.any(String));
    expect(second).toEqual(expect.any(String));
    expect(first).not.toBe(second);
  });

  it('leaves other internal tokens without a jti', async () => {
    await service.getTempInternalToken('bse1', JwtAuthInternalType.Automation);

    expect(jwtService.signAsync.mock.calls[0][1]).toEqual({ expiresIn: '10m' });
  });
});

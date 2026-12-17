import * as bcrypt from 'bcrypt';
import { describe, expect, it, vi } from 'vitest';
import { generateInvitationCode } from '../../../utils/code-generate';
import { LocalAuthService } from './local-auth.service';

const USER_ID = 'usrAda';
const EMAIL = 'ada@example.com';

const createFixture = async ({ password = 'old-password' }: { password?: string | null } = {}) => {
  // An account without a password has no salt either.
  const salt = password == null ? null : await bcrypt.genSalt(4);
  const stored = salt == null ? null : await bcrypt.hash(password ?? '', salt);
  const user = { id: USER_ID, email: EMAIL, password: stored, salt, accounts: [] };
  const update = vi.fn().mockResolvedValue(user);
  const prismaService = { txClient: () => ({ user: { update } }) };
  const userService = {
    getUserById: vi.fn().mockResolvedValue(user),
    getUserByEmail: vi.fn().mockResolvedValue(user),
    refreshLastSignTime: vi.fn().mockResolvedValue(undefined),
    recordSigninFailure: vi.fn().mockResolvedValue(undefined),
  };
  const cls = { get: vi.fn((key: string) => (key === 'user.id' ? USER_ID : undefined)) };
  const sessionStoreService = { clearByUserId: vi.fn().mockResolvedValue(undefined) };
  const cacheStore = new Map<string, unknown>();
  const cacheService = {
    get: vi.fn(async (key: string) => cacheStore.get(key)),
    set: vi.fn(async (key: string, value: unknown) => void cacheStore.set(key, value)),
    del: vi.fn(async (key: string) => cacheStore.delete(key)),
    incr: vi.fn().mockResolvedValue(1),
  };
  const audit = { emitAtomic: vi.fn().mockResolvedValue(undefined) };
  const service = new LocalAuthService(
    prismaService as never,
    userService as never,
    cls as never,
    sessionStoreService as never,
    {} as never,
    cacheService as never,
    {} as never,
    { signinVerificationExpiresIn: '10m', signinVerificationMaxAttempts: 5 } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    audit as never
  );
  const rows = () => audit.emitAtomic.mock.calls.map(([row]) => row);
  return { service, update, userService, sessionStoreService, cacheStore, audit, rows };
};

describe('LocalAuthService password audit', () => {
  it('writes user.password.change once the password is changed, never the password', async () => {
    const fixture = await createFixture();

    await fixture.service.changePassword({ password: 'old-password', newPassword: 'new-pass1' });

    expect(fixture.update).toHaveBeenCalled();
    expect(fixture.sessionStoreService.clearByUserId).toHaveBeenCalledWith(USER_ID);
    expect(fixture.rows()).toEqual([
      expect.objectContaining({ action: 'user.password.change', resourceId: USER_ID }),
    ]);
    expect(JSON.stringify(fixture.rows())).not.toMatch(/password"|new-pass1|old-password/);
  });

  it('writes nothing when the current password is wrong', async () => {
    const fixture = await createFixture();

    await expect(
      fixture.service.changePassword({ password: 'guess', newPassword: 'new-pass1' })
    ).rejects.toThrow('Password is incorrect');
    expect(fixture.update).not.toHaveBeenCalled();
    expect(fixture.audit.emitAtomic).not.toHaveBeenCalled();
  });

  it('tells an account without a password that none is set, instead of failing the compare', async () => {
    const fixture = await createFixture({ password: null });

    await expect(
      fixture.service.changePassword({ password: 'anything1', newPassword: 'new-pass1' })
    ).rejects.toMatchObject({ message: 'Password is not set', status: 400 });
    expect(fixture.update).not.toHaveBeenCalled();
    expect(fixture.audit.emitAtomic).not.toHaveBeenCalled();
  });

  it('rejects a new password equal to the current one and keeps the sessions', async () => {
    const fixture = await createFixture();

    await expect(
      fixture.service.changePassword({ password: 'old-password', newPassword: 'old-password' })
    ).rejects.toThrow('New password must differ from the current one');
    expect(fixture.update).not.toHaveBeenCalled();
    expect(fixture.sessionStoreService.clearByUserId).not.toHaveBeenCalled();
    expect(fixture.audit.emitAtomic).not.toHaveBeenCalled();
  });

  it('writes user.password.reset for the owner of the emailed code', async () => {
    const fixture = await createFixture();
    fixture.cacheStore.set('reset-password-email:code123', { userId: USER_ID });

    await fixture.service.resetPassword('code123', 'new-pass1');

    expect(fixture.rows()).toEqual([
      { action: 'user.password.reset', resourceId: USER_ID, userId: USER_ID },
    ]);
  });

  it('writes nothing for an invalid reset code', async () => {
    const fixture = await createFixture();

    await expect(fixture.service.resetPassword('nope', 'new-pass1')).rejects.toThrow(
      'Token is invalid'
    );
    expect(fixture.audit.emitAtomic).not.toHaveBeenCalled();
  });

  it('writes user.password.create when a social-only account sets a password', async () => {
    const fixture = await createFixture({ password: null });

    await fixture.service.addPassword('new-pass1');

    expect(fixture.rows()).toEqual([
      expect.objectContaining({ action: 'user.password.create', resourceId: USER_ID }),
    ]);
  });

  it('writes nothing when the account already has a password', async () => {
    const fixture = await createFixture();

    await expect(fixture.service.addPassword('new-pass1')).rejects.toThrow(
      'Password is already set'
    );
    expect(fixture.audit.emitAtomic).not.toHaveBeenCalled();
  });
});

describe('LocalAuthService sign-in lockout', () => {
  const lockedOut = async (account?: { password?: string | null }) => {
    const fixture = await createFixture(account);
    fixture.cacheStore.set(`signin:attempts:${EMAIL}`, 4);
    fixture.cacheStore.set(`signin:lockout:${EMAIL}`, true);
    fixture.cacheStore.set('signin:lockout:someone-else@example.com', true);
    fixture.cacheStore.set('reset-password-email:code123', { userId: USER_ID });
    const locks = () => [...fixture.cacheStore.keys()].filter((key) => key.startsWith('signin:'));
    return { ...fixture, locks };
  };

  it('ends for the account when its password is reset, changed or first set', async () => {
    const reset = await lockedOut();
    await reset.service.resetPassword('code123', 'new-pass1');

    const changed = await lockedOut();
    await changed.service.changePassword({ password: 'old-password', newPassword: 'new-pass1' });

    const added = await lockedOut({ password: null });
    await added.service.addPassword('new-pass1');

    for (const { locks } of [reset, changed, added]) {
      expect(locks()).toEqual(['signin:lockout:someone-else@example.com']);
    }
  });

  it('stays when the password does not change after all', async () => {
    const fixture = await lockedOut();
    const before = fixture.locks();

    await expect(fixture.service.resetPassword('nope', 'new-pass1')).rejects.toThrow();
    await expect(
      fixture.service.changePassword({ password: 'guess', newPassword: 'new-pass1' })
    ).rejects.toThrow();

    expect(fixture.locks()).toEqual(before);
  });
});

describe('LocalAuthService.signinWithCode failure audit', () => {
  it('records a wrong code as bad-code', async () => {
    const fixture = await createFixture();
    fixture.cacheStore.set(`auth:signin-code:${EMAIL}`, { code: '123456', email: EMAIL });

    await expect(fixture.service.signinWithCode(EMAIL, '000000')).rejects.toThrow(
      'Verification code is invalid'
    );
    expect(fixture.userService.recordSigninFailure).toHaveBeenCalledWith({
      email: EMAIL,
      method: 'email-code',
      reason: 'bad-code',
    });
    expect(fixture.userService.refreshLastSignTime).not.toHaveBeenCalled();
  });

  it('leaves the reason to the account state once the code was right', async () => {
    const fixture = await createFixture();
    fixture.userService.getUserByEmail.mockResolvedValue({
      id: USER_ID,
      email: EMAIL,
      password: 'hash',
      accounts: [],
      deactivatedTime: new Date(),
    });
    fixture.cacheStore.set(`auth:signin-code:${EMAIL}`, { code: '123456', email: EMAIL });

    await expect(fixture.service.signinWithCode(EMAIL, '123456')).rejects.toThrow('deactivated');
    expect(fixture.userService.recordSigninFailure).toHaveBeenCalledWith({
      email: EMAIL,
      method: 'email-code',
      reason: undefined,
    });
  });

  it('records nothing on a successful code sign-in', async () => {
    const fixture = await createFixture();
    fixture.cacheStore.set(`auth:signin-code:${EMAIL}`, { code: '123456', email: EMAIL });

    await fixture.service.signinWithCode(EMAIL, '123456');

    expect(fixture.userService.refreshLastSignTime).toHaveBeenCalledWith(USER_ID);
    expect(fixture.userService.recordSigninFailure).not.toHaveBeenCalled();
  });
});

describe('LocalAuthService.signup claiming an invited account', () => {
  const placeholderId = 'usrInvitee';
  const inviteeEmail = 'invitee@example.com';
  type IRow = Record<string, unknown>;
  const matches = (row: IRow, where: IRow) =>
    Object.entries(where).every(([key, value]) => row[key] === value);

  const createSignupFixture = ({
    disallowSignUp = true,
    enableEmailVerification = false,
  }: { disallowSignUp?: boolean; enableEmailVerification?: boolean } = {}) => {
    const invitations: IRow[] = [];
    const records: IRow[] = [];
    const placeholder = { id: placeholderId, email: inviteeEmail, password: null, accounts: [] };
    const update = vi.fn().mockResolvedValue(placeholder);
    const invitationFindFirst = vi.fn(async ({ where }: { where: IRow }) =>
      invitations.find((row) => matches(row, where))
    );
    const recordFindFirst = vi.fn(async ({ where }: { where: IRow }) =>
      records.find((row) => matches(row, where))
    );
    const prismaService = {
      invitation: { findFirst: invitationFindFirst },
      invitationRecord: { findFirst: recordFindFirst },
      $tx: vi.fn(async (fn: (prisma: unknown) => unknown) => fn({ user: { update } })),
    };
    const userService = {
      getUserByEmail: vi.fn().mockResolvedValue(placeholder),
      throwIfEmailDeniedByRiskControl: vi.fn().mockResolvedValue(undefined),
      applySignupAttribution: vi.fn(),
      recordSignup: vi.fn().mockResolvedValue(undefined),
      createUserWithSettingCheck: vi.fn(),
    };
    const settingService = {
      getSetting: vi.fn().mockResolvedValue({ disallowSignUp, enableEmailVerification }),
    };
    const turnstileService = { isTurnstileEnabled: () => false };
    const service = new LocalAuthService(
      prismaService as never,
      userService as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      settingService as never,
      turnstileService as never,
      {} as never
    );
    const invite = (id: string, accepter: string, type = 'email') => {
      invitations.push({ id, type, deletedTime: null });
      records.push({ invitationId: id, accepter, type });
      return { invitationId: id, invitationCode: generateInvitationCode(id) };
    };
    const signup = (invitation?: { invitationId: string; invitationCode: string }) =>
      service.signup({ email: inviteeEmail, password: 'Passw0rd!', invitation });
    return { service, update, invitations, invite, signup, invitationFindFirst };
  };

  it('turns away a claim without the invitation while sign-up is closed', async () => {
    const fixture = createSignupFixture();
    fixture.invite('invEmail', placeholderId);

    await expect(fixture.signup()).rejects.toThrow('disallow sign up');
    expect(fixture.update).not.toHaveBeenCalled();
  });

  it('lets the invitee claim the account with the link mailed for it', async () => {
    const fixture = createSignupFixture();
    const invitation = fixture.invite('invEmail', placeholderId);

    await fixture.signup(invitation);

    expect(fixture.update).toHaveBeenCalledTimes(1);
  });

  it('does not take a link of another invitee, a link invitation, a withdrawn one or a forged code', async () => {
    const fixture = createSignupFixture();
    const otherInvitee = fixture.invite('invOther', 'usrSomeoneElse');
    const shareLink = fixture.invite('invLink', placeholderId, 'link');
    const withdrawn = fixture.invite('invWithdrawn', placeholderId);
    fixture.invitations.find((row) => row.id === 'invWithdrawn')!.deletedTime = new Date();
    const own = fixture.invite('invEmail', placeholderId);

    for (const invitation of [
      otherInvitee,
      shareLink,
      withdrawn,
      { invitationId: own.invitationId, invitationCode: generateInvitationCode('invOther') },
    ]) {
      await expect(fixture.signup(invitation)).rejects.toThrow('disallow sign up');
    }
    expect(fixture.update).not.toHaveBeenCalled();
  });

  it('asks nothing more while sign-up is open', async () => {
    const fixture = createSignupFixture({ disallowSignUp: false });

    await fixture.signup();

    expect(fixture.update).toHaveBeenCalledTimes(1);
    expect(fixture.invitationFindFirst).not.toHaveBeenCalled();
  });

  it('takes the mailed code instead when Email Verification is on', async () => {
    const fixture = createSignupFixture({ enableEmailVerification: true });
    // verifySignup has checked the code sent to the address by then.
    const service = fixture.service as unknown as { verifySignup: () => Promise<void> };
    vi.spyOn(service, 'verifySignup').mockResolvedValue(undefined);

    await fixture.signup();

    expect(fixture.update).toHaveBeenCalledTimes(1);
  });
});

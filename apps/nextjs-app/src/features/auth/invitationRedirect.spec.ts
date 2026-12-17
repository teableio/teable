import { describe, expect, it } from 'vitest';
import { getInvitationFromRedirect } from './invitationRedirect';

describe('getInvitationFromRedirect', () => {
  it('reads the invitation of an invite link', () => {
    expect(getInvitationFromRedirect('/invite?invitationId=invA&invitationCode=c0de')).toEqual({
      invitationId: 'invA',
      invitationCode: 'c0de',
    });
  });

  it('reads nothing when the redirect is no invite link', () => {
    expect(getInvitationFromRedirect(undefined)).toBeUndefined();
    expect(getInvitationFromRedirect('/space')).toBeUndefined();
    expect(getInvitationFromRedirect('/invite?invitationId=invA')).toBeUndefined();
    expect(getInvitationFromRedirect('/invite?invitationId=&invitationCode=c0de')).toBeUndefined();
  });
});

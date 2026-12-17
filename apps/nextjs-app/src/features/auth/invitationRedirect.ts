/**
 * The invitation an invite link carries (`/invite?invitationId=…&invitationCode=…`), when
 * sign-in or sign-up was reached from one through `redirect`.
 */
export const getInvitationFromRedirect = (
  redirect: string | undefined
): { invitationId: string; invitationCode: string } | undefined => {
  if (!redirect) return undefined;
  try {
    const base =
      typeof window !== 'undefined' ? window.location.origin : 'https://placeholder.local';
    const { searchParams } = new URL(redirect, base);
    const invitationId = searchParams.get('invitationId');
    const invitationCode = searchParams.get('invitationCode');
    return invitationId && invitationCode ? { invitationId, invitationCode } : undefined;
  } catch {
    return undefined;
  }
};

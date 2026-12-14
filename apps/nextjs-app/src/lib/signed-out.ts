/**
 * Marks the login page as reached by signing out.
 *
 * An instance whose only way in is one social provider sends the login page straight to that
 * provider. Right after a sign-out the provider's own session is usually still alive, so that
 * redirect would sign the user back in at once; with this mark the login page is shown instead.
 */
export const SIGNED_OUT_QUERY = 'signedOut';

export const SIGNED_OUT_LOGIN_PATH = `/auth/login?${SIGNED_OUT_QUERY}=1`;

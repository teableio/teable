/**
 * The cache keys that count an account's wrong passwords and lock its sign-in. The account is
 * looked up by its email in any case, so the keys take it in lower case too: typed differently it
 * would be counted a second time, and that count would outlive a reset of the password.
 */
export const signinLockoutKeys = (email: string) => {
  const account = email.toLowerCase();
  return {
    attempts: `signin:attempts:${account}`,
    lockout: `signin:lockout:${account}`,
  } as const;
};

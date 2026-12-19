/* eslint-disable @typescript-eslint/naming-convention */
import { Inject } from '@nestjs/common';
import type { ConfigType } from '@nestjs/config';
import { registerAs } from '@nestjs/config';
import { resolveCipherEntries } from './secrets/resolve-cipher-entries';
import { resolveSecret } from './secrets/resolve-secret';
import { SECRET_SPECS } from './secrets/secret-specs';

const getCookieSecure = (value: string | undefined) => {
  if (!value) {
    return undefined;
  }
  if (value === 'auto') {
    return 'auto' as const;
  }
  return value === 'true';
};

/**
 * The Sign in with Apple `.p8` key is multi-line PEM. Env files usually carry it
 * either with `\n` escapes or base64-encoded on a single line; accept all three.
 */
export const normalizePemPrivateKey = (value: string | undefined) => {
  const raw = value?.trim();
  if (!raw) {
    return undefined;
  }
  const unescaped = raw.replaceAll('\\n', '\n');
  if (unescaped.includes('-----BEGIN')) {
    return unescaped;
  }
  return Buffer.from(unescaped, 'base64').toString('utf8');
};

/** `BACKEND_APPLE_CLIENT` is `<Services ID>:<Team ID>:<Key ID>`; the shape is enforced by env validation. */
export const parseAppleClient = (value: string | undefined) => {
  const [clientID, teamID, keyID] = (value ?? '').split(':').map((part) => part.trim());
  return {
    clientID: clientID || undefined,
    teamID: teamID || undefined,
    keyID: keyID || undefined,
  };
};

// Secret resolution and policy live in ./secrets (secret-specs.ts is the
// single source of truth; secrets-policy.ts enforces production policy).
export const authConfig = registerAs('auth', () => ({
  jwt: {
    secret: resolveSecret(SECRET_SPECS.jwtSecret),
    // Verify-only fallback for PLANNED rotations of BACKEND_JWT_SECRET:
    // TeableJwtService signs with `secret` and verifies against both. A leaked
    // secret must be hard-cut (never listed here) — see features/auth/jwt.
    oldSecret: process.env.BACKEND_JWT_SECRET_OLD,
    expiresIn: process.env.BACKEND_JWT_EXPIRES_IN ?? '20d',
  },
  session: {
    secret: resolveSecret(SECRET_SPECS.sessionSecret),
    // Verify-only fallback accepted while rotating BACKEND_SESSION_SECRET.
    // express-session validates a signed cookie against every secret in the
    // array (first entry signs new cookies), so existing sessions survive.
    oldSecret: process.env.BACKEND_SESSION_SECRET_OLD,
    expiresIn: process.env.BACKEND_SESSION_EXPIRES_IN ?? '7d',
    cookie: {
      secure: getCookieSecure(process.env.BACKEND_SESSION_COOKIE_SECURE),
    },
  },
  accessToken: {
    prefix: 'teable',
    encryption: {
      // Tokens are in users' hands and can never be re-encrypted: after a
      // rotation the previous pair stays pinned in *_OLD until every token
      // issued under it is expired or revoked.
      entries: resolveCipherEntries({
        algorithm: process.env.BACKEND_ACCESS_TOKEN_ENCRYPTION_ALGORITHM ?? 'aes-128-cbc',
        keySpec: SECRET_SPECS.accessTokenEncryptionKey,
        ivSpec: SECRET_SPECS.accessTokenEncryptionIv,
        // A token only wraps its random sign, which validation compares with
        // the stored one, so the public pair left decrypt-only forges nothing.
        keepLegacyForDecrypt: true,
      }),
    },
  },
  resetPasswordEmailExpiresIn:
    process.env.BACKEND_EMAIL_CODE_EXPIRES_IN ??
    process.env.BACKEND_RESET_PASSWORD_EMAIL_EXPIRES_IN ??
    '30m',
  signupVerificationExpiresIn:
    process.env.BACKEND_EMAIL_CODE_EXPIRES_IN ??
    process.env.BACKEND_SIGNUP_VERIFICATION_EXPIRES_IN ??
    '30m',
  signinVerificationExpiresIn:
    process.env.BACKEND_EMAIL_CODE_EXPIRES_IN ??
    process.env.BACKEND_SIGNIN_VERIFICATION_EXPIRES_IN ??
    '10m',
  // Wrong guesses allowed per email one-time code (sign-in, sign-up,
  // change-email) before it is discarded.
  signinVerificationMaxAttempts: Number(process.env.BACKEND_SIGNIN_VERIFICATION_MAX_ATTEMPTS ?? 5),
  socialAuthProviders: process.env.SOCIAL_AUTH_PROVIDERS?.split(',') ?? [],
  // Same switch that gates LocalAuthModule registration in auth.module.ts
  passwordLoginDisabled: process.env.PASSWORD_LOGIN_DISABLED === 'true',
  mockatoo: {
    // Explicit opt-in keeps local defaults unchanged and production can never use the mock.
    enabled: process.env.NODE_ENV !== 'production' && process.env.MOCKATOO_ENABLED === 'true',
    origin: process.env.MOCKATOO_URL ?? 'https://app.mockatoo.globalunderdog.com',
  },
  github: {
    clientID: process.env.BACKEND_GITHUB_CLIENT_ID,
    clientSecret: process.env.BACKEND_GITHUB_CLIENT_SECRET,
    callbackURL: process.env.BACKEND_GITHUB_CALLBACK_URL,
  },
  google: {
    clientID: process.env.BACKEND_GOOGLE_CLIENT_ID,
    clientSecret: process.env.BACKEND_GOOGLE_CLIENT_SECRET,
    callbackURL: process.env.BACKEND_GOOGLE_CALLBACK_URL,
  },
  apple: {
    // Sign in with Apple, web flow. The Services ID (not the app bundle id) is the OAuth
    // client id; Team ID and Key ID belong to the .p8 key in BACKEND_APPLE_PRIVATE_KEY.
    // The callback is `${PUBLIC_ORIGIN}/api/auth/apple/callback` (see AppleStrategy),
    // registered with Apple as a Return URL of the Services ID.
    ...parseAppleClient(process.env.BACKEND_APPLE_CLIENT),
    privateKey: normalizePemPrivateKey(process.env.BACKEND_APPLE_PRIVATE_KEY),
  },
  oidc: {
    issuer: process.env.BACKEND_OIDC_ISSUER,
    authorizationURL: process.env.BACKEND_OIDC_AUTHORIZATION_URL,
    tokenURL: process.env.BACKEND_OIDC_TOKEN_URL,
    userInfoURL: process.env.BACKEND_OIDC_USER_INFO_URL,
    clientID: process.env.BACKEND_OIDC_CLIENT_ID,
    clientSecret: process.env.BACKEND_OIDC_CLIENT_SECRET,
    callbackURL: process.env.BACKEND_OIDC_CALLBACK_URL,
    other: process.env.BACKEND_OIDC_OTHER ? JSON.parse(process.env.BACKEND_OIDC_OTHER) : {},
  },
  mobileAuth: {
    // URL schemes the mobile sign-in may hand a code to (`teable://auth/callback`). The
    // official app registers `teable`; a fork with its own scheme lists it here.
    redirectSchemes: (process.env.MOBILE_AUTH_REDIRECT_SCHEMES ?? 'teable')
      .split(',')
      .map((scheme) => scheme.trim().toLowerCase())
      .filter(Boolean),
    codeExpiresInSeconds: 5 * 60,
    webSessionCodeExpiresInSeconds: 2 * 60,
  },
  // Password sign-in lockout: `maxLoginAttempts` wrong passwords for one email
  // within the window lock further wrong guesses out for `accountLockoutMinutes`.
  // On by default; SIGNIN_ACCOUNT_LOCKOUT_ENABLED=false turns it off.
  signin: {
    lockoutEnabled: process.env.SIGNIN_ACCOUNT_LOCKOUT_ENABLED?.toLowerCase() !== 'false',
    maxLoginAttempts: Number(process.env.SIGNIN_MAX_LOGIN_ATTEMPTS ?? 5),
    accountLockoutMinutes: Number(process.env.SIGNIN_ACCOUNT_LOCKOUT_MINUTES ?? 15),
  },
}));

export const AuthConfig = () => Inject(authConfig.KEY);

export type IAuthConfig = ConfigType<typeof authConfig>;

export function mockatooOAuthConfig(
  provider: 'github' | 'google',
  config: IAuthConfig['mockatoo']
) {
  if (!config.enabled) {
    return {};
  }

  const paths = {
    github: {
      authorizationURL: '/github/login/oauth/authorize',
      tokenURL: '/github/login/oauth/access_token',
      userProfileURL: '/github/api/v3/user',
    },
    google: {
      authorizationURL: '/google/oauth2/v2/auth',
      tokenURL: '/google/oauth2/v4/token',
      userProfileURL: '/google/oauth2/v2/userinfo',
    },
  }[provider];

  return {
    clientID: 'mockatoo',
    clientSecret: 'mockatoo-secret',
    ...Object.fromEntries(
      Object.entries(paths).map(([key, path]) => [key, new URL(path, config.origin).href])
    ),
  };
}

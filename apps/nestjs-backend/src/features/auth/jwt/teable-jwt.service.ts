import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { JwtSignOptions, JwtVerifyOptions } from '@nestjs/jwt';
import { JwtService, NotBeforeError, TokenExpiredError } from '@nestjs/jwt';
import { AuthConfig, IAuthConfig } from '../../../configs/auth.config';

const HMAC_KEY_BYTES = 32;

/**
 * The single JWT facade for everything signed with the instance JWT secret,
 * with express-session-style secret-array semantics: index 0 signs every new
 * token, and a token verifies if ANY listed secret matches. A planned rotation
 * (new BACKEND_JWT_SECRET, previous value in BACKEND_JWT_SECRET_OLD) therefore
 * keeps outstanding tokens valid until they expire, across every consumer.
 *
 * Rotation discipline: this array is for PLANNED rotations only. A leaked
 * secret must be dropped from the list entirely (hard cut) — keeping it
 * verifiable would let the holder forge any token, including self-contained
 * payloads like email verification codes and temp tokens.
 *
 * Tokens expire after BACKEND_JWT_EXPIRES_IN by default; sign sites either
 * pass their own expiresIn or put an absolute `exp` claim in the payload
 * (jsonwebtoken rejects expiresIn when the payload already carries exp).
 *
 * The same secrets also key hmac()/matchesHmac(), for values that must be
 * bound to the instance without being reversible (e.g. the share-password
 * hash in share cookies).
 */
@Injectable()
export class TeableJwtService {
  private readonly bare = new JwtService({});
  /** index 0 signs; every entry verifies */
  private readonly secrets: readonly string[];
  private readonly defaultExpiresIn: string;
  /** HMAC keys per purpose, one per listed secret, in the same order */
  private readonly hmacKeys = new Map<string, readonly Buffer[]>();

  constructor(@AuthConfig() authConfig: IAuthConfig) {
    const { secret, oldSecret, expiresIn } = authConfig.jwt;
    this.secrets = oldSecret ? [secret, oldSecret] : [secret];
    this.defaultExpiresIn = expiresIn;
  }

  private signOptions(payload: Buffer | object, options?: JwtSignOptions): JwtSignOptions {
    const merged: JwtSignOptions = { ...options, secret: this.secrets[0] };
    if (merged.expiresIn === undefined && !(Buffer.isBuffer(payload) || 'exp' in payload)) {
      merged.expiresIn = this.defaultExpiresIn;
    }
    return merged;
  }

  sign(payload: Buffer | object, options?: JwtSignOptions): string {
    return this.bare.sign(payload, this.signOptions(payload, options));
  }

  signAsync(payload: Buffer | object, options?: JwtSignOptions): Promise<string> {
    return this.bare.signAsync(payload, this.signOptions(payload, options));
  }

  verify<T extends object>(token: string, options?: JwtVerifyOptions): T {
    let lastError: unknown;
    for (const secret of this.secrets) {
      try {
        return this.bare.verify<T>(token, { ...options, secret });
      } catch (error) {
        // Expired / not-before means the signature DID match this secret;
        // older secrets cannot make such a token valid — surface it as-is.
        if (error instanceof TokenExpiredError || error instanceof NotBeforeError) {
          throw error;
        }
        lastError = error;
      }
    }
    throw lastError;
  }

  async verifyAsync<T extends object>(token: string, options?: JwtVerifyOptions): Promise<T> {
    let lastError: unknown;
    for (const secret of this.secrets) {
      try {
        return await this.bare.verifyAsync<T>(token, { ...options, secret });
      } catch (error) {
        // Same expiry short-circuit as verify() above.
        if (error instanceof TokenExpiredError || error instanceof NotBeforeError) {
          throw error;
        }
        lastError = error;
      }
    }
    throw lastError;
  }

  /**
   * Keys derived per purpose, so an hmac() digest never equals a JWT signature
   * or a digest made for another purpose with the same secret.
   */
  private hmacKeysFor(purpose: string): readonly Buffer[] {
    let keys = this.hmacKeys.get(purpose);
    if (!keys) {
      keys = this.secrets.map((secret) =>
        Buffer.from(hkdfSync('sha256', secret, '', `teable:hmac:${purpose}`, HMAC_KEY_BYTES))
      );
      this.hmacKeys.set(purpose, keys);
    }
    return keys;
  }

  /** Hex HMAC-SHA256 of input under the signing secret's key for `purpose`. */
  hmac(purpose: string, input: string): string {
    return createHmac('sha256', this.hmacKeysFor(purpose)[0]).update(input).digest('hex');
  }

  /** hmac(purpose, input) under every listed secret, the signing one first. */
  hmacs(purpose: string, input: string): string[] {
    return this.hmacKeysFor(purpose).map((key) =>
      createHmac('sha256', key).update(input).digest('hex')
    );
  }

  /**
   * Whether digest is hmac(purpose, input) under ANY listed secret, so a
   * planned rotation keeps stored digests valid. Compared in constant time.
   */
  matchesHmac(purpose: string, input: string, digest: string): boolean {
    const given = Buffer.from(digest);
    return this.hmacKeysFor(purpose).some((key) => {
      const expected = Buffer.from(createHmac('sha256', key).update(input).digest('hex'));
      return expected.length === given.length && timingSafeEqual(expected, given);
    });
  }

  /**
   * Which listed secret signed this token, ignoring expiry — rotation tooling
   * uses it to find stored long-lived credentials (e.g. App.accessToken) that
   * still depend on the previous secret and must be re-minted before
   * BACKEND_JWT_SECRET_OLD is removed.
   */
  async classifySigningSecret(token: string): Promise<'current' | 'old' | 'none'> {
    const hs256 = this.classifyHs256(token);
    if (hs256) return hs256;
    for (const [index, secret] of this.secrets.entries()) {
      try {
        await this.bare.verifyAsync(token, { secret, ignoreExpiration: true });
        return index === 0 ? 'current' : 'old';
      } catch {
        // try the next secret
      }
    }
    return 'none';
  }

  /**
   * The HS256 tokens this service signs, attributed with one HMAC per secret:
   * the admin JWT credentials page classifies every app of the instance on each
   * listing, and a full jsonwebtoken verify (a thrown error per secret that
   * did not sign) blocks the event loop for seconds at tens of thousands of
   * apps. Same comparison jws makes: the recomputed base64url signature
   * against the token's. undefined leaves any other token to jsonwebtoken.
   */
  private classifyHs256(token: string): 'current' | 'old' | 'none' | undefined {
    const parts = token.split('.');
    if (parts.length !== 3) return undefined;
    const [header, payload, signature] = parts;
    try {
      if (JSON.parse(Buffer.from(header, 'base64url').toString('utf8'))?.alg !== 'HS256') {
        return undefined;
      }
    } catch {
      return undefined;
    }
    const given = Buffer.from(signature);
    for (const [index, secret] of this.secrets.entries()) {
      const expected = Buffer.from(
        createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url')
      );
      if (expected.length === given.length && timingSafeEqual(expected, given)) {
        return index === 0 ? 'current' : 'old';
      }
    }
    return 'none';
  }

  /**
   * passport-jwt secretOrKeyProvider with the same array semantics: attributes
   * the raw token to the listed secret that SIGNED it (ignoring expiry, like
   * classifySigningSecret), falling back to the primary for tokens no listed
   * secret signed. Validity is passport's job — it re-verifies fully with the
   * returned secret, so an expired old-secret token is reported as expired
   * instead of as a bad signature against the primary.
   */
  passportSecretProvider() {
    return (
      _req: unknown,
      rawJwtToken: string,
      done: (err: unknown, secretOrKey?: string) => void
    ): void => {
      void (async () => {
        for (const secret of this.secrets) {
          try {
            await this.bare.verifyAsync(rawJwtToken, { secret, ignoreExpiration: true });
            done(null, secret);
            return;
          } catch {
            // try the next secret
          }
        }
        done(null, this.secrets[0]);
      })();
    };
  }
}

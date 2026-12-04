import { createRequire } from 'node:module';
import * as ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { RemoteHttpError } from './adapters/v2-http';
import {
  digestTeableError,
  domainErrorHttpStatus,
  isNormalizedDomainError,
  isTeableDomainError,
  type NormalizedDomainError,
  parseTeableHttpErrorPayload,
  TeableDomainError,
  toTeableDomainError,
} from './core/errors';
import { NEXTJS_RUNTIME_TEMPLATES } from './generated/nextjs-runtime-templates';

const nodeRequire = createRequire(import.meta.url);

function loadCjsModule(
  source: string,
  extraModules: Readonly<Record<string, unknown>>
): Readonly<Record<string, unknown>> {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  });
  const mod = { exports: {} };
  const localRequire = (spec: string): unknown => {
    if (spec in extraModules) return extraModules[spec];
    if (spec === 'effect' || spec.startsWith('effect/')) return nodeRequire(spec);
    return nodeRequire(spec);
  };
  const fn = new Function('exports', 'module', 'require', outputText);
  fn(mod.exports, mod, localRequire);
  const exportsVal: unknown = mod.exports;
  if (typeof exportsVal !== 'object' || exportsVal === null) {
    throw new Error('Expected CommonJS module exports object');
  }
  return Object.fromEntries(Object.entries(exportsVal));
}

const runtimeMod = loadCjsModule(NEXTJS_RUNTIME_TEMPLATES['runtime.ts'], {});
const remoteBridgeMod = loadCjsModule(NEXTJS_RUNTIME_TEMPLATES['remote-bridge.ts'], {
  './runtime': runtimeMod,
});

function constructClass(
  mod: Readonly<Record<string, unknown>>,
  exportName: string,
  ...args: unknown[]
): unknown {
  const ctor = mod[exportName];
  if (typeof ctor !== 'function') {
    throw new Error(`Expected constructor export ${exportName}`);
  }
  return Reflect.construct(ctor, args);
}

function callFn(
  mod: Readonly<Record<string, unknown>>,
  exportName: string,
  ...args: unknown[]
): unknown {
  const fn = mod[exportName];
  if (typeof fn !== 'function') {
    throw new Error(`Expected function export ${exportName}`);
  }
  return Reflect.apply(fn, undefined, args);
}

function isNormalizedLike(value: unknown): value is NormalizedDomainError {
  return isNormalizedDomainError(value);
}

describe('unified Teable domain error digestion', () => {
  it('digests 402 maxRows quota exceeded during seed with actionable --skip-seed suggestion', () => {
    const body = {
      message: 'Exceed the maximum number of rows',
      status: 402,
      code: 'payment_required',
      data: {
        feature: 'maxRows',
        limit: 1000,
        current: 4774,
        localization: {
          i18nKey: 'httpErrors.billing.exceedMaxRowLimit',
          context: { maxRowCount: 1000 },
        },
      },
    };

    const norm = digestTeableError(undefined, { status: 402, body, stage: 'seed' });
    expect(norm._tag).toBe('QuotaExceeded');
    expect(norm.code).toBe('QUOTA_EXCEEDED');
    expect(norm.category).toBe('billing');
    expect(norm.httpStatus).toBe(402);
    expect(norm.retryable).toBe(false);
    expect(norm.stage).toBe('seed');
    expect(norm.feature).toBe('maxRows');
    expect(norm.limit).toBe(1000);
    expect(norm.current).toBe(4774);
    expect(norm.sourceCode).toBe('payment_required');
    expect(norm.message).toBe('Exceed the maximum number of rows (4774 / 1000)');
    expect(norm.suggestion?.some((s) => s.includes('--skip-seed'))).toBe(true);
    expect(isNormalizedDomainError(norm)).toBe(true);
  });

  it('digests 402 feature upgradeRequired during authority with --skip-authority suggestion', () => {
    const body = {
      message: 'Need to upgrade the subscription to use this feature',
      status: 402,
      code: 'payment_required',
      data: {
        feature: 'advancedPermissionsEnable',
        localization: { i18nKey: 'httpErrors.billing.upgradeRequired' },
      },
    };

    const err = toTeableDomainError(
      {
        isAxiosError: true,
        response: { status: 402, data: body },
        teableEndpoint: 'https://pr-cloud-4714.preview.teable.cn',
        teableEndpointSource: 'env',
      },
      { stage: 'authority' }
    );
    expect(isTeableDomainError(err)).toBe(true);
    expect(err._tag).toBe('FeatureUnavailable');
    expect(err.code).toBe('FEATURE_UNAVAILABLE');
    expect(err.category).toBe('billing');
    expect(err.httpStatus).toBe(402);
    expect(err.status).toBe(402);
    expect(err.stage).toBe('authority');
    expect(err.feature).toBe('advancedPermissionsEnable');
    expect(err.teableEndpoint).toBe('https://pr-cloud-4714.preview.teable.cn');
    expect(err.teableEndpointSource).toBe('env');
    expect(err.suggestion?.some((s) => s.includes('--skip-authority'))).toBe(true);
    expect(JSON.stringify(err.toJSON())).toContain('"FEATURE_UNAVAILABLE"');

    // @teable/openapi / createAxios wraps responses as @teable/core HttpError (Error + { status, code, data }, non-enumerable message)
    const coreHttpError = Object.assign(new Error(body.message), {
      status: 402,
      code: 'payment_required',
      data: body.data,
    });
    const digestedCoreHttp = toTeableDomainError(coreHttpError, { stage: 'authority' });
    expect(digestedCoreHttp).toMatchObject({
      _tag: 'FeatureUnavailable',
      code: 'FEATURE_UNAVAILABLE',
      category: 'billing',
      httpStatus: 402,
      stage: 'authority',
      feature: 'advancedPermissionsEnable',
      sourceCode: 'payment_required',
      message: 'Need to upgrade the subscription to use this feature',
    });
    expect(digestedCoreHttp.suggestion?.some((s) => s.includes('--skip-authority'))).toBe(true);
  });

  it('digests credit_limit_exceeded and user_limit_exceeded billing errors', () => {
    const credit = digestTeableError(undefined, {
      status: 402,
      body: { message: 'Credits exhausted', status: 402, code: 'credit_limit_exceeded' },
    });
    expect(credit._tag).toBe('CreditLimitExceeded');
    expect(credit.code).toBe('CREDIT_LIMIT_EXCEEDED');
    expect(credit.httpStatus).toBe(402);

    const seats = digestTeableError(undefined, {
      status: 460,
      body: { message: 'Seat limit exceeded', status: 460, code: 'user_limit_exceeded' },
    });
    expect(seats._tag).toBe('UserLimitExceeded');
    expect(seats.code).toBe('USER_LIMIT_EXCEEDED');
    expect(seats.category).toBe('billing');
  });

  it('digests validation.field.not_null (collaborator hint) and validation.field.unique', () => {
    const notNullBody = {
      message: 'Cannot create record: field "负责销售" violates not-null constraint',
      status: 400,
      code: 'validation_error',
      data: {
        domainCode: 'validation.field.not_null',
        domainTags: ['validation'],
        details: { fieldId: 'fld1', fieldName: '负责销售', fieldType: 'user' },
        localization: {
          i18nKey: 'httpErrors.custom.recordFieldValueNotNull',
          context: { fieldName: '负责销售' },
        },
      },
    };
    const notNullErr = digestTeableError(undefined, {
      status: 400,
      body: notNullBody,
      stage: 'seed',
    });
    expect(notNullErr._tag).toBe('NotNullViolation');
    expect(notNullErr.code).toBe('NOT_NULL_VIOLATION');
    expect(notNullErr.category).toBe('validation');
    expect(notNullErr.httpStatus).toBe(400);
    expect(notNullErr.field).toBe('负责销售');
    expect(notNullErr.fieldId).toBe('fld1');
    expect(notNullErr.fieldType).toBe('user');
    expect(notNullErr.suggestion?.some((s) => s.includes('Teable.user()'))).toBe(true);

    const uniqueBody = {
      message: 'Cannot complete insert: field fldEmail must have a unique value',
      status: 400,
      code: 'validation_error',
      data: {
        domainCode: 'validation.field.unique',
        domainTags: ['validation'],
        details: { fieldId: 'fldEmail', fieldName: '邮箱' },
        localization: {
          i18nKey: 'httpErrors.custom.recordFieldValueDuplicate',
          context: { fieldName: '邮箱' },
        },
      },
    };
    const uniqueErr = digestTeableError(undefined, {
      status: 400,
      body: uniqueBody,
      stage: 'seed',
    });
    expect(uniqueErr._tag).toBe('UniqueViolation');
    expect(uniqueErr.code).toBe('UNIQUE_VIOLATION');
    expect(uniqueErr.category).toBe('conflict');
    expect(uniqueErr.httpStatus).toBe(409);
    expect(uniqueErr.field).toBe('邮箱');
  });

  it('digests 401/403/404/409/413/429/503/504 and network/TLS errors cleanly', () => {
    expect(
      digestTeableError(undefined, {
        status: 401,
        body: { code: 'APP_HOST_MISSING_SESSION', status: 401, message: 'Missing app session' },
      })
    ).toMatchObject({
      _tag: 'Unauthorized',
      code: 'UNAUTHORIZED',
      httpStatus: 401,
      retryable: false,
    });

    expect(
      digestTeableError(undefined, { status: 403, body: { message: 'Denied' } })
    ).toMatchObject({ _tag: 'Forbidden', code: 'FORBIDDEN', httpStatus: 403, retryable: false });
    expect(
      digestTeableError(undefined, { status: 404, body: { message: 'Missing' } })
    ).toMatchObject({ _tag: 'NotFound', code: 'NOT_FOUND', httpStatus: 404, retryable: false });
    expect(digestTeableError(undefined, { status: 409, body: { message: 'Race' } })).toMatchObject({
      _tag: 'Conflict',
      code: 'CONFLICT',
      httpStatus: 409,
      retryable: false,
    });
    expect(
      digestTeableError(undefined, { status: 413, body: { message: 'Too big' } })
    ).toMatchObject({
      _tag: 'PayloadTooLarge',
      code: 'PAYLOAD_TOO_LARGE',
      httpStatus: 413,
      retryable: false,
    });
    expect(
      digestTeableError(undefined, { status: 429, body: { message: 'Slow down' } })
    ).toMatchObject({
      _tag: 'RateLimited',
      code: 'RATE_LIMITED',
      httpStatus: 429,
      retryable: true,
    });
    expect(
      digestTeableError(undefined, {
        status: 503,
        body: {
          ok: false,
          error: { code: 'table.provision_pending', message: 'Pending', tags: [] },
        },
      })
    ).toMatchObject({
      _tag: 'ServiceUnavailable',
      code: 'SERVICE_UNAVAILABLE',
      httpStatus: 503,
      retryable: true,
      sourceCode: 'table.provision_pending',
    });
    expect(
      digestTeableError(undefined, { status: 504, body: { message: 'Gateway timeout' } })
    ).toMatchObject({ _tag: 'Timeout', code: 'TIMEOUT', httpStatus: 504, retryable: true });
    expect(
      digestTeableError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
    ).toMatchObject({
      _tag: 'NetworkError',
      code: 'NETWORK_ERROR',
      httpStatus: 503,
      retryable: true,
    });
    const tlsErr = digestTeableError(new Error('write EPROTO SSL routines:wrong version number'));
    expect(tlsErr._tag).toBe('NetworkError');
    expect(tlsErr.suggestion?.[0]).toContain('http:// rather than https://');
  });

  it('preserves custom domain rejections and unwraps Effect wrapper errors', () => {
    const custom = digestTeableError({ _tag: 'InsufficientStock', message: 'Only 2 left' });
    expect(custom).toMatchObject({
      _tag: 'InsufficientStock',
      code: 'INSUFFICIENT_STOCK',
      category: 'domain',
      httpStatus: 409,
      retryable: false,
      message: 'Only 2 left',
    });

    const wrapped = digestTeableError({
      _tag: 'DomainCommandError',
      code: 'InvalidTransition',
      message: 'Cannot jump Draft -> Won',
    });
    expect(wrapped).toMatchObject({
      _tag: 'InvalidTransition',
      code: 'INVALID_TRANSITION',
      category: 'conflict',
      httpStatus: 409,
      retryable: false,
    });

    const access = digestTeableError(
      constructClass(runtimeMod, 'DomainAccessError', 'Forbidden', 'Sales only')
    );
    expect(access).toMatchObject({ _tag: 'Forbidden', code: 'FORBIDDEN', httpStatus: 403 });
  });

  it('parses legacy HTTP-prefixed and truncated JSON messages cleanly', () => {
    const legacy =
      'HTTP 402 POST /api/table/tbl1/record failed: {"message":"Exceed the maximum number of rows","status":402,"code":"payment_required","data":{"feature":"maxRows","limit":1000,"current":4774';
    const parsed = parseTeableHttpErrorPayload(legacy);
    expect(parsed.feature).toBe('maxRows');
    expect(parsed.limit).toBe(1000);
    expect(parsed.current).toBe(4774);

    const digested = digestTeableError(new Error(legacy), { stage: 'seed' });
    expect(digested._tag).toBe('QuotaExceeded');
    expect(digested.code).toBe('QUOTA_EXCEEDED');
    expect(digested.message).toBe('Exceed the maximum number of rows (4774 / 1000)');
    expect(digested.message).not.toContain('{"');
  });

  it('upgrades RemoteHttpError and HttpStatusError to clean digested messages', () => {
    const payload = {
      message: 'Exceed the maximum number of rows',
      status: 402,
      code: 'payment_required',
      data: { feature: 'maxRows', limit: 1000, current: 4774 },
    };
    const remoteErr = new RemoteHttpError(
      402,
      'POST',
      '/api/table/tbl1/record',
      payload,
      JSON.stringify(payload)
    );
    expect(remoteErr.status).toBe(402);
    expect(remoteErr.code).toBe('QUOTA_EXCEEDED');
    expect(remoteErr._tag).toBe('QuotaExceeded');
    expect(remoteErr.message).toBe('Exceed the maximum number of rows (4774 / 1000)');
    expect(remoteErr.message).not.toContain('{"');

    const withStage = toTeableDomainError(remoteErr, { stage: 'seed' });
    expect(withStage).toBeInstanceOf(TeableDomainError);
    expect(withStage.stage).toBe('seed');
    expect(withStage.normalized.message).toBe('Exceed the maximum number of rows (4774 / 1000)');
    const serializedJson: unknown = JSON.parse(JSON.stringify(withStage.toJSON()));
    const serializedMessage =
      typeof serializedJson === 'object' && serializedJson !== null
        ? Reflect.get(serializedJson, 'message')
        : undefined;
    expect(serializedMessage).toBe('Exceed the maximum number of rows (4774 / 1000)');
    expect(withStage.suggestion?.some((s) => s.includes('--skip-seed'))).toBe(true);

    const bridgeErr = constructClass(
      remoteBridgeMod,
      'HttpStatusError',
      402,
      JSON.stringify(payload)
    );
    expect(bridgeErr).toMatchObject({
      status: 402,
      _tag: 'QuotaExceeded',
      code: 'QUOTA_EXCEEDED',
      limit: 1000,
      current: 4774,
      message: 'Exceed the maximum number of rows (4774 / 1000)',
    });
  });

  it('keeps Next.js runtime normalizeDomainError in parity with core digestTeableError', () => {
    const matrix: ReadonlyArray<{ readonly input: unknown }> = [
      {
        input: {
          status: 402,
          body: JSON.stringify({
            message: 'Exceed the maximum number of rows',
            status: 402,
            code: 'payment_required',
            data: { feature: 'maxRows', limit: 1000, current: 1200 },
          }),
        },
      },
      {
        input: {
          status: 402,
          body: JSON.stringify({
            message: 'Need to upgrade the subscription to use this feature',
            status: 402,
            code: 'payment_required',
            data: { feature: 'advancedPermissionsEnable' },
          }),
        },
      },
      {
        input: {
          status: 400,
          body: JSON.stringify({
            message: 'Field "负责人" cannot be null',
            status: 400,
            code: 'validation_error',
            data: {
              domainCode: 'validation.field.not_null',
              details: { fieldId: 'fld1', fieldName: '负责人', fieldType: 'user' },
            },
          }),
        },
      },
      {
        input: {
          status: 400,
          body: JSON.stringify({
            message: 'Field "邮箱" must be unique',
            status: 400,
            code: 'validation_error',
            data: {
              domainCode: 'validation.field.unique',
              details: { fieldId: 'fld2', fieldName: '邮箱' },
            },
          }),
        },
      },
      { input: constructClass(runtimeMod, 'DomainAccessError', 'Unauthorized', 'Login required') },
      { input: { _tag: 'Forbidden', message: 'Admins only' } },
      { input: { _tag: 'InvalidTransition', message: 'Blocked transition' } },
      { input: { _tag: 'CustomBusinessRule', message: 'Discount > 50% requires VP' } },
      {
        input: {
          status: 429,
          body: JSON.stringify({ message: 'Rate limited', code: 'too_many_requests' }),
        },
      },
      {
        input: {
          status: 503,
          body: JSON.stringify({ error: { code: 'table.provision_pending', message: 'Pending' } }),
        },
      },
      { input: new Error('Request timed out (ETIMEDOUT)') },
    ];

    for (const { input } of matrix) {
      const coreNorm = digestTeableError(input);
      const rtNorm = callFn(runtimeMod, 'normalizeDomainError', input);
      expect(isNormalizedLike(rtNorm)).toBe(true);
      if (!isNormalizedLike(rtNorm)) continue;
      expect(rtNorm._tag).toBe(coreNorm._tag);
      expect(rtNorm.code).toBe(coreNorm.code);
      expect(rtNorm.category).toBe(coreNorm.category);
      expect(rtNorm.httpStatus).toBe(coreNorm.httpStatus);
      expect(rtNorm.retryable).toBe(coreNorm.retryable);
      expect(rtNorm.field).toBe(coreNorm.field);
      expect(rtNorm.feature).toBe(coreNorm.feature);
      expect(rtNorm.limit).toBe(coreNorm.limit);
      expect(rtNorm.current).toBe(coreNorm.current);
      expect(rtNorm.message).toBe(coreNorm.message);
      expect(rtNorm.message).not.toContain('{"');
      expect(callFn(runtimeMod, 'domainErrorHttpStatus', rtNorm)).toBe(
        domainErrorHttpStatus(coreNorm)
      );
    }
  });

  it('adds actionable auth-stage suggestions when PATCH login-config returns 404 NOT_FOUND', () => {
    const err = toTeableDomainError(
      new Error(
        'Failed to sync app login-config (404 Not Found): {"message":"App appMissing not found"}'
      ),
      { stage: 'auth' }
    );
    expect(err._tag).toBe('NotFound');
    expect(err.code).toBe('NOT_FOUND');
    expect(err.httpStatus).toBe(404);
    expect(err.stage).toBe('auth');
    expect(err.suggestion?.some((s) => s.includes('teable app list'))).toBe(true);
    expect(
      err.suggestion?.some((s) => s.includes('teable app init') && s.includes('--skip-auth'))
    ).toBe(true);
  });
});

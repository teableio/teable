import type { CallHandler, ExecutionContext } from '@nestjs/common';
import type * as OtelApi from '@opentelemetry/api';
import { of, throwError } from 'rxjs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getV2Attribution, markNativeV2Execution } from '../v2-attribution';
import {
  TEABLE_REQUEST_ATTRIBUTION,
  V2IndicatorInterceptor,
  X_TEABLE_V2_FEATURE_HEADER,
  X_TEABLE_V2_HEADER,
  X_TEABLE_V2_REASON_HEADER,
} from './v2-indicator.interceptor';

const { getActiveSpan, sentryScope } = vi.hoisted(() => ({
  getActiveSpan: vi.fn(),
  sentryScope: { setTag: vi.fn() },
}));

vi.mock('@opentelemetry/api', async () => {
  const actual = await vi.importActual<typeof OtelApi>('@opentelemetry/api');
  return {
    ...actual,
    trace: {
      ...actual.trace,
      getActiveSpan,
    },
  };
});

vi.mock('@sentry/nestjs', () => ({
  getCurrentScope: () => sentryScope,
  getIsolationScope: () => sentryScope,
  getCurrentHub: () => ({ getScope: () => sentryScope }),
}));

describe('V2IndicatorInterceptor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    { rollout: false, feature: 'getRowCount', fails: false },
    { rollout: true, feature: 'getRowCount', fails: false },
    { rollout: false, feature: 'getRecords', fails: true },
    { rollout: true, feature: 'getRecords', fails: true },
  ])('attributes $feature at entry with rollout=$rollout', ({ rollout, feature, fails }) => {
    const setAttributes = vi.fn();
    getActiveSpan.mockReturnValue({ setAttributes });
    const response = { setHeader: vi.fn() };
    const request = { useV2: rollout };
    const route = {
      switchToHttp: () => ({ getResponse: () => response, getRequest: () => request }),
    } as unknown as ExecutionContext;
    const values: Record<string, unknown> = {
      useV2: rollout,
      v2Reason: 'header_override',
      v2Feature: feature,
      v2ExecutionAttribution: {},
      windowId: 'win-test',
    };
    const cls = {
      get: (key: string) => values[key],
      set: (key: string, value: unknown) => {
        values[key] = value;
      },
    } as never;
    const interceptor = new V2IndicatorInterceptor(cls);

    const failure = new Error('native query failed');
    const onError = vi.fn();
    const onSuccess = vi.fn();
    interceptor
      .intercept(route, {
        handle: () => {
          expect(setAttributes).not.toHaveBeenCalled();
          expect(sentryScope.setTag).not.toHaveBeenCalled();
          expect(response.setHeader).not.toHaveBeenCalled();
          if (feature === 'getRecords') {
            markNativeV2Execution(cls, response as never);
            expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_HEADER, 'true');
          } else {
            markNativeV2Execution(cls);
          }
          return fails ? throwError(() => failure) : of({ rowCount: 1 });
        },
      })
      .subscribe({ error: onError, next: onSuccess });

    if (fails) {
      expect(onError).toHaveBeenCalledWith(failure);
    } else {
      expect(onSuccess).toHaveBeenCalledWith({ rowCount: 1 });
      expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_HEADER, 'true');
      expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_REASON_HEADER, 'native_only');
      expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_FEATURE_HEADER, feature);
    }
    expect(sentryScope.setTag).toHaveBeenCalledWith('teable.version', 'v2');
    expect(sentryScope.setTag).toHaveBeenCalledWith('teable.v2.enabled', 'true');
    expect(sentryScope.setTag).not.toHaveBeenCalledWith('teable.version', 'v1');
    expect(setAttributes).toHaveBeenLastCalledWith({
      [TEABLE_REQUEST_ATTRIBUTION]: 'v2',
      ['teable.v2.enabled']: true,
      ['teable.v2.reason']: 'native_only',
      ['teable.v2.feature']: feature,
    });
    // The exception filter reads this attribution, while permission guards read the rollout flag.
    expect(getV2Attribution(cls)).toEqual({
      useV2: true,
      v2Reason: 'native_only',
      v2Feature: feature,
    });
    expect(values.useV2).toBe(rollout);
    expect(values.v2Reason).toBe('header_override');
    expect(request.useV2).toBe(rollout);
    expect(values.windowId).toBe('win-test');
  });

  it.each([
    { feature: 'getRowCount', rollout: false, hit: true },
    { feature: 'getRowCount', rollout: true, hit: true },
    { feature: 'getRecords', rollout: true, hit: false },
    { feature: 'getTaskStatusCollection', rollout: false, hit: false },
    { feature: undefined, rollout: false, hit: false },
  ] as const)(
    'omits engine telemetry without execution for $feature, rollout=$rollout',
    ({ feature, rollout, hit }) => {
      const setAttributes = vi.fn();
      getActiveSpan.mockReturnValue({ setAttributes });
      const response = { setHeader: vi.fn() };
      const route = {
        switchToHttp: () => ({ getResponse: () => response, getRequest: () => ({}) }),
      } as unknown as ExecutionContext;
      const values: Record<string, unknown> = {
        useV2: rollout,
        v2Feature: feature,
        v2Reason: feature ? 'header_override' : 'no_feature',
        v2ExecutionAttribution: feature ? {} : undefined,
      };
      const cls = { get: (key: string) => values[key] } as never;
      const interceptor = new V2IndicatorInterceptor(cls);
      const handlerError = new Error('rejected before execution');
      const onError = vi.fn();
      const onSuccess = vi.fn();
      interceptor
        .intercept(route, {
          handle: () => (hit ? of({ rowCount: 1 }) : throwError(() => handlerError)),
        })
        .subscribe({ error: onError, next: onSuccess });

      if (hit) expect(onSuccess).toHaveBeenCalledWith({ rowCount: 1 });
      else expect(onError).toHaveBeenCalledWith(handlerError);
      expect(getV2Attribution(cls)).toEqual({});
      expect(response.setHeader).not.toHaveBeenCalled();
      expect(sentryScope.setTag).not.toHaveBeenCalled();
      expect(setAttributes).not.toHaveBeenCalled();
    }
  );

  it('records request attribution separately from v2 route tags', () => {
    const setAttributes = vi.fn();
    getActiveSpan.mockReturnValue({ setAttributes });

    const cls = {
      get: vi.fn((key: string) => {
        const values: Record<string, unknown> = {
          useV2: true,
          v2Reason: 'canary',
          v2Feature: 'createRecord',
        };
        return values[key];
      }),
    };

    const response = { setHeader: vi.fn() };
    const request = {
      method: 'POST',
      path: '/api/table/tbl123/record',
      params: { tableId: 'tbl123' },
    };
    const context = {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => request,
      }),
    } as unknown as ExecutionContext;
    const next = { handle: () => of('ok') } as CallHandler;

    const interceptor = new V2IndicatorInterceptor(cls as never);
    interceptor.intercept(context, next).subscribe();

    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_HEADER, 'true');
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_REASON_HEADER, 'canary');
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_FEATURE_HEADER, 'createRecord');
    expect(setAttributes).toHaveBeenCalledWith({
      [TEABLE_REQUEST_ATTRIBUTION]: 'v2',
      ['teable.v2.enabled']: true,
      ['teable.v2.reason']: 'canary',
      ['teable.v2.feature']: 'createRecord',
    });
    expect(sentryScope.setTag).toHaveBeenCalledWith(TEABLE_REQUEST_ATTRIBUTION, 'v2');
  });

  it('uses the final cls state after controller fallback', () => {
    const values: Record<string, unknown> = {
      useV2: true,
      v2Reason: 'canary',
      v2Feature: 'importCsv',
    };
    const cls = {
      get: vi.fn((key: string) => values[key]),
    };

    const response = { setHeader: vi.fn() };
    const request = {
      method: 'POST',
      path: '/api/import/bse123',
      params: {},
    };
    const context = {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => request,
      }),
    } as unknown as ExecutionContext;
    const next = {
      handle: () => {
        values.useV2 = false;
        values.v2Reason = 'unsupported_feature';
        return of('ok');
      },
    } as CallHandler;

    const interceptor = new V2IndicatorInterceptor(cls as never);
    interceptor.intercept(context, next).subscribe();

    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_HEADER, 'false');
    expect(response.setHeader).toHaveBeenCalledWith(
      X_TEABLE_V2_REASON_HEADER,
      'unsupported_feature'
    );
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_FEATURE_HEADER, 'importCsv');
  });

  it('stamps the guard attribution before a handler error', () => {
    const cls = {
      get: vi.fn((key: string) => {
        const values: Record<string, unknown> = {
          useV2: true,
          v2Reason: 'space_feature',
          v2Feature: 'deleteField',
        };
        return values[key];
      }),
    };

    const response = { setHeader: vi.fn() };
    const context = {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => ({
          method: 'DELETE',
          path: '/api/table/tbl123/field',
          params: { tableId: 'tbl123' },
        }),
      }),
    } as unknown as ExecutionContext;
    const exception = new Error('delete failed');
    const next = { handle: () => throwError(() => exception) } as CallHandler;

    const interceptor = new V2IndicatorInterceptor(cls as never);
    interceptor.intercept(context, next).subscribe({ error: () => undefined });

    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_HEADER, 'true');
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_REASON_HEADER, 'space_feature');
    expect(response.setHeader).toHaveBeenCalledWith(X_TEABLE_V2_FEATURE_HEADER, 'deleteField');
    expect(sentryScope.setTag).toHaveBeenCalledWith(TEABLE_REQUEST_ATTRIBUTION, 'v2');
    expect(sentryScope.setTag).toHaveBeenCalledWith('teable.v2.feature', 'deleteField');
  });
});

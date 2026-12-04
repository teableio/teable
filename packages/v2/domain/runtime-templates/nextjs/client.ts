'use client';

import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  DomainActionResult,
  DomainCommandOutput,
  NormalizedDomainErrorPayload,
} from './runtime';

export type UseDomainActionOptions<TData = DomainCommandOutput, TError extends string = string> = {
  readonly onSuccess?: (data: TData) => void;
  readonly onError?: (error: NormalizedDomainErrorPayload<TError>) => void;
  readonly refreshOnSuccess?: boolean;
  readonly waitComputedMs?: number;
  readonly fallbackErrorTag?: TError;
};

export type UseDomainActionResult<
  TData = DomainCommandOutput,
  TError extends string = string,
  TArgs extends ReadonlyArray<unknown> = readonly [],
> = {
  readonly execute: (...args: TArgs) => void;
  readonly executeAsync: (...args: TArgs) => Promise<DomainActionResult<TData, TError>>;
  readonly pending: boolean;
  readonly isPending: boolean;
  readonly data: TData | undefined;
  readonly error: NormalizedDomainErrorPayload<TError> | undefined;
  readonly reset: () => void;
};

function isActionFailure<TData, TError extends string>(
  res: DomainActionResult<TData, TError>
): res is { readonly ok: false; readonly error: NormalizedDomainErrorPayload<TError> } {
  return res.ok === false && 'error' in res;
}

export function useDomainAction<
  TData = DomainCommandOutput,
  TError extends string = string,
  TArgs extends ReadonlyArray<unknown> = readonly [],
>(
  action: (...args: TArgs) => Promise<DomainActionResult<TData, TError>>,
  options?: UseDomainActionOptions<TData, TError>
): UseDomainActionResult<TData, TError, TArgs> {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [data, setData] = useState<TData | undefined>(undefined);
  const [error, setError] = useState<NormalizedDomainErrorPayload<TError> | undefined>(undefined);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  useEffect(() => {
    return () => {
      if (timerRef.current !== undefined) {
        clearTimeout(timerRef.current);
        timerRef.current = undefined;
      }
    };
  }, []);

  const reset = useCallback(() => {
    setData(undefined);
    setError(undefined);
  }, []);

  const executeAsync = useCallback(
    async (...args: TArgs): Promise<DomainActionResult<TData, TError>> => {
      setPending(true);
      setError(undefined);
      try {
        const res = await action(...args);
        if (res.ok) {
          setData(res.data);
          optionsRef.current?.onSuccess?.(res.data);
          if (optionsRef.current?.refreshOnSuccess !== false) {
            router.refresh();
            const waitMs = optionsRef.current?.waitComputedMs ?? 0;
            if (waitMs > 0) {
              if (timerRef.current !== undefined) {
                clearTimeout(timerRef.current);
              }
              timerRef.current = setTimeout(() => {
                timerRef.current = undefined;
                router.refresh();
              }, waitMs);
            }
          }
        } else if (isActionFailure(res)) {
          setError(res.error);
          optionsRef.current?.onError?.(res.error);
        }
        return res;
      } catch (err) {
        const fallbackTag = optionsRef.current?.fallbackErrorTag;
        if (fallbackTag === undefined) {
          throw err;
        }
        const message = err instanceof Error ? err.message : 'Unexpected action error';
        const fallbackError: NormalizedDomainErrorPayload<TError> = {
          _tag: fallbackTag,
          code: 'CLIENT_ACTION_ERROR',
          category: 'internal',
          message,
          httpStatus: 500,
          retryable: false,
        };
        setError(fallbackError);
        optionsRef.current?.onError?.(fallbackError);
        return { ok: false, error: fallbackError };
      } finally {
        setPending(false);
      }
    },
    [action, router]
  );

  const execute = useCallback(
    (...args: TArgs) => {
      void executeAsync(...args);
    },
    [executeAsync]
  );

  return {
    execute,
    executeAsync,
    pending,
    isPending: pending,
    data,
    error,
    reset,
  };
}

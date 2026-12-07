import type { QueryFunction, QueryKey, UseQueryOptions } from '@tanstack/react-query';
import { useQuery } from '@tanstack/react-query';

interface IShareAwareBranch<TData> {
  queryKey: QueryKey;
  queryFn: QueryFunction<TData, QueryKey>;
}

interface IShareAwareQueryParams<TData> {
  shareId: string | undefined;
  enabled: boolean;
  common: IShareAwareBranch<TData>;
  share: IShareAwareBranch<TData>;
  options?: Pick<
    UseQueryOptions<TData, Error, TData, QueryKey>,
    'retry' | 'placeholderData' | 'staleTime'
  >;
}

/**
 * Common and share queries hit different endpoints under different cache keys.
 * Run both (the inactive branch stays disabled) and surface the active result
 * plus its key, so the dual-endpoint plumbing lives in one place instead of
 * being hand-mirrored in every aggregation provider.
 */
export const useShareAwareQuery = <TData>({
  shareId,
  enabled,
  common,
  share,
  options,
}: IShareAwareQueryParams<TData>) => {
  const isShare = Boolean(shareId);

  const commonResult = useQuery({
    queryKey: common.queryKey,
    queryFn: common.queryFn,
    enabled: !isShare && enabled,
    refetchOnWindowFocus: false,
    refetchOnReconnect: true,
    ...options,
  });

  const shareResult = useQuery({
    queryKey: share.queryKey,
    queryFn: share.queryFn,
    enabled: isShare && enabled,
    refetchOnWindowFocus: false,
    refetchOnReconnect: true,
    ...options,
  });

  const { data, error } = isShare ? shareResult : commonResult;
  return {
    data,
    error,
    activeQueryKey: isShare ? share.queryKey : common.queryKey,
  };
};

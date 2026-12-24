import { FieldKeyType, IdPrefix, type IRecord, getActionTriggerChannel } from '@teable/core';
import type { IGetRecordsRo } from '@teable/openapi';
import { getRecords, getShareViewRecords, SEARCH_REQUIRES_ACCELERATION } from '@teable/openapi';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
} from 'react';
import type { Connection, Doc, Error as ShareDbError, Query } from 'sharedb/lib/client';
import type { Presence } from 'sharedb/lib/sharedb';
import { useConnection } from '../../hooks/use-connection';
import { usePresenceConnection } from '../../hooks/use-presence-connection';
import { ShareViewContext } from '../table/ShareViewContext';
import type { ProjectedFieldMergeMode } from './mergeProjectedRecordFields';
import {
  docsForProjectedFill,
  mergeProjectedFieldsIntoDocs,
  refreshDocsMatchFetch,
} from './mergeProjectedRecordFields';
import { OpListenersManager } from './opListener';
import type { IInstanceAction, IInstanceState } from './reducer';
import { instanceReducer } from './reducer';

// Live-sync logs carry record values and query filters. Keep them out of the
// browser console, which session replay captures, unless `localStorage.debug` is set.
const isDebug = () => typeof localStorage !== 'undefined' && Boolean(localStorage.getItem('debug'));
const debugLog = (...args: unknown[]) => {
  if (isDebug()) {
    console.log(...args);
  }
};

export interface IUseInstancesProps<T, R> {
  collection: string;
  initData?: T[];
  factory: (data: T, doc?: Doc<T>) => R;
  queryParams: unknown;
  searchAttemptKey?: string;
  onSearchDenial?: () => void;
}

export type IUseInstancesResult<R> = IInstanceState<R> & {
  fillProjectedRecordFields: (fieldIds: string[]) => Promise<boolean>;
};

const deniedSearchQueries = new WeakSet<Query>();

const queryDestroy = (query: Query | undefined, cb?: () => void) => {
  if (!query) {
    return;
  }
  const finish = () => {
    query.removeAllListeners();
    cb?.();
    query.results?.forEach((doc) => doc.listenerCount('op batch') === 0 && doc.destroy());
  };
  if (deniedSearchQueries.has(query)) {
    queueMicrotask(finish);
    return;
  }
  const destroy = () => query.destroy(finish);
  // Only record subscriptions have server-side pending-query cancellation ownership.
  if (query.collection?.startsWith(`${IdPrefix.Record}_`) || !query.sent || query.ready) {
    destroy();
  } else {
    query.once('ready', destroy);
  }
};

// Global cache to dedupe identical subscribe queries across hook instances
type CachedQuery = { query: Query; refCount: number };
const subscribeQueryCache = new Map<string, CachedQuery>();

const isSearchDenial = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  'code' in error &&
  error.code === SEARCH_REQUIRES_ACCELERATION;

type ActionTriggerPayload = {
  tableId?: string;
  fieldIds?: unknown;
  field?: unknown;
  recordIds?: unknown;
  skipRealtime?: unknown;
};

type ActionTrigger = {
  actionKey?: string;
  payload?: ActionTriggerPayload;
};

type ActionTriggerFieldPayload = {
  id?: unknown;
  updatedProperties?: unknown;
  options?: unknown;
  dbFieldType?: unknown;
  type?: unknown;
};

type DeleteRecordActionPayload = ActionTriggerPayload & {
  tableId: string;
  recordIds: string[];
  skipRealtime: true;
};

type LargeProjectedMutationPayload = ActionTriggerPayload & {
  tableId: string;
  skipRealtime: true;
  totalChunkCount?: number;
  chunkIndex?: number;
};

const schemaRefreshFieldProperties = new Set([
  'type',
  'options',
  'dbFieldType',
  'expression',
  'lookupOptions',
  'rollupConfig',
  'linkConfig',
  'linkRelationship',
  // attachment values carry their public links only while the field gives them
  'isPublic',
]);

// Normalize query params into a stable, comparable string key
// - Sort object keys recursively
// - Convert Set to sorted array
// - Leave arrays and primitives as-is (arrays keep order)
// This is intentionally minimal for typical query param shapes
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const normalizeForKey = (value: any): any => {
  if (value == null) return value;
  if (Array.isArray(value)) return value.map(normalizeForKey);
  if (value instanceof Set) return Array.from(value).sort((a, b) => Number(a > b) - Number(a < b));
  if (value instanceof Map)
    return Array.from(value.entries())
      .sort(([a], [b]) => (a > b ? 1 : a < b ? -1 : 0))
      .map(([k, v]) => [k, normalizeForKey(v)]);
  if (typeof value === 'object' && value.constructor === Object) {
    const sortedKeys = Object.keys(value).sort((a, b) => Number(a > b) - Number(a < b));
    const res: Record<string, unknown> = {};
    for (const k of sortedKeys) res[k] = normalizeForKey(value[k]);
    return res;
  }
  return value;
};

/**
 * Identity of a subscription: two query params objects with the same scope key
 * share the same live ShareDB query, so the server delivers a `ready` snapshot
 * for the first one only. Consumers that need to know whether a fresh delivery
 * is coming must compare this key rather than the raw query params.
 */
export const makeQueryScopeKey = (
  collection: string,
  queryParams: unknown,
  searchAttemptKey = ''
) =>
  `${collection}|${JSON.stringify(normalizeForKey(queryParams))}${searchAttemptKey ? `|search-attempt:${searchAttemptKey}` : ''}`;

const makeQueryKey = (
  collection: string,
  queryParams: unknown,
  schemaRefreshToken: number,
  searchAttemptKey: string
) =>
  `${makeQueryScopeKey(collection, queryParams, searchAttemptKey)}|refresh:${schemaRefreshToken}`;

const acquireQuery = <T>(
  collection: string,
  connection: Connection,
  queryParams: unknown,
  schemaRefreshToken: number,
  searchAttemptKey: string
) => {
  const key = makeQueryKey(collection, queryParams, schemaRefreshToken, searchAttemptKey);
  const cached = subscribeQueryCache.get(key);
  if (cached) {
    cached.refCount += 1;
    return { key, query: cached.query };
  }
  const query = connection.createSubscribeQuery<T>(collection, queryParams);
  if (searchAttemptKey) {
    // Keep typed denials on the originating query. Other errors still use the connection handler.
    query.on('error', (error) => {
      if (isSearchDenial(error)) {
        if (deniedSearchQueries.has(query)) return;
        deniedSearchQueries.add(query);
        // A refused query must not automatically subscribe again on socket reconnect.
        query.destroy();
      } else {
        connection.emit('error', error);
      }
    });
  }
  subscribeQueryCache.set(key, { query, refCount: 1 });
  return { key, query };
};

const releaseQuery = (key?: string, cb?: () => void) => {
  if (!key) return;
  const cached = subscribeQueryCache.get(key);
  if (!cached) return;
  cached.refCount -= 1;
  if (cached.refCount <= 0) {
    subscribeQueryCache.delete(key);
    queryDestroy(cached.query, cb);
    return;
  }
  cb?.();
};

const getSchemaRefreshCollectionTableId = (collection: string): string | undefined => {
  const [prefix, tableId] = collection.split('_');
  if (
    (prefix !== IdPrefix.Record && prefix !== IdPrefix.Field && prefix !== IdPrefix.View) ||
    !tableId
  ) {
    return undefined;
  }
  return tableId;
};

const hasSchemaRefreshFieldIds = (fieldIds: unknown): boolean =>
  Array.isArray(fieldIds) && fieldIds.length > 0;

const isRecordCollection = (collection: string) => collection.startsWith(`${IdPrefix.Record}_`);

const notifyProjectedRecordDocUpdate = <T>(
  doc: Doc<T>,
  dispatch: (action: IInstanceAction<T>) => void
) => {
  const opBatchListenerCount = doc.listenerCount?.('op batch') ?? 0;

  if (opBatchListenerCount > 0 && typeof (doc as Doc<T> & { emit?: unknown }).emit === 'function') {
    (doc as Doc<T> & { emit: (event: string, payload: unknown[], source?: boolean) => void }).emit(
      'op batch',
      [],
      false
    );
  }

  dispatch({ type: 'update', doc });
};

const collectActionPayloadFieldIds = (
  payload: ActionTriggerPayload | undefined,
  fieldIds: Set<string>
) => {
  if (!payload) {
    return;
  }

  if (Array.isArray(payload.fieldIds)) {
    payload.fieldIds.forEach((fieldId) => {
      if (typeof fieldId === 'string' && fieldId.length > 0) {
        fieldIds.add(fieldId);
      }
    });
  }

  const field = payload.field;
  if (field instanceof Object && typeof (field as ActionTriggerFieldPayload).id === 'string') {
    fieldIds.add((field as ActionTriggerFieldPayload).id as string);
  }
};

const getSchemaRefreshRecordFieldIds = (tableId: string, batch: unknown): string[] | undefined => {
  if (!Array.isArray(batch)) {
    return undefined;
  }

  const fieldIds = new Set<string>();

  for (const item of batch) {
    if (!(item instanceof Object)) {
      return undefined;
    }

    const action = item as ActionTrigger;
    if (action.actionKey !== 'setField') {
      return undefined;
    }

    if (action.payload?.tableId !== tableId) {
      return undefined;
    }

    collectActionPayloadFieldIds(action.payload, fieldIds);
  }

  return fieldIds.size ? Array.from(fieldIds) : undefined;
};

const isSchemaRefreshFieldPayload = (field: unknown): boolean => {
  if (!(field instanceof Object)) {
    return false;
  }

  const actionField = field as ActionTriggerFieldPayload;
  if (typeof actionField.id !== 'string' || actionField.id.length === 0) {
    return false;
  }

  if (Array.isArray(actionField.updatedProperties)) {
    return actionField.updatedProperties.some(
      (property) => typeof property === 'string' && schemaRefreshFieldProperties.has(property)
    );
  }

  // Legacy V1 payloads do not expose updatedProperties; fall back to changed shape keys.
  return (
    actionField.type !== undefined ||
    actionField.options !== undefined ||
    actionField.dbFieldType !== undefined
  );
};

const isSchemaRefreshAction = (tableId: string, batch: unknown): boolean => {
  if (!Array.isArray(batch)) {
    return false;
  }

  return batch.some((item) => {
    if (!(item instanceof Object)) {
      return false;
    }

    const action = item as ActionTrigger;
    if (action.actionKey !== 'setRecord' && action.actionKey !== 'setField') {
      return false;
    }

    const payload = action.payload;
    if (payload?.tableId !== tableId) {
      return false;
    }

    if (action.actionKey === 'setRecord') {
      return hasSchemaRefreshFieldIds(payload?.fieldIds);
    }

    if (action.actionKey === 'setField') {
      return (
        hasSchemaRefreshFieldIds(payload?.fieldIds) || isSchemaRefreshFieldPayload(payload?.field)
      );
    }

    return false;
  });
};

const toDeleteRecordActionPayload = (
  tableId: string,
  payload: ActionTriggerPayload | undefined
): DeleteRecordActionPayload | undefined => {
  if (payload?.tableId !== tableId || payload?.skipRealtime !== true) {
    return undefined;
  }

  if (!Array.isArray(payload.recordIds)) {
    return undefined;
  }

  const recordIds = payload.recordIds.filter(
    (recordId): recordId is string => typeof recordId === 'string' && recordId.length > 0
  );

  if (!recordIds.length) {
    return undefined;
  }

  return {
    ...payload,
    tableId,
    recordIds,
    skipRealtime: true,
  };
};

const getProjectedDeleteRecordIds = (tableId: string, batch: unknown): string[] | undefined => {
  if (!Array.isArray(batch)) {
    return undefined;
  }

  const deletedIds = new Set<string>();

  for (const item of batch) {
    if (!(item instanceof Object)) {
      continue;
    }

    const action = item as ActionTrigger;
    if (action.actionKey !== 'deleteRecord') {
      continue;
    }

    const payload = toDeleteRecordActionPayload(tableId, action.payload);
    if (!payload) {
      continue;
    }

    for (const recordId of payload.recordIds) {
      deletedIds.add(recordId);
    }
  }

  return deletedIds.size ? [...deletedIds] : undefined;
};

const toLargeProjectedMutationPayload = (
  tableId: string,
  payload: ActionTriggerPayload | undefined
): LargeProjectedMutationPayload | undefined => {
  if (payload?.tableId !== tableId || payload?.skipRealtime !== true) {
    return undefined;
  }

  return {
    ...payload,
    tableId,
    skipRealtime: true,
  };
};

const shouldRefreshAfterProjectedMutation = (
  tableId: string,
  batch: unknown,
  actionKey: 'setRecord' | 'addRecord'
) => {
  if (!Array.isArray(batch)) {
    return false;
  }

  for (const item of batch) {
    if (!(item instanceof Object)) {
      continue;
    }

    const action = item as ActionTrigger;
    if (action.actionKey !== actionKey) {
      continue;
    }

    const payload = toLargeProjectedMutationPayload(tableId, action.payload);
    if (!payload) {
      continue;
    }

    if (
      typeof payload.chunkIndex === 'number' &&
      typeof payload.totalChunkCount === 'number' &&
      payload.totalChunkCount > 0
    ) {
      if (payload.chunkIndex === payload.totalChunkCount - 1) {
        return true;
      }
      continue;
    }

    return true;
  }

  return false;
};

/**
 * Manage instances of a collection, auto subscribe the update and change event, auto create instance,
 * keep every instance the latest data
 * @returns instance[]
 */
export function useInstances<T, R extends { id: string }>({
  collection,
  factory,
  queryParams,
  initData,
  searchAttemptKey = '',
  onSearchDenial,
}: IUseInstancesProps<T, R>): IUseInstancesResult<R> {
  const { connection, connected } = useConnection();
  const presenceConnection = usePresenceConnection();
  const { shareId, tableId: shareTableId } = useContext(ShareViewContext);
  const schemaRefreshCollectionTableId = getSchemaRefreshCollectionTableId(collection);
  const [query, setQuery] = useState<Query<T>>();
  const [schemaRefreshToken, setSchemaRefreshToken] = useState(0);
  const currentKeyRef = useRef<string>(undefined);
  const currentScopeKeyRef = useRef<string>(undefined);
  const [instances, dispatch] = useReducer(
    (state: IInstanceState<R>, action: IInstanceAction<T>) =>
      instanceReducer(state, action, factory),
    {
      instances: initData && !connected ? initData.map((data) => factory(data)) : [],
      extra: undefined,
    }
  );
  const opListeners = useRef<OpListenersManager<T>>(new OpListenersManager<T>(collection));
  const preQueryRef = useRef<Query<T>>(undefined);
  const lastConnectionRef = useRef<typeof connection>(undefined);
  const projectedRefreshSeqRef = useRef(0);
  const projectedFillSeqRef = useRef(0);
  // whether initData may still seed the instances: true until the current
  // subscription delivers live (doc-backed) results, reset on scope change
  const seedableRef = useRef(true);

  const applyProjectedRecordFields = useCallback(
    async (fieldIds: string[], mode: ProjectedFieldMergeMode) => {
      // A nested linked-record view can retain the outer share context. Its
      // different table cannot be hydrated through that share or the workspace API.
      if (
        !fieldIds.length ||
        !schemaRefreshCollectionTableId ||
        !isRecordCollection(collection) ||
        (shareId && schemaRefreshCollectionTableId !== shareTableId)
      ) {
        return false;
      }

      const currentDocs = (preQueryRef.current?.results ?? []) as Doc<IRecord>[];
      const currentDocIds = currentDocs.map((doc) => doc.id);
      const seqRef = mode === 'fill' ? projectedFillSeqRef : projectedRefreshSeqRef;
      const requestSeq = ++seqRef.current;

      const { type: _type, ...restQueryParams } = (queryParams ?? {}) as Record<string, unknown>;

      try {
        const recordsQuery: IGetRecordsRo = {
          ...(restQueryParams as IGetRecordsRo),
          fieldKeyType: FieldKeyType.Id,
          projection: fieldIds,
        };
        let response;
        if (shareId) {
          // The share owns its view/filter scope; workspace-only overrides are rejected.
          const {
            viewId: _viewId,
            ignoreViewQuery: _ignoreViewQuery,
            ...shareQuery
          } = recordsQuery;
          response = await getShareViewRecords(shareId, shareQuery);
        } else {
          response = await getRecords(schemaRefreshCollectionTableId, recordsQuery);
        }

        if (requestSeq !== seqRef.current) {
          return false;
        }

        const fetchedRecords = response.data.records ?? [];
        if (mode === 'refresh' && !refreshDocsMatchFetch(currentDocIds, fetchedRecords)) {
          return false;
        }

        const docsForMerge =
          mode === 'fill'
            ? docsForProjectedFill(
                (preQueryRef.current?.results ?? []) as Doc<IRecord>[],
                fetchedRecords
              )
            : currentDocs;
        if (!docsForMerge) {
          return false;
        }

        const fetchedRecordMap = new Map(fetchedRecords.map((record) => [record.id, record]));
        const changedDocs = mergeProjectedFieldsIntoDocs<T>(
          docsForMerge,
          fetchedRecordMap,
          fieldIds,
          mode
        );
        changedDocs.forEach((doc) => notifyProjectedRecordDocUpdate(doc, dispatch));
        return true;
      } catch {
        return false;
      }
    },
    [collection, queryParams, schemaRefreshCollectionTableId, shareId, shareTableId]
  );

  const refreshProjectedRecordFields = useCallback(
    (fieldIds: string[]) => applyProjectedRecordFields(fieldIds, 'refresh'),
    [applyProjectedRecordFields]
  );

  const fillProjectedRecordFields = useCallback(
    (fieldIds: string[]) => applyProjectedRecordFields(fieldIds, 'fill'),
    [applyProjectedRecordFields]
  );

  const removeProjectedRecordsByIds = useCallback(
    (recordIds: string[]) => {
      if (!schemaRefreshCollectionTableId || !isRecordCollection(collection)) {
        return false;
      }

      const currentQuery = preQueryRef.current;
      const currentDocs = (currentQuery?.results ?? []) as Doc<IRecord>[];
      if (!currentDocs.length) {
        return false;
      }

      const deletedIds = new Set(recordIds);
      const docsToRemove = currentDocs.filter((doc) => deletedIds.has(doc.id));
      if (!docsToRemove.length) {
        return false;
      }

      const remainingDocs = currentDocs.filter((doc) => !deletedIds.has(doc.id));
      currentQuery!.results = remainingDocs as unknown as Doc<T>[];
      docsToRemove.forEach((doc) => opListeners.current.remove(doc as unknown as Doc<T>));
      dispatch({ type: 'removeByIds', ids: [...deletedIds] });
      return true;
    },
    [collection, schemaRefreshCollectionTableId]
  );

  useEffect(() => {
    if (!presenceConnection || !schemaRefreshCollectionTableId || !isRecordCollection(collection)) {
      return;
    }

    const presence: Presence = presenceConnection.getPresence(
      getActionTriggerChannel(schemaRefreshCollectionTableId)
    );
    if (!presence.subscribed) {
      presence.subscribe((error) => {
        if (error) {
          console.error('[useInstances] Failed to subscribe schema refresh presence:', error);
        }
      });
    }

    const receiveListener = (_id: string, batch: unknown) => {
      const deletedRecordIds = getProjectedDeleteRecordIds(schemaRefreshCollectionTableId, batch);
      if (deletedRecordIds?.length) {
        removeProjectedRecordsByIds(deletedRecordIds);
        return;
      }

      if (
        shouldRefreshAfterProjectedMutation(schemaRefreshCollectionTableId, batch, 'setRecord') ||
        shouldRefreshAfterProjectedMutation(schemaRefreshCollectionTableId, batch, 'addRecord')
      ) {
        setSchemaRefreshToken((current) => current + 1);
        return;
      }

      // mutations that carry ops need no resubscribe here: membership and
      // order are maintained by the server-side query poll, doc data by the
      // op pushes; only skipRealtime mutations (handled above) bypass those
      if (!isSchemaRefreshAction(schemaRefreshCollectionTableId, batch)) {
        return;
      }

      const fieldIds = getSchemaRefreshRecordFieldIds(schemaRefreshCollectionTableId, batch);
      if (fieldIds?.length) {
        void refreshProjectedRecordFields(fieldIds).then((handled) => {
          if (!handled) {
            setSchemaRefreshToken((current) => current + 1);
          }
        });
        return;
      }

      setSchemaRefreshToken((current) => current + 1);
    };

    presence.addListener('receive', receiveListener);

    return () => {
      presence.removeListener('receive', receiveListener);
      if (presence.listenerCount('receive') === 0) {
        presence.unsubscribe();
        presence.destroy();
      }
    };
  }, [
    collection,
    presenceConnection,
    refreshProjectedRecordFields,
    removeProjectedRecordsByIds,
    schemaRefreshCollectionTableId,
  ]);

  const handleReady = useCallback((query: Query<T>) => {
    debugLog(
      `${query.collection}:ready:`,
      query.query,
      // Mapping every record on each ready is not free: only when debugging.
      isDebug() ? query.results?.map((doc) => doc.data) : undefined
    );
    debugLog('extra ready ->', query.extra);
    if (!query.results) {
      return;
    }
    seedableRef.current = false;
    dispatch({ type: 'ready', results: query.results, extra: query.extra });
    query.results.forEach((doc) => {
      opListeners.current.add(doc, (op) => {
        debugLog(`${query.collection} on op:`, op, doc);
        dispatch({ type: 'update', doc });
      });
    });
  }, []);

  const handleInsert = useCallback((docs: Doc<T>[], index: number) => {
    debugLog(
      `${docs[0]?.collection}:insert:`,
      docs.map((doc) => doc.id),
      index
    );
    dispatch({ type: 'insert', docs, index });

    docs.forEach((doc) => {
      opListeners.current.add(doc, (op) => {
        debugLog(`${docs[0]?.collection} on op:`, op);
        dispatch({ type: 'update', doc });
      });
    });
  }, []);

  const handleRemove = useCallback((docs: Doc<T>[], index: number) => {
    debugLog(
      `${docs[0]?.collection}:remove:`,
      docs.map((doc) => doc.id),
      index
    );
    dispatch({ type: 'remove', docs, index });
    docs.forEach((doc) => {
      opListeners.current.remove(doc);
    });
  }, []);

  const handleMove = useCallback((docs: Doc<T>[], from: number, to: number) => {
    debugLog(
      `${docs[0]?.collection}:move:`,
      docs.map((doc) => doc.id),
      from,
      to
    );
    dispatch({ type: 'move', docs, from, to });
  }, []);

  const handleExtra = useCallback((extra: unknown) => {
    debugLog('extra', extra);
    dispatch({ type: 'extra', extra });
  }, []);

  const handleChanged = useCallback((query: Query<T>, docs: Doc<T>[]) => {
    debugLog(
      `${docs[0]?.collection}:changed:`,
      docs.map((doc) => doc.id)
    );
    const results = query.results ?? docs;
    seedableRef.current = false;
    dispatch({ type: 'ready', results, extra: query.extra });
    results.forEach((doc) => {
      opListeners.current.add(doc, (op) => {
        debugLog(`${query.collection} on op:`, op, doc);
        dispatch({ type: 'update', doc });
      });
    });
  }, []);

  useEffect(() => {
    let canceled = false;

    if (!collection || !connection) {
      const previousKey = currentKeyRef.current;
      currentKeyRef.current = undefined;
      currentScopeKeyRef.current = undefined;
      preQueryRef.current = undefined;
      lastConnectionRef.current = connection;
      dispatch({ type: 'clear' });
      setQuery(undefined);
      if (previousKey) {
        releaseQuery(previousKey, () => opListeners.current.clear());
      }
      return () => {
        canceled = true;
      };
    }

    // Compute normalized key and short-circuit if unchanged and connection didn't change
    const nextKey = makeQueryKey(collection, queryParams, schemaRefreshToken, searchAttemptKey);
    const nextScopeKey = makeQueryScopeKey(collection, queryParams, searchAttemptKey);
    const connectionChanged = lastConnectionRef.current !== connection;

    const acquireNextQuery = () => {
      if (canceled || !collection || !connection) {
        return;
      }

      const { key, query } = acquireQuery<T>(
        collection,
        connection,
        queryParams,
        schemaRefreshToken,
        searchAttemptKey
      );
      currentKeyRef.current = key;
      currentScopeKeyRef.current = nextScopeKey;
      preQueryRef.current = query as Query<T>;
      lastConnectionRef.current = connection;
      setQuery(query as Query<T>);
    };

    if (!connectionChanged && currentKeyRef.current === nextKey && preQueryRef.current) {
      // Ensure state holds the existing query instance without re-acquiring
      setQuery((prev) => prev ?? (preQueryRef.current as Query<T>));
      return () => {
        canceled = true;
      };
    }

    const previousKey = currentKeyRef.current;
    const previousScopeKey = currentScopeKeyRef.current;
    // a real scope switch (not the initial mount) invalidates everything,
    // including doc-less seeded instances from the previous scope
    const scopeSwitched = previousScopeKey !== undefined && previousScopeKey !== nextScopeKey;
    const shouldClearInstances = connectionChanged || previousScopeKey !== nextScopeKey;
    currentKeyRef.current = undefined;
    currentScopeKeyRef.current = undefined;
    preQueryRef.current = undefined;

    if (shouldClearInstances) {
      seedableRef.current = true;
      // 'clear' keeps doc-less instances so initial SSR data survives the
      // first connect; 'reset' wipes unconditionally so a previous table's
      // seeds cannot leak across a switch
      dispatch({ type: scopeSwitched ? 'reset' : 'clear' });
      setQuery(undefined);
    }

    if (previousKey && (connectionChanged || previousKey !== nextKey)) {
      releaseQuery(previousKey, () => {
        opListeners.current.clear();
        acquireNextQuery();
      });
    } else {
      acquireNextQuery();
    }

    return () => {
      canceled = true;
    };
  }, [connection, collection, queryParams, schemaRefreshToken, searchAttemptKey]);

  useEffect(() => {
    const listeners = opListeners.current;
    return () => {
      const currentKey = currentKeyRef.current;
      if (!currentKey) {
        return;
      }
      // Reset refs so the main effect re-acquires the query after
      // React Strict Mode unmount/re-mount cycles in development.
      currentKeyRef.current = undefined;
      currentScopeKeyRef.current = undefined;
      preQueryRef.current = undefined;
      lastConnectionRef.current = undefined;
      dispatch({ type: 'clear' });
      setQuery(undefined);
      releaseQuery(currentKey, () => listeners.clear());
    };
  }, []);

  useLayoutEffect(() => {
    if (
      !searchAttemptKey ||
      !onSearchDenial ||
      !query ||
      query !== preQueryRef.current ||
      connection !== lastConnectionRef.current ||
      currentKeyRef.current !==
        makeQueryKey(collection, queryParams, schemaRefreshToken, searchAttemptKey)
    ) {
      return;
    }

    const listener = (error: ShareDbError) => {
      if (isSearchDenial(error)) onSearchDenial();
    };
    query.on('error', listener);
    // A response can arrive after acquiring the query but before this subscriber mounts.
    if (deniedSearchQueries.has(query)) onSearchDenial();
    return () => {
      query.removeListener('error', listener);
    };
  }, [
    connection,
    collection,
    queryParams,
    schemaRefreshToken,
    searchAttemptKey,
    query,
    onSearchDenial,
  ]);

  useEffect(() => {
    if (!query) {
      return;
    }

    const readyListener = () => handleReady(query);
    const changedListener = (docs: Doc<T>[]) => handleChanged(query, docs);

    if (query.ready) {
      readyListener();
    }

    query.on('ready', readyListener);

    query.on('changed', changedListener);

    query.on('insert', handleInsert);

    query.on('remove', handleRemove);

    query.on('move', handleMove);

    query.on('extra', handleExtra);

    return () => {
      query.removeListener('ready', readyListener);
      query.removeListener('changed', changedListener);
      query.removeListener('insert', handleInsert);
      query.removeListener('remove', handleRemove);
      query.removeListener('move', handleMove);
      query.removeListener('extra', handleExtra);
    };
  }, [query, handleInsert, handleRemove, handleMove, handleReady, handleChanged, handleExtra]);

  // Seed instances from initData while the subscription is still in flight,
  // so a table switch can render immediately from prefetched REST data instead
  // of a blank screen. Declared after the main effect on purpose: on a scope
  // change the clear above runs first, then the (fresh) initData reseeds.
  // Once the subscription delivers doc-backed results (seedableRef false, and
  // the reducer ignores seeds over doc-backed instances) seeds become no-ops.
  useEffect(() => {
    if (!initData?.length || !seedableRef.current) {
      return;
    }
    dispatch({ type: 'seed', data: initData });
  }, [initData]);

  return { ...instances, fillProjectedRecordFields };
}

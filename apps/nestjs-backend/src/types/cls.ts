import type { Action, IFieldVo, ISignupAttribution, MarketingAdConsent } from '@teable/core';
import type { Prisma } from '@teable/db-main-prisma';
import type { V2Feature } from '@teable/openapi';
import type {
  ExecutionContextBackgroundTaskScheduler,
  IRecordRemovalReason,
  RecordInitiator,
} from '@teable/v2-core';
import type { ClsStore, Terminal } from 'nestjs-cls';
import type { IAuditOperation } from '../features/audit/audit-scope';
import type { IWorkflowContext } from '../features/auth/strategies/types';
import type { IPerformanceCacheStore } from '../performance-cache';
import type { IRawOpMap } from '../share-db/interface';
import type { IDataLoaderCache } from './data-loader';

export type IV2Reason =
  | 'env_force_v2_all'
  | 'config_force_v2_all'
  | 'new_base'
  | 'native_only'
  | 'header_override'
  | 'space_feature'
  | 'unsupported_feature'
  | 'undo_redo_engine'
  | 'disabled'
  | 'feature_not_enabled'
  | 'no_feature';

export interface IRecordActorStorageScope {
  active: boolean;
  assertHeld(): Promise<void>;
  readonly tableIds: ReadonlyArray<string>;
  readonly tables: Map<
    string,
    Readonly<{ id: string; baseId: string; dbTableName: string; actorStorageVersion: 0 | 1 }>
  >;
}

export interface IClsStore extends ClsStore {
  user: {
    id: string;
    name: string;
    email: string;
    isAdmin?: boolean | null;
  };
  accessTokenId?: string;
  trashActionId?: string;
  /** Set by authenticated host/session/job adapters, never from a request payload. */
  recordInitiator?: RecordInitiator;
  actorStorageScope?: IRecordActorStorageScope;
  actorStorageLeases?: Map<
    string,
    Readonly<{ id: string; baseId: string; dbTableName: string; actorStorageVersion: 0 | 1 }>
  >;
  // for template authentication
  template?: {
    id: string;
    baseId: string;
  };
  // for base share context (truthy = share mode, baseId for permission check, nodeId for node filtering)
  baseShare?: {
    baseId: string;
    nodeId: string | null;
  };
  entry?: {
    type: string;
    id: string;
  };
  origin: {
    ip: string;
    byApi: boolean;
    userAgent: string;
    referer: string;
    // The API endpoint the caller hit (`referer` is the frontend page, not the request).
    // Optional: non-HTTP entry points (import/base-import workers, robot agent) rebuild
    // `origin` from stored job data and have no request of their own.
    method?: string;
    path?: string;
    // Provenance/initiator of the request — orthogonal to byApi (auth method).
    // 'ai' / 'automation' set by RequestInfoMiddleware from x-ai-internal /
    // x-automation-internal headers. 'app' set by JwtStrategy after App-token auth.
    // Queries: `WHERE origin->>'via' = 'app'` etc. Extensible (webhook/mcp/...).
    // The actor identity (e.g. which app) lives in payload.appId, not here —
    // origin describes how the request arrived, not who performed it.
    via?: 'ai' | 'automation' | 'app';
    // First-party non-browser client from `X-Teable-Client` (`mobile/<version>`); browsers
    // never send it. Queries: `WHERE origin->>'client' LIKE 'mobile/%'`.
    client?: string;
  };
  // Affiliate token from the first-party teable_affiliate_via cookie (NOT origin.via
  // above) — see apps/nextjs-app/src/lib/affiliate-cookie.ts for the contract.
  affiliateVia?: string;
  // First-touch utm/click-id params (teable_attribution cookie) + Meta pixel
  // cookies, parsed by RequestInfoMiddleware on every request but consumed only
  // once, at account creation (user.service withAttribution → refMeta).
  // Contract: @teable/core attribution.ts.
  signupAttribution?: ISignupAttribution;
  // Banner ad consent (ad_user_data, teable_consent parent-domain cookie),
  // parsed by RequestInfoMiddleware; snapshotted at account creation and at
  // checkout to scope what may be forwarded to ad platforms for EEA users
  // (adUserDataConsent). undefined = no banner choice.
  marketingAdConsent?: MarketingAdConsent;
  // Visitor's country from the CDN geo header (cf-ipcountry), parsed by
  // RequestInfoMiddleware; snapshotted next to marketingAdConsent. undefined = unknown.
  requestCountry?: string;
  // OAuth login destination from the verified oauth state — the only
  // signup-time invite signal on OAuth paths (OauthStoreService.verify).
  oauthRedirectUri?: string;
  tx: {
    // Terminal: nestjs-cls would otherwise type a dot path for every member of every model delegate.
    client?: Terminal<Prisma.TransactionClient>;
    timeStr?: string;
    id?: string;
    rawOpMaps?: IRawOpMap[];
    completionCallbacks?: Array<() => Promise<void>>;
    afterCommitCallbacks?: Array<() => Promise<void>>;
    schemaLeaseChecks?: Set<() => Promise<void>>;
    actorStorageScope?: IRecordActorStorageScope;
  };
  dataTx?: {
    // Terminal: nestjs-cls would otherwise type a dot path for every member of every model delegate.
    client?: Terminal<Prisma.TransactionClient>;
    timeStr?: string;
    id?: string;
    completionCallbacks?: Array<() => Promise<void>>;
    afterCommitCallbacks?: Array<() => Promise<void>>;
    schemaLeaseChecks?: Set<() => Promise<void>>;
    actorStorageScope?: IRecordActorStorageScope;
  };
  shareViewId?: string;
  baseShareId?: string;
  /**
   * Set by an upsert request that may insert unmatched rows. The EE createMany
   * write plugin admits the actual created rows against the space MaxRows limit,
   * so plain create requests keep their controller-level guard.
   */
  upsertCreateAdmissionSpaceId?: string;
  /** Set only by the authenticated public procedure host inside a child CLS scope. */
  v2PublicProcedure?: string;
  /** Private failed-operation cleanup scope; populated solely from server-owned allocations. */
  v2PublicCompensation?: { baseId: string; tableIds: readonly string[] };
  permissions: Action[];
  // this is used to check if the user is in the space when the user operate in a space
  spaceId?: string;
  dataDb?: {
    mode: 'byodb';
    spaceId: string;
    connectionId: string;
    urlFingerprint?: string | null;
    displayHost?: string | null;
    displayDatabase?: string | null;
    internalSchema?: string | null;
  };
  // for share db adapter
  cookie?: string;
  oldField?: IFieldVo;
  organization?: {
    id: string;
    name: string;
    isAdmin: boolean;
    departments?: {
      id: string;
      name: string;
    }[];
  };
  tempAuthBaseId?: string; // for automation robot
  // Set with tempAuthBaseId for a base-scoped token that carries a real user (the one
  // execute-script hands to user code): it keeps that user's own role on tempAuthBaseId and
  // reaches nothing outside it, where a robot's base-scoped token is owner of the base.
  // Code that points tempAuthBaseId at a base for a trusted identity clears it, or that
  // identity inherits the script's limits.
  baseScopedUserToken?: boolean;
  // Told which project a v2 project copy is about to fill, so a caller that must not keep a
  // half-made copy (a template extract) can remove it when the copy fails.
  onBaseCopyCreated?: (baseId: string) => void;
  // When the JWT the request came with expires, in epoch seconds; absent for a browser session or
  // an access token. A temporary token asked for with it lives no longer.
  jwtExpiresAt?: number;
  authSource?: 'sandbox'; // temp user token minted for an AI sandbox
  sandboxPrincipal?: { principalType: string; principalId: string }; // whose chat minted the sandbox token; credentials resolve for it
  chatTurn?: { baseId: string; chatId: string; messageId: string }; // the agent turn the token was minted for; audit rows and charges name it
  appId?: string; // for app internal call
  // Active audit operation attribution. Outer-wins: the first withOperation() call sets
  // rootAction/operationId; downstream atomic audit rows keep their own `action` and copy
  // this operation into `payload.rootAction`.
  audit?: IAuditOperation;
  workflowContext?: IWorkflowContext;
  dataLoaderCache?: IDataLoaderCache;
  clearCacheKeys?: (keyof IPerformanceCacheStore)[];
  canaryHeader?: string; // x-canary header value for canary release override
  scheduleV2BackgroundTask?: ExecutionContextBackgroundTaskScheduler;
  useV2?: boolean; // Flag to indicate if V2 implementation should be used (set by V2FeatureGuard)
  /** Scoped host preview work must not initialize schemas or promote background workers. */
  v2PreviewReadOnly?: boolean;
  interactiveQueryAbort?: AbortSignal;
  requestAbortSignal?: AbortSignal;
  v2Reason?: IV2Reason; // Reason why V2 was enabled or disabled
  v2Feature?: V2Feature; // The feature name that triggered V2 check
  /** Observed execution for telemetry, separate from the rollout and permission inputs above. */
  v2ExecutionAttribution?: { useV2?: boolean; v2Reason?: IV2Reason; v2Feature?: V2Feature };
  windowId?: string; // Window ID from x-window-id header for undo/redo tracking
  recordRemovalReason?: IRecordRemovalReason; // set by the archive flow; flows into op events
  // cache for base share node tree (to avoid repeated queries within same request)
  baseShareNodeCache?: Map<
    string,
    { id: string; parentId: string | null; resourceType: string; resourceId: string | null }[]
  >;
  // cache for share-view scope resolution (one record write often triggers
  // multiple assert* calls; this dedupes the view + field lookups per request).
  // Type is `unknown` here to avoid a circular import with the record feature.
  // Keep values bounded — only store structured metadata (view config, field
  // list), never record payloads or unbounded user input.
  shareViewScopeCache?: Map<string, unknown>;
  // cache for data-db routing resolution (table/base → spaceId, space → resolved
  // data db). One request resolves the same routing several times across guards,
  // container lookup, and query paths; this dedupes the meta-db lookups.
  // Type is `unknown` to avoid importing the resolver types here.
  dataDbRoutingCache?: Map<string, unknown>;
  // cache for table → base → space ancestry rows shared across guards and
  // permission checks (see utils/meta-ancestry-cache.ts). Stores full rows
  // including soft-deleted ones; callers apply their own deletedTime filters.
  metaAncestryCache?: Map<string, unknown>;
}

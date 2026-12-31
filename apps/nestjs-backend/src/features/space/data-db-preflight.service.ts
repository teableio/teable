/* eslint-disable @typescript-eslint/naming-convention */
/* eslint-disable sonarjs/no-duplicate-string */
import { createHash, randomUUID } from 'node:crypto';
import { promises as dns } from 'node:dns';
import { isIP } from 'node:net';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { parseDsn } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type {
  IDataDbConnectionSummaryVo,
  IDataDbPreflightRo,
  IDataDbPreflightVo,
} from '@teable/openapi';
import { isBlockedAddress } from '@teable/v2-utils';
import type { Knex } from 'knex';
import createKnex from 'knex';
import type { Client } from 'pg';
import { PG_MISSING_DATABASE_PATTERN } from '../../utils/postgres-missing-object-patterns';
import { resolveDataDbInternalSchema } from './data-db-internal-schema';
import { activeSpaceDataDbMigrationStates } from './space-data-db-migration.constants';
import { resolveSpaceDataDbRelatedSpaces } from './space-data-db-related-spaces';

type IPreflightCapabilities = IDataDbPreflightVo['capabilities'];
type IPreflightClassification = IDataDbPreflightVo['classification'];
type IPreflightError = IDataDbPreflightVo['errors'][number];

export interface IDataDbPreflightClient {
  raw<T = unknown>(
    sql: string,
    bindings?: unknown[],
    options?: { literal: true }
  ): Promise<{ rows?: T[] } | T[]>;
  beginTransaction?(config: {
    isolationLevel: 'repeatable read';
    readOnly: boolean;
  }): Promise<IDataDbPreflightTransaction>;
  destroy(): Promise<void>;
}

export interface IDataDbPreflightTransaction {
  raw<T = unknown>(sql: string, bindings?: unknown[]): Promise<{ rows?: T[] } | T[]>;
  rollback(): Promise<void>;
}

export interface IDataDbDatabaseIdentity {
  systemIdentifier: string;
  databaseOid: string;
  databaseName: string;
}

/**
 * `pinnedHost`, when given, is the vetted IP address the connection must dial
 * instead of the URL host (see `DataDbPreflightService.resolveConnectionTarget`).
 */
export type IDataDbPreflightClientFactory = (
  url: string,
  pinnedHost?: string
) => IDataDbPreflightClient;
export const DATA_DB_PREFLIGHT_CLIENT_FACTORY = Symbol('DATA_DB_PREFLIGHT_CLIENT_FACTORY');

const DATA_PLANE_TABLES = [
  'computed_update_outbox',
  'computed_update_outbox_seed',
  'computed_update_dead_letter',
  'computed_update_run_history',
  'computed_update_pause_scope',
  'computed_update_stage_ledger',
  'computed_update_change_frontier',
  'computed_field_activity',
  'computed_table_activity',
  'computed_task_field_ref',
  'domain_event_outbox',
  'domain_event_delivery',
  'domain_event_inbox',
  'record_history',
  'table_trash',
  'record_trash',
  'record_removal_tombstone',
  '__undo_log',
  'attachments',
  'attachments_table',
];

// Additive migrations may be entirely absent on an otherwise complete older data DB.
// Each additive migration group is checked independently as all-or-none: a partially
// applied group is still incompatible and must be repaired before adoption.
const ADDITIVE_DATA_PLANE_TABLE_GROUPS = [
  ['__auto_number_counter'],
  ['record_trash_member'],
  ['field_trash_record'],
  ['record_trash_action', 'record_trash_receipt'],
  ['computed_reliability_issue', 'computed_reliability_scope'],
  ['base_vcs_head', 'base_vcs_change', 'base_vcs_commit'],
  ['base_vcs_object', 'base_vcs_checkpoint'],
] as const;
const ADDITIVE_DATA_PLANE_TABLES: readonly string[] = ADDITIVE_DATA_PLANE_TABLE_GROUPS.flat();

const hasCompleteAdditiveDataPlaneGroups = (internalTables: readonly string[]): boolean => {
  const present = new Set(internalTables);
  return ADDITIVE_DATA_PLANE_TABLE_GROUPS.every((group) => {
    const count = group.filter((table) => present.has(table)).length;
    return count === 0 || count === group.length;
  });
};
// Each entry here is optional on its own: it may appear on a compatible data DB without
// its sibling additions, so presence is never checked as an all-or-none group.
const OPTIONAL_ADDITIVE_DATA_PLANE_TABLES = ['computed_update_dead_letter_seed'];

const DATA_SCHEMA_MIGRATION_TABLE = '__teable_data_schema_migrations';
const DATA_PLANE_FUNCTIONS = ['__teable_capture_undo_row'];
const ALLOWED_INTERNAL_TABLES = new Set([
  ...DATA_PLANE_TABLES,
  ...ADDITIVE_DATA_PLANE_TABLES,
  ...OPTIONAL_ADDITIVE_DATA_PLANE_TABLES,
  DATA_SCHEMA_MIGRATION_TABLE,
  '_prisma_migrations',
]);
const MAINTENANCE_DATABASE_CANDIDATES = ['postgres', 'template1'];
const DEFAULT_CAPABILITIES: IPreflightCapabilities = {
  createSchema: false,
  createTable: false,
  createFunction: false,
  createTrigger: false,
  createRole: false,
  grantPrivileges: false,
  inspectActivity: false,
};

const PRIVATE_NETWORK_ERROR: IPreflightError = {
  code: 'PRIVATE_NETWORK_BLOCKED',
  message: 'Private network database hosts are blocked by default',
  remediation: 'Set TEABLE_SSRF_PROTECTION_DISABLED=true only in trusted self-hosted deployments.',
};

const HOST_OVERRIDE_BLOCKED_ERROR: IPreflightError = {
  code: 'HOST_OVERRIDE_BLOCKED',
  message:
    'The connection URL must name the database host in its authority; host-override query parameters (host, hostaddr, connectionString), Unix-socket paths and empty hosts are not allowed',
  remediation: 'Put the hostname in the URL itself and remove the overriding parameter.',
};

const HOST_RESOLUTION_FAILED_ERROR: IPreflightError = {
  code: 'HOST_RESOLUTION_FAILED',
  message: 'The database host could not be resolved',
  remediation: 'Check the hostname; it must resolve to a public address before Teable connects.',
};

const IPV6_NETWORK_UNREACHABLE_ERROR: IPreflightError = {
  code: 'IPV6_NETWORK_UNREACHABLE',
  message:
    'The database host resolved to an IPv6 address, but this Teable deployment cannot reach IPv6 networks.',
  remediation:
    'Use an IPv4-reachable database endpoint or connection pooler, or enable IPv6 outbound networking for this Teable deployment.',
};

const READ_ONLY_DATABASE_ERROR: IPreflightError = {
  code: 'READ_ONLY_DATABASE',
  message: 'The target PostgreSQL connection is read-only and cannot be used for BYODB.',
  remediation:
    'Use a writable primary database connection. For Supabase, prefer the direct database endpoint or a writable session pooler instead of a read-only replica endpoint.',
};

const normalizeRawRows = <T>(result: { rows?: T[] } | T[]): T[] => {
  if (Array.isArray(result)) {
    return result;
  }
  return result.rows ?? [];
};

type IActiveMigrationSummary = {
  id: string;
  state: string;
  targetInternalSchema: string;
  switchOnCompletion?: boolean | null;
  lastError: string | null;
  inventory: unknown;
  targetConnection: {
    provider: 'postgres';
    displayHost: string | null;
    displayDatabase: string | null;
    internalSchema: string;
    schemaVersion: string | null;
    lastValidatedAt: Date | null;
    lastError: string | null;
    capabilities: unknown;
  } | null;
};

type IDataDbSummaryPrisma = PrismaService & {
  spaceDataDbMigrationJob?: {
    findFirst(args: unknown): Promise<IActiveMigrationSummary | null>;
    findMany(args: unknown): Promise<IActiveMigrationSummary[]>;
  };
};

export const maskDatabaseUrl = (url: string): string => {
  const parsed = new URL(url);
  if (parsed.password) {
    parsed.password = '***';
  }
  return parsed.toString();
};

export const fingerprintDatabaseUrl = (url: string): string => {
  return `dbfp_${createHash('sha256').update(url).digest('hex')}`;
};

export const fingerprintDataDbConnection = (url: string, internalSchema: string): string => {
  return `dbfp_${createHash('sha256').update(`${url}\n${internalSchema}`).digest('hex')}`;
};

export const getDatabaseUrlDisplayParts = (url: string) => {
  const parsed = new URL(url);
  return {
    displayHost: parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname,
    displayDatabase: decodeURIComponent(parsed.pathname.replace(/^\//, '')),
  };
};

export const replaceDatabaseUrlDatabase = (url: string, database: string): string => {
  const parsed = new URL(url);
  parsed.pathname = `/${encodeURIComponent(database)}`;
  return parsed.toString();
};

const isPrivateNetworkAllowed = () => process.env.TEABLE_SSRF_PROTECTION_DISABLED === 'true';

/**
 * Query parameters that can point pg at a different endpoint than the URL
 * authority names: `pg-connection-string` (which knex hands the URL to) lets
 * `?host=` win over the authority host and copies `connectionString` into the
 * config, which pg then re-parses; `hostaddr` is libpq's equivalent. Any of
 * them would make the network guard vet one host while pg dials another
 * (GHSA-p7jc-ccj3-j23x / GHSA-rh8q-q9fx-pfcq).
 */
const HOST_OVERRIDE_QUERY_PARAMS = ['host', 'hostaddr', 'connectionString'] as const;

/**
 * The host pg would dial for `url`, derived the way `pg-connection-string`
 * does (percent-decoded authority host, IPv6 brackets stripped), or `null`
 * when the URL can steer the connection elsewhere: a host-override query
 * parameter, a Unix-socket path (`/run/...` or `%2Frun%2F...`), or an empty
 * host (pg would fall back to PGHOST / localhost).
 */
export const getDataDbConnectionHost = (url: string): string | null => {
  let parsed: URL;
  let hostname: string;
  try {
    parsed = new URL(url);
    hostname = decodeURIComponent(parsed.hostname);
  } catch {
    return null;
  }
  if (HOST_OVERRIDE_QUERY_PARAMS.some((param) => parsed.searchParams.has(param))) {
    return null;
  }
  if (!hostname || hostname.startsWith('/')) {
    return null;
  }
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
};

/**
 * pg connection config for `url` whose TCP target is `pinnedHost`, an address
 * `resolveConnectionTarget` already vetted. Built as an object so no string is
 * re-parsed on the way to the socket (knex re-parses URL strings, pg re-parses
 * `connectionString`). Mirrors what `pg-connection-string` derives from a URL:
 * percent-decoded credentials and database, every query parameter copied
 * through, `ssl` / `sslmode` mapped. The `sslcert` / `sslkey` / `sslrootcert`
 * file paths are deliberately left inert — honouring them would read local
 * files on the caller's behalf, and pg itself ignores the raw keys.
 */
export const buildPinnedDataDbConnection = (
  url: string,
  pinnedHost: string
): Knex.PgConnectionConfig => {
  const hostname = getDataDbConnectionHost(url);
  if (!hostname) {
    throw new Error('Cannot pin a connection whose URL does not name its host');
  }
  const parsed = new URL(url);
  const query: Record<string, string> = {};
  for (const [key, value] of parsed.searchParams.entries()) {
    query[key] = value;
  }
  const config: Record<string, unknown> = { ...query, host: pinnedHost };
  config.user = query.user || decodeURIComponent(parsed.username);
  config.password = query.password || decodeURIComponent(parsed.password);
  const port = Number.parseInt(query.port || parsed.port, 10);
  if (!Number.isNaN(port)) {
    config.port = port;
  }
  const database = parsed.pathname.slice(1);
  if (database) {
    config.database = decodeURI(database);
  }

  let ssl: unknown = query.ssl;
  if (ssl === 'true' || ssl === '1') {
    ssl = true;
  } else if (ssl === '0') {
    ssl = false;
  }
  if (query.sslcert || query.sslkey || query.sslrootcert || query.sslmode) {
    ssl = {};
  }
  if (query.sslmode === 'disable') {
    ssl = false;
  } else if (query.sslmode === 'no-verify') {
    ssl = { rejectUnauthorized: false };
  }
  if (ssl && !isIP(hostname)) {
    // pg only derives SNI and certificate identity from `host` when it is not
    // an IP literal; dialing the pinned address must still verify the
    // certificate against the hostname the user configured.
    ssl = { ...(typeof ssl === 'object' ? ssl : {}), servername: hostname };
  }
  if (ssl !== undefined) {
    config.ssl = ssl;
  }
  return config as Knex.PgConnectionConfig;
};

export const dataDbKnexClientFactory: IDataDbPreflightClientFactory = (url, pinnedHost) => {
  const client: Knex = createKnex({
    client: 'pg',
    connection: pinnedHost ? buildPinnedDataDbConnection(url, pinnedHost) : url,
    // min:0 惰性建连，单查询的 preflight 场景不受影响；上限 16 支撑迁移校验的
    // 表级并发（行数+内容哈希按表并行），acquire 超时同步放宽避免排队误报。
    pool: { min: 0, max: 16 },
    acquireConnectionTimeout: 60000,
  });
  return {
    raw: async <T>(sql: string, bindings?: unknown[], options?: { literal: true }) => {
      if (options?.literal) {
        // Migration files are PostgreSQL programs, not Knex binding templates.
        const connection = (await client.client.acquireConnection()) as Client;
        try {
          return await connection.query<T & Record<string, unknown>>(sql, bindings);
        } finally {
          await client.client.releaseConnection(connection);
        }
      }
      const result = bindings ? await client.raw(sql, bindings as never[]) : await client.raw(sql);
      return result as { rows?: T[] };
    },
    beginTransaction: async (config) => {
      const transaction = await client.transaction(config);
      return {
        raw: async <T>(sql: string, bindings?: unknown[]) => {
          const result = bindings
            ? await transaction.raw(sql, bindings as never[])
            : await transaction.raw(sql);
          return result as { rows?: T[] };
        },
        rollback: async () => {
          await transaction.rollback();
        },
      };
    },
    destroy: async () => client.destroy(),
  };
};

@Injectable()
export class DataDbPreflightService {
  private readonly clientFactory: IDataDbPreflightClientFactory;

  constructor(
    @Optional() private readonly prismaService?: PrismaService,
    @Optional()
    @Inject(DATA_DB_PREFLIGHT_CLIENT_FACTORY)
    clientFactory?: IDataDbPreflightClientFactory
  ) {
    this.clientFactory = clientFactory ?? dataDbKnexClientFactory;
  }

  async preflight(input: IDataDbPreflightRo): Promise<IDataDbPreflightVo> {
    const errors: IPreflightError[] = [];
    let internalSchema = '';
    let maskedUrl: string | undefined;
    let urlFingerprint: string | undefined;
    let displayHost: string | undefined;
    let displayDatabase: string | undefined;

    try {
      parseDsn(input.url);
      internalSchema = resolveDataDbInternalSchema(input.internalSchema, input.url);
      maskedUrl = maskDatabaseUrl(input.url);
      urlFingerprint = fingerprintDataDbConnection(input.url, internalSchema);
      const displayParts = getDatabaseUrlDisplayParts(input.url);
      displayHost = displayParts.displayHost;
      displayDatabase = displayParts.displayDatabase;
    } catch (error) {
      return this.buildResult({
        errors: [
          {
            code: 'INVALID_DATABASE_URL',
            message:
              error instanceof Error
                ? error.message.replace(input.url, '[redacted]')
                : 'Invalid URL',
          },
        ],
        classification: 'non-empty-unknown',
        internalSchema,
      });
    }

    const { pinnedHost, error: networkError } = await this.resolveConnectionTarget(input.url);
    if (networkError) {
      errors.push(networkError);
      return this.buildResult({
        errors,
        maskedUrl,
        urlFingerprint,
        displayHost,
        displayDatabase,
        classification: 'non-empty-unknown',
        internalSchema,
      });
    }

    if (!displayDatabase) {
      const databaseResult = await this.inspectServerDatabases(input.url, pinnedHost);
      return this.buildResult({
        errors,
        maskedUrl,
        urlFingerprint,
        displayHost,
        displayDatabase,
        serverVersion: databaseResult?.serverVersion,
        availableDatabases: databaseResult?.availableDatabases,
        requiresDatabaseSelection: true,
        classification: 'non-empty-unknown',
        internalSchema,
      });
    }

    const client = this.clientFactory(input.url, pinnedHost);
    try {
      const serverVersion = await this.getServerVersion(client);
      const availableDatabases = await this.listAvailableDatabases(client).catch(() => undefined);
      const capabilities = await this.detectCapabilities(client, errors);
      const classification = await this.classifyTarget(client, errors, internalSchema);

      return this.buildResult({
        errors,
        maskedUrl,
        urlFingerprint,
        displayHost,
        displayDatabase,
        serverVersion,
        availableDatabases,
        capabilities,
        classification,
        internalSchema,
      });
    } catch (error) {
      const missingDatabaseResult = this.isMissingDatabaseError(error)
        ? await this.inspectServerDatabases(input.url, pinnedHost)
        : undefined;
      errors.push({
        ...(this.isIpv6NetworkUnreachableError(error)
          ? IPV6_NETWORK_UNREACHABLE_ERROR
          : {
              code: 'CONNECTION_FAILED',
              message: this.sanitizeErrorMessage(error, input.url),
              remediation: 'Verify host, port, database name, credentials, and SSL settings.',
            }),
      });
      return this.buildResult({
        errors,
        maskedUrl,
        urlFingerprint,
        displayHost,
        displayDatabase,
        serverVersion: missingDatabaseResult?.serverVersion,
        availableDatabases: missingDatabaseResult?.availableDatabases,
        classification: 'non-empty-unknown',
        internalSchema,
      });
    } finally {
      await client.destroy().catch(() => undefined);
    }
  }

  async findMissingBaseSchema(url: string, baseIds: string[]): Promise<string | undefined> {
    if (!baseIds.length) return undefined;
    const { pinnedHost, error } = await this.resolveConnectionTarget(url);
    if (error) throw new Error(error.message);
    const client = this.clientFactory(url, pinnedHost);
    try {
      const rows = normalizeRawRows(
        await client.raw<{ id: string }>(
          `SELECT id FROM unnest(?::text[]) AS expected(id)
           WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = expected.id)
           LIMIT 1`,
          [baseIds]
        )
      );
      return rows[0]?.id;
    } finally {
      await client.destroy().catch(() => undefined);
    }
  }

  async inspectDatabaseIdentity(url: string): Promise<IDataDbDatabaseIdentity> {
    const { pinnedHost, error: networkError } = await this.resolveConnectionTarget(url);
    if (networkError) {
      throw new Error(networkError.message);
    }
    const client = this.clientFactory(url, pinnedHost);
    try {
      const rows = normalizeRawRows<IDataDbDatabaseIdentity>(
        await client.raw<IDataDbDatabaseIdentity>(`
          SELECT
            control.system_identifier::text AS "systemIdentifier",
            db.oid::text AS "databaseOid",
            current_database()::text AS "databaseName"
          FROM pg_catalog.pg_database AS db
          CROSS JOIN pg_catalog.pg_control_system() AS control
          WHERE db.datname = current_database()
        `)
      );
      const identity = rows[0];
      if (!identity?.systemIdentifier || !identity.databaseOid || !identity.databaseName) {
        throw new Error('PostgreSQL did not return a complete database identity');
      }
      return identity;
    } finally {
      await client.destroy().catch(() => undefined);
    }
  }

  async getSummary(
    spaceId: string,
    options?: { includeRelatedSpaces?: boolean }
  ): Promise<IDataDbConnectionSummaryVo> {
    // Cross-space link scan walks field.options with a global inbound prefilter and
    // routinely takes multi-seconds in production. Callers that only need binding
    // status (admin dialog first paint) can set includeRelatedSpaces=false.
    const includeRelatedSpaces = options?.includeRelatedSpaces !== false;

    if (this.prismaService) {
      const migrationSummary = await this.getActiveMigrationSummary(spaceId);
      if (migrationSummary) {
        // The active-migration branch answers from the job inventory snapshot, so
        // polling clients skip the cross-space link scan entirely.
        return migrationSummary;
      }

      const bindingPromise = this.prismaService.spaceDataDbBinding.findUnique({
        where: { spaceId },
        include: { dataDbConnection: true },
      });
      const relatedSpacesPromise = includeRelatedSpaces
        ? resolveSpaceDataDbRelatedSpaces(this.prismaService, spaceId)
        : Promise.resolve(undefined);
      const [binding, relatedSpaces] = await Promise.all([bindingPromise, relatedSpacesPromise]);

      if (binding?.mode === 'byodb' && binding.dataDbConnection) {
        return {
          mode: binding.mode,
          state: binding.state,
          provider: binding.dataDbConnection.provider,
          displayHost: binding.dataDbConnection.displayHost ?? undefined,
          displayDatabase: binding.dataDbConnection.displayDatabase ?? undefined,
          internalSchema: binding.dataDbConnection.internalSchema ?? undefined,
          schemaVersion: binding.dataDbConnection.schemaVersion ?? null,
          lastValidatedAt: binding.dataDbConnection.lastValidatedAt?.toISOString(),
          lastError: binding.dataDbConnection.lastError ?? undefined,
          capabilities: binding.dataDbConnection.capabilities as
            | IDataDbConnectionSummaryVo['capabilities']
            | undefined,
          health: {
            state: binding.dataDbConnection.healthState,
            reason: binding.dataDbConnection.healthReason,
            changedAt: binding.dataDbConnection.healthChangedAt?.toISOString(),
            lastCheckAt: binding.dataDbConnection.lastHealthCheckAt?.toISOString(),
          },
          ...(relatedSpaces ? { relatedSpaces } : {}),
        };
      }
      return {
        mode: 'default',
        state: 'ready',
        ...(relatedSpaces ? { relatedSpaces } : {}),
      };
    }
    return {
      mode: 'default',
      state: 'ready',
    };
  }

  private async getActiveMigrationSummary(
    spaceId: string
  ): Promise<IDataDbConnectionSummaryVo | null> {
    const migrationClient = (this.prismaService as IDataDbSummaryPrisma | undefined)
      ?.spaceDataDbMigrationJob;
    if (!migrationClient) {
      return null;
    }

    const job = await migrationClient
      .findFirst({
        where: {
          spaceId,
          state: { in: [...activeSpaceDataDbMigrationStates] },
        },
        include: { targetConnection: true },
        orderBy: { createdTime: 'desc' },
      })
      .catch((error) => {
        if (this.isMissingMigrationJobTableError(error)) {
          return null;
        }
        throw error;
      });
    const resolvedJob =
      job ??
      (await migrationClient
        .findMany({
          where: {
            state: { in: [...activeSpaceDataDbMigrationStates] },
          },
          include: { targetConnection: true },
          orderBy: { createdTime: 'desc' },
        })
        .then((jobs) =>
          jobs.find((candidate) =>
            this.migrationInventoryContainsSpace(candidate.inventory, spaceId)
          )
        )
        .catch((error) => {
          if (this.isMissingMigrationJobTableError(error)) {
            return null;
          }
          throw error;
        }));
    if (!resolvedJob) return null;

    const connection = resolvedJob.targetConnection;
    const inventory =
      resolvedJob.inventory && typeof resolvedJob.inventory === 'object'
        ? (resolvedJob.inventory as { relatedSpaces?: IDataDbConnectionSummaryVo['relatedSpaces'] })
        : {};
    const migration = {
      jobId: resolvedJob.id,
      state: resolvedJob.state as NonNullable<IDataDbConnectionSummaryVo['migration']>['state'],
      targetInternalSchema: resolvedJob.targetInternalSchema,
      switchOnCompletion: resolvedJob.switchOnCompletion === true,
      lastError: resolvedJob.lastError,
    };

    if (resolvedJob.switchOnCompletion !== true) {
      return {
        mode: 'default',
        state: 'ready',
        migration,
        relatedSpaces: inventory.relatedSpaces,
      };
    }

    return {
      mode: 'byodb',
      state: 'migrating',
      provider: connection?.provider ?? 'postgres',
      displayHost: connection?.displayHost ?? undefined,
      displayDatabase: connection?.displayDatabase ?? undefined,
      internalSchema: connection?.internalSchema ?? resolvedJob.targetInternalSchema,
      schemaVersion: connection?.schemaVersion ?? null,
      lastValidatedAt: connection?.lastValidatedAt?.toISOString(),
      lastError: resolvedJob.lastError ?? connection?.lastError ?? undefined,
      capabilities: connection?.capabilities as
        | IDataDbConnectionSummaryVo['capabilities']
        | undefined,
      migration,
      relatedSpaces: inventory.relatedSpaces,
    };
  }

  private migrationInventoryContainsSpace(inventory: unknown, spaceId: string) {
    if (!inventory || typeof inventory !== 'object') {
      return false;
    }
    const candidate = inventory as { spaceIds?: unknown; relatedSpaces?: { spaces?: unknown } };
    return (
      (Array.isArray(candidate.spaceIds) && candidate.spaceIds.includes(spaceId)) ||
      (Array.isArray(candidate.relatedSpaces?.spaces) &&
        candidate.relatedSpaces.spaces.some(
          (space) =>
            space &&
            typeof space === 'object' &&
            (space as { spaceId?: unknown }).spaceId === spaceId
        ))
    );
  }

  private isMissingMigrationJobTableError(error: unknown) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code)
        : '';
    const message = error instanceof Error ? error.message : String(error);
    return (
      message.includes('space_data_db_migration_job') &&
      (code === 'P2021' ||
        code === 'P2022' ||
        code === '42P01' ||
        message.includes('does not exist') ||
        message.includes('relation'))
    );
  }

  private buildResult({
    errors,
    maskedUrl,
    urlFingerprint,
    displayHost,
    displayDatabase,
    internalSchema,
    serverVersion,
    capabilities = DEFAULT_CAPABILITIES,
    classification,
    availableDatabases,
    requiresDatabaseSelection,
  }: {
    errors: IPreflightError[];
    maskedUrl?: string;
    urlFingerprint?: string;
    displayHost?: string;
    displayDatabase?: string;
    internalSchema?: string;
    serverVersion?: string;
    availableDatabases?: string[];
    requiresDatabaseSelection?: boolean;
    capabilities?: IPreflightCapabilities;
    classification: IPreflightClassification;
  }): IDataDbPreflightVo {
    const isUsableForNewSpace =
      classification === 'empty' || classification === 'teable-managed-compatible';
    return {
      ok: errors.length === 0 && isUsableForNewSpace,
      provider: 'postgres',
      maskedUrl,
      urlFingerprint,
      displayHost,
      displayDatabase,
      internalSchema,
      serverVersion,
      classification,
      availableDatabases,
      requiresDatabaseSelection,
      capabilities,
      errors,
    };
  }

  private sanitizeErrorMessage(error: unknown, rawUrl: string) {
    const message = error instanceof Error ? error.message : String(error);
    const withoutRawUrl = rawUrl ? message.replace(rawUrl, '[redacted]') : message;
    return withoutRawUrl.replace(/:[^:@/]+@/g, ':***@');
  }

  private isIpv6NetworkUnreachableError(error: unknown) {
    const code =
      error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
    const message = error instanceof Error ? error.message : String(error);
    return (
      (code === 'ENETUNREACH' || message.includes('ENETUNREACH')) &&
      /\b(?:[a-f0-9]{1,4}:){2,}[a-f0-9]{1,4}\b/i.test(message)
    );
  }

  /**
   * Vets the host the URL names and returns the single address pg must dial.
   * Fails closed: an override-able host, a resolver error and an empty answer
   * are all errors (they used to fall through as "allowed", leaving pg to run
   * its own unguarded lookup), and the vetted address is pinned so a DNS
   * rebind between this lookup and pg's cannot re-point the connection.
   * `pinnedHost` is undefined only when protection is disabled by env.
   */
  private async resolveConnectionTarget(
    url: string
  ): Promise<{ pinnedHost?: string; error?: IPreflightError }> {
    if (isPrivateNetworkAllowed()) {
      return {};
    }

    const hostname = getDataDbConnectionHost(url);
    if (!hostname) {
      return { error: HOST_OVERRIDE_BLOCKED_ERROR };
    }
    // Resolve to every candidate address, then reject with the vetted
    // `isBlockedAddress` (ipaddr.js: anything whose range() !== 'unicast').
    // This covers all of 127.0.0.0/8, 0.0.0.0, 100.64.0.0/10, link-local, ULA
    // and DNS-resolved private ranges — the hand-rolled denylist only caught
    // the single literal 127.0.0.1 (GHSA-p7jc-ccj3-j23x).
    let addresses: string[];
    if (isIP(hostname)) {
      addresses = [hostname];
    } else {
      try {
        addresses = (await dns.lookup(hostname, { all: true })).map(({ address }) => address);
      } catch {
        addresses = [];
      }
    }
    if (addresses.length === 0) {
      return { error: HOST_RESOLUTION_FAILED_ERROR };
    }
    if (addresses.some((address) => isBlockedAddress(address))) {
      return { error: PRIVATE_NETWORK_ERROR };
    }
    // Prefer IPv4: dialing a literal forfeits Node's happy-eyeballs fallback,
    // and IPv4-only egress is the common deployment shape.
    return { pinnedHost: addresses.find((address) => isIP(address) === 4) ?? addresses[0] };
  }

  private async getServerVersion(client: IDataDbPreflightClient) {
    const rows = normalizeRawRows<{ server_version: string }>(
      await client.raw('SHOW server_version')
    );
    return rows[0]?.server_version;
  }

  private async listAvailableDatabases(client: IDataDbPreflightClient) {
    const rows = normalizeRawRows<{ datname: string }>(
      await client.raw(`
        SELECT datname
        FROM pg_database
        WHERE datallowconn = true
          AND datistemplate = false
        ORDER BY datname ASC
      `)
    );
    return rows.map((row) => row.datname).filter(Boolean);
  }

  private isMissingDatabaseError(error: unknown) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '3D000') {
      return true;
    }

    const message = error instanceof Error ? error.message : String(error);
    return PG_MISSING_DATABASE_PATTERN.test(message);
  }

  private getMaintenanceDatabaseUrls(url: string) {
    const parsed = new URL(url);
    const requestedDatabase = decodeURIComponent(parsed.pathname.replace(/^\//, ''));
    const username = parsed.username ? decodeURIComponent(parsed.username) : undefined;
    const candidates = [...MAINTENANCE_DATABASE_CANDIDATES, username].filter(
      (database): database is string => Boolean(database && database !== requestedDatabase)
    );
    return [...new Set(candidates)].map((database) => replaceDatabaseUrlDatabase(url, database));
  }

  private async inspectServerDatabases(url: string, pinnedHost?: string) {
    for (const maintenanceUrl of this.getMaintenanceDatabaseUrls(url)) {
      const client = this.clientFactory(maintenanceUrl, pinnedHost);
      try {
        const serverVersion = await this.getServerVersion(client).catch(() => undefined);
        const availableDatabases = await this.listAvailableDatabases(client).catch(() => []);
        return { serverVersion, availableDatabases };
      } catch {
        // Try the next well-known maintenance database.
      } finally {
        await client.destroy().catch(() => undefined);
      }
    }
  }

  private async detectCapabilities(
    client: IDataDbPreflightClient,
    errors: IPreflightError[]
  ): Promise<IPreflightCapabilities> {
    const capabilities = { ...DEFAULT_CAPABILITIES };

    const readOnlyError = await this.checkReadOnlyTransaction(client);
    if (readOnlyError) {
      errors.push(readOnlyError);
      return capabilities;
    }

    try {
      const rows = normalizeRawRows<{ can_create: boolean }>(
        await client.raw(
          `SELECT has_database_privilege(current_database(), 'CREATE') AS can_create`
        )
      );
      capabilities.grantPrivileges = Boolean(rows[0]?.can_create);
    } catch (error) {
      errors.push({
        code: 'PRIVILEGE_CHECK_FAILED',
        message: this.sanitizeErrorMessage(error, ''),
      });
    }

    const schemaName = `__teable_byodb_preflight_${randomUUID()}`;
    try {
      await client.raw(`CREATE SCHEMA "${schemaName}"`);
      capabilities.createSchema = true;
      await client.raw(`CREATE TABLE "${schemaName}"."check_parent" ("id" text PRIMARY KEY)`);
      await client.raw(
        `CREATE TABLE "${schemaName}"."check_table" ("id" text PRIMARY KEY, "parent_id" text)`
      );
      await client.raw(`
        ALTER TABLE "${schemaName}"."check_table"
        ADD CONSTRAINT "check_table_parent_id_fkey"
        FOREIGN KEY ("parent_id") REFERENCES "${schemaName}"."check_parent" ("id")
      `);
      capabilities.createTable = true;
      await client.raw(`CREATE INDEX "check_table_id_idx" ON "${schemaName}"."check_table" ("id")`);
      await client.raw(`
        CREATE OR REPLACE FUNCTION "${schemaName}"."check_trigger_fn"()
        RETURNS trigger
        LANGUAGE plpgsql
        AS $$
        BEGIN
          RETURN NEW;
        END;
        $$;
      `);
      capabilities.createFunction = true;
      await client.raw(`
        CREATE TRIGGER "check_trigger"
        BEFORE INSERT ON "${schemaName}"."check_table"
        FOR EACH ROW
        EXECUTE FUNCTION "${schemaName}"."check_trigger_fn"();
      `);
      capabilities.createTrigger = true;
    } catch (error) {
      errors.push(
        this.isReadOnlyTransactionError(error)
          ? READ_ONLY_DATABASE_ERROR
          : {
              code: 'DDL_PRIVILEGE_CHECK_FAILED',
              message: this.sanitizeErrorMessage(error, ''),
              remediation:
                'Grant CREATE privileges required for schemas, tables, functions, triggers, and foreign key constraints.',
            }
      );
    } finally {
      if (capabilities.createSchema) {
        await client.raw(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`).catch(() => undefined);
      }
    }

    try {
      const rows = normalizeRawRows<{ can_create_role: boolean }>(
        await client.raw(
          `SELECT rolsuper OR rolcreaterole AS can_create_role FROM pg_roles WHERE rolname = current_user`
        )
      );
      capabilities.createRole = Boolean(rows[0]?.can_create_role);
    } catch {
      capabilities.createRole = false;
    }

    try {
      await client.raw(`SELECT COUNT(*) FROM pg_stat_activity WHERE usename = current_user`);
      capabilities.inspectActivity = true;
    } catch {
      capabilities.inspectActivity = false;
    }

    return capabilities;
  }

  private async checkReadOnlyTransaction(
    client: IDataDbPreflightClient
  ): Promise<IPreflightError | null> {
    try {
      const rows = normalizeRawRows<{ transaction_read_only: string }>(
        await client.raw('SHOW transaction_read_only')
      );
      return this.isTruthyPostgresSetting(rows[0]?.transaction_read_only)
        ? READ_ONLY_DATABASE_ERROR
        : null;
    } catch {
      return null;
    }
  }

  private isTruthyPostgresSetting(value: unknown) {
    return ['on', 'true', '1', 'yes'].includes(String(value ?? '').toLowerCase());
  }

  private isReadOnlyTransactionError(error: unknown) {
    const code =
      error && typeof error === 'object' ? String((error as { code?: unknown }).code ?? '') : '';
    const message = error instanceof Error ? error.message : String(error);
    return (
      code === '25006' ||
      /read-only transaction/i.test(message) ||
      /cannot execute .+ in a read-only transaction/i.test(message)
    );
  }

  private async classifyTarget(
    client: IDataDbPreflightClient,
    errors: IPreflightError[],
    internalSchema: string
  ): Promise<IPreflightClassification> {
    const [tableRows, functionRows] = await Promise.all([
      client.raw<{ table_schema: string; table_name: string }>(`
        SELECT table_schema, table_name
        FROM information_schema.tables
        WHERE table_type = 'BASE TABLE'
          AND table_schema NOT IN ('information_schema', 'pg_catalog', 'pg_toast')
          AND table_schema NOT LIKE 'pg_%'
      `),
      client.raw<{ routine_name: string }>(`
        SELECT routine_name
        FROM information_schema.routines
        WHERE routine_schema = '${internalSchema}'
      `),
    ]);

    const tables = normalizeRawRows(tableRows);
    const functions = normalizeRawRows(functionRows).map((row) => row.routine_name);
    const internalTables = tables
      .filter((table) => table.table_schema === internalSchema)
      .map((table) => table.table_name);
    const unknownInternalTables = internalTables.filter(
      (table) => !ALLOWED_INTERNAL_TABLES.has(table)
    );
    const managedTables = internalTables.filter((table) => DATA_PLANE_TABLES.includes(table));
    const managedFunctions = functions.filter((name) => DATA_PLANE_FUNCTIONS.includes(name));
    const additiveTables = internalTables.filter((table) =>
      ADDITIVE_DATA_PLANE_TABLES.includes(table)
    );
    const optionalAdditiveTables = internalTables.filter((table) =>
      OPTIONAL_ADDITIVE_DATA_PLANE_TABLES.includes(table)
    );
    const hasManagedObjects =
      managedTables.length > 0 ||
      managedFunctions.length > 0 ||
      additiveTables.length > 0 ||
      optionalAdditiveTables.length > 0;
    const hasCompleteAdditiveGroup = hasCompleteAdditiveDataPlaneGroups(internalTables);
    const hasAllBaselineObjects =
      DATA_PLANE_TABLES.every((table) => managedTables.includes(table)) &&
      DATA_PLANE_FUNCTIONS.every((func) => managedFunctions.includes(func));

    if (!hasManagedObjects && unknownInternalTables.length === 0) {
      return 'empty';
    }

    if (unknownInternalTables.length > 0) {
      errors.push({
        code: 'NON_EMPTY_UNKNOWN_DATABASE',
        message: `The ${internalSchema} schema already contains objects outside Teable management`,
        remediation: `Use a database without a conflicting ${internalSchema} schema, or remove the unknown objects from that schema.`,
      });
      return 'non-empty-unknown';
    }

    if (hasAllBaselineObjects && hasCompleteAdditiveGroup) {
      return 'teable-managed-compatible';
    }

    errors.push({
      code: 'INCOMPATIBLE_TEABLE_DATABASE',
      message: 'The target database contains partial Teable data-plane objects',
      remediation: 'Use a clean database or a compatible Teable data database manifest.',
    });
    return 'teable-managed-incompatible';
  }
}

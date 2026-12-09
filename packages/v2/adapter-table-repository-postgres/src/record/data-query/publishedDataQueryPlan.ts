import type { RecordQueryPluginScope } from '@teable/v2-core';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { sql, type CompiledQuery, type Kysely } from 'kysely';

export type PublishedDataQueryPlan = {
  readonly scan: 'index' | 'sequential' | 'other';
  readonly scope: 'restricted' | 'unrestricted';
  readonly estimatedRows?: number;
  readonly estimatedRelationRows?: number;
  readonly totalCost?: number;
  readonly sampledAt?: string;
  readonly indexCoverage?: 'covered' | 'uncovered';
  readonly matchingIndexUsed?: boolean;
  readonly candidateSignature?: string;
};

export type PublishedDataQueryCatalogRead = (
  transaction: Kysely<V1TeableDatabase>,
  relation: PhysicalRelation
) => Promise<{ matchingIndexNames: readonly string[]; candidateSignature: string } | undefined>;

export type CapturePublishedQueryStatement = (
  backendPid: number | undefined,
  statement: CompiledQuery<Record<string, unknown>> | undefined
) => void;

export type PublishedDataQueryPlanSubscriber = (
  sample: Promise<PublishedDataQueryPlan | undefined>
) => void;

export type PublishedDataQuerySampleIdentity = {
  readonly queryId: string;
  readonly revision: number;
  readonly structureHash?: string;
};

type PhysicalRelation = { readonly schema: string; readonly tableName: string };
type ProjectedScan = Pick<
  PublishedDataQueryPlan,
  'scan' | 'estimatedRows' | 'totalCost' | 'matchingIndexUsed'
>;
type Relation = { readonly schema?: string | null; readonly tableName: string };
type ExplainRow = { readonly 'QUERY PLAN': unknown };

const sampleIntervalMs = 30_000;
const statementTimeoutMs = '150ms';
let sampleInFlight = false;
const maxSampleKeys = 512;
const nextSampleAt = new Map<string, number>();

/** Keep the actual read and background planning on the same session, with separate transactions. */
export function readWithPublishedDataQueryPlan<T>(
  db: Kysely<V1TeableDatabase>,
  relation: Relation,
  scope: RecordQueryPluginScope,
  executeRead: (
    connection: Kysely<V1TeableDatabase>,
    captureStatement: CapturePublishedQueryStatement
  ) => Promise<T>,
  isSuccessful: (result: T) => boolean,
  readCatalog?: PublishedDataQueryCatalogRead,
  identity?: PublishedDataQuerySampleIdentity
): { read: Promise<T>; plan: Promise<PublishedDataQueryPlan | undefined> } | undefined {
  if (!relation.schema || sampleInFlight) return;
  const physical = { schema: relation.schema, tableName: relation.tableName };
  const executionScope =
    scope.recordSpec || scope.fieldMasks?.length || scope.readableFieldIds !== undefined
      ? 'restricted'
      : 'unrestricted';
  const sampleKey = JSON.stringify([
    physical.schema,
    physical.tableName,
    identity?.queryId,
    identity?.revision,
    identity?.structureHash,
    executionScope,
  ]);
  if (performance.now() < (nextSampleAt.get(sampleKey) ?? 0)) return;
  sampleInFlight = true;

  // The caller can receive rows as soon as the business transaction commits. The
  // reserved connection is released when the separately bounded sample finishes.
  let resolveRead!: (value: T) => void;
  let rejectRead!: (error: unknown) => void;
  const read = new Promise<T>((resolve, reject) => {
    resolveRead = resolve;
    rejectRead = reject;
  });
  const plan = db
    .connection()
    .execute(async (connection) => {
      const executed: { backendPid?: number; statement?: CompiledQuery<Record<string, unknown>> } =
        {};
      const result = await executeRead(connection, (backendPid, statement) => {
        if (backendPid === undefined || !statement) return;
        executed.backendPid = backendPid;
        executed.statement = statement;
      });
      resolveRead(result);
      const { backendPid, statement } = executed;
      if (backendPid === undefined || !statement || !isSuccessful(result)) return;
      return sampleOnConnection(
        connection,
        physical,
        backendPid,
        statement,
        executionScope,
        sampleKey,
        readCatalog
      );
    })
    .catch((error: unknown) => {
      rejectRead(error);
      return undefined;
    })
    .finally(() => {
      sampleInFlight = false;
    });
  return { read, plan };
}

export function publishReadPlan<T extends { isOk(): boolean }>(
  result: T,
  plan: Promise<PublishedDataQueryPlan | undefined> | undefined,
  subscriber: PublishedDataQueryPlanSubscriber | undefined
): T {
  if (plan && subscriber && result.isOk()) {
    try {
      subscriber(plan);
    } catch {
      // A diagnostic subscriber must not change the successful read result.
    }
  }
  return result;
}

async function sampleOnConnection(
  connection: Kysely<V1TeableDatabase>,
  physical: PhysicalRelation,
  expectedBackend: number,
  statement: CompiledQuery<Record<string, unknown>>,
  scope: PublishedDataQueryPlan['scope'],
  sampleKey: string,
  readCatalog?: PublishedDataQueryCatalogRead
): Promise<PublishedDataQueryPlan | undefined> {
  const { schema, tableName } = physical;
  return connection
    .transaction()
    .setAccessMode('read only')
    .setIsolationLevel('repeatable read')
    .execute(async (transaction) => {
      await sql`select pg_catalog.set_config('statement_timeout', ${statementTimeoutMs}, true)`.execute(
        transaction
      );
      const settings = await sql<{ backend_pid: number; estimated_rows: number; has_rls: boolean }>`
        select pg_catalog.pg_backend_pid() as backend_pid, c.reltuples as estimated_rows,
          c.relrowsecurity as has_rls
        from pg_catalog.pg_class c
        join pg_catalog.pg_namespace n on n.oid = c.relnamespace
        where n.nspname = ${schema} and c.relname = ${tableName} and c.relkind = 'r'
          -- HypoPG can hide real indexes or supply simulated indexes on this session.
          and not exists (select 1 from pg_catalog.pg_extension where extname = 'hypopg')
      `.execute(transaction);
      const relation = settings.rows[0];
      // Transaction pooling can change the backend. A database policy can also
      // depend on transaction state beyond the authorized application predicate.
      if (!relation || relation.backend_pid !== expectedBackend || relation.has_rls) return;

      const explain = {
        ...statement,
        sql: `explain (format json, verbose) ${statement.sql}`,
      };
      // Only an actual EXPLAIN attempt consumes the cooldown, including a timeout.
      nextSampleAt.delete(sampleKey);
      if (nextSampleAt.size >= maxSampleKeys) {
        const oldest = nextSampleAt.keys().next();
        if (!oldest.done) nextSampleAt.delete(oldest.value);
      }
      nextSampleAt.set(sampleKey, performance.now() + sampleIntervalMs);
      const result = await transaction.executeQuery<ExplainRow>(explain);
      const catalog =
        scope === 'unrestricted' ? await readCatalog?.(transaction, physical) : undefined;
      const projected = projectPublishedDataQueryPlan(
        result.rows[0]?.['QUERY PLAN'],
        physical,
        catalog?.matchingIndexNames
      );
      if (!projected) return;
      const estimatedRelationRows = readEstimate(relation.estimated_rows);
      return {
        ...projected,
        scope,
        sampledAt: new Date().toISOString(),
        ...(catalog
          ? {
              indexCoverage: catalog.matchingIndexNames.length ? 'covered' : 'uncovered',
              candidateSignature: catalog.candidateSignature,
            }
          : {}),
        ...(estimatedRelationRows === undefined ? {} : { estimatedRelationRows }),
      };
    });
}

const asObject = (data: unknown): Record<string, unknown> | undefined =>
  data && typeof data === 'object' ? (data as Record<string, unknown>) : undefined;

function planRoot(document: unknown): Record<string, unknown> | undefined {
  return asObject(asObject(Array.isArray(document) ? document[0] : document)?.Plan);
}

function readEstimate(raw: unknown): number | undefined {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

/** Only projects the exact physical relation's plan node, with no names, expressions or values. */
export function projectPublishedDataQueryPlan(
  document: unknown,
  relation: PhysicalRelation,
  matchingIndexes?: readonly string[]
): ProjectedScan | undefined {
  const root = planRoot(document);
  if (!root) return;

  const selected: { scan?: ProjectedScan } = {};
  function find(node: Record<string, unknown>, partial: boolean): boolean {
    const relationship = node['Parent Relationship'];
    if (relationship === 'InitPlan' || relationship === 'SubPlan') return true;
    const type = node['Node Type'];
    const isPartial =
      partial || node['Parallel Aware'] === true || type === 'Gather' || type === 'Gather Merge';
    if (node.Schema === relation.schema && node['Relation Name'] === relation.tableName) {
      if (selected.scan) return false;
      const access =
        type === 'Index Scan' || type === 'Index Only Scan' || type === 'Bitmap Heap Scan'
          ? 'index'
          : type === 'Seq Scan'
            ? 'sequential'
            : 'other';
      const estimatedRows = isPartial ? undefined : readEstimate(node['Plan Rows']);
      const matchingIndexUsed =
        matchingIndexes?.length && access !== 'other'
          ? indexPlanMatches(node, matchingIndexes)
          : undefined;
      selected.scan = {
        scan: access,
        ...(estimatedRows === undefined ? {} : { estimatedRows }),
        ...(matchingIndexUsed === undefined ? {} : { matchingIndexUsed }),
      };
      return true;
    }
    if (Array.isArray(node.Plans)) {
      for (const child of node.Plans as unknown[]) {
        const plan = asObject(child);
        if (plan && !find(plan, isPartial)) return false;
      }
    }
    return true;
  }

  if (!find(root, false) || !selected.scan) return;
  const totalCost = readEstimate(root['Total Cost']);
  return {
    ...selected.scan,
    ...(totalCost === undefined ? {} : { totalCost }),
  };
}

function indexPlanMatches(node: Record<string, unknown>, indexNames: readonly string[]): boolean {
  const indexName = node['Index Name'];
  if (typeof indexName === 'string') return indexNames.includes(indexName);
  const nodeType = node['Node Type'];
  if (nodeType !== 'Bitmap Heap Scan' && nodeType !== 'BitmapAnd' && nodeType !== 'BitmapOr')
    return false;
  if (!Array.isArray(node.Plans)) return false;
  return node.Plans.some((plan: unknown) => {
    const child = asObject(plan);
    const childType = child?.['Node Type'];
    return (
      child !== undefined &&
      child['Parent Relationship'] !== 'InitPlan' &&
      child['Parent Relationship'] !== 'SubPlan' &&
      (childType === 'Bitmap Index Scan' ||
        childType === 'BitmapAnd' ||
        childType === 'BitmapOr') &&
      indexPlanMatches(child, indexNames)
    );
  });
}

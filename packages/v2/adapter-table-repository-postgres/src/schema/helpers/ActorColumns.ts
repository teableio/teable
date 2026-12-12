import { sql, type CreateTableBuilder, type Kysely, type Transaction } from 'kysely';

import { toQualifiedIdentifierLiteral } from '../../shared/sqlIdentifiers';

export class ActorColumnsIncompatibleSchemaError extends Error {}

const INCOMPATIBLE_ACTOR_COLUMN_MESSAGE =
  'Actor columns must be nullable text without a non-null default or generation';

const actorPairs = [
  {
    typeColumn: '__created_by_actor_type',
    idColumn: '__created_by_actor_id',
    constraintName: '__created_by_actor_pair_check',
  },
  {
    typeColumn: '__last_modified_by_actor_type',
    idColumn: '__last_modified_by_actor_id',
    constraintName: '__last_modified_by_actor_pair_check',
  },
] as const;

const actorColumnNames = actorPairs.flatMap((pair) => [pair.typeColumn, pair.idColumn]);

type ActorColumnCatalogRow = {
  name: string;
  nullable: boolean;
  plain_text: boolean;
  default_expression: string | null;
  identity_kind: string;
  generated_kind: string;
};

type ActorConstraintCatalogRow = {
  name: string;
  kind: string;
  validated: boolean;
  definition: string;
};

const isCompatibleActorColumn = (column: ActorColumnCatalogRow): boolean =>
  column.plain_text &&
  column.nullable &&
  column.identity_kind === '' &&
  column.generated_kind === '' &&
  (column.default_expression === null || column.default_expression === 'NULL::text');

const stripOuterParens = (input: string): string => {
  let current = input.trim();
  while (current.startsWith('(') && current.endsWith(')')) {
    let depth = 0;
    let wrapsAll = true;
    for (let i = 0; i < current.length; i++) {
      const ch = current[i];
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0 && i < current.length - 1) {
          wrapsAll = false;
          break;
        }
      }
    }
    if (!wrapsAll || depth !== 0) break;
    current = current.slice(1, -1).trim();
  }
  return current;
};

const splitTopLevelLogical = (input: string, operator: 'OR' | 'AND'): string[] => {
  const stripped = stripOuterParens(input);
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  const upper = stripped.toUpperCase();
  const needle = ` ${operator} `;
  for (let i = 0; i <= stripped.length - needle.length; i++) {
    const ch = stripped[i];
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      depth--;
      continue;
    }
    if (depth === 0 && upper.startsWith(needle, i)) {
      parts.push(stripOuterParens(stripped.slice(start, i)));
      i += needle.length - 1;
      start = i + 1;
    }
  }
  parts.push(stripOuterParens(stripped.slice(start)));
  return parts;
};

const flattenTopLevelAnd = (input: string): string[] => {
  const parts = splitTopLevelLogical(input, 'AND');
  if (parts.length === 1) return parts;
  return parts.flatMap((part) => flattenTopLevelAnd(part));
};

const normalizePredicateAtom = (atom: string): string =>
  stripOuterParens(atom)
    .replaceAll('"', '')
    .replace(/\s+/g, ' ')
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\s*>\s*/g, ' > ')
    .trim()
    .toLowerCase();

const matchesExpectedActorPairCheck = (
  pair: (typeof actorPairs)[number],
  definition: string
): boolean => {
  const body = definition
    .trim()
    .replace(/^check\b/i, '')
    .replace(/\bnot\s+valid$/i, '')
    .trim();
  const orBranches = splitTopLevelLogical(body, 'OR');
  if (orBranches.length !== 2) return false;

  const expectedNullBranch = new Set([`${pair.typeColumn} is null`, `${pair.idColumn} is null`]);
  const expectedPresentBranch = new Set([
    `${pair.typeColumn} is not null`,
    `${pair.idColumn} is not null`,
    `length(${pair.typeColumn}) > 0`,
    `length(${pair.idColumn}) > 0`,
  ]);
  const exactSetMatch = (actual: string[], expected: ReadonlySet<string>) =>
    actual.length === expected.size &&
    new Set(actual).size === expected.size &&
    actual.every((item) => expected.has(item));

  const branchA = flattenTopLevelAnd(orBranches[0]!).map(normalizePredicateAtom);
  const branchB = flattenTopLevelAnd(orBranches[1]!).map(normalizePredicateAtom);
  return (
    (exactSetMatch(branchA, expectedNullBranch) && exactSetMatch(branchB, expectedPresentBranch)) ||
    (exactSetMatch(branchA, expectedPresentBranch) && exactSetMatch(branchB, expectedNullBranch))
  );
};

const queryActorColumnCatalog = async <DB>(
  db: Kysely<DB> | Transaction<DB>,
  identifier: string
): Promise<Map<string, ActorColumnCatalogRow>> => {
  const columns = await sql<ActorColumnCatalogRow>`
    SELECT a.attname AS name,
      NOT a.attnotnull AS nullable,
      (a.atttypid = 'pg_catalog.text'::regtype AND a.atttypmod = -1) AS plain_text,
      pg_get_expr(d.adbin, d.adrelid) AS default_expression,
      a.attidentity AS identity_kind, a.attgenerated AS generated_kind
    FROM pg_attribute a
    LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = ${identifier}::regclass AND a.attnum > 0 AND NOT a.attisdropped
      AND a.attname IN (${sql.join(actorColumnNames)})
  `.execute(db);
  return new Map(columns.rows.map((column) => [column.name, column]));
};

const queryActorConstraintCatalog = async <DB>(
  db: Kysely<DB> | Transaction<DB>,
  identifier: string
): Promise<Map<string, ActorConstraintCatalogRow>> => {
  const constraints = await sql<ActorConstraintCatalogRow>`
    SELECT conname AS name,
      contype AS kind,
      convalidated AS validated,
      pg_get_constraintdef(oid) AS definition
    FROM pg_constraint
    WHERE conrelid = ${identifier}::regclass
      AND conname IN (${sql.join(actorPairs.map((pair) => pair.constraintName))})
  `.execute(db);
  return new Map(constraints.rows.map((constraint) => [constraint.name, constraint]));
};

const assertCatalogCompatibility = (
  columns: ReadonlyMap<string, ActorColumnCatalogRow>,
  constraints: ReadonlyMap<string, ActorConstraintCatalogRow>
): void => {
  for (const name of actorColumnNames) {
    const column = columns.get(name);
    if (column && !isCompatibleActorColumn(column)) {
      throw new ActorColumnsIncompatibleSchemaError(INCOMPATIBLE_ACTOR_COLUMN_MESSAGE);
    }
  }
  for (const constraint of constraints.values()) {
    if (constraint.kind !== 'c') {
      throw new ActorColumnsIncompatibleSchemaError(
        'Actor pair constraints must be CHECK constraints'
      );
    }
  }
};

const isPairConstraintReady = (
  pair: (typeof actorPairs)[number],
  constraints: ReadonlyMap<string, ActorConstraintCatalogRow>,
  requireValidated: boolean
): boolean => {
  const constraint = constraints.get(pair.constraintName);
  if (!constraint || constraint.kind !== 'c') return false;
  if (requireValidated && !constraint.validated) return false;
  return matchesExpectedActorPairCheck(pair, constraint.definition);
};

const actorPairCheck = (pair: (typeof actorPairs)[number]) => {
  const type = sql.ref(pair.typeColumn);
  const id = sql.ref(pair.idColumn);
  return sql<boolean>`((${type} IS NULL AND ${id} IS NULL) OR
    (${type} IS NOT NULL AND ${id} IS NOT NULL
      AND length(${type}) > 0 AND length(${id}) > 0))`;
};

/** Only new physical CREATEs and the explicit enable operation own actor storage. */
export const addActorColumnsToCreateTable = <TB extends string, C extends string>(
  builder: CreateTableBuilder<TB, C>
) => {
  const withColumns = builder
    .addColumn('__created_by_actor_type', 'text')
    .addColumn('__created_by_actor_id', 'text')
    .addColumn('__last_modified_by_actor_type', 'text')
    .addColumn('__last_modified_by_actor_id', 'text');
  return actorPairs.reduce(
    (current, pair) => current.addCheckConstraint(pair.constraintName, actorPairCheck(pair)),
    withColumns
  );
};

/** The caller owns the exclusive schema lease, data transaction, and later capability publication. */
export const ensureActorColumnsInTransaction = async <DB>(
  db: Kysely<DB> | Transaction<DB>,
  schema: string | null,
  tableName: string,
  options?: { validate?: boolean }
): Promise<void> => {
  const identifier = toQualifiedIdentifierLiteral(schema, tableName);
  const target = sql.raw(identifier);
  const shouldValidate = options?.validate !== false;

  // Enable may wait for live writers or scan a populated table. Both waits are
  // bounded; an error aborts the caller's transaction without publishing capability.
  await sql`SET LOCAL lock_timeout = '3s'`.execute(db);
  await sql`SET LOCAL statement_timeout = '30s'`.execute(db);

  // Fast read-only check before taking ACCESS EXCLUSIVE: on retries after Phase 1 or Phase 2
  // already committed, avoid re-taking ACCESS EXCLUSIVE or dropping validated constraints.
  const initialColumns = await queryActorColumnCatalog(db, identifier);
  const initialConstraints = await queryActorConstraintCatalog(db, identifier);
  assertCatalogCompatibility(initialColumns, initialConstraints);
  const allColumnsPresent = actorColumnNames.every((name) => initialColumns.has(name));
  const allConstraintsSatisfied = actorPairs.every((pair) =>
    isPairConstraintReady(pair, initialConstraints, shouldValidate)
  );
  if (allColumnsPresent && allConstraintsSatisfied) {
    return;
  }

  // Serialize catalog inspection and DDL when columns or constraints need installation.
  await sql`LOCK TABLE ${target} IN ACCESS EXCLUSIVE MODE`.execute(db);
  const existing = await queryActorColumnCatalog(db, identifier);
  const constraints = await queryActorConstraintCatalog(db, identifier);
  assertCatalogCompatibility(existing, constraints);

  const pairsToValidate: Array<(typeof actorPairs)[number]> = [];
  for (const pair of actorPairs) {
    for (const name of [pair.typeColumn, pair.idColumn]) {
      if (!existing.has(name)) {
        await sql`ALTER TABLE ${target} ADD COLUMN ${sql.id(name)} text`.execute(db);
      }
    }
    if (!isPairConstraintReady(pair, constraints, false)) {
      // Reinstall the owned check rather than trusting a missing or weaker expression.
      // NOT VALID permits installation before validating existing rows (legacy nulls are valid).
      await sql`ALTER TABLE ${target}
        DROP CONSTRAINT IF EXISTS ${sql.id(pair.constraintName)},
        ADD CONSTRAINT ${sql.id(pair.constraintName)} CHECK ${actorPairCheck(pair)} NOT VALID`.execute(
        db
      );
      pairsToValidate.push(pair);
    } else if (shouldValidate && !constraints.get(pair.constraintName)?.validated) {
      pairsToValidate.push(pair);
    }
  }
  if (shouldValidate && pairsToValidate.length > 0) {
    // Validate remaining checks in one ALTER so PostgreSQL can share the existing-row scan.
    await sql`ALTER TABLE ${target} ${sql.join(
      pairsToValidate.map((pair) => sql`VALIDATE CONSTRAINT ${sql.id(pair.constraintName)}`)
    )}`.execute(db);
  }
};

/**
 * Validate unvalidated actor pair CHECK constraints in their own transaction without
 * taking ACCESS EXCLUSIVE. PostgreSQL runs VALIDATE CONSTRAINT under
 * SHARE UPDATE EXCLUSIVE, allowing concurrent SELECT/INSERT/UPDATE/DELETE.
 */
export const validateActorColumnsInTransaction = async <DB>(
  db: Kysely<DB> | Transaction<DB>,
  schema: string | null,
  tableName: string
): Promise<void> => {
  const identifier = toQualifiedIdentifierLiteral(schema, tableName);
  const target = sql.raw(identifier);

  await sql`SET LOCAL lock_timeout = '3s'`.execute(db);
  await sql`SET LOCAL statement_timeout = '60s'`.execute(db);

  const constraints = await queryActorConstraintCatalog(db, identifier);
  const unvalidated: Array<(typeof actorPairs)[number]> = [];
  for (const pair of actorPairs) {
    if (!isPairConstraintReady(pair, constraints, false)) {
      throw new ActorColumnsIncompatibleSchemaError(
        'Actor pair CHECK constraints must exist with the expected definition before validation'
      );
    }
    if (!constraints.get(pair.constraintName)?.validated) {
      unvalidated.push(pair);
    }
  }
  if (unvalidated.length === 0) {
    return;
  }

  await sql`ALTER TABLE ${target} ${sql.join(
    unvalidated.map((pair) => sql`VALIDATE CONSTRAINT ${sql.id(pair.constraintName)}`)
  )}`.execute(db);
};

/**
 * Read-only catalog verification run under the Phase 3 exclusive schema lease
 * before publishing actor_storage_version = 1.
 */
export const verifyActorColumnsReadyInTransaction = async <DB>(
  db: Kysely<DB> | Transaction<DB>,
  schema: string | null,
  tableName: string
): Promise<void> => {
  const identifier = toQualifiedIdentifierLiteral(schema, tableName);

  await sql`SET LOCAL lock_timeout = '3s'`.execute(db);
  await sql`SET LOCAL statement_timeout = '10s'`.execute(db);

  const existing = await queryActorColumnCatalog(db, identifier);
  for (const name of actorColumnNames) {
    const column = existing.get(name);
    if (!column || !isCompatibleActorColumn(column)) {
      throw new ActorColumnsIncompatibleSchemaError(INCOMPATIBLE_ACTOR_COLUMN_MESSAGE);
    }
  }

  const existingConstraints = await queryActorConstraintCatalog(db, identifier);
  for (const pair of actorPairs) {
    if (!isPairConstraintReady(pair, existingConstraints, true)) {
      throw new ActorColumnsIncompatibleSchemaError(
        'Actor pair CHECK constraints must exist and be validated'
      );
    }
  }
};

import type {
  AttachmentField,
  AutoNumberField,
  ButtonField,
  CheckboxField,
  ConditionalLookupField,
  ConditionalRollupField,
  CreatedByField,
  CreatedTimeField,
  DateField,
  DomainError,
  Field,
  FieldType,
  FormulaField,
  IFieldVisitor,
  LastModifiedByField,
  LastModifiedTimeField,
  LinkField,
  LongTextField,
  LookupField,
  MultipleSelectField,
  NumberField,
  RatingField,
  RollupField,
  SingleLineTextField,
  SingleSelectField,
  Table,
  UserField,
} from '@teable/v2-core';
import {
  buildErrorLiteral,
  buildUserTitleFromSnapshotSql,
  makeExpr,
  type SqlExpr,
  type SqlStorageKind,
  type SqlValueType,
} from '@teable/v2-formula-sql-pg';
import type { Result } from 'neverthrow';
import { err, ok } from 'neverthrow';

import { FieldOutputColumnVisitor } from '../FieldOutputColumnVisitor';
import type { ILateralContext, LinkOrderBy } from './ComputedFieldSelectExpressionVisitor';

const nullSqlForExpr = (valueType: SqlValueType, storageKind?: SqlStorageKind): string => {
  if (storageKind === 'json' || storageKind === 'array') return 'NULL::jsonb';
  switch (valueType) {
    case 'string':
      return 'NULL::text';
    case 'number':
      return 'NULL::double precision';
    case 'boolean':
      return 'NULL::boolean';
    case 'datetime':
      return 'NULL::timestamptz';
    default:
      return 'NULL';
  }
};

/**
 * Configuration for FieldReferenceSqlVisitor
 */
export interface IFieldReferenceSqlVisitorConfig {
  /** The table containing the fields */
  table: Table;
  /** The alias for the main table in the query */
  tableAlias: string;
  /** Context for managing lateral joins for link-based fields */
  lateral: ILateralContext;
  /** Foreign table IDs that are missing (e.g., deleted) and should be skipped */
  missingForeignTableIds?: ReadonlySet<string>;
  foreignTables?: ReadonlyMap<string, Table>;
  /** How formula references should treat lookup fields already marked hasError. */
  erroredLookupReferenceMode?: 'stored' | 'error';
}

/**
 * Visitor that generates SQL expressions for field references in formulas.
 *
 * This visitor handles the transformation of field references (e.g., {fieldName})
 * into appropriate SQL expressions. For fields that store JSON (like link, user, button)
 * or user snapshots (like createdBy, lastModifiedBy), it extracts the display value directly.
 *
 * Key behaviors:
 * - Link fields: Extract 'title' from JSON via lateral join
 * - User fields: Extract 'name' or 'title' from JSON
 * - CreatedBy/LastModifiedBy: Extract title/name from stored data-table snapshots
 * - Button fields: Extract 'title' from JSON
 * - Attachment fields: Extract 'name' from JSON
 * - Lookup/Rollup fields: Set up lateral joins and return appropriate expressions
 */
export class FieldReferenceSqlVisitor implements IFieldVisitor<SqlExpr> {
  private readonly columnVisitor = new FieldOutputColumnVisitor();
  private readonly table: Table;
  private readonly tableAlias: string;
  private readonly lateral: ILateralContext;
  private readonly missingForeignTableIds: ReadonlySet<string>;
  private readonly foreignTables?: ReadonlyMap<string, Table>;
  private readonly erroredLookupReferenceMode: 'stored' | 'error';

  constructor(config: IFieldReferenceSqlVisitorConfig) {
    this.table = config.table;
    this.tableAlias = config.tableAlias;
    this.lateral = config.lateral;
    this.missingForeignTableIds = config.missingForeignTableIds ?? new Set();
    this.foreignTables = config.foreignTables;
    this.erroredLookupReferenceMode = config.erroredLookupReferenceMode ?? 'stored';
  }

  private isMissingForeignTableId(tableId: string): boolean {
    return this.missingForeignTableIds.has(tableId);
  }

  private missingForeignTableExpr(field: Field): Result<SqlExpr, DomainError> {
    return ok(makeExpr('NULL', 'unknown', false, undefined, undefined, field));
  }

  private erroredFieldExpr(
    field: Field,
    options?: {
      valueType?: SqlValueType;
      isArray?: boolean;
      storageKind?: SqlStorageKind;
    }
  ): Result<SqlExpr, DomainError> {
    const storageKind = options?.storageKind;
    const valueSql = nullSqlForExpr(options?.valueType ?? 'unknown', storageKind);
    return ok(
      makeExpr(
        valueSql,
        options?.valueType ?? 'unknown',
        options?.isArray ?? false,
        'TRUE',
        buildErrorLiteral('REF', 'errored_field'),
        field,
        storageKind
      )
    );
  }

  private getLookupExprOptions(field: LookupField | ConditionalLookupField): Result<
    {
      valueType: SqlValueType;
      isArray: boolean;
      storageKind?: SqlStorageKind;
    },
    DomainError
  > {
    const multiplicityResult = field
      .isMultipleCellValue()
      .map((multiplicity) => multiplicity.isMultiple());
    if (multiplicityResult.isErr()) return err(multiplicityResult.error);
    const isArray = multiplicityResult.value;
    const innerFieldResult = field.innerField();
    const valueType = innerFieldResult.isOk()
      ? this.mapFieldTypeToValueType(innerFieldResult.value.type())
      : 'unknown';
    const storageKind = this.resolveLookupStorageKind(
      innerFieldResult.isOk() ? innerFieldResult.value.type() : undefined,
      isArray
    );

    return ok({ valueType, isArray, storageKind });
  }

  private getColAlias(field: Field): Result<string, DomainError> {
    return this.columnVisitor.getColumnAlias(field);
  }

  private quoteIdentifier(value: string): string {
    const escaped = value.replaceAll('"', '""');
    return `"${escaped}"`;
  }

  private qualify(alias: string, column: string): string {
    return `${this.quoteIdentifier(alias)}.${this.quoteIdentifier(column)}`;
  }

  /**
   * Map a FieldType to a SqlValueType for proper type coercion in formulas.
   */
  private mapFieldTypeToValueType(fieldType: FieldType): SqlValueType {
    const typeStr = fieldType.toString();
    if (typeStr === 'number' || typeStr === 'autoNumber' || typeStr === 'rating') {
      return 'number';
    }
    if (typeStr === 'checkbox') {
      return 'boolean';
    }
    if (typeStr === 'date' || typeStr === 'createdTime' || typeStr === 'lastModifiedTime') {
      return 'datetime';
    }
    return 'string';
  }

  private resolveLookupStorageKind(
    fieldType: FieldType | undefined,
    isMultiValue: boolean
  ): SqlStorageKind | undefined {
    if (isMultiValue) return 'array';
    if (!fieldType) return undefined;
    // Lookup lateral projections are JSONB aggregates. Single-value lookups use
    // `jsonb_agg(...)->0`, so formula coercion must treat the result as a JSON
    // scalar even when the looked-up inner field is a number/text/date.
    return 'json';
  }

  private getLinkOrderBy(field: LinkField): Result<LinkOrderBy | undefined, DomainError> {
    if (!field.relationship().isMultipleValue()) return ok(undefined);
    if (!field.hasOrderColumn()) return ok(undefined);

    const orderColumnResult = field.orderColumnName();
    if (orderColumnResult.isErr()) return err(orderColumnResult.error);
    const orderColumn = orderColumnResult.value;

    const relationship = field.relationship().toString();
    const usesJunction =
      relationship === 'manyMany' || (relationship === 'oneMany' && field.isOneWay());
    if (usesJunction) {
      return field.fkHostTableNameString().andThen((junctionTable) =>
        field.selfKeyNameString().andThen((selfKey) =>
          field.foreignKeyNameString().map((foreignKey): LinkOrderBy => ({
            source: 'junction',
            column: orderColumn,
            junctionTable,
            selfKey,
            foreignKey,
          }))
        )
      );
    }

    return ok({ source: 'foreign', column: orderColumn });
  }

  /**
   * Default handling for simple scalar fields.
   * Returns a direct column reference without any transformation.
   */
  private scalarColumn(
    field: Field,
    valueType: SqlValueType = 'unknown'
  ): Result<SqlExpr, DomainError> {
    return this.getColAlias(field).map((colAlias) =>
      makeExpr(
        this.qualify(this.tableAlias, colAlias),
        valueType,
        false,
        undefined,
        undefined,
        field,
        'scalar'
      )
    );
  }

  // ============================================================
  // Simple scalar fields - direct column reference
  // ============================================================

  visitSingleLineTextField(field: SingleLineTextField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field);
  }

  visitLongTextField(field: LongTextField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field);
  }

  visitNumberField(field: NumberField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field);
  }

  visitCheckboxField(field: CheckboxField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field);
  }

  visitDateField(field: DateField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field, 'datetime');
  }

  visitSingleSelectField(field: SingleSelectField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field);
  }

  visitMultipleSelectField(field: MultipleSelectField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field);
  }

  visitCreatedTimeField(field: CreatedTimeField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field, 'datetime');
  }

  visitLastModifiedTimeField(field: LastModifiedTimeField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field, 'datetime');
  }

  visitAutoNumberField(field: AutoNumberField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field);
  }

  visitRatingField(field: RatingField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field);
  }

  visitFormulaField(field: FormulaField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field);
  }

  // ============================================================
  // JSON fields with display value extraction
  // ============================================================

  /**
   * User field stores JSON with {id, title/name} or array of such objects for multiple users.
   * Return raw column reference - let formula functions handle the JSON as needed.
   * This preserves truthy behavior for IF() while formula display uses visitFormulaField's
   * storageKind='json' handling for extraction.
   */
  visitUserField(field: UserField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field);
  }

  /**
   * Button field stores JSON with {title, ...}.
   * Return raw column reference - let formula functions handle the JSON as needed.
   */
  visitButtonField(field: ButtonField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field);
  }

  /**
   * Attachment field stores JSON array with [{name, ...}, ...].
   * Return raw column reference - let formula functions handle the JSON as needed.
   */
  visitAttachmentField(field: AttachmentField): Result<SqlExpr, DomainError> {
    return this.scalarColumn(field);
  }

  // ============================================================
  // User ID fields with name lookup
  // ============================================================

  /**
   * CreatedBy stores a user snapshot JSON in the field column and the raw user id in __created_by.
   * Formula references must not query meta-plane users from the data DB.
   */
  visitCreatedByField(field: CreatedByField): Result<SqlExpr, DomainError> {
    return this.getColAlias(field).map((colAlias) => {
      const snapshotRef = this.qualify(this.tableAlias, colAlias);
      const idRef = this.qualify(this.tableAlias, '__created_by');
      // storageKind must stay 'scalar': the SQL is already a string title. Marking it 'json'
      // causes FormulaSqlPgTranslator/ComputedFieldSelectExpressionVisitor to re-cast the
      // title with ::jsonb and fail with "invalid input syntax for type json".
      return makeExpr(
        buildUserTitleFromSnapshotSql(snapshotRef, idRef),
        'string',
        false,
        undefined,
        undefined,
        field,
        'scalar'
      );
    });
  }

  /**
   * LastModifiedBy stores a snapshot in its field column. Track-all fields can fall back to the
   * raw __last_modified_by system id; tracked-subset fields should only use their stored value.
   */
  visitLastModifiedByField(field: LastModifiedByField): Result<SqlExpr, DomainError> {
    return this.getColAlias(field).map((colAlias) => {
      const snapshotRef = this.qualify(this.tableAlias, colAlias);
      const idRef = field.isTrackAll()
        ? this.qualify(this.tableAlias, '__last_modified_by')
        : undefined;
      return makeExpr(
        buildUserTitleFromSnapshotSql(snapshotRef, idRef),
        'string',
        false,
        undefined,
        undefined,
        field,
        'scalar'
      );
    });
  }

  // ============================================================
  // Link-based fields - require lateral joins
  // ============================================================

  /**
   * Link field requires lateral join to fetch linked record data.
   * Returns the raw lateral join result (JSON object or array).
   * The JSON extraction happens in visitFormulaField via storageKind='json'.
   */
  visitLinkField(field: LinkField): Result<SqlExpr, DomainError> {
    return this.getColAlias(field).andThen((colAlias) => {
      if (this.isMissingForeignTableId(field.foreignTableId().toString())) {
        return this.missingForeignTableExpr(field);
      }
      const isMultiValue = field.relationship().isMultipleValue();
      // Use the stored link snapshot for formula references. Recomputing the link through the
      // foreign display field can drop title when the foreign primary is itself stale/empty.
      return ok(
        makeExpr(
          this.qualify(this.tableAlias, colAlias),
          'unknown',
          isMultiValue,
          undefined,
          undefined,
          field,
          'json'
        )
      );
    });
  }

  /**
   * Lookup field requires lateral join to fetch data from foreign table.
   * Returns array of values from the looked-up field.
   */
  visitLookupField(field: LookupField): Result<SqlExpr, DomainError> {
    return this.getColAlias(field).andThen((colAlias) => {
      const exprOptionsResult = this.getLookupExprOptions(field);
      if (exprOptionsResult.isErr()) return err(exprOptionsResult.error);
      const exprOptions = exprOptionsResult.value;
      const condition = field.lookupOptions().condition();
      const linkFieldResult = field.linkField(this.table);
      if (linkFieldResult.isErr()) return this.erroredFieldExpr(field, exprOptions);
      // Preserve the legacy snapshot fallback for stale flags, but never read
      // a value awaiting cleanup after its source field or table was deleted.
      if (field.hasError().isError()) {
        if (this.erroredLookupReferenceMode === 'error') {
          return this.erroredFieldExpr(field, exprOptions);
        }
        const sourceId = field.foreignTableId().toString();
        const source = this.foreignTables?.get(sourceId);
        const missing =
          this.isMissingForeignTableId(sourceId) ||
          source?.getField((candidate) => candidate.id().equals(field.lookupFieldId())).isErr();
        return ok(
          makeExpr(
            missing
              ? `(CASE WHEN FALSE THEN ${this.qualify(this.tableAlias, colAlias)} END)`
              : this.qualify(this.tableAlias, colAlias),
            exprOptions.valueType,
            exprOptions.isArray,
            undefined,
            undefined,
            field,
            exprOptions.storageKind
          )
        );
      }
      const linkField = linkFieldResult.value;
      const orderByResult = this.getLinkOrderBy(linkField);
      if (orderByResult.isErr()) return err(orderByResult.error);
      const lateralAlias = this.lateral.addColumn(
        field.linkFieldId(),
        field.foreignTableId().toString(),
        colAlias,
        {
          type: 'lookup',
          isUnique: field.lookupOptions().isUnique(),
          foreignFieldId: field.lookupFieldId(),
          condition,
          orderBy: orderByResult.value,
          isMultiValue: exprOptions.isArray,
        }
      );
      return ok(
        makeExpr(
          this.qualify(lateralAlias, colAlias),
          exprOptions.valueType,
          exprOptions.isArray,
          undefined,
          undefined,
          field,
          exprOptions.storageKind
        )
      );
    });
  }

  /**
   * Rollup field requires lateral join to aggregate data from foreign table.
   */
  visitRollupField(field: RollupField): Result<SqlExpr, DomainError> {
    return this.getColAlias(field).andThen((colAlias) => {
      if (this.isMissingForeignTableId(field.foreignTableId().toString())) {
        return this.erroredFieldExpr(field);
      }
      if (field.hasError().isError()) {
        return this.erroredFieldExpr(field);
      }
      const expression = field.expression().toString();
      const linkFieldResult = field.linkField(this.table);
      if (linkFieldResult.isErr()) return this.erroredFieldExpr(field);
      const orderByResult = this.getLinkOrderBy(linkFieldResult.value);
      if (orderByResult.isErr()) return err(orderByResult.error);
      const condition = field.config().condition();
      const lateralAlias = this.lateral.addColumn(
        field.linkFieldId(),
        field.foreignTableId().toString(),
        colAlias,
        {
          type: 'rollup',
          foreignFieldId: field.lookupFieldId(),
          expression,
          orderBy: orderByResult.value,
          condition,
        }
      );
      return ok(makeExpr(this.qualify(lateralAlias, colAlias), 'unknown', false));
    });
  }

  /**
   * ConditionalLookup uses condition-based filtering instead of link relationships.
   */
  visitConditionalLookupField(field: ConditionalLookupField): Result<SqlExpr, DomainError> {
    return this.getColAlias(field).andThen((colAlias) => {
      const options = field.conditionalLookupOptions();
      const exprOptionsResult = this.getLookupExprOptions(field);
      if (exprOptionsResult.isErr()) return err(exprOptionsResult.error);
      const exprOptions = exprOptionsResult.value;
      if (this.isMissingForeignTableId(options.foreignTableId().toString())) {
        return this.erroredFieldExpr(field, exprOptions);
      }
      if (field.hasError().isError()) {
        return this.erroredFieldExpr(field, exprOptions);
      }
      const lateralAlias = this.lateral.addConditionalColumn(
        field.id(),
        options.foreignTableId().toString(),
        colAlias,
        {
          type: 'conditionalLookup',
          isUnique: options.isUnique(),
          foreignFieldId: options.lookupFieldId(),
          condition: options.condition(),
          isMultiValue: exprOptions.isArray,
        }
      );
      return ok(
        makeExpr(
          this.qualify(lateralAlias, colAlias),
          exprOptions.valueType,
          exprOptions.isArray,
          undefined,
          undefined,
          field,
          exprOptions.storageKind
        )
      );
    });
  }

  /**
   * ConditionalRollup uses condition-based filtering instead of link relationships.
   */
  visitConditionalRollupField(field: ConditionalRollupField): Result<SqlExpr, DomainError> {
    return this.getColAlias(field).andThen((colAlias) => {
      const config = field.config();
      if (this.isMissingForeignTableId(config.foreignTableId().toString())) {
        return this.erroredFieldExpr(field);
      }
      if (field.hasError().isError()) {
        return this.erroredFieldExpr(field);
      }
      const expression = field.expression().toString();
      const lateralAlias = this.lateral.addConditionalColumn(
        field.id(),
        config.foreignTableId().toString(),
        colAlias,
        {
          type: 'conditionalRollup',
          foreignFieldId: config.lookupFieldId(),
          expression,
          condition: config.condition(),
        }
      );
      return ok(makeExpr(this.qualify(lateralAlias, colAlias), 'unknown', false));
    });
  }
}

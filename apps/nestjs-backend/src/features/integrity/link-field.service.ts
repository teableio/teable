import { ConflictException, Injectable } from '@nestjs/common';
import { FieldType, LinkFieldCore, Relationship, type ILinkFieldOptions } from '@teable/core';
import { PrismaService, type Field } from '@teable/db-main-prisma';
import { IntegrityIssueType, type IIntegrityIssue } from '@teable/openapi';
import { PostgresTableRepository } from '@teable/v2-adapter-repository-postgres';
import { buildLinkValueSql } from '@teable/v2-adapter-table-repository-postgres';
import {
  DefaultTableMapper,
  FieldType as V2FieldType,
  type Field as V2Field,
} from '@teable/v2-core';
import { Knex } from 'knex';
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { InjectModel } from 'nest-knexjs';
import { InjectDbProvider } from '../../db-provider/db.provider';
import { IDbProvider } from '../../db-provider/db.provider.interface';
import {
  DatabaseRouter,
  type IDataPrismaQueryExecutor,
} from '../../global/database-router.service';
import { DATA_KNEX } from '../../global/knex/knex.module';

interface IStoredLinkField {
  id: string;
  name: string;
  dbFieldName: string;
  isMultipleCellValue: boolean | null;
  options: ILinkFieldOptions;
}

type ILinkFieldRow = Field & { table: { dbTableName: string } };
type AssertDisplayRead = (tableId: string, fieldId: string) => Promise<void>;

interface IResolvedLinkDisplayField {
  id: string;
  tableId: string;
  dbTableName: string;
  dbFieldName: string;
  field: V2Field;
}

interface IPreparedLinkCellRepair {
  fieldId: string;
  fieldName: string;
  sql: string;
  parameters: readonly unknown[];
}

const pgCompiler = new Kysely<unknown>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
});
const tableMapper = new DefaultTableMapper();
const foreignAlias = 'foreign_record';

@Injectable()
export class LinkFieldIntegrityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly databaseRouter: DatabaseRouter,
    @InjectDbProvider() private readonly dbProvider: IDbProvider,
    @InjectModel(DATA_KNEX) private readonly knex: Knex
  ) {}

  async getIssues(
    tableId: string,
    field: IStoredLinkField,
    scan?: { missingPayloadAsEmpty?: boolean }
  ): Promise<IIntegrityIssue[]> {
    const table = await this.prisma.tableMeta.findFirstOrThrow({
      where: { id: tableId, deletedTime: null },
      select: { name: true, dbTableName: true },
    });
    const data = await this.databaseRouter.dataPrismaExecutorForTable(tableId);
    const hasPayload = await this.dbProvider.checkColumnExist(
      table.dbTableName,
      field.dbFieldName,
      data
    );
    if (!hasPayload && !scan?.missingPayloadAsEmpty) return [];

    const query = this.knex(table.dbTableName + ' as source')
      .select('source.__id')
      .limit(1);
    if (hasPayload) {
      query
        .leftJoin(this.relations(field), 'related.self_id', 'source.__id')
        .where(this.invalidLinkValues(field));
    } else {
      // A native structure repair initializes the missing payload to NULL. Any
      // existing relation for a surviving source record will then need a rebuild.
      const { fkHostTableName, selfKeyName, foreignKeyName } = field.options;
      query
        .join(fkHostTableName + ' as host', `host.${selfKeyName}`, 'source.__id')
        .whereNotNull(`host.${foreignKeyName}`);
    }
    if (!(await data.$queryRawUnsafe<unknown[]>(query.toQuery())).length) return [];
    return [
      {
        type: IntegrityIssueType.InvalidLinkReference,
        fieldId: field.id,
        message: `Stored link values for "${field.name}" in "${table.name}" contain invalid values or do not match the underlying relations.`,
      },
    ];
  }

  async fix(
    fieldId: string,
    assertDisplayRead: AssertDisplayRead
  ): Promise<IIntegrityIssue | undefined> {
    const row = await this.findLink(fieldId);
    const data = await this.databaseRouter.dataPrismaExecutorForTable(row.tableId);
    const prepared = await this.prepareLinkRepair(row, data, assertDisplayRead);
    return this.rebuildV2LinkCellValues(prepared, data);
  }

  async prepareV2LinkCellRepair(
    fieldId: string,
    data: IDataPrismaQueryExecutor,
    assertDisplayRead: AssertDisplayRead
  ): Promise<IPreparedLinkCellRepair> {
    return this.prepareLinkRepair(await this.findLink(fieldId), data, assertDisplayRead);
  }

  async resolveRepairDisplayField({
    foreignTableId,
    lookupFieldId,
  }: Pick<
    ILinkFieldOptions,
    'foreignTableId' | 'lookupFieldId'
  >): Promise<IResolvedLinkDisplayField | null> {
    if (!foreignTableId || !lookupFieldId) return null;
    const where = {
      tableId: foreignTableId,
      deletedTime: null,
      table: { deletedTime: null },
    };
    const include = { table: { select: { dbTableName: true as const } } };
    const lookup = await this.prisma.field.findFirst({
      where: { ...where, id: lookupFieldId },
      include,
    });
    if (!lookup) return null;
    const display = this.toV2DisplayField(lookup);
    // The native read model checks the hydrated type. A lookup of a Checkbox
    // is persisted with the checkbox kind and hydrates as a Lookup.
    if (!display?.field.type().equals(V2FieldType.checkbox())) return display;

    const primary = await this.prisma.field.findFirst({
      where: { ...where, isPrimary: true },
      include,
      orderBy: [{ order: 'asc' }, { createdTime: 'asc' }],
    });
    return primary && primary.id !== lookup.id ? this.toV2DisplayField(primary) : null;
  }

  async rebuildV2LinkCellValues(
    prepared: IPreparedLinkCellRepair,
    data: IDataPrismaQueryExecutor
  ): Promise<IIntegrityIssue | undefined> {
    const count = await data.$executeRawUnsafe(prepared.sql, ...prepared.parameters);
    if (!count) return;
    return {
      type: IntegrityIssueType.InvalidLinkReference,
      fieldId: prepared.fieldId,
      message: `Rebuilt ${count} stored link values for "${prepared.fieldName}".`,
    };
  }

  private findLink(fieldId: string) {
    return this.prisma.field.findFirstOrThrow({
      where: {
        id: fieldId,
        type: FieldType.Link,
        OR: [{ isLookup: null }, { isLookup: false }],
        deletedTime: null,
      },
      include: { table: { select: { dbTableName: true } } },
    });
  }

  private toV2DisplayField(row: ILinkFieldRow): IResolvedLinkDisplayField | null {
    const field = tableMapper.fieldFromDTO(
      PostgresTableRepository.deserializeFieldDto({
        ...row,
        ai_config: row.aiConfig,
        cell_value_type: row.cellValueType,
        is_multiple_cell_value: row.isMultipleCellValue,
        not_null: row.notNull,
        is_computed: row.isComputed,
        is_lookup: row.isLookup,
        is_conditional_lookup: row.isConditionalLookup,
        has_error: row.hasError,
        lookup_linked_field_id: row.lookupLinkedFieldId,
        lookup_options: row.lookupOptions,
        db_field_name: row.dbFieldName,
        db_field_type: row.dbFieldType,
        is_pending: row.isPending,
      })
    );
    if (field.isErr()) return null;
    return {
      id: row.id,
      tableId: row.tableId,
      dbTableName: row.table.dbTableName,
      dbFieldName: row.dbFieldName,
      field: field.value,
    };
  }

  private async prepareLinkRepair(
    row: ILinkFieldRow,
    data: IDataPrismaQueryExecutor,
    assertDisplayRead: AssertDisplayRead
  ): Promise<IPreparedLinkCellRepair> {
    const options = JSON.parse(row.options as string) as ILinkFieldOptions;
    const field = { ...row, options };
    const sourceTable = row.table.dbTableName;
    const { relationship, fkHostTableName, selfKeyName, foreignKeyName } = options;
    const display = await this.resolveRepairDisplayField(options);
    if (display) await assertDisplayRead(display.tableId, display.id);
    if (
      !display ||
      !(await this.hasColumns(display.dbTableName, ['__id', display.dbFieldName], data))
    ) {
      throw new ConflictException(
        'Restore the linked display field before repairing stored link values.'
      );
    }

    const link = new LinkFieldCore();
    link.options = options;
    link.meta = row.meta ? JSON.parse(row.meta) : undefined;
    const ownsOrder = relationship !== Relationship.OneOne || foreignKeyName !== '__id';
    const orderColumn =
      ownsOrder && link.getHasOrderColumn() ? link.getOrderColumnName() : undefined;
    const usesJunction =
      relationship === Relationship.ManyMany ||
      (relationship === Relationship.OneMany && options.isOneWay);
    const tieBreaker = usesJunction ? '__id' : '__auto_number';
    // Native structure repair can recover relationships from the existing JSON.
    // Never overwrite it while any of the required storage columns are missing.
    if (
      !(await this.hasColumns(sourceTable, ['__id', field.dbFieldName], data)) ||
      !(await this.hasColumns(
        fkHostTableName,
        [
          selfKeyName,
          foreignKeyName,
          ...(orderColumn ? [orderColumn] : []),
          ...(field.isMultipleCellValue ? [tieBreaker] : []),
        ],
        data
      ))
    ) {
      throw new ConflictException('Restore the link storage before repairing stored link values.');
    }

    const value = buildLinkValueSql(display.field, foreignAlias, display.dbFieldName).compile(
      pgCompiler
    );
    const related = this.relations(field, {
      table: display.dbTableName,
      valueSql: value.sql,
      orderColumn: field.isMultipleCellValue ? orderColumn : undefined,
      tieBreaker: field.isMultipleCellValue ? tieBreaker : foreignKeyName,
    });
    const changed = this.knex(sourceTable + ' as source')
      .select('source.__id', 'related.cell')
      .leftJoin(related, 'related.self_id', 'source.__id')
      .where(this.invalidLinkValues(field));
    return {
      fieldId: field.id,
      fieldName: field.name,
      sql: this.knex
        .raw(
          'UPDATE ?? AS target SET ?? = changed.cell FROM (?) AS changed WHERE target.__id = changed.__id',
          [sourceTable, field.dbFieldName, changed]
        )
        .toQuery(),
      parameters: value.parameters,
    };
  }

  private async hasColumns(table: string, columns: string[], data: IDataPrismaQueryExecutor) {
    for (const column of columns) {
      if (!(await this.dbProvider.checkColumnExist(table, column, data))) return false;
    }
    return true;
  }

  private relations(
    field: IStoredLinkField,
    lookup?: { table: string; valueSql: string; orderColumn?: string; tieBreaker: string }
  ) {
    const { fkHostTableName, selfKeyName, foreignKeyName } = field.options;
    const self = `host.${selfKeyName}`;
    const foreign = `host.${foreignKeyName}`;
    const query = this.knex(fkHostTableName + ' as host')
      .select({ self_id: self })
      .whereNotNull(self)
      .whereNotNull(foreign)
      .groupBy(self)
      .as('related');
    if (field.isMultipleCellValue) {
      query.select(
        this.knex.raw('array_agg(??::text ORDER BY ??::text) AS ids', [foreign, foreign])
      );
    } else {
      query.select(this.knex.raw('min(??::text) AS ids', [foreign]));
    }
    if (lookup) {
      query.join(`${lookup.table} as ${foreignAlias}`, `${foreignAlias}.__id`, foreign);
      const tie = `host.${lookup.tieBreaker}`;
      const order = lookup.orderColumn
        ? this.knex.raw('?? NULLS LAST, ??', [`host.${lookup.orderColumn}`, tie])
        : this.knex.ref(tie);
      query.select(
        this.knex.raw(
          `(jsonb_agg(? ORDER BY ?))${field.isMultipleCellValue ? '' : '->0'} AS cell`,
          [this.knex.raw(lookup.valueSql), order]
        )
      );
    }
    return query;
  }

  private invalidLinkValues(field: IStoredLinkField) {
    const column = `source.${field.dbFieldName}`;
    if (!field.isMultipleCellValue) {
      return this.knex.raw(
        `
        (?? IS NOT NULL AND (??::jsonb->>'id') IS NULL)
        OR (??::jsonb->>'id') IS DISTINCT FROM related.ids
        OR jsonb_typeof(??::jsonb->'title') NOT IN ('string', 'null')`,
        [column, column, column, column]
      );
    }
    return this.knex.raw(
      `(?? IS NOT NULL AND jsonb_typeof(??::jsonb) <> 'array')
       OR ARRAY(
         SELECT CASE WHEN jsonb_typeof(value->'title') NOT IN ('string', 'null')
                     THEN NULL ELSE value->>'id' END
         FROM jsonb_array_elements(
           CASE WHEN jsonb_typeof(??::jsonb) = 'array' THEN ??::jsonb ELSE '[]'::jsonb END
         ) ORDER BY value->>'id'
       ) IS DISTINCT FROM COALESCE(related.ids, ARRAY[]::text[])`,
      [column, column, column, column]
    );
  }
}

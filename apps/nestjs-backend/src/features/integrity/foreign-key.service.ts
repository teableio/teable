import { Injectable } from '@nestjs/common';
import { FieldType, Relationship, type ILinkFieldOptions } from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import { IntegrityIssueType, type IIntegrityIssue } from '@teable/openapi';
import { Knex } from 'knex';
import { InjectModel } from 'nest-knexjs';
import type { IDataPrismaQueryExecutor } from '../../global/database-router.service';
import { DatabaseRouter } from '../../global/database-router.service';
import { DATA_KNEX } from '../../global/knex/knex.module';

@Injectable()
export class ForeignKeyIntegrityService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly databaseRouter: DatabaseRouter,
    @InjectModel(DATA_KNEX) private readonly knex: Knex
  ) {}

  async hasUnvalidatedConstraint(tableId: string, options: ILinkFieldOptions): Promise<boolean> {
    const { fkHostTableName, selfKeyName, foreignKeyName } = options;
    const sql = this.knex
      .raw(
        `SELECT EXISTS (
           SELECT 1 FROM pg_constraint fk
           JOIN pg_attribute col ON col.attrelid = fk.conrelid AND fk.conkey = ARRAY[col.attnum]
           WHERE fk.contype = 'f' AND NOT fk.convalidated
             AND fk.conrelid = to_regclass(?) AND col.attname IN (?, ?)
         ) AS present`,
        [this.knex.ref(fkHostTableName).toQuery(), selfKeyName, foreignKeyName]
      )
      .toQuery();
    const [result] = await this.databaseRouter.queryDataPrismaForTable<{ present: boolean }[]>(
      tableId,
      sql
    );
    return result.present;
  }

  async getIssues(
    tableId: string,
    field: { id: string; name: string; options: ILinkFieldOptions },
    unvalidatedOnly = false
  ): Promise<IIntegrityIssue[]> {
    const { fkHostTableName } = field.options;
    const queries = await this.orphanQueries(tableId, field.options);
    for (const { query, column, target } of queries) {
      // The native schema rule covers missing constraints. A NOT VALID constraint
      // can still have historical orphan rows, so check these relations separately.
      if (unvalidatedOnly) {
        query.whereRaw(
          `EXISTS (
             SELECT 1 FROM pg_constraint fk
             JOIN pg_attribute src ON src.attrelid = fk.conrelid AND fk.conkey = ARRAY[src.attnum]
             JOIN pg_attribute dst ON dst.attrelid = fk.confrelid AND fk.confkey = ARRAY[dst.attnum]
             WHERE fk.contype = 'f' AND NOT fk.convalidated
               AND fk.conrelid = to_regclass(?) AND src.attname = ?
               AND fk.confrelid = to_regclass(?) AND dst.attname = '__id'
           )`,
          [this.knex.ref(fkHostTableName).toQuery(), column, this.knex.ref(target).toQuery()]
        );
      }
      const orphan = await this.databaseRouter.queryDataPrismaForTable<unknown[]>(
        tableId,
        query.select(this.knex.raw('1')).limit(1).toQuery()
      );
      if (orphan.length) {
        return [
          {
            type: IntegrityIssueType.MissingRecordReference,
            fieldId: field.id,
            message: `Link "${field.name}" has references to missing records in ${fkHostTableName}.`,
          },
        ];
      }
    }
    return [];
  }

  async fix(fieldId: string, data: IDataPrismaQueryExecutor): Promise<IIntegrityIssue | undefined> {
    const field = await this.prisma.field.findFirstOrThrow({
      where: {
        id: fieldId,
        type: FieldType.Link,
        OR: [{ isLookup: null }, { isLookup: false }],
        deletedTime: null,
      },
    });
    const options = JSON.parse(field.options as string) as ILinkFieldOptions;
    const queries = await this.orphanQueries(field.tableId, options);
    const junction =
      options.relationship === Relationship.ManyMany ||
      (options.relationship === Relationship.OneMany && options.isOneWay);
    let fixed = 0;
    for (const { query, column } of queries) {
      const write = junction ? query.delete() : query.update({ [column]: null });
      fixed += await data.$executeRawUnsafe(write.toQuery());
    }
    if (!fixed) return;
    return {
      type: IntegrityIssueType.MissingRecordReference,
      fieldId,
      message: `Removed ${fixed} invalid record references from link "${field.name}".`,
    };
  }

  private async orphanQueries(tableId: string, options: ILinkFieldOptions) {
    const { foreignTableId, fkHostTableName, foreignKeyName, selfKeyName } = options;
    const tables = await this.prisma.tableMeta.findMany({
      where: { id: { in: [tableId, foreignTableId] }, deletedTime: null },
      select: { id: true, dbTableName: true },
    });
    const self = tables.find((table) => table.id === tableId);
    const foreign = tables.find((table) => table.id === foreignTableId);
    if (!self || !foreign) return [];

    const queries = [];
    for (const [column, target] of [
      [selfKeyName, self.dbTableName],
      [foreignKeyName, foreign.dbTableName],
    ]) {
      // Main-table record identifiers are never writable foreign keys.
      if (column === '__id') continue;
      const key = `host.${column}`;
      queries.push({
        column,
        target,
        query: this.knex(`${fkHostTableName} as host`)
          .whereNotNull(key)
          .whereNotExists(
            this.knex(`${target} as referenced`)
              .select(this.knex.raw('1'))
              .where('referenced.__id', this.knex.ref(key))
          ),
      });
    }
    return queries;
  }
}

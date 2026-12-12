import { CellValueType, DbFieldType, DriverClient, FieldType, parseFormula } from '@teable/core';
import type { FieldCore, TableDomain } from '@teable/core';
import type { Knex } from 'knex';
import { describe, expect, it, vi } from 'vitest';
import { SelectQueryPostgres } from '../../../db-provider/select-query/postgres/select-query.postgres';
import { SelectColumnSqlConversionVisitor } from './sql-conversion.visitor';

describe('SQL conversion unary numeric metadata', () => {
  const amount = {
    id: 'fldAmount',
    name: 'Amount',
    dbFieldName: 'amount',
    type: FieldType.Number,
    cellValueType: CellValueType.Number,
    dbFieldType: DbFieldType.Real,
    isLookup: false,
    isMultipleCellValue: false,
  } as FieldCore;
  const table = {
    getField: (id: string) => (id === amount.id ? amount : undefined),
    fieldList: [amount],
  } as unknown as TableDomain;
  const knex = {} as Knex;

  it.each(['-{fldAmount}', '(-{fldAmount})', '-(-{fldAmount})'])(
    'counts the nullable numeric expression %s',
    (operand) => {
      const context = {
        table,
        driverClient: DriverClient.Pg,
        selectionMap: new Map([[amount.id, '"amount"']]),
      };
      const query = new SelectQueryPostgres();
      query.setContext(context);
      const metadataSpy = vi.spyOn(query, 'setCallMetadata');
      const countSpy = vi.spyOn(query, 'count');
      const visitor = new SelectColumnSqlConversionVisitor(knex, query, context);

      const sql = parseFormula(`COUNT(${operand})`).accept(visitor);

      expect(metadataSpy).toHaveBeenCalledWith([{ type: 'number', isFieldReference: false }]);
      expect(countSpy).toHaveBeenCalledOnce();
      const [unarySql] = countSpy.mock.calls[0][0];
      expect(unarySql).toContain('"amount"');
      expect(sql).toBe(`(CASE WHEN ${unarySql} IS NOT NULL THEN 1 ELSE 0 END)`);
    }
  );
});

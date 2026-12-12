import { createV2PostgresPgliteDb } from '@teable/v2-adapter-db-postgres-pglite';
import {
  ensureV1MetaSchema,
  registerV2PostgresStateAdapter,
} from '@teable/v2-adapter-repository-postgres';
import type { domainError } from '@teable/v2-core';
import {
  ActorId,
  BaseId,
  FieldId,
  FieldName,
  type IFormulaAdmissionService,
  type ITableRepository,
  Table,
  TableId,
  TableName,
  getRandomString,
  startOperationAttribution,
  v2CoreTokens,
} from '@teable/v2-core';
import { container } from '@teable/v2-di';
import type { V1TeableDatabase } from '@teable/v2-postgres-schema';
import { describe, expect, it } from 'vitest';

const buildTable = (params: {
  baseId: BaseId;
  name: string;
  tableId?: TableId;
  fieldId?: FieldId;
}) => {
  const builder = Table.builder()
    .withBaseId(params.baseId)
    .withName(TableName.create(params.name)._unsafeUnwrap());
  if (params.tableId) {
    builder.withId(params.tableId);
  }
  const fieldBuilder = builder
    .field()
    .singleLineText()
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary();
  if (params.fieldId) {
    fieldBuilder.withId(params.fieldId);
  }
  fieldBuilder.done();
  builder.view().defaultGrid().done();
  return builder.build()._unsafeUnwrap();
};

describe('PostgresTableRepository pre-allocated ID conflict checks (PGlite)', () => {
  it('returns 4xx conflict without leaking constraint names for existing active or trashed IDs', async () => {
    const db = await createV2PostgresPgliteDb<V1TeableDatabase>({
      pg: { connectionString: 'memory://' },
    });

    try {
      await ensureV1MetaSchema(db);

      const c = container.createChildContainer();
      const okVoid = { isOk: () => true, isErr: () => false, value: undefined } as never;
      c.registerInstance<IFormulaAdmissionService>(v2CoreTokens.formulaAdmissionService, {
        admitNew: () => okVoid,
        admitUpdate: () => okVoid,
      });
      await registerV2PostgresStateAdapter(c, { db, ensureSchema: false });
      const repo = c.resolve<ITableRepository>(v2CoreTokens.tableRepository);

      const actorId = ActorId.create('system')._unsafeUnwrap();
      const context = { operationAttribution: startOperationAttribution(), actorId };
      const spaceId = `spc${getRandomString(16)}`;
      const baseA = BaseId.create(`bse${getRandomString(16)}`)._unsafeUnwrap();
      const baseB = BaseId.create(`bse${getRandomString(16)}`)._unsafeUnwrap();

      await db
        .insertInto('space')
        .values({ id: spaceId, name: 'Conflict Space', created_by: actorId.toString() })
        .execute();
      await db
        .insertInto('base')
        .values([
          {
            id: baseA.toString(),
            space_id: spaceId,
            name: 'Base A',
            order: 1,
            created_by: actorId.toString(),
          },
          {
            id: baseB.toString(),
            space_id: spaceId,
            name: 'Base B',
            order: 2,
            created_by: actorId.toString(),
          },
        ])
        .execute();

      const existingTableId = TableId.create(`tbl${getRandomString(16)}`)._unsafeUnwrap();
      const existingFieldId = FieldId.create(`fld${getRandomString(16)}`)._unsafeUnwrap();
      const trashedTableId = TableId.create(`tbl${getRandomString(16)}`)._unsafeUnwrap();
      const trashedFieldId = FieldId.create(`fld${getRandomString(16)}`)._unsafeUnwrap();

      (
        await repo.insert(
          context,
          buildTable({
            baseId: baseA,
            name: 'Active Table',
            tableId: existingTableId,
            fieldId: existingFieldId,
          })
        )
      )._unsafeUnwrap();

      const trashedTable = (
        await repo.insert(
          context,
          buildTable({
            baseId: baseA,
            name: 'Trashed Table',
            tableId: trashedTableId,
            fieldId: trashedFieldId,
          })
        )
      )._unsafeUnwrap();
      (await repo.delete(context, trashedTable))._unsafeUnwrap();

      const assertConflict = (error: ReturnType<typeof domainError.conflict>) => {
        expect(error).toMatchObject({
          code: 'table.id_conflict',
          tags: ['conflict'],
        });
        expect(error.message).not.toContain('table_meta_pkey');
        expect(error.message).not.toContain('field_pkey');
        expect(error.message).not.toContain('duplicate key');
      };

      for (const [targetBase, tableId] of [
        [baseA, existingTableId],
        [baseB, existingTableId],
        [baseB, trashedTableId],
      ] as const) {
        const res = await repo.insertMany(context, [
          buildTable({ baseId: targetBase, name: 'Dup Table', tableId }),
        ]);
        assertConflict(res._unsafeUnwrapErr());
      }

      for (const fieldId of [existingFieldId, trashedFieldId]) {
        const res = await repo.insertMany(context, [
          buildTable({ baseId: baseB, name: 'Dup Field', fieldId }),
        ]);
        assertConflict(res._unsafeUnwrapErr());
      }

      assertConflict(
        (
          await repo.insert(
            context,
            buildTable({ baseId: baseB, name: 'Single Dup Table', tableId: existingTableId })
          )
        )._unsafeUnwrapErr()
      );
      assertConflict(
        (
          await repo.insert(
            context,
            buildTable({ baseId: baseB, name: 'Single Dup Field', fieldId: existingFieldId })
          )
        )._unsafeUnwrapErr()
      );
    } finally {
      await db.destroy();
    }
  });
});

import {
  createStandaloneExecutionContext,
  createV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import {
  BaseId,
  CreateFieldsCommand,
  CreateRecordCommand,
  CreateTableCommand,
  FieldId,
  FieldType,
  type LinkField,
  TableByIdSpec,
  v2CoreTokens,
  type CreateFieldsResult,
  type CreateRecordResult,
  type CreateTableResult,
  type Field,
  type ICommandBus,
  type IComputedFieldBackfillService,
  type Table,
} from '@teable/v2-core';
import { sql } from 'kysely';
import { describe, expect, it } from 'vitest';

const dbTable = (table: Table) =>
  sql.table(table.dbTableName()._unsafeUnwrap().value()._unsafeUnwrap());
const dbColumn = (field: Field) =>
  sql.ref(field.dbFieldName()._unsafeUnwrap().value()._unsafeUnwrap());

const newFieldId = () => FieldId.generate()._unsafeUnwrap().toString();

const getField = (table: Table, id: string) =>
  table.getField((field) => field.id().toString() === id)._unsafeUnwrap({ withStackTrace: true });

describe('seeded cross-base computed repair backfill', () => {
  it.each(['ready', 'missing data', 'pending metadata', 'missing link column'] as const)(
    'refreshes the reverse link and its dependent values only for a ready, reachable target (%s)',
    async (targetState) => {
      const runtime = await createV2NodeTestContainer({ connectionString: 'memory://' });
      try {
        const { baseId, container, dataDb, metaDb, tableRepository } = runtime;
        const context = await createStandaloneExecutionContext(runtime);
        const commands = container.resolve<ICommandBus>(v2CoreTokens.commandBus);
        const backfill = container.resolve<IComputedFieldBackfillService>(
          v2CoreTokens.computedFieldBackfillService
        );
        const externalBaseId = BaseId.generate()._unsafeUnwrap().toString();
        const { space_id: spaceId } = await metaDb
          .selectFrom('base')
          .select('space_id')
          .where('id', '=', baseId.toString())
          .executeTakeFirstOrThrow();
        await metaDb
          .insertInto('base')
          .values({
            id: externalBaseId,
            space_id: spaceId,
            name: 'External base',
            order: 2,
            created_by: 'system',
          })
          .execute();

        const externalTitleId = newFieldId();
        const unrelatedId = newFieldId();
        const { table: external } = (
          await commands.execute<CreateTableCommand, CreateTableResult>(
            context,
            CreateTableCommand.create({
              baseId: externalBaseId,
              name: 'Projects',
              fields: [
                { id: externalTitleId, type: 'singleLineText', name: 'Title', isPrimary: true },
                {
                  id: unrelatedId,
                  type: 'formula',
                  name: 'Upper Title',
                  options: { expression: `UPPER({${externalTitleId}})` },
                },
              ],
              views: [{ type: 'grid' }],
            })._unsafeUnwrap()
          )
        )._unsafeUnwrap({ withStackTrace: true });
        const titleId = newFieldId();
        const linkId = newFieldId();
        const { table: source } = (
          await commands.execute<CreateTableCommand, CreateTableResult>(
            context,
            CreateTableCommand.create({
              baseId: baseId.toString(),
              name: 'Tasks',
              fields: [
                { id: titleId, type: 'singleLineText', name: 'Title', isPrimary: true },
                {
                  id: linkId,
                  type: 'link',
                  name: 'Projects',
                  options: {
                    baseId: externalBaseId,
                    foreignTableId: external.id().toString(),
                    relationship: 'manyMany',
                    lookupFieldId: externalTitleId,
                  },
                },
              ],
              views: [{ type: 'grid' }],
            })._unsafeUnwrap()
          )
        )._unsafeUnwrap({ withStackTrace: true });
        const link = getField(source, linkId);
        expect(link.type().equals(FieldType.link())).toBe(true);
        const reverseId = (link as LinkField).symmetricFieldId()?.toString();
        if (!reverseId) throw new Error('Expected a two-way link');

        const lookupId = newFieldId();
        const formulaId = newFieldId();
        const { table: target } = (
          await commands.execute<CreateFieldsCommand, CreateFieldsResult>(
            context,
            CreateFieldsCommand.create({
              baseId: externalBaseId,
              tableId: external.id().toString(),
              fields: [
                {
                  id: lookupId,
                  type: 'lookup',
                  name: 'Task Names',
                  options: {
                    linkFieldId: reverseId,
                    foreignTableId: source.id().toString(),
                    lookupFieldId: titleId,
                  },
                },
                {
                  id: formulaId,
                  type: 'formula',
                  name: 'Joined Task Names',
                  options: { expression: `ARRAY_JOIN({${lookupId}})` },
                },
              ],
            })._unsafeUnwrap()
          )
        )._unsafeUnwrap({ withStackTrace: true });

        const { record: project } = (
          await commands.execute<CreateRecordCommand, CreateRecordResult>(
            context,
            CreateRecordCommand.create({
              tableId: external.id().toString(),
              fields: { [externalTitleId]: 'Project One' },
            })._unsafeUnwrap()
          )
        )._unsafeUnwrap({ withStackTrace: true });
        const { record: task } = (
          await commands.execute<CreateRecordCommand, CreateRecordResult>(
            context,
            CreateRecordCommand.create({
              tableId: source.id().toString(),
              fields: { [titleId]: 'Task One', [linkId]: [{ id: project.id().toString() }] },
            })._unsafeUnwrap()
          )
        )._unsafeUnwrap({ withStackTrace: true });

        const local = (
          await tableRepository.findOne(context, TableByIdSpec.create(source.id()))
        )._unsafeUnwrap({ withStackTrace: true });
        const localLink = getField(local, linkId);
        const reverse = dbColumn(getField(target, reverseId));
        const lookup = dbColumn(getField(target, lookupId));
        const formula = dbColumn(getField(target, formulaId));
        const unrelated = dbColumn(getField(target, unrelatedId));
        const localLinkColumn = dbColumn(localLink);
        // Simulate stale cell values left behind after junction repair, retaining its edges.
        await sql`UPDATE ${dbTable(local)} SET ${localLinkColumn} = NULL`.execute(dataDb);
        await sql`UPDATE ${dbTable(target)} SET
          ${reverse} = NULL, ${lookup} = NULL, ${formula} = NULL, ${unrelated} = 'unchanged'
        `.execute(dataDb);
        if (targetState === 'missing data') {
          await sql`ALTER TABLE ${dbTable(target)} RENAME TO detached_projects`.execute(dataDb);
        } else if (targetState === 'missing link column') {
          await sql`ALTER TABLE ${dbTable(target)} DROP COLUMN ${reverse}`.execute(dataDb);
        } else if (targetState === 'pending metadata') {
          await metaDb
            .updateTable('table_meta')
            .set({ provision_state: 'pending' })
            .where('id', '=', target.id().toString())
            .execute();
        }

        const result = await backfill.executeSyncTables(context, {
          tables: [local],
          seedFieldIds: [localLink.id()],
          serializeWithWriters: true,
          includeOneManyTwoWay: true,
        });
        const { rows: localRows } = await sql<{ link: unknown }>`
          SELECT ${localLinkColumn} AS link FROM ${dbTable(local)}
        `.execute(dataDb);
        if (targetState !== 'ready') {
          expect(result._unsafeUnwrapErr().code).toBe(
            targetState === 'missing data'
              ? 'computed.backfill_table_lock_failed'
              : 'computed.backfill_target_unavailable'
          );
          expect(localRows).toEqual([{ link: null }]);
          return;
        }

        result._unsafeUnwrap({ withStackTrace: true });
        expect(localRows).toEqual([
          { link: [{ id: project.id().toString(), title: 'Project One' }] },
        ]);
        const { rows } = await sql`
          SELECT ${reverse} AS link, ${lookup} AS lookup, ${formula} AS formula,
            ${unrelated} AS unrelated
          FROM ${dbTable(target)}
        `.execute(dataDb);
        expect(rows).toEqual([
          {
            link: [{ id: task.id().toString(), title: 'Task One' }],
            lookup: ['Task One'],
            formula: 'Task One',
            unrelated: 'unchanged',
          },
        ]);
      } finally {
        await runtime.dispose();
      }
    }
  );
});

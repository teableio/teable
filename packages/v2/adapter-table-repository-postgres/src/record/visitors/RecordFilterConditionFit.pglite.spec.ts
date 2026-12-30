import { v2DataDbTokens } from '@teable/v2-adapter-db-postgres-pg';
import {
  createV2NodeTestContainer,
  type IV2NodeTestContainer,
} from '@teable/v2-container-node-test';
import {
  ActorId,
  buildRecordConditionSpec,
  canEvaluateRecordFilterCondition,
  CreateFieldCommand,
  CreateRecordCommand,
  CreateTableCommand,
  FieldId,
  FieldValueTypeVisitor,
  getFieldConditionKind,
  getValidRecordConditionOperators,
  isSameFieldConditionKind,
  recordConditionOperatorSchema,
  recordConditionOperatorsExpectingArray,
  recordConditionOperatorsExpectingNull,
  startOperationAttribution,
  Table,
  v2CoreTokens,
  type CreateTableResult,
  type ICommandBus,
  type IExecutionContext,
  type IPublicCommand,
  type ITableRepository,
  type RecordFilterCondition,
} from '@teable/v2-core';
import { sql, type Kysely, type RawBuilder } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { TableRecordConditionWhereVisitor } from './TableRecordConditionWhereVisitor';

type FieldRow = {
  id: string;
  name: string;
  type: string;
  cell: 'string' | 'number' | 'boolean' | 'dateTime';
  multiple: boolean | null;
  column: string;
};

type Case = {
  /** Such as `number isGreater number lookup`. */
  name: string;
  field: string;
  operator: string;
  /** Another field, or a value. */
  comparedWith: string;
  isComparison: boolean;
  isUsable: boolean;
  /** A number compares with a text there, that says a number in some notation. */
  isNumeral: boolean;
  /** What the filter editor offers: a value of the type of the field, or a field of its kind. */
  isOffered: boolean;
  /** Missing when no SQL can be written for the condition. */
  where: RawBuilder<unknown> | undefined;
};

const day = {
  mode: 'exactDate',
  exactDate: '2026-01-02T00:00:00.000Z',
  timeZone: 'utc',
} as const;
/** Texts that are no numbers, and numbers whose list is none either. */
const samples = {
  string: ['old', '1-2'],
  number: [7, -2],
  boolean: [true, false],
  dateTime: ['2026-01-02T03:04:05.000Z', '2026-02-02T03:04:05.000Z'],
};
/** What JavaScript reads as numbers and dates, and PostgreSQL only in part. */
const numerals = ['5', '-.5', '1e3', ' 1.5E-3 ', '0b11', '1e400', '-1e400', '5e-400', ' '];
const days = ['2026-01-02', '2026-01-02 03:04', '2026-02-30', '2026-01-02 (Friday)'];
const items = samples.string.map((title, index) => ({ id: `item${index}`, title, name: title }));
const itemTypes = ['user', 'link', 'attachment'];

/**
 * A condition PostgreSQL cannot evaluate fails the read of a whole view. An undo decides without a
 * query which conditions it may leave in a filter. That is held here against the SQL they become,
 * for the fields, the operators and what those compare with in every combination. The filter
 * editor has no buttons, so neither has this.
 */
describe('which conditions PostgreSQL can evaluate', () => {
  let runtime: IV2NodeTestContainer;
  let kinds: ReadonlyMap<string, string>;
  let cases: Case[];
  let read: (conditions: ReadonlyArray<Case>) => Promise<void>;

  beforeAll(async () => {
    runtime = await createV2NodeTestContainer({ connectionString: 'memory://' });
    const db = runtime.container.resolve(v2DataDbTokens.db) as Kysely<never>;
    const context: IExecutionContext = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('system')._unsafeUnwrap(),
    };
    const commandBus = runtime.container.resolve<ICommandBus>(v2CoreTokens.commandBus);
    const done = async <T>(command: IPublicCommand): Promise<T> =>
      (await commandBus.execute<IPublicCommand, T>(context, command))._unsafeUnwrap();

    const baseId = runtime.baseId.toString();
    const { table: created } = await done<CreateTableResult>(
      CreateTableCommand.create({
        baseId,
        name: 'Conditions',
        fields: [{ type: 'singleLineText', name: 'title', isPrimary: true }],
        views: [{ type: 'grid' }],
      })._unsafeUnwrap()
    );
    const tableId = created.id().toString();
    const titleId = created.getFields()[0]!.id().toString();
    const add = async (name: string, field: Record<string, unknown>) => {
      const id = FieldId.generate()._unsafeUnwrap().toString();
      const input = { baseId, tableId, field: { id, name, ...field } };
      await done(CreateFieldCommand.create(input)._unsafeUnwrap());
      return id;
    };

    const date = (time: string) => ({
      type: 'date',
      options: { formatting: { date: 'YYYY-MM-DD', time, timeZone: 'utc' } },
    });
    const choices = samples.string.map((name) => ({ name, color: 'blue' }));
    const link = (relationship: string) => ({
      type: 'link',
      options: { relationship, foreignTableId: tableId, lookupFieldId: titleId, isOneWay: true },
    });
    const plain = {
      text: await add('text', { type: 'singleLineText' }),
      number: await add('number', { type: 'number' }),
      checkbox: await add('checkbox', { type: 'checkbox' }),
      day: await add('day', date('None')),
      time: await add('time', date('HH:mm')),
      select: await add('select', { type: 'singleSelect', options: { choices } }),
    };
    await add('selects', { type: 'multipleSelect', options: { choices } });
    await add('user', { type: 'user', options: { isMultiple: false } });
    await add('users', { type: 'user', options: { isMultiple: true } });
    await add('attachment', { type: 'attachment' });
    await add('link', link('manyOne'));
    const linkFieldId = await add('links', link('manyMany'));
    const from = { foreignTableId: tableId, linkFieldId };
    for (const [name, lookupFieldId] of Object.entries(plain)) {
      await add(`${name} lookup`, { type: 'lookup', options: { ...from, lookupFieldId } });
      if (name === 'select') continue;
      const options = { expression: `{${lookupFieldId}}` };
      await add(`${name} formula`, { type: 'formula', options });
    }
    const filterSet = [{ fieldId: titleId, operator: 'isNotEmpty' }];
    const condition = { filter: { conjunction: 'and', filterSet } };
    const rollups = {
      text: 'concatenate',
      number: 'sum',
      checkbox: 'and',
      day: 'max',
      time: 'max',
    } as const;
    for (const [name, rollup] of Object.entries(rollups)) {
      const lookupFieldId = plain[name as keyof typeof rollups];
      const options = { foreignTableId: tableId, lookupFieldId, condition };
      await add(`${name} conditional lookup`, { type: 'conditionalLookup', options });
      const expression = { expression: `${rollup}({values})` };
      await add(`${name} conditional rollup`, {
        type: 'conditionalRollup',
        options: expression,
        config: options,
      });
      await add(`${name} rollup`, {
        type: 'rollup',
        options: expression,
        config: { ...from, lookupFieldId },
      });
    }
    for (const title of ['with values', 'with others', 'empty']) {
      const input = { tableId, fields: { [titleId]: title } };
      await done(CreateRecordCommand.create(input)._unsafeUnwrap());
    }
    await runtime.processOutbox();

    const { rows: fields } = await sql<FieldRow>`
      select id, name, type, cell_value_type as cell, is_multiple_cell_value as multiple,
        db_field_name as column
      from field where table_id = ${tableId} order by name
    `.execute(db);
    const { rows: stored } = await sql<{ name: string }>`
      select db_table_name as name from table_meta where id = ${tableId}
    `.execute(db);
    const records = sql.table(stored[0]!.name);
    const { rows: columns } = await sql<{ name: string; type: string }>`
      select column_name as name, data_type as type from information_schema.columns
      where table_schema || '.' || table_name = ${stored[0]!.name}
    `.execute(db);
    // Straight into the columns: how the fields are computed is not what this is about.
    for (const field of fields) {
      const type = columns.find(({ name }) => name === field.column)!.type;
      const values: unknown[] = itemTypes.includes(field.type) ? items : samples[field.cell];
      for (const [index, value] of values.entries()) {
        const cell = field.multiple ? [value, values[1 - index]] : value;
        const text = type === 'jsonb' ? JSON.stringify(cell) : String(cell);
        await sql`
          update ${records} set ${sql.ref(field.column)} = ${sql.lit(text)}::${sql.raw(type)}
          where __auto_number = ${index + 1}
        `.execute(db);
      }
    }

    const byId = Table.specs().byId(created.id()).build()._unsafeUnwrap();
    const table = (
      await runtime.container
        .resolve<ITableRepository>(v2CoreTokens.tableRepository)
        .findOne(context, byId)
    )._unsafeUnwrap();
    const kindOf = ({ type, cell }: FieldRow) => (itemTypes.includes(type) ? type : cell);
    const fieldOf = ({ id }: FieldRow) =>
      table.getField((each) => each.id().toString() === id)._unsafeUnwrap();
    kinds = new Map(fields.map((each) => [each.name, getFieldConditionKind(fieldOf(each))]));

    const casesOf = (left: FieldRow): Case[] => {
      const field = fieldOf(left);
      const type = field.type().toString();
      const operators = getValidRecordConditionOperators(
        // A conditional rollup says it takes every operator. The editor goes by its result.
        type === 'conditionalRollup' ? table.getFields()[0]! : field,
        field.accept(new FieldValueTypeVisitor())._unsafeUnwrap()
      );
      const comparedWith = [
        ...[...Object.values(samples).flat(), ...numerals, ...days, day].map((value) => ({
          with: JSON.stringify(value),
          value,
          isComparison: false,
          isNumeral: numerals.includes(value as string),
          isOwn: (value === day ? 'dateTime' : typeof value) === left.cell,
        })),
        ...fields.map((right) => ({
          with: right.name,
          value: { type: 'field', fieldId: right.id },
          isComparison: true,
          isNumeral: false,
          isOwn: kindOf(right) === kindOf(left),
        })),
      ];
      return recordConditionOperatorSchema.options
        .filter((operator) => !recordConditionOperatorsExpectingNull.includes(operator))
        .flatMap((operator) => {
          const expectsList = recordConditionOperatorsExpectingArray.includes(operator);
          // Whether several numbers are the same as a value is asked of their texts.
          const comparesTexts = expectsList || (left.multiple && /^is(?:Not)?$/.test(operator));
          return comparedWith.flatMap(({ with: right, value, isComparison, isNumeral, isOwn }) => {
            const condition = {
              fieldId: left.id,
              operator,
              value: expectsList && typeof value !== 'object' ? [value] : value,
            } as RecordFilterCondition;
            const spec = buildRecordConditionSpec(table, condition);
            // Left out when a view is read, so it cannot fail that.
            if (spec.isErr()) return [];
            const visitor = new TableRecordConditionWhereVisitor({ tableAlias: 't' });
            const where = spec.value.accept(visitor).andThen(() => visitor.where());
            return {
              name: `${left.name} ${operator} ${right}`,
              field: left.name,
              operator,
              comparedWith: right,
              isComparison,
              isNumeral: isNumeral && left.cell === 'number' && !comparesTexts,
              isUsable: canEvaluateRecordFilterCondition(table, condition),
              isOffered: isOwn && operators.includes(operator),
              where: where.unwrapOr(undefined),
            };
          });
        });
    };
    cases = fields.flatMap(casesOf);
    read = async (conditions) => {
      const counts = conditions.map(({ name, where }) => {
        if (!where) throw new Error(`No SQL for ${name}`);
        return sql`count(*) filter (where ${where})`;
      });
      await sql`select ${sql.join(counts)} from ${records} as t`.execute(db);
    };
  });

  afterAll(() => runtime.dispose());

  /** Many are read at a time, and halved when that fails until it is known which ones do. */
  const failing = async (conditions: ReadonlyArray<Case>): Promise<string[]> => {
    if (conditions.length <= 200) {
      const isRead = await read(conditions).then(
        () => true,
        () => false
      );
      if (isRead) return [];
      if (conditions.length === 1) return [conditions[0]!.name];
    }
    const half = Math.ceil(conditions.length / 2);
    return [
      ...(await failing(conditions.slice(0, half))),
      ...(await failing(conditions.slice(half))),
    ];
  };

  it('lets none pass that fails', async () => {
    const passed = cases.filter(({ isUsable }) => isUsable);
    expect(passed.length).toBeGreaterThan(1000);
    expect(await failing(passed)).toEqual([]);
  });

  /** An undo does not look at the conditions on fields that still are of the same kind. */
  it('says the same of the conditions on fields of the same kind', () => {
    const said = new Map<string, string[]>();
    const say = (key: string, what: string) => said.set(key, [...(said.get(key) ?? []), what]);
    for (const { field, operator, comparedWith, isComparison, isUsable } of cases) {
      say(`${field} ${isComparison}`, `it ${operator} ${comparedWith}: ${isUsable}`);
      if (isComparison) say(`${comparedWith} true`, `${field} ${operator} it: ${isUsable}`);
    }
    let sameKinds = 0;
    for (const [name, kind] of kinds) {
      for (const [other, otherKind] of kinds) {
        for (const isComparison of [true, false]) {
          if (name >= other || !isSameFieldConditionKind(kind, otherKind, isComparison)) continue;
          sameKinds++;
          const [one, two] = [name, other].map((each) => said.get(`${each} ${isComparison}`));
          expect(two!.sort(), `${name} and ${other}`).toEqual(one!.sort());
        }
      }
    }
    expect(sameKinds).toBeGreaterThan(10);
  });

  it('refuses nothing the filter editor offers unless it fails', async () => {
    const offered = cases.filter(({ isOffered }) => isOffered);
    const refused = offered.filter(({ isUsable }) => !isUsable);
    expect(offered.length).toBeGreaterThan(1000);
    expect(refused.length).toBeGreaterThan(0);
    expect(await failing(refused)).toEqual(refused.map(({ name }) => name));
  });

  // A filter can hold a number as text, from the API or from when its field was one.
  it('refuses no number that is text unless it fails', async () => {
    const written = cases.filter(({ isNumeral }) => isNumeral);
    const refused = written.filter(({ isUsable }) => !isUsable);
    expect(written.length).toBeGreaterThan(refused.length);
    expect(await failing(refused)).toEqual(refused.map(({ name }) => name));
  });
});

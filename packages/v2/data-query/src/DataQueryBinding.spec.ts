import {
  ActorId,
  buildRecordConditionSpec,
  DefaultTableMapper,
  domainError,
  NoopLogger,
  RecordQueryPluginRunner,
  type ILinkFieldOptionsDTO,
  type IRecordQueryPlugin,
  type ITablePersistenceDTO,
  startOperationAttribution,
} from '@teable/v2-core';
import { err, ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import { assertDataQueryAccess } from './assertDataQueryAccess';
import {
  DataQueryBinding,
  DataQueryRelationBinding,
  validateDataQueryFilter,
} from './DataQueryBinding';
import { DataQueryDefinition } from './DataQueryDefinition';
import { DataQueryService } from './DataQueryService';
import { QueryExecutionService } from './QueryExecutionService';

const tableId = `tbl${'a'.repeat(16)}`;
const textId = `fld${'a'.repeat(16)}`;
const numberId = `fld${'b'.repeat(16)}`;
const otherNumberId = `fld${'c'.repeat(16)}`;
const checkboxId = `fld${'d'.repeat(16)}`;
const dateId = `fld${'e'.repeat(16)}`;
const linkId = `fld${'f'.repeat(16)}`;
const selectId = `fld${'s'.repeat(16)}`;
const mapper = new DefaultTableMapper();
const tableDto = (): ITablePersistenceDTO => ({
  id: tableId,
  baseId: `bse${'a'.repeat(16)}`,
  name: 'Original table',
  dbTableName: 'schema.original',
  primaryFieldId: textId,
  fields: [
    { id: textId, name: 'Title', dbFieldName: 'title', type: 'singleLineText' },
    { id: numberId, name: 'Amount', dbFieldName: 'amount', type: 'number' },
    { id: otherNumberId, name: 'Other', dbFieldName: 'other', type: 'number' },
    { id: checkboxId, name: 'Done', dbFieldName: 'done', type: 'checkbox' },
    { id: dateId, name: 'Date', dbFieldName: 'date', type: 'date' },
    {
      id: selectId,
      name: 'Priority',
      dbFieldName: 'priority',
      type: 'singleSelect',
      options: {
        choices: [
          { id: 'choP1', name: 'P1', color: 'blue' },
          { id: 'choP2', name: 'P2', color: 'yellow' },
          { id: 'choP3', name: 'P3', color: 'green' },
        ],
      },
    },
    {
      id: linkId,
      name: 'Relation',
      dbFieldName: 'relation',
      type: 'link',
      options: {
        relationship: 'manyOne',
        foreignTableId: `tbl${'b'.repeat(16)}`,
        lookupFieldId: textId,
        isOneWay: true,
        fkHostTableName: 'schema.original',
        selfKeyName: '__id',
        foreignKeyName: 'fk_relation',
      },
    },
  ],
  views: [{ id: `viw${'a'.repeat(16)}`, name: 'Grid', type: 'grid', columnMeta: {} }],
});
const records = {
  version: 1,
  kind: 'records',
  tableId,
  select: [{ fieldId: textId, alias: 'title' }],
};

describe('DataQueryBinding', () => {
  it('passes the bound plan to the v1 executor', async () => {
    const table = mapper.toDomain(tableDto())._unsafeUnwrap();
    const execute = vi.fn(async () => ok({ rows: [] }));
    const service = new DataQueryService(
      { findOne: async () => ok(table) },
      new RecordQueryPluginRunner([], new NoopLogger()),
      { execute }
    );
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('reader')._unsafeUnwrap(),
    };
    const definition = DataQueryDefinition.create(records)._unsafeUnwrap();

    expect((await service.execute(context, definition)).isOk()).toBe(true);
    expect(execute).toHaveBeenCalledWith(
      context,
      table,
      expect.anything(),
      expect.anything(),
      expect.objectContaining({
        plan: expect.objectContaining({ definitionVersion: 1, kind: 'records' }),
      })
    );
  });
  it('does not confuse composite or computed semantic values with primitive wire types', () => {
    const dto = tableDto();
    const userId = `fld${'u'.repeat(16)}`;
    const attachmentId = `fld${'v'.repeat(16)}`;
    const formulaId = `fld${'w'.repeat(16)}`;
    const table = mapper
      .toDomain({
        ...dto,
        fields: [
          ...dto.fields,
          {
            id: userId,
            name: 'Users',
            dbFieldName: 'users',
            type: 'user',
            options: { isMultiple: true },
          },
          { id: attachmentId, name: 'Files', dbFieldName: 'files', type: 'attachment' },
          {
            id: formulaId,
            name: 'Formula',
            dbFieldName: 'formula',
            type: 'formula',
            options: { expression: '1' },
            cellValueType: 'number',
            isMultipleCellValue: false,
          },
        ],
      })
      ._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      ...records,
      select: [
        { fieldId: userId, alias: 'users' },
        { fieldId: linkId, alias: 'related' },
        { fieldId: attachmentId, alias: 'files' },
        { fieldId: formulaId, alias: 'computed' },
        { fieldId: numberId, alias: 'amount' },
        { fieldId: checkboxId, alias: 'checked' },
      ],
    })._unsafeUnwrap();
    expect(
      DataQueryBinding.prepare(definition, table)
        ._unsafeUnwrap()
        .outputs.map(({ alias, wireType }) => ({ alias, wireType }))
    ).toEqual([
      { alias: 'users', wireType: 'unknown' },
      { alias: 'related', wireType: 'unknown' },
      { alias: 'files', wireType: 'unknown' },
      { alias: 'computed', wireType: 'unknown' },
      { alias: 'amount', wireType: 'numberOrString' },
      { alias: 'checked', wireType: 'boolean' },
    ]);
  });
  it('describes live outputs and rechecks forbidden/deleted fields without reading records', async () => {
    let current = mapper.toDomain(tableDto())._unsafeUnwrap();
    let forbidden = false;
    const plugin: IRecordQueryPlugin = {
      name: 'live-field-scope',
      supports: () => true,
      scope: () => ok(forbidden ? { readableFieldIds: new Set<string>() } : {}),
    };
    const execute = vi.fn(async () => ok({ rows: [] }));
    const findOne = vi.fn(async () => ok(current));
    const service = new QueryExecutionService(
      new DataQueryService({ findOne }, new RecordQueryPluginRunner([plugin], new NoopLogger()), {
        execute,
      })
    );
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('reader')._unsafeUnwrap(),
    };
    const definition = {
      ...records,
      parameters: { id: { type: 'string' } },
      recordId: { type: 'parameter', name: 'id' },
      sort: [{ fieldId: textId, order: 'asc' as const }],
      filter: { fieldId: textId, operator: 'is', value: 'Visible order' },
    };
    expect((await service.validate(context, { definition }))._unsafeUnwrap()).toEqual({
      outputs: [
        {
          alias: 'title',
          cellValueType: 'string',
          wireType: 'string' as const,
          isMultipleCellValue: false,
          nullable: true,
        },
      ],
    });
    const requested = (
      await service.validate(context, { definition, includeUsage: true })
    )._unsafeUnwrap();
    expect(requested.usage).toEqual([
      {
        source: 'root',
        tableId,
        fieldId: textId,
        usages: ['projection', 'filter', 'sort'],
      },
    ]);
    expect(JSON.stringify(requested.usage)).not.toContain('schema.original');
    expect(Object.keys(requested).sort()).toEqual(['outputs', 'usage']);
    const signed = (
      await service.validate(context, { definition, includeSchemaSignature: true })
    )._unsafeUnwrap();
    expect(Object.keys(signed).sort()).toEqual(['outputs', 'schemaSignature']);
    expect(signed.schemaSignature).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(signed.usage).toBeUndefined();
    expect(JSON.stringify(requested.usage)).not.toContain('title');
    forbidden = true;
    const denied = await service.validate(context, { definition, includeUsage: true });
    expect(denied.isErr()).toBe(true);
    expect(JSON.stringify(denied)).not.toContain('usage');
    expect(JSON.stringify(denied)).not.toContain('schema.original');
    forbidden = false;
    const changed = tableDto();
    changed.fields = changed.fields.filter((field) => field.id !== numberId);
    current = mapper.toDomain(changed)._unsafeUnwrap();
    expect(
      (
        await service.validate(context, {
          definition: { ...records, select: [{ fieldId: numberId, alias: 'amount' }] },
        })
      ).isErr()
    ).toBe(true);
    expect(execute).not.toHaveBeenCalled();
  });
  it('retains every predicate and field-reference dependency', () => {
    const definition = DataQueryDefinition.create({
      ...records,
      filter: {
        conjunction: 'and',
        items: [
          { fieldId: textId, operator: 'is', value: 'a' },
          {
            not: {
              fieldId: numberId,
              operator: 'isGreater',
              value: { type: 'field', fieldId: otherNumberId },
            },
          },
        ],
      },
    })._unsafeUnwrap();
    const binding = DataQueryBinding.prepare(
      definition,
      mapper.toDomain(tableDto())._unsafeUnwrap()
    )._unsafeUnwrap();
    expect(binding.dependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fieldId: textId, usages: ['projection', 'filter'] }),
        expect.objectContaining({ fieldId: numberId, usages: ['filter'] }),
        expect.objectContaining({ fieldId: otherNumberId, usages: ['reference'] }),
      ])
    );
    const removed = tableDto();
    removed.fields = removed.fields.filter((field) => field.id !== otherNumberId);
    expect(
      DataQueryBinding.prepare(definition, mapper.toDomain(removed)._unsafeUnwrap()).isErr()
    ).toBe(true);
  });

  it.each([1, 2])('locates a deleted projection field in a version %s binding', (version) => {
    const definition = DataQueryDefinition.create({
      ...records,
      version,
      select: [{ fieldId: numberId, alias: 'amount' }],
    })._unsafeUnwrap();
    const dto = tableDto();
    dto.fields = dto.fields.filter((field) => field.id !== numberId);
    const error = DataQueryBinding.prepare(
      definition,
      mapper.toDomain(dto)._unsafeUnwrap()
    )._unsafeUnwrapErr();

    expect(error).toMatchObject({
      code: 'data_query.field_missing',
      message: 'A required query field is missing',
      tags: ['validation'],
    });
    expect(error.details).toEqual({ fieldId: numberId });
    expect(JSON.stringify(error)).not.toMatch(/schema\.original|dbFieldName|fieldType|operator/);
  });

  it.each([1, 2])('locates a deleted filter-only field in a version %s binding', (version) => {
    const definition = DataQueryDefinition.create({
      ...records,
      version,
      filter: {
        conjunction: 'and',
        items: [{ not: { fieldId: numberId, operator: 'isGreater', value: 0 } }],
      },
    })._unsafeUnwrap();
    const dto = tableDto();
    dto.fields = dto.fields.filter((field) => field.id !== numberId);
    const error = DataQueryBinding.prepare(
      definition,
      mapper.toDomain(dto)._unsafeUnwrap()
    )._unsafeUnwrapErr();

    expect(error.code).toBe('data_query.field_missing');
    expect(error.details).toEqual({ fieldId: numberId, operator: 'isGreater' });
    expect(JSON.stringify(error)).not.toMatch(
      /schema\.original|dbFieldName|fieldType|supportedOperators/
    );
  });

  it('rejects invalid field operators, types and incomplete UI null filters instead of dropping them', () => {
    const table = mapper.toDomain(tableDto())._unsafeUnwrap();
    for (const filter of [
      { fieldId: textId, operator: 'isGreater', value: 'a' },
      { fieldId: numberId, operator: 'is', value: 'SECRET' },
      { fieldId: textId, operator: 'is', value: null },
      { fieldId: numberId, operator: 'is', value: { type: 'field', fieldId: textId } },
      {
        fieldId: numberId,
        operator: 'is',
        value: { type: 'field', fieldId: otherNumberId, tableId: `tbl${'z'.repeat(16)}` },
      },
    ]) {
      const definition = DataQueryDefinition.create({ ...records, filter })._unsafeUnwrap();
      const binding = DataQueryBinding.prepare(definition, table);
      expect(binding.isErr()).toBe(true);
      expect(JSON.stringify(binding._unsafeUnwrapErr())).not.toContain('SECRET');
    }
    const checkbox = DataQueryDefinition.create({
      ...records,
      filter: { fieldId: checkboxId, operator: 'is', value: null },
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(checkbox, table).isOk()).toBe(true);
    expect(checkbox.bind({})._unsafeUnwrap().filter).toMatchObject({ value: null });
  });

  it('locates an unsupported filter operator on the offending field instead of collapsing it', () => {
    const table = mapper.toDomain(tableDto())._unsafeUnwrap();
    const unsupported = DataQueryDefinition.create({
      ...records,
      filter: { fieldId: selectId, operator: 'isGreaterEqual', value: 'P2' },
    })._unsafeUnwrap();
    const error = DataQueryBinding.prepare(unsupported, table)._unsafeUnwrapErr();
    expect(error).toMatchObject({
      code: 'data_query.filter_operator_unsupported',
      tags: ['validation'],
      details: {
        fieldId: selectId,
        fieldType: 'singleSelect',
        operator: 'isGreaterEqual',
        supportedOperators: ['is', 'isNot', 'isAnyOf', 'isNoneOf', 'isEmpty', 'isNotEmpty'],
      },
    });
    expect(error.message).toContain(selectId);
    expect(error.message).toContain('singleSelect');
    expect(error.message).toContain('isGreaterEqual');
    expect(error.message).toContain('isAnyOf');

    const supported = DataQueryDefinition.create({
      ...records,
      filter: { fieldId: selectId, operator: 'isAnyOf', value: ['P2', 'P3'] },
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(supported, table).isOk()).toBe(true);
  });

  it('honors core checkbox null folding before locating a later unsupported leaf', () => {
    const table = mapper.toDomain(tableDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      ...records,
      filter: {
        conjunction: 'and',
        items: [
          { fieldId: checkboxId, operator: 'isNot', value: null },
          { fieldId: selectId, operator: 'isGreaterEqual', value: 'P2' },
        ],
      },
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(definition, table)._unsafeUnwrapErr()).toMatchObject({
      code: 'data_query.filter_operator_unsupported',
      details: { fieldId: selectId, operator: 'isGreaterEqual' },
    });

    const checkboxOnly = DataQueryDefinition.create({
      ...records,
      filter: { fieldId: checkboxId, operator: 'isNot', value: null },
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(checkboxOnly, table).isOk()).toBe(true);
  });

  it('honors core stale user-operator adaptation before locating a later unsupported leaf', () => {
    const userId = `fld${'u'.repeat(16)}`;
    const dto = tableDto();
    dto.fields = [
      ...dto.fields,
      {
        id: userId,
        name: 'Owner',
        dbFieldName: 'owner',
        type: 'user',
        options: { isMultiple: false },
      },
    ];
    const table = mapper.toDomain(dto)._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      ...records,
      filter: {
        conjunction: 'and',
        items: [
          { fieldId: userId, operator: 'isExactly', value: ['usrReader'] },
          { fieldId: selectId, operator: 'isGreaterEqual', value: 'P2' },
        ],
      },
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(definition, table)._unsafeUnwrapErr()).toMatchObject({
      code: 'data_query.filter_operator_unsupported',
      details: { fieldId: selectId, operator: 'isGreaterEqual' },
    });

    const adaptedOnly = DataQueryDefinition.create({
      ...records,
      filter: { fieldId: userId, operator: 'isExactly', value: ['usrReader'] },
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(adaptedOnly, table).isOk()).toBe(true);
  });

  it('withholds located operator details from a caller denied the table', async () => {
    const table = mapper.toDomain(tableDto())._unsafeUnwrap();
    let denied = true;
    const plugin: IRecordQueryPlugin = {
      name: 'table-guard',
      supports: () => true,
      guard: () =>
        denied
          ? err(domainError.forbidden({ code: 'data_query.forbidden', message: 'Denied' }))
          : ok(undefined),
    };
    const execute = vi.fn(async () => ok({ rows: [] }));
    const service = new DataQueryService(
      { findOne: async () => ok(table) },
      new RecordQueryPluginRunner([plugin], new NoopLogger()),
      { execute }
    );
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('reader')._unsafeUnwrap(),
    };
    const definition = DataQueryDefinition.create({
      ...records,
      filter: { fieldId: selectId, operator: 'isGreaterEqual', value: 'P2' },
    })._unsafeUnwrap();

    const forbidden = await service.execute(context, definition);
    expect(forbidden._unsafeUnwrapErr()).toMatchObject({
      code: 'data_query.forbidden',
      tags: ['forbidden'],
    });
    expect(JSON.stringify(forbidden._unsafeUnwrapErr())).not.toContain('singleSelect');
    expect(JSON.stringify(forbidden._unsafeUnwrapErr())).not.toContain('supportedOperators');
    expect(execute).not.toHaveBeenCalled();
    const forbiddenValidation = await service.validate(context, definition, {
      includeUsage: true,
    });
    expect(forbiddenValidation._unsafeUnwrapErr().code).toBe('data_query.forbidden');
    expect(JSON.stringify(forbiddenValidation)).not.toContain('usage');

    denied = false;
    expect((await service.execute(context, definition))._unsafeUnwrapErr()).toMatchObject({
      code: 'data_query.filter_operator_unsupported',
      details: { fieldId: selectId, fieldType: 'singleSelect', operator: 'isGreaterEqual' },
    });
    const invalidValidation = await service.validate(context, definition, {
      includeUsage: true,
    });
    expect(invalidValidation._unsafeUnwrapErr().code).toBe(
      'data_query.filter_operator_unsupported'
    );
    expect(JSON.stringify(invalidValidation)).not.toContain('usage');
    expect(execute).not.toHaveBeenCalled();
  });

  it('keeps located field and value errors distinct from operator and residual incompatibility', () => {
    const table = mapper.toDomain(tableDto())._unsafeUnwrap();
    expect(
      validateDataQueryFilter(table, {
        fieldId: `fld${'z'.repeat(16)}`,
        operator: 'is',
        value: 'x',
      })._unsafeUnwrapErr()
    ).toMatchObject({
      code: 'data_query.field_missing',
      message: 'A required filter field is missing',
      details: { fieldId: `fld${'z'.repeat(16)}`, operator: 'is' },
    });
    expect(
      validateDataQueryFilter(table, {
        fieldId: numberId,
        operator: 'is',
        value: 'not-a-number',
      })._unsafeUnwrapErr()
    ).toMatchObject({
      code: 'data_query.filter_value_type',
      message: 'Filter literal has an incompatible value type',
    });
    // A cross-table field reference is a residual incompatibility: its operator is valid,
    // so it cannot be attributed to one field/operator pair.
    expect(
      validateDataQueryFilter(table, {
        fieldId: numberId,
        operator: 'is',
        value: { type: 'field', fieldId: otherNumberId, tableId: `tbl${'z'.repeat(16)}` },
      })._unsafeUnwrapErr()
    ).toMatchObject({ code: 'data_query.filter_incompatible' });
  });

  it('resolves lookup operators through the inner field', () => {
    const lookupId = `fld${'l'.repeat(16)}`;
    const dto = tableDto();
    dto.fields = [
      ...dto.fields,
      {
        id: lookupId,
        name: 'Lookup priority',
        type: 'singleSelect',
        dbFieldName: 'lookup_priority',
        isLookup: true,
        isMultipleCellValue: false,
        options: {
          choices: [
            { id: 'choP1', name: 'P1', color: 'blue' },
            { id: 'choP2', name: 'P2', color: 'yellow' },
          ],
        },
        lookupOptions: {
          linkFieldId: linkId,
          foreignTableId: `tbl${'b'.repeat(16)}`,
          lookupFieldId: selectId,
        },
      },
    ];
    const table = mapper.toDomain(dto)._unsafeUnwrap();
    const unsupported = DataQueryDefinition.create({
      ...records,
      filter: { fieldId: lookupId, operator: 'isGreaterEqual', value: 'P2' },
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(unsupported, table)._unsafeUnwrapErr()).toMatchObject({
      code: 'data_query.filter_operator_unsupported',
      details: {
        fieldId: lookupId,
        fieldType: 'lookup',
        operator: 'isGreaterEqual',
        supportedOperators: ['is', 'isNot', 'isAnyOf', 'isNoneOf', 'isEmpty', 'isNotEmpty'],
      },
    });
    const supported = DataQueryDefinition.create({
      ...records,
      filter: { fieldId: lookupId, operator: 'is', value: 'P2' },
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(supported, table).isOk()).toBe(true);
  });

  it('revalidates runtime values even when representative parameter values pass', () => {
    const table = mapper.toDomain(tableDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      ...records,
      parameters: { amount: { type: 'number', nullable: true } },
      filter: { fieldId: numberId, operator: 'is', value: { type: 'parameter', name: 'amount' } },
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(definition, table).isOk()).toBe(true);
    const runtime = definition.bind({ amount: null })._unsafeUnwrap();
    expect(validateDataQueryFilter(table, runtime.filter).isErr()).toBe(true);
    expect(
      validateDataQueryFilter(table, {
        fieldId: numberId,
        operator: 'is',
        value: 'not-a-number',
      }).isErr()
    ).toBe(true);
    const wrongParameter = DataQueryDefinition.create({
      ...records,
      parameters: { amount: { type: 'string' } },
      filter: { fieldId: numberId, operator: 'is', value: { type: 'parameter', name: 'amount' } },
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(wrongParameter, table).isErr()).toBe(true);
  });

  it('rejects date range negation instead of silently dropping its predicate', () => {
    const table = mapper.toDomain(tableDto())._unsafeUnwrap();
    const range = {
      mode: 'dateRange' as const,
      exactDate: '2026-01-01T00:00:00.000Z',
      exactDateEnd: '2026-01-03T00:00:00.000Z',
      timeZone: 'UTC',
    };
    const definition = DataQueryDefinition.create({
      ...records,
      filter: { fieldId: dateId, operator: 'isNot', value: range },
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(definition, table).isErr()).toBe(true);
    const parameterized = DataQueryDefinition.create({
      ...records,
      parameters: { date: { type: 'date' } },
      filter: { fieldId: dateId, operator: 'isNot', value: { type: 'parameter', name: 'date' } },
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(parameterized, table).isOk()).toBe(true);
    expect(
      validateDataQueryFilter(
        table,
        parameterized.bind({ date: range })._unsafeUnwrap().filter
      ).isErr()
    ).toBe(true);
  });

  it('rejects missing and mismatched lookup and rollup relationships', () => {
    const lookupId = `fld${'g'.repeat(16)}`;
    const rollupId = `fld${'h'.repeat(16)}`;
    const dto = tableDto();
    dto.fields = dto.fields.map((field) =>
      field.type === 'link'
        ? { ...field, options: { ...field.options, relationship: 'manyMany' } }
        : field
    );
    const config = {
      linkFieldId: linkId,
      foreignTableId: `tbl${'b'.repeat(16)}`,
      lookupFieldId: textId,
    };
    dto.fields = [
      ...dto.fields,
      {
        id: lookupId,
        name: 'Lookup',
        type: 'singleLineText',
        dbFieldName: 'lookup',
        isLookup: true,
        lookupOptions: config,
        isMultipleCellValue: true,
      },
      {
        id: rollupId,
        name: 'Rollup',
        type: 'rollup',
        dbFieldName: 'rollup',
        options: { expression: 'sum({values})' },
        config,
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
    ];
    const changed: ITablePersistenceDTO = {
      ...dto,
      fields: dto.fields.map((field) =>
        field.type === 'link'
          ? { ...field, options: { ...field.options, foreignTableId: `tbl${'c'.repeat(16)}` } }
          : field
      ),
    };
    for (const fieldId of [lookupId, rollupId]) {
      const definition = DataQueryDefinition.create({
        ...records,
        select: [{ fieldId, alias: 'value' }],
      })._unsafeUnwrap();
      expect(
        DataQueryBinding.prepare(definition, mapper.toDomain(dto)._unsafeUnwrap()).isOk()
      ).toBe(true);
      expect(
        DataQueryBinding.prepare(
          definition,
          mapper.toDomain(changed)._unsafeUnwrap()
        )._unsafeUnwrapErr()
      ).toMatchObject({ code: 'data_query.field_semantics', tags: ['validation'] });
      const missing = { ...dto, fields: dto.fields.filter((field) => field.id !== linkId) };
      expect(
        DataQueryBinding.prepare(
          definition,
          mapper.toDomain(missing)._unsafeUnwrap()
        )._unsafeUnwrapErr()
      ).toMatchObject({ code: 'data_query.field_semantics', tags: ['validation'] });
    }
  });

  it('rejects unresolved computed fields and protects dependency/output contracts', () => {
    const dto = tableDto();
    dto.fields = [
      ...dto.fields,
      {
        id: `fld${'g'.repeat(16)}`,
        name: 'Broken',
        type: 'formula',
        options: { expression: '1' },
        cellValueType: 'number',
        isMultipleCellValue: false,
        hasError: true,
      },
    ];
    const definition = DataQueryDefinition.create({
      ...records,
      select: [{ fieldId: `fld${'g'.repeat(16)}`, alias: 'broken' }],
    })._unsafeUnwrap();
    expect(DataQueryBinding.prepare(definition, mapper.toDomain(dto)._unsafeUnwrap()).isErr()).toBe(
      true
    );
    const binding = DataQueryBinding.prepare(
      DataQueryDefinition.create(records)._unsafeUnwrap(),
      mapper.toDomain(tableDto())._unsafeUnwrap()
    )._unsafeUnwrap();
    Reflect.set(binding.outputs[0], 'alias', 'overridden');
    Reflect.set(binding.dependencies[0], 'fieldId', otherNumberId);
    Reflect.set(binding.dependencies[0].usages, '0', 'filter');
    expect(binding.outputs[0].alias).toBe('title');
    expect(binding.dependencies[0]).toMatchObject({ fieldId: textId, usages: ['projection'] });
  });

  it('uses domain aggregation compatibility and precise date/numeric/group output shapes', () => {
    const table = mapper.toDomain(tableDto())._unsafeUnwrap();
    const base = { version: 1, kind: 'aggregate', tableId };
    for (const aggregate of [
      { fieldId: textId, statisticFunc: 'sum', alias: 'bad' },
      { fieldId: numberId, statisticFunc: 'earliestDate', alias: 'bad' },
      { fieldId: checkboxId, statisticFunc: 'average', alias: 'bad' },
    ])
      expect(
        DataQueryBinding.prepare(
          DataQueryDefinition.create({ ...base, aggregates: [aggregate] })._unsafeUnwrap(),
          table
        ).isErr()
      ).toBe(true);
    const definition = DataQueryDefinition.create({
      ...base,
      aggregates: [
        { fieldId: numberId, statisticFunc: 'sum', alias: 'total' },
        { fieldId: numberId, statisticFunc: 'max', alias: 'maximum' },
        { fieldId: dateId, statisticFunc: 'earliestDate', alias: 'firstDate' },
        { fieldId: textId, statisticFunc: 'count', alias: 'count' },
      ],
      groupBy: [{ fieldId: textId, alias: 'category' }],
    })._unsafeUnwrap();
    const binding = DataQueryBinding.prepare(definition, table)._unsafeUnwrap();
    expect(binding.outputs).toEqual([
      {
        alias: 'category',
        cellValueType: 'string',
        wireType: 'string' as const,
        isMultipleCellValue: false,
        nullable: true,
      },
      {
        alias: 'total',
        cellValueType: 'number',
        wireType: 'numberOrString' as const,
        isMultipleCellValue: false,
        nullable: true,
      },
      {
        alias: 'maximum',
        cellValueType: 'number',
        wireType: 'numberOrString' as const,
        isMultipleCellValue: false,
        nullable: true,
      },
      {
        alias: 'firstDate',
        cellValueType: 'dateTime',
        wireType: 'string' as const,
        isMultipleCellValue: false,
        nullable: true,
      },
      {
        alias: 'count',
        cellValueType: 'number',
        wireType: 'numberOrString' as const,
        isMultipleCellValue: false,
        nullable: false,
      },
    ]);
  });

  it('includes aggregate groups, metrics and alias sorts in the plan', () => {
    const table = mapper.toDomain(tableDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      version: 1,
      kind: 'aggregate',
      tableId,
      groupBy: [{ fieldId: textId, alias: 'title' }],
      aggregates: [{ fieldId: numberId, statisticFunc: 'sum', alias: 'total' }],
      sort: [{ alias: 'total', order: 'desc' }],
    })._unsafeUnwrap();

    const binding = DataQueryBinding.prepare(definition, table)._unsafeUnwrap();

    expect(binding.plan.aggregates).toEqual([
      {
        source: 'root',
        alias: 'total',
        statisticFunc: 'sum',
        fieldId: numberId,
        column: 'amount',
      },
    ]);
    expect(binding.plan.groupBy).toEqual([
      { source: 'root', fieldId: textId, column: 'title', alias: 'title' },
    ]);
    expect(binding.plan.sort).toEqual([{ kind: 'alias', alias: 'total', order: 'desc' }]);
    expect(binding.plan.usage).toEqual(
      expect.arrayContaining([
        { source: 'root', fieldId: textId, usages: ['group'] },
        { source: 'root', fieldId: numberId, usages: ['aggregate'] },
      ])
    );
  });

  it('produces a v1 source-qualified plan without changing the binding', () => {
    const table = mapper.toDomain(tableDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      ...records,
      filter: { fieldId: textId, operator: 'is', value: 'open' },
      sort: [{ fieldId: numberId, order: 'desc' }],
      page: { limit: 25 },
    })._unsafeUnwrap();

    const binding = DataQueryBinding.prepare(definition, table)._unsafeUnwrap();
    const plan = binding.plan;

    expect(plan.definitionVersion).toBe(1);
    expect(plan.kind).toBe('records');
    expect(plan.root).toMatchObject({
      alias: 'root',
      tableId,
      physical: { schema: 'schema', tableName: 'original' },
      cardinality: 'one',
    });
    expect(plan.root.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fieldId: textId, column: 'title', fieldType: 'singleLineText' }),
        expect.objectContaining({ fieldId: numberId, column: 'amount', fieldType: 'number' }),
      ])
    );
    expect(plan.projections).toEqual([
      {
        kind: 'field',
        source: 'root',
        fieldId: textId,
        column: 'title',
        alias: 'title',
      },
    ]);
    expect(plan.sort).toEqual([
      {
        kind: 'target',
        source: 'root',
        fieldId: numberId,
        column: 'amount',
        order: 'desc',
      },
    ]);
    expect(plan.page).toEqual({ limit: 25, includeTotal: false });
    expect(plan.filter).toEqual({ fieldId: textId, operator: 'is', value: 'open' });
    expect(plan.usage).toEqual(
      expect.arrayContaining([
        { source: 'root', fieldId: textId, usages: ['projection', 'filter'] },
        { source: 'root', fieldId: numberId, usages: ['sort'] },
      ])
    );
    expect(binding.dependencies.map((dependency) => dependency.fieldId)).toEqual([
      textId,
      numberId,
    ]);
  });
});

describe('DataQueryRelationBinding', () => {
  const targetTableId = `tbl${'b'.repeat(16)}`;
  const targetTitleId = `fld${'t'.repeat(16)}`;
  const targetDto = (): ITablePersistenceDTO => ({
    id: targetTableId,
    baseId: `bse${'a'.repeat(16)}`,
    name: 'Target table',
    dbTableName: 'schema.target',
    primaryFieldId: targetTitleId,
    fields: [
      {
        id: targetTitleId,
        name: 'Name',
        dbFieldName: 'name',
        type: 'singleLineText',
      },
    ],
    views: [{ id: `viw${'b'.repeat(16)}`, name: 'Grid', type: 'grid', columnMeta: {} }],
  });

  const withLinkOptions = (options: Partial<ILinkFieldOptionsDTO>): ITablePersistenceDTO => {
    const dto = tableDto();
    return {
      ...dto,
      fields: dto.fields.map((field) =>
        field.type === 'link' ? { ...field, options: { ...field.options, ...options } } : field
      ),
    };
  };

  it('separates root and target dependencies and describes projected values', () => {
    const root = mapper.toDomain(tableDto())._unsafeUnwrap();
    const target = mapper.toDomain(targetDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: { owner: { linkFieldId: linkId, tableId: targetTableId } },
      select: [
        { fieldId: textId, alias: 'title' },
        { source: 'owner', fieldId: targetTitleId, alias: 'ownerTitle' },
        { source: 'owner', system: 'id', alias: 'ownerId' },
      ],
    })._unsafeUnwrap();

    const binding = DataQueryRelationBinding.prepare(
      definition,
      root,
      new Map([['owner', target]])
    )._unsafeUnwrap();

    expect(binding.rootDependencies).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ fieldId: textId, usages: ['projection'] }),
        expect.objectContaining({ fieldId: linkId, usages: ['relation'] }),
      ])
    );
    expect(binding.sources).toHaveLength(1);
    expect(binding.sources[0]?.dependencies).toEqual([
      expect.objectContaining({ fieldId: targetTitleId, usages: ['projection'] }),
    ]);
    expect(binding.outputs).toEqual([
      {
        alias: 'title',
        wireType: 'string',
        cellValueType: 'string',
        isMultipleCellValue: false,
        nullable: true,
      },
      {
        alias: 'ownerTitle',
        wireType: 'string',
        cellValueType: 'string',
        isMultipleCellValue: false,
        nullable: true,
      },
      {
        alias: 'ownerId',
        wireType: 'string',
        cellValueType: 'string',
        isMultipleCellValue: false,
        nullable: true,
      },
    ]);
  });

  it('fails closed when the declared target table does not match', () => {
    const root = mapper.toDomain(tableDto())._unsafeUnwrap();
    const target = mapper
      .toDomain({
        ...targetDto(),
        id: `tbl${'c'.repeat(16)}`,
      })
      ._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: { owner: { linkFieldId: linkId, tableId: targetTableId } },
      select: [{ source: 'owner', fieldId: targetTitleId, alias: 'ownerTitle' }],
    })._unsafeUnwrap();

    expect(
      DataQueryRelationBinding.prepare(definition, root, new Map([['owner', target]])).isErr()
    ).toBe(true);
  });

  it('authorizes root and target projections with independent scopes', async () => {
    const root = mapper.toDomain(tableDto())._unsafeUnwrap();
    const target = mapper.toDomain(targetDto())._unsafeUnwrap();
    const calls: Array<{ tableId: string; fields: ReadonlyArray<string> }> = [];
    let forbiddenTableId: string | undefined;
    const plugin: IRecordQueryPlugin = {
      name: 'relation-scope',
      supports: () => true,
      scope: (pluginContext) => {
        calls.push({
          tableId: pluginContext.table.id().toString(),
          fields: pluginContext.payload.projectionFieldIds ?? [],
        });
        return ok(
          pluginContext.table.id().toString() === forbiddenTableId
            ? { readableFieldIds: new Set<string>() }
            : {}
        );
      },
    };
    const execute = vi.fn(async () => ok({ rows: [] }));
    const executeRelation = vi.fn(async () => ok({ rows: [{ ownerTitle: 'One' }] }));
    const service = new DataQueryService(
      {
        findOne: async (_context, specification) => {
          if (specification.isSatisfiedBy(root)) return ok(root);
          if (specification.isSatisfiedBy(target)) return ok(target);
          return err(
            domainError.notFound({ code: 'test.table_missing', message: 'Missing table' })
          );
        },
      },
      new RecordQueryPluginRunner([plugin], new NoopLogger()),
      { execute, executeRelation }
    );
    const context = {
      operationAttribution: startOperationAttribution(),
      actorId: ActorId.create('reader')._unsafeUnwrap(),
    };
    const definition = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: { owner: { linkFieldId: linkId, tableId: targetTableId } },
      select: [
        { fieldId: textId, alias: 'title' },
        { source: 'owner', fieldId: targetTitleId, alias: 'ownerTitle' },
      ],
    })._unsafeUnwrap();

    const validation = await service.validate(context, definition, {
      includeUsage: true,
    });
    expect(validation._unsafeUnwrap().usage).toEqual([
      {
        source: 'owner',
        tableId: targetTableId,
        fieldId: targetTitleId,
        usages: ['projection'],
      },
      { source: 'root', tableId, fieldId: textId, usages: ['projection'] },
      { source: 'root', tableId, fieldId: linkId, usages: ['relation'] },
    ]);
    expect(JSON.stringify(validation._unsafeUnwrap().usage)).not.toContain('schema.original');
    expect(JSON.stringify(validation._unsafeUnwrap().usage)).not.toContain('schema.target');
    expect(calls).toEqual([
      { tableId, fields: [textId, linkId] },
      { tableId: targetTableId, fields: [targetTitleId] },
    ]);

    calls.length = 0;
    forbiddenTableId = targetTableId;
    const denied = await service.validate(context, definition, { includeUsage: true });
    expect(denied._unsafeUnwrapErr().code).toBe('data_query.field_forbidden');
    expect(JSON.stringify(denied)).not.toContain('usage');
    expect(JSON.stringify(denied)).not.toContain('schema.target');
    forbiddenTableId = undefined;

    calls.length = 0;
    const execution = await service.execute(context, definition);
    expect(execution._unsafeUnwrap().rows).toEqual([{ ownerTitle: 'One' }]);
    expect(executeRelation).toHaveBeenCalledTimes(1);
    expect(executeRelation).toHaveBeenCalledWith(
      context,
      expect.objectContaining({
        plan: expect.objectContaining({ definitionVersion: 2, kind: 'records' }),
      })
    );
    expect(calls).toEqual([
      { tableId, fields: [textId, linkId] },
      { tableId: targetTableId, fields: [targetTitleId] },
    ]);
  });

  it('rejects a related table that belongs to another base', () => {
    const root = mapper.toDomain(tableDto())._unsafeUnwrap();
    const target = mapper
      .toDomain({ ...targetDto(), baseId: `bse${'z'.repeat(16)}` })
      ._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: { owner: { linkFieldId: linkId, tableId: targetTableId } },
      select: [{ source: 'owner', fieldId: targetTitleId, alias: 'ownerTitle' }],
    })._unsafeUnwrap();

    expect(
      DataQueryRelationBinding.prepare(
        definition,
        root,
        new Map([['owner', target]])
      )._unsafeUnwrapErr().code
    ).toBe('data_query.join_cross_base');
  });

  it('accepts a root-hosted one-one link', () => {
    const root = mapper
      .toDomain(
        withLinkOptions({
          relationship: 'oneOne',
          fkHostTableName: 'schema.original',
          selfKeyName: '__id',
          foreignKeyName: 'fk_partner',
        })
      )
      ._unsafeUnwrap();
    const target = mapper.toDomain(targetDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: { owner: { linkFieldId: linkId, tableId: targetTableId } },
      select: [{ source: 'owner', fieldId: targetTitleId, alias: 'ownerTitle' }],
    })._unsafeUnwrap();

    const binding = DataQueryRelationBinding.prepare(
      definition,
      root,
      new Map([['owner', target]])
    )._unsafeUnwrap();

    expect(binding.sources).toEqual([
      expect.objectContaining({
        alias: 'owner',
        linkFieldId: linkId,
        linkStorage: { kind: 'root-fk', column: 'fk_partner' },
      }),
    ]);
    expect(binding.rootDependencies).toEqual(
      expect.arrayContaining([expect.objectContaining({ fieldId: linkId, usages: ['relation'] })])
    );
  });

  it('accepts an inverse one-one link whose foreign key lives on the target', () => {
    const root = mapper
      .toDomain(
        withLinkOptions({
          relationship: 'oneOne',
          fkHostTableName: 'schema.target',
          selfKeyName: 'fk_back',
          foreignKeyName: '__id',
        })
      )
      ._unsafeUnwrap();
    const target = mapper.toDomain(targetDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: { owner: { linkFieldId: linkId, tableId: targetTableId } },
      select: [{ source: 'owner', fieldId: targetTitleId, alias: 'ownerTitle' }],
    })._unsafeUnwrap();

    const binding = DataQueryRelationBinding.prepare(
      definition,
      root,
      new Map([['owner', target]])
    )._unsafeUnwrap();

    expect(binding.sources).toEqual([
      expect.objectContaining({
        alias: 'owner',
        linkFieldId: linkId,
        linkStorage: { kind: 'target-fk', column: 'fk_back' },
      }),
    ]);
  });

  it('binds a target filter and source sort as target dependencies', () => {
    const root = mapper.toDomain(tableDto())._unsafeUnwrap();
    const target = mapper.toDomain(targetDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: {
        owner: {
          linkFieldId: linkId,
          tableId: targetTableId,
          filter: { fieldId: targetTitleId, operator: 'is', value: 'Target' },
        },
      },
      sort: [{ source: 'owner', fieldId: targetTitleId, order: 'asc' }],
      select: [
        { fieldId: textId, alias: 'title' },
        { source: 'owner', fieldId: targetTitleId, alias: 'ownerTitle' },
      ],
    })._unsafeUnwrap();

    const binding = DataQueryRelationBinding.prepare(
      definition,
      root,
      new Map([['owner', target]])
    )._unsafeUnwrap();

    expect(binding.sources[0]?.dependencies).toEqual([
      expect.objectContaining({
        fieldId: targetTitleId,
        usages: expect.arrayContaining(['projection', 'filter', 'sort']),
      }),
    ]);
    expect(binding.rootDependencies.map((dependency) => dependency.fieldId)).toEqual([
      textId,
      linkId,
    ]);
  });

  it('binds every allow-listed relation sort target as a target dependency', () => {
    const root = mapper.toDomain(tableDto())._unsafeUnwrap();
    const target = mapper.toDomain(targetDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: { owner: { linkFieldId: linkId, tableId: targetTableId } },
      parameters: { by: { type: 'string' }, dir: { type: 'string' } },
      sort: [
        {
          field: { type: 'parameter', name: 'by' },
          order: { type: 'parameter', name: 'dir' },
          allowed: [{ source: 'owner', fieldId: targetTitleId }],
        },
      ],
      select: [{ fieldId: textId, alias: 'title' }],
    })._unsafeUnwrap();

    const binding = DataQueryRelationBinding.prepare(
      definition,
      root,
      new Map([['owner', target]])
    )._unsafeUnwrap();

    expect(binding.sources[0]?.dependencies).toEqual([
      expect.objectContaining({ fieldId: targetTitleId, usages: ['sort'] }),
    ]);
    expect(binding.rootDependencies.map((dependency) => dependency.fieldId)).toEqual([
      textId,
      linkId,
    ]);
    expect(binding.plan.sort).toEqual([
      {
        kind: 'parameter',
        field: 'by',
        order: { parameter: 'dir' },
        allowed: [{ source: 'owner', fieldId: targetTitleId, column: 'name' }],
        optional: false,
      },
    ]);
    expect(binding.plan.parameters).toEqual([
      { name: 'by', type: 'string', nullable: false, hasDefault: false },
      { name: 'dir', type: 'string', nullable: false, hasDefault: false },
    ]);
  });

  it('rejects a source sort that names an undeclared relation', () => {
    const result = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: { owner: { linkFieldId: linkId, tableId: targetTableId } },
      sort: [{ source: 'missing', fieldId: targetTitleId, order: 'asc' }],
      select: [{ fieldId: textId, alias: 'title' }],
    });

    expect(result._unsafeUnwrapErr().code).toBe('data_query.join_source_unknown');
  });

  it('rejects a many-one link whose foreign key is not hosted by the root table', () => {
    const target = mapper.toDomain(targetDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: { owner: { linkFieldId: linkId, tableId: targetTableId } },
      select: [{ source: 'owner', fieldId: targetTitleId, alias: 'ownerTitle' }],
    })._unsafeUnwrap();
    const foreignHost = mapper
      .toDomain(withLinkOptions({ fkHostTableName: 'schema.target' }))
      ._unsafeUnwrap();
    const foreignSelfKey = mapper
      .toDomain(withLinkOptions({ selfKeyName: 'fk_owner_back' }))
      ._unsafeUnwrap();

    for (const root of [foreignHost, foreignSelfKey]) {
      expect(
        DataQueryRelationBinding.prepare(
          definition,
          root,
          new Map([['owner', target]])
        )._unsafeUnwrapErr().code
      ).toBe('data_query.join_relationship');
    }
  });

  it('marks target system projections nullable and keeps root system invariants', () => {
    const root = mapper.toDomain(tableDto())._unsafeUnwrap();
    const target = mapper.toDomain(targetDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: { owner: { linkFieldId: linkId, tableId: targetTableId } },
      select: [
        { system: 'id', alias: 'id' },
        { system: 'lastModifiedTime', alias: 'modified' },
        { system: 'version', alias: 'version' },
        { source: 'owner', system: 'id', alias: 'ownerId' },
        { source: 'owner', system: 'createdTime', alias: 'ownerCreated' },
        { source: 'owner', system: 'lastModifiedTime', alias: 'ownerModified' },
      ],
    })._unsafeUnwrap();

    const binding = DataQueryRelationBinding.prepare(
      definition,
      root,
      new Map([['owner', target]])
    )._unsafeUnwrap();

    expect(binding.outputs.map((output) => [output.alias, output.nullable])).toEqual([
      ['id', false],
      ['modified', true],
      ['version', false],
      ['ownerId', true],
      ['ownerCreated', true],
      ['ownerModified', true],
    ]);
  });

  it('produces a source-qualified relation plan without changing the binding', () => {
    const root = mapper.toDomain(tableDto())._unsafeUnwrap();
    const target = mapper.toDomain(targetDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: {
        owner: {
          linkFieldId: linkId,
          tableId: targetTableId,
          filter: { fieldId: targetTitleId, operator: 'is', value: 'Acme' },
        },
      },
      select: [
        { fieldId: textId, alias: 'title' },
        { source: 'owner', fieldId: targetTitleId, alias: 'ownerTitle' },
        { source: 'owner', system: 'id', alias: 'ownerId' },
      ],
    })._unsafeUnwrap();

    const binding = DataQueryRelationBinding.prepare(
      definition,
      root,
      new Map([['owner', target]])
    )._unsafeUnwrap();
    const plan = binding.plan;

    expect(plan.definitionVersion).toBe(2);
    expect(plan.root.physical).toEqual({ schema: 'schema', tableName: 'original' });
    expect(plan.sources).toEqual([
      {
        alias: 'owner',
        tableId: targetTableId,
        physical: { schema: 'schema', tableName: 'target' },
        cardinality: 'one',
        parentAlias: 'root',
        linkFieldId: linkId,
        link: { kind: 'root-fk', column: 'fk_relation' },
        fields: [
          {
            fieldId: targetTitleId,
            column: 'name',
            fieldType: 'singleLineText',
            cellValueType: 'string',
            isMultipleCellValue: false,
            isComputed: false,
            isLookupOrConditional: false,
          },
        ],
      },
    ]);
    expect(plan.projections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'field', source: 'owner', fieldId: targetTitleId }),
        {
          kind: 'system',
          source: 'owner',
          system: 'id',
          column: '__id',
          alias: 'ownerId',
        },
      ])
    );
    expect(plan.relationFilters).toEqual([
      {
        source: 'owner',
        filter: { fieldId: targetTitleId, operator: 'is', value: 'Acme' },
      },
    ]);
    expect(plan.usage).toEqual(
      expect.arrayContaining([
        { source: 'owner', fieldId: targetTitleId, usages: ['projection', 'filter'] },
        { source: 'root', fieldId: linkId, usages: ['relation'] },
      ])
    );
    expect(binding.rootDependencies).toEqual(
      expect.arrayContaining([expect.objectContaining({ fieldId: linkId })])
    );
  });

  it('rejects a masked relation link even without an allow-list or with it readable', () => {
    const root = mapper.toDomain(tableDto())._unsafeUnwrap();
    const target = mapper.toDomain(targetDto())._unsafeUnwrap();
    const definition = DataQueryDefinition.create({
      version: 2,
      kind: 'records',
      tableId,
      relations: { owner: { linkFieldId: linkId, tableId: targetTableId } },
      select: [{ source: 'owner', fieldId: targetTitleId, alias: 'ownerTitle' }],
    })._unsafeUnwrap();
    const binding = DataQueryRelationBinding.prepare(
      definition,
      root,
      new Map([['owner', target]])
    )._unsafeUnwrap();
    const linkMask = {
      fieldId: linkId,
      visibleWhen: buildRecordConditionSpec(root, {
        fieldId: textId,
        operator: 'is',
        value: 'Alpha',
      })._unsafeUnwrap(),
    };

    for (const scope of [
      { fieldMasks: [linkMask] },
      { readableFieldIds: new Set([textId, linkId]), fieldMasks: [linkMask] },
      { readableFieldIds: new Set([textId]), fieldMasks: [linkMask] },
    ]) {
      expect(
        assertDataQueryAccess({ usage: binding.plan.usage }, scope)._unsafeUnwrapErr().code
      ).toBe('data_query.field_forbidden');
    }
  });
});

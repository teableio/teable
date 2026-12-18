import {
  AndSpec,
  BaseId,
  DbFieldName,
  FieldId,
  FieldName,
  FieldType,
  LongTextConditionSpec,
  NotSpec,
  RecordConditionLiteralValue,
  RecordSearch,
  SingleLineTextConditionSpec,
  type SingleLineTextField,
  Table,
  TableId,
  TableName,
  v2CoreTokens,
} from '@teable/v2-core';
import { container } from '@teable/v2-di';
import { ok } from 'neverthrow';
import { describe, expect, it, vi } from 'vitest';

import type { TableQueryObservationWindow } from './domain';
import {
  decorateV2TableRecordQueryRepositoryWithTableOps,
  ObservedTableRecordQueryRepository,
} from './recordQueryObservation';
import { v2TableOpsTokens } from './tokens';

const makeTable = () => {
  const titleId = FieldId.create('fld0000000000000001')._unsafeUnwrap();
  const notesId = FieldId.create('fld0000000000000002')._unsafeUnwrap();
  const builder = Table.builder()
    .withId(TableId.create('tbl0000000000000001')._unsafeUnwrap())
    .withBaseId(BaseId.create('bse0000000000000001')._unsafeUnwrap())
    .withName(TableName.create('Observed search')._unsafeUnwrap());
  builder
    .field()
    .singleLineText()
    .withId(titleId)
    .withName(FieldName.create('Title')._unsafeUnwrap())
    .primary()
    .done();
  builder
    .field()
    .longText()
    .withId(notesId)
    .withName(FieldName.create('Notes')._unsafeUnwrap())
    .done();
  builder.view().defaultGrid().done();
  const table = builder.build()._unsafeUnwrap();
  table.getFields()[0]?.setDbFieldName(DbFieldName.rehydrate('title')._unsafeUnwrap());
  table.getFields()[1]?.setDbFieldName(DbFieldName.rehydrate('notes')._unsafeUnwrap());
  return { table, titleId, notesId };
};

describe('ObservedTableRecordQueryRepository', () => {
  it('records the resolved selected field scope and active full-text access path', async () => {
    const { table, titleId, notesId } = makeTable();
    const observations: TableQueryObservationWindow[] = [];
    const inner = {
      find: vi.fn().mockResolvedValue(ok({ records: [], total: 0, offset: 0, limit: 100 })),
    };
    const publisher = {
      publish: vi.fn().mockImplementation((_context, item: TableQueryObservationWindow) => {
        observations.push(item);
      }),
    };
    const repository = new ObservedTableRecordQueryRepository(inner as never, publisher);

    await repository.find({} as never, table, undefined, {
      search: {
        search: RecordSearch.fromTuple(['customer order', titleId.toString(), true]),
      },
      searchAccessPath: {
        kind: 'generated_tsvector',
        generatedColumnName: '__tqops_tsv_global',
        languageConfig: 'simple',
        searchScope: 'all_fields',
        coveredFieldIds: [notesId, titleId],
      },
    });

    expect(observations).toHaveLength(1);
    expect(observations[0]?.shape().snapshot().searchShape).toMatchObject({
      allFields: false,
      searchedFieldIds: [titleId.toString()],
      fieldCount: 1,
      searchMode: 'full_text',
      searchScope: 'selected_fields',
      languageConfig: 'simple',
      coveredFieldIds: [titleId.toString(), notesId.toString()].sort(),
    });
  });

  it('records filter field ids and operator families in the where shape', async () => {
    const { table, titleId, notesId } = makeTable();
    const observations: TableQueryObservationWindow[] = [];
    const inner = {
      find: vi.fn().mockResolvedValue(ok({ records: [], total: 0, offset: 0, limit: 100 })),
    };
    const publisher = {
      publish: vi.fn().mockImplementation((_context, item: TableQueryObservationWindow) => {
        observations.push(item);
      }),
    };
    const repository = new ObservedTableRecordQueryRepository(inner as never, publisher);
    const spec = new AndSpec(
      SingleLineTextConditionSpec.create(
        table
          .getField((field): field is SingleLineTextField =>
            field.type().equals(FieldType.singleLineText())
          )
          ._unsafeUnwrap(),
        'is',
        RecordConditionLiteralValue.create('open')._unsafeUnwrap()
      ),
      LongTextConditionSpec.create(
        table.getFields()[1]!,
        'contains',
        RecordConditionLiteralValue.create('urgent')._unsafeUnwrap()
      )
    );

    await repository.find({} as never, table, spec as never, {} as never);

    expect(observations[0]?.shape().snapshot()).toMatchObject({
      queryKind: 'filter',
      whereShape: {
        conditionCount: 2,
        andDepth: 1,
        orDepth: 0,
        fields: [
          { fieldId: titleId.toString(), operatorFamily: 'equality' },
          { fieldId: notesId.toString(), operatorFamily: 'text_contains' },
        ],
      },
    });
  });

  it('records nullable field and row ordering while retaining auto-number defaults', async () => {
    const { table, titleId, notesId } = makeTable();
    const publish = vi.fn();
    const repository = new ObservedTableRecordQueryRepository(
      { find: vi.fn().mockResolvedValue(ok({ records: [] })) } as never,
      { publish }
    );
    await repository.find({} as never, table, undefined, {
      mode: 'stored',
      orderBy: [
        { fieldId: titleId, direction: 'asc' },
        { fieldId: notesId, direction: 'desc' },
        { column: '__created_time', direction: 'desc' },
        { column: '__row_viw1', direction: 'asc' },
        { column: '__auto_number', direction: 'asc' },
      ],
    });
    const observation: TableQueryObservationWindow = publish.mock.calls[0]![1];
    expect(observation.shape().snapshot().orderShape?.fields).toEqual([
      { fieldId: titleId.toString(), direction: 'asc', nulls: 'first', source: 'sort' },
      { fieldId: notesId.toString(), direction: 'desc', nulls: 'last', source: 'sort' },
      { systemColumn: '__created_time', direction: 'desc', nulls: 'last', source: 'sort' },
      { systemColumn: '__row_viw1', direction: 'asc', nulls: 'first', source: 'tieBreaker' },
      { systemColumn: '__auto_number', direction: 'asc', source: 'tieBreaker' },
    ]);
  });

  it('does not treat negated equality or isNot as an equality prefix', async () => {
    const { table } = makeTable();
    const publish = vi.fn();
    const repository = new ObservedTableRecordQueryRepository(
      { find: vi.fn().mockResolvedValue(ok({ records: [] })) } as never,
      { publish }
    );
    const notes = table.getFields()[1]!;
    const value = RecordConditionLiteralValue.create('urgent')._unsafeUnwrap();
    const spec = new AndSpec(
      new NotSpec(LongTextConditionSpec.create(notes, 'is', value)),
      LongTextConditionSpec.create(notes, 'isNot', value)
    );
    await repository.find({} as never, table, spec);
    const observation: TableQueryObservationWindow = publish.mock.calls[0]![1];
    const fields = observation.shape().snapshot().whereShape?.fields;
    expect(fields?.map((field) => field.operatorFamily)).toEqual(['unknown', 'unknown']);
  });

  // T7339: a requested access path the planner did not use must not be reported as the
  // predicate that ran - the read reports which one it used.
  it('records the access path the read used when the request fell back', async () => {
    const { table, titleId } = makeTable();
    const observations: TableQueryObservationWindow[] = [];
    const inner = {
      find: vi.fn().mockResolvedValue(
        ok({
          records: [],
          total: 0,
          offset: 0,
          limit: 100,
          searchAccessPath: {
            requested: 'generated_text',
            used: 'default',
          },
        })
      ),
    };
    const publisher = {
      publish: vi.fn().mockImplementation((_context, item: TableQueryObservationWindow) => {
        observations.push(item);
      }),
    };
    const repository = new ObservedTableRecordQueryRepository(inner as never, publisher);

    await repository.find({} as never, table, undefined, {
      search: {
        search: RecordSearch.fromTuple(['cu', titleId.toString(), true]),
      },
      searchAccessPath: {
        kind: 'generated_text',
        searchScope: 'selected_fields',
        fieldIds: [titleId],
        document: {
          generatedColumnName: '__tqops_search_document',
          provider: 'pg_trgm',
          coveredFieldIds: [titleId],
          ready: true,
        },
      },
    });

    expect(observations).toHaveLength(1);
    expect(observations[0]?.shape().snapshot().searchShape).toMatchObject({
      searchMode: 'ilike',
    });
  });

  it('publishes an observation without persistence knowledge', async () => {
    const { table } = makeTable();
    const publish = vi.fn();
    const repository = new ObservedTableRecordQueryRepository(
      {
        find: vi.fn().mockResolvedValue(ok({ records: [], total: 0, offset: 0, limit: 100 })),
      } as never,
      { publish }
    );

    const result = await repository.find({} as never, table);

    expect(result.isOk()).toBe(true);
    expect(publish).toHaveBeenCalledOnce();
  });

  it('forwards countSearchMatches and records a search observation', async () => {
    const { table, titleId } = makeTable();
    const countSearchMatches = vi.fn().mockResolvedValue(ok(3));
    const observations: TableQueryObservationWindow[] = [];
    const repository = new ObservedTableRecordQueryRepository({ countSearchMatches } as never, {
      publish: vi.fn().mockImplementation((_context, item: TableQueryObservationWindow) => {
        observations.push(item);
      }),
    });

    const result = await repository.countSearchMatches({} as never, table, undefined, {
      search: {
        search: RecordSearch.fromTuple(['needle', titleId.toString(), true]),
        visibleFieldIds: [titleId],
      },
    });

    expect(countSearchMatches).toHaveBeenCalledOnce();
    expect(result._unsafeUnwrap()).toBe(3);
    expect(observations).toHaveLength(1);
    expect(observations[0]?.shape().snapshot().queryKind).toBe('search');
    expect(observations[0]?.shape().snapshot().searchShape).toMatchObject({
      allFields: false,
      searchedFieldIds: [titleId.toString()],
      fieldCount: 1,
    });
  });

  it('forwards aggregate to the inner repository and records an aggregation observation', async () => {
    const { table, titleId } = makeTable();
    const observations: TableQueryObservationWindow[] = [];
    const aggregate = vi
      .fn()
      .mockResolvedValue(ok([{ fieldId: titleId, statisticFunc: 'filled', value: 2 }]));
    const inner = {
      find: vi.fn(),
      aggregate,
    };
    const publisher = {
      publish: vi.fn().mockImplementation((_context, item: TableQueryObservationWindow) => {
        observations.push(item);
      }),
    };
    const repository = new ObservedTableRecordQueryRepository(inner as never, publisher);
    const aggregation = {
      fields: [{ fieldId: titleId, statisticFunc: 'filled' }],
      groupBy: [],
    };

    const result = await repository.aggregate({} as never, table, aggregation as never);

    expect(aggregate).toHaveBeenCalledOnce();
    expect(result.isOk()).toBe(true);
    expect(observations).toHaveLength(1);
    expect(observations[0]?.shape().snapshot()).toMatchObject({
      queryKind: 'aggregation',
      aggregationShape: {
        groupFieldCount: 0,
        metricCount: 1,
        hasFilter: false,
      },
    });
  });

  it('forwards calendarDailyCollection and findDistinctUserIds to the inner repository', async () => {
    const { table } = makeTable();
    const calendarDailyCollection = vi.fn().mockResolvedValue(ok([]));
    const findDistinctUserIds = vi.fn().mockResolvedValue(ok(['usr1']));
    const repository = new ObservedTableRecordQueryRepository(
      {
        find: vi.fn(),
        calendarDailyCollection,
        findDistinctUserIds,
      } as never,
      { publish: vi.fn() }
    );

    await repository.calendarDailyCollection({} as never, table, {} as never, {
      startDate: '2026-01-01',
      endDate: '2026-01-31',
    });
    await repository.findDistinctUserIds({} as never, table, {} as never);

    expect(calendarDailyCollection).toHaveBeenCalledOnce();
    expect(findDistinctUserIds).toHaveBeenCalledOnce();
  });

  it('keeps aggregate available after wrapping the registered repository', async () => {
    const { table, titleId } = makeTable();
    const child = container.createChildContainer();
    const aggregate = vi.fn().mockResolvedValue(ok([]));
    child.registerInstance(v2CoreTokens.tableRecordQueryRepository, {
      find: vi.fn(),
      findOne: vi.fn(),
      findStream: vi.fn(),
      aggregate,
      calendarDailyCollection: vi.fn(),
      findDistinctUserIds: vi.fn(),
    });
    child.registerInstance(v2TableOpsTokens.observationPublisher, {
      publish: vi.fn(),
    });

    decorateV2TableRecordQueryRepositoryWithTableOps(child);
    const wrapped = child.resolve<{ aggregate?: typeof aggregate }>(
      v2CoreTokens.tableRecordQueryRepository
    );

    expect(typeof wrapped.aggregate).toBe('function');
    await wrapped.aggregate?.({} as never, table, {
      fields: [{ fieldId: titleId, statisticFunc: 'filled' }],
      groupBy: [],
    } as never);
    expect(aggregate).toHaveBeenCalledOnce();
  });
});

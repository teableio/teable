import type { TestingModule } from '@nestjs/testing';
import { Test } from '@nestjs/testing';
import { CellValueType, FieldType, getDefaultFormatting, Relationship } from '@teable/core';
import type { Field } from '@teable/db-main-prisma';
import { BaseDuplicateMode } from '@teable/openapi';
import {
  DateTimeFormatting,
  NumberFormatting,
  v2CoreTokens,
  ViewSourceFilter,
  type DuplicateBaseRecordReadOptions,
} from '@teable/v2-core';
import { GlobalModule } from '../../global/global.module';
import { BaseDuplicateV2Service } from './base-duplicate-v2.service';
import { BaseExportStructureService } from './base-export-structure.service';
import type { IBaseImportProgress } from './base-import-contract';
import { BaseModule } from './base.module';
import type { ILinkFieldTableMap } from './utils';

describe('BaseDuplicateV2Service', () => {
  let service: BaseDuplicateV2Service;
  let module: TestingModule;

  beforeEach(async () => {
    module = await Test.createTestingModule({
      imports: [GlobalModule, BaseModule],
    }).compile();

    service = module.get<BaseDuplicateV2Service>(BaseDuplicateV2Service);
  });

  afterEach(async () => {
    await module.close();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });
});

describe('BaseDuplicateV2Service copied record attribution', () => {
  it.each([
    [{}, null],
    [
      { __created_by_actor_type: 'user', __created_by_actor_id: 'sourceCreator' },
      { type: 'user', id: 'sourceCreator' },
    ],
    [
      { __created_by_actor_type: 'appUser', __created_by_actor_id: 'apuSourceCreator' },
      { type: 'appUser', id: 'apuSourceCreator' },
    ],
  ])(
    'preserves the trusted creator %j without copying modifier or business actor fields',
    (creator, expected) => {
      const service = Object.create(BaseDuplicateV2Service.prototype) as unknown as {
        toDuplicateBaseRecordInput: (
          table: { fields: Array<{ id: string; type: string; dbFieldName: string }> },
          row: Record<string, unknown>
        ) => Record<string, unknown>;
      };
      const names = [
        '__created_by_actor_type',
        '__created_by_actor_id',
        '__last_modified_by_actor_type',
        '__last_modified_by_actor_id',
      ];
      const result = service.toDuplicateBaseRecordInput(
        {
          fields: [
            { id: 'fldTitle', type: FieldType.SingleLineText, dbFieldName: 'Title' },
            ...names.map((dbFieldName, index) => ({
              id: `fldReserved${index}`,
              type: FieldType.SingleLineText,
              dbFieldName,
            })),
          ],
        },
        {
          __id: 'recSource',
          Title: 'Copied',
          ...creator,
          __last_modified_by_actor_type: 'appUser',
          __last_modified_by_actor_id: 'sourceModifier',
        }
      );
      expect(result.fields).toEqual({ fldTitle: 'Copied' });
      expect(result).not.toHaveProperty('extraColumnValues');
      expect(result).not.toHaveProperty('createdByActor');
      expect(result.trustedCreatedActor).toEqual(expected);
      expect(result.lastModifiedBy).toBeNull();
    }
  );
});

describe('BaseDuplicateV2Service dateTimeZoneConversions', () => {
  const conversionsFor = (options: unknown, targetTimeZone = 'Asia/Shanghai') => {
    const service = Object.create(BaseDuplicateV2Service.prototype) as BaseDuplicateV2Service;
    const internals = service as unknown as {
      dateTimeZoneConversions: (
        structure: unknown,
        targetTimeZone: string
      ) => Record<
        string,
        { dbFieldName: string; sourceTimeZone: string; targetTimeZone: string }[]
      >;
    };
    return internals.dateTimeZoneConversions(
      {
        tables: [
          {
            id: 'tblSource',
            fields: [{ type: FieldType.Date, dbFieldName: 'start', options }],
          },
        ],
      },
      targetTimeZone
    );
  };

  it.each([
    undefined,
    null,
    {},
    { formatting: {} },
    { formatting: { timeZone: '' } },
    { formatting: { timeZone: 123 } },
    { formatting: { timeZone: 'Not/AZone' } },
    { formatting: { timeZone: '+05:00' } },
  ])('does not invent a conversion for source options %j', (options) => {
    expect(conversionsFor(options)).toEqual({});
  });

  it.each(['America/Chicago', 'US/Central', 'UTC', 'Etc/GMT+5'])(
    'keeps the valid named source zone %s',
    (sourceTimeZone) => {
      expect(conversionsFor({ formatting: { timeZone: sourceTimeZone } })).toEqual({
        tblSource: [{ dbFieldName: 'start', sourceTimeZone, targetTimeZone: 'Asia/Shanghai' }],
      });
    }
  );

  it('does not relocate values already in the target zone', () => {
    expect(conversionsFor({ formatting: { timeZone: 'Asia/Shanghai' } })).toEqual({});
  });

  it.each([
    ['US/Central', 'America/Chicago'],
    ['America/Chicago', 'US/Central'],
    ['Etc/UTC', 'UTC'],
  ])('does not relocate equivalent zone identities %s and %s', (sourceTimeZone, targetTimeZone) => {
    expect(conversionsFor({ formatting: { timeZone: sourceTimeZone } }, targetTimeZone)).toEqual(
      {}
    );
  });

  it('does not equate distinct zones that share a winter offset', () => {
    expect(
      conversionsFor({ formatting: { timeZone: 'America/Panama' } }, 'America/New_York')
    ).toEqual({
      tblSource: [
        {
          dbFieldName: 'start',
          sourceTimeZone: 'America/Panama',
          targetTimeZone: 'America/New_York',
        },
      ],
    });
  });

  it('keeps the conversion when the runtime cannot resolve zone identities', () => {
    // The accepted IANA list can outpace the runtime's ICU data; an identity that cannot be
    // resolved must keep the original conversion instead of suppressing it or failing.
    const spy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => {
      throw new RangeError('Unsupported time zone');
    });
    try {
      expect(conversionsFor({ formatting: { timeZone: 'America/Chicago' } }, 'US/Central')).toEqual(
        {
          tblSource: [
            {
              dbFieldName: 'start',
              sourceTimeZone: 'America/Chicago',
              targetTimeZone: 'US/Central',
            },
          ],
        }
      );
    } finally {
      spy.mockRestore();
    }
  });
});

describe('BaseDuplicateV2Service normalizeDuplicateStructureForV2', () => {
  it('preserves same-space cross-base link fields outside the duplicated table set', () => {
    const service = Object.create(BaseDuplicateV2Service.prototype) as BaseDuplicateV2Service;
    const internals = service as unknown as {
      normalizeDuplicateStructureForV2: (
        structure: unknown,
        textSnapshotFieldIds: ReadonlySet<string>
      ) => {
        tables: { fields: { id?: string; type: string }[] }[];
      };
    };

    const structure = {
      id: 'bseSource',
      name: 'Source',
      tables: [
        {
          id: 'tblLocal',
          name: 'Local',
          fields: [
            {
              id: 'fldVendor',
              name: 'Vendor',
              type: FieldType.Link,
              options: {
                baseId: 'bseExternal',
                relationship: Relationship.ManyMany,
                foreignTableId: 'tblExternal',
                lookupFieldId: 'fldExternalName',
              },
            },
            {
              id: 'fldDisconnected',
              name: 'Disconnected',
              type: FieldType.Link,
              options: {
                relationship: Relationship.ManyMany,
                foreignTableId: 'tblMissing',
                lookupFieldId: 'fldMissingName',
              },
            },
          ],
          views: [],
        },
      ],
    };
    const normalized = internals.normalizeDuplicateStructureForV2(structure, new Set());

    const fields = normalized.tables[0].fields;
    expect(fields.find(({ id }) => id === 'fldVendor')?.type).toBe(FieldType.Link);
    expect(fields.find(({ id }) => id === 'fldDisconnected')?.type).toBe(FieldType.SingleLineText);
  });

  it('does not treat lookup fields with link result type as host link fields', () => {
    const service = Object.create(BaseDuplicateV2Service.prototype) as BaseDuplicateV2Service;
    const internals = service as unknown as {
      normalizeDuplicateStructureForV2: (
        structure: unknown,
        textSnapshotFieldIds: ReadonlySet<string>
      ) => {
        tables: { fields: { id?: string; type: string; options?: unknown }[] }[];
      };
    };

    const hostTableId = 'tblHost';
    const foreignTableId = 'tblForeign';
    const linkResultLookupFieldId = 'fldLinkResultLookup';
    const dependentLookupFieldId = 'fldDependentLookup';
    const lookupFieldId = 'fldForeignName';

    const structure = {
      id: 'bseSource',
      name: 'Source',
      tables: [
        {
          id: hostTableId,
          name: 'Host',
          fields: [
            {
              id: 'fldPrimary',
              name: 'Name',
              type: FieldType.SingleLineText,
              isPrimary: true,
            },
            {
              id: linkResultLookupFieldId,
              name: 'Lookup link result',
              type: FieldType.Link,
              isLookup: true,
            },
            {
              id: dependentLookupFieldId,
              name: 'Lookup through lookup result',
              type: FieldType.SingleLineText,
              isLookup: true,
              lookupOptions: {
                linkFieldId: linkResultLookupFieldId,
                foreignTableId,
                lookupFieldId,
              },
            },
          ],
          views: [],
        },
        {
          id: foreignTableId,
          name: 'Foreign',
          fields: [
            {
              id: lookupFieldId,
              name: 'Name',
              type: FieldType.SingleLineText,
              isPrimary: true,
            },
          ],
          views: [],
        },
      ],
    };
    const normalized = internals.normalizeDuplicateStructureForV2(structure, new Set());

    const fields = normalized.tables[0].fields;
    expect(fields.find(({ id }) => id === linkResultLookupFieldId)?.type).toBe(
      FieldType.SingleLineText
    );
    expect(fields.find(({ id }) => id === dependentLookupFieldId)?.type).toBe(
      FieldType.SingleLineText
    );
  });

  it('copies formulas computed from a disconnected field as their values, and only those', () => {
    type Field = {
      id: string;
      type: string;
      dbFieldName: string;
      dbFieldType?: string;
      cellValueType?: string;
      options?: Record<string, unknown>;
    };
    const service = Object.create(BaseDuplicateV2Service.prototype) as unknown as {
      normalizeDuplicateStructureForV2: (
        structure: unknown,
        textSnapshotFieldIds: ReadonlySet<string>
      ) => { tables: { fields: Field[] }[] };
      toDuplicateBaseRecordInput: (
        table: { fields: Field[] },
        row: Record<string, unknown>
      ) => { fields: Record<string, unknown> };
    };
    const formula = (id: string, dbFieldName: string, expression: string) => ({
      id,
      name: id,
      dbFieldName,
      type: FieldType.Formula,
      dbFieldType: 'REAL',
      cellValueType: 'number',
      isMultipleCellValue: false,
      options: {
        expression,
        formatting: { type: 'decimal', precision: 0 },
        showAs: { type: 'ring', color: 'teal', showValue: true, maxValue: 100 },
      },
    });

    const structure = {
      id: 'bseSource',
      name: 'Source',
      tables: [
        {
          id: 'tblProjects',
          name: 'Projects',
          fields: [
            {
              id: 'fldName',
              name: 'Name',
              dbFieldName: 'name',
              type: FieldType.SingleLineText,
              isPrimary: true,
            },
            // As the export leaves a rollup over a link into a table the copy leaves out.
            {
              id: 'fldArchivedCount',
              name: 'Archived count',
              dbFieldName: 'archived_count',
              type: FieldType.SingleLineText,
              exportedAsText: true,
              dbFieldType: 'TEXT',
              cellValueType: 'string',
            },
            formula('fldNext', 'next_number', '{fldArchivedCount}+1'),
            formula('fldAfterNext', 'after_next', '{fldNext}+3'),
            {
              id: 'fldBudget',
              name: 'Budget',
              dbFieldName: 'budget',
              type: FieldType.Number,
              dbFieldType: 'REAL',
              cellValueType: 'number',
              options: { formatting: { type: 'decimal', precision: 0 } },
            },
            formula('fldDoubleBudget', 'double_budget', '{fldBudget}*2'),
          ],
          views: [],
        },
        {
          id: 'tblReports',
          name: 'Reports',
          fields: [
            {
              id: 'fldReportName',
              name: 'Name',
              dbFieldName: 'name',
              type: FieldType.SingleLineText,
              isPrimary: true,
            },
            // A condition v2 accepts on a text field the source already had, which an import
            // would still convert.
            {
              id: 'fldNamedFive',
              name: 'Projects named 5',
              dbFieldName: 'named_five',
              type: FieldType.ConditionalRollup,
              dbFieldType: 'REAL',
              cellValueType: 'number',
              options: {
                expression: 'countall({values})',
                foreignTableId: 'tblProjects',
                lookupFieldId: 'fldName',
                filter: {
                  conjunction: 'and',
                  filterSet: [{ fieldId: 'fldName', operator: 'is', value: 5 }],
                },
              },
            },
          ],
          views: [],
        },
      ],
    };
    const normalized = service.normalizeDuplicateStructureForV2(structure, new Set());

    const table = normalized.tables[0];
    const field = (id: string) => table.fields.find((candidate) => candidate.id === id);
    // Single numbers keep a number field, so a view still compares them; the ring is a formula's.
    for (const id of ['fldNext', 'fldAfterNext']) {
      expect(field(id)).toMatchObject({
        type: FieldType.Number,
        dbFieldType: 'REAL',
        cellValueType: 'number',
      });
      expect(field(id)?.options).toEqual({ formatting: { type: 'decimal', precision: 0 } });
    }
    expect(field('fldDoubleBudget')).toMatchObject({
      type: FieldType.Formula,
      options: { expression: '{fldBudget}*2' },
    });
    expect(normalized.tables[1].fields.find(({ id }) => id === 'fldNamedFive')?.type).toBe(
      FieldType.ConditionalRollup
    );

    const record = service.toDuplicateBaseRecordInput(table, {
      __id: 'recSource',
      name: 'Launch',
      archived_count: '1',
      next_number: 2,
      after_next: 5,
      budget: 10,
      double_budget: 20,
    });
    expect(record.fields).toEqual({
      fldName: 'Launch',
      fldArchivedCount: '1',
      fldNext: 2,
      fldAfterNext: 5,
      fldBudget: 10,
    });
  });

  it('keeps as text a formula it stops computing whose column holds another type', () => {
    type Field = { id: string; type: string; dbFieldType?: string; options?: unknown };
    const service = Object.create(BaseDuplicateV2Service.prototype) as unknown as {
      normalizeDuplicateStructureForV2: (
        structure: unknown,
        textSnapshotFieldIds: ReadonlySet<string>
      ) => { tables: { fields: Field[] }[] };
    };
    const formula = (id: string, dbFieldType: string, cellValueType: string) => ({
      id,
      name: id,
      dbFieldName: id,
      type: FieldType.Formula,
      dbFieldType,
      cellValueType,
      isMultipleCellValue: false,
      options: { expression: '{fldArchivedCount}' },
    });
    const structure = {
      id: 'bseSource',
      name: 'Source',
      tables: [
        {
          id: 'tblProjects',
          name: 'Projects',
          fields: [
            {
              id: 'fldName',
              name: 'Name',
              dbFieldName: 'name',
              type: FieldType.SingleLineText,
              isPrimary: true,
            },
            {
              id: 'fldArchivedCount',
              name: 'Archived count',
              dbFieldName: 'archived_count',
              type: FieldType.SingleLineText,
              exportedAsText: true,
              dbFieldType: 'TEXT',
              cellValueType: 'string',
            },
            formula('fldNextInJsonb', 'REAL', 'number'),
            formula('fldDueInText', 'DATETIME', 'dateTime'),
            formula('fldNext', 'REAL', 'number'),
          ],
          views: [],
        },
      ],
    };

    const normalized = service.normalizeDuplicateStructureForV2(
      structure,
      new Set(['fldNextInJsonb', 'fldDueInText'])
    );

    const field = (id: string) => normalized.tables[0].fields.find((f) => f.id === id)!;
    for (const id of ['fldNextInJsonb', 'fldDueInText']) {
      expect(field(id)).toMatchObject({ type: FieldType.SingleLineText, dbFieldType: 'TEXT' });
      expect(field(id).options).toBeUndefined();
    }
    expect(field('fldNext')).toMatchObject({ type: FieldType.Number, dbFieldType: 'REAL' });
  });

  it('keeps a single date a field of its kind and any other value, a boolean too, as text', () => {
    type Field = {
      id: string;
      type: string;
      dbFieldType?: string;
      cellValueType?: string;
      options?: Record<string, unknown>;
    };
    const service = Object.create(BaseDuplicateV2Service.prototype) as unknown as {
      normalizeDuplicateStructureForV2: (
        structure: unknown,
        textSnapshotFieldIds: ReadonlySet<string>
      ) => { tables: { fields: Field[] }[] };
      applyDuplicateFieldTransformation: (
        sourceField: Record<string, unknown>,
        transformedField: Field,
        sourceBaseId: string,
        sourceTableIdByDbTableName: ReadonlyMap<string, string>
      ) => Record<string, unknown>;
    };
    const dateFormatting = { date: 'YYYY-MM-DD', time: 'None', timeZone: 'Asia/Shanghai' };
    const formula = (
      id: string,
      dbFieldType: string,
      cellValueType: string,
      options: Record<string, unknown> = {},
      isMultipleCellValue = false
    ) => ({
      id,
      name: id,
      dbFieldName: id,
      type: FieldType.Formula,
      dbFieldType,
      cellValueType,
      isMultipleCellValue,
      options: { expression: '{fldArchivedCount}', ...options },
    });

    const structure = {
      id: 'bseSource',
      name: 'Source',
      tables: [
        {
          id: 'tblProjects',
          name: 'Projects',
          fields: [
            {
              id: 'fldName',
              name: 'Name',
              dbFieldName: 'name',
              type: FieldType.SingleLineText,
              isPrimary: true,
            },
            {
              id: 'fldArchivedCount',
              name: 'Archived count',
              dbFieldName: 'archived_count',
              type: FieldType.SingleLineText,
              exportedAsText: true,
              dbFieldType: 'TEXT',
              cellValueType: 'string',
            },
            formula('fldDue', 'DATETIME', 'dateTime', { formatting: dateFormatting }),
            formula('fldHasArchived', 'BOOLEAN', 'boolean'),
            formula('fldLabel', 'TEXT', 'string'),
            formula('fldCounts', 'JSON', 'number', {}, true),
            // A number on another column type copies as text rather than through a cast.
            formula('fldNumberInText', 'TEXT', 'number'),
            formula('fldUnformatted', 'REAL', 'number'),
            // A formula takes either kind of formatting, a number or date field only its own.
            formula('fldNumberAsDate', 'REAL', 'number', { formatting: dateFormatting }),
            formula('fldDateAsNumber', 'DATETIME', 'dateTime', {
              formatting: { type: 'decimal', precision: 0 },
            }),
          ],
          views: [],
        },
      ],
    };
    const normalized = service.normalizeDuplicateStructureForV2(structure, new Set());

    const fields = normalized.tables[0].fields;
    const field = (id: string) => fields.find((candidate) => candidate.id === id)!;
    expect(field('fldDue')).toMatchObject({
      type: FieldType.Date,
      dbFieldType: 'DATETIME',
      cellValueType: 'dateTime',
      options: { formatting: dateFormatting },
    });
    // A checkbox cannot be a primary field, and its "is unchecked" also matches an empty cell.
    for (const id of ['fldHasArchived', 'fldLabel', 'fldCounts', 'fldNumberInText']) {
      expect(field(id)).toMatchObject({
        type: FieldType.SingleLineText,
        dbFieldType: 'TEXT',
        cellValueType: 'string',
      });
      expect(field(id).options).toBeUndefined();
    }
    expect(field('fldUnformatted')).toMatchObject({
      type: FieldType.Number,
      options: { formatting: { type: 'decimal', precision: 2 } },
    });
    const formatting = (id: string) => (field(id).options as { formatting: unknown }).formatting;
    expect(field('fldNumberAsDate').type).toBe(FieldType.Number);
    expect(formatting('fldNumberAsDate')).toEqual(getDefaultFormatting(CellValueType.Number));
    expect(NumberFormatting.create(formatting('fldNumberAsDate')).isOk()).toBe(true);
    expect(field('fldDateAsNumber').type).toBe(FieldType.Date);
    expect(formatting('fldDateAsNumber')).toEqual(getDefaultFormatting(CellValueType.DateTime));
    expect(DateTimeFormatting.rehydrate(formatting('fldDateAsNumber')).isOk()).toBe(true);

    // The table the copy creates holds the values in a plain field of that kind.
    const snapshot = service.applyDuplicateFieldTransformation(
      {
        id: 'fldDue',
        name: 'fldDue',
        dbFieldName: 'fldDue',
        type: FieldType.Formula,
        dbFieldType: 'DATETIME',
        isComputed: true,
        options: { expression: '{fldArchivedCount}', formatting: dateFormatting },
      },
      field('fldDue'),
      'bseSource',
      new Map()
    );
    expect(snapshot).toMatchObject({
      id: 'fldDue',
      type: FieldType.Date,
      dbFieldType: 'DATETIME',
      isComputed: false,
      options: { formatting: dateFormatting },
    });
  });
});

describe('BaseDuplicateV2Service duplicateBase', () => {
  type IServiceArgs = ConstructorParameters<typeof BaseDuplicateV2Service>;
  const duplicateBaseName = 'Duplicated base';
  const sourceTableName = 'Source table';
  const sourceDbTableName = 'bseSource.tblSource';
  const sourceTableId = `tbl${'s'.repeat(16)}`;
  const createDataKnexManager = (dataKnex: (...args: never[]) => Record<string, unknown>) => ({
    withDataKnexConnectionForBase: vi.fn(
      (
        _baseId: string,
        run: (knex: (...args: never[]) => Record<string, unknown>, connection: object) => unknown
      ) => {
        const compiler = ((...args: never[]) => {
          const query = dataKnex(...args);
          query.connection = vi.fn().mockReturnValue(query);
          return query;
        }) as (...args: never[]) => Record<string, unknown>;
        return run(compiler, {});
      }
    ),
  });
  type ISourceSnapshotFixture = {
    id: string;
    name: string;
    dbTableName?: string;
    fields: Array<{
      id?: string;
      name?: string;
      type?: string;
      dbFieldType?: string;
      isPrimary?: boolean;
      isLookup?: boolean;
      isConditionalLookup?: boolean;
      options?: Record<string, unknown>;
    }>;
    views: Array<{ id?: string } & Record<string, unknown>>;
  };
  const createSourceContainer = (
    structure: { tables: ISourceSnapshotFixture[] },
    snapshotTables: ISourceSnapshotFixture[] = structure.tables
  ) => {
    let snapshotIndex = 0;
    const table = {};
    const tableRepository = {
      findOne: vi.fn().mockResolvedValue({ isErr: () => false, value: table }),
    };
    const tableMapper = {
      toDTO: vi.fn().mockImplementation(() => {
        const source = snapshotTables[snapshotIndex++]!;
        return {
          isErr: () => false,
          value: {
            id: source.id,
            baseId: 'bseSource',
            name: source.name,
            dbTableName: source.dbTableName,
            primaryFieldId: source.fields.find((field) => field.isPrimary)?.id ?? '',
            fields: source.fields,
            views: source.views,
          },
        };
      }),
    };
    return {
      resolve: vi.fn((token: symbol) => {
        if (token === v2CoreTokens.tableRepository) return tableRepository;
        if (token === v2CoreTokens.tableMapper) return tableMapper;
        throw new Error(`Unexpected source container token: ${String(token)}`);
      }),
    };
  };

  type IDuplicateServiceInternals = {
    buildDuplicateStructureConfig: (...args: unknown[]) => Promise<unknown>;
    getCrossBaseLinkFieldTableMap: (...args: unknown[]) => Promise<ILinkFieldTableMap>;
    getDisconnectedLinkFieldTableMap: (...args: unknown[]) => Promise<ILinkFieldTableMap>;
    getV2CrossBaseLinkFieldTableMap: (...args: unknown[]) => Promise<ILinkFieldTableMap>;
    getV2DisconnectedLinkFieldTableMap: (...args: unknown[]) => Promise<ILinkFieldTableMap>;
    getV2InternalLinkRelationTableMap: (...args: unknown[]) => Promise<Record<string, unknown[]>>;
    getV2BulkCopySourceLinkFields: (...args: unknown[]) => Promise<unknown[]>;
    getDisconnectedLinkFieldIds: (...args: unknown[]) => Promise<string[]>;
    normalizeDuplicateStructureForV2: (
      structure: unknown,
      textSnapshotFieldIds: ReadonlySet<string>
    ) => unknown;
    createNativeTableSnapshots: (
      sourceBaseId: string,
      structure: unknown
    ) => Promise<{
      snapshots: ReadonlyMap<
        string,
        {
          fields: ReadonlyArray<{ id: string; type?: string; options?: Record<string, unknown> }>;
          views: ReadonlyArray<Record<string, unknown>>;
        }
      >;
      viewsWithRemovedFilterConditions: ReadonlyArray<Record<string, string>>;
    }>;
    createDuplicateBaseSource: (...args: unknown[]) => {
      records(
        tableId: string,
        options?: DuplicateBaseRecordReadOptions
      ): AsyncIterable<{ fields: Record<string, unknown> }>;
    };
    duplicateTableData: (...args: unknown[]) => Promise<number>;
    duplicateAttachments: (...args: unknown[]) => Promise<void>;
    duplicateLinkJunction: (...args: unknown[]) => Promise<void>;
  };

  it('rejects an existing template snapshot destination before granting host authority', async () => {
    const createBaseV2 = vi.fn();
    const runWith = vi.fn();
    const service = new BaseDuplicateV2Service(
      {} as IServiceArgs[0],
      {} as IServiceArgs[1],
      { createBaseV2 } as unknown as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      { runWith } as unknown as IServiceArgs[5],
      {} as IServiceArgs[6],
      {} as IServiceArgs[7],
      {} as IServiceArgs[8],
      {} as IServiceArgs[9]
    );

    await expect(
      service.duplicateBase(
        { fromBaseId: 'bseSource', spaceId: 'spcTemplate', baseId: 'bseExisting' },
        false,
        BaseDuplicateMode.CreateTemplate
      )
    ).rejects.toThrow('Template snapshots require a new destination base');
    expect(createBaseV2).not.toHaveBeenCalled();
    expect(runWith).not.toHaveBeenCalled();
  });

  it('clears source workflow bindings from native button snapshots', async () => {
    const buttonFieldId = `fld${'b'.repeat(16)}`;
    const structure = {
      tables: [
        {
          id: sourceTableId,
          name: sourceTableName,
          fields: [
            {
              id: buttonFieldId,
              name: 'Run workflow',
              type: FieldType.Button,
              options: {
                label: 'Run',
                color: 'blue',
                workflow: { id: 'wflSource', name: 'Source workflow', isActive: true },
              },
            },
          ],
          views: [],
        },
      ],
    };
    const sourceContainer = createSourceContainer(structure);
    const service = new BaseDuplicateV2Service(
      {} as IServiceArgs[0],
      {} as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      {} as IServiceArgs[6],
      {
        getContainerForBase: vi.fn().mockResolvedValue(sourceContainer),
      } as unknown as IServiceArgs[7],
      { createContext: vi.fn().mockResolvedValue({}) } as unknown as IServiceArgs[8],
      {} as IServiceArgs[9]
    );

    const { snapshots } = await (
      service as unknown as IDuplicateServiceInternals
    ).createNativeTableSnapshots('bseSource', structure);
    const button = snapshots.get(sourceTableId)?.fields.find(({ id }) => id === buttonFieldId);

    expect(button?.options).toEqual({ label: 'Run', color: 'blue' });
    expect(button?.options).not.toHaveProperty('workflow');
  });

  it('makes only included physical table hosts portable in native link snapshots', async () => {
    const ordersTableId = `tbl${'o'.repeat(16)}`;
    const customersTableId = `tbl${'c'.repeat(16)}`;
    const manyOneFieldId = `fld${'m'.repeat(16)}`;
    const oneOneFieldId = `fld${'n'.repeat(16)}`;
    const externalFieldId = `fld${'e'.repeat(16)}`;
    const junctionFieldId = `fld${'j'.repeat(16)}`;
    const structure = {
      tables: [
        {
          id: ordersTableId,
          name: 'Orders',
          fields: [
            { id: manyOneFieldId, name: 'Customer', type: FieldType.Link },
            { id: externalFieldId, name: 'External', type: FieldType.Link },
            { id: junctionFieldId, name: 'Tags', type: FieldType.Link },
          ],
          views: [],
        },
        {
          id: customersTableId,
          name: 'Customers',
          fields: [{ id: oneOneFieldId, name: 'Primary order', type: FieldType.Link }],
          views: [],
        },
      ],
    };
    const snapshots = [
      {
        ...structure.tables[0],
        dbTableName: 'bseSource.Orders',
        fields: [
          {
            ...structure.tables[0].fields[0],
            options: {
              relationship: Relationship.ManyOne,
              foreignTableId: customersTableId,
              lookupFieldId: oneOneFieldId,
              fkHostTableName: 'bseSource.Orders',
              selfKeyName: '__id',
              foreignKeyName: '__fk_customer',
            },
          },
          {
            ...structure.tables[0].fields[1],
            options: {
              relationship: Relationship.ManyOne,
              foreignTableId: 'tblExternal',
              lookupFieldId: 'fldExternal',
              fkHostTableName: 'bseExternal.vendor_orders',
              selfKeyName: '__id',
              foreignKeyName: '__fk_external',
            },
          },
          {
            ...structure.tables[0].fields[2],
            options: {
              relationship: Relationship.ManyMany,
              foreignTableId: customersTableId,
              lookupFieldId: oneOneFieldId,
              fkHostTableName: 'bseSource.junction_orders_tags',
              selfKeyName: '__fk_self',
              foreignKeyName: '__fk_foreign',
            },
          },
        ],
      },
      {
        ...structure.tables[1],
        dbTableName: 'bseSource.customer_records',
        fields: [
          {
            ...structure.tables[1].fields[0],
            options: {
              relationship: Relationship.OneOne,
              foreignTableId: ordersTableId,
              lookupFieldId: manyOneFieldId,
              fkHostTableName: 'bseSource.customer_records',
              selfKeyName: '__id',
              foreignKeyName: '__fk_primary_order',
            },
          },
        ],
      },
    ];
    const sourceContainer = createSourceContainer(structure, snapshots);
    const service = new BaseDuplicateV2Service(
      {} as IServiceArgs[0],
      {} as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      {} as IServiceArgs[6],
      {
        getContainerForBase: vi.fn().mockResolvedValue(sourceContainer),
      } as unknown as IServiceArgs[7],
      { createContext: vi.fn().mockResolvedValue({}) } as unknown as IServiceArgs[8],
      {} as IServiceArgs[9]
    );

    const { snapshots: nativeSnapshots } = await (
      service as unknown as IDuplicateServiceInternals
    ).createNativeTableSnapshots('bseSource', structure);
    const ordersFields = nativeSnapshots.get(ordersTableId)!.fields;
    const customerFields = nativeSnapshots.get(customersTableId)!.fields;

    expect(ordersFields.find(({ id }) => id === manyOneFieldId)?.options?.fkHostTableName).toBe(
      `bseSource.${ordersTableId}`
    );
    expect(customerFields.find(({ id }) => id === oneOneFieldId)?.options?.fkHostTableName).toBe(
      `bseSource.${customersTableId}`
    );
    expect(ordersFields.find(({ id }) => id === externalFieldId)?.options?.fkHostTableName).toBe(
      'bseExternal.vendor_orders'
    );
    expect(ordersFields.find(({ id }) => id === junctionFieldId)?.options?.fkHostTableName).toBe(
      'bseSource.junction_orders_tags'
    );
  });

  it('rewrites view filters on the fields the copy keeps as text, naming views that lose some', async () => {
    const titleFieldId = `fld${'t'.repeat(16)}`;
    const isLateFieldId = `fld${'l'.repeat(16)}`;
    const archiveFieldId = `fld${'a'.repeat(16)}`;
    const text = { type: FieldType.SingleLineText, dbFieldType: 'TEXT' };
    const structure = {
      tables: [
        {
          id: sourceTableId,
          name: sourceTableName,
          fields: [
            { id: titleFieldId, name: 'Title', ...text, isPrimary: true },
            { id: isLateFieldId, name: 'Is late', ...text },
            { id: archiveFieldId, name: 'Archive', ...text },
          ],
          views: [],
        },
      ],
    };
    const filterView = (id: string, type: string, sourceFilter: Record<string, unknown>) => ({
      id,
      name: `${id} name`,
      type,
      columnMeta: {},
      sourceFilter,
      query: { filter: ViewSourceFilter.create(sourceFilter)._unsafeUnwrap().toCanonical() },
    });
    const lateAndArchived = {
      conjunction: 'and',
      filterSet: [
        { fieldId: isLateFieldId, operator: 'is', value: true },
        { fieldId: archiveFieldId, operator: 'isNotEmpty', value: null },
      ],
    };
    const titled = {
      conjunction: 'and',
      filterSet: [{ fieldId: titleFieldId, operator: 'contains', value: 'O-' }],
    };
    const views = [
      filterView('viwLateArchived', 'grid', lateAndArchived),
      filterView('viwTitled', 'grid', titled),
      filterView('viwPlugin', 'plugin', lateAndArchived),
    ];
    const snapshot = {
      ...structure.tables[0],
      fields: [
        structure.tables[0].fields[0],
        {
          id: isLateFieldId,
          name: 'Is late',
          type: FieldType.Formula,
          dbFieldType: 'BOOLEAN',
          options: { expression: '{Due} < TODAY()' },
        },
        {
          id: archiveFieldId,
          name: 'Archive',
          type: FieldType.Link,
          dbFieldType: 'JSON',
          options: {
            relationship: Relationship.ManyMany,
            foreignTableId: 'tblArchive',
            lookupFieldId: 'fldArchiveTitle',
          },
        },
      ],
      views,
    };
    const sourceContainer = createSourceContainer(structure, [snapshot]);
    const service = new BaseDuplicateV2Service(
      {} as IServiceArgs[0],
      {} as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      {} as IServiceArgs[6],
      {
        getContainerForBase: vi.fn().mockResolvedValue(sourceContainer),
      } as unknown as IServiceArgs[7],
      { createContext: vi.fn().mockResolvedValue({}) } as unknown as IServiceArgs[8],
      {} as IServiceArgs[9]
    );

    const { snapshots, viewsWithRemovedFilterConditions } = await (
      service as unknown as IDuplicateServiceInternals
    ).createNativeTableSnapshots('bseSource', structure);
    const copiedViews = snapshots.get(sourceTableId)!.views;

    expect(copiedViews[0]?.sourceFilter).toEqual({
      conjunction: 'and',
      filterSet: [{ fieldId: isLateFieldId, operator: 'is', value: 'true' }],
    });
    expect(copiedViews[1]).toBe(views[1]);
    expect(copiedViews[2]).toBe(views[2]);
    expect(viewsWithRemovedFilterConditions).toEqual([
      {
        tableId: sourceTableId,
        tableName: sourceTableName,
        viewId: 'viwLateArchived',
        viewName: 'viwLateArchived name',
      },
    ]);
  });

  it.each([true, false])(
    'prepares native snapshots without migrating when preview routing is available=%s',
    async (routeAvailable) => {
      const structure = {
        name: duplicateBaseName,
        tables: [{ id: sourceTableId, name: sourceTableName, fields: [], views: [] }],
      };
      const sourceContainer = createSourceContainer(structure);
      const v2ContainerService = {
        getPreviewContainerForTable: vi
          .fn()
          .mockResolvedValue(routeAvailable ? sourceContainer : null),
        getContainerForBase: vi.fn(),
      };
      const service = new BaseDuplicateV2Service(
        {} as IServiceArgs[0],
        {} as IServiceArgs[1],
        {} as IServiceArgs[2],
        {} as IServiceArgs[3],
        {} as IServiceArgs[4],
        {} as IServiceArgs[5],
        {} as IServiceArgs[6],
        v2ContainerService as unknown as IServiceArgs[7],
        { createContext: vi.fn().mockResolvedValue({}) } as unknown as IServiceArgs[8],
        {} as IServiceArgs[9]
      );
      const internals = service as unknown as IDuplicateServiceInternals;
      const textSnapshotFieldIds = new Set(['fldInJsonb']);
      vi.spyOn(internals, 'buildDuplicateStructureConfig').mockResolvedValue({
        structure,
        sourceDbTableNameByTableId: { [sourceTableId]: sourceDbTableName },
        fieldConversions: { external: 0, partialSelection: 0 },
        textSnapshotFieldIds,
      });
      vi.spyOn(internals, 'getV2CrossBaseLinkFieldTableMap').mockResolvedValue({});
      vi.spyOn(internals, 'getV2DisconnectedLinkFieldTableMap').mockResolvedValue({});
      vi.spyOn(internals, 'getV2InternalLinkRelationTableMap').mockResolvedValue({});
      const normalize = vi
        .spyOn(internals, 'normalizeDuplicateStructureForV2')
        .mockReturnValue(structure);

      const preparation = service.prepareDuplicateBaseV2({
        fromBaseId: 'bseSource',
        spaceId: 'spcTarget',
        withRecords: false,
      });
      if (routeAvailable) {
        const result = await preparation;
        expect(result.execution.tableSnapshots.has(sourceTableId)).toBe(true);
        expect(result.execution.source.tableSnapshots).toBe(result.execution.tableSnapshots);
      } else {
        await expect(preparation).rejects.toThrow(
          'Native duplicate source route is unavailable for read-only preview'
        );
      }
      expect(v2ContainerService.getPreviewContainerForTable).toHaveBeenCalledWith(sourceTableId);
      expect(v2ContainerService.getContainerForBase).not.toHaveBeenCalled();
      expect(normalize).toHaveBeenCalledWith(structure, textSnapshotFieldIds);
    }
  );

  it.each(
    ['a new base', 'an existing target base'].flatMap((targetLabel) =>
      [
        { routeLabel: 'preview', options: {} as { readOnly?: boolean } },
        { routeLabel: 'execution', options: { readOnly: false } as { readOnly?: boolean } },
      ].map((route) => ({ ...route, targetLabel }))
    )
  )(
    'keeps source physical table names for $targetLabel on the $routeLabel route',
    async ({ targetLabel, routeLabel, options }) => {
      const existingTargetBaseId =
        targetLabel === 'an existing target base' ? 'bseTarget' : undefined;
      const keepDbTableNames = existingTargetBaseId === undefined;
      const ordersTableId = `tbl${'o'.repeat(16)}`;
      const customersTableId = `tbl${'c'.repeat(16)}`;
      const manyOneFieldId = `fld${'m'.repeat(16)}`;
      const oneOneFieldId = `fld${'n'.repeat(16)}`;
      const externalFieldId = `fld${'e'.repeat(16)}`;
      const structure = {
        name: duplicateBaseName,
        tables: [
          {
            id: ordersTableId,
            name: 'Orders',
            fields: [
              { id: manyOneFieldId, name: 'Customer', type: FieldType.Link },
              { id: externalFieldId, name: 'External', type: FieldType.Link },
            ],
            views: [],
          },
          {
            id: customersTableId,
            name: 'Customers',
            fields: [{ id: oneOneFieldId, name: 'Primary order', type: FieldType.Link }],
            views: [],
          },
        ],
      };
      const sourceSnapshots: ISourceSnapshotFixture[] = [
        {
          ...structure.tables[0],
          dbTableName: 'bseSource.Orders',
          fields: [
            {
              ...structure.tables[0].fields[0],
              options: {
                relationship: Relationship.ManyOne,
                foreignTableId: customersTableId,
                lookupFieldId: oneOneFieldId,
                fkHostTableName: 'bseSource.Orders',
                selfKeyName: '__id',
                foreignKeyName: '__fk_customer',
              },
            },
            {
              ...structure.tables[0].fields[1],
              options: {
                relationship: Relationship.ManyOne,
                foreignTableId: 'tblExternal',
                lookupFieldId: 'fldExternal',
                fkHostTableName: 'bseExternal.vendor_orders',
                selfKeyName: '__id',
                foreignKeyName: '__fk_external',
              },
            },
          ],
        },
        {
          ...structure.tables[1],
          dbTableName: 'bseSource.customer_records',
          fields: [
            {
              ...structure.tables[1].fields[0],
              options: {
                relationship: Relationship.OneOne,
                foreignTableId: ordersTableId,
                lookupFieldId: manyOneFieldId,
                fkHostTableName: 'bseSource.customer_records',
                selfKeyName: '__id',
                foreignKeyName: '__fk_primary_order',
              },
            },
          ],
        },
      ];
      const previewContainer = createSourceContainer(structure, sourceSnapshots);
      const routingContainer = createSourceContainer(structure, sourceSnapshots);
      const v2ContainerService = {
        getPreviewContainerForTable: vi.fn().mockResolvedValue(previewContainer),
        getContainerForBase: vi.fn().mockResolvedValue(routingContainer),
      };
      const service = new BaseDuplicateV2Service(
        {} as IServiceArgs[0],
        {} as IServiceArgs[1],
        {} as IServiceArgs[2],
        {} as IServiceArgs[3],
        {} as IServiceArgs[4],
        {} as IServiceArgs[5],
        {} as IServiceArgs[6],
        v2ContainerService as unknown as IServiceArgs[7],
        { createContext: vi.fn().mockResolvedValue({}) } as unknown as IServiceArgs[8],
        {} as IServiceArgs[9]
      );
      const internals = service as unknown as IDuplicateServiceInternals;
      vi.spyOn(internals, 'buildDuplicateStructureConfig').mockResolvedValue({
        structure,
        sourceDbTableNameByTableId: {
          [ordersTableId]: 'bseSource.Orders',
          [customersTableId]: 'bseSource.customer_records',
        },
        fieldConversions: { external: 0, partialSelection: 0 },
      });
      vi.spyOn(internals, 'getV2CrossBaseLinkFieldTableMap').mockResolvedValue({});
      vi.spyOn(internals, 'getV2DisconnectedLinkFieldTableMap').mockResolvedValue({});
      vi.spyOn(internals, 'getV2InternalLinkRelationTableMap').mockResolvedValue({});
      vi.spyOn(internals, 'normalizeDuplicateStructureForV2').mockReturnValue(structure);
      const fixtureBefore = structuredClone({ structure, sourceSnapshots });

      const result = await service.prepareDuplicateBaseV2(
        {
          fromBaseId: 'bseSource',
          spaceId: 'spcTarget',
          withRecords: false,
          ...(existingTargetBaseId ? { baseId: existingTargetBaseId } : {}),
        },
        true,
        BaseDuplicateMode.Normal,
        options
      );
      const execution = result.execution as unknown as {
        tableSnapshots: ReadonlyMap<string, ISourceSnapshotFixture>;
      };
      const ordersSnapshot = execution.tableSnapshots.get(ordersTableId)!;
      const customersSnapshot = execution.tableSnapshots.get(customersTableId)!;

      // Preparation is read-only: neither the structure nor the physical source
      // snapshots may be rewritten in place while the copy is being planned.
      expect({ structure, sourceSnapshots }).toEqual(fixtureBefore);
      expect(execution.tableSnapshots.size).toBe(2);
      expect(result.execution.source.tableSnapshots).toBe(result.execution.tableSnapshots);

      // A new base preserves the source physical names because nothing else
      // occupies them in the target; an existing target is named after its new
      // table ids, so the source name must be omitted.
      expect(ordersSnapshot.dbTableName).toBe(keepDbTableNames ? 'bseSource.Orders' : undefined);
      expect(customersSnapshot.dbTableName).toBe(
        keepDbTableNames ? 'bseSource.customer_records' : undefined
      );
      // Internal link hosts follow the table's own physical name: kept names
      // stay foreign-key hosts, id-based names must be rewritten or the new
      // links would point at the source table.
      expect(
        ordersSnapshot.fields.find(({ id }) => id === manyOneFieldId)?.options?.fkHostTableName
      ).toBe(keepDbTableNames ? 'bseSource.Orders' : `bseSource.${ordersTableId}`);
      expect(
        customersSnapshot.fields.find(({ id }) => id === oneOneFieldId)?.options?.fkHostTableName
      ).toBe(keepDbTableNames ? 'bseSource.customer_records' : `bseSource.${customersTableId}`);
      expect(
        ordersSnapshot.fields.find(({ id }) => id === externalFieldId)?.options?.fkHostTableName
      ).toBe('bseExternal.vendor_orders');

      if (routeLabel === 'preview') {
        // Preview preparation must acquire the source through the read-only
        // route and never initialize or migrate a routing container.
        expect(v2ContainerService.getPreviewContainerForTable).toHaveBeenCalledWith(ordersTableId);
        expect(v2ContainerService.getContainerForBase).not.toHaveBeenCalled();
      } else {
        expect(v2ContainerService.getContainerForBase).toHaveBeenCalledWith('bseSource');
        expect(v2ContainerService.getPreviewContainerForTable).not.toHaveBeenCalled();
      }
    }
  );

  it('should create the v2 execution context from the space data container', async () => {
    const spaceId = 'spcTarget';
    const targetBaseId = 'bseTarget';
    const tableIdMap = { tblSource: 'tblTarget' };
    const context = { requestId: 'ctx' };
    const db = { dialect: 'pg' };
    const structure = {
      name: duplicateBaseName,
      icon: undefined,
      tables: [{ id: sourceTableId, name: sourceTableName, fields: [], views: [] }],
    };
    const source = {
      structure,
      records: async function* () {
        yield undefined as never;
      },
    };
    const commandBus = {
      execute: vi.fn().mockResolvedValue({
        isErr: () => false,
        value: (async function* () {
          yield {
            id: 'done',
            baseId: targetBaseId,
            tableIdMap,
            fieldIdMap: {},
            viewIdMap: {},
            recordsLength: 0,
          };
        })(),
      }),
    };
    const container = {
      resolve: vi.fn().mockReturnValueOnce(commandBus).mockReturnValueOnce(db),
    };
    const sourceContainer = createSourceContainer(structure);
    const baseImportService = {
      createBaseV2: vi.fn().mockResolvedValue({ id: targetBaseId }),
      restoreBaseExtrasV2: vi.fn().mockResolvedValue({ appIdMap: {}, workflowIdMap: {} }),
    };
    const v2ContainerService = {
      getContainerForBase: vi.fn().mockResolvedValue(sourceContainer),
      getContainerForSpace: vi.fn().mockResolvedValue(container),
    };
    const v2ContextFactory = {
      createContext: vi.fn().mockResolvedValue(context),
    };
    const prismaService = {
      txClient: vi.fn().mockReturnValue({
        base: { update: vi.fn() },
      }),
      $tx: vi.fn(async (callback: () => Promise<unknown>) => callback()),
    };

    const service = new BaseDuplicateV2Service(
      prismaService as unknown as IServiceArgs[0],
      {} as IServiceArgs[1],
      baseImportService as unknown as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {
        get: vi.fn((key: string) => (key === 'user.id' ? 'usrTest' : undefined)),
      } as unknown as IServiceArgs[5],
      {} as IServiceArgs[6],
      v2ContainerService as unknown as IServiceArgs[7],
      v2ContextFactory as unknown as IServiceArgs[8],
      { setResourceId: vi.fn() } as unknown as IServiceArgs[9]
    );
    const serviceWithConfig = service as unknown as {
      thresholdConfig: { bigTransactionTimeout: number };
    };
    serviceWithConfig.thresholdConfig = { bigTransactionTimeout: 1000 };
    const internals = service as unknown as IDuplicateServiceInternals;

    const sourceDbTableNameByTableId = { tblSource: sourceDbTableName };

    vi.spyOn(internals, 'buildDuplicateStructureConfig').mockResolvedValue({
      structure,
      sourceDbTableNameByTableId,
      fieldConversions: { external: 0, partialSelection: 0 },
    });
    vi.spyOn(internals, 'getV2CrossBaseLinkFieldTableMap').mockResolvedValue({});
    vi.spyOn(internals, 'getV2DisconnectedLinkFieldTableMap').mockResolvedValue({});
    vi.spyOn(internals, 'getV2InternalLinkRelationTableMap').mockResolvedValue({});
    vi.spyOn(internals, 'normalizeDuplicateStructureForV2').mockReturnValue(structure);
    vi.spyOn(internals, 'createDuplicateBaseSource').mockReturnValue(source);

    let preparationCompleted = false;
    const prepareDuplicateBaseV2 = service.prepareDuplicateBaseV2.bind(service);
    const preparationSpy = vi
      .spyOn(service, 'prepareDuplicateBaseV2')
      .mockImplementation(async (...args) => {
        const preparation = await prepareDuplicateBaseV2(...args);
        preparationCompleted = true;
        return preparation;
      });
    baseImportService.createBaseV2.mockImplementation(async () => {
      expect(preparationCompleted).toBe(true);
      return { id: targetBaseId };
    });

    const request = {
      fromBaseId: 'bseSource',
      spaceId,
      name: duplicateBaseName,
      baseId: targetBaseId,
      nodes: ['nodSelected'],
      shareId: 'shrSource',
      timeZone: 'America/New_York',
      withRecords: false,
    };
    await service.duplicateBase(request, false, BaseDuplicateMode.ApplyTemplate);

    expect(v2ContainerService.getContainerForSpace).toHaveBeenCalledWith(spaceId);
    expect(v2ContextFactory.createContext).toHaveBeenCalledWith(container);
    expect(commandBus.execute).toHaveBeenCalledWith(context, expect.any(Object));
    expect(preparationSpy).toHaveBeenCalledTimes(1);
    expect(preparationSpy).toHaveBeenCalledWith(request, false, BaseDuplicateMode.ApplyTemplate, {
      includeRowCount: false,
      readOnly: false,
    });
  });

  it('should forward real row totals through duplicateBaseV2 progress events', async () => {
    const spaceId = 'spcTarget';
    const targetBaseId = 'bseTarget';
    const tableIdMap = { tblSource: 'tblTarget' };
    const fieldIdMap = { fldText: 'fldTargetText' };
    const viewIdMap = { viwSource: 'viwTarget' };
    const context = { requestId: 'ctx' };
    const db = { dialect: 'pg' };
    const structure = {
      name: duplicateBaseName,
      icon: undefined,
      tables: [{ id: sourceTableId, name: sourceTableName, fields: [], views: [] }],
    };
    const source = {
      structure,
      records: async function* () {
        yield undefined as never;
      },
    };
    const commandBus = {
      execute: vi.fn().mockResolvedValue({
        isErr: () => false,
        value: (async function* () {
          yield {
            id: 'progress',
            phase: 'table_data_start',
            processedRows: 0,
            totalRows: 12,
          };
          yield {
            id: 'progress',
            phase: 'table_data_progress',
            tableId: 'tblTarget',
            tableName: sourceTableName,
            processedRows: 5,
            batchProcessedRows: 5,
            currentBatch: 1,
            totalRows: 12,
          };
          yield {
            id: 'progress',
            phase: 'table_data_done',
            processedRows: 12,
            totalRows: 12,
          };
          yield {
            id: 'done',
            baseId: targetBaseId,
            tableIdMap,
            fieldIdMap,
            viewIdMap,
            recordsLength: 12,
          };
        })(),
      }),
    };
    const container = {
      resolve: vi.fn().mockReturnValueOnce(commandBus).mockReturnValueOnce(db),
    };
    const sourceContainer = createSourceContainer(structure);
    const baseImportService = {
      createBaseV2: vi.fn().mockResolvedValue({ id: targetBaseId }),
      restoreBaseExtrasV2: vi.fn().mockResolvedValue({ appIdMap: {}, workflowIdMap: {} }),
    };
    const dataDbClientManager = {
      getDataDatabaseForBase: vi.fn().mockResolvedValue({ cacheKey: 'same-db' }),
    };
    const v2ContainerService = {
      getContainerForBase: vi.fn().mockResolvedValue(sourceContainer),
      getContainerForSpace: vi.fn().mockResolvedValue(container),
    };
    const v2ContextFactory = {
      createContext: vi.fn().mockResolvedValue(context),
    };

    const service = new BaseDuplicateV2Service(
      {
        txClient: vi.fn().mockReturnValue({
          base: { update: vi.fn() },
        }),
      } as unknown as IServiceArgs[0],
      {} as IServiceArgs[1],
      baseImportService as unknown as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {
        get: vi.fn((key: string) => (key === 'user.id' ? 'usrTest' : undefined)),
      } as unknown as IServiceArgs[5],
      dataDbClientManager as unknown as IServiceArgs[6],
      v2ContainerService as unknown as IServiceArgs[7],
      v2ContextFactory as unknown as IServiceArgs[8],
      { setResourceId: vi.fn() } as unknown as IServiceArgs[9]
    );
    const internals = service as unknown as IDuplicateServiceInternals;
    const progressEvents: unknown[] = [];

    vi.spyOn(internals, 'buildDuplicateStructureConfig').mockResolvedValue({
      structure,
      sourceDbTableNameByTableId: { tblSource: sourceDbTableName },
      fieldConversions: { external: 0, partialSelection: 0 },
    });
    vi.spyOn(internals, 'getV2CrossBaseLinkFieldTableMap').mockResolvedValue({});
    vi.spyOn(internals, 'getV2DisconnectedLinkFieldTableMap').mockResolvedValue({});
    vi.spyOn(internals, 'getV2InternalLinkRelationTableMap').mockResolvedValue({});
    vi.spyOn(internals, 'getV2BulkCopySourceLinkFields').mockResolvedValue([]);
    vi.spyOn(internals, 'normalizeDuplicateStructureForV2').mockReturnValue(structure);
    vi.spyOn(internals, 'createDuplicateBaseSource').mockReturnValue(source);
    vi.spyOn(internals, 'duplicateAttachments').mockResolvedValue(undefined);

    const result = await service.duplicateBase(
      {
        fromBaseId: 'bseSource',
        spaceId,
        name: duplicateBaseName,
        withRecords: true,
      },
      true,
      BaseDuplicateMode.Normal,
      (event: string | IBaseImportProgress) => progressEvents.push(event)
    );

    // Record copying runs inside the command now; its progress events are
    // forwarded to the caller as-is, in both bulk and stream modes.
    expect(commandBus.execute.mock.calls[0]?.[1]).toMatchObject({ withRecords: true });
    expect(progressEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ phase: 'table_data_start', processedRows: 0 }),
        expect.objectContaining({ phase: 'table_data_done', processedRows: 12, totalRows: 12 }),
        expect.objectContaining({ phase: 'attachments_copying', processedRows: 12, totalRows: 12 }),
        expect.objectContaining({ phase: 'duplicate_done', processedRows: 12, totalRows: 12 }),
      ])
    );
    expect(result.recordsLength).toBe(12);
  });

  it('should read source records from the full source db table name', async () => {
    const query = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi
        .fn()
        .mockResolvedValueOnce([{ __id: 'recSource', __auto_number: 1, fldText: 'A' }])
        .mockResolvedValueOnce([]),
    };
    const dataKnex = vi.fn().mockReturnValue(query);
    const service = new BaseDuplicateV2Service(
      {} as IServiceArgs[0],
      {} as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      createDataKnexManager(dataKnex) as unknown as IServiceArgs[6],
      {} as IServiceArgs[7],
      {} as IServiceArgs[8],
      {} as IServiceArgs[9]
    );
    const internals = service as unknown as IDuplicateServiceInternals;
    const source = internals.createDuplicateBaseSource(
      'bseSource',
      {
        name: duplicateBaseName,
        tables: [
          {
            id: 'tblSource',
            name: sourceTableName,
            dbTableName: 'tblShortName',
            fields: [
              {
                id: 'fldText',
                name: 'Text',
                dbFieldName: 'fldText',
                type: FieldType.SingleLineText,
              },
            ],
            views: [],
          },
        ],
      },
      new Map(),
      {},
      { tblSource: 'bseSource.tblShortName' }
    );

    const records = [];
    for await (const record of source.records('tblSource')) {
      records.push(record);
    }

    expect(dataKnex).toHaveBeenCalledWith('bseSource.tblShortName');
    expect(records).toEqual([
      {
        recordId: 'recSource',
        fields: { fldText: 'A' },
        autoNumber: 1,
        lastModifiedTime: null,
        lastModifiedBy: null,
        trustedCreatedActor: null,
      },
    ]);
  });

  it('should skip internal v2 link relation reads during insert phase', async () => {
    const sourceTableQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi
        .fn()
        .mockResolvedValueOnce([
          {
            __id: 'recSource',
            __auto_number: 1,
            fldStory: [{ id: 'recStale', title: 'Deleted story' }],
          },
        ])
        .mockResolvedValueOnce([]),
    };
    const dataKnex = vi.fn((tableName: string) => {
      if (tableName === 'bseSource.tblSource') return sourceTableQuery;
      throw new Error(`unexpected table ${tableName}`);
    });
    const service = new BaseDuplicateV2Service(
      {} as IServiceArgs[0],
      {} as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      createDataKnexManager(dataKnex) as unknown as IServiceArgs[6],
      {} as IServiceArgs[7],
      {} as IServiceArgs[8],
      {} as IServiceArgs[9]
    );
    const internals = service as unknown as IDuplicateServiceInternals;
    const source = internals.createDuplicateBaseSource(
      'bseSource',
      {
        name: duplicateBaseName,
        tables: [
          {
            id: 'tblSource',
            name: sourceTableName,
            dbTableName: 'tblShortName',
            fields: [
              {
                id: 'fldStory',
                name: 'Story',
                dbFieldName: 'fldStory',
                type: FieldType.Link,
              },
            ],
            views: [],
          },
        ],
      },
      new Map(),
      {},
      { tblSource: 'bseSource.tblSource' },
      {
        tblSource: [
          {
            fieldId: 'fldStory',
            dbFieldName: 'fldStory',
            foreignTableId: 'tblStory',
            lookupFieldId: 'fldStoryName',
            relationship: 'manyMany',
            fkHostTableName: 'bseSource.junction_fldStory',
            selfKeyName: '__fk_self',
            foreignKeyName: '__fk_foreign',
            isOneWay: false,
            isMultipleCellValue: true,
            orderColumnName: '__order',
          },
        ],
      }
    );

    const records = [];
    for await (const record of source.records('tblSource', { phase: 'insert' })) {
      records.push(record);
    }

    expect(dataKnex).toHaveBeenCalledWith('bseSource.tblSource');
    expect(dataKnex).not.toHaveBeenCalledWith('bseSource.junction_fldStory');
    expect(records[0].fields.fldStory).toEqual([{ id: 'recStale', title: 'Deleted story' }]);
  });

  it('should rebuild internal v2 link values from relation storage and ignore stale cache ids', async () => {
    const sourceTableQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi
        .fn()
        .mockResolvedValueOnce([
          {
            __id: 'recSource',
            __auto_number: 1,
            fldStory: [
              { id: 'recExisting', title: 'Existing story' },
              { id: 'recStale', title: 'Deleted story' },
            ],
          },
        ])
        .mockResolvedValueOnce([]),
    };
    const junctionQuery = {
      select: vi.fn().mockReturnThis(),
      whereIn: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockResolvedValue([
        {
          sourceRecordId: 'recSource',
          foreignRecordId: 'recExisting',
        },
      ]),
    };
    const dataKnex = vi.fn((tableName: string) => {
      if (tableName === 'bseSource.tblSource') return sourceTableQuery;
      if (tableName === 'bseSource.junction_fldStory') return junctionQuery;
      throw new Error(`unexpected table ${tableName}`);
    });
    const service = new BaseDuplicateV2Service(
      {} as IServiceArgs[0],
      {} as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      createDataKnexManager(dataKnex) as unknown as IServiceArgs[6],
      {} as IServiceArgs[7],
      {} as IServiceArgs[8],
      {} as IServiceArgs[9]
    );
    const internals = service as unknown as IDuplicateServiceInternals;
    const source = internals.createDuplicateBaseSource(
      'bseSource',
      {
        name: duplicateBaseName,
        tables: [
          {
            id: 'tblSource',
            name: sourceTableName,
            dbTableName: 'tblShortName',
            fields: [
              {
                id: 'fldStory',
                name: 'Story',
                dbFieldName: 'fldStory',
                type: FieldType.Link,
              },
            ],
            views: [],
          },
        ],
      },
      new Map(),
      {},
      { tblSource: 'bseSource.tblSource' },
      {
        tblSource: [
          {
            fieldId: 'fldStory',
            dbFieldName: 'fldStory',
            foreignTableId: 'tblStory',
            lookupFieldId: 'fldStoryName',
            relationship: 'manyMany',
            fkHostTableName: 'bseSource.junction_fldStory',
            selfKeyName: '__fk_self',
            foreignKeyName: '__fk_foreign',
            isOneWay: false,
            isMultipleCellValue: true,
            orderColumnName: '__order',
          },
        ],
      }
    );

    const records = [];
    for await (const record of source.records('tblSource', { phase: 'linkRestore' })) {
      records.push(record);
    }

    expect(dataKnex).toHaveBeenCalledWith('bseSource.tblSource');
    expect(dataKnex).toHaveBeenCalledWith('bseSource.junction_fldStory');
    expect(junctionQuery.whereIn).toHaveBeenCalledWith('__fk_self', ['recSource']);
    expect(records[0].fields.fldStory).toEqual([{ id: 'recExisting' }]);
  });

  it('should rebuild many-one internal v2 link values from current table FK storage', async () => {
    const sourceTableQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi
        .fn()
        .mockResolvedValueOnce([
          {
            __id: 'recChild',
            __auto_number: 1,
            fldParent: { id: 'recStale', title: 'Deleted parent' },
          },
        ])
        .mockResolvedValueOnce([]),
      whereIn: vi.fn().mockReturnThis(),
      whereNotNull: vi.fn().mockResolvedValue([
        {
          sourceRecordId: 'recChild',
          foreignRecordId: 'recParent',
        },
      ]),
    };
    const dataKnex = vi.fn((tableName: string) => {
      if (tableName === 'bseSource.childTable') return sourceTableQuery;
      throw new Error(`unexpected table ${tableName}`);
    });
    const service = new BaseDuplicateV2Service(
      {} as IServiceArgs[0],
      {} as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      createDataKnexManager(dataKnex) as unknown as IServiceArgs[6],
      {} as IServiceArgs[7],
      {} as IServiceArgs[8],
      {} as IServiceArgs[9]
    );
    const internals = service as unknown as IDuplicateServiceInternals;
    const source = internals.createDuplicateBaseSource(
      'bseSource',
      {
        name: duplicateBaseName,
        tables: [
          {
            id: 'tblChild',
            name: sourceTableName,
            dbTableName: 'childTable',
            fields: [
              {
                id: 'fldParent',
                name: 'Parent',
                dbFieldName: 'fldParent',
                type: FieldType.Link,
              },
            ],
            views: [],
          },
        ],
      },
      new Map(),
      {},
      { tblChild: 'bseSource.childTable' },
      {
        tblChild: [
          {
            fieldId: 'fldParent',
            dbFieldName: 'fldParent',
            foreignTableId: 'tblParent',
            lookupFieldId: 'fldParentName',
            relationship: 'manyOne',
            fkHostTableName: 'bseSource.childTable',
            selfKeyName: '__id',
            foreignKeyName: '__fk_parent',
            isOneWay: false,
            isMultipleCellValue: false,
            orderColumnName: '__fk_parent_order',
          },
        ],
      }
    );

    const records = [];
    for await (const record of source.records('tblChild', { phase: 'linkRestore' })) {
      records.push(record);
    }

    expect(dataKnex).toHaveBeenCalledWith('bseSource.childTable');
    expect(sourceTableQuery.whereIn).toHaveBeenCalledWith('__id', ['recChild']);
    expect(sourceTableQuery.whereNotNull).toHaveBeenCalledWith('__fk_parent');
    expect(records[0].fields.fldParent).toEqual({ id: 'recParent' });
  });

  it('should rebuild two-way one-many internal v2 link values from foreign table FK storage', async () => {
    const sourceTableQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi
        .fn()
        .mockResolvedValueOnce([
          {
            __id: 'recParent',
            __auto_number: 1,
            fldChildren: [
              { id: 'recChildExisting', title: 'Existing child' },
              { id: 'recChildStale', title: 'Deleted child' },
            ],
          },
        ])
        .mockResolvedValueOnce([]),
    };
    const foreignTableQuery = {
      select: vi.fn().mockReturnThis(),
      whereIn: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockResolvedValue([
        {
          sourceRecordId: 'recParent',
          foreignRecordId: 'recChildExisting',
        },
      ]),
    };
    const dataKnex = vi.fn((tableName: string) => {
      if (tableName === 'bseSource.parentTable') return sourceTableQuery;
      if (tableName === 'bseSource.childTable') return foreignTableQuery;
      throw new Error(`unexpected table ${tableName}`);
    });
    const service = new BaseDuplicateV2Service(
      {} as IServiceArgs[0],
      {} as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      createDataKnexManager(dataKnex) as unknown as IServiceArgs[6],
      {} as IServiceArgs[7],
      {} as IServiceArgs[8],
      {} as IServiceArgs[9]
    );
    const internals = service as unknown as IDuplicateServiceInternals;
    const source = internals.createDuplicateBaseSource(
      'bseSource',
      {
        name: duplicateBaseName,
        tables: [
          {
            id: 'tblParent',
            name: sourceTableName,
            dbTableName: 'parentTable',
            fields: [
              {
                id: 'fldChildren',
                name: 'Children',
                dbFieldName: 'fldChildren',
                type: FieldType.Link,
              },
            ],
            views: [],
          },
        ],
      },
      new Map(),
      {},
      { tblParent: 'bseSource.parentTable' },
      {
        tblParent: [
          {
            fieldId: 'fldChildren',
            dbFieldName: 'fldChildren',
            foreignTableId: 'tblChild',
            lookupFieldId: 'fldChildName',
            relationship: 'oneMany',
            fkHostTableName: 'bseSource.childTable',
            selfKeyName: '__fk_parent',
            foreignKeyName: '__id',
            isOneWay: false,
            isMultipleCellValue: true,
            orderColumnName: '__fk_parent_order',
          },
        ],
      }
    );

    const records = [];
    for await (const record of source.records('tblParent', { phase: 'linkRestore' })) {
      records.push(record);
    }

    expect(dataKnex).toHaveBeenCalledWith('bseSource.childTable');
    expect(foreignTableQuery.whereIn).toHaveBeenCalledWith('__fk_parent', ['recParent']);
    expect(foreignTableQuery.orderBy).toHaveBeenCalledWith('__fk_parent_order', 'asc');
    expect(records[0].fields.fldChildren).toEqual([{ id: 'recChildExisting' }]);
  });

  it('should normalize postgres array literal link values when downgrading v2 cross-base links', async () => {
    const query = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi
        .fn()
        .mockResolvedValueOnce([
          {
            __id: 'recSource',
            __auto_number: 1,
            fldVendor: '{"{\\"id\\":\\"recVendor\\",\\"title\\":\\"Vendor A\\"}"}',
          },
        ])
        .mockResolvedValueOnce([]),
    };
    const dataKnex = vi.fn().mockReturnValue(query);
    const service = new BaseDuplicateV2Service(
      {} as IServiceArgs[0],
      {} as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      createDataKnexManager(dataKnex) as unknown as IServiceArgs[6],
      {} as IServiceArgs[7],
      {} as IServiceArgs[8],
      {} as IServiceArgs[9]
    );
    const internals = service as unknown as IDuplicateServiceInternals;
    const source = internals.createDuplicateBaseSource(
      'bseSource',
      {
        name: duplicateBaseName,
        tables: [
          {
            id: 'tblSource',
            name: sourceTableName,
            dbTableName: 'tblSource',
            fields: [
              {
                id: 'fldVendor',
                name: 'Vendor',
                dbFieldName: 'fldVendor',
                type: FieldType.SingleLineText,
              },
            ],
            views: [],
          },
        ],
      },
      new Map(),
      {
        tblSource: [
          {
            dbFieldName: 'fldVendor',
            selfKeyName: 'fk_fld_vendor',
            isMultipleCellValue: true,
          },
        ],
      },
      { tblSource: 'bseSource.tblSource' }
    );

    const records = [];
    for await (const record of source.records('tblSource')) {
      records.push(record);
    }

    expect(records[0].fields.fldVendor).toBe('Vendor A');
  });

  it('should include nullable isLookup host link fields when building v2 cross-base maps', async () => {
    const fieldFindMany = vi.fn().mockResolvedValue([]);
    const service = new BaseDuplicateV2Service(
      {
        txClient: vi.fn().mockReturnValue({
          field: { findMany: fieldFindMany },
        }),
      } as unknown as IServiceArgs[0],
      {} as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      {} as IServiceArgs[6],
      {} as IServiceArgs[7],
      {} as IServiceArgs[8],
      {} as IServiceArgs[9]
    );
    const internals = service as unknown as IDuplicateServiceInternals;

    await internals.getV2CrossBaseLinkFieldTableMap({ tblSource: 'tblSource' });

    expect(fieldFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ isLookup: false }, { isLookup: null }],
        }),
      })
    );
  });

  it('includes foreignKeyName on degraded cross-base link column metadata', async () => {
    const fieldFindMany = vi.fn().mockResolvedValue([
      {
        id: 'fldCross',
        tableId: 'tblSource',
        dbFieldName: 'Vendor',
        isMultipleCellValue: false,
        meta: null,
        options: JSON.stringify({
          baseId: 'bseForeign',
          foreignTableId: 'tblForeign',
          relationship: Relationship.ManyOne,
          selfKeyName: '__id',
          foreignKeyName: '__fk_fldCross',
        }),
      },
    ]);
    const service = new BaseDuplicateV2Service(
      {
        txClient: vi.fn().mockReturnValue({
          field: { findMany: fieldFindMany },
        }),
      } as unknown as IServiceArgs[0],
      {} as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      {} as IServiceArgs[6],
      {} as IServiceArgs[7],
      {} as IServiceArgs[8],
      {} as IServiceArgs[9]
    );
    const internals = service as unknown as IDuplicateServiceInternals;

    const map = await internals.getV2CrossBaseLinkFieldTableMap({ tblSource: 'tblSource' });

    expect(map.tblSource).toEqual([
      {
        dbFieldName: 'Vendor',
        selfKeyName: '__id',
        foreignKeyName: '__fk_fldCross',
        isMultipleCellValue: false,
      },
    ]);
  });

  it('serializes non-string jsonb/date values for degraded SingleLineText fields on stream copy', () => {
    const service = Object.create(BaseDuplicateV2Service.prototype) as unknown as {
      toDuplicateBaseRecordInput: (
        table: {
          fields: Array<{ id: string; type: string; dbFieldName: string; dbFieldType?: string }>;
        },
        row: Record<string, unknown>
      ) => { fields: Record<string, unknown> };
    };
    const dateValue = new Date('2026-01-02T03:04:05.000Z');
    const result = service.toDuplicateBaseRecordInput(
      {
        fields: [
          {
            id: 'fldLookup',
            type: FieldType.SingleLineText,
            dbFieldName: 'vendor_title',
            dbFieldType: 'TEXT',
          },
          {
            id: 'fldDateLookup',
            type: FieldType.SingleLineText,
            dbFieldName: 'vendor_date',
            dbFieldType: 'TEXT',
          },
          {
            id: 'fldEmpty',
            type: FieldType.SingleLineText,
            dbFieldName: 'empty_lookup',
            dbFieldType: 'TEXT',
          },
        ],
      },
      {
        __id: 'recSource',
        vendor_title: ['供应商甲'],
        vendor_date: dateValue,
        empty_lookup: null,
      }
    );

    expect(result.fields).toEqual({
      fldLookup: '["供应商甲"]',
      fldDateLookup: '2026-01-02T03:04:05.000Z',
      fldEmpty: null,
    });
  });

  it('downgrades title-less cross-base link objects to null without leaking raw JSON on stream copy', () => {
    const service = Object.create(BaseDuplicateV2Service.prototype) as unknown as {
      toCrossBaseLinkTitle: (value: unknown, isMultipleCellValue: boolean) => unknown;
      toDuplicateBaseRecordInput: (
        table: {
          fields: Array<{
            id: string;
            type: FieldType;
            dbFieldName: string;
            dbFieldType: string;
          }>;
        },
        row: Record<string, unknown>
      ) => { fields: Record<string, unknown> };
    };

    const singleTitleless = service.toCrossBaseLinkTitle({ id: 'rec1' }, false);
    const singleNullTitle = service.toCrossBaseLinkTitle({ id: 'rec2', title: null }, false);
    const singleTitled = service.toCrossBaseLinkTitle({ id: 'rec3', title: 'Vendor A' }, false);
    const multiTitleless = service.toCrossBaseLinkTitle([{ id: 'rec1' }], true);

    expect(singleTitleless).toBeNull();
    expect(singleNullTitle).toBeNull();
    expect(singleTitled).toBe('Vendor A');
    expect(multiTitleless).toBe('');

    const recordInput = service.toDuplicateBaseRecordInput(
      {
        fields: [
          {
            id: 'fldSingleLink',
            type: FieldType.SingleLineText,
            dbFieldName: 'vendor_link',
            dbFieldType: 'TEXT',
          },
          {
            id: 'fldNullTitleLink',
            type: FieldType.SingleLineText,
            dbFieldName: 'vendor_null_title',
            dbFieldType: 'TEXT',
          },
          {
            id: 'fldMultiLink',
            type: FieldType.SingleLineText,
            dbFieldName: 'vendor_multi_link',
            dbFieldType: 'TEXT',
          },
        ],
      },
      {
        __id: 'recSource',
        vendor_link: singleTitleless,
        vendor_null_title: singleNullTitle,
        vendor_multi_link: multiTitleless,
      }
    );

    expect(recordInput.fields).toEqual({
      fldSingleLink: null,
      fldNullTitleLink: null,
      fldMultiLink: '',
    });
  });

  type IStructureServiceInternals = {
    getDisconnectedFields: (
      fieldRaws: Field[],
      crossBaseRelativeFields: string[],
      excludedTableIds?: string[]
    ) => unknown[];
    getCrossBaseFields: (fieldRaws: Field[]) => unknown[];
  };

  // The link field as the metadata database stores it: its cells are jsonb.
  const linkFieldRaw = (options: Record<string, unknown>) =>
    ({
      id: 'fldVendor',
      name: 'Vendor',
      description: null,
      type: FieldType.Link,
      options: JSON.stringify({ relationship: Relationship.ManyOne, ...options }),
      lookupOptions: null,
      meta: null,
      aiConfig: null,
      dbFieldName: 'vendor',
      dbFieldType: 'JSON',
      cellValueType: 'string',
      isMultipleCellValue: false,
      isLookup: null,
      isConditionalLookup: null,
      notNull: null,
      unique: null,
      isPrimary: null,
      hasError: null,
      order: 1,
      createdTime: new Date('2026-01-01T00:00:00.000Z'),
    }) as unknown as Field;

  it.each([
    {
      case: 'into a table the copy leaves out',
      degrade: (service: IStructureServiceInternals) =>
        service.getDisconnectedFields(
          [linkFieldRaw({ foreignTableId: 'tblLeftOut' })],
          [],
          ['tblLeftOut']
        ),
    },
    {
      case: 'into another base',
      degrade: (service: IStructureServiceInternals) =>
        service.getCrossBaseFields([
          linkFieldRaw({ baseId: 'bseOther', foreignTableId: 'tblOther' }),
        ]),
    },
  ])('copies the titles of a link $case as text across data databases', ({ degrade }) => {
    const [field] = degrade(
      Object.create(BaseExportStructureService.prototype) as IStructureServiceInternals
    );
    expect(field).toMatchObject({
      type: FieldType.SingleLineText,
      dbFieldType: 'TEXT',
      cellValueType: 'string',
    });
    const service = Object.create(BaseDuplicateV2Service.prototype) as unknown as {
      normalizeCrossBaseLinkColumns: (
        row: Record<string, unknown>,
        crossBaseLinkInfo: Array<{ dbFieldName: string; isMultipleCellValue: boolean }>
      ) => Record<string, unknown>;
      toDuplicateBaseRecordInput: (
        table: { fields: unknown[] },
        row: Record<string, unknown>
      ) => { fields: Record<string, unknown> };
    };
    const copy = (vendor: unknown) =>
      service.toDuplicateBaseRecordInput(
        { fields: [field] },
        service.normalizeCrossBaseLinkColumns({ __id: 'recSource', vendor }, [
          { dbFieldName: 'vendor', isMultipleCellValue: false },
        ])
      ).fields;

    // A title that reads as JSON stays the text it is; only a missing link is empty.
    expect(copy({ id: 'recA', title: 'null' })).toEqual({ fldVendor: 'null' });
    expect(copy({ id: 'recB', title: '123' })).toEqual({ fldVendor: '123' });
    expect(copy({ id: 'recC', title: 'Vendor A' })).toEqual({ fldVendor: 'Vendor A' });
    expect(copy(null)).toEqual({ fldVendor: null });
  });
});

describe('BaseDuplicateV2Service snapshot column types', () => {
  type IServiceArgs = ConstructorParameters<typeof BaseDuplicateV2Service>;
  type IStructureInternals = {
    buildDuplicateStructureConfig: (...args: unknown[]) => Promise<{
      structure: { tables: Array<{ fields: Array<Record<string, unknown>> }> };
      textSnapshotFieldIds: ReadonlySet<string>;
    }>;
  };
  const rawField = (
    id: string,
    type: string,
    dbFieldType: string,
    cellValueType: string,
    flags: { isLookup?: boolean } = {}
  ) => ({
    id,
    tableId: 'tblOrders',
    type,
    dbFieldName: id,
    dbFieldType,
    cellValueType,
    isLookup: flags.isLookup ?? null,
    isConditionalLookup: null,
    options: null,
    lookupOptions: null,
  });
  const snapshot = (id: string, type: string, dbFieldType: string, cellValueType: string) => ({
    id,
    name: id,
    dbFieldName: id,
    type,
    dbFieldType,
    cellValueType,
    options: { formatting: { type: 'decimal', precision: 0 } },
  });

  const setup = (
    fieldRaws: Array<ReturnType<typeof rawField>>,
    fields: Array<Record<string, unknown>>
  ) => {
    const queryRawUnsafe = vi.fn().mockResolvedValue([
      { tableName: '"bseSource"."orders"', columnName: 'fldCount', type: 'jsonb' },
      { tableName: '"bseSource"."orders"', columnName: 'fldDue', type: 'timestamp with time zone' },
      {
        tableName: '"bseSource"."orders"',
        columnName: 'fldShipped',
        type: 'timestamp without time zone',
      },
      { tableName: '"bseSource"."orders"', columnName: 'fldTotal', type: 'double precision' },
      { tableName: '"bseSource"."orders"', columnName: 'fldNext', type: 'jsonb' },
    ]);
    const dataClient = { $queryRawUnsafe: queryRawUnsafe };
    const dataDbClientManager = {
      dataPrismaForBasePreviewReadOnly: vi.fn().mockResolvedValue(dataClient),
      dataPrismaForBase: vi.fn().mockResolvedValue(dataClient),
    };
    const prisma = {
      txClient: () => ({
        base: {
          findUniqueOrThrow: vi.fn().mockResolvedValue({ id: 'bseSource', name: 'Source' }),
        },
        tableMeta: {
          findMany: vi.fn().mockResolvedValue([
            {
              id: 'tblOrders',
              name: 'Orders',
              provisionState: 'ready',
              dbTableName: 'bseSource.orders',
            },
          ]),
        },
      }),
    };
    const service = new BaseDuplicateV2Service(
      prisma as unknown as IServiceArgs[0],
      {
        findFieldsByTableIds: vi.fn().mockResolvedValue(fieldRaws),
        findViewsByTableIds: vi.fn().mockResolvedValue([]),
        generateBaseStructConfig: vi.fn().mockResolvedValue({
          name: 'Source (Copy)',
          tables: [{ id: 'tblOrders', name: 'Orders', fields, views: [] }],
          plugins: {},
          folders: [],
          nodes: [],
        }),
      } as unknown as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      dataDbClientManager as unknown as IServiceArgs[6],
      {} as IServiceArgs[7],
      {} as IServiceArgs[8],
      {} as IServiceArgs[9]
    );
    const build = () =>
      (service as unknown as IStructureInternals).buildDuplicateStructureConfig(
        'bseSource',
        undefined,
        true,
        undefined,
        BaseDuplicateMode.Normal,
        'spcTarget',
        true
      );
    return { build, queryRawUnsafe, dataDbClientManager };
  };

  it('keeps as text a number or date it stops computing whose column holds another type', async () => {
    const live = {
      ...snapshot('fldNext', FieldType.Formula, 'REAL', 'number'),
      options: { expression: '{fldTotal}+1' },
    };
    const kept = {
      fldDue: snapshot('fldDue', FieldType.Date, 'DATETIME', 'dateTime'),
      fldTotal: snapshot('fldTotal', FieldType.Number, 'REAL', 'number'),
    };
    const harness = setup(
      [
        rawField('fldTitle', FieldType.SingleLineText, 'TEXT', 'string'),
        rawField('fldBudget', FieldType.Number, 'REAL', 'number'),
        rawField('fldCount', FieldType.Rollup, 'REAL', 'number'),
        rawField('fldDue', FieldType.Date, 'DATETIME', 'dateTime', { isLookup: true }),
        rawField('fldShipped', FieldType.Formula, 'DATETIME', 'dateTime'),
        rawField('fldTotal', FieldType.Rollup, 'REAL', 'number'),
        rawField('fldNext', FieldType.Formula, 'REAL', 'number'),
        rawField('fldFlag', FieldType.Formula, 'BOOLEAN', 'boolean'),
      ],
      [
        { id: 'fldTitle', name: 'fldTitle', type: FieldType.SingleLineText, isPrimary: true },
        snapshot('fldBudget', FieldType.Number, 'REAL', 'number'),
        snapshot('fldCount', FieldType.Number, 'REAL', 'number'),
        kept.fldDue,
        snapshot('fldShipped', FieldType.Date, 'DATETIME', 'dateTime'),
        kept.fldTotal,
        live,
        { id: 'fldFlag', name: 'fldFlag', type: FieldType.SingleLineText, exportedAsText: true },
      ]
    );

    const result = await harness.build();

    // Only formulas, lookups and rollups the copy could keep as a number or date are read.
    const columns = ['fldCount', 'fldDue', 'fldShipped', 'fldTotal', 'fldNext'];
    expect(harness.queryRawUnsafe).toHaveBeenCalledTimes(1);
    expect(harness.queryRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('pg_attribute'),
      columns.map(() => '"bseSource"."orders"'),
      columns
    );
    expect(harness.dataDbClientManager.dataPrismaForBasePreviewReadOnly).toHaveBeenCalledWith(
      'bseSource'
    );
    expect(harness.dataDbClientManager.dataPrismaForBase).not.toHaveBeenCalled();
    expect([...result.textSnapshotFieldIds]).toEqual(['fldCount', 'fldShipped', 'fldNext']);

    const fields = result.structure.tables[0].fields;
    const field = (id: string) => fields.find((candidate) => candidate.id === id);
    for (const id of ['fldCount', 'fldShipped']) {
      expect(field(id)).toEqual({
        id,
        name: id,
        dbFieldName: id,
        type: FieldType.SingleLineText,
        dbFieldType: 'TEXT',
        cellValueType: 'string',
        exportedAsText: true,
      });
    }
    expect(field('fldDue')).toBe(kept.fldDue);
    expect(field('fldTotal')).toBe(kept.fldTotal);
    // A formula the copy still computes stays one; it keeps text only if it stops computing.
    expect(field('fldNext')).toBe(live);
  });

  it('reads no column when the copy stops computing no field', async () => {
    const harness = setup(
      [rawField('fldNext', FieldType.Formula, 'REAL', 'number')],
      [
        {
          ...snapshot('fldNext', FieldType.Formula, 'REAL', 'number'),
          options: { expression: '1' },
        },
      ]
    );

    const result = await harness.build();

    expect(result.textSnapshotFieldIds.size).toBe(0);
    expect(harness.queryRawUnsafe).not.toHaveBeenCalled();
    expect(harness.dataDbClientManager.dataPrismaForBasePreviewReadOnly).not.toHaveBeenCalled();
  });
});

describe('BaseDuplicateV2Service untransferable source tables', () => {
  type IServiceArgs = ConstructorParameters<typeof BaseDuplicateV2Service>;
  type IStructureInternals = {
    buildDuplicateStructureConfig: (
      ...args: unknown[]
    ) => Promise<{ structure: { nodes: unknown[] }; untransferableTableIds: string[] }>;
    getV2DisconnectedLinkFieldTableMap: (...args: unknown[]) => Promise<ILinkFieldTableMap>;
    getV2BulkCopySourceLinkFields: (params: Record<string, unknown>) => Promise<unknown[]>;
    findV2DuplicateLinkFields: (tableIds: string[]) => Promise<unknown[]>;
  };
  const tableRow = (id: string, provisionState: string) => ({
    id,
    name: id,
    provisionState,
    dbTableName: `bseSource.${id}`,
  });
  const tableNode = (resourceId: string) => ({
    id: `nod${resourceId}`,
    parentId: null,
    resourceId,
    resourceType: 'table',
    order: 0,
  });
  const linkOptions = (foreignTableId: string) =>
    JSON.stringify({
      foreignTableId,
      relationship: Relationship.ManyMany,
      fkHostTableName: `bseSource.junction_${foreignTableId}`,
      selfKeyName: '__fk_self',
      foreignKeyName: '__fk_foreign',
    });

  const setup = (existingQuotedNames: string[], previewRoute = true) => {
    const tableMetaRows = [
      tableRow('tblReady', 'ready'),
      tableRow('tblError', 'error'),
      tableRow('tblErrorStored', 'error'),
      tableRow('tblPendingMissing', 'pending'),
      tableRow('tblPendingStored', 'pending'),
      tableRow('tblImporting', 'pending'),
      tableRow('tblDeleting', 'deleting'),
    ];
    // A writer still owns tblImporting (an import in progress).
    const metaQueryRawUnsafe = vi.fn().mockResolvedValue([{ id: 'tblImporting' }]);
    const queryRawUnsafe = vi.fn().mockResolvedValue(existingQuotedNames.map((name) => ({ name })));
    const dataClient = { $queryRawUnsafe: queryRawUnsafe };
    const dataDbClientManager = {
      dataPrismaForBasePreviewReadOnly: vi.fn().mockResolvedValue(previewRoute ? dataClient : null),
      dataPrismaForBase: vi.fn().mockResolvedValue(dataClient),
    };
    const generateBaseStructConfig = vi.fn().mockResolvedValue({
      name: 'Source (Copy)',
      tables: [],
      plugins: {},
      folders: [],
      nodes: [
        ...tableMetaRows.map(({ id }) => tableNode(id)),
        { id: 'nodFolder', parentId: null, resourceId: 'bnfFolder', resourceType: 'folder' },
      ],
    });
    const prisma = {
      txClient: () => ({
        base: {
          findUniqueOrThrow: vi.fn().mockResolvedValue({ id: 'bseSource', name: 'Source' }),
        },
        tableMeta: { findMany: vi.fn().mockResolvedValue(tableMetaRows) },
        $queryRawUnsafe: metaQueryRawUnsafe,
      }),
    };
    const service = new BaseDuplicateV2Service(
      prisma as unknown as IServiceArgs[0],
      {
        findFieldsByTableIds: vi.fn().mockResolvedValue([]),
        findViewsByTableIds: vi.fn().mockResolvedValue([]),
        generateBaseStructConfig,
      } as unknown as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      dataDbClientManager as unknown as IServiceArgs[6],
      {} as IServiceArgs[7],
      {} as IServiceArgs[8],
      {} as IServiceArgs[9]
    );
    return {
      internals: service as unknown as IStructureInternals,
      dataDbClientManager,
      generateBaseStructConfig,
      metaQueryRawUnsafe,
      queryRawUnsafe,
    };
  };

  it('leaves out only tables nothing is left to carry and degrades relations into them', async () => {
    const harness = setup(['"bseSource"."tblErrorStored"', '"bseSource"."tblPendingStored"']);

    const result = await harness.internals.buildDuplicateStructureConfig(
      'bseSource',
      undefined,
      true,
      undefined,
      BaseDuplicateMode.Normal,
      'spcTarget',
      true
    );

    const input = harness.generateBaseStructConfig.mock.calls[0]![0] as {
      tableRaws: Array<{ id: string }>;
      excludedTableIds?: string[];
    };
    // Tables with rows or with a live writer stay in, so the copy never drops data silently.
    expect(input.tableRaws.map(({ id }) => id)).toEqual([
      'tblReady',
      'tblErrorStored',
      'tblPendingStored',
      'tblImporting',
    ]);
    expect(input.excludedTableIds).toEqual(['tblError', 'tblPendingMissing', 'tblDeleting']);
    expect(result.untransferableTableIds).toEqual(['tblError', 'tblPendingMissing', 'tblDeleting']);
    expect(result.structure.nodes).toEqual([
      tableNode('tblReady'),
      tableNode('tblErrorStored'),
      tableNode('tblPendingStored'),
      tableNode('tblImporting'),
      expect.objectContaining({ id: 'nodFolder' }),
    ]);
    expect(harness.metaQueryRawUnsafe).toHaveBeenCalledWith(
      expect.stringContaining('schema_operation'),
      [
        'tblError',
        'tblErrorStored',
        'tblPendingMissing',
        'tblPendingStored',
        'tblImporting',
        'tblDeleting',
      ],
      60 * 60_000
    );
    // Storage is probed for unowned tables only, on the read-only route of the source base.
    expect(harness.dataDbClientManager.dataPrismaForBasePreviewReadOnly).toHaveBeenCalledWith(
      'bseSource'
    );
    expect(harness.dataDbClientManager.dataPrismaForBase).not.toHaveBeenCalled();
    expect(harness.queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('to_regclass'), [
      '"bseSource"."tblError"',
      '"bseSource"."tblErrorStored"',
      '"bseSource"."tblPendingMissing"',
      '"bseSource"."tblPendingStored"',
      '"bseSource"."tblDeleting"',
    ]);
  });

  it('probes the routed data database when executing a duplicate', async () => {
    const harness = setup([]);

    await harness.internals.buildDuplicateStructureConfig(
      'bseSource',
      undefined,
      true,
      undefined,
      BaseDuplicateMode.Normal,
      'spcTarget',
      false
    );

    expect(harness.dataDbClientManager.dataPrismaForBase).toHaveBeenCalledWith('bseSource');
    expect(harness.dataDbClientManager.dataPrismaForBasePreviewReadOnly).not.toHaveBeenCalled();
  });

  it('fails a read-only preview whose storage probe has no route', async () => {
    const harness = setup([], false);

    await expect(
      harness.internals.buildDuplicateStructureConfig(
        'bseSource',
        undefined,
        true,
        undefined,
        BaseDuplicateMode.Normal,
        'spcTarget',
        true
      )
    ).rejects.toThrow('Native duplicate source route is unavailable for read-only preview');
    expect(harness.generateBaseStructConfig).not.toHaveBeenCalled();
  });

  it('disconnects copied links into left-out tables on a full duplicate', async () => {
    const harness = setup([]);
    vi.spyOn(harness.internals, 'findV2DuplicateLinkFields').mockResolvedValue([
      {
        id: 'fldToError',
        tableId: 'tblReady',
        dbFieldName: 'to_error',
        isMultipleCellValue: true,
        meta: null,
        options: linkOptions('tblError'),
      },
      {
        id: 'fldToReady',
        tableId: 'tblReady',
        dbFieldName: 'to_ready',
        isMultipleCellValue: true,
        meta: null,
        options: linkOptions('tblOther'),
      },
    ]);

    const map = await harness.internals.getV2DisconnectedLinkFieldTableMap(
      { tblReady: 'tblReady' },
      'bseSource',
      undefined,
      false,
      ['tblError']
    );

    expect(map.tblReady?.map(({ dbFieldName }) => dbFieldName)).toEqual(['to_error']);
  });

  it('skips junction copies for links into left-out tables', async () => {
    const service = new BaseDuplicateV2Service(
      {
        txClient: () => ({
          field: {
            findMany: vi.fn().mockResolvedValue([
              { id: 'fldToError', tableId: 'tblReady', options: linkOptions('tblError') },
              { id: 'fldToReady', tableId: 'tblReady', options: linkOptions('tblOther') },
            ]),
          },
        }),
      } as unknown as IServiceArgs[0],
      {} as IServiceArgs[1],
      {} as IServiceArgs[2],
      {} as IServiceArgs[3],
      {} as IServiceArgs[4],
      {} as IServiceArgs[5],
      {} as IServiceArgs[6],
      {} as IServiceArgs[7],
      {} as IServiceArgs[8],
      {} as IServiceArgs[9]
    );

    const fields = await (service as unknown as IStructureInternals).getV2BulkCopySourceLinkFields({
      fromBaseId: 'bseSource',
      sourceTableIds: ['tblReady'],
      allowCrossBase: true,
      skipParentNodes: false,
      untransferableTableIds: ['tblError'],
    });

    expect(fields).toEqual([expect.objectContaining({ fieldId: 'fldToReady' })]);
  });
});

import type { INestApplication } from '@nestjs/common';
import { FieldKeyType, FieldType } from '@teable/core';
import type { IImportAirtableVo } from '@teable/openapi';
import { ClsService } from 'nestjs-cls';
import { AirtableApiClient } from '../src/features/airtable-import/airtable-api.client';
import { AirtableImportService } from '../src/features/airtable-import/airtable-import.service';
import type { IAirtableRollupSource } from '../src/features/airtable-import/airtable-share.client';
import { AirtableShareClient } from '../src/features/airtable-import/airtable-share.client';
import type {
  IAirtableField,
  IAirtableRecord,
  IAirtableTable,
} from '../src/features/airtable-import/airtable.types';
import type { IClsStore } from '../src/types/cls';
import {
  getFields,
  getRecords,
  getViews,
  initApp,
  permanentDeleteBase,
  runWithTestUser,
} from './utils/init-app';

const movies: IAirtableTable = {
  id: 'tblMovies000000001',
  name: 'Movies',
  primaryFieldId: 'fldMovieTitle00001',
  fields: [
    { id: 'fldMovieTitle00001', name: 'Title', type: 'singleLineText' },
    {
      id: 'fldMovieVerdict001',
      name: 'Verdict',
      type: 'formula',
      options: { formula: "IF({fldMovieStars00001}, 'rated', 'unrated')", isValid: true },
    },
    {
      id: 'fldMovieStars00001',
      name: 'Stars',
      type: 'multipleLookupValues',
      options: {
        recordLinkFieldId: 'fldMovieReviews001',
        fieldIdInLinkedTable: 'fldReviewStars0001',
        isValid: true,
      },
    },
    {
      id: 'fldMovieReviews001',
      name: 'Reviews',
      type: 'multipleRecordLinks',
      options: { linkedTableId: 'tblReviews00000001', inverseLinkFieldId: 'fldReviewMovie0001' },
    },
    { id: 'fldMovieBest000001', name: 'Best stars', type: 'rollup', options: { isValid: true } },
    {
      id: 'fldMovieHighStars1',
      name: 'Total of high stars',
      type: 'rollup',
      options: { isValid: true },
    },
    {
      id: 'fldMovieHighScore1',
      name: 'Total score of high stars',
      type: 'rollup',
      options: { isValid: true },
    },
    { id: 'fldMovieNotes00001', name: 'Notes', type: 'multilineText' },
  ],
  views: [{ id: 'viwMovies000000001', name: 'All movies', type: 'grid' }],
};

const reviews: IAirtableTable = {
  id: 'tblReviews00000001',
  name: 'Reviews',
  primaryFieldId: 'fldReviewName00001',
  fields: [
    { id: 'fldReviewName00001', name: 'Name', type: 'singleLineText' },
    { id: 'fldReviewScore0001', name: 'Score', type: 'number', options: { precision: 0 } },
    {
      id: 'fldReviewStars0001',
      name: 'Stars',
      type: 'formula',
      options: { formula: '{fldReviewScore0001} / 20', isValid: true },
    },
    {
      id: 'fldReviewMovie0001',
      name: 'Movie',
      type: 'multipleRecordLinks',
      options: { linkedTableId: 'tblMovies000000001', inverseLinkFieldId: 'fldMovieReviews001' },
    },
    {
      id: 'fldReviewMovieBest',
      name: 'Best stars of the movie',
      type: 'rollup',
      options: { isValid: true },
    },
  ],
  views: [{ id: 'viwReviews00000001', name: 'All reviews', type: 'grid' }],
};

const upperField: IAirtableField = {
  id: 'fldUpperLabel0001',
  name: 'Upper',
  type: 'formula',
  options: { formula: 'UPPER({fldLabelValue0001})', isValid: true },
};

const labelField: IAirtableField = {
  id: 'fldLabelValue0001',
  name: 'Label',
  type: 'formula',
  options: {
    formula: 'IF({fldLabelTitle0001}, "alpha", "{fldUpperLabel0001}")',
    isValid: true,
  },
};

const labelsWith = (formulaFields: IAirtableField[]): IAirtableTable => ({
  id: 'tblLabels000000001',
  name: 'Labels',
  primaryFieldId: 'fldLabelTitle0001',
  fields: [{ id: 'fldLabelTitle0001', name: 'Title', type: 'singleLineText' }, ...formulaFields],
  views: [{ id: 'viwLabels000000001', name: 'All labels', type: 'grid' }],
});

const recordsByTable: Record<string, IAirtableRecord[]> = {
  tblLabels000000001: [
    {
      id: 'recLabel0000000001',
      createdTime: '2026-01-01T00:00:00.000Z',
      fields: { fldLabelTitle0001: 'Alpha' },
    },
    { id: 'recLabel0000000002', createdTime: '2026-01-01T00:00:00.000Z', fields: {} },
  ],
  [movies.id]: [
    {
      id: 'recMovie0000000001',
      createdTime: '2026-01-01T00:00:00.000Z',
      fields: {
        fldMovieTitle00001: 'Alpha',
        fldMovieReviews001: ['recReview000000001', 'recReview000000002'],
      },
    },
  ],
  [reviews.id]: [
    {
      id: 'recReview000000001',
      createdTime: '2026-01-01T00:00:00.000Z',
      fields: {
        fldReviewName00001: 'First review',
        fldReviewScore0001: 80,
        fldReviewMovie0001: ['recMovie0000000001'],
      },
    },
    {
      id: 'recReview000000002',
      createdTime: '2026-01-01T00:00:00.000Z',
      fields: {
        fldReviewName00001: 'Second review',
        fldReviewScore0001: 40,
        fldReviewMovie0001: ['recMovie0000000001'],
      },
    },
  ],
};

const starsAboveThree = { columnId: 'fldReviewStars0001', operator: '>', value: 3 };

const rollupSources: Record<string, IAirtableRollupSource> = {
  fldMovieBest000001: {
    relationColumnId: 'fldMovieReviews001',
    foreignTableRollupColumnId: 'fldReviewStars0001',
    aggregation: 'MAX(values)',
    filter: null,
  },
  fldMovieHighStars1: {
    relationColumnId: 'fldMovieReviews001',
    foreignTableRollupColumnId: 'fldReviewStars0001',
    aggregation: 'SUM(values)',
    filter: { conjunction: 'and', filterSet: [starsAboveThree] },
  },
  fldMovieHighScore1: {
    relationColumnId: 'fldMovieReviews001',
    foreignTableRollupColumnId: 'fldReviewScore0001',
    aggregation: 'SUM(values)',
    filter: {
      conjunction: 'and',
      filterSet: [{ conjunction: 'or', filterSet: [starsAboveThree] }],
    },
  },
  fldReviewMovieBest: {
    relationColumnId: 'fldReviewMovie0001',
    foreignTableRollupColumnId: 'fldMovieBest000001',
    aggregation: 'MAX(values)',
    filter: null,
  },
};

const reviewsWithUncreatableStars: IAirtableTable = {
  ...reviews,
  fields: reviews.fields.map((field) =>
    field.id === 'fldReviewStars0001'
      ? { ...field, options: { formula: '{fldNeverImported01} / 20', isValid: true } }
      : field
  ),
};

const moviesReadingFilteredScore: IAirtableTable = {
  ...movies,
  fields: [
    {
      id: 'fldMovieScoreCopy1',
      name: 'Copy of the total score',
      type: 'formula',
      options: { formula: '{fldMovieHighScore1} + 0', isValid: true },
    },
    ...movies.fields,
  ],
};

const reviewsWithCircularStars: IAirtableTable = {
  ...reviews,
  fields: [
    ...reviews.fields.map((field) =>
      field.id === 'fldReviewStars0001'
        ? { ...field, options: { formula: '{fldReviewCircle001} + 1', isValid: true } }
        : field
    ),
    {
      id: 'fldReviewCircle001',
      name: 'Circle',
      type: 'formula',
      options: { formula: '{fldReviewStars0001} + 1', isValid: true },
    },
  ],
};

const summarizeIssues = ({ issues }: IImportAirtableVo) =>
  issues.map(({ code, tableName, fieldName }) => `${code} ${tableName}.${fieldName}`).sort();

const issuesOfLostStars = [
  'fieldDegraded Movies.Total score of high stars',
  'fieldSkipped Movies.Best stars',
  'fieldSkipped Movies.Stars',
  'fieldSkipped Movies.Total of high stars',
  'fieldSkipped Movies.Verdict',
  'fieldSkipped Reviews.Best stars of the movie',
  'fieldSkipped Reviews.Stars',
];

describe('Airtable import of fields that read a formula (e2e)', () => {
  let app: INestApplication;
  const importedBaseIds: string[] = [];

  const importTables = async (tables: IAirtableTable[]): Promise<IImportAirtableVo> => {
    vi.spyOn(AirtableApiClient.prototype, 'getBaseSchema').mockResolvedValue(tables);
    const imported = await runWithTestUser(app.get<ClsService<IClsStore>>(ClsService), () =>
      app.get(AirtableImportService).importBase({
        accessToken: 'patNeverUsed',
        airtableBaseId: 'appFormulaLookup01',
        spaceId: globalThis.testConfig.spaceId,
        baseName: 'Imported formula lookups',
        importViewConfig: true,
        shareLink: 'https://airtable.com/appFormulaLookup01/shrNeverUsed',
      })
    );
    importedBaseIds.push(imported.base.id);
    return imported;
  };

  const importedCells = async (
    imported: IImportAirtableVo,
    airtableTableId: string,
    airtableFieldIds: string[]
  ) => {
    const { records } = await getRecords(imported.tableIdMap[airtableTableId], {
      fieldKeyType: FieldKeyType.Id,
    });
    return records.map(({ fields }) =>
      airtableFieldIds.map((id) => fields[imported.fieldIdMap[id]])
    );
  };

  beforeAll(async () => {
    app = (await initApp()).app;
    vi.spyOn(AirtableApiClient.prototype, 'listRecords').mockImplementation(
      async function* (_airtableBaseId, tableId) {
        yield recordsByTable[tableId];
      }
    );
    vi.spyOn(AirtableShareClient.prototype, 'resolveShare').mockResolvedValue(undefined as never);
    vi.spyOn(AirtableShareClient.prototype, 'assertBaseMatch').mockReturnValue(undefined);
    vi.spyOn(AirtableShareClient.prototype, 'fetchApplicationModel').mockResolvedValue(
      new Map(Object.entries(rollupSources))
    );
    vi.spyOn(AirtableShareClient.prototype, 'fetchViewConfig').mockResolvedValue({
      filters: null,
      sorts: null,
      groupLevels: null,
      metadata: undefined,
    });
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    for (const baseId of importedBaseIds) await permanentDeleteBase(baseId);
    await app.close();
  });

  describe.each([
    { order: 'Movies before Reviews', tables: [movies, reviews] },
    { order: 'Reviews before Movies', tables: [reviews, movies] },
  ])('$order', ({ tables }) => {
    let imported: IImportAirtableVo;

    beforeAll(async () => {
      imported = await importTables(tables);
    });

    it('imports every field without skipping or degrading one', async () => {
      expect(imported.issues).toEqual([]);
      const fields = await getFields(imported.tableIdMap[movies.id]);
      expect(
        fields.find((field) => field.id === imported.fieldIdMap.fldMovieStars00001)
      ).toMatchObject({ name: 'Stars', type: FieldType.Formula, isLookup: true });
    });

    it('computes the lookup, the rollup and the formula that depend on a translated formula', async () => {
      const fieldIds = ['fldMovieStars00001', 'fldMovieBest000001', 'fldMovieVerdict001'];
      await vi.waitFor(async () =>
        expect(await importedCells(imported, movies.id, fieldIds)).toEqual([[[4, 2], 4, 'rated']])
      );
    });

    it('keeps rollup filters that read a translated formula', async () => {
      const fieldIds = ['fldMovieHighStars1', 'fldMovieHighScore1'];
      await vi.waitFor(async () =>
        expect(await importedCells(imported, movies.id, fieldIds)).toEqual([[4, 80]])
      );
    });

    it('computes a rollup of a rollup that reads a translated formula', async () => {
      await vi.waitFor(async () =>
        expect(await importedCells(imported, reviews.id, ['fldReviewMovieBest'])).toEqual([
          [4],
          [4],
        ])
      );
    });

    it('keeps the Airtable column order', async () => {
      const tableId = imported.tableIdMap[movies.id];
      const [view] = await getViews(tableId);
      expect((await getFields(tableId, view.id)).map((field) => field.name)).toEqual(
        movies.fields.map((field) => field.name)
      );
    });
  });

  it('drops a rollup filter only when the formula it reads cannot be created', async () => {
    const imported = await importTables([movies, reviewsWithUncreatableStars]);

    expect(summarizeIssues(imported)).toEqual(issuesOfLostStars);
    await vi.waitFor(async () =>
      expect(await importedCells(imported, movies.id, ['fldMovieHighScore1'])).toEqual([[120]])
    );
  });

  it('still creates the fields that only follow a circular reference', async () => {
    const imported = await importTables([moviesReadingFilteredScore, reviewsWithCircularStars]);

    expect(summarizeIssues(imported)).toEqual(
      [...issuesOfLostStars, 'fieldSkipped Reviews.Circle'].sort()
    );
    const fieldIds = ['fldMovieHighScore1', 'fldMovieScoreCopy1'];
    await vi.waitFor(async () =>
      expect(await importedCells(imported, movies.id, fieldIds)).toEqual([[120, 120]])
    );
  });

  it.each([
    { order: 'before', formulaFields: [upperField, labelField] },
    { order: 'after', formulaFields: [labelField, upperField] },
  ])(
    'keeps a field id written inside a string when its column comes $order',
    async ({ formulaFields }) => {
      const labels = labelsWith(formulaFields);
      const imported = await importTables([labels]);

      expect(imported.issues).toEqual([]);
      await vi.waitFor(async () =>
        expect(await importedCells(imported, labels.id, [labelField.id, upperField.id])).toEqual([
          ['{fldUpperLabel0001}', '{FLDUPPERLABEL0001}'],
          ['alpha', 'ALPHA'],
        ])
      );
    }
  );
});

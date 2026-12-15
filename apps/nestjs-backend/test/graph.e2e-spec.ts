/* eslint-disable sonarjs/no-duplicate-string */
import type { INestApplication } from '@nestjs/common';
import {
  Colors,
  FieldType,
  Relationship,
  SingleNumberDisplayType,
  type IFieldRo,
  FieldAIActionType,
  FieldKeyType,
  getRandomString,
} from '@teable/core';
import { PrismaService } from '@teable/db-main-prisma';
import type { ITableFullVo } from '@teable/openapi';
import {
  axios,
  fieldComputationRiskSchema,
  planField,
  planFieldCreate,
  planFieldConvert,
  updateRecord,
} from '@teable/openapi';
import { operationPreviewOkResponseSchema } from '@teable/v2-contract-http';
import {
  createField,
  createTable,
  deleteTable,
  permanentDeleteTable,
  initApp,
} from './utils/init-app';

describe('OpenAPI Graph (e2e)', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const baseId = globalThis.testConfig.baseId;
  let table1: ITableFullVo;
  let table2: ITableFullVo;
  // The dependency-reader plans below keep their v1-shaped counters under v2.
  // FORCE_V2_ALL is pinned off for the legacy fixtures; create-field plans are
  // v2-only after T8685 and return the dry header.
  let previousForceV2All: string | undefined;

  beforeAll(async () => {
    previousForceV2All = process.env.FORCE_V2_ALL;
    process.env.FORCE_V2_ALL = 'false';
    const appCtx = await initApp();
    app = appCtx.app;
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    if (previousForceV2All == null) {
      delete process.env.FORCE_V2_ALL;
    } else {
      process.env.FORCE_V2_ALL = previousForceV2All;
    }
    await app.close();
  });

  beforeEach(async () => {
    table1 = await createTable(baseId, {
      name: 'table1',
    });
    table2 = await createTable(baseId, {
      name: 'table2',
      records: Array.from({ length: 10 }).map(() => ({ fields: {} })),
    });
  });

  afterEach(async () => {
    await permanentDeleteTable(baseId, table1.id);
    await permanentDeleteTable(baseId, table2.id);
  });

  it('should return a v2 create field plan', async () => {
    const formulaRo: IFieldRo = {
      name: 'formula',
      type: FieldType.Formula,
      options: {
        expression: `{${table1.fields[0].id}}`,
      },
    };

    const { data: plan } = await planFieldCreate(table1.id, formulaRo);

    expect(plan).toEqual({
      estimateTime: 0,
      updateCellCount: 0,
    });
  });

  it('should return a v2 lookup field plan', async () => {
    const linkFieldRo: IFieldRo = {
      type: FieldType.Link,
      options: {
        relationship: Relationship.ManyMany,
        foreignTableId: table2.id,
      },
    };

    const linkField = await createField(table1.id, linkFieldRo);

    const lookupFieldRo: IFieldRo = {
      isLookup: true,
      type: FieldType.SingleLineText,
      lookupOptions: {
        foreignTableId: table2.id,
        linkFieldId: linkField.id,
        lookupFieldId: table2.fields[0].id,
      },
    };

    const { data: plan } = await planFieldCreate(table1.id, lookupFieldRo);

    // Create-field plans are v2-only after T8685 and return the dry header.
    expect(plan).toEqual({
      estimateTime: 0,
      updateCellCount: 0,
    });
  });

  it('should plan an empty simple field with no reference', async () => {
    const numberField = table1.fields[1];

    const { data: plan } = await planField(table1.id, numberField.id);

    expect(plan).toMatchObject({
      updateCellCount: 3,
    });

    expect(plan.graph?.nodes).toHaveLength(1);
    expect(plan.graph?.edges).toHaveLength(0);
    expect(plan.graph?.combos).toHaveLength(1);
  });

  it('should plan simple field with ManyOne link', async () => {
    const textField = table1.fields[0];
    const linkFieldRo = {
      type: FieldType.Link,
      options: {
        relationship: Relationship.ManyOne,
        foreignTableId: table1.id,
      },
    };
    const linkField = await createField(table2.id, linkFieldRo);

    await updateRecord(table2.id, table2.records[0].id, {
      record: {
        fields: {
          [linkField.id]: { id: table1.records[0].id },
        },
      },
      fieldKeyType: FieldKeyType.Id,
    });

    const { data: plan } = await planField(table1.id, textField.id);

    expect(plan.updateCellCount).toEqual(4);

    expect(plan.graph?.nodes).toHaveLength(2);
    expect(plan.graph?.edges).toHaveLength(1);
    expect(plan.graph?.combos).toHaveLength(2);
  });

  it('should plan simple field with OneMany link', async () => {
    const textField = table1.fields[0];
    const linkFieldRo = {
      type: FieldType.Link,
      options: {
        relationship: Relationship.OneMany,
        foreignTableId: table1.id,
      },
    };
    const linkField = await createField(table2.id, linkFieldRo);

    await updateRecord(table2.id, table2.records[0].id, {
      record: {
        fields: {
          [linkField.id]: [{ id: table1.records[0].id }, { id: table1.records[1].id }],
        },
      },
      fieldKeyType: FieldKeyType.Id,
    });

    const { data: plan } = await planField(table1.id, textField.id);

    expect(plan.updateCellCount).toEqual(4);

    expect(plan.graph?.nodes).toHaveLength(2);
    expect(plan.graph?.edges).toHaveLength(1);
    expect(plan.graph?.combos).toHaveLength(2);
  });

  it('should plan formula with more reference field', async () => {
    const textField = table1.fields[0];
    const numberField = table1.fields[1];

    const formulaRo: IFieldRo = {
      type: FieldType.Formula,
      options: {
        expression: `{${textField.id}} & {${numberField.id}}`,
      },
    };

    const formulaField = await createField(table1.id, formulaRo);

    const { data: plan } = await planField(table1.id, formulaField.id);

    expect(plan).toMatchObject({
      updateCellCount: 9,
    });
    expect(plan.graph?.nodes).toHaveLength(3);
    expect(plan.graph?.edges).toHaveLength(2);
    expect(plan.graph?.combos).toHaveLength(1);
  });

  // The v2 convert dry run only serves v2-routed requests; the other specs in
  // this file pin FORCE_V2_ALL off, so the v2 dry-run specs opt back in
  // explicitly. See field-open-api.controller.ts planFieldConvert.
  const withForceV2All = async (fn: () => Promise<void>) => {
    const previous = process.env.FORCE_V2_ALL;
    process.env.FORCE_V2_ALL = 'true';
    try {
      await fn();
    } finally {
      if (previous == null) {
        delete process.env.FORCE_V2_ALL;
      } else {
        process.env.FORCE_V2_ALL = previous;
      }
    }
  };

  it('warns about a new correlated formula key only after the table is large', async () => {
    await withForceV2All(async () => {
      const label = table1.fields[0];
      const key = await createField(table1.id, {
        name: 'Computed key',
        type: FieldType.Formula,
        options: { expression: `{${label.id}}` },
      });
      const lookup = {
        name: 'Matched records',
        type: FieldType.SingleLineText as const,
        isLookup: true,
        isConditionalLookup: true,
        lookupOptions: {
          foreignTableId: table1.id,
          lookupFieldId: label.id,
          filter: {
            conjunction: 'and' as const,
            filterSet: [
              {
                fieldId: label.id,
                operator: 'is' as const,
                value: { type: 'field' as const, fieldId: key.id },
              },
            ],
          },
          limit: 1,
        },
      };
      const simpleLookup = {
        ...lookup,
        lookupOptions: {
          ...lookup.lookupOptions,
          filter: {
            conjunction: 'and' as const,
            filterSet: [{ fieldId: label.id, operator: 'isNotEmpty' as const, value: null }],
          },
        },
      };
      const existing = await createField(table1.id, simpleLookup);
      const rollupOptions = {
        expression: 'countall({values})' as const,
        foreignTableId: table1.id,
        lookupFieldId: label.id,
        filter: simpleLookup.lookupOptions.filter,
      };
      const riskyRollupOptions = { ...rollupOptions, filter: lookup.lookupOptions.filter };
      const rollup = await createField(table1.id, {
        name: 'Matched count',
        type: FieldType.ConditionalRollup,
        options: rollupOptions,
      });
      const riskyRollup = await createField(table1.id, {
        name: 'Matched key count',
        type: FieldType.ConditionalRollup,
        options: riskyRollupOptions,
      });
      expect((await planFieldCreate(table1.id, lookup)).data.computationRisk).toBeUndefined();

      const physical = table1.dbTableName
        .split('.')
        .map((part) => `"${part.replaceAll('"', '""')}"`)
        .join('.');
      await prisma.$executeRawUnsafe(`
        INSERT INTO ${physical} ("__id", "__auto_number", "__version", "__created_time", "__created_by")
        SELECT 'rec' || lpad(i::text, 16, '0'), i, 1, now(), 'system'
        FROM generate_series(1000, 2099) i
      `);
      await prisma.$executeRawUnsafe(`ANALYZE ${physical}`);
      const plan = (await planFieldCreate(table1.id, lookup)).data;
      // PostgreSQL can refresh its live tuple estimate between independent plan requests.
      const expectLargeTableRisk = (risk: typeof plan.computationRisk) => {
        expect(risk?.rowCount).toBeGreaterThanOrEqual(1100);
        expect(risk?.reasons).toEqual(expect.arrayContaining(['largeSelfLookup', 'formulaKey']));
        expect(risk?.strategy).toMatch(/^(bounded|standard)$/);
        return { reasons: risk!.reasons, strategy: risk!.strategy };
      };
      const lookupRisk = expectLargeTableRisk(plan.computationRisk);
      const partial = (
        await planFieldConvert(table1.id, rollup.id, {
          type: FieldType.ConditionalRollup,
          options: {
            expression: 'countall({values})',
            filter: lookup.lookupOptions.filter,
          },
        })
      ).data;
      const rollupRisk = expectLargeTableRisk(partial.computationRisk);
      for (const options of [
        { formatting: { type: 'decimal', precision: 3 } },
        {
          showAs: {
            type: SingleNumberDisplayType.Bar,
            color: Colors.YellowBright,
            showValue: true,
            maxValue: 100,
          },
        },
      ] as const) {
        const risky = await planFieldConvert(table1.id, riskyRollup.id, {
          type: FieldType.ConditionalRollup,
          options: { ...riskyRollupOptions, ...options },
        });
        expect(expectLargeTableRisk(risky.data.computationRisk)).toEqual(rollupRisk);
        const safe = await planFieldConvert(table1.id, rollup.id, {
          type: FieldType.ConditionalRollup,
          options: { ...rollupOptions, ...options },
        });
        expect(safe.data).toEqual({ skip: true });
      }
      expect((await planFieldCreate(table1.id, simpleLookup)).data.computationRisk).toBeUndefined();
      const converted = await planFieldConvert(table1.id, existing.id, lookup);
      expect(expectLargeTableRisk(converted.data.computationRisk)).toEqual(lookupRisk);
      const preview = await axios.post('/v2/operations/preview', {
        operation: 'field.convert',
        input: {
          inputFormat: 'field-openapi',
          baseId,
          tableId: table1.id,
          fieldId: existing.id,
          field: lookup,
        },
        options: { detail: 'full' },
      });
      const { hostChecks, effects } = operationPreviewOkResponseSchema.parse(preview.data).data;
      const risk = fieldComputationRiskSchema.parse(hostChecks?.computationRisk);
      expect(expectLargeTableRisk(risk)).toEqual(lookupRisk);
      expect(effects).toContainEqual(expect.objectContaining({ kind: 'record.rewrite' }));
      expect(
        (
          await planFieldConvert(table1.id, existing.id, {
            ...simpleLookup,
            name: 'Renamed without changing calculation',
          })
        ).data
      ).toEqual({ skip: true });
    });
  });

  it('should skip the v2 convert dry run when only AI config or display options change', async () => {
    await withForceV2All(async () => {
      const aiField = await createField(table1.id, {
        name: 'AI Reply',
        type: FieldType.LongText,
        options: {
          showAs: { type: 'markdown' },
        },
        aiConfig: {
          type: FieldAIActionType.Customization,
          modelKey: 'old-model',
          prompt: 'Write a concise reply.',
        },
      });

      const { data: plan } = await planFieldConvert(table1.id, aiField.id, {
        type: FieldType.LongText,
        options: {
          showAs: { type: 'markdown' },
        },
        aiConfig: {
          type: FieldAIActionType.Customization,
          modelKey: 'new-model',
          prompt: 'Write a concise reply.',
        },
      });

      expect(plan).toEqual({ skip: true });
    });
  });

  it('should count affected cells in the v2 convert dry run for a type conversion', async () => {
    await withForceV2All(async () => {
      const textField = table1.fields[0];
      await updateRecord(table1.id, table1.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: {
          fields: {
            [textField.id]: 'hello',
          },
        },
      });

      const longTextField = await createField(table1.id, {
        name: 'Notes',
        type: FieldType.LongText,
      });
      await updateRecord(table1.id, table1.records[0].id, {
        fieldKeyType: FieldKeyType.Id,
        record: {
          fields: {
            [longTextField.id]: 'some notes',
          },
        },
      });

      const { data: plan } = await planFieldConvert(table1.id, longTextField.id, {
        type: FieldType.SingleLineText,
      });

      expect(plan.skip).toBeUndefined();
      expect(plan.updateCellCount).toEqual(1);
      expect(plan.linkFieldCount).toEqual(0);
    });
  });
});

import type { DotTeaFieldInput, DotTeaTableInput, NormalizedDotTeaField } from '@teable/v2-core';
import { expect, it } from 'vitest';
import { normalizeImportedFieldDependencies } from './normalizeImportedConditions';

it('propagates a disconnected filter across longer table chains with linear field access', () => {
  for (const depth of [16, 64, 256]) {
    let reads = 0;
    const tables: DotTeaTableInput[] = [];
    const fields: NormalizedDotTeaField[][] = [];
    for (let i = depth; i >= 0; i--) {
      const id = `fld${i}`;
      const type = i === 0 ? 'number' : 'conditionalRollup';
      const raw: DotTeaFieldInput = {
        get id() {
          reads++;
          return id;
        },
        type,
        name: id,
        cellValueType: 'number',
      };
      tables.push({ name: `Level ${i}`, id: `tbl${i}`, fields: [raw] });
      fields.push([
        i === 0
          ? { id, name: id, type: 'singleLineText' }
          : {
              id,
              name: id,
              type,
              config: {
                foreignTableId: `tbl${i - 1}`,
                condition: {
                  filter: {
                    conjunction: 'and',
                    filterSet: [{ fieldId: `fld${i - 1}`, operator: 'isGreater', value: 0 }],
                  },
                },
              },
            },
      ]);
    }
    normalizeImportedFieldDependencies(tables, fields);
    expect(fields.every(([field]) => field.type === 'singleLineText')).toBe(true);
    expect(reads).toBeLessThanOrEqual(6 * (depth + 1));
    console.info('T8823_CHAIN', { depth, reads });
  }
});

it.each(['formula', 'alternating'] as const)(
  'preserves cached outputs down a %s chain with linear visits',
  (shape) => {
    for (const depth of [16, 64, 256]) {
      let reads = 0;
      const raw: DotTeaFieldInput[] = [];
      const fields: NormalizedDotTeaField[] = [];
      for (let i = depth; i >= 0; i--) {
        const id = `fldA_${i}`;
        const prev = `fldA_${i - 1}`;
        const type =
          i === 0
            ? 'number'
            : shape === 'alternating' && i % 2 === 0
              ? 'conditionalRollup'
              : 'formula';
        raw.push({
          get id() {
            reads++;
            return id;
          },
          name: id,
          type,
          cellValueType: 'number',
        });
        const field = { id, name: id, type };
        fields.push(
          i === 0
            ? { ...field, type: 'singleLineText' }
            : type === 'formula'
              ? { ...field, options: { expression: `{${prev}} + 1` } }
              : {
                  ...field,
                  config: {
                    foreignTableId: 'tblChain',
                    condition: {
                      filter: {
                        conjunction: 'and',
                        filterSet: [{ fieldId: prev, operator: 'isGreater', value: 0 }],
                      },
                    },
                  },
                }
        );
      }
      // A quoted source id is data and must stay out of the dependency graph.
      raw.push({ id: 'fldLiteral', name: 'Literal', type: 'formula', cellValueType: 'string' });
      fields.push({
        id: 'fldLiteral',
        name: 'Literal',
        type: 'formula',
        options: { expression: '"{fldA_0}"' },
      });
      normalizeImportedFieldDependencies(
        [{ id: 'tblChain', name: 'Chain', fields: raw }],
        [fields]
      );
      expect(fields.slice(0, -1).every((field) => field.type === 'singleLineText')).toBe(true);
      expect(fields.at(-1)?.type).toBe('formula');
      expect(reads).toBeLessThanOrEqual(6 * (depth + 1));
      console.info('T8824_CHAIN', { shape, depth, reads });
    }
  }
);

it.each([
  ['lookup', false],
  ['conditionalLookup', false],
  ['lookup', true],
  ['conditionalLookup', true],
] as const)(
  'Y7288 propagates retyped upstream formulas across cross-table %s (reversed: %s)',
  (bridgeType, reversed) => {
    const rawA: DotTeaFieldInput[] = [
      { id: 'fldA_src', name: 'Score', type: 'singleLineText', cellValueType: 'string' },
      {
        id: 'fldA_f1',
        name: 'F1',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
    ];
    const fieldsA: NormalizedDotTeaField[] = [
      { id: 'fldA_src', name: 'Score', type: 'singleLineText' },
      {
        id: 'fldA_f1',
        name: 'F1',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
        options: {
          expression: '{fldA_src} + 1.5',
          formatting: { type: 'decimal', precision: 2 },
          showAs: { type: 'bar', color: 'blue' },
        },
      },
    ];
    const rawB: DotTeaFieldInput[] = [
      { id: 'fldB_link', name: 'Ref', type: 'link' },
      {
        id: 'fldB_lookup',
        name: 'LookupF1',
        type: 'number',
        cellValueType: 'number',
        isLookup: true,
        ...(bridgeType === 'conditionalLookup'
          ? { isConditionalLookup: true, isMultipleCellValue: true }
          : { isMultipleCellValue: false }),
      },
      {
        id: 'fldB_f2',
        name: 'F2',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
    ];
    const fieldsB: NormalizedDotTeaField[] = [
      {
        id: 'fldB_link',
        name: 'Ref',
        type: 'link',
        options: {
          relationship: 'manyOne',
          foreignTableId: 'tblA',
          lookupFieldId: 'fldA_src',
          isOneWay: true,
        },
      },
      bridgeType === 'conditionalLookup'
        ? {
            id: 'fldB_lookup',
            name: 'LookupF1',
            type: 'conditionalLookup',
            isMultipleCellValue: true,
            options: {
              foreignTableId: 'tblA',
              lookupFieldId: 'fldA_f1',
              condition: {
                filter: {
                  conjunction: 'and',
                  filterSet: [{ fieldId: 'fldA_src', operator: 'isNotEmpty', value: null }],
                },
              },
            },
          }
        : {
            id: 'fldB_lookup',
            name: 'LookupF1',
            type: 'lookup',
            isMultipleCellValue: false,
            options: {
              foreignTableId: 'tblA',
              linkFieldId: 'fldB_link',
              lookupFieldId: 'fldA_f1',
            },
          },
      {
        id: 'fldB_f2',
        name: 'F2',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
        options: {
          expression: '{fldB_lookup} + 2.5',
          formatting: { type: 'decimal', precision: 2 },
          showAs: { type: 'bar', color: 'green' },
        },
      },
    ];
    const tables: DotTeaTableInput[] = reversed
      ? [
          { id: 'tblB', name: 'TableB', fields: rawB },
          { id: 'tblA', name: 'TableA', fields: rawA },
        ]
      : [
          { id: 'tblA', name: 'TableA', fields: rawA },
          { id: 'tblB', name: 'TableB', fields: rawB },
        ];
    const normalized = reversed ? [fieldsB, fieldsA] : [fieldsA, fieldsB];
    normalizeImportedFieldDependencies(tables, normalized);

    const f1 = fieldsA[1];
    const bridge = fieldsB[1];
    const f2 = fieldsB[2];
    expect(f1.type).toBe('formula');
    expect(f1.cellValueType).toBe('string');
    expect(f1.options?.formatting).toBeUndefined();
    expect(f1.options?.showAs).toBeUndefined();

    expect(bridge.type).toBe(bridgeType);
    expect('cellValueType' in bridge).toBe(false);

    expect(f2.type).toBe('formula');
    expect(f2.cellValueType).toBe('string');
    expect(f2.options?.formatting).toBeUndefined();
    expect(f2.options?.showAs).toBeUndefined();
  }
);

it('propagates retyped legacy formulas across chained multi-table lookups in reverse table order', () => {
  const rawA: DotTeaFieldInput[] = [
    { id: 'fldA_src', name: 'Score', type: 'singleLineText', cellValueType: 'string' },
    {
      id: 'fldA_f1',
      name: 'F1',
      type: 'formula',
      cellValueType: 'number',
      isMultipleCellValue: false,
    },
  ];
  const fieldsA: NormalizedDotTeaField[] = [
    { id: 'fldA_src', name: 'Score', type: 'singleLineText' },
    {
      id: 'fldA_f1',
      name: 'F1',
      type: 'formula',
      cellValueType: 'number',
      isMultipleCellValue: false,
      options: { expression: '{fldA_src} + 1' },
    },
  ];
  const rawB: DotTeaFieldInput[] = [
    { id: 'fldB_link', name: 'RefA', type: 'link' },
    {
      id: 'fldB_lookup',
      name: 'LookupA',
      type: 'number',
      cellValueType: 'number',
      isLookup: true,
      isMultipleCellValue: false,
    },
  ];
  const fieldsB: NormalizedDotTeaField[] = [
    {
      id: 'fldB_link',
      name: 'RefA',
      type: 'link',
      options: {
        relationship: 'manyOne',
        foreignTableId: 'tblA',
        lookupFieldId: 'fldA_src',
        isOneWay: true,
      },
    },
    {
      id: 'fldB_lookup',
      name: 'LookupA',
      type: 'lookup',
      isMultipleCellValue: false,
      options: { foreignTableId: 'tblA', linkFieldId: 'fldB_link', lookupFieldId: 'fldA_f1' },
    },
  ];
  const rawC: DotTeaFieldInput[] = [
    { id: 'fldC_link', name: 'RefB', type: 'link' },
    {
      id: 'fldC_lookup',
      name: 'LookupB',
      type: 'number',
      cellValueType: 'number',
      isLookup: true,
      isMultipleCellValue: false,
    },
    {
      id: 'fldC_f3',
      name: 'F3',
      type: 'formula',
      cellValueType: 'number',
      isMultipleCellValue: false,
    },
  ];
  const fieldsC: NormalizedDotTeaField[] = [
    {
      id: 'fldC_link',
      name: 'RefB',
      type: 'link',
      options: {
        relationship: 'manyOne',
        foreignTableId: 'tblB',
        lookupFieldId: 'fldB_link',
        isOneWay: true,
      },
    },
    {
      id: 'fldC_lookup',
      name: 'LookupB',
      type: 'lookup',
      isMultipleCellValue: false,
      options: { foreignTableId: 'tblB', linkFieldId: 'fldC_link', lookupFieldId: 'fldB_lookup' },
    },
    {
      id: 'fldC_f3',
      name: 'F3',
      type: 'formula',
      cellValueType: 'number',
      isMultipleCellValue: false,
      options: { expression: '{fldC_lookup} + 2', formatting: { type: 'decimal', precision: 1 } },
    },
  ];
  normalizeImportedFieldDependencies(
    [
      { id: 'tblC', name: 'TableC', fields: rawC },
      { id: 'tblB', name: 'TableB', fields: rawB },
      { id: 'tblA', name: 'TableA', fields: rawA },
    ],
    [fieldsC, fieldsB, fieldsA]
  );

  expect(fieldsA[1].cellValueType).toBe('string');
  expect(fieldsC[2].type).toBe('formula');
  expect(fieldsC[2].cellValueType).toBe('string');
  expect(fieldsC[2].options?.formatting).toBeUndefined();
});

it.each([
  ['rollup', false],
  ['conditionalRollup', false],
  ['rollup', true],
  ['conditionalRollup', true],
] as const)(
  'propagates retyped upstream formulas across cross-table %s array_unique bridges (reversed: %s)',
  (bridgeType, reversed) => {
    const rawA: DotTeaFieldInput[] = [
      { id: 'fldA_src', name: 'Score', type: 'singleLineText', cellValueType: 'string' },
      {
        id: 'fldA_f1',
        name: 'F1',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
    ];
    const fieldsA: NormalizedDotTeaField[] = [
      { id: 'fldA_src', name: 'Score', type: 'singleLineText' },
      {
        id: 'fldA_f1',
        name: 'F1',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
        options: {
          expression: '{fldA_src} + 1.5',
          formatting: { type: 'decimal', precision: 2 },
          showAs: { type: 'bar', color: 'blue' },
        },
      },
    ];
    const rawB: DotTeaFieldInput[] = [
      { id: 'fldB_link', name: 'Ref', type: 'link' },
      {
        id: 'fldB_rollup',
        name: 'RollupF1',
        type: bridgeType,
        cellValueType: 'number',
        isMultipleCellValue: true,
      },
      {
        id: 'fldB_f2',
        name: 'F2',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
    ];
    const fieldsB: NormalizedDotTeaField[] = [
      {
        id: 'fldB_link',
        name: 'Ref',
        type: 'link',
        options: {
          relationship: 'manyOne',
          foreignTableId: 'tblA',
          lookupFieldId: 'fldA_src',
          isOneWay: true,
        },
      },
      bridgeType === 'conditionalRollup'
        ? {
            id: 'fldB_rollup',
            name: 'RollupF1',
            type: 'conditionalRollup',
            cellValueType: 'number',
            isMultipleCellValue: true,
            options: {
              expression: 'array_unique({values})',
              formatting: { type: 'decimal', precision: 2 },
              showAs: { type: 'bar', color: 'red' },
            },
            config: {
              foreignTableId: 'tblA',
              lookupFieldId: 'fldA_f1',
              condition: {
                filter: {
                  conjunction: 'and',
                  filterSet: [{ fieldId: 'fldA_src', operator: 'isNotEmpty', value: null }],
                },
              },
            },
          }
        : {
            id: 'fldB_rollup',
            name: 'RollupF1',
            type: 'rollup',
            cellValueType: 'number',
            isMultipleCellValue: true,
            options: {
              expression: 'array_unique({values})',
              formatting: { type: 'decimal', precision: 2 },
              showAs: { type: 'bar', color: 'red' },
            },
            config: {
              foreignTableId: 'tblA',
              linkFieldId: 'fldB_link',
              lookupFieldId: 'fldA_f1',
            },
          },
      {
        id: 'fldB_f2',
        name: 'F2',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
        options: {
          expression: '{fldB_rollup} + 2.5',
          formatting: { type: 'decimal', precision: 2 },
          showAs: { type: 'bar', color: 'green' },
        },
      },
    ];
    const tables: DotTeaTableInput[] = reversed
      ? [
          { id: 'tblB', name: 'TableB', fields: rawB },
          { id: 'tblA', name: 'TableA', fields: rawA },
        ]
      : [
          { id: 'tblA', name: 'TableA', fields: rawA },
          { id: 'tblB', name: 'TableB', fields: rawB },
        ];
    const normalized = reversed ? [fieldsB, fieldsA] : [fieldsA, fieldsB];
    normalizeImportedFieldDependencies(tables, normalized);

    const f1 = fieldsA[1];
    const rollup = fieldsB[1];
    const f2 = fieldsB[2];
    expect(f1.type).toBe('formula');
    expect(f1.cellValueType).toBe('string');

    expect(rollup.type).toBe(bridgeType);
    expect(rollup.cellValueType).toBe('string');
    expect(rollup.isMultipleCellValue).toBe(true);
    expect(rollup.options?.formatting).toBeUndefined();
    expect(rollup.options?.showAs).toBeUndefined();

    expect(f2.type).toBe('formula');
    expect(f2.cellValueType).toBe('string');
    expect(f2.options?.formatting).toBeUndefined();
    expect(f2.options?.showAs).toBeUndefined();
  }
);

it.each(['rollup', 'conditionalRollup'] as const)(
  'degrades incompatible numeric %s and its downstream formula when upstream formula retypes to string',
  (bridgeType) => {
    const rawA: DotTeaFieldInput[] = [
      { id: 'fldA_src', name: 'Score', type: 'singleLineText', cellValueType: 'string' },
      {
        id: 'fldA_f1',
        name: 'F1',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
    ];
    const fieldsA: NormalizedDotTeaField[] = [
      { id: 'fldA_src', name: 'Score', type: 'singleLineText' },
      {
        id: 'fldA_f1',
        name: 'F1',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
        options: { expression: '{fldA_src} + 1.5' },
      },
    ];
    const rawB: DotTeaFieldInput[] = [
      { id: 'fldB_link', name: 'Ref', type: 'link' },
      {
        id: 'fldB_rollup',
        name: 'SumF1',
        type: bridgeType,
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
      {
        id: 'fldB_f2',
        name: 'F2',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
    ];
    const fieldsB: NormalizedDotTeaField[] = [
      {
        id: 'fldB_link',
        name: 'Ref',
        type: 'link',
        options: {
          relationship: 'manyOne',
          foreignTableId: 'tblA',
          lookupFieldId: 'fldA_src',
          isOneWay: true,
        },
      },
      bridgeType === 'conditionalRollup'
        ? {
            id: 'fldB_rollup',
            name: 'SumF1',
            type: 'conditionalRollup',
            cellValueType: 'number',
            isMultipleCellValue: false,
            options: { expression: 'sum({values})' },
            config: {
              foreignTableId: 'tblA',
              lookupFieldId: 'fldA_f1',
              condition: {
                filter: {
                  conjunction: 'and',
                  filterSet: [{ fieldId: 'fldA_src', operator: 'isNotEmpty', value: null }],
                },
              },
            },
          }
        : {
            id: 'fldB_rollup',
            name: 'SumF1',
            type: 'rollup',
            cellValueType: 'number',
            isMultipleCellValue: false,
            options: { expression: 'sum({values})' },
            config: { foreignTableId: 'tblA', linkFieldId: 'fldB_link', lookupFieldId: 'fldA_f1' },
          },
      {
        id: 'fldB_f2',
        name: 'F2',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
        options: { expression: '{fldB_rollup} + 2' },
      },
    ];
    normalizeImportedFieldDependencies(
      [
        { id: 'tblB', name: 'TableB', fields: rawB },
        { id: 'tblA', name: 'TableA', fields: rawA },
      ],
      [fieldsB, fieldsA]
    );

    expect(fieldsA[1].type).toBe('formula');
    expect(fieldsA[1].cellValueType).toBe('string');
    expect(fieldsB[1].type).toBe('singleLineText');
    expect(fieldsB[2].type).toBe('singleLineText');
  }
);

it('converges condition filters to singleLineText when referencing retyped formula or lookup fields', () => {
  const rawA: DotTeaFieldInput[] = [
    { id: 'fldA_src', name: 'Score', type: 'singleLineText', cellValueType: 'string' },
    {
      id: 'fldA_f1',
      name: 'F1',
      type: 'formula',
      cellValueType: 'number',
      isMultipleCellValue: false,
    },
  ];
  const fieldsA: NormalizedDotTeaField[] = [
    { id: 'fldA_src', name: 'Score', type: 'singleLineText' },
    {
      id: 'fldA_f1',
      name: 'F1',
      type: 'formula',
      cellValueType: 'number',
      isMultipleCellValue: false,
      options: { expression: '{fldA_src} + 1.5' },
    },
  ];
  const rawB: DotTeaFieldInput[] = [
    { id: 'fldB_link', name: 'RefA', type: 'link' },
    {
      id: 'fldB_lookup',
      name: 'LookupF1',
      type: 'number',
      cellValueType: 'number',
      isLookup: true,
      isMultipleCellValue: false,
    },
    {
      id: 'fldB_condLookup',
      name: 'CondOnFormula',
      type: 'number',
      cellValueType: 'number',
      isLookup: true,
      isConditionalLookup: true,
      isMultipleCellValue: true,
    },
    {
      id: 'fldB_condRollup',
      name: 'CondRollupOnLookup',
      type: 'conditionalRollup',
      cellValueType: 'number',
      isMultipleCellValue: false,
    },
    {
      id: 'fldB_f2',
      name: 'F2',
      type: 'formula',
      cellValueType: 'number',
      isMultipleCellValue: false,
    },
  ];
  const fieldsB: NormalizedDotTeaField[] = [
    {
      id: 'fldB_link',
      name: 'RefA',
      type: 'link',
      options: {
        relationship: 'manyOne',
        foreignTableId: 'tblA',
        lookupFieldId: 'fldA_src',
        isOneWay: true,
      },
    },
    {
      id: 'fldB_lookup',
      name: 'LookupF1',
      type: 'lookup',
      isMultipleCellValue: false,
      options: { foreignTableId: 'tblA', linkFieldId: 'fldB_link', lookupFieldId: 'fldA_f1' },
    },
    {
      id: 'fldB_condLookup',
      name: 'CondOnFormula',
      type: 'conditionalLookup',
      isMultipleCellValue: true,
      options: {
        foreignTableId: 'tblA',
        lookupFieldId: 'fldA_src',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldA_f1', operator: 'isGreater', value: 10 }],
          },
        },
      },
    },
    {
      id: 'fldB_condRollup',
      name: 'CondRollupOnLookup',
      type: 'conditionalRollup',
      cellValueType: 'number',
      isMultipleCellValue: false,
      options: { expression: 'sum({values})' },
      config: {
        foreignTableId: 'tblB',
        lookupFieldId: 'fldB_lookup',
        condition: {
          filter: {
            conjunction: 'and',
            filterSet: [{ fieldId: 'fldB_lookup', operator: 'isGreater', value: 10 }],
          },
        },
      },
    },
    {
      id: 'fldB_f2',
      name: 'F2',
      type: 'formula',
      cellValueType: 'number',
      isMultipleCellValue: false,
      options: { expression: '{fldB_condLookup} + 2' },
    },
  ];
  normalizeImportedFieldDependencies(
    [
      { id: 'tblB', name: 'TableB', fields: rawB },
      { id: 'tblA', name: 'TableA', fields: rawA },
    ],
    [fieldsB, fieldsA]
  );

  expect(fieldsA[1].type).toBe('formula');
  expect(fieldsA[1].cellValueType).toBe('string');
  expect(fieldsB[1].type).toBe('lookup');
  expect('cellValueType' in fieldsB[1]).toBe(false);
  expect(fieldsB[2].type).toBe('singleLineText');
  expect(fieldsB[3].type).toBe('singleLineText');
  expect(fieldsB[4].type).toBe('singleLineText');
});

it.each([false, true])(
  'compares field operands after legacy type inference (consumer first: %s)',
  (consumerFirst) => {
    const source: DotTeaTableInput = {
      name: 'Source',
      id: 'tblSource',
      fields: [
        { name: 'Archived number', id: 'fldLeft', type: 'number', cellValueType: 'number' },
        { name: 'Label', id: 'fldLabel', type: 'singleLineText', cellValueType: 'string' },
      ],
    };
    const sourceFields: NormalizedDotTeaField[] = [
      { name: 'Archived number', id: 'fldLeft', type: 'singleLineText' },
      { name: 'Label', id: 'fldLabel', type: 'singleLineText' },
    ];
    const consumerFields: NormalizedDotTeaField[] = [
      { name: 'Text', id: 'fldText', type: 'singleLineText' },
      { name: 'Fixed', id: 'fldFixed', type: 'number', cellValueType: 'number' },
      {
        name: 'Formula',
        id: 'fldFormula',
        type: 'formula',
        cellValueType: 'number',
        options: { expression: '{fldText} + 1' },
      },
    ];
    const raw: DotTeaFieldInput[] = [
      { name: 'Text', id: 'fldText', type: 'singleLineText', cellValueType: 'string' },
      { name: 'Fixed', id: 'fldFixed', type: 'number', cellValueType: 'number' },
      { name: 'Formula', id: 'fldFormula', type: 'formula', cellValueType: 'number' },
    ];
    for (const rhs of ['countfldFixed', 'fldFormula', 'fldFixed']) {
      const filter = {
        conjunction: 'and',
        filterSet: [{ fieldId: 'fldLeft', operator: 'is', value: { type: 'field', fieldId: rhs } }],
      };
      const config = {
        foreignTableId: 'tblSource',
        lookupFieldId: 'fldLabel',
        condition: { filter },
      };
      raw.push(
        {
          id: `lookup${rhs}`,
          name: 'Lookup',
          type: 'singleLineText',
          isConditionalLookup: true,
          isLookup: true,
        },
        { id: `count${rhs}`, name: 'Count', type: 'conditionalRollup', cellValueType: 'number' }
      );
      consumerFields.push(
        { id: `lookup${rhs}`, name: 'Lookup', type: 'conditionalLookup', options: config },
        {
          id: `count${rhs}`,
          name: 'Count',
          type: 'conditionalRollup',
          options: { expression: 'countall({values})' },
          config,
        }
      );
    }
    const consumer = { name: 'Consumer', id: 'tblConsumer', fields: raw };
    normalizeImportedFieldDependencies(
      consumerFirst ? [consumer, source] : [source, consumer],
      consumerFirst ? [consumerFields, sourceFields] : [sourceFields, consumerFields]
    );
    expect(consumerFields[2]).toMatchObject({ type: 'formula', cellValueType: 'string' });
    expect(consumerFields.slice(3).map((field) => field.type)).toEqual([
      'conditionalLookup',
      'conditionalRollup',
      'conditionalLookup',
      'conditionalRollup',
      'singleLineText',
      'singleLineText',
    ]);
  }
);

it.each(['rollup', 'conditionalRollup'] as const)(
  'propagates %s array_unique and degrades %s sum when targeting a legacy flattened text column directly',
  (bridgeType) => {
    const rawA: DotTeaFieldInput[] = [
      { id: 'fldA_flat', name: 'Price', type: 'singleLineText', cellValueType: 'string' },
    ];
    const fieldsA: NormalizedDotTeaField[] = [
      { id: 'fldA_flat', name: 'Price', type: 'singleLineText' },
    ];
    const makeConfig = () =>
      bridgeType === 'conditionalRollup'
        ? {
            foreignTableId: 'tblA',
            lookupFieldId: 'fldA_flat',
            condition: {
              filter: {
                conjunction: 'and',
                filterSet: [{ fieldId: 'fldA_flat', operator: 'isNotEmpty', value: null }],
              },
            },
          }
        : { foreignTableId: 'tblA', linkFieldId: 'fldB_link', lookupFieldId: 'fldA_flat' };

    const rawB: DotTeaFieldInput[] = [
      { id: 'fldB_link', name: 'Ref', type: 'link' },
      {
        id: 'fldB_uniq',
        name: 'Unique',
        type: bridgeType,
        cellValueType: 'number',
        isMultipleCellValue: true,
      },
      {
        id: 'fldB_f2',
        name: 'F2',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
      {
        id: 'fldB_sum',
        name: 'Sum',
        type: bridgeType,
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
      {
        id: 'fldB_f3',
        name: 'F3',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
      {
        id: 'fldB_cnt',
        name: 'Count',
        type: bridgeType,
        cellValueType: 'number',
        isMultipleCellValue: false,
      },
    ];
    const fieldsB: NormalizedDotTeaField[] = [
      {
        id: 'fldB_link',
        name: 'Ref',
        type: 'link',
        options: {
          relationship: 'manyOne',
          foreignTableId: 'tblA',
          lookupFieldId: 'fldA_flat',
          isOneWay: true,
        },
      },
      {
        id: 'fldB_uniq',
        name: 'Unique',
        type: bridgeType,
        cellValueType: 'number',
        isMultipleCellValue: true,
        options: {
          expression: 'array_unique({values})',
          formatting: { type: 'decimal', precision: 2 },
        },
        config: makeConfig(),
      },
      {
        id: 'fldB_f2',
        name: 'F2',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
        options: { expression: '{fldB_uniq} + 2.5', formatting: { type: 'decimal', precision: 2 } },
      },
      {
        id: 'fldB_sum',
        name: 'Sum',
        type: bridgeType,
        cellValueType: 'number',
        isMultipleCellValue: false,
        options: { expression: 'sum({values})' },
        config: makeConfig(),
      },
      {
        id: 'fldB_f3',
        name: 'F3',
        type: 'formula',
        cellValueType: 'number',
        isMultipleCellValue: false,
        options: { expression: '{fldB_sum} + 1' },
      },
      {
        id: 'fldB_cnt',
        name: 'Count',
        type: bridgeType,
        cellValueType: 'number',
        isMultipleCellValue: false,
        options: { expression: 'countall({values})' },
        config: makeConfig(),
      },
    ];
    normalizeImportedFieldDependencies(
      [
        { id: 'tblB', name: 'TableB', fields: rawB },
        { id: 'tblA', name: 'TableA', fields: rawA },
      ],
      [fieldsB, fieldsA]
    );

    expect(fieldsB[1].type).toBe(bridgeType);
    expect(fieldsB[1].cellValueType).toBe('string');
    expect(fieldsB[1].options?.formatting).toBeUndefined();
    expect(fieldsB[2].type).toBe('formula');
    expect(fieldsB[2].cellValueType).toBe('string');
    expect(fieldsB[2].options?.formatting).toBeUndefined();
    expect(fieldsB[3].type).toBe('singleLineText');
    expect(fieldsB[4].type).toBe('singleLineText');
    expect(fieldsB[5].type).toBe(bridgeType);
    expect(fieldsB[5].cellValueType).toBe('number');
  }
);

it('degrades conditional lookup and rollup using date object literals on flattened text fields', () => {
  const rawA: DotTeaFieldInput[] = [
    { id: 'fldA_date', name: 'When', type: 'singleLineText', cellValueType: 'string' },
    { id: 'fldA_label', name: 'Label', type: 'singleLineText', cellValueType: 'string' },
  ];
  const fieldsA: NormalizedDotTeaField[] = [
    { id: 'fldA_date', name: 'When', type: 'singleLineText' },
    { id: 'fldA_label', name: 'Label', type: 'singleLineText' },
  ];
  const dateFilter = {
    conjunction: 'and',
    filterSet: [
      {
        fieldId: 'fldA_date',
        operator: 'is',
        value: { mode: 'exactDate', exactDate: '2026-01-10T00:00:00.000Z', timeZone: 'UTC' },
      },
    ],
  };
  const rawB: DotTeaFieldInput[] = [
    {
      id: 'fldB_condLookup',
      name: 'CondLookup',
      type: 'singleLineText',
      isLookup: true,
      isConditionalLookup: true,
    },
    {
      id: 'fldB_condRollup',
      name: 'CondRollup',
      type: 'conditionalRollup',
      cellValueType: 'number',
    },
  ];
  const fieldsB: NormalizedDotTeaField[] = [
    {
      id: 'fldB_condLookup',
      name: 'CondLookup',
      type: 'conditionalLookup',
      options: {
        foreignTableId: 'tblA',
        lookupFieldId: 'fldA_label',
        condition: { filter: dateFilter },
      },
    },
    {
      id: 'fldB_condRollup',
      name: 'CondRollup',
      type: 'conditionalRollup',
      cellValueType: 'number',
      options: { expression: 'countall({values})' },
      config: {
        foreignTableId: 'tblA',
        lookupFieldId: 'fldA_label',
        condition: { filter: dateFilter },
      },
    },
  ];
  normalizeImportedFieldDependencies(
    [
      { id: 'tblA', name: 'TableA', fields: rawA },
      { id: 'tblB', name: 'TableB', fields: rawB },
    ],
    [fieldsA, fieldsB]
  );

  expect(fieldsB[0].type).toBe('singleLineText');
  expect(fieldsB[1].type).toBe('singleLineText');
});

it('starts only from fields converted to text when asked to', () => {
  const build = () => {
    const rawA: DotTeaFieldInput[] = [
      { id: 'fldA_name', name: 'Name', type: 'singleLineText', cellValueType: 'string' },
      {
        id: 'fldA_flat',
        name: 'Flat',
        type: 'singleLineText',
        exportedAsText: true,
        cellValueType: 'string',
      },
      { id: 'fldA_next', name: 'Next', type: 'formula', cellValueType: 'number' },
    ];
    const fieldsA: NormalizedDotTeaField[] = [
      { id: 'fldA_name', name: 'Name', type: 'singleLineText' },
      { id: 'fldA_flat', name: 'Flat', type: 'singleLineText' },
      {
        id: 'fldA_next',
        name: 'Next',
        type: 'formula',
        cellValueType: 'number',
        options: { expression: '{fldA_flat} + 1' },
      },
    ];
    const rollup = (id: string, predicate: Record<string, unknown>): NormalizedDotTeaField => ({
      id,
      name: id,
      type: 'conditionalRollup',
      cellValueType: 'number',
      options: { expression: 'countall({values})' },
      config: {
        foreignTableId: 'tblA',
        lookupFieldId: 'fldA_name',
        condition: { filter: { conjunction: 'and', filterSet: [predicate] } },
      },
    });
    const rawB: DotTeaFieldInput[] = [
      { id: 'fldB_count', name: 'Count', type: 'number', cellValueType: 'number' },
      ...['fldB_literal', 'fldB_reference', 'fldB_flat'].map((id) => ({
        id,
        name: id,
        type: 'conditionalRollup',
        cellValueType: 'number',
      })),
    ];
    const fieldsB: NormalizedDotTeaField[] = [
      { id: 'fldB_count', name: 'Count', type: 'number' },
      // v2 accepts both conditions on the text field the source already had.
      rollup('fldB_literal', { fieldId: 'fldA_name', operator: 'is', value: 5 }),
      rollup('fldB_reference', {
        fieldId: 'fldA_name',
        operator: 'is',
        value: { type: 'field', fieldId: 'fldB_count' },
      }),
      rollup('fldB_flat', { fieldId: 'fldA_flat', operator: 'is', value: 5 }),
    ];
    const tables: DotTeaTableInput[] = [
      { id: 'tblA', name: 'TableA', fields: rawA },
      { id: 'tblB', name: 'TableB', fields: rawB },
    ];
    return { tables, fieldsByTable: [fieldsA, fieldsB] };
  };
  const types = (fieldsByTable: NormalizedDotTeaField[][]) =>
    Object.fromEntries(fieldsByTable.flat().map(({ id, type }) => [id, type]));

  const imported = build();
  normalizeImportedFieldDependencies(imported.tables, imported.fieldsByTable);
  expect(types(imported.fieldsByTable)).toMatchObject({
    fldA_next: 'singleLineText',
    fldB_literal: 'singleLineText',
    fldB_reference: 'singleLineText',
    fldB_flat: 'singleLineText',
  });

  const copied = build();
  normalizeImportedFieldDependencies(copied.tables, copied.fieldsByTable, {
    onlyFromConvertedFields: true,
  });
  expect(types(copied.fieldsByTable)).toMatchObject({
    fldA_next: 'singleLineText',
    fldB_literal: 'conditionalRollup',
    fldB_reference: 'conditionalRollup',
    fldB_flat: 'singleLineText',
  });
});

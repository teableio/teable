import type { IV2NodeTestContainer } from '@teable/v2-container-node-test';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  buildFormulaSnapshotContext,
  createFieldTypeCases,
  createFormulaTestContainer,
  createFormulaTestTable,
  type FormulaFieldDefinition,
  type FormulaTestTable,
} from './testkit/FormulaSqlPgTestkit';

type DateFunctionCase = {
  id: string;
  buildExpression: (fieldName: string) => string;
  normalizeResult?: (value: string | null) => string | null;
};

const maskDigits = (value: string | null): string | null =>
  value ? value.replace(/\d/g, '0') : value;

const workdayDiffResults: Record<string, string | null> = {
  attachment: '#ERROR:TYPE:cannot_cast_to_datetime',
  autoNumber: null,
  button: '#ERROR:TYPE:cannot_cast_to_datetime',
  checkbox: '#ERROR:TYPE:cannot_cast_boolean_to_datetime',
  conditionalLookup: null,
  conditionalRollup: null,
  createdBy: '#ERROR:TYPE:cannot_cast_to_datetime',
  createdTime: '0',
  date: '1',
  formula: null,
  lastModifiedBy: '#ERROR:TYPE:cannot_cast_to_datetime',
  lastModifiedTime: '0',
  link: '#ERROR:TYPE:cannot_cast_to_datetime',
  longText: '#ERROR:TYPE:cannot_cast_to_datetime',
  lookup: '0',
  multipleSelect: '#ERROR:TYPE:cannot_cast_to_datetime',
  number: null,
  rating: null,
  rollup: null,
  singleLineText: '#ERROR:TYPE:cannot_cast_to_datetime',
  singleSelect: '#ERROR:TYPE:cannot_cast_to_datetime',
  user: '#ERROR:TYPE:cannot_cast_to_datetime',
};

const datetimeDiffResults: Record<string, string | null> = {
  attachment: '#ERROR:TYPE:cannot_cast_to_datetime',
  autoNumber: '-1',
  button: '#ERROR:TYPE:cannot_cast_to_datetime',
  checkbox: '#ERROR:TYPE:cannot_cast_boolean_to_datetime',
  conditionalLookup: null,
  conditionalRollup: null,
  createdBy: '#ERROR:TYPE:cannot_cast_to_datetime',
  createdTime: '-0',
  date: '-1',
  formula: '-1',
  lastModifiedBy: '#ERROR:TYPE:cannot_cast_to_datetime',
  lastModifiedTime: '-0',
  link: '#ERROR:TYPE:cannot_cast_to_datetime',
  longText: '#ERROR:TYPE:cannot_cast_to_datetime',
  lookup: null,
  multipleSelect: '#ERROR:TYPE:cannot_cast_to_datetime',
  number: '-1',
  rating: '-1',
  rollup: null,
  singleLineText: '#ERROR:TYPE:cannot_cast_to_datetime',
  singleSelect: '#ERROR:TYPE:cannot_cast_to_datetime',
  user: '#ERROR:TYPE:cannot_cast_to_datetime',
};

const datetimeDiffInvalidUnitResults: Record<string, string> = {
  attachment: '#ERROR:TYPE:cannot_cast_to_datetime',
  autoNumber: '#ERROR:ARG:invalid_datetime_diff_unit',
  button: '#ERROR:TYPE:cannot_cast_to_datetime',
  checkbox: '#ERROR:TYPE:cannot_cast_boolean_to_datetime',
  conditionalLookup: '#ERROR:ARG:invalid_datetime_diff_unit',
  conditionalRollup: '#ERROR:ARG:invalid_datetime_diff_unit',
  createdBy: '#ERROR:TYPE:cannot_cast_to_datetime',
  createdTime: '#ERROR:ARG:invalid_datetime_diff_unit',
  date: '#ERROR:ARG:invalid_datetime_diff_unit',
  formula: '#ERROR:ARG:invalid_datetime_diff_unit',
  lastModifiedBy: '#ERROR:TYPE:cannot_cast_to_datetime',
  lastModifiedTime: '#ERROR:ARG:invalid_datetime_diff_unit',
  link: '#ERROR:TYPE:cannot_cast_to_datetime',
  longText: '#ERROR:ARG:invalid_datetime_diff_unit',
  lookup: '#ERROR:ARG:invalid_datetime_diff_unit',
  multipleSelect: '#ERROR:TYPE:cannot_cast_to_datetime',
  number: '#ERROR:ARG:invalid_datetime_diff_unit',
  rating: '#ERROR:ARG:invalid_datetime_diff_unit',
  rollup: '#ERROR:ARG:invalid_datetime_diff_unit',
  singleLineText: '#ERROR:ARG:invalid_datetime_diff_unit',
  singleSelect: '#ERROR:TYPE:cannot_cast_to_datetime',
  user: '#ERROR:TYPE:cannot_cast_to_datetime',
};

const dateFunctionCases: ReadonlyArray<DateFunctionCase> = [
  { id: 'Year', buildExpression: (fieldName) => `YEAR({${fieldName}})` },
  { id: 'Month', buildExpression: (fieldName) => `MONTH({${fieldName}})` },
  { id: 'WeekNum', buildExpression: (fieldName) => `WEEKNUM({${fieldName}})` },
  { id: 'Weekday', buildExpression: (fieldName) => `WEEKDAY({${fieldName}})` },
  { id: 'Day', buildExpression: (fieldName) => `DAY({${fieldName}})` },
  { id: 'Hour', buildExpression: (fieldName) => `HOUR({${fieldName}})` },
  { id: 'Minute', buildExpression: (fieldName) => `MINUTE({${fieldName}})` },
  { id: 'Second', buildExpression: (fieldName) => `SECOND({${fieldName}})` },
  {
    id: 'FromNow',
    buildExpression: (fieldName) => `FROMNOW({${fieldName}}, "day")`,
    normalizeResult: maskDigits,
  },
  {
    id: 'ToNow',
    buildExpression: (fieldName) => `TONOW({${fieldName}}, "day")`,
    normalizeResult: maskDigits,
  },
  {
    id: 'DatetimeDiff',
    buildExpression: (fieldName) =>
      `DATETIME_DIFF({${fieldName}}, DATE_ADD({${fieldName}}, 1, "day"), "day")`,
  },
  {
    id: 'DatetimeDiffUnitField',
    buildExpression: (fieldName) =>
      `DATETIME_DIFF("2024-01-02T00:00:00Z", "2024-01-03T00:00:00Z", {${fieldName}})`,
  },
  {
    id: 'DatetimeDiffInvalidUnit',
    buildExpression: (fieldName) =>
      `DATETIME_DIFF({${fieldName}}, DATE_ADD({${fieldName}}, 1, "day"), "banana")`,
  },
  { id: 'Workday', buildExpression: (fieldName) => `WORKDAY({${fieldName}}, 2)` },
  {
    id: 'WorkdayDiff',
    buildExpression: (fieldName) =>
      `WORKDAY_DIFF({${fieldName}}, DATE_ADD({${fieldName}}, 2, "day"))`,
  },
  {
    id: 'IsSame',
    buildExpression: (fieldName) =>
      `IS_SAME({${fieldName}}, DATE_ADD({${fieldName}}, 1, "day"), "day")`,
  },
  {
    id: 'IsSameUnitField',
    buildExpression: (fieldName) =>
      `IS_SAME("2024-01-02T00:00:00Z", "2024-01-03T00:00:00Z", {${fieldName}})`,
  },
  {
    id: 'IsSameInvalidUnit',
    buildExpression: (fieldName) =>
      `IS_SAME({${fieldName}}, DATE_ADD({${fieldName}}, 1, "day"), "banana")`,
  },
  {
    id: 'IsAfter',
    buildExpression: (fieldName) => `IS_AFTER(DATE_ADD({${fieldName}}, 1, "day"), {${fieldName}})`,
  },
  {
    id: 'IsBefore',
    buildExpression: (fieldName) => `IS_BEFORE({${fieldName}}, DATE_ADD({${fieldName}}, 1, "day"))`,
  },
  { id: 'DateAdd', buildExpression: (fieldName) => `DATE_ADD({${fieldName}}, 1, "day")` },
  {
    id: 'DateAddCountField',
    buildExpression: (fieldName) => `DATE_ADD("2024-01-02T00:00:00Z", {${fieldName}}, "day")`,
  },
  {
    id: 'DateAddUnitField',
    buildExpression: (fieldName) => `DATE_ADD("2024-01-02T00:00:00Z", 1, {${fieldName}})`,
  },
  {
    id: 'DateAddInvalidUnit',
    buildExpression: (fieldName) => `DATE_ADD({${fieldName}}, 1, "banana")`,
  },
  { id: 'Datestr', buildExpression: (fieldName) => `DATESTR({${fieldName}})` },
  { id: 'Timestr', buildExpression: (fieldName) => `TIMESTR({${fieldName}})` },
  {
    id: 'DatetimeFormat',
    buildExpression: (fieldName) => `DATETIME_FORMAT({${fieldName}}, "YYYY-MM-DD HH:mm")`,
  },
  { id: 'DatetimeParse', buildExpression: (fieldName) => `DATETIME_PARSE({${fieldName}})` },
];

const buildFormulaName = (funcId: string, fieldName: string): string => `${funcId}_${fieldName}`;

const chunkArray = <T>(items: ReadonlyArray<T>, size: number): ReadonlyArray<ReadonlyArray<T>> => {
  const chunks: Array<ReadonlyArray<T>> = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
};

const fieldCases = createFieldTypeCases();
const dateFunctionChunks = chunkArray(dateFunctionCases, 7);
const dateFunctionMatrix = dateFunctionCases.flatMap((fn) =>
  fieldCases.map((fieldCase) => ({
    funcId: fn.id,
    fieldCase,
    formulaName: buildFormulaName(fn.id, fieldCase.fieldName),
    normalizeResult: fn.normalizeResult,
  }))
);

let defaultContainer: IV2NodeTestContainer | undefined;
let batchTestTables: FormulaTestTable[] = [];

const buildFormulaFields = (
  cases: ReadonlyArray<DateFunctionCase>
): ReadonlyArray<FormulaFieldDefinition> =>
  cases.flatMap((fn) =>
    fieldCases.map((fieldCase) => ({
      name: buildFormulaName(fn.id, fieldCase.fieldName),
      expression: fn.buildExpression(fieldCase.fieldName),
    }))
  );

beforeAll(async () => {
  defaultContainer = await createFormulaTestContainer();
  batchTestTables = [];
  for (const cases of dateFunctionChunks) {
    batchTestTables.push(await createFormulaTestTable(defaultContainer, buildFormulaFields(cases)));
  }
});

afterAll(async () => {
  await defaultContainer?.dispose();
});

describe('DATETIME_PARSE without custom format uses formula time zone', () => {
  let container: IV2NodeTestContainer | undefined;
  let testTable: FormulaTestTable;

  beforeAll(async () => {
    container = await createFormulaTestContainer();
    const formulaFields: FormulaFieldDefinition[] = [
      {
        name: 'DatetimeParseWithoutFormat',
        expression: 'DATETIME_PARSE("2026-01-15 08:30:00")',
      },
    ];
    testTable = await createFormulaTestTable(container, formulaFields, {
      formulaTimeZone: 'Asia/Shanghai',
    });
  });

  afterAll(async () => {
    await container?.dispose();
  });

  it('renders SQL with Asia/Shanghai and keeps correct conversion', async () => {
    const context = await buildFormulaSnapshotContext(testTable, 'DatetimeParseWithoutFormat');
    expect(context.sql).toContain("AT TIME ZONE 'Asia/Shanghai'");
    expect(context.result).toBe('2026-01-15 00:30:00+00');
    expect({
      formula: context.formula,
      hasFormulaTimeZone: context.sql.includes('Asia/Shanghai'),
      result: context.result,
    }).toMatchInlineSnapshot(`
{
  "formula": "DATETIME_PARSE("2026-01-15 08:30:00")",
  "hasFormulaTimeZone": true,
  "result": "2026-01-15 00:30:00+00",
}
`);
  });
});

describe('date-only text uses the formula time zone', () => {
  let container: IV2NodeTestContainer | undefined;
  let testTable: FormulaTestTable;

  beforeAll(async () => {
    container = await createFormulaTestContainer();
    testTable = await createFormulaTestTable(
      container,
      [
        {
          name: 'DateDifference',
          expression: 'DATETIME_DIFF("2026-12-16 09:00", "2026-12-16", "hour")',
        },
      ],
      { formulaTimeZone: 'America/New_York', profile: 'minimal' }
    );
  });

  afterAll(async () => {
    await container?.dispose();
  });

  it('interprets a date-only literal locally instead of as UTC', async () => {
    const context = await buildFormulaSnapshotContext(testTable, 'DateDifference');
    expect(Number(context.result)).toBe(9);
  });
});

const runDateFunctionSuite = (
  label: string,
  cases: ReadonlyArray<DateFunctionCase>,
  batchIndex: number
) => {
  describe(label, () => {
    const formulaNames = new Set(
      cases.flatMap((fn) =>
        fieldCases.map((fieldCase) => buildFormulaName(fn.id, fieldCase.fieldName))
      )
    );
    const matrix = dateFunctionMatrix.filter(({ formulaName }) => formulaNames.has(formulaName));

    it.each(matrix)(
      '$funcId with $fieldCase.type',
      async ({ funcId, fieldCase, formulaName, normalizeResult }) => {
        const testTable = batchTestTables[batchIndex];
        if (!testTable) {
          throw new Error(`Missing test table for batch ${String(batchIndex + 1)}`);
        }

        const context = await buildFormulaSnapshotContext(testTable, formulaName);
        const result = normalizeResult ? normalizeResult(context.result) : context.result;
        if (funcId === 'WorkdayDiff') {
          expect(result).toBe(workdayDiffResults[fieldCase.type]);
          return;
        }
        if (funcId === 'DatetimeDiff') {
          expect(result).toBe(datetimeDiffResults[fieldCase.type]);
          return;
        }
        if (funcId === 'DatetimeDiffInvalidUnit') {
          expect(result).toBe(datetimeDiffInvalidUnitResults[fieldCase.type]);
          return;
        }
        if (funcId === 'DatetimeDiffUnitField') {
          expect(result).toBe('#ERROR:ARG:invalid_datetime_diff_unit');
          return;
        }
        expect({
          funcId,
          fieldType: fieldCase.type,
          formula: context.formula,
          sql: context.sql,
          inputs: context.inputs,
          result,
        }).toMatchSnapshot();
      }
    );
  });
};

dateFunctionChunks.forEach((cases, index) => {
  runDateFunctionSuite(`date functions batch ${index + 1}`, cases, index);
});

const weekComparisonCases = [
  {
    id: 'SaturdayToSunday',
    earlier: '2022-12-31T23:30:00Z',
    later: '2023-01-01T00:30:00Z',
    expected: 'true',
  },
  {
    id: 'SundayToMonday',
    earlier: '2023-12-31T23:30:00Z',
    later: '2024-01-01T00:30:00Z',
    expected: 'false',
  },
].flatMap(({ id, earlier, later, expected }) =>
  ['IS_AFTER', 'IS_BEFORE'].flatMap((func) =>
    ['Literal', 'Dynamic'].map((unitKind) => {
      const left = func === 'IS_AFTER' ? later : earlier;
      const right = func === 'IS_AFTER' ? earlier : later;
      const unit = unitKind === 'Literal' ? '"week"' : 'IF({Number}, "weeks", "w")';
      return {
        name: `${func}${id}${unitKind}`,
        expression: `${func}("${left}", "${right}", ${unit})`,
        expected,
      };
    })
  )
);

const weekSameCases = [
  {
    id: 'SaturdayToSunday',
    left: '2024-05-04T23:30:00Z',
    right: '2024-05-05T00:30:00Z',
    expected: 'false',
  },
  {
    id: 'SundayToMonday',
    left: '2023-12-31T23:30:00Z',
    right: '2024-01-01T00:30:00Z',
    expected: 'true',
  },
].flatMap(({ id, left, right, expected }) =>
  ['Literal', 'Dynamic'].map((unitKind) => {
    const unit = unitKind === 'Literal' ? '"week"' : 'IF({Number}, "week", "weeks")';
    return {
      name: `IsSame${id}${unitKind}`,
      expression: `IS_SAME("${left}", "${right}", ${unit})`,
      expected,
    };
  })
);

describe('week comparisons use the formula time zone before Sunday truncation', () => {
  let container: IV2NodeTestContainer;
  let testTable: FormulaTestTable;
  const cases = [
    {
      id: 'LocalSaturdayToSunday',
      earlier: '2023-01-01T07:30:00Z',
      later: '2023-01-01T08:30:00Z',
      expected: 'true',
    },
    {
      id: 'LocalSundayToMonday',
      earlier: '2024-01-01T07:30:00Z',
      later: '2024-01-01T08:30:00Z',
      expected: 'false',
    },
  ].flatMap(({ id, earlier, later, expected }) =>
    ['IS_AFTER', 'IS_BEFORE'].flatMap((func) =>
      ['Literal', 'Dynamic'].map((unitKind) => {
        const left = func === 'IS_AFTER' ? later : earlier;
        const right = func === 'IS_AFTER' ? earlier : later;
        const unit = unitKind === 'Literal' ? '"w"' : 'IF({Number}, "week", "weeks")';
        return {
          name: `${func}${id}${unitKind}`,
          expression: `${func}("${left}", "${right}", ${unit})`,
          expected,
        };
      })
    )
  );

  const sameCases = [
    {
      id: 'LocalSaturdayToSunday',
      left: '2023-01-01T07:30:00Z',
      right: '2023-01-01T08:30:00Z',
      expected: 'false',
    },
    {
      id: 'LocalSundayToMonday',
      left: '2024-01-01T07:30:00Z',
      right: '2024-01-01T08:30:00Z',
      expected: 'true',
    },
  ].flatMap(({ id, left, right, expected }) =>
    ['Literal', 'Dynamic'].map((unitKind) => {
      const unit = unitKind === 'Literal' ? '"week"' : 'IF({Number}, "week", "weeks")';
      return {
        name: `IS_SAME${id}${unitKind}`,
        expression: `IS_SAME("${left}", "${right}", ${unit})`,
        expected,
      };
    })
  );
  const allCases = [...cases, ...sameCases];

  beforeAll(async () => {
    container = await createFormulaTestContainer();
    testTable = await createFormulaTestTable(container, allCases, {
      formulaTimeZone: 'America/Los_Angeles',
    });
  });

  afterAll(async () => {
    await container.dispose();
  });

  it.each(allCases)('$name compares local Sunday weeks', async ({ name, expected }) => {
    const context = await buildFormulaSnapshotContext(testTable, name);
    expect(context.result).toBe(expected);
  });
});

describe('date functions formula help parity', () => {
  let container: IV2NodeTestContainer;
  let testTable: FormulaTestTable;

  beforeAll(async () => {
    container = await createFormulaTestContainer();
    const formulaFields: FormulaFieldDefinition[] = [
      ...weekComparisonCases,
      ...weekSameCases,
      {
        name: 'IsAfterMonthTrue',
        expression: 'IS_AFTER("2024-02-01T00:00:00Z", "2024-01-31T23:59:59Z", "month")',
      },
      {
        name: 'IsAfterMonthFalse',
        expression: 'IS_AFTER("2024-01-31T23:59:59Z", "2024-01-01T00:00:00Z", "M")',
      },
      {
        name: 'IsBeforeMinuteFalse',
        expression: 'IS_BEFORE("2024-01-01T00:01:05Z", "2024-01-01T00:01:59Z", "m")',
      },
      {
        name: 'IsBeforeMinuteTrue',
        expression: 'IS_BEFORE("2024-01-01T00:01:59Z", "2024-01-01T00:02:00Z", "minute")',
      },
      {
        name: 'DatetimeParseSingleDM',
        expression: 'DATETIME_PARSE("5/3/2024 9:05:07", "D/M/YYYY H:m:s")',
      },
      {
        name: 'DatetimeParseMonthNameEscaped',
        expression: 'DATETIME_PARSE("Mar 15, 2024 at 02:30 PM", "MMM DD, YYYY [at] hh:mm A")',
      },
      {
        name: 'DatetimeParseZuluOffset',
        expression: 'DATETIME_PARSE("2024-03-15T14:30:00Z", "YYYY-MM-DD[T]HH:mm:ssZ")',
      },
    ];
    testTable = await createFormulaTestTable(container, formulaFields);
  });

  afterAll(async () => {
    await container.dispose();
  });

  it.each(weekComparisonCases)(
    '$name uses Sunday weeks across year boundaries',
    async ({ name, expected }) => {
      const context = await buildFormulaSnapshotContext(testTable, name);
      expect(context.result).toBe(expected);
    }
  );

  it.each(weekSameCases)(
    '$name treats Sunday-start weeks as the same week',
    async ({ name, expected }) => {
      const context = await buildFormulaSnapshotContext(testTable, name);
      expect(context.result).toBe(expected);
    }
  );

  it.each([
    { id: 'IsAfterMonthTrue', expected: 'true' },
    { id: 'IsAfterMonthFalse', expected: 'false' },
    { id: 'IsBeforeMinuteFalse', expected: 'false' },
    { id: 'IsBeforeMinuteTrue', expected: 'true' },
    { id: 'DatetimeParseSingleDM', expected: '2024-03-05 09:05:07+00' },
    { id: 'DatetimeParseMonthNameEscaped', expected: '2024-03-15 14:30:00+00' },
    { id: 'DatetimeParseZuluOffset', expected: '2024-03-15 14:30:00+00' },
  ])('$id matches date/datetime parity semantics', async ({ id, expected }) => {
    const context = await buildFormulaSnapshotContext(testTable, id);
    expect(context.result).toBe(expected);
  });
});

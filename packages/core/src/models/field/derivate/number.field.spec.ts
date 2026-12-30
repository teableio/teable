/* eslint-disable @typescript-eslint/no-explicit-any */
import { plainToInstance } from 'class-transformer';
import { Colors } from '../colors';
import { FieldType, DbFieldType, CellValueType } from '../constant';
import { FieldCore } from '../field';
import { convertFieldRoSchema } from '../field.schema';
import { NumberFormattingType } from '../formatting';
import { MultiNumberDisplayType, SingleNumberDisplayType } from '../show-as';
import { NumberFieldCore } from './number.field';

describe('NumberFieldCore', () => {
  let field: NumberFieldCore;
  let multipleLookupField: NumberFieldCore;

  const singleNumberShowAsProps = {
    type: SingleNumberDisplayType.Ring,
    color: Colors.TealBright,
    showValue: false,
    maxValue: 100,
  };

  const multiNumberShowAsProps = {
    type: MultiNumberDisplayType.Line,
    color: Colors.TealBright,
  };

  const json = {
    id: 'test',
    name: 'Test Number Field',
    description: 'A test number field',
    type: FieldType.Number,
    dbFieldType: DbFieldType.Real,
    options: {
      formatting: { type: NumberFormattingType.Decimal, precision: 2 },
      showAs: singleNumberShowAsProps,
    },
    cellValueType: CellValueType.Number,
    isComputed: false,
  };

  const invalidShowAsTestCases = [
    {
      ...json,
      options: {
        ...json.options,
        showAs: singleNumberShowAsProps,
      },
      isMultipleCellValue: true,
      isComputed: true,
      isLookup: true,
    },
    {
      ...json,
      options: {
        ...json.options,
        showAs: multiNumberShowAsProps,
      },
    },
  ];

  beforeEach(() => {
    field = plainToInstance(NumberFieldCore, json);
    multipleLookupField = plainToInstance(NumberFieldCore, {
      ...json,
      isMultipleCellValue: true,
      isLookup: true,
      isComputed: true,
    });
  });

  it('should extend parent class', () => {
    expect(field).toBeInstanceOf(FieldCore);
    expect(field).toBeInstanceOf(NumberFieldCore);
  });

  it('should convert cellValue to string', () => {
    expect(field.cellValue2String(1.234)).toBe('1.23');
    expect(field.cellValue2String(null as any)).toBe('');
    expect(multipleLookupField.cellValue2String([1.234])).toBe('1.23');
    expect(multipleLookupField.cellValue2String([1.234, 2.345])).toBe('1.23, 2.35');
  });

  it('should fallback to default formatting when lookup options omit formatting', () => {
    const lookupWithoutFormatting = plainToInstance(NumberFieldCore, {
      id: 'fldLookupNumber',
      name: 'Lookup Number',
      type: FieldType.Number,
      isLookup: true,
      isComputed: true,
      options: {},
      cellValueType: CellValueType.Number,
      dbFieldType: DbFieldType.Real,
      dbFieldName: 'lookup_number',
    });

    expect(() => lookupWithoutFormatting.cellValue2String(3)).not.toThrow();
    expect(lookupWithoutFormatting.cellValue2String(3)).toBe('3.00');
    expect(lookupWithoutFormatting.item2String(3)).toBe('3.00');
  });

  it('should convert string to cellValue', () => {
    expect(field.convertStringToCellValue('1.234')).toBe(1.234);
    expect(field.convertStringToCellValue('abc')).toBeNull();

    expect(multipleLookupField.convertStringToCellValue('1.234')).toBeNull();
  });

  it.each([
    ['1.5E+06', 1500000],
    ['2.5E-03', 0.0025],
    ['-1E5', -100000],
    ['  -.5e+2  ', -50],
    ['1e3%', 10],
    ['$1,234.50', 1234.5],
    ['EUR 42', 42],
    ['1,234.50 EUR', 1234.5],
    ['EUR 1,234.50', 1234.5],
    ['-$1.5E+06', -1500000],
    ['E42', null],
    ['10 eggs', 10],
    ['10 e-bikes', 10],
    ['10 e\u2011bikes', 10],
    ['10 e bikes', 10],
    ['3 e mails', 3],
    ['1 e+', 1],
    ['1.5 E+06', null],
    ['1E 3', null],
    ['1.5E+06 kg', null],
    ['3 e-mails', 3],
    ['123 e-books', 123],
    ['7 e-car', 7],
    ['116.4 E', 116.4],
    ['1ee3', null],
    ['1EE+3', null],
    ['1ee-2', null],
    ['12em', 12],
    ['100ea', 100],
    ['5 each', 5],
    ['12.5 euros', 12.5],
    ['12abc', 12],
    ['12e', null],
    ['1e309', null],
    ['1,000e2', 100000],
    ['1,00e2', null],
    ['1e2e3', null],
    ['1e+', null],
    ['1e2.5', null],
    ['1e999', null],
  ] as const)('converts %s without losing the exponent', (input, expected) => {
    expect(field.convertStringToCellValue(input)).toBe(expected);
  });

  it('keeps quantities with hyphenated units in a currency field', () => {
    field.options = {
      formatting: { type: NumberFormattingType.Currency, symbol: 'kr', precision: 2 },
    };
    expect(field.convertStringToCellValue('12 e-bikes')).toBe(12);
  });

  it('round-trips a currency symbol that looks like an exponent marker', () => {
    field.options = {
      formatting: { type: NumberFormattingType.Currency, symbol: 'E', precision: 2 },
    };
    expect(field.convertStringToCellValue(field.cellValue2String(-1234.5))).toBe(-1234.5);
    expect(field.convertStringToCellValue('E42')).toBe(42);
    expect(field.convertStringToCellValue('E1.5E+06')).toBe(1500000);
    expect(field.convertStringToCellValue('1.5E+06 E')).toBe(1500000);
  });

  it('should repair invalid value', () => {
    expect(field.repair('1.234')).toBe(1.234);
    expect(field.repair('abc')).toBeNull();
  });

  it('should validate value', () => {
    expect(field.validateCellValue(1.234).success).toBeTruthy();
    expect(field.validateCellValue('1.234').success).toBeFalsy();

    expect(multipleLookupField.validateCellValue([1.234]).success).toBeTruthy();
    expect(multipleLookupField.validateCellValue(['1.234']).success).toBeFalsy();
  });

  describe('validateOptions', () => {
    it('should return success if options are valid', () => {
      expect(
        convertFieldRoSchema.safeParse({
          ...json,
          options: {
            ...json.options,
          },
        }).success
      ).toBe(true);
    });

    it('should return failure if options are invalid', () => {
      expect(
        plainToInstance(NumberFieldCore, {
          ...json,
          options: {
            ...json.options,
            formatting: { type: NumberFormattingType.Decimal, precision: -1 }, // invalid precision value
          },
        }).validateOptions().success
      ).toBe(false);

      expect(
        plainToInstance(NumberFieldCore, {
          ...json,
          options: {
            ...json.options,
            formatting: { type: 'ABC', precision: 2 }, // invalid type value
          },
        }).validateOptions().success
      ).toBe(false);

      invalidShowAsTestCases.forEach((field) => {
        expect(plainToInstance(NumberFieldCore, field).validateOptions().success).toBeFalsy();
      });
    });
  });
});
